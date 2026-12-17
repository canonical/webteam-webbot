import { describe, expect, test } from "bun:test";
import { adfToText, JiraClient, normaliseIssue, renderTicket, type Ticket } from "../../services/agents/jira";
import { intake } from "../../services/agents/jobs/intake";
import { ticket } from "./fakes";

const doc = (...content: any[]) => ({ type: "doc", version: 1, content });
const p = (...content: any[]) => ({ type: "paragraph", content });
const text = (value: string, marks?: any[]) => ({ type: "text", text: value, ...(marks && { marks }) });

describe("adfToText", () => {
  test("keeps links, code, lists and headings", () => {
    const out = adfToText(
      doc(
        { type: "heading", attrs: { level: 2 }, content: [text("Steps")] },
        p(text("See "), text("the page", [{ type: "link", attrs: { href: "https://example.com/x" } }]), text(" and "), text("app.py", [{ type: "code" }])),
        {
          type: "bulletList",
          content: [
            { type: "listItem", content: [p(text("one"))] },
            { type: "listItem", content: [p(text("two"))] },
          ],
        },
        { type: "codeBlock", content: [text("yarn test")] },
        { type: "inlineCard", attrs: { url: "https://github.com/canonical/example/issues/1" } },
      ),
    );
    expect(out).toContain("## Steps");
    expect(out).toContain("See the page (https://example.com/x) and `app.py`");
    expect(out).toContain("- one\n- two");
    expect(out).toContain("```\nyarn test\n```");
    expect(out).toContain("https://github.com/canonical/example/issues/1");
  });

  test("copes with nothing and with plain strings", () => {
    expect(adfToText(null)).toBe("");
    expect(adfToText("plain")).toBe("plain");
  });
});

describe("normaliseIssue and renderTicket", () => {
  const issue = {
    key: "WD-9",
    fields: {
      summary: "Fix it",
      description: doc(p(text("Broken."))),
      issuetype: { name: "Bug" },
      status: { name: "In Progress", statusCategory: { key: "indeterminate" } },
      labels: ["Web"],
      components: [{ name: "ubuntu.com" }],
      security: { name: "Vendor Access Controlled" },
      assignee: { accountId: "abc123", displayName: "Sam", emailAddress: "sam@example.com" },
      comment: { comments: [{ author: { displayName: "Kim" }, created: "2026-12-01T10:00:00.000+0000", body: doc(p(text("Also the header."))) }] },
    },
  };

  test("flattens the fields webbot needs", () => {
    const t = normaliseIssue(issue, "https://example.atlassian.net", [
      { object: { title: "Design", url: "https://example.com/design" } },
      { object: { title: "No url" } },
    ]);
    expect(t).toMatchObject({
      key: "WD-9",
      url: "https://example.atlassian.net/browse/WD-9",
      description: "Broken.",
      statusCategory: "indeterminate",
      components: ["ubuntu.com"],
      securityLevel: "Vendor Access Controlled",
      comments: [{ author: "Kim", created: "2026-12-01", body: "Also the header." }],
      links: [{ title: "Design", url: "https://example.com/design" }],
    });
    expect(t.assignee?.accountId).toBe("abc123");
  });

  test("renders a ticket for the worker", () => {
    const out = renderTicket(normaliseIssue(issue, "https://example.atlassian.net"));
    expect(out).toContain("WD-9: Fix it");
    expect(out).toContain("Components: ubuntu.com.");
    expect(out).toContain("- Kim, 2026-12-01: Also the header.");
  });
});

describe("JiraClient", () => {
  test("only talks to Atlassian Cloud sites over HTTPS", () => {
    expect(() => new JiraClient("http://example.atlassian.net", "a@b.c", "t")).toThrow();
    expect(() => new JiraClient("https://jira.example.com", "a@b.c", "t")).toThrow();
    expect(() => new JiraClient("https://example.atlassian.net", "a@b.c", "t")).not.toThrow();
  });
});

describe("intake", () => {
  test("lets an ordinary bug through", () => {
    expect(intake(ticket())).toEqual({ go: true, reasons: [] });
  });

  test("stops on what create-ticket-pr's intake stops on", () => {
    const cases: [Partial<Ticket>, string][] = [
      [{ description: "This is an XSS vulnerability." }, "vulnerability"],
      [{ summary: "Fix CVE-2026-1234" }, "vulnerability"],
      [{ securityLevel: "Canonical Only" }, "security level"],
      [{ type: "Epic" }, "epic"],
      [{ status: "Done", statusCategory: "done" }, "Done"],
      [{ status: "In Review", statusCategory: "indeterminate" }, "already handled"],
      [{ summary: "UX - tidy the menu" }, "design or UX"],
      [{ labels: ["copy-update"] }, "copy or page work"],
      [{ summary: "Dev - Update the pricing page" }, "copy or page work"],
    ];
    for (const [overrides, reason] of cases) {
      const result = intake(ticket(overrides));
      expect(result.go).toBe(false);
      expect(result.reasons.join(" ")).toContain(reason);
    }
  });

  test("the usual WD security level is fine", () => {
    expect(intake(ticket({ securityLevel: "Vendor Access Controlled" })).go).toBe(true);
  });

  test("someone else's ticket needs them", () => {
    const assignee = { accountId: "abc", displayName: "Sam", email: "Sam@example.com" };
    expect(intake(ticket({ assignee })).reasons[0]).toContain("assigned to Sam");
    expect(intake(ticket({ assignee }), { jiraAccountId: "abc" }).go).toBe(true);
    expect(intake(ticket({ assignee }), { email: "sam@example.com" }).go).toBe(true);
  });
});
