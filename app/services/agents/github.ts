import { createSign } from "crypto";
import { httpRequest } from "./http";

const API = "https://api.github.com";

export class GitHubError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
  }
}

export interface PullRequest {
  number: number;
  title: string;
  body: string | null;
  state: string;
  draft: boolean;
  html_url: string;
  user: { login: string; type: string };
  head: { ref: string; sha: string; repo: { full_name: string } | null };
  base: { ref: string; repo: { full_name: string; default_branch: string } };
}

export interface PullFile {
  filename: string;
  status: string;
  patch?: string;
  additions: number;
  deletions: number;
}

export interface ReviewComment {
  path: string;
  line: number;
  start_line?: number;
  side: "RIGHT";
  start_side?: "RIGHT";
  body: string;
}

// Everything reviews need from GitHub, so tests can pass in a fake.
export interface GitHubClient {
  getPull(owner: string, repo: string, number: number): Promise<PullRequest>;
  listFiles(owner: string, repo: string, number: number): Promise<PullFile[]>;
  // The file's text at `ref`, or null if it does not exist there.
  getFile(
    owner: string,
    repo: string,
    path: string,
    ref: string,
  ): Promise<string | null>;
  getPermission(owner: string, repo: string, login: string): Promise<string>;
  listCommitEmails(
    owner: string,
    repo: string,
    number: number,
  ): Promise<{ login: string | null; email: string | null }[]>;
  createReview(
    owner: string,
    repo: string,
    number: number,
    review: { commit_id: string; body: string; comments: ReviewComment[] },
  ): Promise<void>;
  // The pull request's conversation comments, oldest first.
  listComments(
    owner: string,
    repo: string,
    number: number,
  ): Promise<{ id: number; body: string; appId: number | null }[]>;
  createComment(
    owner: string,
    repo: string,
    number: number,
    body: string,
  ): Promise<number>;
  updateComment(
    owner: string,
    repo: string,
    id: number,
    body: string,
  ): Promise<void>;
  addReaction(
    owner: string,
    repo: string,
    commentId: number,
    content: "eyes" | "+1" | "confused",
  ): Promise<void>;
  // Commits the new contents of these files on top of `parentSha` and moves
  // the branch to it, failing if the branch has moved since. A null content
  // deletes the file.
  commitFiles(
    owner: string,
    repo: string,
    branch: string,
    parentSha: string,
    files: Record<string, string | null>,
    message: string,
  ): Promise<string>;
  getRepo(owner: string, repo: string): Promise<RepoInfo>;
  // Paths of every file at `ref`.
  listTree(owner: string, repo: string, ref: string): Promise<string[]>;
  // The commit a branch points at, or null if there is no such branch.
  getBranchSha(owner: string, repo: string, branch: string): Promise<string | null>;
  createBranch(owner: string, repo: string, branch: string, sha: string): Promise<void>;
  createPull(
    owner: string,
    repo: string,
    pull: { title: string; body: string; head: string; base: string; draft: boolean },
  ): Promise<{ number: number; html_url: string }>;
}

export interface RepoInfo {
  full_name: string;
  private: boolean;
  default_branch: string;
  archived: boolean;
}

export function appJwt(appId: string, privateKey: string, now = Date.now()) {
  const encode = (value: object) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const seconds = Math.floor(now / 1000);
  // Backdated a minute for clock drift; GitHub allows at most ten minutes.
  const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({
    iat: seconds - 60,
    exp: seconds + 9 * 60,
    iss: appId,
  })}`;
  const signature = createSign("RSA-SHA256")
    .update(unsigned)
    .sign(privateKey)
    .toString("base64url");
  return `${unsigned}.${signature}`;
}

async function call<T>(
  token: string,
  method: string,
  path: string,
  body?: unknown,
  accept = "application/vnd.github+json",
): Promise<T> {
  const response = await httpRequest(`${API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: accept,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "canonical-webbot",
      ...(body !== undefined && { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    timeoutMs: 60_000,
  });
  if (!response.ok) {
    throw new GitHubError(
      `${method} ${path}: ${response.status} ${response.text.slice(0, 300)}`,
      response.status,
    );
  }
  if (response.status === 204 || response.text === "") {
    return undefined as T;
  }
  if (accept.endsWith("raw+json")) {
    return response.text as T;
  }
  return JSON.parse(response.text) as T;
}

