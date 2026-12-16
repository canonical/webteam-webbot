import type { ResolvedAgentsConfig } from "./config";
import type { ReviewRequest } from "./types";
import { parseReviewArgs } from "./commands";

// The menu is a comment of task list items, one per preset and option. Each
// item ends with a hidden marker, so ticking a box (which edits the comment)
// can be traced back to what was ticked.
export const MENU_MARKER = "<!-- webbot:menu -->";

const ITEM = /^- \[( |x|X)\] .*<!-- (preset|option):([a-z0-9_-]+) -->\s*$/;

export const OPTION_FIX_EACH = "fix-each";
export const OPTION_FIX_ALL = "fix-all";

export interface MenuState {
  presets: Record<string, boolean>;
  options: Record<string, boolean>;
}

export function isMenu(body: string | null | undefined): boolean {
  return !!body && body.includes(MENU_MARKER);
}

export function parseMenu(body: string): MenuState {
  const state: MenuState = { presets: {}, options: {} };
  for (const line of body.split("\n")) {
    const match = ITEM.exec(line.trim());
    if (!match) {
      continue;
    }
    const ticked = match[1] !== " ";
    const group = match[2] === "preset" ? state.presets : state.options;
    group[match[3]!] = ticked;
  }
  return state;
}

export function renderMenu(
  config: ResolvedAgentsConfig,
  options: Record<string, boolean> = {},
  status?: string,
): string {
  const box = (ticked: boolean) => (ticked ? "[x]" : "[ ]");
  const presets = Object.entries(config.presets).map(([name, preset]) => {
    const models = preset.models.join(
      preset.mode === "sequential" ? " → " : ", ",
    );
    const title = name.charAt(0).toUpperCase() + name.slice(1);
    return `- [ ] **${title}**: ${preset.description} (${models}) <!-- preset:${name} -->`;
  });

  return [
    "### 🤖 Webbot reviews",
    "",
    "Tick a box to start a review with several models.",
    "",
    ...presets,
    "",
    "Options (tick these first):",
    "",
    `- ${box(!!options[OPTION_FIX_EACH])} In a chain, commit each model's suggestions before the next model reviews <!-- option:${OPTION_FIX_EACH} -->`,
    `- ${box(!!options[OPTION_FIX_ALL])} Commit every suggestion still open before handing back to the author <!-- option:${OPTION_FIX_ALL} -->`,
    "",
    ...(status ? [status, ""] : []),
    `Or comment \`${config.commandPrefix} help\` for models, effort and more.`,
    "",
    MENU_MARKER,
  ].join("\n");
}

export type MenuAction =
  | { kind: "none" }
  | { kind: "start"; preset: string; request: ReviewRequest }
  | { kind: "error"; message: string };

// Works out what an edit of the menu asks for: a preset that was not ticked
// before and is now. Ticking only an option does nothing yet.
export function menuAction(
  before: string,
  after: string,
  config: ResolvedAgentsConfig,
): MenuAction {
  const old = parseMenu(before);
  const now = parseMenu(after);
  const started = Object.keys(now.presets).find(
    (name) => now.presets[name] && !old.presets[name] && config.presets[name],
  );
  if (!started) {
    return { kind: "none" };
  }

  const args = [started];
  const preset = config.presets[started]!;
  if (now.options[OPTION_FIX_EACH] && preset.mode === "sequential") {
    args.push("--fix-each");
  }
  if (now.options[OPTION_FIX_ALL]) {
    args.push("--fix-all");
  }

  const parsed = parseReviewArgs(args, config);
  if (parsed.kind === "error") {
    return { kind: "error", message: parsed.message };
  }
  if (parsed.kind !== "review") {
    return { kind: "none" };
  }
  return { kind: "start", preset: started, request: parsed.request };
}
