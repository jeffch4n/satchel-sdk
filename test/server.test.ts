import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  FakeSheetsClient,
  handleMcpRequest,
  HANDOFF_MEMORY_LIMIT,
  handoffText,
  openCredential,
  Satchel,
  sealCredential,
  SheetsAdapter,
  StorageBusyError,
  USER,
  type HandlerDeps,
  type MemoryRecord,
  type ThreadRecord,
} from "../src/index.js";

const key = randomBytes(32);

/** One user's Google Sheet (faked), reachable through the stateless handler. */
async function setup() {
  const sheet = new FakeSheetsClient();
  const owner = new Satchel(new SheetsAdapter(sheet));
  await owner.init();
  await owner.grant({ agent: "grok", read: ["preference", "thread"], write: ["thread", "memory"] });
  await owner.write({ type: "preference", title: "Vegetarian" }, { agent: USER });
  await owner.write({ type: "preference", title: "Passport number", body: "X123", sensitivity: "private" }, { agent: USER });
  const trip = await owner.write(
    { type: "thread", title: "Japan trip", decided: ["Apr 3 to 12", "Max $250/night"], open: ["Hotel A or B"], next: "Compare the two hotels" },
    { agent: USER },
  );
  if (trip.status !== "written") throw new Error("setup failed");

  let opened = 0;
  const deps: HandlerDeps = {
    key,
    openStorage: async (target) => {
      if (target.kind !== "google-sheets" || target.spreadsheetId !== "sheet-1") throw new Error("wrong storage");
      opened++;
      return { adapter: new SheetsAdapter(sheet, { cache: true }) };
    },
  };
  const credential = (agent: string, kid?: string) =>
    sealCredential(
      { v: 1, agent, kid, storage: { kind: "google-sheets", spreadsheetId: "sheet-1", refreshToken: "rt" }, iat: "2026-12-03T00:00:00Z" },
      key,
    );
  const call = (cred: string) =>
    handleMcpRequest(
      new Request("https://satchel.test/api/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${cred}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "satchel_list", arguments: {} } }),
      }),
      deps,
    );
  const connect = async (agent: string, viaUrl = false) => {
    const cred = credential(agent);
    const url = viaUrl ? `https://satchel.test/api/mcp/${cred}` : "https://satchel.test/api/mcp";
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      fetch: (input, init) => handleMcpRequest(new Request(input, init), deps),
      requestInit: viaUrl ? {} : { headers: { Authorization: `Bearer ${cred}` } },
    });
    const client = new Client({ name: "test-agent", version: "1.0.0" });
    await client.connect(transport);
    return client;
  };
  const text = (res: unknown) => ((res as { content: { text: string }[] }).content[0].text);
  return { owner, sheet, deps, credential, call, trip: trip.record as ThreadRecord, connect, text, opened: () => opened };
}

