import { Router } from "express";
import { logger } from "../../utils/logger";
import type { AgentsService } from "../../services/agents";

export const router = Router();

// Events from the bot's GitHub App: pull request comments (commands and the
// review menu) and new pull requests. Answers at once and works in the
// background, because GitHub gives up on a delivery after ten seconds.
router.post("/github-app", (req, res): void => {
  const agents: AgentsService | null = req.app.locals.agents ?? null;
  if (!agents) {
    res.status(503).send("Reviews are not enabled");
    return;
  }

  const raw = req.body;
  if (
    !Buffer.isBuffer(raw) ||
    !agents.verifySignature(raw, req.get("X-Hub-Signature-256"))
  ) {
    res.status(401).send("Bad signature");
    return;
  }

  let payload: unknown;
  try {
    payload = JSON.parse(raw.toString("utf-8"));
  } catch {
    res.status(400).send("Body is not JSON");
    return;
  }

  const event = req.get("X-GitHub-Event") ?? "";
  res.status(202).send("Accepted");
  agents.handleGitHubEvent(event, payload).catch((error) => {
    logger.error(`Handling GitHub ${event} event failed`, error);
  });
});
