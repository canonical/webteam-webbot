import type { GitHubClient } from "./github";
import type { PullRef } from "./types";

export interface MattermostUser {
  id: string;
  username: string;
  delete_at?: number;
  is_bot?: boolean;
}

export interface NotifyDeps {
  github: GitHubClient;
  getUserByEmail(email: string): Promise<MattermostUser | null>;
  getUserByUsername(username: string): Promise<MattermostUser | null>;
  emailDomains: string[];
  githubToMattermost: Record<string, string>;
}

// Finds the pull request author on Mattermost: first from the mapping in the
// config, then from the work email on their commits. Returns null when it
// cannot tell, rather than guessing.
export async function findAuthor(
  deps: NotifyDeps,
  ref: PullRef,
  login: string,
): Promise<MattermostUser | null> {
  const mapped = deps.githubToMattermost[login];
  if (mapped) {
    const user = await deps.getUserByUsername(mapped);
    if (usable(user)) {
      return user;
    }
  }

  const commits = await deps.github.listCommitEmails(
    ref.owner,
    ref.repo,
    ref.number,
  );
  const emails = new Set(
    commits
      .filter((commit) => commit.login === login && commit.email)
      .map((commit) => commit.email!.toLowerCase())
      .filter((email) =>
        deps.emailDomains.some((domain) => email.endsWith(`@${domain}`)),
      ),
  );

  for (const email of emails) {
    const user = await deps.getUserByEmail(email);
    if (usable(user)) {
      return user;
    }
  }
  return null;
}

function usable(user: MattermostUser | null): user is MattermostUser {
  return !!user && !user.is_bot && !user.delete_at;
}
