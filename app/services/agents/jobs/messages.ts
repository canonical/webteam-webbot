import type { JobResult } from "./worker";

// Mattermost refuses posts over 16383 characters.
const MAX_POST = 15_000;

function quote(text: string): string {
  return text
    .trim()
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
}

function checkLine(result: JobResult): string {
  if (!result.checks.length) {
    return "none were run";
  }
  return result.checks
    .map((c) => `${c.status === "passed" ? "✅" : "❌"} \`${c.command}\``)
    .join(" · ");
}

export function branchName(ticket: string, slug: string): string {
  return `${ticket}-${slug}`;
}

// Everything the requester approves, all together, as create-ticket-pr's
// step 9 asks: the diff, the checks, the commit message, the PR text and
// where it will go.
export function proposal(
  result: JobResult,
  options: { ticket: string; isPrivate: boolean; approvalHours: number },
): string {
  const { ticket } = options;
  const branch = branchName(ticket, result.branch_slug ?? "change");
  const lines = [
    `**${ticket} is ready for your yes** (job \`${result.id}\`)`,
    "",
    result.summary ?? "",
    "",
    `- **Where:** ${result.repo} (${options.isPrivate ? "private" : "**public**"}), a new branch \`${branch}\` from \`${result.base_branch}\` at \`${(result.base_sha ?? "").slice(0, 8)}\`, then a **draft** PR into \`${result.base_branch}\``,
    `- **Checks, rerun by the worker:** ${checkLine(result)}`,
    `- **Model:** ${result.model}, ${result.steps} steps, $${result.cost_usd.toFixed(2)}`,
  ];
  const failed = result.checks.filter((c) => c.status === "failed");
  for (const check of failed.slice(0, 2)) {
    lines.push("", `\`${check.command}\` failed:`, "```", check.output_tail.slice(-1200).trim(), "```");
  }
  if (result.protected?.length) {
    lines.push(
      "",
      `⚠️ **It changes protected files:** ${result.protected.map((p) => `\`${p}\``).join(", ")}. CI, deployment and dependency files need their own yes. \`!approve ${result.id} --include-protected\` includes them; \`!approve ${result.id}\` leaves them out.`,
    );
  }
  if (result.binary?.length) {
    lines.push("", `⚠️ It changes binary files I can't commit: ${result.binary.join(", ")}.`);
  }
  lines.push(
    "",
    "**Commit message:**",
    quote(result.commit_message ?? ""),
    "",
    `**PR title:** ${result.pr?.title ?? ""}`,
    "**PR body:**",
    quote(result.pr?.body ?? ""),
    "",
    result.diffstat ? `\`\`\`\n${result.diffstat.trim()}\n\`\`\`` : "",
  );
  const ending = [
    "",
    `Reply \`!approve ${result.id}\` to commit, push and open the draft PR exactly as shown, or \`!reject ${result.id}\`. This waits ${options.approvalHours} hours.`,
  ];
  if (result.lessons) {
    ending.unshift("", `**Lessons it suggests:** ${result.lessons}`);
  }

  const head = lines.join("\n");
  const tail = ending.join("\n");
  const room = MAX_POST - head.length - tail.length - 40;
  let diff = result.diff ?? "";
  if (room < 500) {
    diff = "";
  } else if (diff.length > room) {
    const kept = diff.slice(0, room);
    diff = `${kept.slice(0, kept.lastIndexOf("\n"))}\n… (${diff.length - room} more characters of diff: the full change is in the PR once approved)`;
  }
  return [head, diff ? `\`\`\`diff\n${diff}\n\`\`\`` : "", tail].join("\n");
}

export function stoppedMessage(result: JobResult, ticket: string): string {
  return [
    `**I stopped on ${ticket}** (job \`${result.id}\`):`,
    "",
    quote(result.stop_reason ?? "No reason given."),
    "",
    result.summary ?? "",
    "",
    `Nothing was changed or pushed. Model cost: $${result.cost_usd.toFixed(2)}.`,
  ].join("\n");
}

export function failedMessage(result: JobResult, ticket: string): string {
  return [
    `**The job for ${ticket} didn't finish** (job \`${result.id}\`): ${result.error ?? result.status}.`,
    "",
    `Nothing was pushed. Model cost: $${result.cost_usd?.toFixed(2) ?? "0.00"}.`,
  ].join("\n");
}
