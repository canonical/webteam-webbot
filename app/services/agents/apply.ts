import { applySuggestion } from "./diff";
import type { Finding } from "./types";

// Files the bot never changes on its own, even when a model suggests it.
// Changes there need a person: CI can run with secrets, and deployment and
// dependency changes reach production.
const PROTECTED = [
  /^\.github\/workflows\//,
  /^\.github\/actions\//,
  /^charm\//,
  /^konf\//,
  /(^|\/)Dockerfile$/,
  /(^|\/)rockcraft\.yaml$/,
  /(^|\/)(package-lock\.json|yarn\.lock|bun\.lock|pnpm-lock\.yaml|poetry\.lock|uv\.lock)$/,
  /(^|\/)\.env/,
];

export function isProtected(path: string): boolean {
  return PROTECTED.some((pattern) => pattern.test(path));
}

export interface ApplyResult {
  // New contents of each file that changed.
  files: Record<string, string>;
  applied: Finding[];
  skipped: { finding: Finding; reason: string }[];
}

// Applies the suggestions of these findings to the current file contents, in
// order. Each edit must still match exactly once after the edits before it,
// so two models suggesting the same change apply it once.
export function applyFindings(
  findings: Finding[],
  contents: Record<string, string>,
): ApplyResult {
  const files: Record<string, string> = {};
  const applied: Finding[] = [];
  const skipped: { finding: Finding; reason: string }[] = [];
  const seen = new Set<string>();

  for (const finding of findings) {
    const suggestion = finding.suggestion;
    if (!suggestion) {
      continue;
    }
    const key = `${finding.path}\0${suggestion.old}\0${suggestion.new}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);

    if (isProtected(finding.path)) {
      skipped.push({ finding, reason: "the file needs a person to change it" });
      continue;
    }
    const current = files[finding.path] ?? contents[finding.path];
    if (current === undefined) {
      skipped.push({ finding, reason: "the file could not be read" });
      continue;
    }
    const result = applySuggestion(current, suggestion);
    if (!result.ok) {
      skipped.push({ finding, reason: result.reason });
      continue;
    }
    files[finding.path] = result.content;
    applied.push(finding);
  }

  return { files, applied, skipped };
}

export function commitMessage(title: string, applied: Finding[]): string {
  return [
    title,
    "",
    ...applied.map((finding) => `- ${finding.path}: ${finding.title}`),
  ].join("\n");
}