// Installation tokens for the bot's GitHub App, cached until shortly before
// they expire.
export class GitHubApp {
  private tokens = new Map<number, { token: string; expires: number }>();

  constructor(
    private appId: string,
    private privateKey: string,
  ) {}

  async installationFor(owner: string, repo: string): Promise<number> {
    const jwt = appJwt(this.appId, this.privateKey);
    const installation = await call<{ id: number }>(
      jwt,
      "GET",
      `/repos/${owner}/${repo}/installation`,
    );
    return installation.id;
  }

  async token(installationId: number): Promise<string> {
    const cached = this.tokens.get(installationId);
    if (cached && cached.expires - Date.now() > 5 * 60_000) {
      return cached.token;
    }
    const jwt = appJwt(this.appId, this.privateKey);
    const result = await call<{ token: string; expires_at: string }>(
      jwt,
      "POST",
      `/app/installations/${installationId}/access_tokens`,
    );
    this.tokens.set(installationId, {
      token: result.token,
      expires: Date.parse(result.expires_at),
    });
    return result.token;
  }

  client(installationId: number): GitHubClient {
    return new RestClient(() => this.token(installationId));
  }

  // A short-lived token that can only read one repository's contents, for
  // a worker to clone it with. Workers never get a token that can write.
  async readOnlyToken(installationId: number, repo: string): Promise<string> {
    const jwt = appJwt(this.appId, this.privateKey);
    const result = await call<{ token: string }>(
      jwt,
      "POST",
      `/app/installations/${installationId}/access_tokens`,
      { repositories: [repo], permissions: { contents: "read", metadata: "read" } },
    );
    return result.token;
  }
}

// A client with a fixed token, e.g. a person's own, for trying reviews
// locally (scripts/review-pr.ts).
export function tokenClient(token: string): GitHubClient {
  return new RestClient(async () => token);
}

class RestClient implements GitHubClient {
  constructor(private getToken: () => Promise<string>) {}

  private async request<T>(
    method: string,
    path: string,
    body?: unknown,
    accept?: string,
  ): Promise<T> {
    return call<T>(await this.getToken(), method, path, body, accept);
  }

  getPull(owner: string, repo: string, number: number) {
    return this.request<PullRequest>(
      "GET",
      `/repos/${owner}/${repo}/pulls/${number}`,
    );
  }

  async listFiles(owner: string, repo: string, number: number) {
    const files: PullFile[] = [];
    // GitHub lists at most 3000 files, 100 a page.
    for (let page = 1; page <= 30; page++) {
      const batch = await this.request<PullFile[]>(
        "GET",
        `/repos/${owner}/${repo}/pulls/${number}/files?per_page=100&page=${page}`,
      );
      files.push(...batch);
      if (batch.length < 100) {
        break;
      }
    }
    return files;
  }

  async getFile(owner: string, repo: string, path: string, ref: string) {
    try {
      return await this.request<string>(
        "GET",
        `/repos/${owner}/${repo}/contents/${path
          .split("/")
          .map(encodeURIComponent)
          .join("/")}?ref=${encodeURIComponent(ref)}`,
        undefined,
        "application/vnd.github.raw+json",
      );
    } catch (error) {
      if (error instanceof GitHubError && error.status === 404) {
        return null;
      }
      throw error;
    }
  }

  async getPermission(owner: string, repo: string, login: string) {
    try {
      const result = await this.request<{ permission: string }>(
        "GET",
        `/repos/${owner}/${repo}/collaborators/${encodeURIComponent(login)}/permission`,
      );
      return result.permission;
    } catch (error) {
      if (error instanceof GitHubError && error.status === 404) {
        return "none";
      }
      throw error;
    }
  }

  async listCommitEmails(owner: string, repo: string, number: number) {
    const commits = await this.request<
      {
        author: { login: string } | null;
        commit: { author: { email: string } | null };
      }[]
    >("GET", `/repos/${owner}/${repo}/pulls/${number}/commits?per_page=100`);
    return commits.map((commit) => ({
      login: commit.author?.login ?? null,
      email: commit.commit.author?.email ?? null,
    }));
  }

  async createReview(
    owner: string,
    repo: string,
    number: number,
    review: { commit_id: string; body: string; comments: ReviewComment[] },
  ) {
    await this.request("POST", `/repos/${owner}/${repo}/pulls/${number}/reviews`, {
      ...review,
      event: "COMMENT",
    });
  }

