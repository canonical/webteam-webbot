// Check every skill.yaml in a skills folder, the way webbot loads them.
//
//   bun run check-skills <skills folder>
//
// Exits non-zero if any skill wouldn't load, so the skills repository's CI
// can run it.
import path from "path";
import { DEFAULT_MODELS, DEFAULT_PRESETS } from "../services/agents/config";
import { LocalSkillFiles, SkillRegistry } from "../services/agents/skills/registry";

const root = process.argv[2];
if (!root) {
  console.error("Usage: bun run check-skills <skills folder>");
  process.exit(2);
}

const registry = await SkillRegistry.load(new LocalSkillFiles(path.resolve(root)), {
  models: Object.keys(DEFAULT_MODELS),
  presets: Object.keys(DEFAULT_PRESETS),
});

for (const skill of registry.list()) {
  const m = skill.manifest;
  const triggers = Object.entries(m.triggers)
    .map(([kind, value]) => `${kind}: ${value}`)
    .join(", ");
  console.log(`ok   ${m.name} (${m.kind}) in ${skill.dir || "."}: ${triggers}`);
}
for (const problem of registry.problems) {
  console.log(`FAIL ${problem.dir}`);
  for (const error of problem.errors) console.log(`     - ${error}`);
}
if (!registry.skills.size && !registry.problems.length) {
  console.log("No skill.yaml files found.");
}
process.exit(registry.problems.length ? 1 : 0);
