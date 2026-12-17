import { describe, expect, test } from "bun:test";
import { expandHost, extractSignals } from "../../services/agents/graph/signals";
import {
  describeRoute,
  flaskPattern,
  matchRoutes,
  routeTicket,
} from "../../services/agents/graph/router";
import { RepoGraph, type GraphSource } from "../../services/agents/graph/store";
import type { ModelClient } from "../../services/agents/openrouter";

// A small graph in the indexer's format: a site that mounts the blog
// package and Discourse docs, the blog package, and Vanilla.
const GRAPH = {
  attributes: { built_at: "2026-12-17T00:00:00+00:00" },
  options: { type: "directed", multi: false, allowSelfLoops: false },
  nodes: [
    { key: "repo:canonical/example.com", attributes: { type: "repo" } },
    { key: "repo:canonical/other.example.com", attributes: { type: "repo" } },
    { key: "repo:canonical/canonicalwebteam.blog", attributes: { type: "repo" } },
    { key: "repo:canonical/vanilla-framework", attributes: { type: "repo" } },
    { key: "site:example.com", attributes: { type: "site", host: "example.com" } },
    { key: "site:other.example.com", attributes: { type: "site", host: "other.example.com" } },
    {
      key: "path:example.com/blog",
      attributes: { type: "path", prefix: "/blog", repo: "canonical/example.com", file: "webapp/app.py", line: 10 },
    },
    {
      key: "path:example.com/docs",
      attributes: { type: "path", prefix: "/docs", repo: "canonical/example.com", file: "webapp/app.py", line: 20 },
    },
    { key: "pkg:pypi:canonicalwebteam-blog", attributes: { type: "package", name: "canonicalwebteam.blog" } },
    { key: "pkg:pypi:canonicalwebteam-discourse", attributes: { type: "package", name: "canonicalwebteam.discourse" } },
    {
      key: "pkg:npm:vanilla-framework",
      attributes: { type: "package", name: "vanilla-framework", macros: ["vf_hero", "vf_tiered_list"] },
    },
    { key: "ext:discourse.example.com", attributes: { type: "external", host: "discourse.example.com" } },
  ],
  edges: [
    ["site:example.com", "repo:canonical/example.com", "served_by"],
    ["site:other.example.com", "repo:canonical/other.example.com", "served_by"],
    ["site:example.com", "path:example.com/blog", "has_path"],
    ["site:example.com", "path:example.com/docs", "has_path"],
    ["path:example.com/blog", "pkg:pypi:canonicalwebteam-blog", "handled_by"],
    ["path:example.com/docs", "pkg:pypi:canonicalwebteam-discourse", "handled_by"],
    ["path:example.com/docs", "ext:discourse.example.com", "content_from"],
    ["pkg:pypi:canonicalwebteam-blog", "repo:canonical/canonicalwebteam.blog", "lives_in"],
    ["pkg:npm:vanilla-framework", "repo:canonical/vanilla-framework", "lives_in"],
    ["repo:canonical/example.com", "pkg:pypi:canonicalwebteam-blog", "depends_on", { version: "7.4.3", file: "requirements.txt" }],
    ["repo:canonical/other.example.com", "pkg:pypi:canonicalwebteam-blog", "depends_on", { version: "7.4.2", file: "requirements.txt" }],
  ].map(([source, target, type, extra]) => ({
    key: `${type}:${source}->${target}`,
    source,
    target,
    attributes: { type, ...(extra as object) },
  })),
};

const SITE_INDEX = {
  repo: "canonical/example.com",
  routes: [
    { path: "/careers/<slug>", kind: "route", handler: "role", file: "webapp/careers.py", line: 5, methods: [], templates: ["careers/role.html"] },
    { path: "/careers/all", kind: "route", handler: "all_roles", file: "webapp/app.py", line: 30, methods: [] },
    { path: "/<path:subpath>", kind: "template-finder", handler: "template_finder_view", file: "webapp/app.py", line: 40, methods: [] },
  ],
  blueprint_routes: [],
  mounts: [],
  pages: {
    "/about": "templates/about/index.html",
    "/blog": "templates/blog/index.html",
    "/blog/article": "templates/blog/article.html",
  },
  macros_used: { vf_hero: { count: 1, files: ["templates/about/index.html"] } },
};

