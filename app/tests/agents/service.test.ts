import { describe, expect, test } from "bun:test";
import { createHmac, generateKeyPairSync, createVerify } from "crypto";
import { AgentsService } from "../../services/agents/service";
import { renderMenu } from "../../services/agents/menu";
import { appJwt } from "../../services/agents/github";
import { findAuthor } from "../../services/agents/notify";
import { ReviewQueue } from "../../services/agents/queue";
import { FakeGitHub, FakeModels, reviewJson, silentLogger, testConfig } from "./fakes";

const PAGINATE = "def last_page(items, size=10):\n    return len(items) // size\n";

function setup(overrides = {}) {
  const config = testConfig(overrides);
  const github = new FakeGitHub({ "paginate.py": PAGINATE });
  github.permissions = { writer: "write", author: "write", reader: "read" };
  github.commitEmails = [{ login: "author", email: "Author@Canonical.com" }];
  const dms: { userId: string; message: string }[] = [];
  const replies: { channelId: string; message: string; rootId?: string }[] = [];
  const models = new FakeModels({
    [config.models.sonnet!]: reviewJson("Sonnet looked"),
    [config.models.opus!]: reviewJson("Opus looked"),
    [config.models.gpt!]: reviewJson("GPT looked"),
    [config.models.grok!]: reviewJson("Grok looked"),
    [config.models.haiku!]: "- merged",
  });
  const service = new AgentsService({
    config,
    appId: 42,
    github: () => github,
    installationFor: async (owner) => {
      if (owner !== "canonical") {
        throw new Error("not installed");
      }
      return 1;
    },
    models,
    mattermost: {
      sendMessage: async (channelId, message, rootId) => {
        replies.push({ channelId, message, rootId });
      },
      sendDirectMessage: async (userId, message) => {
        dms.push({ userId, message });
      },
      getUserByEmail: async (email) =>
        email === "author@canonical.com" ? { id: "mm-author", username: "author" } : null,
      getUserByUsername: async () => null,
    },
    logger: silentLogger,
  });
  return { config, github, models, service, dms, replies };
}

const repository = { owner: { login: "canonical" }, name: "example" };

function commentEvent(body: string, login = "writer") {
  return {
    action: "created",
    installation: { id: 1 },
    repository,
    issue: { number: 7, pull_request: {} },
    comment: { id: 5, body, user: { login, type: "User" }, performed_via_github_app: null },
  };
}

