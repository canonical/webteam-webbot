import { httpRequest } from "./http";

// Reading Jira tickets with a service account. Webbot never changes a
// ticket: create-ticket-pr's rules forbid it, because automation reacts to
// comments, statuses and fields.

export const TICKET_KEY = /^[A-Z][A-Z0-9]{1,9}-\d{1,7}$/;

export interface JiraUser {
  accountId: string;
  displayName: string;
  email?: string;
}

export interface Ticket {
  key: string;
  url: string;
  summary: string;
  description: string;
  type: string;
  status: string;
  // new | indeterminate | done
  statusCategory: string;
  labels: string[];
  components: string[];
  priority?: string;
  securityLevel?: string;
  assignee?: JiraUser;
  reporter?: JiraUser;
  comments: { author: string; created: string; body: string }[];
  links: { title: string; url: string }[];
}

export interface JiraPort {
  getIssue(key: string): Promise<Ticket>;
  getUser(accountId: string): Promise<JiraUser | null>;
}

export class JiraError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
  }
}

export class JiraClient implements JiraPort {
  private site: string;

  constructor(
    site: string,
    private email: string,
    private token: string,
  ) {
    const url = new URL(site);
    if (url.protocol !== "https:" || !url.hostname.endsWith(".atlassian.net")) {
      throw new Error(`${site} isn't an https://<name>.atlassian.net site`);
    }
    this.site = `https://${url.hostname}`;
  }

  private async get<T>(path: string): Promise<T> {
    const response = await httpRequest(`${this.site}${path}`, {
      method: "GET",
      headers: {
        Authorization: `Basic ${Buffer.from(`${this.email}:${this.token}`).toString("base64")}`,
        Accept: "application/json",
      },
      timeoutMs: 30_000,
    });
    if (!response.ok) {
      throw new JiraError(
        `Jira ${response.status} for ${path.split("?")[0]}`,
        response.status,
      );
    }
    return JSON.parse(response.text) as T;
  }

  async getIssue(key: string): Promise<Ticket> {
    if (!TICKET_KEY.test(key)) {
      throw new JiraError(`${key} isn't a ticket key`, 400);
    }
    const fields = [
      "summary",
      "description",
      "issuetype",
      "status",
      "labels",
      "components",
      "priority",
      "security",
      "assignee",
      "reporter",
      "comment",
    ].join(",");
    const issue = await this.get<any>(`/rest/api/3/issue/${key}?fields=${fields}`);
    let links: any[] = [];
    try {
      links = await this.get<any[]>(`/rest/api/3/issue/${key}/remotelink`);
    } catch {
      // Remote links are a nice-to-have.
    }
    return normaliseIssue(issue, this.site, links);
  }

  async getUser(accountId: string): Promise<JiraUser | null> {
    try {
      const user = await this.get<any>(
        `/rest/api/3/user?accountId=${encodeURIComponent(accountId)}`,
      );
      return toUser(user) ?? null;
    } catch (error) {
      if (error instanceof JiraError && error.status === 404) return null;
      throw error;
    }
  }
}

function toUser(user: any): JiraUser | undefined {
  if (!user?.accountId) return undefined;
  return {
    accountId: user.accountId,
    displayName: user.displayName ?? "",
    // Often hidden by the person's privacy settings.
    email: user.emailAddress || undefined,
  };
}

export function normaliseIssue(issue: any, site: string, links: any[] = []): Ticket {
  const f = issue.fields ?? {};
  return {
    key: issue.key,
    url: `${site}/browse/${issue.key}`,
    summary: f.summary ?? "",
    description: adfToText(f.description).trim(),
    type: f.issuetype?.name ?? "",
    status: f.status?.name ?? "",
    statusCategory: f.status?.statusCategory?.key ?? "",
    labels: f.labels ?? [],
    components: (f.components ?? []).map((c: any) => c.name),
    priority: f.priority?.name,
    securityLevel: f.security?.name,
    assignee: toUser(f.assignee),
    reporter: toUser(f.reporter),
    comments: (f.comment?.comments ?? []).map((c: any) => ({
      author: c.author?.displayName ?? "",
      created: (c.created ?? "").slice(0, 10),
      body: adfToText(c.body).trim(),
    })),
    links: links
      .map((l) => ({ title: l.object?.title ?? "", url: l.object?.url ?? "" }))
      .filter((l) => l.url),
  };
}

