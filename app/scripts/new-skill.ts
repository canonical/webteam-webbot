// Create a skill that webbot can run.
//
//   bun run new-skill <name> --dir <skills folder> [--kind change|answer]
//     [--summary "What it does"] [--mattermost <command>] [--jira <rule>]
//
// For example, in a web-eng-skills checkout:
//   bun run new-skill fix-broken-links --dir ~/Work/Canonical/web-eng-skills/general \
//     --summary "Fix broken links a link checker reported"
//
// It writes SKILL.md, skill.yaml, the worker or answer instructions and a
// README into <dir>/<name>, checks them, and says how to run the skill.
import { existsSync, mkdirSync, writeFileSync } from "fs";
import path from "path";
import { DEFAULT_MODELS, DEFAULT_PRESETS } from "../services/agents/config";
import { frontmatterName, parseManifest } from "../services/agents/skills/manifest";
import { scaffold } from "../services/agents/skills/scaffold";

const args = process.argv.slice(2);
function option(name: string): string | undefined {
  const at = args.indexOf(name);
  return at === -1 ? undefined : args.splice(at, 2)[1];
}

const dir = option("--dir");
const kind = (option("--kind") ?? "change") as "change" | "answer";
const summary = option("--summary") ?? "TODO: what the skill does";
const mattermost = option("--mattermost");
const jira = option("--jira");
const name = args[0];

if (!name || !dir) {
  console.error("Usage: bun run new-skill <name> --dir <skills folder> [--kind change|answer] [--summary ...]");
  process.exit(2);
}
if (kind !== "change" && kind !== "answer") {
  console.error('--kind must be "change" or "answer"');
  process.exit(2);
}

const target = path.resolve(dir, name);
if (existsSync(target)) {
  console.error(`${target} already exists. Pick another name, or edit that skill.`);
  process.exit(1);
}

const files = scaffold({ name, kind, summary: summary.replace(/\.$/, ""), mattermost, jira });
const check = parseManifest(files["skill.yaml"]!, {
  folder: name,
  files: new Set(Object.keys(files)),
  skillName: frontmatterName(files["SKILL.md"]!),
  models: Object.keys(DEFAULT_MODELS),
  presets: Object.keys(DEFAULT_PRESETS),
});
if (check.errors.length) {
  console.error(`That skill wouldn't load:\n- ${check.errors.join("\n- ")}`);
  process.exit(1);
}

mkdirSync(target, { recursive: true });
for (const [file, content] of Object.entries(files)) {
  writeFileSync(path.join(target, file), content);
}

const manifest = check.manifest!;
console.log(`Created ${target}:`);
for (const file of Object.keys(files)) console.log(`  ${file}`);
console.log("\nNext:");
console.log("  1. Fill in the TODOs in SKILL.md and the instructions.");
console.log(`  2. Check it: bun run check-skills ${path.resolve(dir)}`);
console.log("  3. Open a pull request on the skills repository. Webbot picks the skill up once it's merged.");
console.log("\nPeople will run it with:");
if (manifest.triggers.mattermost) console.log(`  !${manifest.triggers.mattermost} WD-12345   (Mattermost)`);
if (manifest.triggers.jira) console.log(`  {"skill": "${manifest.triggers.jira}", "issue": "{{issue.key}}"}   (Jira automation, see the README)`);