const BLOG_INDEX = {
  repo: "canonical/canonicalwebteam.blog",
  routes: [],
  blueprint_routes: [
    { path: "/<slug>", kind: "route", handler: "article", file: "canonicalwebteam/blog/blueprint.py", line: 51, methods: [] },
  ],
  mounts: [],
  pages: {},
  macros_used: {},
};

function source(files: Record<string, unknown>): GraphSource {
  return {
    read: async (file) => (file in files ? JSON.stringify(files[file]) : null),
    describe: () => "test",
  };
}

async function graph() {
  return RepoGraph.load(
    source({
      "graph.json": GRAPH,
      "catalog.json": [
        { repo: "canonical/example.com", summary: "The example website." },
        { repo: "canonical/canonicalwebteam.blog", summary: "Blog views." },
      ],
      "index/canonical__example.com.json": SITE_INDEX,
      "index/canonical__canonicalwebteam.blog.json": BLOG_INDEX,
    }),
  );
}

describe("signals", () => {
  test("expands the short names tickets use", () => {
    expect(expandHost("c.com")).toBe("canonical.com");
    expect(expandHost("cs.c.com")).toBe("cs.canonical.com");
    expect(expandHost("jp.u.com")).toBe("jp.ubuntu.com");
    expect(expandHost("www.ubuntu.com")).toBe("ubuntu.com");
    expect(expandHost("staging.canonical.com")).toBe("canonical.com");
  });

  test("finds links, hosts, packages and macros", () => {
    const signals = extractSignals(
      "On https://ubuntu.com/kubernetes/install?x=1, and jp.u.com/blog. " +
        "See github.com/canonical/canonicalwebteam.blog/pull/12 and canonical/ubuntu.com. " +
        "Uses vf_tiered-list and canonicalwebteam.image-template. Mail someone@ubuntu.com. " +
        "The /careers/all page and templates/index.html.",
    );
    expect(signals.urls.map((u) => `${u.host}${u.path}`)).toEqual([
      "ubuntu.com/kubernetes/install",
      "jp.ubuntu.com/blog",
    ]);
    expect(signals.github).toMatchObject([
      { repo: "canonical/canonicalwebteam.blog", kind: "pull", number: 12 },
    ]);
    // The repository inside the GitHub link is already counted as a link.
    expect(signals.repos).toEqual(["canonical/ubuntu.com"]);
    expect(signals.packages).toContain("canonicalwebteam.image-template");
    expect(signals.macros).toEqual(["vf_tiered_list"]);
    expect(signals.paths).toEqual(["/careers/all"]);
  });

  test("a full stop after a GitHub link is not part of the name", () => {
    const signals = extractSignals("See https://github.com/canonical/ubuntu.com.");
    expect(signals.github[0]?.repo).toBe("canonical/ubuntu.com");
  });
});

describe("Flask rules", () => {
  test("converters", () => {
    expect(flaskPattern("/careers/<slug>")!.test("/careers/engineering")).toBe(true);
    expect(flaskPattern("/careers/<slug>")!.test("/careers/a/b")).toBe(false);
    expect(flaskPattern("/docs/<path:p>")!.test("/docs/a/b")).toBe(true);
    expect(flaskPattern("/n/<int:id>")!.test("/n/12")).toBe(true);
    expect(flaskPattern("/n/<int:id>")!.test("/n/x")).toBe(false);
    const regex = flaskPattern(`/<regex("[0-9]{4}"):year>/<slug>`)!;
    expect(regex.test("/2024/hello")).toBe(true);
    expect(regex.test("/abcd/hello")).toBe(false);
    expect(flaskPattern("/")!.test("/")).toBe(true);
  });

  test("the most specific route comes first, catch-alls never", () => {
    const routes = matchRoutes(SITE_INDEX.routes as any, "/careers/all");
    expect(routes.map((r) => r.path)).toEqual(["/careers/all", "/careers/<slug>"]);
  });
});