  async listComments(owner: string, repo: string, number: number) {
    const comments: { id: number; body: string; appId: number | null }[] = [];
    for (let page = 1; page <= 10; page++) {
      const batch = await this.request<
        {
          id: number;
          body: string | null;
          performed_via_github_app: { id: number } | null;
        }[]
      >(
        "GET",
        `/repos/${owner}/${repo}/issues/${number}/comments?per_page=100&page=${page}`,
      );
      comments.push(
        ...batch.map((comment) => ({
          id: comment.id,
          body: comment.body ?? "",
          appId: comment.performed_via_github_app?.id ?? null,
        })),
      );
      if (batch.length < 100) {
        break;
      }
    }
    return comments;
  }

  async createComment(owner: string, repo: string, number: number, body: string) {
    const comment = await this.request<{ id: number }>(
      "POST",
      `/repos/${owner}/${repo}/issues/${number}/comments`,
      { body },
    );
    return comment.id;
  }

  async updateComment(owner: string, repo: string, id: number, body: string) {
    await this.request(
      "PATCH",
      `/repos/${owner}/${repo}/issues/comments/${id}`,
      { body },
    );
  }

  async addReaction(
    owner: string,
    repo: string,
    commentId: number,
    content: "eyes" | "+1" | "confused",
  ) {
    await this.request(
      "POST",
      `/repos/${owner}/${repo}/issues/comments/${commentId}/reactions`,
      { content },
    );
  }

  async commitFiles(
    owner: string,
    repo: string,
    branch: string,
    parentSha: string,
    files: Record<string, string | null>,
    message: string,
  ) {
    const base = `/repos/${owner}/${repo}/git`;
    const parent = await this.request<{ tree: { sha: string } }>(
      "GET",
      `${base}/commits/${parentSha}`,
    );
    // Keep each file's mode, so an executable script stays executable.
    const tree = await this.request<{
      tree: { path: string; mode: string }[];
    }>("GET", `${base}/trees/${parent.tree.sha}?recursive=1`);
    const modes = new Map(tree.tree.map((entry) => [entry.path, entry.mode]));

    const newTree = await this.request<{ sha: string }>("POST", `${base}/trees`, {
      base_tree: parent.tree.sha,
      tree: Object.entries(files).map(([path, content]) =>
        content === null
          ? { path, mode: modes.get(path) ?? "100644", type: "blob", sha: null }
          : { path, mode: modes.get(path) ?? "100644", type: "blob", content },
      ),
    });
    const commit = await this.request<{ sha: string }>("POST", `${base}/commits`, {
      message,
      tree: newTree.sha,
      parents: [parentSha],
    });
    // Not forced: if someone pushed since parentSha, this fails rather than
    // dropping their commits.
    await this.request("PATCH", `${base}/refs/heads/${branch}`, {
      sha: commit.sha,
      force: false,
    });
    return commit.sha;
  }

  getRepo(owner: string, repo: string) {
    return this.request<RepoInfo>("GET", `/repos/${owner}/${repo}`);
  }

  async listTree(owner: string, repo: string, ref: string) {
    const tree = await this.request<{
      tree: { path: string; type: string }[];
      truncated: boolean;
    }>("GET", `/repos/${owner}/${repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`);
    if (tree.truncated) {
      throw new Error(`${owner}/${repo} has too many files to list in one go`);
    }
    return tree.tree.filter((e) => e.type === "blob").map((e) => e.path);
  }

  async getBranchSha(owner: string, repo: string, branch: string) {
    try {
      const ref = await this.request<{ object: { sha: string } }>(
        "GET",
        `/repos/${owner}/${repo}/git/ref/heads/${branch
          .split("/")
          .map(encodeURIComponent)
          .join("/")}`,
      );
      return ref.object.sha;
    } catch (error) {
      if (error instanceof GitHubError && error.status === 404) {
        return null;
      }
      throw error;
    }
  }

  async createBranch(owner: string, repo: string, branch: string, sha: string) {
    await this.request("POST", `/repos/${owner}/${repo}/git/refs`, {
      ref: `refs/heads/${branch}`,
      sha,
    });
  }

  createPull(
    owner: string,
    repo: string,
    pull: { title: string; body: string; head: string; base: string; draft: boolean },
  ) {
    return this.request<{ number: number; html_url: string }>(
      "POST",
      `/repos/${owner}/${repo}/pulls`,
      pull,
    );
  }
}
