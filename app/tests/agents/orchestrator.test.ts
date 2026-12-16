import { describe, expect, test } from "bun:test";
import { runReview, ReviewRefused } from "../../services/agents/orchestrator";
import { GitHubError } from "../../services/agents/github";
import { parseReviewArgs } from "../../services/agents/commands";
import { summaryComment, authorMessage } from "../../services/agents/report";
import type { ReviewRequest } from "../../services/agents/types";
import {
  FakeGitHub,
  FakeModels,
  reviewJson,
  silentLogger,
  testConfig,
} from "./fakes";

const ref = { owner: "canonical", repo: "example", number: 7 };
const PAGINATE = `def last_page(items, size=10):
    return len(items) // size
`;

function request(args: string[], config = testConfig()): ReviewRequest {
  const parsed = parseReviewArgs(args, config);
  if (parsed.kind !== "review") {
    throw new Error(JSON.stringify(parsed));
  }
  return parsed.request;
}

const ROUND_UP = {
  path: "paginate.py",
  line: 2,
  title: "Rounds down",
  suggestion: {
    old: "    return len(items) // size\n",
    new: "    return -(-len(items) // size)\n",
  },
};

describe("parallel reviews", () => {
  test("posts one review per model and merges them", async () => {
    const config = testConfig();
    const github = new FakeGitHub({ "paginate.py": PAGINATE });
    const models = new FakeModels({
      [config.models.opus!]: reviewJson("Opus summary", [ROUND_UP]),
      [config.models.gpt!]: reviewJson("GPT summary", [
        { path: "paginate.py", line: 2, title: "Rounds down too" },
        { path: "paginate.py", line: 99, title: "Off the diff" },
        { path: "other.py", line: 1, title: "Not in the PR" },
      ]),
      [config.models.grok!]: reviewJson("Grok summary"),
      [config.models.haiku!]: "- Two models found the rounding bug",
    });

    const outcome = await runReview(
      { github, models, config, logger: silentLogger },
      ref,
      request(["thorough"]),
    );

    expect(github.reviews).toHaveLength(3);
    const [opus, gpt, grok] = github.reviews;
    expect(opus!.comments).toHaveLength(1);
    // A whole-line edit inside the diff becomes a GitHub suggestion block.
    expect(opus!.comments[0]!.body).toContain("```suggestion\n    return -(-len(items) // size)\n```");
    expect(opus!.comments[0]!.line).toBe(2);
    expect(gpt!.comments).toHaveLength(1);
    expect(gpt!.body).toContain("Off the diff");
    expect(gpt!.body).not.toContain("Not in the PR");
    expect(grok!.body).toContain("Nothing worth raising");

    expect(outcome.synthesis).toBe("- Two models found the rounding bug");
    expect(outcome.costUsd).toBeCloseTo(0.04);
    expect(github.commits).toHaveLength(0);
    // Every model got the same pull request, with no earlier steps.
    expect(models.calls[0]!.messages[1]!.content).not.toContain("Earlier models");
  });

  test("--fix-all commits every suggestion once", async () => {
    const config = testConfig();
    const github = new FakeGitHub({ "paginate.py": PAGINATE });
    const models = new FakeModels({
      [config.models.opus!]: reviewJson("Opus", [ROUND_UP]),
      [config.models.gpt!]: reviewJson("GPT", [ROUND_UP]),
    });
    const outcome = await runReview(
      { github, models, config, logger: silentLogger },
      ref,
      request(["opus", "gpt", "--fix-all"]),
    );
    expect(github.commits).toHaveLength(1);
    expect(github.files["paginate.py"]).toContain("-(-len(items) // size)");
    expect(outcome.handover?.applied).toHaveLength(1);
    expect(outcome.handover?.commitSha).toBe("sha-1");
  });

  test("findings GitHub will not take inline go in the review body", async () => {
    const config = testConfig();
    const github = new FakeGitHub({ "paginate.py": PAGINATE });
    const original = github.createReview.bind(github);
    github.createReview = async (o, r, n, review) => {
      if (review.comments.length > 0) {
        throw new GitHubError("Unprocessable", 422);
      }
      return original(o, r, n, review);
    };
    const models = new FakeModels({ [config.models.sonnet!]: reviewJson("Sonnet", [ROUND_UP]) });
    await runReview({ github, models, config, logger: silentLogger }, ref, request(["quick"]));
    expect(github.reviews).toHaveLength(1);
    expect(github.reviews[0]!.comments).toHaveLength(0);
    expect(github.reviews[0]!.body).toContain("`paginate.py:2`");
    expect(github.reviews[0]!.body).toContain("Rounds down");
  });

  test("a failing model does not stop the others", async () => {
    const config = testConfig();
    const github = new FakeGitHub({ "paginate.py": PAGINATE });
    const models = new FakeModels({
      [config.models.opus!]: () => new Error("provider down"),
      [config.models.gpt!]: reviewJson("GPT"),
    });
    const outcome = await runReview(
      { github, models, config, logger: silentLogger },
      ref,
      request(["opus", "gpt"]),
    );
    expect(outcome.steps[0]!.review.error).toBe("provider down");
    expect(github.reviews).toHaveLength(1);
    expect(summaryComment(outcome, "`me`")).toContain("failed: provider down");
  });
});

