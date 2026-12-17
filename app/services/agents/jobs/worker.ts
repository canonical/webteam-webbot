import { createHmac, timingSafeEqual } from "crypto";
import { httpRequest } from "../http";

// Talking to webteam-agents' worker service. Every request is signed with
// a shared secret over "<timestamp>.<METHOD>.<path>.<body>", the same as
// worker/protocol.py, and refused after five minutes.

export const TIMESTAMP = "X-Webbot-Timestamp";
export const SIGNATURE = "X-Webbot-Signature";
const MAX_SKEW_SECONDS = 300;

export function signature(
  secret: string,
  timestamp: string,
  method: string,
  path: string,
  body: string | Buffer,
): string {
  const hmac = createHmac("sha256", secret);
  hmac.update(`${timestamp}.${method.toUpperCase()}.${path}.`);
  hmac.update(body);
  return `sha256=${hmac.digest("hex")}`;
}

export function sign(
  secret: string,
  method: string,
  path: string,
  body: string | Buffer = "",
  now = Date.now(),
): Record<string, string> {
  const timestamp = String(Math.floor(now / 1000));
  return {
    [TIMESTAMP]: timestamp,
    [SIGNATURE]: signature(secret, timestamp, method, path, body),
  };
}

export function verify(
  secret: string,
  headers: { timestamp?: string; signature?: string },
  method: string,
  path: string,
  body: string | Buffer,
  now = Date.now(),
): boolean {
  const { timestamp, signature: given } = headers;
  if (!secret || !timestamp || !/^\d+$/.test(timestamp) || !given?.startsWith("sha256=")) {
    return false;
  }
  if (Math.abs(now / 1000 - Number(timestamp)) > MAX_SKEW_SECONDS) {
    return false;
  }
  const expected = Buffer.from(signature(secret, timestamp, method, path, body));
  const actual = Buffer.from(given);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

export interface JobChange {
  path: string;
  status: "added" | "modified" | "deleted";
  content: string | null;
  binary: boolean;
  protected: boolean;
}

export interface JobResult {
  id: string;
  status: "ready" | "stopped" | "failed" | "cancelled";
  skill: string;
  repo: string;
  ticket?: string;
  context: Record<string, unknown>;
  model: string;
  base_sha?: string;
  base_branch?: string;
  summary?: string;
  stop_reason?: string;
  error?: string;
  lessons?: string;
  branch_slug?: string;
  commit_message?: string;
  pr?: { title: string; body: string };
  changes: JobChange[];
  protected?: string[];
  binary?: string[];
  diff?: string;
  diffstat?: string;
  checks: { command: string; status: "passed" | "failed"; output_tail: string }[];
  cost_usd: number;
  steps: number;
  duration_s?: number;
}

export interface JobRecord {
  id: string;
  status: "queued" | "running" | JobResult["status"];
  result?: JobResult;
}

export interface WorkerPort {
  submit(spec: object): Promise<void>;
  get(id: string): Promise<JobRecord | null>;
  cancel(id: string): Promise<void>;
}

export class WorkerClient implements WorkerPort {
  private base: string;

  constructor(
    url: string,
    private secret: string,
  ) {
    this.base = url.replace(/\/$/, "");
  }

  private async send(method: string, path: string, body = "") {
    const response = await httpRequest(`${this.base}${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        ...sign(this.secret, method, path, body),
      },
      body: method === "GET" ? undefined : body,
      timeoutMs: 30_000,
      // The worker runs on our own network, not through the proxy.
      direct: true,
    });
    return response;
  }

  async submit(spec: object): Promise<void> {
    const response = await this.send("POST", "/jobs", JSON.stringify(spec));
    if (response.status !== 202) {
      throw new Error(`The worker refused the job: ${response.status} ${response.text.slice(0, 200)}`);
    }
  }

  async get(id: string): Promise<JobRecord | null> {
    const response = await this.send("GET", `/jobs/${encodeURIComponent(id)}`);
    if (response.status === 404) return null;
    if (!response.ok) {
      throw new Error(`The worker answered ${response.status}`);
    }
    return JSON.parse(response.text) as JobRecord;
  }

  async cancel(id: string): Promise<void> {
    await this.send("POST", `/jobs/${encodeURIComponent(id)}/cancel`);
  }
}
