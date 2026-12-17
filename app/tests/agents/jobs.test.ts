import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import express from "express";
import type { Server } from "http";
import { AgentControls } from "../../services/agents/controls";
import type { JiraPort, JiraUser, Ticket } from "../../services/agents/jira";
import { proposal } from "../../services/agents/jobs/messages";
import { SkillsService, type Person } from "../../services/agents/jobs/service";
import {
  sign,
  signature,
  verify,
  type JobRecord,
  type JobResult,
  type WorkerPort,
} from "../../services/agents/jobs/worker";
import { SkillRegistry } from "../../services/agents/skills/registry";
import { router as agentJobsRouter } from "../../routes/webhooks/agentJobs";
import { FakeGitHub, MemoryFiles, silentLogger, testConfig, ticket } from "./fakes";

describe("worker protocol", () => {
  test("signs exactly like the Python worker", () => {
    // From worker/protocol.py: signature("s3cret", "1700000000", "post",
    // "/webhooks/agent-jobs", '{"id": "job-abc-123456", "status": "ready"}')
    expect(
      signature("s3cret", "1700000000", "post", "/webhooks/agent-jobs", '{"id": "job-abc-123456", "status": "ready"}'),
    ).toBe("sha256=131050b1bd50ca37ea9d1d46f92f3a259b6e6669974981fc1a06b1f61bf467ad");
  });

  test("refuses a wrong secret, path, body, or an old timestamp", () => {
    const now = 1_700_000_000_000;
    const headers = sign("s3cret", "POST", "/jobs", "{}", now);
    const given = { timestamp: headers["X-Webbot-Timestamp"], signature: headers["X-Webbot-Signature"] };
    expect(verify("s3cret", given, "POST", "/jobs", "{}", now)).toBe(true);
    expect(verify("other", given, "POST", "/jobs", "{}", now)).toBe(false);
    expect(verify("s3cret", given, "POST", "/jobs/x", "{}", now)).toBe(false);
    expect(verify("s3cret", given, "POST", "/jobs", "{ }", now)).toBe(false);
    expect(verify("s3cret", given, "POST", "/jobs", "{}", now + 301_000)).toBe(false);
    expect(verify("", given, "POST", "/jobs", "{}", now)).toBe(false);
  });
});

const SKILL_YAML = `
name: create-ticket-pr
summary: Turn a Jira ticket into a draft PR
kind: change
input: jira-ticket
triggers: {jira: create-ticket-pr, mattermost: ticket-pr}
repo: {choose: graph, allow: ["canonical/*"]}
worker:
  instructions: worker.md
  include: [references/safety.md]
  checks: ["yarn test*"]
approval: requester
output: {pull_request: draft, review: quick}
`;

const FILES = {
  "create-ticket-pr/SKILL.md": "---\nname: create-ticket-pr\n---\n",
  "create-ticket-pr/skill.yaml": SKILL_YAML,
  "create-ticket-pr/worker.md": "Do the ticket.",
  "create-ticket-pr/references/safety.md": "Be careful.",
  "find-repo/SKILL.md": "---\nname: find-repo\n---\n",
  "find-repo/skill.yaml": `
name: find-repo
summary: Say which repository a ticket is about
kind: answer
input: jira-ticket
triggers: {mattermost: find-repo}
repo: {choose: graph, allow: ["*/*"]}
approval: none
output: {pull_request: none, review: none}
`,
};

class FakeJira implements JiraPort {
  tickets: Record<string, Ticket> = { "WD-123": ticket() };
  users: Record<string, JiraUser> = {};
  async getIssue(key: string) {
    const found = this.tickets[key];
    if (!found) throw Object.assign(new Error("Not found"), { status: 404 });
    return found;
  }
  async getUser(accountId: string) {
    return this.users[accountId] ?? null;
  }
}

