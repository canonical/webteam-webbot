import type { Effort, Preset } from "./types";

// The "agents" section of the bot config. Every key is optional: the
// defaults below are used for anything left out, and reviews stay off until
// `enabled` is true.
export interface AgentsConfig {
  enabled?: boolean;
  // Log what would be posted, pushed or sent instead of doing it.
  dry_run?: boolean;
  // Comments that start with this are commands, e.g. "/webbot review".
  // A slash rather than an @ mention, so that no GitHub user gets pinged.
  command_prefix?: string;
  github_app?: {
    app_id: string;
    // PEM, with real newlines or "\n" escapes.
    private_key: string;
    webhook_secret: string;
  };
  openrouter?: {
    api_key: string;
    base_url?: string;
  };
  // Short model names, as people type them, mapped to OpenRouter model IDs.
  models?: Record<string, string>;
  presets?: Record<string, Preset>;
  // The preset used when someone asks for a review without naming one.
  default_preset?: string;
  // The model that merges parallel reviews into one summary.
  synthesis_model?: string;
  max_cost_usd_per_review?: number;
  max_concurrent_reviews?: number;
  // Larger diffs are refused rather than reviewed.
  max_diff_chars?: number;
  // How much of the changed files, beyond the diff, models get to read.
  max_context_chars?: number;
  // Message the pull request author on Mattermost when a review ends.
  notify_authors?: boolean;
  // Commit email domains that identify people on Mattermost.
  email_domains?: string[];
  // GitHub logins mapped to Mattermost usernames, for people whose commit
  // email is private.
  github_to_mattermost?: Record<string, string>;

  // The repository graph from webteam-agents' indexer: a local folder for a
  // trial, or the repository it's published in, read through the GitHub
  // App.
  graph?: GraphOrSkillsSource & { path?: string };
  // Skills (folders with SKILL.md and skill.yaml), e.g. web-eng-skills.
  skills?: GraphOrSkillsSource;
  // The model that breaks ties when the graph can't pick a repository.
  routing_model?: string;
  // webteam-agents' worker service, which makes changes in a sandbox.
  worker?: {
    url: string;
    // Shared with the worker; it signs its callbacks with it too.
    secret: string;
    // Where the worker reports a finished job: this bot's
    // /webhooks/agent-jobs.
    callback_url: string;
  };
  // A Jira service account, for reading tickets. Webbot never changes them.
  jira?: {
    site: string;
    email: string;
    api_token: string;
    // Jira automations send this in the X-Webbot-Token header.
    webhook_token: string;
  };
  // Jira account IDs or emails mapped to Mattermost usernames, for people
  // whose Jira email is hidden.
  jira_to_mattermost?: Record<string, string>;
  // Mattermost usernames who may resume the agents and reload the graph
  // and skills. Anyone may pause them: it's the kill switch.
  admins?: string[];
  // A channel that gets a line for every job and review, for oversight.
  audit_channel_id?: string;
  // Model spend across reviews and jobs, per day, before new work is
  // refused.
  max_daily_cost_usd?: number;
  // How long a change waits for its requester's yes.
  approval_hours?: number;
}

export interface GraphOrSkillsSource {
  dir?: string;
  // owner/name
  repo?: string;
  ref?: string;
  refresh_minutes?: number;
}

export const DEFAULT_MODELS: Record<string, string> = {
  opus: "anthropic/claude-opus-5.5",
  sonnet: "anthropic/claude-sonnet-5.5",
  haiku: "anthropic/claude-haiku-5.5",
  gpt: "openai/gpt-6.1-sol",
  grok: "x-ai/grok-4.7",
  kimi: "moonshotai/kimi-k3.1-pro",
  deepseek: "deepseek/deepseek-v4-pro-0813",
  qwen: "qwen/qwen4-max",
  glm: "z-ai/glm-5.4",
};

export const DEFAULT_PRESETS: Record<string, Preset> = {
  quick: {
    description: "one model, for a fast first look",
    mode: "parallel",
    models: ["sonnet"],
    effort: "low",
  },
  thorough: {
    description:
      "three models from different families at once, merged into one summary",
    mode: "parallel",
    models: ["opus", "gpt", "grok"],
    synthesize: true,
  },
  chain: {
    description:
      "three models one after another, each building on the reviews before it",
    mode: "sequential",
    models: ["sonnet", "gpt", "grok"],
  },
};

