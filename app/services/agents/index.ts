import path from "path";
import { logger } from "../../utils/logger";
import type { MattermostService } from "../mattermost";
import {
  resolveAgentsConfig,
  type AgentsConfig,
  type ResolvedAgentsConfig,
  type ResolvedSource,
} from "./config";
import { AgentControls } from "./controls";
import { GitHubApp, type GitHubClient } from "./github";
import { GitHubGraphSource, GraphHolder, LocalGraphSource } from "./graph/store";
import { JiraClient } from "./jira";
import { SkillsService, type RepoAccess } from "./jobs/service";
import { WorkerClient } from "./jobs/worker";
import { OpenRouterClient } from "./openrouter";
import { AgentsService } from "./service";
import {
  GitHubSkillFiles,
  LocalSkillFiles,
  SkillRegistry,
  type SkillFiles,
} from "./skills/registry";

export { AgentsService } from "./service";

export interface Agents {
  controls: AgentControls;
  // Null when the GitHub App or OpenRouter isn't configured.
  reviews: AgentsService | null;
  // Null when no skills source is configured.
  skills: SkillsService | null;
}

let current: Agents | null = null;
let reload: () => Promise<string> = async () => "The agents are not set up.";

// The service chat commands use. Null when reviews are not set up.
export function getAgentsService(): AgentsService | null {
  return current?.reviews ?? null;
}

export function getSkillsService(): SkillsService | null {
  return current?.skills ?? null;
}

export function getControls(): AgentControls | null {
  return current?.controls ?? null;
}

// Reads the repository graph and the skills again, e.g. after a skill is
// merged.
export function reloadAgents(): Promise<string> {
  return reload();
}

// Keeps the latest skills, reloading now and then like the graph. A failed
// load keeps the skills from before.
class SkillsHolder {
  current: SkillRegistry | null = null;

  constructor(
    private files: SkillFiles,
    private config: ResolvedAgentsConfig,
  ) {}

  async refresh(): Promise<SkillRegistry | null> {
    try {
      const registry = await SkillRegistry.load(this.files, {
        models: Object.keys(this.config.models),
        presets: Object.keys(this.config.presets),
      });
      for (const problem of registry.problems) {
        logger.warn(`Skill ${problem.dir} didn't load: ${problem.errors.join("; ")}`);
      }
      this.current = registry;
    } catch (error) {
      logger.error("Loading skills failed", error);
    }
    return this.current;
  }

  start(minutes: number): void {
    if (minutes > 0) {
      setInterval(() => void this.refresh(), minutes * 60_000).unref?.();
    }
  }
}

function localDir(dir: string): string {
  return path.resolve(process.cwd(), dir);
}