class FakeWorker implements WorkerPort {
  specs: any[] = [];
  records = new Map<string, JobRecord>();
  cancelled: string[] = [];
  async submit(spec: any) {
    this.specs.push(spec);
    this.records.set(spec.id, { id: spec.id, status: "running" });
  }
  async get(id: string) {
    return this.records.get(id) ?? null;
  }
  async cancel(id: string) {
    this.cancelled.push(id);
  }
  // The worker finishes the latest job.
  finish(overrides: Partial<JobResult> = {}): JobResult {
    const spec = this.specs.at(-1);
    const result: JobResult = {
      id: spec.id,
      status: "ready",
      skill: spec.skill.name,
      repo: spec.repo.full_name,
      ticket: spec.ticket.key,
      context: spec.context,
      model: spec.skill.model,
      base_sha: "sha-0",
      base_branch: "main",
      summary: "Pointed the footer link at /about.",
      branch_slug: "fix-footer-link",
      commit_message: "fix: Point the footer link at /about\n\nFixes WD-123",
      pr: { title: "fix: Point the footer link at /about", body: "## Done\n\n- Fixed the link" },
      changes: [
        { path: "templates/footer.html", status: "modified", content: "<a href=\"/about\">About</a>\n", binary: false, protected: false },
        { path: "package.json", status: "modified", content: "{}\n", binary: false, protected: true },
      ],
      protected: ["package.json"],
      binary: [],
      diff: "--- a/templates/footer.html\n+++ b/templates/footer.html\n@@ -1 +1 @@\n-<a href=\"#\">About</a>\n+<a href=\"/about\">About</a>\n",
      diffstat: " templates/footer.html | 2 +-",
      checks: [{ command: "yarn test", status: "passed", output_tail: "ok" }],
      cost_usd: 0.42,
      steps: 9,
      ...overrides,
    };
    this.records.set(spec.id, { id: spec.id, status: result.status, result });
    return result;
  }
}

class FakeMattermost {
  dms: { userId: string; message: string }[] = [];
  posts: { channelId: string; message: string; rootId?: string }[] = [];
  users = [{ id: "mm-sam", username: "sam", email: "sam@example.com" }];
  async sendMessage(channelId: string, message: string, rootId?: string) {
    this.posts.push({ channelId, message, rootId });
  }
  async sendDirectMessage(userId: string, message: string) {
    this.dms.push({ userId, message });
  }
  async getUserByEmail(email: string) {
    return this.users.find((u) => u.email === email) ?? null;
  }
  async getUserByUsername(username: string) {
    return this.users.find((u) => u.username === username) ?? null;
  }
}

const sam: Person = { id: "mm-sam", username: "sam", email: "sam@example.com" };
const kim: Person = { id: "mm-kim", username: "kim" };

let github: FakeGitHub;
let worker: FakeWorker;
let jira: FakeJira;
let mattermost: FakeMattermost;
let controls: AgentControls;
let reviews: { ref: unknown; preset: string }[];
let clock: number;

async function makeService(overrides: Record<string, unknown> = {}, deps: Record<string, unknown> = {}) {
  const config = testConfig({
    worker: { url: "http://127.0.0.1:8090", secret: "s3cret", callback_url: "http://127.0.0.1:3000/webhooks/agent-jobs" },
    jira: { site: "https://example.atlassian.net", email: "bot@example.com", api_token: "t", webhook_token: "hook" },
    audit_channel_id: "audit",
    ...overrides,
  });
  const registry = await SkillRegistry.load(new MemoryFiles(FILES), {
    models: Object.keys(config.models),
    presets: Object.keys(config.presets),
  });
  expect(registry.problems).toEqual([]);
  controls = new AgentControls(config.maxDailyCostUsd, { channelId: "audit", sink: mattermost, dryRun: config.dryRun });
  return new SkillsService({
    config,
    controls,
    skills: () => registry,
    graph: () => null,
    mattermost,
    logger: silentLogger,
    jira,
    worker,
    github: { client: async () => github, readToken: async () => "read-only-token" },
    reviews: {
      startPreset: (_github, ref, preset) => {
        reviews.push({ ref, preset });
        return true;
      },
    },
    now: () => clock,
    ...deps,
  });
}

beforeEach(() => {
  github = new FakeGitHub({});
  worker = new FakeWorker();
  jira = new FakeJira();
  mattermost = new FakeMattermost();
  reviews = [];
  clock = 1_765_000_000_000;
});