describe("MCP server", () => {
  it("lists the tools", async () => {
    const { connect } = await setup();
    const client = await connect("grok");
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "satchel_capture", "satchel_conflicts", "satchel_forget", "satchel_get", "satchel_handoff", "satchel_inbox", "satchel_list", "satchel_mark_read", "satchel_recall", "satchel_send_message", "satchel_spaces", "satchel_wake_setup", "satchel_write",
    ]);
  });

  it("passes a message from one agent to another through the user's sheet", async () => {
    const { connect, text, owner, trip } = await setup();
    await owner.grant({ agent: "grok", read: ["preference", "thread", "message"], write: ["thread", "memory", "message"] });
    await owner.grant({ agent: "muse", read: ["preference", "thread", "message"], write: ["message"] });
    const grok = await connect("grok");
    const muse = await connect("muse");

    const bad = await grok.callTool({ name: "satchel_send_message", arguments: { to: "siri", body: "hi" } });
    expect(bad.isError).toBe(true);
    expect(text(bad)).toContain("You can message: grok, muse, user, *");

    const sent = JSON.parse(text(await grok.callTool({
      name: "satchel_send_message",
      arguments: { to: "muse", body: "Jeff chose Hotel A; can you add it to the calendar?", threadId: trip.id, idempotencyKey: "k1" },
    })));
    expect(sent.status).toBe("written");
    expect(sent.message.source.agent).toBe("grok");

    const handoff = text(await muse.callTool({ name: "satchel_handoff", arguments: {} }));
    expect(handoff).toContain("Messages for you (1):");
    expect(handoff).toContain("From grok");
    expect(handoff).toContain("Hotel A; can you add it");

    const inbox = JSON.parse(text(await muse.callTool({ name: "satchel_inbox", arguments: {} })));
    expect(inbox.messages).toHaveLength(1);
    expect(inbox.youCanMessage).toEqual(["grok", "user", "*"]);
    const marked = JSON.parse(text(await muse.callTool({ name: "satchel_mark_read", arguments: { ids: [sent.message.id] } })));
    expect(marked.marked).toEqual([sent.message.id]);
    expect(JSON.parse(text(await muse.callTool({ name: "satchel_inbox", arguments: {} }))).messages).toEqual([]);
    expect(text(await muse.callTool({ name: "satchel_handoff", arguments: {} }))).not.toContain("Messages for you");

    const outbox = JSON.parse(text(await grok.callTool({ name: "satchel_inbox", arguments: { sent: true } })));
    // Read by everyone it was for, so it was deleted from the sheet.
    expect(outbox.messages).toEqual([]);
  });

  it("hands off the active thread and never leaks private records", async () => {
    const { connect, text } = await setup();
    const client = await connect("grok");
    const handoff = text(await client.callTool({ name: "satchel_handoff", arguments: {} }));
    expect(handoff).toContain("Continuing: Japan trip");
    expect(handoff).toContain("- Max $250/night");
    expect(handoff).toContain("Next step: Compare the two hotels");
    expect(handoff).toContain("- Vegetarian");
    expect(handoff).toContain("standing profile");
    expect(handoff).not.toContain("Passport");
    const listed = JSON.parse(text(await client.callTool({ name: "satchel_list", arguments: {} })));
    expect(listed.map((r: { title: string }) => r.title).sort()).toEqual(["Japan trip", "Vegetarian"]);
  });

  it("gives the next agent the memories behind a decision, and hides them once they are private", async () => {
    const { connect, text, owner, sheet } = await setup();
    await owner.grant({ agent: "grok", read: ["preference", "thread", "memory"], write: ["thread", "memory"] });
    const mem = await owner.write(
      { type: "memory", kind: "episodic", title: "Kyoto ryokan", body: "Stayed in Gion in 2019 and would go back", observedAt: "2019-04-01T00:00:00.000Z" },
      { agent: USER },
    );
    const noise = await owner.write({ type: "memory", title: "Grocery list", body: "Milk and rice" }, { agent: USER });
    const secret = await owner.write({ type: "memory", title: "Passport scan", body: "secret-number-99", sensitivity: "private" }, { agent: USER });
    if (mem.status !== "written" || noise.status !== "written" || secret.status !== "written") throw new Error("setup");
    const trip = (await owner.list(USER, "thread"))[0] as ThreadRecord;
    await owner.write(
      { id: trip.id, type: "thread", addDecided: ["Stay in a ryokan"], cite: [{ item: "Stay in a ryokan", sources: [mem.record.id] }] },
      { agent: USER, ifVersion: trip.version },
    );

    sheet.calls.read = 0;
    const client = await connect("grok");
    const handoff = text(await client.callTool({ name: "satchel_handoff", arguments: {} }));
    expect(handoff).toContain(`Stay in a ryokan [${mem.record.id}]`);
    expect(handoff).toContain("Kyoto ryokan");
    expect(handoff).toContain("Gion");
    expect(handoff).not.toContain("Grocery");
    expect(handoff).not.toContain("Passport");
    expect(handoff).not.toContain("secret-number-99");
    expect(handoff).not.toContain(secret.record.id);
    expect(sheet.calls.read).toBe(1);

    await owner.write({ id: mem.record.id, type: "memory", sensitivity: "private" }, { agent: USER, ifVersion: 1 });
    const after = text(await client.callTool({ name: "satchel_handoff", arguments: {} }));
    expect(after).toContain("Stay in a ryokan");
    expect(after).not.toContain(mem.record.id);
    expect(after).not.toContain("Gion");
    const seen = JSON.parse(text(await client.callTool({ name: "satchel_get", arguments: { id: trip.id } })));
    expect(seen.citations).toBeUndefined();
    expect((await owner.get(USER, trip.id) as ThreadRecord).citations?.["Stay in a ryokan"]).toEqual([mem.record.id]);
  });

  it("lets an agent attach sources when it writes a decision", async () => {
    const { connect, text, trip, owner } = await setup();
    await owner.grant({ agent: "grok", read: ["preference", "thread", "memory"], write: ["thread", "memory"] });
    const client = await connect("grok");
    const mem = JSON.parse(text(await client.callTool({
      name: "satchel_write",
      arguments: { type: "memory", title: "Hotel A review", body: "Quiet, near the station", kind: "episodic" },
    })));
    const wrote = JSON.parse(text(await client.callTool({
      name: "satchel_write",
      arguments: {
        id: trip.id,
        type: "thread",
        ifVersion: 1,
        addDecided: ["Hotel A"],
        cite: [{ item: "Hotel A", sources: [mem.record.id] }],
      },
    })));
    expect(wrote.status).toBe("written");
    expect(wrote.record.citations).toEqual({ "Hotel A": [mem.record.id] });
    const handoff = text(await client.callTool({ name: "satchel_handoff", arguments: {} }));
    expect(handoff).toContain(`Hotel A [${mem.record.id}]`);
    expect(handoff).toContain("Quiet, near the station");
  });

  it("writes back with version checks, attributed to the agent", async () => {
    const { connect, text, owner, trip } = await setup();
    const client = await connect("grok");
    const ok = JSON.parse(text(await client.callTool({
      name: "satchel_write",
      arguments: { id: trip.id, type: "thread", decided: [...trip.decided, "Hotel A"], open: [], next: "Book Hotel A", ifVersion: 1 },
    })));
    expect(ok.status).toBe("written");
    expect(ok.record.source.agent).toBe("grok");
    expect((await owner.get(USER, trip.id) as ThreadRecord | null)?.next).toBe("Book Hotel A");

    const stale = JSON.parse(text(await client.callTool({
      name: "satchel_write",
      arguments: { id: trip.id, type: "thread", next: "Something else", ifVersion: 1 },
    })));
    expect(stale.status).toBe("conflict");
    expect(await owner.conflicts()).toHaveLength(1);
  });

  it("replaces a fact and forgets one only after a preview", async () => {
    const { connect, text, owner } = await setup();
    const client = await connect("grok");
    const old = JSON.parse(text(await client.callTool({
      name: "satchel_write",
      arguments: { type: "thread", title: "Old hotel", body: "Hotel A", next: "Book A" },
    })));
    const next = JSON.parse(text(await client.callTool({
      name: "satchel_write",
      arguments: {
        type: "thread",
        title: "New hotel",
        body: "Hotel B",
        next: "Book B",
        supersedes: [{ id: old.record.id, ifVersion: old.record.version }],
      },
    })));
    expect(next.status).toBe("written");
    const listed = JSON.parse(text(await client.callTool({ name: "satchel_list", arguments: { type: "thread" } })));
    expect(listed.map((r: { title: string }) => r.title).sort()).toEqual(["Japan trip", "New hotel"]);
    const hidden = JSON.parse(text(await client.callTool({ name: "satchel_get", arguments: { id: old.record.id } })));
    expect(hidden.status).toBe("not-current");
    expect(hidden.reason).toBe("superseded");
    const past = JSON.parse(text(await client.callTool({ name: "satchel_get", arguments: { id: old.record.id, history: true } })));
    expect(past.record.body).toBe("Hotel A");
    expect(past.history).toBe(true);

    const preview = JSON.parse(text(await client.callTool({ name: "satchel_forget", arguments: { query: "Hotel B" } })));
    expect(preview.status).toBe("preview");
    expect(preview.matches.map((m: { id: string }) => m.id)).toEqual([next.record.id]);
    expect((await owner.list(USER, "thread")).map((r) => r.title)).toContain("New hotel");

    const kept = JSON.parse(text(await client.callTool({ name: "satchel_forget", arguments: { query: "Passport", confirm: true } })));
    expect(kept.matches).toEqual([]);
    expect((await owner.list(USER)).map((r) => r.title)).toContain("Passport number");

    const forgotten = JSON.parse(text(await client.callTool({
      name: "satchel_forget",
      arguments: { ids: [next.record.id], confirm: true, expected: [{ id: next.record.id, ifVersion: next.record.version }], idempotencyKey: "forget-hotel" },
    })));
    expect(forgotten.status).toBe("forgotten");
    expect((await owner.list(USER, "thread")).map((r) => r.title)).not.toContain("New hotel");
    expect(await owner.storage.get(next.record.id)).toMatchObject({ forgottenBy: "grok" });
    const replay = JSON.parse(text(await client.callTool({
      name: "satchel_forget",
      arguments: { ids: [next.record.id], confirm: true, idempotencyKey: "forget-hotel" },
    })));
    expect(replay.status).toBe("replayed");
    expect((await owner.storage.get(next.record.id))?.version).toBe(forgotten.matches[0].version);
  });

  it("captures suggested records and skips types the agent cannot write", async () => {
    const { connect, text, owner } = await setup();
    const client = await connect("grok");
    const captured = JSON.parse(text(await client.callTool({
      name: "satchel_capture",
      arguments: { text: "Remember that the train leaves at 9. I prefer tea.", idempotencyKey: "cap-1" },
    })));
    expect(captured.note).toMatch(/confirmed/i);
    expect(captured.suggested).toEqual([
      expect.objectContaining({ title: "Train leaves at 9", type: "memory", status: "suggested", sensitivity: "normal" }),
    ]);
    expect(captured.suggested[0].quote).toContain("train leaves at 9");
    expect(captured.skipped).toEqual([
      expect.objectContaining({ title: "Prefers tea", reason: "No write grant for preference records" }),
    ]);
    const saved = (await owner.list(USER)).find((record) => record.title === "Train leaves at 9");
    expect(saved?.status).toBe("suggested");
    const again = JSON.parse(text(await client.callTool({
      name: "satchel_capture",
      arguments: { text: "Remember that the train leaves at 9.", idempotencyKey: "cap-1" },
    })));
    expect(again.suggested).toEqual([]);
    expect(again.duplicates).toHaveLength(1);
    expect((await owner.list(USER)).filter((record) => record.title === "Train leaves at 9")).toHaveLength(1);
  });

  it("refuses writes outside the agent's grant and unconfirmed confirmations", async () => {
    const { connect } = await setup();
    const client = await connect("grok");
    const denied = await client.callTool({ name: "satchel_write", arguments: { type: "preference", title: "Likes jazz" } });
    expect(denied.isError).toBe(true);
    const unconfirmed = await client.callTool({ name: "satchel_write", arguments: { type: "thread", title: "Flight", status: "confirmed" } });
    expect(unconfirmed.isError).toBe(true);
  });

  it("refuses an agent that has no grant, with a reason", async () => {
    const { call, credential } = await setup();
    const res = await call(credential("stranger"));
    expect(res.status).toBe(401);
    expect(await res.text()).toContain("disconnected");
  });

  it("retires an old key once the grant's key is replaced, and stops a disconnected agent", async () => {
    const { owner, call, credential } = await setup();
    const grant = (await owner.access("grok"))!;
    expect((await call(credential("grok"))).status).toBe(200); // grants made before key ids accept any key
    await owner.grant({ ...grant, tokenId: "k1" });
    expect((await call(credential("grok", "k1"))).status).toBe(200);
    await owner.grant({ ...grant, tokenId: "k2" });
    const old = await call(credential("grok", "k1"));
    expect(old.status).toBe(401);
    expect(await old.text()).toContain("replaced");
    expect((await call(credential("grok"))).status).toBe(401);
    expect((await call(credential("grok", "k2"))).status).toBe(200);
    await owner.revoke("grok");
    expect((await call(credential("grok", "k2"))).status).toBe(401);
  });

  it("accepts the credential in the URL for clients that only take a URL", async () => {
    const { connect, text } = await setup();
    const client = await connect("grok", true);
    expect(text(await client.callTool({ name: "satchel_handoff", arguments: {} }))).toContain("Japan trip");
  });

  it("reads the sheet once per tool call, and not at all to connect or list tools", async () => {
    const { connect, sheet, text } = await setup();
    sheet.calls.read = sheet.calls.write = 0;
    const client = await connect("grok");
    await client.listTools();
    expect(sheet.calls.read).toBe(0);
    expect(text(await client.callTool({ name: "satchel_handoff", arguments: {} }))).toContain("Japan trip");
    expect(sheet.calls.read).toBe(1);
    expect(sheet.calls.write).toBe(0);
  });

  it("answers 429 with Retry-After when Google is rate limiting, instead of a 500", async () => {
    const { deps, credential } = await setup();
    const busyDeps: HandlerDeps = {
      ...deps,
      openStorage: async () => {
        const client = new FakeSheetsClient();
        client.read = async () => { throw new StorageBusyError(60); };
        return { adapter: new SheetsAdapter(client, { cache: true }) };
      },
    };
    const res = await handleMcpRequest(
      new Request("https://satchel.test/api/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${credential("grok")}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "satchel_handoff", arguments: {} } }),
      }),
      busyDeps,
    );
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("60");
  });

  it("rejects missing, forged and tampered credentials", async () => {
    const { opened } = await setup();
    const deps: HandlerDeps = { key, openStorage: async () => { throw new Error("must not open storage"); } };
    const post = (headers: Record<string, string>) =>
      handleMcpRequest(new Request("https://satchel.test/api/mcp", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: "{}" }), deps);
    expect((await post({})).status).toBe(401);
    const otherKey = sealCredential({ v: 1, agent: "grok", storage: { kind: "postgres", url: "x" }, iat: "" }, randomBytes(32));
    expect((await post({ authorization: `Bearer ${otherKey}` })).status).toBe(401);
    const good = sealCredential({ v: 1, agent: "grok", storage: { kind: "postgres", url: "x" }, iat: "" }, key);
    const tampered = good.slice(0, -2) + (good.endsWith("A") ? "BB" : "AA");
    expect((await post({ authorization: `Bearer ${tampered}` })).status).toBe(401);
    expect(opened()).toBe(0);
  });

  it("seals credentials so the storage token can't be read without the key", () => {
    const cred = { v: 1 as const, agent: "muse", storage: { kind: "postgres" as const, url: "postgres://secret" }, iat: "2026-12-03" };
    const sealed = sealCredential(cred, key);
    expect(sealed).not.toContain("secret");
    expect(openCredential(sealed, key)).toEqual(cred);
  });
});

