import { logger } from "../../utils/logger";
import type { MattermostService } from "../mattermost";
import { resolveAgentsConfig, type AgentsConfig } from "./config";
import { GitHubApp } from "./github";
import { OpenRouterClient } from "./openrouter";
import { AgentsService } from "./service";

export { AgentsService } from "./service";

let current: AgentsService | null = null;

// The service chat commands use. Null when reviews are not set up.
export function getAgentsService(): AgentsService | null {
  return current;
}

// Builds the review service from the "agents" config section. Returns null,
// and reviews stay off, unless they are enabled and the GitHub App and
// OpenRouter are configured.
export function createAgentsService(
  raw: AgentsConfig | undefined,
  mattermost: MattermostService,
): AgentsService | null {
  let config;
  try {
    config = resolveAgentsConfig(raw);
  } catch (error) {
    logger.error("Invalid agents config, reviews are off", error);
    return null;
  }
  if (!config.enabled) {
    return null;
  }
  if (!config.githubApp || !config.openrouter) {
    logger.warn(
      "agents.enabled is true, but agents.github_app or agents.openrouter is incomplete, so reviews are off",
    );
    return null;
  }

  const app = new GitHubApp(config.githubApp.appId, config.githubApp.privateKey);
  current = new AgentsService({
    config,
    appId: Number(config.githubApp.appId),
    github: (installationId) => app.client(installationId),
    installationFor: (owner, repo) => app.installationFor(owner, repo),
    models: new OpenRouterClient(config.openrouter.apiKey, config.openrouter.baseUrl),
    mattermost,
    logger,
  });
  logger.info(
    `Reviews are on${config.dryRun ? ", in dry run: nothing is posted, pushed or sent" : ""}`,
  );
  return current;
}
