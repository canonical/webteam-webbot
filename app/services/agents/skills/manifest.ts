import { parse as parseYaml } from "yaml";
import type { Effort } from "../types";

// skill.yaml: how webbot runs a skill. It sits next to the skill's SKILL.md,
// which stays the instructions people use with their own agent.
//
//   kind: change   edits a repository in a sandboxed worker, then asks a
//                  person to approve the diff before anything is pushed
//   kind: answer   replies in Mattermost, without touching any repository

export type SkillKind = "change" | "answer";
export type SkillInput = "jira-ticket" | "pull-request" | "text";

export interface SkillManifest {
  name: string;
  summary: string;
  kind: SkillKind;
  input: SkillInput;
  triggers: {
    // The `skill` value a Jira automation sends to /webhooks/jira.
    jira?: string;
    // !<command> in Mattermost.
    mattermost?: string;
    // /webbot <command> in a pull request comment.
    github?: string;
  };
  repo: {
    // graph: pick it with the knowledge graph; input: the trigger names it.
    choose: "graph" | "input";
    // Repositories the skill may work on, as owner/name globs.
    allow: string[];
  };
  worker?: {
    instructions: string;
    include: string[];
    model: string;
    effort: Effort;
    max_steps: number;
    max_minutes: number;
    max_cost_usd: number;
    // Commands the worker may run, as globs such as "yarn test*".
    checks: string[];
  };
  answer?: {
    // Without instructions, the reply is the repository webbot picked.
    instructions?: string;
    model?: string;
  };
  approval: "requester" | "none";
  output: {
    pull_request: "draft" | "none";
    // A webbot review preset to run on the new pull request, or "none".
    review: string;
  };
}

export const MANIFEST_FILE = "skill.yaml";
const NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
// Chat commands webbot already has.
export const RESERVED_COMMANDS = [
  "help",
  "review",
  "approve",
  "reject",
  "agents",
  "skill",
  "vanguard",
  "colleague",
];

const LIMITS = { max_steps: 200, max_minutes: 60, max_cost_usd: 20 };
const WORKER_DEFAULTS = {
  include: [] as string[],
  model: "sonnet",
  effort: "medium" as Effort,
  max_steps: 60,
  max_minutes: 20,
  max_cost_usd: 2,
  checks: [] as string[],
};

export interface ParsedManifest {
  manifest?: SkillManifest;
  errors: string[];
}

// What else a manifest refers to, so it can be checked where it is loaded.
export interface ManifestContext {
  // The skill's folder name.
  folder: string;
  // Files in the skill's folder, relative to it.
  files: Set<string>;
  // SKILL.md's frontmatter name, if there is a SKILL.md.
  skillName?: string;
  models?: string[];
  presets?: string[];
}

function strings(value: unknown): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) {
    return null;
  }
  return value as string[];
}

