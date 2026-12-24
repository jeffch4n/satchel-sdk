import { execFile } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import {
  createSpace,
  EVENT_TTL_MS,
  FakeSheetsClient,
  handleMcpRequest,
  handleSignalRequest,
  joinSpace,
  MAX_EVENT_SUBSCRIPTIONS,
  Satchel,
  sealCredential,
  sealSignalKey,
  SheetsAdapter,
  signalScript,
  stopWakingInSpaces,
  type AgentCredential,
  type HandlerDeps,
  type StorageTarget,
} from "../src/index.js";

const key = randomBytes(32);
const ALL = ["preference", "memory", "thread", "message"] as const;
const SECRET = `whsec_${randomBytes(32).toString("base64")}`;
const CALLBACK = "https://hooks.chat.test/cb/very-private-path";

interface Delivery {
  url: string;
  headers: Headers;
  raw: string;
  body: any;
}

/** Jeff and Alex, each with their own Satchel, sharing "Home". `late` is a second space only Jeff has so far. */
async function setup() {
  const sheets = new Map(["jeff", "alex", "home", "late"].map((id) => [id, new FakeSheetsClient()] as const));
  const adapter = (id: string) => new SheetsAdapter(sheets.get(id)!);
  const target = (id: string, who: string): StorageTarget => ({ kind: "google-sheets", spreadsheetId: id, refreshToken: `rt-${who}` });
  const jeff = new Satchel(adapter("jeff"));
  const alex = new Satchel(adapter("alex"));
  for (const s of [jeff, alex]) {
    await s.init();
    for (const agent of ["muse", "dots"]) await s.grant({ agent, read: [...ALL], write: [...ALL] });
  }
  await createSpace({ priv: jeff, key, spaceName: "Home", yourName: "Jeff", space: { adapter: adapter("home"), target: target("home", "jeff") } });
  await joinSpace({ priv: alex, key, yourName: "Alex", space: { adapter: adapter("home"), target: target("home", "alex") } });

  const deliveries: Delivery[] = [];
  const receiver = { echo: true, status: 200 };
  const deps: HandlerDeps = {
    key,
    baseUrl: "https://satchel.test",
    openStorage: async (t) => {
      if (t.kind !== "google-sheets") throw new Error("unexpected");
      return { adapter: adapter(t.spreadsheetId) };
    },
    resolve: async (host) => (host.startsWith("inside") ? ["10.0.0.5"] : ["93.184.216.34"]),
    fetch: (async (url: string | URL, init?: RequestInit) => {
      const raw = String(init?.body);
      const body = JSON.parse(raw);
      deliveries.push({ url: String(url), headers: new Headers(init?.headers), raw, body });
      if (body.type === "verification") return Response.json({ challenge: receiver.echo ? body.challenge : "nope" });
      return new Response(null, { status: receiver.status });
    }) as typeof fetch,
  };
  const cred = (who: string, agent: string): AgentCredential => ({ v: 1, agent, storage: target(who, who), iat: "2026-12-24T00:00:00Z" });
  const rpc = async (who: string, agent: string, method: string, params: unknown = {}) => {
    const res = await handleMcpRequest(
      new Request("https://satchel.test/api/mcp", {
        method: "POST",
        headers: { authorization: `Bearer ${sealCredential(cred(who, agent), key)}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 7, method, params }),
      }),
      deps,
    );
    return { status: res.status, ...((await res.json()) as { id: number; result?: any; error?: any }) };
  };
  const tool = async (who: string, agent: string, name: string, args: Record<string, unknown> = {}) => {
    const res = await rpc(who, agent, "tools/call", { name, arguments: args });
    expect(res.result?.isError, JSON.stringify(res)).toBeFalsy();
    return JSON.parse(res.result.content[0].text);
  };
  const subscribe = (over: Record<string, unknown> = {}, who = "alex", agent = "dots") =>
    rpc(who, agent, "events/subscribe", { name: "message.received", arguments: {}, delivery: { mode: "webhook", url: CALLBACK, secret: SECRET }, cursor: null, ...over });
  const signal = async (who: string, agent: string) => {
    const res = await handleSignalRequest(
      new Request("https://satchel.test/api/signal", { headers: { authorization: `Bearer ${signalKeys.get(`${who}/${agent}`) ?? mint(who, agent)}` } }),
      deps,
    );
    return { status: res.status, lines: (await res.text()).split("\n").filter(Boolean) };
  };
  const signalKeys = new Map<string, string>();
  const mint = (who: string, agent: string) => {
    const k = sealSignalKey(cred(who, agent), key);
    signalKeys.set(`${who}/${agent}`, k);
    return k;
  };
  return { jeff, alex, sheets, adapter, target, deps, deliveries, receiver, rpc, tool, subscribe, signal, mint };
}

const events = (d: Delivery[]) => d.filter((x) => x.body.type !== "verification");
const verify = (d: Delivery, secret: string) => {
  const mac = createHmac("sha256", Buffer.from(secret.slice(6), "base64"))
    .update(`${d.headers.get("webhook-id")}.${d.headers.get("webhook-timestamp")}.${d.raw}`)
    .digest("base64");
  return d.headers.get("webhook-signature")!.split(" ").includes(`v1,${mac}`);
};

describe("MCP Events (ChatGPT and dots)", () => {
  it("advertises events and lists the one event", async () => {
    const t = await setup();
    const init = await t.rpc("alex", "dots", "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "chatgpt", version: "1" } });
    expect(init.result.capabilities).toMatchObject({ events: {}, tools: {} });
    const list = await t.rpc("alex", "dots", "events/list");
    expect(list.id).toBe(7);
    expect(list.result.events.map((e: any) => [e.name, e.delivery])).toEqual([["message.received", ["webhook"]]]);
  });

  it("wakes the other person's dots the moment a message is left in a shared space, without the text", async () => {
    const t = await setup();
    const sub = await t.subscribe();
    expect(sub.result).toMatchObject({ cursor: null, truncated: false });
    expect(sub.result.id).toMatch(/^sub_[0-9a-f]{32}$/);
    // The callback was challenged first, signed with its own secret.
    expect(t.deliveries).toHaveLength(1);
    expect(verify(t.deliveries[0], SECRET)).toBe(true);
    expect(t.deliveries[0].headers.get("x-mcp-subscription-id")).toBe(sub.result.id);

    const sent = await t.tool("jeff", "muse", "satchel_send_message", { space: "Home", to: "Alex", body: "Secret plan: pickup at 4" });
    expect(sent.delivery.woken).toEqual(["Alex's dots"]);
    const [event, ...rest] = events(t.deliveries);
    expect(rest).toHaveLength(0);
    expect(event.url).toBe(CALLBACK);
    expect(verify(event, SECRET)).toBe(true);
    expect(event.headers.get("webhook-id")).toBe(event.body.eventId);
    expect(event.body).toMatchObject({ name: "message.received", cursor: null, data: { messageId: sent.message.id, from: "Jeff's muse", reply: false, spaceName: "Home" } });
    expect(event.raw).not.toContain("pickup");
    // Neither the callback address nor the secret is readable in anyone's sheet.
    for (const id of ["alex", "home"]) {
      const rows = JSON.stringify([...t.sheets.get(id)!.data]);
      expect(rows).toContain("https://hooks.chat.test");
      expect(rows).not.toContain("very-private-path");
      expect(rows).not.toContain(SECRET);
    }
  });

  it("covers a space joined after subscribing, once the assistant uses it", async () => {
    const t = await setup();
    await t.subscribe();
    await createSpace({ priv: new Satchel(t.adapter("jeff")), key, spaceName: "Trip", space: { adapter: t.adapter("late"), target: t.target("late", "jeff") } });
    await joinSpace({ priv: new Satchel(t.adapter("alex")), key, space: { adapter: t.adapter("late"), target: t.target("late", "alex") } });
    await t.tool("alex", "dots", "satchel_inbox");
    await t.tool("jeff", "muse", "satchel_send_message", { space: "Trip", to: "Alex", body: "Hi" });
    expect(events(t.deliveries).map((d) => d.body.data.spaceName)).toEqual(["Trip"]);
  });

  it("renews without a second challenge, signs with both secrets after a rotation, and ends everywhere on unsubscribe", async () => {
    const t = await setup();
    const first = await t.subscribe({ ttlMs: 60_000 });
    expect(Date.parse(first.result.refreshBefore) - Date.now()).toBeGreaterThan(EVENT_TTL_MS.min - 60_000);
    const next = `whsec_${randomBytes(24).toString("base64")}`;
    const again = await t.subscribe({ ttlMs: null, delivery: { mode: "webhook", url: CALLBACK, secret: next } });
    expect(again.result.id).toBe(first.result.id);
    expect(Date.parse(again.result.refreshBefore) - Date.now()).toBeLessThanOrEqual(EVENT_TTL_MS.max);
    expect(t.deliveries).toHaveLength(1);

    await t.tool("jeff", "muse", "satchel_send_message", { space: "Home", to: "Alex", body: "Hi" });
    const [event] = events(t.deliveries);
    expect([verify(event, SECRET), verify(event, next)]).toEqual([true, true]);

    const end = { name: "message.received", arguments: {}, delivery: { mode: "webhook", url: CALLBACK } };
    expect((await t.rpc("alex", "dots", "events/unsubscribe", end)).error).toBeUndefined();
    expect((await t.rpc("alex", "dots", "events/unsubscribe", end)).error).toBeUndefined();
    const sent = await t.tool("jeff", "muse", "satchel_send_message", { space: "Home", to: "Alex", body: "Anyone?" });
    expect(sent.delivery.woken).toEqual([]);
    expect(events(t.deliveries)).toHaveLength(1);
  });

  it("refuses callbacks that don't answer, private addresses, bad secrets and unknown events, and saves nothing", async () => {
    const t = await setup();
    t.receiver.echo = false;
    expect((await t.subscribe()).error).toMatchObject({ code: -32015, data: { reason: "challenge_failed" } });
    t.receiver.echo = true;
    const at = (url: string, secret = SECRET) => t.subscribe({ delivery: { mode: "webhook", url, secret } });
    expect((await at("https://inside.test/x")).error).toMatchObject({ code: -32015, data: { reason: "invalid_url" } });
    expect((await at("http://hooks.chat.test/x")).error.code).toBe(-32015);
    expect((await at(CALLBACK, "whsec_c2hvcnQ=")).error.code).toBe(-32602);
    expect((await t.subscribe({ name: "nope" })).error.code).toBe(-32602);
    expect((await t.subscribe({ arguments: { x: 1 } })).error.code).toBe(-32602);
    expect((await t.rpc("alex", "dots", "events/poll", {})).error.code).toBe(-32601);
    expect((await new Satchel(t.adapter("alex")).manifest()).grants.some((g) => g.wake)).toBe(false);
  });

  it("caps subscriptions, skips expired ones, and stops waking a disconnected assistant", async () => {
    const t = await setup();
    for (let i = 0; i < MAX_EVENT_SUBSCRIPTIONS; i++) {
      expect((await t.subscribe({ delivery: { mode: "webhook", url: `${CALLBACK}/${i}`, secret: SECRET } })).error).toBeUndefined();
    }
    expect((await t.subscribe()).error.message).toMatch(/at most/);

    const home = t.adapter("home");
    const m = (await home.getManifest())!;
    const grant = m.grants.find((g) => g.wake)!;
    grant.wake!.slice(1).forEach((w) => (w.expiresAt = "2026-01-01T00:00:00Z"));
    await home.setManifest(m);
    await t.tool("jeff", "muse", "satchel_send_message", { space: "Home", to: "Alex", body: "Hi" });
    expect(events(t.deliveries)).toHaveLength(1);

    await stopWakingInSpaces({ priv: new Satchel(t.adapter("alex")), agent: "dots", key, openSpace: async (x) => (await t.deps.openStorage(x)).adapter });
    await t.tool("jeff", "muse", "satchel_send_message", { space: "Home", to: "Alex", body: "Hi again" });
    expect(events(t.deliveries)).toHaveLength(1);
  });
});

describe("wake script (Muse)", () => {
  it("answers one fingerprint per unread message across spaces, and forgets read ones", async () => {
    const t = await setup();
    expect(await t.signal("alex", "muse")).toEqual({ status: 200, lines: [] });
    const a = await t.tool("jeff", "muse", "satchel_send_message", { space: "Home", to: "Alex", body: "Hi" });
    await t.tool("alex", "dots", "satchel_send_message", { to: "muse", body: "Private hi" });
    const { lines } = await t.signal("alex", "muse");
    expect(lines).toHaveLength(2);
    expect(lines.every((l) => /^[0-9a-f]{16}$/.test(l))).toBe(true);
    await t.tool("alex", "muse", "satchel_mark_read", { ids: [a.message.id] });
    expect((await t.signal("alex", "muse")).lines).toHaveLength(1);
  });

  it("doesn't read the sheets again while they haven't changed", async () => {
    const t = await setup();
    await t.signal("alex", "muse");
    const reads = () => [...t.sheets.values()].reduce((n, s) => n + s.calls.read, 0);
    const before = reads();
    for (let i = 0; i < 5; i++) await t.signal("alex", "muse");
    expect(reads()).toBe(before);
    await t.tool("jeff", "muse", "satchel_send_message", { space: "Home", to: "Alex", body: "Hi" });
    expect((await t.signal("alex", "muse")).lines).toHaveLength(1);
  });

  it("refuses other keys, and its own once the assistant is disconnected", async () => {
    const t = await setup();
    const get = (auth: string) => handleSignalRequest(new Request("https://satchel.test/api/signal", { headers: { authorization: auth } }), t.deps);
    expect((await get("Bearer satg1_nope")).status).toBe(401);
    const full = sealCredential({ v: 1, agent: "muse", storage: t.target("alex", "alex"), iat: "x" }, key);
    expect((await get(`Bearer ${full}`)).status).toBe(401);
    // The script's key opens nothing else.
    const res = await handleMcpRequest(
      new Request("https://satchel.test/api/mcp", { method: "POST", headers: { authorization: `Bearer ${t.mint("alex", "muse")}` }, body: "{}" }),
      t.deps,
    );
    expect(res.status).toBe(401);
    expect((await t.signal("alex", "muse")).status).toBe(200);
    await new Satchel(t.adapter("alex")).revoke("muse");
    expect((await t.signal("alex", "muse")).status).toBe(401);
  });

  it("gives Muse a script that starts it once per new message", async () => {
    const t = await setup();
    const setupInfo = await t.tool("alex", "muse", "satchel_wake_setup", { action: "script" });
    expect(setupInfo.intervalSeconds).toBe(60);
    expect(setupInfo.script).toContain("URL='https://satchel.test/api/signal'");
    expect(setupInfo.script).not.toContain("rt-alex");

    const server = createServer(async (req, res) => {
      const out = await handleSignalRequest(new Request("https://satchel.test/api/signal", { headers: { authorization: req.headers.authorization ?? "" } }), t.deps);
      res.writeHead(out.status).end(await out.text());
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const home = await mkdtemp(join(tmpdir(), "satchel-hook-"));
    try {
      const file = join(home, "satchel-wake.sh");
      await writeFile(file, setupInfo.script.replace("https://satchel.test", `http://127.0.0.1:${(server.address() as AddressInfo).port}`));
      // A stand-in for Muse's hook runtime.
      const runtime = join(home, "runtime.sh");
      await writeFile(runtime, 'silent() { echo "SILENT $1"; exit 0; }\nwake() { echo "WAKE $1 $2"; exit 0; }\n');
      const run = async (extra: Record<string, string> = {}) =>
        (await promisify(execFile)("bash", [file], { env: { PATH: process.env.PATH!, HOME: home, HATCH_HOOK_RUNTIME: runtime, NO_PROXY: "*", ...extra } })).stdout.trim();

      expect(await run()).toBe("SILENT satchel_nothing_new");
      await t.tool("jeff", "muse", "satchel_send_message", { space: "Home", to: "Alex", body: "Hi" });
      expect(await run({ HATCH_HOOK_DRY_RUN: "1" })).toBe('WAKE satchel_message {"count": 1}');
      expect(await run()).toBe('WAKE satchel_message {"count": 1}'); // the dry run remembered nothing
      expect(await run()).toBe("SILENT satchel_nothing_new"); // still unread, but not new
      await t.tool("jeff", "muse", "satchel_send_message", { space: "Home", to: "Alex", body: "Two" });
      await t.tool("alex", "dots", "satchel_send_message", { to: "muse", body: "Three" });
      expect(await run()).toBe('WAKE satchel_message {"count": 2}');
      expect(await run()).toBe("SILENT satchel_nothing_new");

      await new Satchel(t.adapter("alex")).revoke("muse");
      expect(await run()).toBe('WAKE satchel_key_refused {"count": 1}');
      expect(await run()).toBe("SILENT satchel_nothing_new");
      expect((await readFile(join(home, "hooks/state/satchel-wake.seen"), "utf8")).split("\n").filter(Boolean)).toHaveLength(4);
    } finally {
      server.close();
      await rm(home, { recursive: true, force: true });
    }
    expect(() => signalScript("https://x.test/'; rm -rf /", "satg1_a")).toThrow();
  });
});
