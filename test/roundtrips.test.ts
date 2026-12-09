/**
 * Every Google Sheets request is a round trip and counts toward Google's
 * per-minute quota. These lock in how many one tool call makes.
 */
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { FakeSheetsClient, handleMcpRequest, Satchel, sealCredential, SheetsAdapter, USER, type HandlerDeps } from "../src/index.js";

async function setup() {
  const key = randomBytes(32);
  const sheet = new FakeSheetsClient();
  const owner = new Satchel(new SheetsAdapter(sheet));
  await owner.init();
  const all = ["preference", "thread", "memory", "message"] as const;
  await owner.grant({ agent: "dots", read: [...all], write: ["thread", "memory", "message"] });
  await owner.grant({ agent: "muse", read: [...all], write: ["thread", "memory", "message"] });
  for (let i = 0; i < 5; i++) await owner.write({ type: "memory", title: `m${i}`, body: "x" }, { agent: USER });
  const deps: HandlerDeps = { key, watch: false, openStorage: async () => ({ adapter: new SheetsAdapter(sheet, { cache: true }) }) };
  const cred = sealCredential({ v: 1, agent: "dots", storage: { kind: "google-sheets", spreadsheetId: "s", refreshToken: "rt" }, iat: "2026-12-03T00:00:00Z" }, key);
  const call = async (name: string, args: object = {}) => {
    const before = { read: sheet.calls.read, write: sheet.calls.write };
    const res = await handleMcpRequest(
      new Request("https://s.test/api/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${cred}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      }),
      deps,
    );
    const body = await res.text();
    expect(res.status).toBe(200);
    expect(body).not.toContain('"isError":true');
    return { read: sheet.calls.read - before.read, write: sheet.calls.write - before.write };
  };
  return { call };
}

describe("Sheets round trips per tool call", () => {
  it("reads once for a read-only tool", async () => {
    const { call } = await setup();
    for (const [name, args] of [["satchel_list", {}], ["satchel_recall", { query: "m1" }], ["satchel_handoff", {}], ["satchel_inbox", {}]] as const) {
      expect(await call(name, args), name).toEqual({ read: 1, write: 0 });
    }
  });

  it("reads the history with the records when writing: one read, one claimed write, no read-back", async () => {
    const { call } = await setup();
    expect(await call("satchel_write", { type: "memory", title: "new one", body: "b" })).toEqual({ read: 1, write: 1 });
    expect(await call("satchel_send_message", { to: "muse", body: "hi" })).toEqual({ read: 1, write: 1 });
  });
});

const url = process.env.DATABASE_URL;

describe.skipIf(!url)("Postgres connections between requests", () => {
  it("reuses one pool and its connections across MCP requests", async () => {
    const { default: pg } = await import("pg");
    const { depsFromEnv, PostgresAdapter } = await import("../src/index.js");
    const schema = `satchel_rt_${Date.now().toString(36)}`;
    const admin = new pg.Pool({ connectionString: url });
    try {
      const owner = new Satchel(new PostgresAdapter({ connection: admin, schema }));
      await owner.init();
      await owner.grant({ agent: "dots", read: ["memory"], write: ["memory"] });
      const key = randomBytes(32).toString("base64url");
      const pools: import("pg").Pool[] = [];
      let connects = 0;
      const deps = depsFromEnv(
        { SATCHEL_SECRET: key, SATCHEL_ALLOW_PRIVATE_DATABASES: "1", SATCHEL_STORAGE_WATCH: "0" },
        { onPostgresPool: (p) => { pools.push(p); p.on("connect", () => connects++); } },
      );
      const cred = sealCredential({ v: 1, agent: "dots", storage: { kind: "postgres", url: url!, schema }, iat: "2026-12-03T00:00:00Z" }, deps.key);
      for (let i = 0; i < 3; i++) {
        const res = await handleMcpRequest(
          new Request("https://s.test/api/mcp", {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${cred}` },
            body: JSON.stringify({ jsonrpc: "2.0", id: i, method: "tools/call", params: { name: "satchel_write", arguments: { type: "memory", title: `m${i}` } } }),
          }),
          deps,
        );
        expect(await res.text()).toContain("written");
      }
      expect(pools).toHaveLength(1);
      expect(connects).toBeLessThanOrEqual(2); // the pool's max, not one per request
      await pools[0].end();
    } finally {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    }
  });
});

describe("work after the response", () => {
  it("hands watch upkeep and closing to waitUntil instead of delaying the answer", async () => {
    const { finishLater } = await import("../src/index.js");
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const queued: Promise<unknown>[] = [];
    await finishLater(
      { key: randomBytes(32), openStorage: async () => { throw new Error("unused"); }, waitUntil: (p) => queued.push(p) },
      async () => { await gate; order.push("after"); },
      async () => { order.push("close"); },
    );
    order.push("answered");
    release();
    await Promise.all(queued);
    expect(order).toEqual(["answered", "after", "close"]);
  });

  it("without waitUntil, finishes the work and closes before returning", async () => {
    const { finishLater } = await import("../src/index.js");
    const order: string[] = [];
    await finishLater(
      { key: randomBytes(32), openStorage: async () => { throw new Error("unused"); } },
      async () => { order.push("after"); throw new Error("ignored"); },
      async () => { order.push("close"); },
    );
    order.push("answered");
    expect(order).toEqual(["after", "close", "answered"]);
  });

  it("the MCP handler defers watch upkeep for a tool call", async () => {
    const key = randomBytes(32);
    const sheet = new FakeSheetsClient();
    const owner = new Satchel(new SheetsAdapter(sheet));
    await owner.init();
    await owner.grant({ agent: "dots", read: ["memory"], write: ["memory"] });
    const queued: Promise<unknown>[] = [];
    const deps: HandlerDeps = { key, openStorage: async () => ({ adapter: new SheetsAdapter(sheet, { cache: true }) }), waitUntil: (p) => queued.push(p) };
    const cred = sealCredential({ v: 1, agent: "dots", storage: { kind: "google-sheets", spreadsheetId: "s", refreshToken: "rt" }, iat: "2026-12-03T00:00:00Z" }, key);
    const res = await handleMcpRequest(
      new Request("https://s.test/api/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${cred}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "satchel_list", arguments: {} } }),
      }),
      deps,
    );
    expect(res.status).toBe(200);
    expect(queued).toHaveLength(1);
    await Promise.all(queued);
  });
});
