import type { Suggestion } from "./types";

// The lines of the new version of a file that a review comment can go on:
// lines inside the patch's hunks, added or unchanged. GitHub rejects inline
// comments anywhere else.
export function commentableLines(patch: string | undefined): Set<number> {
  const lines = new Set<number>();
  if (!patch) {
    return lines;
  }

  let newLine = 0;
  for (const line of patch.split("\n")) {
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      newLine = Number(hunk[1]);
      continue;
    }
    if (newLine === 0 || line.startsWith("\\")) {
      continue;
    }
    if (line.startsWith("-")) {
      continue;
    }
    // An added line or a context line.
    lines.add(newLine);
    newLine += 1;
  }
  return lines;
}

// Where `search` is in `content`, as 1-based start and end lines, if it is
// there exactly once.
export function findOnce(
  content: string,
  search: string,
): { start: number; end: number } | null {
  if (!search) {
    return null;
  }
  const first = content.indexOf(search);
  if (first === -1 || content.indexOf(search, first + 1) !== -1) {
    return null;
  }
  const start = content.slice(0, first).split("\n").length;
  const end = start + search.replace(/\n$/, "").split("\n").length - 1;
  return { start, end };
}

export type EditResult =
  | { ok: true; content: string }
  | { ok: false; reason: string };

// Applies one search and replace edit. The old text must be there exactly
// once, so an edit never lands somewhere the model did not mean.
export function applySuggestion(
  content: string,
  suggestion: Suggestion,
): EditResult {
  if (suggestion.old === suggestion.new) {
    return { ok: false, reason: "the suggestion changes nothing" };
  }
  const first = content.indexOf(suggestion.old);
  if (!suggestion.old || first === -1) {
    return { ok: false, reason: "the code it changes is no longer there" };
  }
  if (content.indexOf(suggestion.old, first + 1) !== -1) {
    return {
      ok: false,
      reason: "the code it changes appears more than once",
    };
  }
  return {
    ok: true,
    content:
      content.slice(0, first) +
      suggestion.new +
      content.slice(first + suggestion.old.length),
  };
}

// A GitHub suggestion block replaces whole lines, so it can only be offered
// when the edit's old text is whole lines of the file.
export function suggestionBlock(
  content: string,
  suggestion: Suggestion,
): { start: number; end: number; replacement: string } | null {
  const range = findOnce(content, suggestion.old);
  if (!range) {
    return null;
  }
  const lines = content.split("\n");
  const original = lines.slice(range.start - 1, range.end).join("\n");
  const old = suggestion.old.replace(/\n$/, "");
  if (original !== old) {
    return null;
  }
  return {
    start: range.start,
    end: range.end,
    replacement: suggestion.new.replace(/\n$/, ""),
  };
}
