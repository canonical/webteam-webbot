import { describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "fs/promises";
import { tmpdir } from "os";
import path from "path";
import { parseManifest, repoAllowed } from "../../services/agents/skills/manifest";
import { LocalSkillFiles, SkillRegistry } from "../../services/agents/skills/registry";
import { scaffold } from "../../services/agents/skills/scaffold";
import { MemoryFiles } from "./fakes";

const MODELS = ["sonnet", "haiku", "gpt"];
const PRESETS = ["quick", "thorough"];

const CHANGE = `
name: fix-ticket
summary: Fix a ticket
kind: change
input: jira-ticket
triggers:
  jira: fix-ticket
  mattermost: fix
repo:
  choose: graph
  allow: ["canonical/*"]
worker:
  instructions: worker.md
  include: [references/safety.md]
  checks: ["yarn test*"]
approval: requester
output:
  pull_request: draft
  review: quick
`;

function context(files: string[] = ["worker.md", "references/safety.md"]) {
  return {
    folder: "fix-ticket",
    files: new Set(["SKILL.md", "skill.yaml", ...files]),
    skillName: "fix-ticket",
    models: MODELS,
    presets: PRESETS,
  };
}

describe("parseManifest", () => {
  test("reads a change skill and fills in the worker defaults", () => {
    const { manifest, errors } = parseManifest(CHANGE, context());
    expect(errors).toEqual([]);
    expect(manifest!.worker).toMatchObject({
      instructions: "worker.md",
      model: "sonnet",
      effort: "medium",
      max_steps: 60,
      checks: ["yarn test*"],
    });
    expect(manifest!.triggers).toEqual({ jira: "fix-ticket", mattermost: "fix" });
  });

  test("refuses what would let a skill run unchecked or clash", () => {
    const text = CHANGE.replace("mattermost: fix", "mattermost: approve")
      .replace("approval: requester", "approval: none")
      .replace("checks:", "max_cost_usd: 500\n  model: nope\n  checks:");
    const { manifest, errors } = parseManifest(text, context([]));
    expect(manifest).toBeUndefined();
    const all = errors.join("\n");
    expect(all).toContain("one of webbot's own commands");
    expect(all).toContain("kind: change needs approval: requester");
    expect(all).toContain("worker.max_cost_usd");
    expect(all).toContain('worker.model "nope"');
    expect(all).toContain("worker.instructions names worker.md");
    expect(all).toContain("worker.include names references/safety.md");
  });

  test("needs the folder and SKILL.md to agree on the name", () => {
    const { errors } = parseManifest(CHANGE, { ...context(), folder: "other", skillName: "else" });
    expect(errors.join("\n")).toContain('must match the folder name "other"');
    expect(errors.join("\n")).toContain(`SKILL.md's name "else"`);
  });

  test("an answer skill can't open pull requests", () => {
    const text = `
name: fix-ticket
summary: Says where
kind: answer
input: jira-ticket
triggers: {mattermost: where}
repo: {choose: graph, allow: ["*/*"]}
approval: none
output: {pull_request: draft, review: none}
`;
    expect(parseManifest(text, context()).errors).toContain("kind: answer can't open pull requests");
  });

  test("a broken file says it isn't YAML", () => {
    expect(parseManifest("name: [", context()).errors[0]).toContain("isn't valid YAML");
  });
});

describe("repoAllowed", () => {
  test("matches owner/name globs", () => {
    expect(repoAllowed("canonical/ubuntu.com", ["canonical/*"])).toBe(true);
    expect(repoAllowed("someone/ubuntu.com", ["canonical/*"])).toBe(false);
    expect(repoAllowed("canonical/ubuntu.com", ["canonical/ubuntu.*"])).toBe(true);
    expect(repoAllowed("canonical/ubuntu.com", [])).toBe(false);
  });
});

describe("SkillRegistry", () => {
  const files = {
    "general/fix-ticket/SKILL.md": "---\nname: fix-ticket\ndescription: Fixes\n---\nSteps",
    "general/fix-ticket/skill.yaml": CHANGE,
    "general/fix-ticket/worker.md": "Worker steps",
    "general/fix-ticket/references/safety.md": "Be safe",
    "general/copy/SKILL.md": "---\nname: copy\ndescription: Copies\n---\n",
    "general/copy/skill.yaml": CHANGE.replace("name: fix-ticket", "name: copy").replace(
      "jira: fix-ticket",
      "jira: copy",
    ),
    "general/copy/worker.md": "x",
    "general/copy/references/safety.md": "x",
    "general/plain/SKILL.md": "---\nname: plain\n---\nA skill webbot doesn't run",
  };

  test("loads skills, finds them by trigger, and bundles their files", async () => {
    const registry = await SkillRegistry.load(new MemoryFiles(files), { models: MODELS, presets: PRESETS });
    expect(registry.list().map((s) => s.manifest.name)).toEqual(["fix-ticket"]);
    const skill = registry.find("mattermost", "FIX")!;
    expect(skill.manifest.name).toBe("fix-ticket");
    expect(registry.find("jira", "fix-ticket")).toBe(skill);
    expect(await registry.bundle(skill)).toEqual({
      name: "fix-ticket",
      instructions: "Worker steps",
      include: [{ path: "references/safety.md", text: "Be safe" }],
    });
  });

  test("reports a second skill that takes a trigger already in use", async () => {
    const registry = await SkillRegistry.load(new MemoryFiles(files), { models: MODELS, presets: PRESETS });
    expect(registry.problems).toHaveLength(1);
    expect(registry.problems[0]!.dir).toBe("general/copy");
    expect(registry.problems[0]!.errors[0]).toContain('triggers.mattermost "fix" is already used by fix-ticket');
  });
});

describe("scaffold", () => {
  for (const kind of ["change", "answer"] as const) {
    test(`writes a ${kind} skill that loads as it is`, async () => {
      const root = await mkdtemp(path.join(tmpdir(), "skills-"));
      try {
        const generated = scaffold({
          name: "tidy-links",
          kind,
          summary: "Tidy links: the broken ones",
          mattermost: "tidy",
        });
        for (const [file, text] of Object.entries(generated)) {
          const full = path.join(root, "general/tidy-links", file);
          await mkdir(path.dirname(full), { recursive: true });
          await writeFile(full, text);
        }
        const registry = await SkillRegistry.load(new LocalSkillFiles(root), {
          models: MODELS,
          presets: PRESETS,
        });
        expect(registry.problems).toEqual([]);
        const skill = registry.find("mattermost", "tidy")!;
        expect(skill.manifest.kind).toBe(kind);
        expect(skill.manifest.summary).toBe("Tidy links: the broken ones");
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  }

  test("LocalSkillFiles won't read outside its folder", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "skills-"));
    try {
      expect(await new LocalSkillFiles(root).read("../../etc/passwd")).toBeNull();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