describe("routing", () => {
  test("a page with its own template", async () => {
    const result = await routeTicket(await graph(), {
      summary: "Spacing on example.com/about is wrong",
    });
    expect(result.status).toBe("chosen");
    expect(result.repo).toBe("canonical/example.com");
    expect(result.method).toBe("rules");
    expect(result.files[0]).toMatchObject({ file: "templates/about/index.html" });
    expect(result.notes.join(" ")).toContain("vf_hero");
  });

  test("a route with the template its handler renders", async () => {
    const result = await routeTicket(await graph(), {
      summary: "example.com/careers/engineering shows nothing",
    });
    expect(result.repo).toBe("canonical/example.com");
    expect(result.files.map((f) => f.file)).toEqual([
      "webapp/careers.py",
      "templates/careers/role.html",
    ]);
  });

  test("a mounted package is a close call without a model", async () => {
    const result = await routeTicket(await graph(), {
      summary: "Titles on https://example.com/blog/my-post show &amp;",
    });
    expect(result.status).toBe("ambiguous");
    expect(result.candidates.map((c) => c.repo)).toEqual([
      "canonical/canonicalwebteam.blog",
      "canonical/example.com",
    ]);
    const blog = result.candidates[0]!;
    expect(blog.files[0]).toMatchObject({
      file: "canonicalwebteam/blog/blueprint.py",
      line: 51,
    });
    // The site's template at /blog/article is shadowed by the mount.
    const site = result.candidates[1]!;
    expect(site.reasons).not.toContain("has the template for /blog/article");
    expect(result.related).toContainEqual({
      repo: "canonical/other.example.com",
      why: expect.stringContaining("pins canonicalwebteam.blog 7.4.2"),
    });
  });

  test("a model settles a close call, choosing only a candidate", async () => {
    const calls: any[] = [];
    const models: ModelClient = {
      chat: async (model, messages, options) => {
        calls.push({ model, messages, options });
        return {
          content: JSON.stringify({
            repo: "canonical/canonicalwebteam.blog",
            confidence: "high",
            reason: "The titles come from the package's API code.",
          }),
          costUsd: 0.0004,
        };
      },
    };
    const result = await routeTicket(
      await graph(),
      { summary: "Titles on https://example.com/blog/my-post show &amp;" },
      { models, modelId: "cheap/model" },
    );
    expect(result.status).toBe("chosen");
    expect(result.method).toBe("model");
    expect(result.repo).toBe("canonical/canonicalwebteam.blog");
    expect(result.costUsd).toBe(0.0004);
    // Only the candidates' cards and the ticket were sent.
    const prompt = calls[0].messages[1].content as string;
    expect(prompt).toContain("Blog views.");
    expect(prompt).toContain("<ticket>");
    expect(calls[0].options.schema.schema.properties.repo.enum).toEqual([
      "canonical/canonicalwebteam.blog",
      "canonical/example.com",
      "unsure",
    ]);
    expect(result.related.map((r) => r.repo)).toEqual([
      "canonical/example.com",
      "canonical/other.example.com",
    ]);
  });

  test("an unsure model leaves it to a person", async () => {
    const models: ModelClient = {
      chat: async () => ({
        content: '{"repo": "unsure", "confidence": "low", "reason": "Could be either."}',
        costUsd: 0,
      }),
    };
    const result = await routeTicket(
      await graph(),
      { summary: "example.com/blog looks odd" },
      { models, modelId: "cheap/model" },
    );
    expect(result.status).toBe("ambiguous");
    expect(result.notes.join(" ")).toContain("Could be either.");
  });

  test("Discourse docs are flagged as content", async () => {
    const result = await routeTicket(await graph(), {
      summary: "Typo on example.com/docs/install",
    });
    expect(result.notes.join(" ")).toContain("discourse.example.com");
  });

  test("links and names", async () => {
    const linked = await routeTicket(await graph(), {
      summary: "Follow up on github.com/canonical/canonicalwebteam.blog/issues/3",
    });
    expect(linked.repo).toBe("canonical/canonicalwebteam.blog");
    const macro = await routeTicket(await graph(), {
      summary: "vf_tiered-list has no top border",
    });
    expect(macro.repo).toBe("canonical/vanilla-framework");
    const nothing = await routeTicket(await graph(), { summary: "It's broken" });
    expect(nothing.status).toBe("unknown");
    expect(describeRoute(nothing)).toContain("Nothing in the ticket");
  });

  test("unknown hosts and paths are noted, not guessed", async () => {
    const result = await routeTicket(await graph(), {
      summary: "example.com/nowhere and unknown.example.org/x",
    });
    expect(result.repo).toBe("canonical/example.com");
    expect(result.notes.join(" ")).toContain("No route, mount or template");
    expect(result.notes.join(" ")).toContain("unknown.example.org");
  });
});