export function parseManifest(text: string, context: ManifestContext): ParsedManifest {
  const errors: string[] = [];
  let raw: any;
  try {
    raw = parseYaml(text);
  } catch (error) {
    return { errors: [`${MANIFEST_FILE} isn't valid YAML: ${(error as Error).message}`] };
  }
  if (!raw || typeof raw !== "object") {
    return { errors: [`${MANIFEST_FILE} is empty`] };
  }

  const name = String(raw.name ?? "");
  if (!NAME.test(name)) {
    errors.push(`name must be lower-case words joined by hyphens, got "${name}"`);
  } else if (name !== context.folder) {
    errors.push(`name "${name}" must match the folder name "${context.folder}"`);
  }
  if (context.skillName === undefined) {
    errors.push("SKILL.md is missing, or has no name in its frontmatter");
  } else if (context.skillName !== name) {
    errors.push(`SKILL.md's name "${context.skillName}" must match "${name}"`);
  }

  const summary = typeof raw.summary === "string" ? raw.summary.trim() : "";
  if (!summary) errors.push("summary is required");
  if (summary.length > 120) errors.push("summary must be 120 characters or fewer");

  const kind = raw.kind;
  if (kind !== "change" && kind !== "answer") {
    errors.push('kind must be "change" or "answer"');
  }
  const input = raw.input ?? "jira-ticket";
  if (!["jira-ticket", "pull-request", "text"].includes(input)) {
    errors.push('input must be "jira-ticket", "pull-request" or "text"');
  }

  const triggers = raw.triggers ?? {};
  const out: SkillManifest["triggers"] = {};
  for (const key of ["jira", "mattermost", "github"] as const) {
    const value = triggers[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || !NAME.test(value)) {
      errors.push(`triggers.${key} must be lower-case words joined by hyphens`);
      continue;
    }
    out[key] = value;
  }
  if (!Object.keys(out).length) {
    errors.push("triggers needs at least one of jira, mattermost or github");
  }
  if (out.mattermost && RESERVED_COMMANDS.includes(out.mattermost)) {
    errors.push(`triggers.mattermost "${out.mattermost}" is one of webbot's own commands`);
  }
  if (out.github && kind === "change" && input !== "pull-request") {
    errors.push("triggers.github needs input: pull-request");
  }

  const repo = raw.repo ?? {};
  const choose = repo.choose ?? (input === "pull-request" ? "input" : "graph");
  if (choose !== "graph" && choose !== "input") {
    errors.push('repo.choose must be "graph" or "input"');
  }
  const allow = strings(repo.allow ?? ["canonical/*"]);
  if (!allow || !allow.length) {
    errors.push("repo.allow must be a list of owner/name globs");
  }

  let worker: SkillManifest["worker"];
  if (kind === "change") {
    const w = { ...WORKER_DEFAULTS, ...(raw.worker ?? {}) };
    if (typeof w.instructions !== "string" || !w.instructions) {
      errors.push("worker.instructions is required for kind: change");
    } else if (!context.files.has(w.instructions)) {
      errors.push(`worker.instructions names ${w.instructions}, which isn't in the skill's folder`);
    }
    const include = strings(w.include);
    if (!include) {
      errors.push("worker.include must be a list of files");
    } else {
      for (const file of include) {
        if (!context.files.has(file)) {
          errors.push(`worker.include names ${file}, which isn't in the skill's folder`);
        }
      }
    }
    const checks = strings(w.checks);
    if (!checks) errors.push("worker.checks must be a list of command globs");
    if (!["low", "medium", "high"].includes(w.effort)) {
      errors.push('worker.effort must be "low", "medium" or "high"');
    }
    if (context.models && !context.models.includes(w.model)) {
      errors.push(`worker.model "${w.model}" isn't one of webbot's models (${context.models.join(", ")})`);
    }
    for (const [key, limit] of Object.entries(LIMITS)) {
      const value = (w as any)[key];
      if (typeof value !== "number" || value <= 0 || value > limit) {
        errors.push(`worker.${key} must be a number above 0 and at most ${limit}`);
      }
    }
    worker = {
      instructions: w.instructions,
      include: include ?? [],
      model: w.model,
      effort: w.effort,
      max_steps: w.max_steps,
      max_minutes: w.max_minutes,
      max_cost_usd: w.max_cost_usd,
      checks: checks ?? [],
    };
  } else if (raw.worker !== undefined) {
    errors.push("worker is only for kind: change");
  }

  let answer: SkillManifest["answer"];
  if (kind === "answer") {
    answer = raw.answer ?? {};
    if (answer?.instructions && !context.files.has(answer.instructions)) {
      errors.push(`answer.instructions names ${answer.instructions}, which isn't in the skill's folder`);
    }
    if (answer?.model && context.models && !context.models.includes(answer.model)) {
      errors.push(`answer.model "${answer.model}" isn't one of webbot's models`);
    }
  }

  const approval = raw.approval ?? (kind === "change" ? "requester" : "none");
  if (approval !== "requester" && approval !== "none") {
    errors.push('approval must be "requester" or "none"');
  }
  if (kind === "change" && approval !== "requester") {
    // Nothing a model wrote leaves the worker without a person's yes.
    errors.push('kind: change needs approval: requester');
  }

  const output = raw.output ?? {};
  const pullRequest = output.pull_request ?? (kind === "change" ? "draft" : "none");
  if (pullRequest !== "draft" && pullRequest !== "none") {
    errors.push('output.pull_request must be "draft" or "none"');
  }
  if (kind === "answer" && pullRequest !== "none") {
    errors.push("kind: answer can't open pull requests");
  }
  const review = output.review ?? "none";
  if (review !== "none" && context.presets && !context.presets.includes(review)) {
    errors.push(`output.review "${review}" isn't a review preset (${context.presets.join(", ")})`);
  }

  if (errors.length) {
    return { errors };
  }
  return {
    errors,
    manifest: {
      name,
      summary,
      kind,
      input,
      triggers: out,
      repo: { choose, allow: allow! },
      worker,
      answer,
      approval,
      output: { pull_request: pullRequest, review },
    },
  };
}

// The `name:` in SKILL.md's YAML frontmatter.
export function frontmatterName(text: string): string | undefined {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!match) return undefined;
  try {
    const data = parseYaml(match[1]!);
    return typeof data?.name === "string" ? data.name : undefined;
  } catch {
    return undefined;
  }
}

// owner/name against globs like "canonical/*" or "canonical/*.com".
export function repoAllowed(repo: string, globs: string[]): boolean {
  return globs.some((glob) => {
    const pattern = glob
      .split("*")
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join("[^/]*");
    return new RegExp(`^${pattern}$`, "i").test(repo);
  });
}