describe("recall", () => {
  it("returns granted keyword matches and never private records", async () => {
    const { connect, text, owner } = await setup();
    await owner.write({ type: "memory", title: "Lisbon tram schedule", body: "Buy a viva viagem card" }, { agent: USER });
    await owner.write({ type: "preference", title: "Window seat", body: "Always a window seat on flights" }, { agent: USER });
    await owner.write({ type: "memory", title: "Trip notes", body: "Sat by the window once" }, { agent: USER });
    const client = await connect("grok");

    const seats = JSON.parse(text(await client.callTool({ name: "satchel_recall", arguments: { query: "window seat" } })));
    expect(seats.results.map((hit: { record: { title: string } }) => hit.record.title)).toEqual(["Window seat"]);
    expect(seats.results[0].score).toBe(1);
    expect(text(await client.callTool({ name: "satchel_recall", arguments: { query: "passport" } }))).not.toContain("Passport");
    // grok can read preferences and threads, not memories.
    expect(JSON.parse(text(await client.callTool({ name: "satchel_recall", arguments: { query: "tram" } }))).results).toEqual([]);
    expect((await owner.recall(USER, "tram")).map((hit) => hit.record.title)).toEqual(["Lisbon tram schedule"]);

    const blank = await client.callTool({ name: "satchel_recall", arguments: { query: "   " } });
    expect(blank.isError).toBe(true);
  });
});

