import type { ResolvedAgentsConfig } from "./config";
import { EFFORTS } from "./config";
import type { Effort, ReviewRequest } from "./types";

export type ParsedCommand =
  | { kind: "review"; request: ReviewRequest }
  | { kind: "help" }
  | { kind: "menu" }
  | { kind: "error"; message: string };

const FIX_EACH = ["--fix-each", "--autofix"];
const FIX_ALL = ["--fix-all", "--apply-all"];

// Reads the first non-empty line of a comment or chat message. Returns null
// when it is not a command for the bot, so ordinary comments are ignored.
export function parseCommand(
  text: string,
  config: ResolvedAgentsConfig,
): ParsedCommand | null {
  const firstLine = text
    .split("\n")
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) {
    return null;
  }

  const words = firstLine.split(/\s+/);
  if (words[0]?.toLowerCase() !== config.commandPrefix.toLowerCase()) {
    return null;
  }

  const verb = words[1]?.toLowerCase();
  if (!verb || verb === "help") {
    return { kind: "help" };
  }
  if (verb === "menu") {
    return { kind: "menu" };
  }
  if (verb !== "review") {
    return {
      kind: "error",
      message: `I don't know \`${verb}\`. ${helpHint(config)}`,
    };
  }

  return parseReviewArgs(words.slice(2), config);
}

export function parseReviewArgs(
  args: string[],
  config: ResolvedAgentsConfig,
): ParsedCommand {
  let presetName: string | undefined;
  let sequential: boolean | undefined;
  const models: string[] = [];
  let effort: Effort | undefined;
  let fixEach = false;
  let fixAll = false;

  for (const raw of args) {
    const arg = raw.toLowerCase();
    if (FIX_EACH.includes(arg)) {
      fixEach = true;
    } else if (FIX_ALL.includes(arg)) {
      fixAll = true;
    } else if (arg.startsWith("effort=")) {
      const value = arg.slice("effort=".length) as Effort;
      if (!EFFORTS.includes(value)) {
        return {
          kind: "error",
          message: `Effort must be one of ${EFFORTS.join(", ")}.`,
        };
      }
      effort = value;
    } else if (arg === "parallel") {
      sequential = false;
    } else if (arg === "sequential") {
      sequential = true;
    } else if (config.presets[arg]) {
      if (presetName) {
        return {
          kind: "error",
          message: `Pick one preset, not \`${presetName}\` and \`${arg}\`.`,
        };
      }
      presetName = arg;
    } else if (config.models[arg]) {
      if (!models.includes(arg)) {
        models.push(arg);
      }
    } else {
      return {
        kind: "error",
        message: `\`${raw}\` is not a preset, a model or an option. ${helpHint(config)}`,
      };
    }
  }

  // Naming models without a preset means "these models", in parallel unless
  // asked otherwise.
  const preset = presetName
    ? config.presets[presetName]!
    : models.length > 0
      ? undefined
      : config.presets[config.defaultPreset]!;

  const mode =
    sequential === undefined
      ? (preset?.mode ?? "parallel")
      : sequential
        ? "sequential"
        : "parallel";

  if (fixEach && mode !== "sequential") {
    return {
      kind: "error",
      message:
        "`--fix-each` commits each model's suggestions before the next model reviews, so it only works with a chain. Try `chain --fix-each`.",
    };
  }

  const chosenModels = models.length > 0 ? models : preset!.models;

  return {
    kind: "review",
    request: {
      preset: presetName ?? (models.length > 0 ? "custom" : config.defaultPreset),
      mode,
      models: chosenModels,
      effort: effort ?? preset?.effort,
      synthesize:
        mode === "parallel" &&
        chosenModels.length > 1 &&
        (preset?.synthesize ?? true),
      commitBetweenSteps: fixEach,
      commitBeforeHandover: fixAll,
    },
  };
}

function helpHint(config: ResolvedAgentsConfig): string {
  return `Comment \`${config.commandPrefix} help\` to see what I can do.`;
}

export function helpText(config: ResolvedAgentsConfig): string {
  const p = config.commandPrefix;
  const presets = Object.entries(config.presets)
    .map(
      ([name, preset]) =>
        `- \`${name}\`: ${preset.description} (${preset.models.join(", ")})`,
    )
    .join("\n");
  const models = Object.keys(config.models)
    .map((name) => `\`${name}\``)
    .join(", ");

  return [
    "**Webbot reviews**",
    "",
    `- \`${p} review\`: review with the \`${config.defaultPreset}\` preset`,
    `- \`${p} review <preset>\`: review with a preset`,
    `- \`${p} review <model> <model> …\`: review with these models at once (add \`sequential\` to run them one after another)`,
    `- \`${p} menu\`: post the menu again, to start a review by ticking a box`,
    "",
    "Presets:",
    presets,
    "",
    `Models: ${models}`,
    "",
    "Options:",
    "- `--fix-each`: in a chain, commit each model's suggestions before the next model reviews",
    "- `--fix-all`: commit every suggestion still open before handing back to you",
    "- `effort=low`, `effort=medium` or `effort=high`: how hard the models think",
    "",
    `For example: \`${p} review chain --fix-each --fix-all\` or \`${p} review opus gpt effort=low\`.`,
  ].join("\n");
}