export interface ResolvedAgentsConfig {
  enabled: boolean;
  dryRun: boolean;
  commandPrefix: string;
  githubApp?: { appId: string; privateKey: string; webhookSecret: string };
  openrouter?: { apiKey: string; baseUrl: string };
  models: Record<string, string>;
  presets: Record<string, Preset>;
  defaultPreset: string;
  synthesisModel: string;
  maxCostUsdPerReview: number;
  maxConcurrentReviews: number;
  maxDiffChars: number;
  maxContextChars: number;
  notifyAuthors: boolean;
  emailDomains: string[];
  githubToMattermost: Record<string, string>;
  graph?: ResolvedSource & { path: string };
  skills?: ResolvedSource;
  routingModel: string;
  worker?: { url: string; secret: string; callbackUrl: string };
  jira?: { site: string; email: string; apiToken: string; webhookToken: string };
  jiraToMattermost: Record<string, string>;
  admins: string[];
  auditChannelId?: string;
  maxDailyCostUsd: number;
  approvalHours: number;
}

export interface ResolvedSource {
  dir?: string;
  repo?: { owner: string; name: string };
  ref: string;
  refreshMinutes: number;
}

function resolveSource(raw: GraphOrSkillsSource | undefined, what: string) {
  if (!raw || (!raw.dir && !raw.repo)) return undefined;
  let repo;
  if (raw.repo) {
    const [owner, name] = raw.repo.split("/");
    if (!owner || !name) throw new Error(`${what}.repo must be owner/name`);
    repo = { owner, name };
  }
  return {
    dir: raw.dir,
    repo,
    ref: raw.ref ?? "main",
    refreshMinutes: raw.refresh_minutes ?? 60,
  };
}

export function resolveAgentsConfig(
  raw: AgentsConfig | undefined,
): ResolvedAgentsConfig {
  const config = raw ?? {};
  const models = { ...DEFAULT_MODELS, ...config.models };
  const presets = { ...DEFAULT_PRESETS, ...config.presets };
  const defaultPreset = config.default_preset ?? "quick";

  for (const [name, preset] of Object.entries(presets)) {
    for (const model of preset.models) {
      if (!models[model]) {
        throw new Error(`Preset ${name} uses unknown model ${model}`);
      }
    }
  }
  if (!presets[defaultPreset]) {
    throw new Error(`Unknown default preset ${defaultPreset}`);
  }
  const synthesisModel = config.synthesis_model ?? "haiku";
  if (!models[synthesisModel]) {
    throw new Error(`Unknown synthesis model ${synthesisModel}`);
  }

  const app = config.github_app;
  const router = config.openrouter;
  const routingModel = config.routing_model ?? "haiku";
  if (!models[routingModel]) {
    throw new Error(`Unknown routing model ${routingModel}`);
  }
  const graph = resolveSource(config.graph, "graph");
  const worker = config.worker;
  const jira = config.jira;

  return {
    enabled: config.enabled === true,
    // Dry run unless switched off, so a first deploy cannot post anything.
    dryRun: config.dry_run !== false,
    commandPrefix: config.command_prefix ?? "/webbot",
    githubApp:
      app?.app_id && app.private_key && app.webhook_secret
        ? {
            appId: app.app_id,
            privateKey: app.private_key.replace(/\\n/g, "\n"),
            webhookSecret: app.webhook_secret,
          }
        : undefined,
    openrouter: router?.api_key
      ? {
          apiKey: router.api_key,
          baseUrl: router.base_url ?? "https://openrouter.ai/api/v1",
        }
      : undefined,
    models,
    presets,
    defaultPreset,
    synthesisModel,
    maxCostUsdPerReview: config.max_cost_usd_per_review ?? 3,
    maxConcurrentReviews: config.max_concurrent_reviews ?? 2,
    maxDiffChars: config.max_diff_chars ?? 150_000,
    maxContextChars: config.max_context_chars ?? 60_000,
    notifyAuthors: config.notify_authors !== false,
    emailDomains: config.email_domains ?? ["canonical.com"],
    githubToMattermost: config.github_to_mattermost ?? {},
    graph: graph && { ...graph, path: config.graph?.path ?? "data" },
    skills: resolveSource(config.skills, "skills"),
    routingModel,
    worker:
      worker?.url && worker.secret && worker.callback_url
        ? { url: worker.url, secret: worker.secret, callbackUrl: worker.callback_url }
        : undefined,
    jira:
      jira?.site && jira.email && jira.api_token && jira.webhook_token
        ? {
            site: jira.site,
            email: jira.email,
            apiToken: jira.api_token,
            webhookToken: jira.webhook_token,
          }
        : undefined,
    jiraToMattermost: config.jira_to_mattermost ?? {},
    admins: config.admins ?? [],
    auditChannelId: config.audit_channel_id || undefined,
    maxDailyCostUsd: config.max_daily_cost_usd ?? 25,
    approvalHours: config.approval_hours ?? 72,
  };
}

export const EFFORTS: Effort[] = ["low", "medium", "high"];