describe("SkillsService", () => {
  test("starts a job with the skill, a read-only token and the ticket", async () => {
    const service = await makeService();
    const reply = await service.fromMattermost("ticket-pr", ["WD-123", "repo=canonical/example"], sam, { channelId: "town", rootId: "p1" });
    expect(reply).toContain("Working on WD-123 in canonical/example");
    expect(reply).toContain("Nothing is pushed before you say yes");
    const spec = worker.specs[0];
    expect(spec.id).toMatch(/^job-[a-z0-9]+-[a-f0-9]{6}$/);
    expect(spec.skill).toMatchObject({
      name: "create-ticket-pr",
      instructions: "Do the ticket.",
      include: [{ path: "references/safety.md", text: "Be careful." }],
      model: testConfig().models.sonnet,
      checks: ["yarn test*"],
    });
    expect(spec.repo).toEqual({ full_name: "canonical/example", default_branch: "main", private: false, token: "read-only-token" });
    expect(spec.ticket.text).toContain("WD-123: Fix the broken footer link");
    expect(spec.context.requester).toEqual({ id: "mm-sam", username: "sam" });
    expect(mattermost.posts.some((p) => p.channelId === "audit" && p.message.includes("WD-123"))).toBe(true);
  });

  test("takes a ticket link as well as a key", async () => {
    const service = await makeService();
    await service.fromMattermost("ticket-pr", ["https://example.atlassian.net/browse/WD-123", "repo=canonical/example"], sam, {});
    expect(worker.specs[0].ticket.key).toBe("WD-123");
  });

  test("leaves commands that aren't skills to others", async () => {
    const service = await makeService();
    expect(await service.fromMattermost("vanguard", [], sam, {})).toBeNull();
  });

  test("stops before the worker when intake says no", async () => {
    jira.tickets["WD-123"] = ticket({ labels: ["copy-update"] });
    const service = await makeService();
    const reply = await service.fromMattermost("ticket-pr", ["WD-123", "repo=canonical/example"], sam, {});
    expect(reply).toContain("I won't start WD-123");
    expect(reply).toContain("copy or page work");
    expect(worker.specs).toEqual([]);
  });

  test("refuses repositories outside the skill's allow list", async () => {
    const service = await makeService();
    const reply = await service.fromMattermost("ticket-pr", ["WD-123", "repo=someone/else"], sam, {});
    expect(reply).toContain("isn't allowed to work on someone/else");
    expect(worker.specs).toEqual([]);
  });

  test("needs the graph to pick a repository it wasn't given", async () => {
    const service = await makeService();
    const reply = await service.fromMattermost("ticket-pr", ["WD-123"], sam, {});
    expect(reply).toContain("repository index isn't loaded");
  });

  test("does nothing while paused", async () => {
    const service = await makeService();
    controls.pause("kim");
    const reply = await service.fromMattermost("ticket-pr", ["WD-123", "repo=canonical/example"], sam, {});
    expect(reply).toContain("paused");
    expect(worker.specs).toEqual([]);
  });

  test("sends the proposal to the requester alone, and a short note in the thread", async () => {
    const service = await makeService();
    await service.fromMattermost("ticket-pr", ["WD-123", "repo=canonical/example"], sam, { channelId: "town", rootId: "p1" });
    const result = worker.finish();
    await service.onJobFinished(result.id);
    expect(mattermost.dms).toHaveLength(1);
    const dm = mattermost.dms[0]!;
    expect(dm.userId).toBe("mm-sam");
    expect(dm.message).toContain("`WD-123-fix-footer-link`");
    expect(dm.message).toContain("fix: Point the footer link at /about");
    expect(dm.message).toContain("+<a href=\"/about\">About</a>");
    expect(dm.message).toContain("protected files");
    expect(dm.message).toContain(`!approve ${result.id}`);
    const note = mattermost.posts.find((p) => p.channelId === "town")!;
    expect(note.rootId).toBe("p1");
    expect(note.message).not.toContain("About</a>");
    expect(controls.spentToday()).toBeCloseTo(0.42);
  });

  test("approving pushes a branch, commits without protected files, and opens a draft", async () => {
    const service = await makeService();
    await service.fromMattermost("ticket-pr", ["WD-123", "repo=canonical/example"], sam, {});
    const result = worker.finish();
    await service.onJobFinished(result.id);

    expect(await service.approve(result.id, kim, false)).toContain("Only sam");
    const reply = await service.approve(result.id, sam, false);
    expect(reply).toContain("Opened the draft PR https://github.com/canonical/example/pull/101");
    expect(reply).toContain("I left out package.json");
    expect(reply).toContain("quick model review");
    expect(github.branches["WD-123-fix-footer-link"]).toBe("sha-1");
    expect(github.commits[0]).toMatchObject({
      branch: "WD-123-fix-footer-link",
      parent: "sha-0",
      files: { "templates/footer.html": "<a href=\"/about\">About</a>\n" },
      message: result.commit_message,
    });
    expect(github.pulls[0]).toMatchObject({ head: "WD-123-fix-footer-link", base: "main", draft: true, title: result.pr!.title });
    expect(reviews).toEqual([{ ref: { owner: "canonical", repo: "example", number: 101 }, preset: "quick" }]);
    expect(await service.approve(result.id, sam, false)).toContain("isn't waiting for approval");
  });

  test("includes protected files only when asked, and never reuses a branch", async () => {
    const service = await makeService();
    await service.fromMattermost("ticket-pr", ["WD-123", "repo=canonical/example"], sam, {});
    const result = worker.finish();
    await service.onJobFinished(result.id);
    github.branches["WD-123-fix-footer-link"] = "someone-elses";
    await service.approve(result.id, sam, true);
    expect(github.pulls[0]!.head).toBe("WD-123-fix-footer-link-2");
    expect(Object.keys(github.commits[0]!.files).sort()).toEqual(["package.json", "templates/footer.html"]);
    expect(github.branches["WD-123-fix-footer-link"]).toBe("someone-elses");
  });

  test("an approval after the waiting time has expired", async () => {
    const service = await makeService({ approval_hours: 1 });
    await service.fromMattermost("ticket-pr", ["WD-123", "repo=canonical/example"], sam, {});
    const result = worker.finish();
    await service.onJobFinished(result.id);
    clock += 2 * 3_600_000;
    expect(await service.approve(result.id, sam, false)).toContain("expired");
    expect(github.pulls).toEqual([]);
  });

  test("refuses binary changes", async () => {
    const service = await makeService();
    await service.fromMattermost("ticket-pr", ["WD-123", "repo=canonical/example"], sam, {});
    const result = worker.finish({ binary: ["static/logo.png"] });
    await service.onJobFinished(result.id);
    expect(await service.approve(result.id, sam, false)).toContain("binary files");
    expect(github.commits).toEqual([]);
  });

  test("a dry run says what it would push and pushes nothing", async () => {
    const service = await makeService({ dry_run: true });
    await service.fromMattermost("ticket-pr", ["WD-123", "repo=canonical/example"], sam, {});
    const result = worker.finish();
    await service.onJobFinished(result.id);
    expect(mattermost.dms).toEqual([]);
    const reply = await service.approve(result.id, sam, false);
    expect(reply).toContain("Dry run: I'd push 1 file(s) to `WD-123-fix-footer-link`");
    expect(github.branches).toEqual({});
    expect(github.pulls).toEqual([]);
  });

  test("a stopped job explains why, and can't be approved", async () => {
    const service = await makeService();
    await service.fromMattermost("ticket-pr", ["WD-123", "repo=canonical/example"], sam, {});
    const result = worker.finish({ status: "stopped", stop_reason: "The ticket doesn't say which link.", changes: [] });
    await service.onJobFinished(result.id);
    expect(mattermost.dms[0]!.message).toContain("The ticket doesn't say which link.");
    expect(await service.approve(result.id, sam, false)).toContain("isn't waiting for approval");
  });

  test("rejecting a running job cancels it", async () => {
    const service = await makeService();
    await service.fromMattermost("ticket-pr", ["WD-123", "repo=canonical/example"], sam, {});
    const id = worker.specs[0].id;
    expect(await service.reject(id, kim)).toContain("Only sam");
    expect(await service.reject(id, sam)).toContain("Nothing was pushed");
    expect(worker.cancelled).toEqual([id]);
  });

  test("a restarted webbot rebuilds the job from the worker's record", async () => {
    const first = await makeService();
    await first.fromMattermost("ticket-pr", ["WD-123", "repo=canonical/example"], sam, {});
    const result = worker.finish();
    const second = await makeService();
    await second.onJobFinished(result.id);
    expect(mattermost.dms[0]!.userId).toBe("mm-sam");
    expect(await second.approve(result.id, sam, false)).toContain("Opened the draft PR");
  });

  test("a Jira automation starts a job for the person who triggered it", async () => {
    jira.users["acc-sam"] = { accountId: "acc-sam", displayName: "Sam", email: "sam@example.com" };
    const service = await makeService();
    expect(await service.fromJira({ skill: "nope", issue: "WD-123", requester: "acc-sam" })).toMatchObject({ status: 404 });
    expect(await service.fromJira({ skill: "create-ticket-pr", issue: "not a key", requester: "acc-sam" })).toMatchObject({ status: 400 });
    expect(await service.fromJira({ skill: "create-ticket-pr", issue: "WD-123", requester: "acc-nobody" })).toMatchObject({
      status: 202,
      message: "No Mattermost user for the requester",
    });
    expect(await service.fromJira({ skill: "create-ticket-pr", issue: "WD-123", requester: "acc-sam" })).toEqual({
      status: 202,
      message: "Started",
    });
    // No graph in this test, so the reply asks which repository.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(mattermost.dms.at(-1)).toMatchObject({ userId: "mm-sam" });
    expect(mattermost.dms.at(-1)!.message).toContain("repository index");
  });

  test("an answer skill replies with the route and spends nothing", async () => {
    const service = await makeService({}, { graph: () => null });
    expect(await service.fromMattermost("find-repo", ["WD-123"], sam, {})).toContain("repository index");
    expect(worker.specs).toEqual([]);
  });

  test("lists skill commands and status", async () => {
    const service = await makeService();
    expect(service.commands().map((c) => c.command)).toEqual(["ticket-pr", "find-repo"]);
    await service.fromMattermost("ticket-pr", ["WD-123", "repo=canonical/example"], sam, {});
    expect(service.status()).toContain("1 running");
  });
});

