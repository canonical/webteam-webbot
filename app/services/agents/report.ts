import type { PullRequest } from "./github";
import type { ReviewOutcome, ReviewRequest } from "./types";

export const SUMMARY_MARKER = "<!-- webbot:summary -->";

export function describeRequest(request: ReviewRequest): string {
  const models = request.models.join(
    request.mode === "sequential" ? " → " : ", ",
  );
  const options = [
    request.commitBetweenSteps && "committing each model's suggestions",
    request.commitBeforeHandover && "committing what is left at the end",
    request.effort && `effort ${request.effort}`,
  ].filter(Boolean);
  return `\`${request.preset}\` (${models})${options.length ? `, ${options.join(", ")}` : ""}`;
}

export function statusComment(
  request: ReviewRequest,
  askedBy: string,
  status: string,
): string {
  return [
    `### 🤖 Webbot review: ${describeRequest(request)}`,
    "",
    `Asked by ${askedBy}. ${status}`,
    "",
    SUMMARY_MARKER,
  ].join("\n");
}

const short = (sha?: string) => (sha ? `\`${sha.slice(0, 7)}\`` : "");

export function summaryComment(
  outcome: ReviewOutcome,
  askedBy: string,
): string {
  const { request } = outcome;
  const rows = outcome.steps.map((step) => {
    const { review } = step;
    const found = review.error
      ? `failed: ${review.error}`
      : `${review.findings.length + review.offDiff.length}`;
    const committed = step.commitSha
      ? `${step.applied.length} in ${short(step.commitSha)}`
      : step.applied.length > 0
        ? `${step.applied.length} (dry run)`
        : "";
    return `| ${step.step} | ${review.model} | ${found} | ${committed} | $${review.costUsd.toFixed(3)} |`;
  });

  const skipped = [
    ...outcome.steps.flatMap((step) => step.skipped),
    ...(outcome.handover?.skipped ?? []),
  ];

  return [
    `### 🤖 Webbot review: ${describeRequest(request)}`,
    "",
    `Asked by ${askedBy}. Done.`,
    "",
    "| Step | Model | Findings | Committed | Cost |",
    "| --- | --- | --- | --- | --- |",
    ...rows,
    "",
    ...(outcome.synthesis ? ["**Summary across the models**", "", outcome.synthesis, ""] : []),
    ...(outcome.handover
      ? [
          outcome.handover.commitSha
            ? `Committed ${outcome.handover.applied.length} suggestions still open in ${short(outcome.handover.commitSha)} before handing back.`
            : `${outcome.handover.applied.length} suggestions still open would be committed (dry run).`,
          "",
        ]
      : []),
    ...(skipped.length > 0
      ? [
          "Suggestions not committed:",
          ...skipped.map(
            ({ finding, reason }) =>
              `- \`${finding.path}:${finding.line}\` ${finding.title}: ${reason}`,
          ),
          "",
        ]
      : []),
    ...(outcome.stoppedEarly ? [`⚠️ ${outcome.stoppedEarly}`, ""] : []),
    `Total cost: $${outcome.costUsd.toFixed(3)}. Each model's review is above, with its comments on the changed lines.`,
    "",
    SUMMARY_MARKER,
  ].join("\n");
}

export function authorMessage(
  outcome: ReviewOutcome,
  pull: PullRequest,
  repoName: string,
): string {
  const findings = outcome.steps.reduce(
    (total, step) =>
      total + step.review.findings.length + step.review.offDiff.length,
    0,
  );
  const commits = [
    ...outcome.steps.map((step) => step.commitSha),
    outcome.handover?.commitSha,
  ].filter(Boolean).length;
  const failed = outcome.steps.filter((step) => step.review.error).length;

  return [
    `🤖 The webbot review of your pull request [${repoName}#${pull.number}: ${pull.title}](${pull.html_url}) is done.`,
    "",
    `- ${describeRequest(outcome.request)}`,
    `- ${findings} findings${commits ? `, and I pushed ${commits} commit${commits > 1 ? "s" : ""} with fixes` : ""}`,
    ...(failed ? [`- ${failed} model${failed > 1 ? "s" : ""} could not review`] : []),
    ...(outcome.stoppedEarly ? [`- ${outcome.stoppedEarly}`] : []),
    `- Cost: $${outcome.costUsd.toFixed(2)}`,
  ].join("\n");
}
