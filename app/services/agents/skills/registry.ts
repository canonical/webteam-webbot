import { readdir, readFile } from "fs/promises";
import path from "path";
import type { GitHubClient } from "../github";
import {
  frontmatterName,
  MANIFEST_FILE,
  parseManifest,
  type SkillManifest,
} from "./manifest";

// Where skills are read from: a local checkout of web-eng-skills for a
// trial, or the repository on GitHub once deployed.
export interface SkillFiles {
  // Every file, relative to the root, with forward slashes.
  list(): Promise<string[]>;
  read(file: string): Promise<string | null>;
  describe(): string;
}

const SKIP = new Set([".git", "node_modules", "__pycache__", ".venv", "venv"]);

export class LocalSkillFiles implements SkillFiles {
  constructor(private root: string) {}

  async list(): Promise<string[]> {
    const found: string[] = [];
    const walk = async (dir: string) => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (SKIP.has(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) await walk(full);
        else if (entry.isFile()) {
          found.push(path.relative(this.root, full).split(path.sep).join("/"));
        }
      }
    };
    await walk(this.root);
    return found.sort();
  }

  async read(file: string): Promise<string | null> {
    const full = path.resolve(this.root, file);
    // Never outside the skills checkout.
    if (!full.startsWith(path.resolve(this.root) + path.sep)) return null;
    try {
      return await readFile(full, "utf8");
    } catch {
      return null;
    }
  }

  describe(): string {
    return this.root;
  }
}

export class GitHubSkillFiles implements SkillFiles {
  constructor(
    private client: () => Promise<GitHubClient>,
    private owner: string,
    private repo: string,
    private ref = "main",
  ) {}

  async list(): Promise<string[]> {
    const github = await this.client();
    return (await github.listTree(this.owner, this.repo, this.ref)).filter(
      (file) => !file.split("/").some((part) => SKIP.has(part)),
    );
  }

  async read(file: string): Promise<string | null> {
    const github = await this.client();
    return github.getFile(this.owner, this.repo, file, this.ref);
  }

  describe(): string {
    return `${this.owner}/${this.repo}@${this.ref}`;
  }
}

export interface Skill {
  manifest: SkillManifest;
  // The skill's folder, relative to the skills root.
  dir: string;
}

export interface SkillProblem {
  dir: string;
  errors: string[];
}

// What a worker needs to run a skill: its instructions and the reference
// files they name, read from the skills repository by webbot so the worker
// never needs access to it.
export interface SkillBundle {
  name: string;
  instructions: string;
  include: { path: string; text: string }[];
}

export class SkillRegistry {
  readonly skills = new Map<string, Skill>();
  readonly problems: SkillProblem[] = [];

  constructor(private files: SkillFiles) {}

  static async load(
    files: SkillFiles,
    context: { models?: string[]; presets?: string[] } = {},
  ): Promise<SkillRegistry> {
    const registry = new SkillRegistry(files);
    const all = await files.list();
    const manifests = all.filter(
      (file) => file === MANIFEST_FILE || file.endsWith(`/${MANIFEST_FILE}`),
    );
    const seen = { jira: new Map<string, string>(), mattermost: new Map<string, string>(), github: new Map<string, string>() };

    for (const file of manifests) {
      const dir = file.slice(0, -MANIFEST_FILE.length).replace(/\/$/, "");
      const prefix = dir ? `${dir}/` : "";
      const inFolder = new Set(
        all.filter((f) => f.startsWith(prefix)).map((f) => f.slice(prefix.length)),
      );
      const skillText = await files.read(`${prefix}SKILL.md`);
      const parsed = parseManifest((await files.read(file)) ?? "", {
        folder: dir.split("/").pop() ?? "",
        files: inFolder,
        skillName: skillText ? frontmatterName(skillText) : undefined,
        ...context,
      });
      const errors = [...parsed.errors];
      const manifest = parsed.manifest;

      if (manifest) {
        if (registry.skills.has(manifest.name)) {
          errors.push(`another skill is already called ${manifest.name}`);
        }
        for (const key of ["jira", "mattermost", "github"] as const) {
          const trigger = manifest.triggers[key];
          if (trigger && seen[key].has(trigger)) {
            errors.push(`triggers.${key} "${trigger}" is already used by ${seen[key].get(trigger)}`);
          }
        }
      }
      if (errors.length || !manifest) {
        registry.problems.push({ dir: dir || ".", errors });
        continue;
      }
      for (const key of ["jira", "mattermost", "github"] as const) {
        const trigger = manifest.triggers[key];
        if (trigger) seen[key].set(trigger, manifest.name);
      }
      registry.skills.set(manifest.name, { manifest, dir });
    }
    return registry;
  }

  get(name: string): Skill | undefined {
    return this.skills.get(name);
  }

  find(trigger: "jira" | "mattermost" | "github", value: string): Skill | undefined {
    const wanted = value.toLowerCase();
    return [...this.skills.values()].find(
      (skill) => skill.manifest.triggers[trigger] === wanted,
    );
  }

  list(): Skill[] {
    return [...this.skills.values()].sort((a, b) =>
      a.manifest.name.localeCompare(b.manifest.name),
    );
  }

  async bundle(skill: Skill): Promise<SkillBundle> {
    const prefix = skill.dir ? `${skill.dir}/` : "";
    const worker = skill.manifest.worker;
    const instructionsFile = worker?.instructions ?? skill.manifest.answer?.instructions;
    const instructions = instructionsFile
      ? ((await this.files.read(`${prefix}${instructionsFile}`)) ?? "")
      : "";
    const include = [];
    for (const file of worker?.include ?? []) {
      include.push({ path: file, text: (await this.files.read(`${prefix}${file}`)) ?? "" });
    }
    return { name: skill.manifest.name, instructions, include };
  }
}
