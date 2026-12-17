import { createHmac, timingSafeEqual } from "crypto";
import type { ResolvedAgentsConfig } from "./config";
import type { AgentControls } from "./controls";
import type { GitHubClient } from "./github";
import type { ModelClient } from "./openrouter";
import { helpText, parseCommand, parseReviewArgs } from "./commands";
import { isMenu, menuAction, parseMenu, renderMenu, MENU_MARKER } from "./menu";
import { findAuthor, type MattermostUser } from "./notify";
import { ReviewRefused, runReview, type Logger } from "./orchestrator";
import { ReviewQueue } from "./queue";
import { parseRepoConfig, REPO_CONFIG_PATH } from "./repoConfig";
import {
  authorMessage,
  describeRequest,
  statusComment,
  summaryComment,
} from "./report";
import type { PullRef, ReviewRequest } from "./types";

export interface MattermostPort {
  sendMessage(channelId: string, message: string, rootId?: string): Promise<unknown>;
  sendDirectMessage(userId: string, message: string): Promise<void>;
  getUserByEmail(email: string): Promise<MattermostUser | null>;
  getUserByUsername(username: string): Promise<MattermostUser | null>;
}

export interface AgentsDeps {
  config: ResolvedAgentsConfig;
  // The GitHub App's ID, to recognise the bot's own comments.
  appId: number;
  github(installationId: number): GitHubClient;
  installationFor(owner: string, repo: string): Promise<number>;
  models: ModelClient;
  mattermost: MattermostPort;
  logger: Logger;
  // Pause and the daily budget, shared with skills.
  controls?: AgentControls;
}

// Where the result of a review goes, besides the pull request.
interface ReplyTo {
  mattermostChannelId?: string;
  mattermostRootId?: string;
}

const WRITE = ["admin", "maintain", "write"];

export class AgentsService {
  readonly queue: ReviewQueue;

  constructor(private deps: AgentsDeps) {
    this.queue = new ReviewQueue(deps.config.maxConcurrentReviews, (key, error) =>
      deps.logger.error(`Review of ${key} failed`, error),
    );
  }

  get config(): ResolvedAgentsConfig {
    return this.deps.config;
  }

  // GitHub signs each delivery with the webhook secret. Anything that does not
  // match is dropped before it is parsed.
  verifySignature(rawBody: Buffer, header: string | undefined): boolean {
    const secret = this.deps.config.githubApp?.webhookSecret;
    if (!secret || !header?.startsWith("sha256=")) {
      return false;
    }
    const expected = Buffer.from(
      `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`,
    );
    const actual = Buffer.from(header);
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  }

  async handleGitHubEvent(event: string, payload: any): Promise<void> {
    const installationId: number | undefined = payload?.installation?.id;
    if (!installationId || !payload.repository) {
      return;
    }
    const github = this.deps.github(installationId);
    const owner: string = payload.repository.owner.login;
    const repo: string = payload.repository.name;

    if (event === "issue_comment" && payload.issue?.pull_request) {
      const ref = { owner, repo, number: payload.issue.number as number };
      if (payload.action === "created") {
        await this.onComment(github, ref, payload.comment);
      } else if (payload.action === "edited") {
        await this.onCommentEdited(github, ref, payload);
      }
    } else if (event === "pull_request") {
      const ref = { owner, repo, number: payload.pull_request.number as number };
      const opened =
        (payload.action === "opened" && !payload.pull_request.draft) ||
        payload.action === "ready_for_review";
      if (opened) {
        await this.onPullOpened(github, ref, payload.pull_request);
      }
    }
  }

  private isOwnComment(comment: any): boolean {
    return comment?.performed_via_github_app?.id === this.deps.appId;
  }

  private async canWrite(
    github: GitHubClient,
    ref: PullRef,
    login: string,
  ): Promise<boolean> {
    const permission = await github.getPermission(ref.owner, ref.repo, login);
    return WRITE.includes(permission);
  }

  private async onComment(
    github: GitHubClient,
    ref: PullRef,
    comment: any,
  ): Promise<void> {
    if (this.isOwnComment(comment) || comment.user?.type === "Bot") {
      return;
    }
    const parsed = parseCommand(comment.body ?? "", this.config);
    if (!parsed) {
      return;
    }
    const login: string = comment.user.login;

    if (!(await this.canWrite(github, ref, login))) {
      await this.comment(
        github,
        ref,
        "Only people with write access to this repository can ask me for reviews.",
      );
      return;
    }

    if (parsed.kind === "help") {
      await this.comment(github, ref, helpText(this.config));
    } else if (parsed.kind === "menu") {
      await this.comment(github, ref, renderMenu(this.config));
    } else if (parsed.kind === "error") {
      await this.comment(github, ref, parsed.message);
    } else {
      await this.react(github, ref, comment.id, "eyes");
      this.start(github, ref, parsed.request, `\`${login}\``);
    }
  }