describe("proposal", () => {
  test("stays under Mattermost's post limit with a huge diff", () => {
    const result = {
      id: "job-x-abcdef",
      status: "ready",
      skill: "create-ticket-pr",
      repo: "canonical/example",
      context: {},
      model: "m",
      base_sha: "sha-0",
      base_branch: "main",
      changes: [],
      checks: [],
      cost_usd: 0,
      steps: 1,
      diff: "+x\n".repeat(20_000),
      pr: { title: "t", body: "b" },
    } as JobResult;
    const text = proposal(result, { ticket: "WD-1", isPrivate: false, approvalHours: 72 });
    expect(text.length).toBeLessThan(16_000);
    expect(text).toContain("more characters of diff");
    expect(text).toContain("!approve job-x-abcdef");
  });
});

describe("POST /webhooks/agent-jobs and /webhooks/jira", () => {
  let server: Server;
  let base: string;
  const finished: string[] = [];
  const started: unknown[] = [];
  const skills = {
    config: testConfig({
      worker: { url: "http://127.0.0.1:8090", secret: "s3cret", callback_url: "https://webbot.example.com/webhooks/agent-jobs" },
      jira: { site: "https://example.atlassian.net", email: "e", api_token: "t", webhook_token: "hook-token" },
    }),
    onJobFinished: async (id: string) => {
      finished.push(id);
    },
    fromJira: async (body: unknown) => {
      started.push(body);
      return { status: 202, message: "Started" };
    },
  };

  beforeAll(async () => {
    const app = express();
    app.use(["/webhooks/github-app", "/webhooks/agent-jobs"], express.raw({ type: "*/*" }));
    app.use(express.json());
    app.locals.skills = skills;
    app.use("/webhooks", agentJobsRouter);
    server = app.listen(0);
    await new Promise((resolve) => server.once("listening", resolve));
    const address = server.address();
    base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  });

  afterAll(() => {
    server.close();
  });

  test("takes a callback signed for the configured path", async () => {
    const body = JSON.stringify({ id: "job-abc-123456", status: "ready" });
    const response = await fetch(`${base}/webhooks/agent-jobs`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...sign("s3cret", "POST", "/webhooks/agent-jobs", body) },
      body,
    });
    expect(response.status).toBe(202);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(finished).toEqual(["job-abc-123456"]);
  });

  test("refuses an unsigned or tampered callback", async () => {
    const body = JSON.stringify({ id: "job-abc-123456" });
    const headers = sign("s3cret", "POST", "/webhooks/agent-jobs", body);
    for (const [h, b] of [
      [{}, body],
      [headers, JSON.stringify({ id: "job-abc-654321" })],
      [sign("wrong", "POST", "/webhooks/agent-jobs", body), body],
    ] as const) {
      const response = await fetch(`${base}/webhooks/agent-jobs`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...h },
        body: b,
      });
      expect(response.status).toBe(401);
    }
  });

  test("a Jira automation needs the shared token", async () => {
    const body = JSON.stringify({ skill: "create-ticket-pr", issue: "WD-1", requester: "acc" });
    const bad = await fetch(`${base}/webhooks/jira`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Webbot-Token": "nope" },
      body,
    });
    expect(bad.status).toBe(401);
    const good = await fetch(`${base}/webhooks/jira`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Webbot-Token": "hook-token" },
      body,
    });
    expect(good.status).toBe(202);
    expect(started).toEqual([{ skill: "create-ticket-pr", issue: "WD-1", requester: "acc" }]);
  });
});
