// Try a review locally, without the GitHub App or Mattermost. It reads the
// pull request with your own GitHub token and calls OpenRouter with your key,
// then prints what it would post. Nothing is posted, pushed or sent.
//
//   GITHUB_TOKEN=$(gh auth token) OPENROUTER_API_KEY=... \
//     bun run scripts/review-pr.ts <pull request URL> [preset|models…] [options]
//
// The preset and options are the same as for `/webbot review`.
import { resolveAgentsConfig } from "../services/agents/config";
import { parseReviewArgs } from "../services/agents/commands";
import { tokenClient } from "../services/agents/github";
import { OpenRouterClient } from "../services/agents/openrouter";
import { runReview } from "../services/agents/orchestrator";
import { summaryComment } from "../services/agents/report";

const [url, ...args] = process.argv.slice(2);
const match = url && /github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/.exec(url);
const githubToken = process.env.GITHUB_TOKEN;
const openrouterKey = process.env.OPENROUTER_API_KEY;
if (!match || !githubToken || !openrouterKey) {
  console.error(
    "Usage: GITHUB_TOKEN=... OPENROUTER_API_KEY=... bun run scripts/review-pr.ts <pull request URL> [preset|models…] [options]",
  );
  process.exit(2);
}

const config = resolveAgentsConfig({
  enabled: true,
  dry_run: true,
  openrouter: { api_key: openrouterKey },
});
const parsed = parseReviewArgs(args, config);
if (parsed.kind !== "review") {
  console.error(parsed.kind === "error" ? parsed.message : "Not a review");
  process.exit(2);
}

const outcome = await runReview(
  {
    github: tokenClient(githubToken),
    models: new OpenRouterClient(openrouterKey),
    config,
    logger: {
      info: (message, ...meta) =>
        console.log(`\n${message}\n${meta.map((m) => JSON.stringify(m, null, 2)).join("\n")}`),
      warn: console.warn,
      error: console.error,
    },
    progress: async (message) => console.log(`… ${message}`),
  },
  { owner: match[1]!, repo: match[2]!, number: Number(match[3]) },
  parsed.request,
);

console.log("\n----- Summary comment -----\n");
console.log(summaryComment(outcome, "`you`, locally"));
