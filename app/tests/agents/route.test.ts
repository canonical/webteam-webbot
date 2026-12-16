import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import express from "express";
import { createHmac } from "crypto";
import type { Server } from "http";
import { router } from "../../routes/webhooks/githubApp";

// The same parsers, in the same order, as index.ts.
function makeApp(agents: unknown) {
  const app = express();
  app.use("/webhooks/github-app", express.raw({ type: "*/*", limit: "5mb" }));
  app.use(express.json());
  app.locals.agents = agents;
  app.use("/webhooks", router);
  return app;
}

const events: { event: string; payload: unknown }[] = [];
const agents = {
  verifySignature: (raw: Buffer, header?: string) =>
    header === `sha256=${createHmac("sha256", "secret").update(raw).digest("hex")}`,
  handleGitHubEvent: async (event: string, payload: unknown) => {
    events.push({ event, payload });
  },
};

let server: Server;
let base: string;

beforeAll(async () => {
  server = makeApp(agents).listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  const address = server.address();
  base = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
});

afterAll(() => {
  server.close();
});

describe("POST /webhooks/github-app", () => {
  test("checks the signature on the exact bytes GitHub sent", async () => {
    // Spacing that JSON.stringify would not reproduce, so a parsed and
    // re-serialised body would fail the signature.
    const body = '{ "action":  "created" }';
    const signature = `sha256=${createHmac("sha256", "secret").update(body).digest("hex")}`;
    const response = await fetch(`${base}/webhooks/github-app`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-GitHub-Event": "issue_comment",
        "X-Hub-Signature-256": signature,
      },
      body,
    });
    expect(response.status).toBe(202);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(events).toEqual([{ event: "issue_comment", payload: { action: "created" } }]);
  });

  test("refuses a bad signature", async () => {
    const response = await fetch(`${base}/webhooks/github-app`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Hub-Signature-256": "sha256=00" },
      body: "{}",
    });
    expect(response.status).toBe(401);
  });

  test("answers 503 when reviews are off", async () => {
    const off = makeApp(null).listen(0);
    await new Promise((resolve) => off.once("listening", resolve));
    const address = off.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const response = await fetch(`http://127.0.0.1:${port}/webhooks/github-app`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    off.close();
    expect(response.status).toBe(503);
  });
});