  private async onCommentEdited(
    github: GitHubClient,
    ref: PullRef,
    payload: any,
  ): Promise<void> {
    const comment = payload.comment;
    const sender = payload.sender;
    if (
      !this.isOwnComment(comment) ||
      !isMenu(comment.body) ||
      sender?.type === "Bot"
    ) {
      return;
    }

    const action = menuAction(
      payload.changes?.body?.from ?? "",
      comment.body,
      this.config,
    );
    if (action.kind === "none") {
      return;
    }

    const options = parseMenu(comment.body).options;
    if (!(await this.canWrite(github, ref, sender.login))) {
      await this.updateComment(
        github,
        ref,
        comment.id,
        renderMenu(
          this.config,
          options,
          `Only people with write access can start reviews, so I did not start the one \`${sender.login}\` ticked.`,
        ),
      );
      return;
    }
    if (action.kind === "error") {
      await this.updateComment(
        github,
        ref,
        comment.id,
        renderMenu(this.config, options, action.message),
      );
      return;
    }

    const started = this.start(github, ref, action.request, `\`${sender.login}\``);
    // Untick the preset so it can be ticked again later, and say what
    // happened.
    await this.updateComment(
      github,
      ref,
      comment.id,
      renderMenu(
        this.config,
        options,
        started
          ? `▶️ \`${sender.login}\` started ${describeRequest(action.request)}.`
          : "A review of this pull request is already running. Tick again when it is done.",
      ),
    );
  }

  private async onPullOpened(
    github: GitHubClient,
    ref: PullRef,
    pull: any,
  ): Promise<void> {
    if (pull.user?.type === "Bot") {
      return;
    }
    const repoConfig = parseRepoConfig(
      await github.getFile(
        ref.owner,
        ref.repo,
        REPO_CONFIG_PATH,
        pull.base.repo.default_branch,
      ),
    );

    if (repoConfig.menu) {
      const comments = await github.listComments(ref.owner, ref.repo, ref.number);
      const hasMenu = comments.some(
        (c) => c.appId === this.deps.appId && c.body.includes(MENU_MARKER),
      );
      if (!hasMenu) {
        await this.comment(github, ref, renderMenu(this.config));
      }
    }

    // Automatic reviews spend money, so only for authors with write access,
    // not for anyone who opens a pull request from a fork.
    if (repoConfig.auto && this.config.presets[repoConfig.auto]) {
      if (await this.canWrite(github, ref, pull.user.login)) {
        const parsed = parseReviewArgs([repoConfig.auto], this.config);
        if (parsed.kind === "review") {
          this.start(github, ref, parsed.request, "this repository's `.github/webbot.yml`");
        }
      }
    }
  }

  // Asked for from Mattermost: `!review <pull request URL> [preset|models…]`.
  // Commits are not offered here, because a Mattermost user cannot be
  // checked against the repository's write access.
  async requestFromMattermost(
    text: string,
    askedBy: string,
    replyTo: ReplyTo,
  ): Promise<string> {
    const [url, ...args] = text.trim().split(/\s+/);
    if (!url || url === "help") {
      return `Usage: \`!review <pull request URL> [preset or models] [effort=low]\`.\n\n${helpText(this.config)}`;
    }
    const match = /github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)/.exec(url);
    if (!match) {
      return "Give me a pull request link, like `!review https://github.com/canonical/ubuntu.com/pull/123 thorough`.";
    }
    if (args.some((arg) => /^--(fix|auto|apply)/i.test(arg))) {
      return "From Mattermost I can only review. To have me commit fixes, comment on the pull request, e.g. `/webbot review chain --fix-each`.";
    }
    const parsed = parseReviewArgs(args, this.config);
    if (parsed.kind !== "review") {
      return parsed.kind === "error" ? parsed.message : helpText(this.config);
    }

    const ref = { owner: match[1]!, repo: match[2]!, number: Number(match[3]) };
    let installationId: number;
    try {
      installationId = await this.deps.installationFor(ref.owner, ref.repo);
    } catch {
      return `I'm not installed on ${ref.owner}/${ref.repo}, so I can't review it.`;
    }