describe("handoff text", () => {
  const stamp = { version: 1, status: "suggested" as const, sensitivity: "normal" as const, source: { agent: "user" }, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };
  const memory = (id: string, title: string, body: string, updatedAt: string): MemoryRecord => ({
    ...stamp, id, type: "memory", kind: "episodic", title, body, updatedAt,
  });

  it("flags stale observed prices", () => {
    const text = handoffText(
      [{ id: "1", type: "preference", title: "Hotel A price", body: "$240/night", version: 1, status: "suggested", sensitivity: "normal", source: { agent: "grok" }, observedAt: "2026-11-01T00:00:00Z", createdAt: "", updatedAt: "" }],
      { now: new Date("2026-12-03T00:00:00Z") },
    );
    expect(text).toContain("$240/night (as of 2026-11-01, may be stale)");
  });

  it("includes the records a decision cites and a bounded set of related memories", () => {
    const memories = Array.from({ length: 8 }, (_, i) =>
      memory(`hotel-${i}`, `Japan hotel note ${i}`, `ryokan detail ${i} ${"x".repeat(400)}`, `2026-01-${String(i + 1).padStart(2, "0")}T00:00:00.000Z`),
    );
    const cited = memory("budget-email", "Budget email", "The cap is two hundred", "2026-03-01T00:00:00.000Z");
    const unrelated = memory("groceries", "Grocery list", "Milk and rice", "2026-04-01T00:00:00.000Z");
    const secret: MemoryRecord = { ...memory("secret", "Passport scan", "secret-number-99", "2026-04-02T00:00:00.000Z"), sensitivity: "private" };
    const budget = { ...stamp, id: "pref-budget", type: "preference" as const, title: "Hotel budget", body: "$250 a night" };
    const thread: ThreadRecord = {
      ...stamp, id: "trip", type: "thread", title: "Japan trip", body: "", decided: ["Max $250/night"], open: ["Hotel"], next: "Book",
      citations: { "Max $250/night": [cited.id, budget.id, secret.id] },
    };
    const text = handoffText([thread, budget, ...memories, cited, unrelated, secret], { now: new Date("2026-12-03T00:00:00Z") });
    expect(text).toContain(`Max $250/night [${cited.id}, ${budget.id}]`);
    expect(text).toContain(`Hotel budget [${budget.id}]`);
    expect(text).not.toContain(secret.id);
    expect(text).not.toContain("secret-number-99");
    expect(text).toContain("Budget email");
    expect(text).toContain("The cap is two hundred");
    expect(text).not.toContain("Grocery");
    expect(text).toContain("hotel-7");
    expect(text).not.toContain("hotel-0");
    const shown = memories.filter((m) => text.includes(m.id));
    expect(shown.length).toBeLessThan(memories.length);
    expect(shown.length + 1).toBeLessThanOrEqual(HANDOFF_MEMORY_LIMIT);
    expect(text).toContain("…");
    expect(text).toContain("Open a bracketed id with satchel_get before you replace that item.");
  });

  it("returns a few recent memories when nothing is in progress", () => {
    const memories = Array.from({ length: 8 }, (_, i) =>
      memory(`note-${i}`, `Note ${i}`, "plain", `2026-02-${String(i + 1).padStart(2, "0")}T00:00:00.000Z`),
    );
    const text = handoffText(memories);
    expect(text).toContain("Memories (open an id with satchel_get):");
    expect(text).toContain("note-7");
    expect(text).not.toContain("note-0");
    expect(text.split("\n").filter((line) => line.startsWith("- note-"))).toHaveLength(HANDOFF_MEMORY_LIMIT);
  });
});

describe("server key", () => {
  it("accepts base64 keys and long passphrases, and rejects short ones", async () => {
    const { parseKey } = await import("../src/index.js");
    const b64 = randomBytes(32).toString("base64");
    expect(parseKey(b64)).toEqual(Buffer.from(b64, "base64"));
    expect(parseKey("correct horse battery staple, but much longer!")).toHaveLength(32);
    expect(() => parseKey("too short")).toThrow();
  });
});