// Waits for background reviews to finish.
async function settle(service: AgentsService) {
  for (let i = 0; i < 100 && service.queue.size > 0; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("webhook signatures", () => {
  test("accepts GitHub's signature and nothing else", () => {
    const { service } = setup();
    const body = Buffer.from('{"a":1}');
    const good = `sha256=${createHmac("sha256", "secret").update(body).digest("hex")}`;
    expect(service.verifySignature(body, good)).toBe(true);
    expect(service.verifySignature(Buffer.from('{"a":2}'), good)).toBe(false);
    expect(service.verifySignature(body, "sha256=00")).toBe(false);
    expect(service.verifySignature(body, undefined)).toBe(false);
  });
});

describe("comment commands", () => {
  test("a writer's review command runs, updates one comment and messages the author", async () => {
    const { github, service, dms } = setup();
    await service.handleGitHubEvent("issue_comment", commentEvent("/webbot review"));
    await settle(service);

    expect(github.reactions).toEqual([{ commentId: 5, content: "eyes" }]);
    expect(github.reviews).toHaveLength(1);
    // The status comment became the summary.
    expect(github.comments).toHaveLength(1);
    expect(github.comments[0]!.body).toContain("Asked by `writer`. Done.");
    expect(dms).toHaveLength(1);
    expect(dms[0]!.userId).toBe("mm-author");
    expect(dms[0]!.message).toContain("is done");
  });

  test("people without write access are turned away", async () => {
    const { github, service, models } = setup();
    await service.handleGitHubEvent("issue_comment", commentEvent("/webbot review", "reader"));
    await settle(service);
    expect(models.calls).toHaveLength(0);
    expect(github.comments[0]!.body).toContain("Only people with write access");
  });

  test("ordinary comments and the bot's own comments are ignored", async () => {
    const { github, service } = setup();
    await service.handleGitHubEvent("issue_comment", commentEvent("Nice work"));
    const own = commentEvent("/webbot review");
    own.comment.performed_via_github_app = { id: 42 } as never;
    await service.handleGitHubEvent("issue_comment", own);
    expect(github.comments).toHaveLength(0);
  });

  test("help, menu and mistakes get an answer", async () => {
    const { github, service } = setup();
    await service.handleGitHubEvent("issue_comment", commentEvent("/webbot help"));
    await service.handleGitHubEvent("issue_comment", commentEvent("/webbot menu"));
    await service.handleGitHubEvent("issue_comment", commentEvent("/webbot review gemini"));
    expect(github.comments.map((c) => c.body.split("\n")[0])).toEqual([
      "**Webbot reviews**",
      "### 🤖 Webbot reviews",
      expect.stringContaining("`gemini` is not a preset"),
    ]);
  });

  test("a second request while one runs is not queued twice", async () => {
    const { service } = setup();
    const first = service.start(new FakeGitHub({}), { owner: "o", repo: "r", number: 1 }, {
      preset: "quick", mode: "parallel", models: ["sonnet"], synthesize: false,
      commitBetweenSteps: false, commitBeforeHandover: false,
    }, "me");
    const second = service.start(new FakeGitHub({}), { owner: "o", repo: "r", number: 1 }, {
      preset: "quick", mode: "parallel", models: ["sonnet"], synthesize: false,
      commitBetweenSteps: false, commitBeforeHandover: false,
    }, "me");
    expect(first).toBe(true);
    expect(second).toBe(false);
    await settle(service);
  });
});

describe("the menu", () => {
  test("is posted once on a new pull request", async () => {
    const { github, service } = setup();
    const event = {
      action: "opened",
      installation: { id: 1 },
      repository,
      pull_request: {
        number: 7,
        draft: false,
        user: { login: "author", type: "User" },
        base: { repo: { default_branch: "main" } },
      },
    };
    await service.handleGitHubEvent("pull_request", event);
    await service.handleGitHubEvent("pull_request", { ...event, action: "ready_for_review" });
    expect(github.comments).toHaveLength(1);
    expect(github.comments[0]!.body).toContain("Tick a box");
  });

  test("a repository can start a preset automatically, for writers only", async () => {
    const { github, service, models } = setup();
    github.repoConfig = "reviews:\n  menu: false\n  auto: quick\n";
    const event = (login: string) => ({
      action: "opened",
      installation: { id: 1 },
      repository,
      pull_request: {
        number: 7,
        draft: false,
        user: { login, type: "User" },
        base: { repo: { default_branch: "main" } },
      },
    });
    await service.handleGitHubEvent("pull_request", event("reader"));
    await settle(service);
    expect(models.calls).toHaveLength(0);
    await service.handleGitHubEvent("pull_request", event("author"));
    await settle(service);
    expect(models.calls).toHaveLength(1);
    expect(github.comments[0]!.body).toContain("this repository's `.github/webbot.yml`");
  });

  test("ticking a preset starts it and unticks the box", async () => {
    const { config, github, service } = setup();
    const before = renderMenu(config);
    github.comments.push({ id: 9, body: before, appId: 42 });
    const after = before.replace("- [ ] **Thorough**", "- [x] **Thorough**");
    await service.handleGitHubEvent("issue_comment", {
      action: "edited",
      installation: { id: 1 },
      repository,
      issue: { number: 7, pull_request: {} },
      comment: { id: 9, body: after, performed_via_github_app: { id: 42 } },
      changes: { body: { from: before } },
      sender: { login: "writer", type: "User" },
    });
    await settle(service);

    const menu = github.comments.find((c) => c.id === 9)!;
    expect(menu.body).not.toContain("- [x] **Thorough**");
    expect(menu.body).toContain("`writer` started `thorough`");
    expect(github.reviews).toHaveLength(3);
  });
});

describe("Mattermost requests", () => {
  test("reviews from a pull request link and replies in the thread", async () => {
    const { github, service, replies } = setup();
    const answer = await service.requestFromMattermost(
      "https://github.com/canonical/example/pull/7 quick",
      "someone",
      { mattermostChannelId: "chan", mattermostRootId: "root" },
    );
    expect(answer).toContain("Started `quick`");
    await settle(service);
    expect(github.reviews).toHaveLength(1);
    expect(github.comments[0]!.body).toContain("`someone` on Mattermost");
    expect(replies).toHaveLength(1);
    expect(replies[0]).toMatchObject({ channelId: "chan", rootId: "root" });
  });

  test("does not commit from Mattermost, and needs the app installed", async () => {
    const { service } = setup();
    expect(
      await service.requestFromMattermost("https://github.com/canonical/example/pull/7 chain --fix-each", "x", {}),
    ).toContain("only review");
    expect(
      await service.requestFromMattermost("https://github.com/elsewhere/repo/pull/1", "x", {}),
    ).toContain("not installed");
    expect(await service.requestFromMattermost("not a link", "x", {})).toContain("pull request link");
  });
});

describe("finding the author on Mattermost", () => {
  const base = {
    emailDomains: ["canonical.com"],
    getUserByUsername: async (name: string) =>
      name === "mapped" ? { id: "mm-mapped", username: "mapped" } : null,
    getUserByEmail: async (email: string) =>
      email === "a@canonical.com" ? { id: "mm-a", username: "a" } : null,
  };
  const ref = { owner: "o", repo: "r", number: 1 };

  test("prefers the config mapping, then work email on the author's own commits", async () => {
    const github = new FakeGitHub({});
    github.commitEmails = [
      { login: "other", email: "a@canonical.com" },
      { login: "author", email: "a@gmail.com" },
      { login: "author", email: "A@canonical.com" },
    ];
    expect(
      await findAuthor({ ...base, github, githubToMattermost: { author: "mapped" } }, ref, "author"),
    ).toMatchObject({ id: "mm-mapped" });
    expect(
      await findAuthor({ ...base, github, githubToMattermost: {} }, ref, "author"),
    ).toMatchObject({ id: "mm-a" });
    expect(
      await findAuthor({ ...base, github, githubToMattermost: {} }, ref, "nobody"),
    ).toBeNull();
  });
});

describe("GitHub App JWT", () => {
  test("is signed with the app's key", () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
    const jwt = appJwt("123", pem, 1_700_000_000_000);
    const [header, payload, signature] = jwt.split(".");
    expect(JSON.parse(Buffer.from(payload!, "base64url").toString())).toEqual({
      iat: 1_699_999_940,
      exp: 1_700_000_540,
      iss: "123",
    });
    const valid = createVerify("RSA-SHA256")
      .update(`${header}.${payload}`)
      .verify(publicKey, Buffer.from(signature!, "base64url"));
    expect(valid).toBe(true);
  });
});

describe("ReviewQueue", () => {
  test("runs at most the limit at once", async () => {
    let running = 0;
    let peak = 0;
    const queue = new ReviewQueue(2, () => {});
    const task = () => async () => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
    };
    ["a", "b", "c", "d"].forEach((key) => queue.add(key, task()));
    for (let i = 0; i < 50 && queue.size > 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(peak).toBe(2);
    expect(queue.size).toBe(0);
  });
});
