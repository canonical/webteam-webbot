import { timingSafeEqual } from "crypto";
import { Router } from "express";
import { logger } from "../../utils/logger";
import type { SkillsService } from "../../services/agents/jobs/service";
import { SIGNATURE, TIMESTAMP, verify } from "../../services/agents/jobs/worker";

export const router = Router();

function sameToken(given: string | undefined, expected: string): boolean {
  if (!given || !expected) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

// A Jira automation's "Send web request" action starts a skill:
//   POST /webhooks/jira
//   X-Webbot-Token: <agents.jira.webhook_token>
//   {"skill": "create-ticket-pr", "issue": "{{issue.key}}",
//    "requester": "{{initiator.accountId}}"}
router.post("/jira", async (req, res): Promise<void> => {
  const skills: SkillsService | null = req.app.locals.skills ?? null;
  const token = skills?.config.jira?.webhookToken;
  if (!skills || !token) {
    res.status(503).send("Skills are not enabled");
    return;
  }
  if (!sameToken(req.get("X-Webbot-Token"), token)) {
    res.status(401).send("Bad token");
    return;
  }
  try {
    const { status, message } = await skills.fromJira(req.body);
    res.status(status).send(message);
  } catch (error) {
    logger.error("Handling a Jira automation failed", error);
    res.status(500).send("Failed");
  }
});

// The worker says a job ended. It signs the exact body, so this route gets
// the raw bytes (see index.ts), and the signature covers the path of the
// configured callback URL, whatever path a proxy forwards it to.
router.post("/agent-jobs", (req, res): void => {
  const skills: SkillsService | null = req.app.locals.skills ?? null;
  const worker = skills?.config.worker;
  if (!skills || !worker) {
    res.status(503).send("Skills are not enabled");
    return;
  }
  const raw = req.body;
  const signedPath = new URL(worker.callbackUrl).pathname;
  const ok =
    Buffer.isBuffer(raw) &&
    verify(
      worker.secret,
      { timestamp: req.get(TIMESTAMP), signature: req.get(SIGNATURE) },
      "POST",
      signedPath,
      raw,
    );
  if (!ok) {
    res.status(401).send("Bad signature");
    return;
  }
  let id: unknown;
  try {
    id = JSON.parse(raw.toString("utf-8"))?.id;
  } catch {
    res.status(400).send("Body is not JSON");
    return;
  }
  if (typeof id !== "string") {
    res.status(400).send("No job id");
    return;
  }
  res.status(202).send("Accepted");
  skills.onJobFinished(id).catch((error) => {
    logger.error(`Handling the end of ${id} failed`, error);
  });
});