// Atlassian Document Format to plain text, keeping link targets, lists and
// code, which is what the worker and the router need.
export function adfToText(node: any): string {
  if (!node) return "";
  if (typeof node === "string") return node;
  const children = () => (node.content ?? []).map(adfToText).join("");
  switch (node.type) {
    case "doc":
      return children();
    case "paragraph":
      return `${children()}\n\n`;
    case "heading":
      return `${"#".repeat(node.attrs?.level ?? 1)} ${children()}\n\n`;
    case "text": {
      const link = (node.marks ?? []).find((m: any) => m.type === "link");
      const code = (node.marks ?? []).some((m: any) => m.type === "code");
      let text: string = node.text ?? "";
      if (code) text = `\`${text}\``;
      if (link?.attrs?.href && link.attrs.href !== node.text) {
        text = `${text} (${link.attrs.href})`;
      }
      return text;
    }
    case "hardBreak":
      return "\n";
    case "bulletList":
      return `${(node.content ?? []).map((item: any) => `- ${adfToText(item).trim()}\n`).join("")}\n`;
    case "orderedList":
      return `${(node.content ?? [])
        .map((item: any, i: number) => `${i + 1}. ${adfToText(item).trim()}\n`)
        .join("")}\n`;
    case "listItem":
      return children().replace(/\n\n+/g, "\n");
    case "codeBlock":
      return `\`\`\`\n${children()}\n\`\`\`\n\n`;
    case "blockquote":
      return `${children()
        .trim()
        .split("\n")
        .map((line: string) => `> ${line}`)
        .join("\n")}\n\n`;
    case "rule":
      return "---\n\n";
    case "mention":
      return node.attrs?.text ?? "@someone";
    case "emoji":
      return node.attrs?.text ?? node.attrs?.shortName ?? "";
    case "inlineCard":
    case "blockCard":
    case "embedCard":
      return node.attrs?.url ? `${node.attrs.url} ` : "";
    case "mediaSingle":
    case "mediaGroup":
    case "media":
      return "[image]\n\n";
    case "table":
      return `${children()}\n`;
    case "tableRow":
      return `| ${(node.content ?? []).map((cell: any) => adfToText(cell).trim().replace(/\n+/g, " ")).join(" | ")} |\n`;
    default:
      return children();
  }
}

const MAX_COMMENTS = 10;
const MAX_TICKET_CHARS = 24_000;

// The ticket as the worker sees it, between <ticket> markers.
export function renderTicket(ticket: Ticket): string {
  const lines = [
    `${ticket.key}: ${ticket.summary}`,
    `Type: ${ticket.type}. Status: ${ticket.status}.`,
  ];
  if (ticket.priority) lines.push(`Priority: ${ticket.priority}.`);
  if (ticket.labels.length) lines.push(`Labels: ${ticket.labels.join(", ")}.`);
  if (ticket.components.length) lines.push(`Components: ${ticket.components.join(", ")}.`);
  lines.push("", "Description:", ticket.description || "(none)");
  const comments = ticket.comments.slice(-MAX_COMMENTS);
  if (comments.length) {
    lines.push("", `Comments (latest ${comments.length}):`);
    for (const c of comments) {
      lines.push(`- ${c.author}, ${c.created}: ${c.body}`);
    }
  }
  if (ticket.links.length) {
    lines.push("", "Links:");
    for (const link of ticket.links) lines.push(`- ${link.title}: ${link.url}`);
  }
  const text = lines.join("\n");
  return text.length <= MAX_TICKET_CHARS ? text : `${text.slice(0, MAX_TICKET_CHARS)}\n[…cut…]`;
}
