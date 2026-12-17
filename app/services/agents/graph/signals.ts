// What a ticket says about where its change belongs, found without a model:
// links, hostnames, package and macro names.

export interface UrlSignal {
  host: string;
  path: string;
  // As written in the ticket, for explanations.
  raw: string;
}

export interface GitHubSignal {
  repo: string;
  kind?: string;
  number?: number;
  path?: string;
  raw: string;
}

export interface Signals {
  urls: UrlSignal[];
  github: GitHubSignal[];
  // owner/name written out, e.g. "canonical/ubuntu.com".
  repos: string[];
  packages: string[];
  macros: string[];
  // Paths written without a host, e.g. "the /blog page".
  paths: string[];
}

const TLDS = "com|io|net|org|design|haus|cn|jp|dev|cloud|ai|uk|de|fr|tw";
const HOST = new RegExp(
  String.raw`(?<![@\w./-])(?:https?:\/\/)?((?:[a-z0-9-]+\.)+(?:${TLDS}))(?![\w-])(\/[^\s)"'<>\]\[|,]*)?`,
  "gi",
);
const GITHUB = /github\.com\/([\w.-]+)\/([\w.-]+)(?:\/(pull|issues|blob|tree|commit)\/([^\s)"'<>\]#?]+))?/gi;
const REPO_NAME = /(?<![\w./-])(canonical\/[\w.-]+[\w])(?![\w/-])/gi;
const PACKAGE = /(?<![\w.-])(canonicalwebteam[._-][a-z0-9_-]+|@canonical\/[a-z0-9-]+|vanilla-framework)(?![\w-])/gi;
const MACRO = /\bvf_[a-z0-9_-]+\b/gi;
const BARE_PATH = /(?<![\w.:/-])(\/[a-z0-9][a-z0-9_\-/]*)(?![\w.])/gi;

// Short names used in tickets, per the create-ticket-pr skill.
export function expandHost(host: string): string {
  let value = host.toLowerCase().replace(/\.$/, "");
  if (value === "c.com") value = "canonical.com";
  else if (value === "u.com") value = "ubuntu.com";
  else if (value.endsWith(".c.com")) value = value.slice(0, -6) + ".canonical.com";
  else if (value.endsWith(".u.com")) value = value.slice(0, -6) + ".ubuntu.com";
  return value.replace(/^(www|staging)\./, "");
}

function cleanPath(path: string | undefined): string {
  if (!path) {
    return "/";
  }
  let value = path.split(/[?#]/)[0] ?? "/";
  value = value.replace(/[.,;:!]+$/, "");
  if (value.length > 1) {
    value = value.replace(/\/+$/, "");
  }
  return value || "/";
}

function unique<T>(values: T[], key: (value: T) => string = String): T[] {
  const seen = new Set<string>();
  return values.filter((value) => {
    const k = key(value);
    if (seen.has(k)) {
      return false;
    }
    seen.add(k);
    return true;
  });
}

export function normaliseMacro(name: string): string {
  return name.toLowerCase().replace(/-/g, "_");
}

export function extractSignals(text: string): Signals {
  const github: GitHubSignal[] = [];
  for (const match of text.matchAll(GITHUB)) {
    const [raw, owner, name, kind, rest] = match;
    // A full stop ending the sentence isn't part of the name.
    const repo = `${owner}/${name!.replace(/\.+$/, "")}`.replace(/\.git$/, "");
    const signal: GitHubSignal = { repo, raw };
    if (kind) {
      signal.kind = kind;
      if (kind === "pull" || kind === "issues") {
        const number = Number.parseInt(rest ?? "", 10);
        if (Number.isFinite(number)) signal.number = number;
      } else if (kind === "blob" || kind === "tree") {
        // blob/<ref>/<path>
        signal.path = (rest ?? "").split("/").slice(1).join("/") || undefined;
      }
    }
    github.push(signal);
  }

  const urls: UrlSignal[] = [];
  for (const match of text.matchAll(HOST)) {
    const [raw, host, path] = match;
    if (!host) continue;
    const expanded = expandHost(host);
    if (expanded === "github.com" || expanded.endsWith(".atlassian.net")) {
      continue;
    }
    urls.push({ host: expanded, path: cleanPath(path), raw });
  }

  // Bare paths, once the URLs they belong to are taken out.
  let rest = text;
  for (const signal of [...github, ...urls]) {
    rest = rest.split(signal.raw).join(" ");
  }
  const paths = unique(
    [...rest.matchAll(BARE_PATH)]
      .map((m) => cleanPath(m[1]))
      .filter((p) => p.length > 1 && !/\.(html|py|js|ts|scss|md|json|ya?ml|jinja)$/.test(p)),
  );

  return {
    github: unique(github, (g) => g.raw),
    urls: unique(urls, (u) => `${u.host}${u.path}`),
    repos: unique([...text.matchAll(REPO_NAME)].map((m) => m[1]!.toLowerCase())),
    packages: unique(
      [...text.matchAll(PACKAGE)].map((m) => m[1]!.toLowerCase()),
    ),
    macros: unique([...text.matchAll(MACRO)].map((m) => normaliseMacro(m[0]))),
    paths,
  };
}
