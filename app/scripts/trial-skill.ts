// Runs a skill end to end on this machine, without Mattermost or GitHub:
// the ticket from a JSON file (or Jira), the repository from the graph, the
// change from a running worker, and the approval in dry run, so nothing is
// pushed.
//
//   WEBBOT_WORKER_SECRET=… bun run scripts/trial-skill.ts \
//     --graph ../../webteam-agents/data --skills ../../web-eng-skills-webbot \
//     --worker http://127.0.0.1:8090 --ticket ../../webteam-agents/trial/discourse-readme.ticket.json \
//     [--skill ticket-pr] [--repo owner/name] [--approve]
//
// With --jira KEY instead of --ticket, it reads the ticket from Jira with
// JIRA_SITE, JIRA_EMAIL and JIRA_API_TOKEN from the environment.
import express from "express";
import { readFile } from "fs/promises";
import type { AddressInfo } from "net";
import path from "path";
import { parseArgs } from "util";
import { resolveAgentsConfig } from "../services/agents/config";
import { AgentControls } from "../services/agents/controls";
import { GraphHolder, LocalGraphSource } from "../services/agents/graph/store";
import { JiraClient, type JiraPort, type Ticket } from "../services/agents/jira";
import { SkillsService } from "../services/agents/jobs/service";
import { WorkerClient } from "../services/agents/jobs/worker";
import { OpenRouterClient } from "../services/agents/openrouter";
import { LocalSkillFiles, SkillRegistry } from "../services/agents/skills/registry";
import { router as agentJobsRouter } from "../routes/webhooks/agentJobs";

const { values } = parseArgs({
  options: {
    graph: { type: "string" },
    skills: { type: "string" },
    worker: { type: "string", default: "http://127.0.0.1:8090" },
    ticket: { type: "string" },
    jira: { type: "string" },
    skill: { type: "string", default: "ticket-pr" },
    repo: { type: "string" },
    approve: { type: "boolean", default: false },
  },
});

const secret = process.env.WEBBOT_WORKER_SECRET;
if (!values.graph || !values.skills || !(values.ticket || values.jira) || !secret) {
  console.error(
    "Needs --graph, --skills, --ticket <file> or --jira <KEY>, and WEBBOT_WORKER_SECRET in the environment.",
  );
  process.exit(2);
}

const print = (label: string) => (message: string, ...meta: any[]) => {
  const extra = meta[0]?.message ?? (meta.length ? JSON.stringify(meta[0]) : "");
  console.log(`\n[${label}] ${message}${extra ? `\n${extra}` : ""}`);
};

let jira: JiraPort;
if (values.jira) {
  const { JIRA_SITE, JIRA_EMAIL, JIRA_API_TOKEN } = process.env;
  if (!JIRA_SITE || !JIRA_EMAIL || !JIRA_API_TOKEN) {
    console.error("--jira needs JIRA_SITE, JIRA_EMAIL and JIRA_API_TOKEN in the environment.");
    process.exit(2);
  }
  jira = new JiraClient(JIRA_SITE, JIRA_EMAIL, JIRA_API_TOKEN);
} else {
  const raw = JSON.parse(await readFile(values.ticket!, "utf8"));
  const ticket: Ticket = {
    url: `https://example.atlassian.net/browse/${raw.key}`,
    description: "",
    type: "Bug",
    status: "To Do",
    statusCategory: "new",
    labels: [],
    components: [],
    comments: [],
    links: [],
    ...raw,
  };
  jira = {
    getIssue: async (key) => {
      if (key !== ticket.key) throw Object.assign(new Error("Not found"), { status: 404 });
      return ticket;
    },
    getUser: async () => null,
  };
}

// The worker calls back here.
const app = express();
app.use("/webhooks/agent-jobs", express.raw({ type: "*/*" }));
const server = app.listen(0, "127.0.0.1");
await new Promise((resolve) => server.once("listening", resolve));
const callbackUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/webhooks/agent-jobs`;

const config = resolveAgentsConfig({
  enabled: true,
  dry_run: true,
  worker: { url: values.worker!, secret, callback_url: callbackUrl },
});

const graph = new GraphHolder(new LocalGraphSource(path.resolve(values.graph)), (error) =>
  console.error("Graph didn't load:", error),
);
const loaded = await graph.refresh();
const registry = await SkillRegistry.load(new LocalSkillFiles(path.resolve(values.skills)), {
  models: Object.keys(config.models),
  presets: Object.keys(config.presets),
});
for (const problem of registry.problems) {
  console.error(`Skill ${problem.dir} didn't load: ${problem.errors.join("; ")}`);
}
console.log(
  `Graph: ${loaded?.repos.length ?? 0} repositories. Skills: ${registry.list().map((s) => s.manifest.name).join(", ")}.`,
);

let finished: () => void;
const done = new Promise<void>((resolve) => (finished = resolve));
const logger = {
  info: (message: string, ...meta: any[]) => {
    print("info")(message, ...meta);
    if (message.startsWith("Dry run: would message")) finished();
  },
  warn: print("warn"),
  error: print("error"),
};
const apiKey = process.env.OPENROUTER_API_KEY;
const mattermost = {
  sendMessage: async (channelId: string, message: string) => print(`post ${channelId}`)(message),
  sendDirectMessage: async (userId: string, message: string) => print(`dm ${userId}`)(message),
  getUserByEmail: async () => null,
  getUserByUsername: async () => null,
};
const service = new SkillsService({
  config,
  controls: new AgentControls(config.maxDailyCostUsd),
  skills: () => registry,
  graph: () => graph.graph,
  mattermost,
  logger,
  jira,
  worker: new WorkerClient(config.worker!.url, secret),
  // Only breaks routing ties, with the cheap routing model.
  models: apiKey ? new OpenRouterClient(apiKey) : undefined,
});
app.locals.skills = service;
app.use("/webhooks", agentJobsRouter);

const person = { id: "trial-user", username: "trial-user" };
const key = values.jira ?? JSON.parse(await readFile(values.ticket!, "utf8")).key;
const args = [key, ...(values.repo ? [`repo=${values.repo}`] : [])];
const reply = await service.fromMattermost(values.skill!, args, person, {});
console.log(`\n[reply] ${reply ?? `No skill has the command ${values.skill}.`}`);

const id = /`(job-[a-z0-9]+-[a-f0-9]{6})`/.exec(reply ?? "")?.[1];
if (id) {
  const timeout = setTimeout(() => {
    console.error("\nNo callback from the worker after 10 minutes.");
    process.exit(1);
  }, 600_000);
  await done;
  clearTimeout(timeout);
  if (values.approve) {
    console.log(`\n[approve] ${await service.approve(id, person, false)}`);
  }
}
server.close();
process.exit(0);
