import { readFile } from "fs/promises";
import path from "path";
import { DirectedGraph } from "graphology";
import type { GitHubClient } from "../github";
import type { Card, RepoIndex } from "./types";

// Where the indexer's output is read from: a local directory for a trial,
// or the webteam-agents repository on GitHub once it is deployed.
export interface GraphSource {
  read(file: string): Promise<string | null>;
  describe(): string;
}

export class LocalGraphSource implements GraphSource {
  constructor(private dir: string) {}

  async read(file: string): Promise<string | null> {
    try {
      return await readFile(path.join(this.dir, file), "utf8");
    } catch (error: any) {
      if (error?.code === "ENOENT") {
        return null;
      }
      throw error;
    }
  }

  describe(): string {
    return this.dir;
  }
}

export class GitHubGraphSource implements GraphSource {
  constructor(
    private client: () => Promise<GitHubClient>,
    private owner: string,
    private repo: string,
    private ref = "main",
    private dir = "data",
  ) {}

  async read(file: string): Promise<string | null> {
    const github = await this.client();
    return github.getFile(this.owner, this.repo, `${this.dir}/${file}`, this.ref);
  }

  describe(): string {
    return `${this.owner}/${this.repo}@${this.ref}/${this.dir}`;
  }
}

export interface Neighbour {
  key: string;
  attributes: Record<string, any>;
  edge: Record<string, any>;
}

const MAX_CACHED_INDEXES = 20;

// The repository graph and catalog, with per-repository indexes loaded
// only when routing needs one.
export class RepoGraph {
  private indexes = new Map<string, RepoIndex | null>();

  constructor(
    readonly graph: DirectedGraph,
    readonly cards: Map<string, Card>,
    private source: GraphSource,
  ) {}

  static async load(source: GraphSource): Promise<RepoGraph> {
    const graphText = await source.read("graph.json");
    if (!graphText) {
      throw new Error(`No graph.json in ${source.describe()}`);
    }
    const graph = DirectedGraph.from(JSON.parse(graphText));
    const catalogText = await source.read("catalog.json");
    const cards = new Map<string, Card>();
    for (const card of JSON.parse(catalogText ?? "[]") as Card[]) {
      cards.set(card.repo, card);
    }
    return new RepoGraph(graph, cards, source);
  }

  get builtAt(): string {
    return this.graph.getAttribute("built_at") ?? "unknown";
  }

  get repos(): string[] {
    return this.graph
      .filterNodes((_, attrs) => attrs.type === "repo")
      .map((key) => key.slice("repo:".length));
  }

  has(key: string): boolean {
    return this.graph.hasNode(key);
  }

  node(key: string): Record<string, any> | null {
    return this.graph.hasNode(key) ? this.graph.getNodeAttributes(key) : null;
  }

  out(key: string, type: string): Neighbour[] {
    if (!this.graph.hasNode(key)) {
      return [];
    }
    const found: Neighbour[] = [];
    this.graph.forEachOutEdge(key, (_edge, attrs, _source, target) => {
      if (attrs.type === type) {
        found.push({
          key: target,
          attributes: this.graph.getNodeAttributes(target),
          edge: attrs,
        });
      }
    });
    return found;
  }

  in(key: string, type: string): Neighbour[] {
    if (!this.graph.hasNode(key)) {
      return [];
    }
    const found: Neighbour[] = [];
    this.graph.forEachInEdge(key, (_edge, attrs, source) => {
      if (attrs.type === type) {
        found.push({
          key: source,
          attributes: this.graph.getNodeAttributes(source),
          edge: attrs,
        });
      }
    });
    return found;
  }

  async index(repo: string): Promise<RepoIndex | null> {
    if (this.indexes.has(repo)) {
      return this.indexes.get(repo) ?? null;
    }
    const text = await this.source.read(`index/${repo.replace("/", "__")}.json`);
    const index = text ? (JSON.parse(text) as RepoIndex) : null;
    if (this.indexes.size >= MAX_CACHED_INDEXES) {
      const oldest = this.indexes.keys().next().value;
      if (oldest !== undefined) {
        this.indexes.delete(oldest);
      }
    }
    this.indexes.set(repo, index);
    return index;
  }
}

// Keeps the latest graph and reloads it now and then, so a nightly index
// run reaches the bot without a restart. A failed reload keeps the old
// graph.
export class GraphHolder {
  private current: RepoGraph | null = null;
  private timer?: ReturnType<typeof setInterval>;

  constructor(
    private source: GraphSource,
    private onError: (error: unknown) => void = () => {},
  ) {}

  get graph(): RepoGraph | null {
    return this.current;
  }

  async refresh(): Promise<RepoGraph | null> {
    try {
      this.current = await RepoGraph.load(this.source);
    } catch (error) {
      this.onError(error);
    }
    return this.current;
  }

  start(minutes: number): void {
    if (minutes > 0 && !this.timer) {
      this.timer = setInterval(() => void this.refresh(), minutes * 60_000);
      this.timer.unref?.();
    }
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}