    const started = this.start(
      this.deps.github(installationId),
      ref,
      parsed.request,
      `\`${askedBy}\` on Mattermost`,
      replyTo,
    );
    return started
      ? `Started ${describeRequest(parsed.request)} on ${ref.owner}/${ref.repo}#${ref.number}. I'll post here when it is done.`
      : "A review of that pull request is already running.";
  }

  // Starts a preset, e.g. on a pull request a skill just opened. False when
  // the preset is unknown or a review is already running.
  startPreset(
    github: GitHubClient,
    ref: PullRef,
    preset: string,
    askedBy: string,
  ): boolean {
    const parsed = parseReviewArgs([preset], this.config);
    return parsed.kind === "review" && this.start(github, ref, parsed.request, askedBy);
  }

  // Queues a review. False when one is already running for the pull request.
  start(
    github: GitHubClient,
    ref: PullRef,
    request: ReviewRequest,
    askedBy: string,
    replyTo: ReplyTo = {},
  ): boolean {
    const key = `${ref.owner}/${ref.repo}#${ref.number}`;
    return this.queue.add(key, () =>
      this.run(github, ref, request, askedBy, replyTo),
    );
  }

  private async run(
    github: GitHubClient,
    ref: PullRef,
    request: ReviewRequest,
    askedBy: string,
    replyTo: ReplyTo,
  ): Promise<void> {
    const { logger, mattermost, config, controls } = this.deps;
    const refusal = controls?.refusal();
    if (refusal) {
      await this.comment(github, ref, `I did not start the review: ${refusal}`);
      if (replyTo.mattermostChannelId) {
        await mattermost
          .sendMessage(replyTo.mattermostChannelId, refusal, replyTo.mattermostRootId)
          .catch((error) => logger.error("Mattermost reply failed", error));
      }
      return;
    }
    const statusId = await this.comment(
      github,
      ref,
      statusComment(request, askedBy, "Starting…"),
    );
    const progress = async (message: string) => {
      if (statusId !== undefined) {
        await this.updateComment(
          github,
          ref,
          statusId,
          statusComment(request, askedBy, message),
        );
      }
    };

    let reply: string;
    try {
      const outcome = await runReview(
        { github, models: this.deps.models, config, logger, progress },
        ref,
        request,
      );
      controls?.addCost(outcome.costUsd);
      await controls?.record(
        `🔍 Reviewed ${ref.owner}/${ref.repo}#${ref.number} for ${askedBy}: $${outcome.costUsd.toFixed(2)}`,
      );
      const summary = summaryComment(outcome, askedBy);
      if (statusId !== undefined) {
        await this.updateComment(github, ref, statusId, summary);
      } else {
        await this.comment(github, ref, summary);
      }

      const pull = await github.getPull(ref.owner, ref.repo, ref.number);
      reply = authorMessage(outcome, pull, `${ref.owner}/${ref.repo}`);
      if (config.notifyAuthors) {
        await this.notifyAuthor(github, ref, pull.user.login, reply);
      }
    } catch (error) {
      const refused = error instanceof ReviewRefused;
      if (!refused) {
        logger.error(`Review of ${ref.owner}/${ref.repo}#${ref.number} failed`, error);
      }
      reply = refused
        ? `I did not review ${ref.owner}/${ref.repo}#${ref.number}: ${(error as Error).message}`
        : `The review of ${ref.owner}/${ref.repo}#${ref.number} failed. The webbot logs say why.`;
      await progress(refused ? (error as Error).message : "The review failed. The webbot logs say why.");
    }

    if (replyTo.mattermostChannelId) {
      await mattermost
        .sendMessage(replyTo.mattermostChannelId, reply, replyTo.mattermostRootId)
        .catch((error) => logger.error("Mattermost reply failed", error));
    }
  }

  private async notifyAuthor(
    github: GitHubClient,
    ref: PullRef,
    login: string,
    message: string,
  ): Promise<void> {
    const { config, mattermost, logger } = this.deps;
    try {
      const user = await findAuthor(
        {
          github,
          getUserByEmail: (email) => mattermost.getUserByEmail(email),
          getUserByUsername: (name) => mattermost.getUserByUsername(name),
          emailDomains: config.emailDomains,
          githubToMattermost: config.githubToMattermost,
        },
        ref,
        login,
      );
      if (!user) {
        logger.info(`No Mattermost user found for GitHub user ${login}`);
        return;
      }
      if (config.dryRun) {
        logger.info(`Dry run: would message ${user.username}`, { message });
        return;
      }
      await mattermost.sendDirectMessage(user.id, message);
    } catch (error) {
      logger.error(`Messaging the author of ${ref.owner}/${ref.repo}#${ref.number} failed`, error);
    }
  }

  private async comment(
    github: GitHubClient,
    ref: PullRef,
    body: string,
  ): Promise<number | undefined> {
    if (this.config.dryRun) {
      this.deps.logger.info(`Dry run: would comment on ${ref.owner}/${ref.repo}#${ref.number}`, { body });
      return undefined;
    }
    return github.createComment(ref.owner, ref.repo, ref.number, body);
  }

  private async updateComment(
    github: GitHubClient,
    ref: PullRef,
    id: number,
    body: string,
  ): Promise<void> {
    if (this.config.dryRun) {
      this.deps.logger.info(`Dry run: would update comment ${id} on ${ref.owner}/${ref.repo}`, { body });
      return;
    }
    await github.updateComment(ref.owner, ref.repo, id, body);
  }

  private async react(
    github: GitHubClient,
    ref: PullRef,
    commentId: number,
    content: "eyes",
  ): Promise<void> {
    if (this.config.dryRun) {
      return;
    }
    await github
      .addReaction(ref.owner, ref.repo, commentId, content)
      .catch((error) => this.deps.logger.warn("Adding a reaction failed", error));
  }
}
