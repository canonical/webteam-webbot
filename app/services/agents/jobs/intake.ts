import type { Ticket } from "../jira";

// The rules from create-ticket-pr's intake.md that can be checked from a
// ticket's fields, before any model reads it. The worker applies the rest.

export interface Requester {
  jiraAccountId?: string;
  email?: string;
}

export interface IntakeResult {
  go: boolean;
  reasons: string[];
}

const COPY_LABELS = ["copy-update", "new-page", "page-update", "case-study", "sites_bau"];
// The usual level on WD tickets, and not a restricted one.
const UNRESTRICTED_LEVELS = ["vendor access controlled"];

export function intake(ticket: Ticket, requester: Requester = {}): IntakeResult {
  const reasons: string[] = [];
  const type = ticket.type.toLowerCase();
  const status = ticket.status.toLowerCase();
  const text = `${ticket.summary}\n${ticket.description}`;

  if (/vulnerab|exploit|\bCVE-\d{4}-\d+/i.test(text)) {
    reasons.push(
      "It may be a vulnerability report. A public branch or PR would disclose it, so this needs a person.",
    );
  }
  if (
    ticket.securityLevel &&
    !UNRESTRICTED_LEVELS.includes(ticket.securityLevel.toLowerCase())
  ) {
    reasons.push(
      `It has the security level "${ticket.securityLevel}", so its content can't go into a public repository.`,
    );
  }
  if (type === "epic") {
    reasons.push("It's an epic. Run this on one of its child tickets instead.");
  }
  if (ticket.statusCategory === "done") {
    reasons.push(`It's ${ticket.status}.`);
  } else if (/review|blocked/.test(status)) {
    reasons.push(`It's ${ticket.status}, so it's already handled or waiting on something.`);
  }
  if (/^\s*(visual design|ux)\s*-/i.test(ticket.summary)) {
    reasons.push("It's a design or UX task, not engineering work.");
  }
  const copy = ticket.labels.find((label) => COPY_LABELS.includes(label.toLowerCase()));
  if (copy || /^\s*dev\s*-\s*(create|refresh|update)\b/i.test(ticket.summary)) {
    reasons.push(
      `It's copy or page work${copy ? ` (labelled ${copy})` : ""}, which has its own process.`,
    );
  }
  const assignee = ticket.assignee;
  if (assignee && !isRequester(assignee, requester)) {
    reasons.push(
      `It's assigned to ${assignee.displayName || "someone else"}. They may have started; they can run it, or reassign it to you.`,
    );
  }
  return { go: reasons.length === 0, reasons };
}

function isRequester(
  assignee: NonNullable<Ticket["assignee"]>,
  requester: Requester,
): boolean {
  if (requester.jiraAccountId && assignee.accountId === requester.jiraAccountId) {
    return true;
  }
  return Boolean(
    requester.email &&
      assignee.email &&
      requester.email.toLowerCase() === assignee.email.toLowerCase(),
  );
}
