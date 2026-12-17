// Route a ticket to a repository with the knowledge graph, locally.
//
//   bun run scripts/route-ticket.ts --graph ../../webteam-agents/data "Titles on canonical.com/blog show &amp;"
//   bun run scripts/route-ticket.ts --graph <dir> --file ticket.txt [--json]
//
// The first line is the summary, the rest the description. With
// OPENROUTER_API_KEY set, close calls go to a cheap model; without it they
// come back as ambiguous. Nothing is posted anywhere.
import { readFileSync } from "fs";
import { DEFAULT_MODELS } from "../services/agents/config";
import { describeRoute, routeTicket } from "../services/agents/graph/router";
import { LocalGraphSource, RepoGraph } from "../services/agents/graph/store";
import { OpenRouterClient } from "../services/agents/openrouter";

const args = process.argv.slice(2);
function option(name: string): string | undefined {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args.splice(at, 2)[1];
}
const dir = option("--graph") ?? "../../webteam-agents/data";
const file = option("--file");
const json = args.includes("--json");
const text = file
  ? readFileSync(file, "utf8")
  : args.filter((a) => a !== "--json").join(" ");
if (!text.trim()) {
  console.error("Give the ticket text, or --file <path>.");
  process.exit(2);
}

const [summary, ...rest] = text.split("\n");
const graph = await RepoGraph.load(new LocalGraphSource(dir));
const key = process.env.OPENROUTER_API_KEY;
const result = await routeTicket(
  graph,
  { summary: summary ?? "", description: rest.join("\n") },
  key
    ? { models: new OpenRouterClient(key), modelId: DEFAULT_MODELS.haiku }
    : {},
);
console.log(json ? JSON.stringify(result, null, 2) : describeRoute(result));
if (result.costUsd) {
  console.log(`\nModel cost: $${result.costUsd.toFixed(4)}`);
}
