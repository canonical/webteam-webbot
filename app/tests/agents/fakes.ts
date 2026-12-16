import type {
  GitHubClient,
  PullFile,
  PullRequest,
  ReviewComment,
} from "../../services/agents/github";
import type {
  ChatMessage,
  ChatOptions,
  ChatResult,
  ModelClient,
} from "../../services/agents/openrouter";
import { resolveAgentsConfig, type AgentsConfig } from "../../services/agents/config";

export function testConfig(overrides: AgentsConfig = {}) {
  return resolveAgentsConfig({
    enabled: true,
    dry_run: false,
    github_app: { app_id: "42", private_key: "key", webhook_secret: "secret" },
    openrouter: { api_key: "or-key" },
    ...overrides,
  });
}

export const silentLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
};

// A unified diff that adds every line of `content` to a new file.
export function addedPatch(content: string): string {
  const lines = content.replace(/\n$/, "").split("\n");
  return [`@@ -0,0 +1,${lines.length} @@`, ...lines.map((l) => `+${l}`)].join(
    "\n",
  );
}

// An in-memory pull request whose files change when the bot commits.
export class FakeGitHub implements GitHubClient {
  files: Record<string, string>;
  headSha = "sha-0";
  commits: { branch: string; parent: string; files: Record<string, string>; message: string }[] = [];
  reviews: { commit_id: string; body: string; comments: ReviewComment[] }[] = [];
  comments: { id: number; body: string; appId: number | null }[] = [];
  reactions: { commentId: number; content: string }[] = [];
  permissions: Record<string, string> = {};
  commitEmails: { login: string | null; email: string | null }[] = [];
  repoConfig: string | null = null;
  pullOverrides: Partial<PullRequest> = {};
  private nextId = 100;

  constructor(files: Record<string, string>) {
    this.files = { ...files };
  }

  async getPull(): Promise<PullRequest> {
    return {
      number: 7,
      title: "Add a helper",
      body: "Adds a helper.",
      state: "open",
      draft: false,
      html_url: "https://github.com/canonical/example/pull/7",
      user: { login: "author", type: "User" },
      head: {
        ref: "feature",
        sha: this.headSha,
        repo: { full_name: "canonical/example" },
      },
      base: {
        ref: "main",
        repo: { full_name: "canonical/example", default_branch: "main" },
      },
      ...this.pullOverrides,
    };
  }

  async listFiles(): Promise<PullFile[]> {
    return Object.entries(this.files).map(([filename, content]) => ({
      filename,
      status: "added",
      patch: addedPatch(content),
      additions: content.split("\n").length,
      deletions: 0,
    }));
  }

  async getFile(_o: string, _r: string, path: string): Promise<string | null> {
    if (path === ".github/webbot.yml") {
      return this.repoConfig;
    }
    return this.files[path] ?? null;
  }

  async getPermission(_o: string, _r: string, login: string) {
    return this.permissions[login] ?? "none";
  }

  async listCommitEmails() {
    return this.commitEmails;
  }

  async createReview(
    _o: string,
    _r: string,
    _n: number,
    review: { commit_id: string; body: string; comments: ReviewComment[] },
  ) {
    this.reviews.push(review);
  }

  async listComments() {
    return this.comments;
  }

  async createComment(_o: string, _r: string, _n: number, body: string) {
    const id = this.nextId++;
    this.comments.push({ id, body, appId: 42 });
    return id;
  }

  async updateComment(_o: string, _r: string, id: number, body: string) {
    const comment = this.comments.find((c) => c.id === id);
    if (comment) {
      comment.body = body;
    }
  }

  async addReaction(_o: string, _r: string, commentId: number, content: string) {
    this.reactions.push({ commentId, content });
  }

  async commitFiles(
    _o: string,
    _r: string,
    branch: string,
    parentSha: string,
    files: Record<string, string>,
    message: string,
  ) {
    if (parentSha !== this.headSha) {
      throw new Error("branch moved");
    }
    this.commits.push({ branch, parent: parentSha, files, message });
    Object.assign(this.files, files);
    this.headSha = `sha-${this.commits.length}`;
    return this.headSha;
  }
}

type Responder = (messages: ChatMessage[], options?: ChatOptions) => string | Error;

// Answers each model from a script, and records what it was asked.
export class FakeModels implements ModelClient {
  calls: { modelId: string; messages: ChatMessage[]; options?: ChatOptions }[] = [];

  constructor(
    private answers: Record<string, Responder | string>,
    private cost = 0.01,
  ) {}

  async chat(
    modelId: string,
    messages: ChatMessage[],
    options?: ChatOptions,
  ): Promise<ChatResult> {
    this.calls.push({ modelId, messages, options });
    const answer = this.answers[modelId];
    if (answer === undefined) {
      throw new Error(`No answer scripted for ${modelId}`);
    }
    const content = typeof answer === "string" ? answer : answer(messages, options);
    if (content instanceof Error) {
      throw content;
    }
    return { content, costUsd: this.cost };
  }
}

export function reviewJson(
  summary: string,
  findings: {
    path: string;
    line: number;
    title?: string;
    severity?: string;
    suggestion?: { old: string; new: string } | null;
  }[] = [],
): string {
  return JSON.stringify({
    summary,
    findings: findings.map((f) => ({
      severity: "bug",
      title: "A problem",
      body: "It is wrong.",
      suggestion: null,
      ...f,
    })),
  });
}