// Builds the agents from the "agents" config section. Returns null, and
// they stay off, unless they are enabled. Reviews need the GitHub App and
// OpenRouter; skills need a skills source and Jira, and, to make changes,
// the worker.
export function createAgents(
  raw: AgentsConfig | undefined,
  mattermost: MattermostService,
): Agents | null {
  let config: ResolvedAgentsConfig;
  try {
    config = resolveAgentsConfig(raw);
  } catch (error) {
    logger.error("Invalid agents config, the agents are off", error);
    return null;
  }
  if (!config.enabled) {
    return null;
  }

  const controls = new AgentControls(
    config.maxDailyCostUsd,
    config.auditChannelId
      ? { channelId: config.auditChannelId, sink: mattermost, dryRun: config.dryRun }
      : undefined,
    (message) => logger.warn(message),
  );

  const app = config.githubApp
    ? new GitHubApp(config.githubApp.appId, config.githubApp.privateKey)
    : null;
  const models = config.openrouter
    ? new OpenRouterClient(config.openrouter.apiKey, config.openrouter.baseUrl)
    : undefined;
  const clientFor = (owner: string, repo: string) => async (): Promise<GitHubClient> => {
    if (!app) throw new Error(`Reading ${owner}/${repo} needs the GitHub App`);
    return app.client(await app.installationFor(owner, repo));
  };

  let reviews: AgentsService | null = null;
  if (app && models) {
    reviews = new AgentsService({
      config,
      appId: Number(config.githubApp!.appId),
      github: (installationId) => app.client(installationId),
      installationFor: (owner, repo) => app.installationFor(owner, repo),
      models,
      mattermost,
      logger,
      controls,
    });
    logger.info(
      `Reviews are on${config.dryRun ? ", in dry run: nothing is posted, pushed or sent" : ""}`,
    );
  } else {
    logger.warn("agents.github_app or agents.openrouter is incomplete, so reviews are off");
  }

  const graph = config.graph
    ? new GraphHolder(
        config.graph.dir
          ? new LocalGraphSource(localDir(config.graph.dir))
          : new GitHubGraphSource(
              clientFor(config.graph.repo!.owner, config.graph.repo!.name),
              config.graph.repo!.owner,
              config.graph.repo!.name,
              config.graph.ref,
              config.graph.path,
            ),
        (error) => logger.error("Loading the repository graph failed", error),
      )
    : null;

  const skillSource = config.skills;
  const skillsHolder = skillSource
    ? new SkillsHolder(
        skillSource.dir
          ? new LocalSkillFiles(localDir(skillSource.dir))
          : new GitHubSkillFiles(
              clientFor(skillSource.repo!.owner, skillSource.repo!.name),
              skillSource.repo!.owner,
              skillSource.repo!.name,
              skillSource.ref,
            ),
        config,
      )
    : null;

  let skills: SkillsService | null = null;
  if (skillsHolder) {
    const access: RepoAccess | undefined = app
      ? {
          client: (owner, repo) => clientFor(owner, repo)(),
          readToken: async (owner, repo) =>
            app.readOnlyToken(await app.installationFor(owner, repo), repo),
        }
      : undefined;
    skills = new SkillsService({
      config,
      controls,
      skills: () => skillsHolder.current,
      graph: () => graph?.graph ?? null,
      mattermost,
      logger,
      jira: config.jira
        ? new JiraClient(config.jira.site, config.jira.email, config.jira.apiToken)
        : undefined,
      worker: config.worker ? new WorkerClient(config.worker.url, config.worker.secret) : undefined,
      github: access,
      models,
      reviews: reviews ?? undefined,
    });
    const missing = [
      !config.jira && "agents.jira",
      !config.worker && "agents.worker (needed for change skills)",
      !config.graph && "agents.graph (needed to pick repositories)",
      !app && !config.dryRun && "agents.github_app (needed to open PRs)",
    ].filter(Boolean);
    logger.info(
      `Skills are on, from ${describe(skillSource!)}${missing.length ? `. Missing: ${missing.join(", ")}` : ""}`,
    );
  }

  const load = async () => {
    const [loadedGraph, loadedSkills] = await Promise.all([
      graph?.refresh() ?? null,
      skillsHolder?.refresh() ?? null,
    ]);
    return [
      loadedGraph
        ? `Repository graph: ${loadedGraph.repos.length} repositories, built ${loadedGraph.builtAt}.`
        : graph
          ? "The repository graph didn't load; the logs say why."
          : "No repository graph is configured.",
      loadedSkills
        ? `Skills: ${loadedSkills.list().map((s) => s.manifest.name).join(", ") || "none"}${loadedSkills.problems.length ? `; ${loadedSkills.problems.length} didn't load` : ""}.`
        : skillsHolder
          ? "The skills didn't load; the logs say why."
          : "No skills are configured.",
    ].join("\n");
  };
  reload = load;
  // Loaded in the background so a slow GitHub doesn't hold up start-up.
  void load().then((summary) => logger.info(summary.replace(/\n/g, " ")));
  if (config.graph) graph?.start(config.graph.refreshMinutes);
  if (skillSource) skillsHolder?.start(skillSource.refreshMinutes);

  current = { controls, reviews, skills };
  return current;
}

function describe(source: ResolvedSource): string {
  return source.dir ?? `${source.repo!.owner}/${source.repo!.name}@${source.ref}`;
}