describe("chains", () => {
  test("--fix-each commits each step, and the next step reads the new code", async () => {
    const config = testConfig();
    const github = new FakeGitHub({ "paginate.py": PAGINATE });
    let secondSaw = "";
    const models = new FakeModels({
      [config.models.sonnet!]: reviewJson("Sonnet", [ROUND_UP]),
      [config.models.gpt!]: (messages) => {
        secondSaw = messages[1]!.content;
        return reviewJson("GPT", [
          {
            path: "paginate.py",
            line: 1,
            title: "Size can be zero",
            suggestion: {
              old: "def last_page(items, size=10):\n",
              new: "def last_page(items, size=10):\n    if size < 1:\n        raise ValueError(size)\n",
            },
          },
        ]);
      },
      [config.models.grok!]: reviewJson("Grok"),
    });

    const outcome = await runReview(
      { github, models, config, logger: silentLogger },
      ref,
      request(["chain", "--fix-each"]),
    );

    expect(github.commits).toHaveLength(2);
    expect(github.commits[0]!.parent).toBe("sha-0");
    expect(github.commits[1]!.parent).toBe("sha-1");
    expect(github.commits[0]!.message).toContain("Apply sonnet's review suggestions (step 1)");
    expect(github.files["paginate.py"]).toBe(
      "def last_page(items, size=10):\n    if size < 1:\n        raise ValueError(size)\n    return -(-len(items) // size)\n",
    );
    // Step 2 saw step 1's fix and its findings.
    expect(secondSaw).toContain("-(-len(items) // size)");
    expect(secondSaw).toContain("Step 1, sonnet: Sonnet");
    expect(secondSaw).toContain("Rounds down (fixed and committed)");
    expect(github.reviews.map((r) => r.body.split("\n")[0])).toEqual([
      "**Step 1 of 3: sonnet** (`anthropic/claude-sonnet-5.5`)",
      "**Step 2 of 3: gpt** (`openai/gpt-6.1-sol`)",
      "**Step 3 of 3: grok** (`x-ai/grok-4.7`)",
    ]);
    expect(outcome.steps.map((s) => s.commitSha)).toEqual(["sha-1", "sha-2", undefined]);
  });

  test("without --fix-each, --fix-all commits what every step suggested at the end", async () => {
    const config = testConfig();
    const github = new FakeGitHub({ "paginate.py": PAGINATE });
    const models = new FakeModels({
      [config.models.sonnet!]: reviewJson("Sonnet", [ROUND_UP]),
      [config.models.gpt!]: reviewJson("GPT"),
      [config.models.grok!]: reviewJson("Grok"),
    });
    const outcome = await runReview(
      { github, models, config, logger: silentLogger },
      ref,
      request(["chain", "--fix-all"]),
    );
    expect(github.commits).toHaveLength(1);
    expect(github.commits[0]!.message).toContain("still open");
    expect(outcome.handover?.applied.map((f) => f.title)).toEqual(["Rounds down"]);
  });

  test("stops when the cost limit is reached", async () => {
    const config = testConfig({ max_cost_usd_per_review: 0.015 });
    const github = new FakeGitHub({ "paginate.py": PAGINATE });
    const models = new FakeModels({
      [config.models.sonnet!]: reviewJson("Sonnet"),
      [config.models.gpt!]: reviewJson("GPT"),
      [config.models.grok!]: reviewJson("Grok"),
    });
    const outcome = await runReview(
      { github, models, config, logger: silentLogger },
      ref,
      request(["chain"]),
    );
    expect(outcome.steps).toHaveLength(2);
    expect(outcome.stoppedEarly).toContain("before grok");
  });

  test("never commits to a fork", async () => {
    const config = testConfig();
    const github = new FakeGitHub({ "paginate.py": PAGINATE });
    github.pullOverrides = {
      head: { ref: "feature", sha: "sha-0", repo: { full_name: "someone/example" } },
    };
    const models = new FakeModels({
      [config.models.sonnet!]: reviewJson("Sonnet", [ROUND_UP]),
      [config.models.gpt!]: reviewJson("GPT"),
      [config.models.grok!]: reviewJson("Grok"),
    });
    const outcome = await runReview(
      { github, models, config, logger: silentLogger },
      ref,
      request(["chain", "--fix-each", "--fix-all"]),
    );
    expect(github.commits).toHaveLength(0);
    expect(outcome.stoppedEarly).toContain("fork");
  });
});

describe("refusals and dry runs", () => {
  test("refuses diffs over the limit", async () => {
    const config = testConfig({ max_diff_chars: 10 });
    const github = new FakeGitHub({ "paginate.py": PAGINATE });
    await expect(
      runReview(
        { github, models: new FakeModels({}), config, logger: silentLogger },
        ref,
        request(["quick"]),
      ),
    ).rejects.toBeInstanceOf(ReviewRefused);
  });

  test("a dry run posts and commits nothing", async () => {
    const config = testConfig({ dry_run: true });
    const github = new FakeGitHub({ "paginate.py": PAGINATE });
    const models = new FakeModels({
      [config.models.sonnet!]: reviewJson("Sonnet", [ROUND_UP]),
      [config.models.gpt!]: reviewJson("GPT"),
      [config.models.grok!]: reviewJson("Grok"),
    });
    await runReview(
      { github, models, config, logger: silentLogger },
      ref,
      request(["chain", "--fix-each"]),
    );
    expect(github.reviews).toHaveLength(0);
    expect(github.commits).toHaveLength(0);
  });

  test("the author's message sums it up", async () => {
    const config = testConfig();
    const github = new FakeGitHub({ "paginate.py": PAGINATE });
    const models = new FakeModels({
      [config.models.sonnet!]: reviewJson("Sonnet", [ROUND_UP]),
      [config.models.gpt!]: reviewJson("GPT"),
      [config.models.grok!]: reviewJson("Grok"),
    });
    const outcome = await runReview(
      { github, models, config, logger: silentLogger },
      ref,
      request(["chain", "--fix-each"]),
    );
    const message = authorMessage(outcome, await github.getPull(), "canonical/example");
    expect(message).toContain("canonical/example#7");
    expect(message).toContain("1 findings, and I pushed 1 commit with fixes");
    expect(message).toContain("Cost: $0.03");
  });
});
