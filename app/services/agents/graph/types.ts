// The shapes webteam-agents' indexer writes. Only the fields routing reads
// are listed; the files hold more.

export interface RouteEntry {
  path: string | null;
  methods: string[];
  handler: string | null;
  file: string;
  line: number;
  kind: "route" | "rule" | "template-finder";
  package?: string;
  templates?: string[];
  blueprint?: string;
}

export interface MountEntry {
  prefix: string | null;
  kind: "blueprint" | "package-blueprint" | "package-view";
  package: string | null;
  content_from?: string[];
  file: string;
  line: number;
}

export interface RepoIndex {
  repo: string;
  sha: string;
  branch: string;
  kind: string[];
  summary: string | null;
  sites: string[];
  instructions: string[];
  routes: RouteEntry[];
  // Views a package builds for sites to mount, relative to where they do.
  blueprint_routes: RouteEntry[];
  mounts: MountEntry[];
  pages: Record<string, string>;
  macros_used: Record<string, { count: number; files: string[] }>;
  template_finder: boolean;
  scripts: Record<string, string>;
  has_tests: boolean;
}

export interface Card {
  repo: string;
  kind: string[];
  summary: string | null;
  sites: string[];
  provides: string[];
  used_by: string[];
  uses: string[];
  mounts: string[];
  ticket_projects: string[];
}

export interface FileHint {
  file: string;
  line?: number;
  why: string;
}

export interface Candidate {
  repo: string;
  score: number;
  reasons: string[];
  files: FileHint[];
}

export interface RouteResult {
  status: "chosen" | "ambiguous" | "unknown";
  repo?: string;
  // How the repository was picked.
  method: "rules" | "model" | "none";
  candidates: Candidate[];
  // Other repositories the change may touch, such as sites that pin a
  // package and will need a version bump.
  related: { repo: string; why: string }[];
  // Things a person should know, such as pages built from Discourse.
  notes: string[];
  // Where to start reading in the chosen repository.
  files: FileHint[];
  costUsd: number;
}

export interface TicketText {
  summary: string;
  description?: string;
  components?: string[];
  labels?: string[];
}
