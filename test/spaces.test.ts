import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import pg from "pg";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  createPostgresMember,
  createSpace,
  deleteSpace,
  dropPostgresMember,
  FakeSheetsClient,
  handleMcpRequest,
  joinSpace,
  leaveSpace,
  MemoryAdapter,
  PostgresAdapter,
  Satchel,
  sealCredential,
  sealTarget,
  SheetsAdapter,
  USER,
  ValidationError,
  type HandlerDeps,
  type StorageTarget,
} from "../src/index.js";

const key = randomBytes(32);
const AGENT_GRANT = { read: ["preference", "memory", "thread", "message"], write: ["preference", "memory", "thread", "message"] } as const;

/** Jeff and Alex each have a private Satchel; Jeff creates "Home" and Alex joins. */
async function household() {
  const sheets = new Map<string, FakeSheetsClient>([["jeff", new FakeSheetsClient()], ["alex", new FakeSheetsClient()], ["home", new FakeSheetsClient()]]);
  const opened: string[] = [];
  const wakes: { url: string; body: unknown }[] = [];
  const adapter = (id: string) => new SheetsAdapter(sheets.get(id)!);
  const target = (id: string, who: string): StorageTarget => ({ kind: "google-sheets", spreadsheetId: id, refreshToken: `rt-${who}` });

  const jeff = new Satchel(adapter("jeff"));
  const alex = new Satchel(adapter("alex"));
  for (const s of [jeff, alex]) {
    await s.init();
    for (const agent of ["muse", "grok"]) await s.grant({ agent, ...AGENT_GRANT, read: [...AGENT_GRANT.read], write: [...AGENT_GRANT.write] });
  }
  await jeff.write({ type: "preference", title: "Jeff's passport renewal is due" }, { agent: USER });
  await jeff.write({ type: "preference", title: "Gift idea for Alex: a pottery class" }, { agent: USER });

  const link = await createSpace({ priv: jeff, key, spaceName: "Home", yourName: "Jeff", space: { adapter: adapter("home"), target: target("home", "jeff") } });
  await joinSpace({ priv: alex, key, yourName: "Alex", space: { adapter: adapter("home"), target: target("home", "alex") } });

  const deps: HandlerDeps = {
    key,
    openStorage: async (t) => {
      if (t.kind !== "google-sheets") throw new Error("unexpected");
      opened.push(`${t.spreadsheetId}:${t.refreshToken}`);
      return { adapter: adapter(t.spreadsheetId) };
    },
    resolve: async () => ["93.184.216.34"],
    fetch: (async (url: string | URL, init?: RequestInit) => {
      wakes.push({ url: String(url), body: JSON.parse(String(init?.body ?? "null")) });
      return new Response("{}", { status: 200 });
    }) as typeof fetch,
  };
  const connect = async (who: "jeff" | "alex", agent: string) => {
    const cred = sealCredential({ v: 1, agent, storage: target(who, who), iat: "2026-12-05T00:00:00Z" }, key);
    const transport = new StreamableHTTPClientTransport(new URL("https://satchel.test/api/mcp"), {
      fetch: (input, init) => handleMcpRequest(new Request(input, init), deps),
      requestInit: { headers: { Authorization: `Bearer ${cred}` } },
    });
    const client = new Client({ name: `${who}-${agent}`, version: "1.0.0" });
    await client.connect(transport);
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const res = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
      return { text: res.content[0].text, isError: !!res.isError, json: () => JSON.parse(res.content[0].text) };
    };
    return call;
  };
  return { jeff, alex, link, home: new Satchel(adapter("home")), connect, opened, sheets, wakes };
}

describe("shared spaces", () => {
  it("lets Jeff's Muse leave Alex a message that only reaches Alex's assistants", async () => {
    const { connect, home, opened } = await household();
    const jeffMuse = await connect("jeff", "muse");
    const alexMuse = await connect("alex", "muse");
    const alexGrok = await connect("alex", "grok");

    const spaces = (await jeffMuse("satchel_spaces")).json();
    expect(spaces.map((s: { name: string; kind: string }) => [s.name, s.kind])).toEqual([["Your own context", "private"], ["Home", "shared"]]);
    expect(spaces[1].members.map((m: { name: string }) => m.name)).toEqual(["Jeff", "Alex"]);
    expect(spaces[1].canWrite).toContain("message");

    const sent = await jeffMuse("satchel_send_message", { space: "Home", to: "Alex", body: "Can you do pediatrician pickup Thursday at 4?" });
    expect(sent.isError).toBe(false);
    expect(sent.json().message.source.agent).toMatch(/^mem_.+\/muse$/);

    const handoff = (await alexMuse("satchel_handoff")).text;
    expect(handoff).toContain("## Your own context");
    expect(handoff).toContain("## Home (shared space with Jeff");
    expect(handoff).toContain("From Jeff's muse");
    expect(handoff).toContain("pediatrician pickup");
    // Alex's assistants never see Jeff's private context.
    expect(handoff).not.toContain("passport");
    expect(handoff).not.toContain("pottery");
    expect(JSON.stringify((await alexMuse("satchel_list")).json())).not.toContain("pottery");
    expect(JSON.stringify((await alexMuse("satchel_recall", { query: "pottery passport" })).json())).not.toContain("pottery");

    // Read state counts per person in a space: once any of Alex's assistants
    // has read it, everyone it was for has, so it is deleted.
    const id = sent.json().message.id;
    expect((await alexGrok("satchel_inbox")).json().messages.map((m: { id: string; space: string }) => [m.id, m.space])).toEqual([[id, (await home.manifest()).space!.id]]);
    expect((await alexMuse("satchel_mark_read", { ids: [id] })).json().marked).toEqual([id]);
    expect((await alexMuse("satchel_inbox")).json().messages).toEqual([]);
    expect((await alexGrok("satchel_inbox")).json().messages).toEqual([]);
    expect(await home.storage.get(id)).toBeNull();
    expect((await jeffMuse("satchel_inbox", { sent: true, space: "home" })).json().messages).toEqual([]);

    // Alex can still answer it; the reply goes back to Jeff's Muse.
    const reply = await alexMuse("satchel_send_message", { space: "Home", replyTo: id, body: "Yes, I'll do it" });
    expect(reply.isError).toBe(false);
    expect((await jeffMuse("satchel_inbox", { space: "home" })).json().messages.map((m: { body: string }) => m.body)).toEqual(["Yes, I'll do it"]);

    // Each person reaches the shared sheet with their own Google access.
    expect(opened).toContain("home:rt-jeff");
    expect(opened).toContain("home:rt-alex");
  });

  it("wakes the recipient with the endpoint registered in the shared space's own manifest", async () => {
    const { connect, home, alex, wakes } = await household();
    const alexMuse = await connect("alex", "muse");
    const jeffMuse = await connect("jeff", "muse");

    const added = (await alexMuse("satchel_wake_setup", { action: "add", space: "Home", url: "https://alex-muse.example/wake", token: "t0k" })).json();
    expect(added.status).toBe("added");
    expect(wakes.map((w) => w.url)).toEqual(["https://alex-muse.example/wake"]); // the test wake-up
    const alexId = (await alex.manifest()).owner!.memberId;
    const entry = (await home.manifest()).grants.find((g) => g.agent === `${alexId}/muse`);
    expect(entry?.wake?.[0].url).toBe("https://alex-muse.example/wake");
    expect(JSON.stringify(await home.manifest())).not.toContain("t0k"); // sealed
    // Nothing was registered in Alex's private Satchel.
    expect((await alex.manifest()).grants.find((g) => g.agent === "muse")?.wake).toBeUndefined();

    const sent = (await jeffMuse("satchel_send_message", { space: "Home", to: "Alex", body: "Pickup Thursday at 4?" })).json();
    expect(sent.delivery.woken).toEqual(["Alex's muse"]);
    expect(sent.delivery.note).toContain("Woke Alex's muse");
    expect(wakes).toHaveLength(2);
    expect(JSON.stringify(wakes[1].body)).toContain("Pickup Thursday");

    // Alex's Grok has no endpoint: a message to it waits, by name.
    const toGrok = (await jeffMuse("satchel_send_message", { space: "Home", to: "Alex/grok", body: "FYI" })).json();
    expect(toGrok.delivery.waiting).toEqual(["Alex's grok"]);
  });

  it("keeps writes private unless a space is named, and refuses private records in a shared space", async () => {
    const { connect, jeff, home } = await household();
    const muse = await connect("jeff", "muse");
    const wrote = (await muse("satchel_write", { type: "preference", title: "Likes jazz" })).json();
    expect(wrote.record.space).toBe("private");
    expect((await jeff.list(USER)).map((r) => r.title)).toContain("Likes jazz");
    expect((await home.list(USER)).map((r) => r.title)).not.toContain("Likes jazz");

    const refused = await muse("satchel_write", { space: "Home", type: "preference", title: "Bank PIN", sensitivity: "private" });
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("can't hold private records");

    const thread = await muse("satchel_write", { space: "Home", type: "thread", title: "Pediatrician", next: "Book the 4pm slot", assignee: "Alex" });
    expect(thread.isError).toBe(false);
    const alexMuse = await connect("alex", "muse");
    expect((await alexMuse("satchel_handoff", { space: "Home" })).text).toContain("Next step (Alex): Book the 4pm slot");
    expect((await muse("satchel_write", { space: "Home", type: "thread", title: "x", assignee: "Sam" })).text).toContain('No member "Sam"');
  });

  it("forgets only in the space you name", async () => {
    const { connect, jeff, home } = await household();
    const muse = await connect("jeff", "muse");
    const priv = (await muse("satchel_write", { type: "memory", title: "Shared phrase", body: "private copy" })).json();
    const shared = (await muse("satchel_write", { space: "Home", type: "memory", title: "Shared phrase", body: "home copy" })).json();

    const own = (await muse("satchel_forget", { query: "Shared phrase" })).json();
    expect(own.status).toBe("preview");
    expect(own.matches.map((m: { body: string }) => m.body)).toEqual(["private copy"]);
    const inHome = (await muse("satchel_forget", { space: "Home", query: "Shared phrase" })).json();
    expect(inHome.matches.map((m: { body: string }) => m.body)).toEqual(["home copy"]);

    const forgotten = (await muse("satchel_forget", {
      space: "Home",
      ids: [shared.record.id],
      confirm: true,
      expected: [{ id: shared.record.id, ifVersion: shared.record.version }],
    })).json();
    expect(forgotten.status).toBe("forgotten");
    expect((await jeff.list(USER)).map((r) => r.body)).toContain("private copy");
    expect((await home.list(USER)).map((r) => r.title)).not.toContain("Shared phrase");
    expect(await home.storage.get(shared.record.id)).toMatchObject({ forgottenBy: expect.stringMatching(/\/muse$/) });
    expect(priv.record.id).not.toBe(shared.record.id);
  });

  it("captures into the named space and does not copy private facts into it", async () => {
    const { connect, jeff, home, link } = await household();
    const muse = await connect("jeff", "muse");
    const captured = await muse("satchel_capture", {
      space: "Home",
      text: "I prefer aisle seats. My passport number is X123456.",
    });
    expect(captured.isError).toBe(false);
    const body = captured.json();
    expect(body.space).toBe(link.id);
    expect(body.suggested.map((item: { title: string }) => item.title)).toEqual(["Prefers aisle seats"]);
    expect(body.suggested[0].status).toBe("suggested");
    expect(body.skipped.some((item: { reason: string }) => /private/i.test(item.reason))).toBe(true);
    expect(JSON.stringify(body)).not.toMatch(/X123456/);
    const shared = await home.list(USER);
    expect(shared.map((record) => record.title)).toEqual(["Prefers aisle seats"]);
    expect(shared[0]).toMatchObject({ status: "suggested", sensitivity: "normal" });
    expect(JSON.stringify(shared)).not.toMatch(/passport|X123456/i);
    expect((await jeff.list(USER)).map((record) => record.title)).not.toContain("Prefers aisle seats");
  });

  it("keeps private memories, and their ids, out of a shared handoff", async () => {
    const { connect, jeff } = await household();
    const secret = await jeff.write({ type: "memory", title: "Passport scan", body: "secret-number-99", sensitivity: "private" }, { agent: USER });
    const local = await jeff.write({ type: "memory", title: "Pottery kiln notes", body: "private-kiln-temp" }, { agent: USER });
    if (secret.status !== "written" || local.status !== "written") throw new Error("setup");
    const muse = await connect("jeff", "muse");

    const leaked = await muse("satchel_write", {
      space: "Home",
      type: "thread",
      title: "Weekend",
      decided: ["Visit the kiln"],
      cite: [{ item: "Visit the kiln", sources: [local.record.id] }],
      next: "Pick a day",
    });
    expect(leaked.isError).toBe(true);
    expect(leaked.text).not.toContain("private-kiln");
    expect(leaked.text).not.toContain("secret-number");

    const sharedMem = await muse("satchel_write", { space: "Home", type: "memory", title: "Shared kiln", body: "The shared studio on Pine St" });
    expect(sharedMem.isError).toBe(false);
    const ok = await muse("satchel_write", {
      space: "Home",
      type: "thread",
      title: "Weekend",
      decided: ["Visit the kiln"],
      cite: [{ item: "Visit the kiln", sources: [sharedMem.json().record.id] }],
      next: "Pick a day",
    });
    expect(ok.isError).toBe(false);
    expect(ok.json().record.citations).toEqual({ "Visit the kiln": [sharedMem.json().record.id] });

    const alex = await connect("alex", "muse");
    const handoff = (await alex("satchel_handoff")).text;
    expect(handoff).toContain(`Visit the kiln [${sharedMem.json().record.id}]`);
    expect(handoff).toContain("Pine St");
    expect(handoff).not.toContain("secret-number");
    expect(handoff).not.toContain("private-kiln");
    expect(handoff).not.toContain(local.record.id);
    expect(handoff).not.toContain(secret.record.id);
    expect(handoff).not.toContain("passport");
  });

  it("cuts off a removed member's assistants and lets a member leave", async () => {
    const { connect, home, alex, link } = await household();
    await home.write({ type: "preference", title: "No peanuts in the house" }, { agent: USER });
    const alexMuse = await connect("alex", "muse");
    expect((await alexMuse("satchel_list", { space: "Home" })).json().map((r: { title: string }) => r.title)).toEqual(["No peanuts in the house"]);
    expect((await alexMuse("satchel_recall", { query: "peanuts", space: "Home" })).json().results[0].record.title).toBe("No peanuts in the house");

    const alexId = (await alex.manifest()).owner!.memberId;
    await home.removeMember(alexId);
    expect((await alexMuse("satchel_list", { space: "Home" })).json()).toEqual([]);
    expect((await alexMuse("satchel_recall", { query: "peanuts", space: "Home" })).json().results).toEqual([]);
    expect((await alexMuse("satchel_write", { space: "Home", type: "preference", title: "x" })).isError).toBe(true);

    await expect(home.removeMember((await home.manifest()).members![0].memberId)).rejects.toBeInstanceOf(ValidationError);
    await leaveSpace({ priv: alex, spaceId: link.id, key });
    expect((await alex.manifest()).spaces).toEqual([]);
    expect((await alexMuse("satchel_spaces")).json()).toHaveLength(1);
  });

  it("lets only the owner delete a space, which cuts everyone off and drops it from members' Satchels", async () => {
    const { connect, home, jeff, alex, link, sheets } = await household();
    await home.write({ type: "preference", title: "No peanuts in the house" }, { agent: USER });
    const alexMuse = await connect("alex", "muse");
    expect((await alexMuse("satchel_list", { space: "Home" })).json()).toHaveLength(1);
    const openSpace = async (t: StorageTarget) => new SheetsAdapter(sheets.get((t as { spreadsheetId: string }).spreadsheetId)!);
    const trashed: string[] = [];
    const remove = { trashSheet: async (t: { spreadsheetId: string }) => void trashed.push(t.spreadsheetId) };

    await expect(deleteSpace({ priv: alex, key, spaceId: "Home", openSpace, remove })).rejects.toThrow("Only the space's owner");
    await expect(leaveSpace({ priv: jeff, key, spaceId: link.id, openSpace })).rejects.toThrow("delete it instead");

    const result = await deleteSpace({ priv: jeff, key, spaceId: "home", openSpace, remove });
    expect(result.storage).toContain("Google Drive trash");
    expect(trashed).toEqual(["home"]);
    expect((await jeff.manifest()).spaces).toEqual([]);
    const after = await home.manifest();
    expect(after.space?.deletedAt).toBeTruthy();
    expect([after.members, after.grants]).toEqual([[], []]);

    // Alex's assistant can't use it any more, and Alex's Satchel drops it on that call.
    const res = await alexMuse("satchel_list", { space: "Home" });
    expect([res.isError, res.text]).toEqual([true, "This space was deleted by its owner"]);
    expect((await alex.manifest()).spaces).toEqual([]);
    await expect(joinSpace({ priv: alex, key, yourName: "Alex", space: { adapter: new SheetsAdapter(sheets.get("home")!), target: { kind: "google-sheets", spreadsheetId: "home", refreshToken: "rt-alex" } } })).rejects.toThrow("deleted");
  });

  it("lets a member leave a space that can't be reached any more", async () => {
    const { alex, link } = await household();
    await leaveSpace({ priv: alex, spaceId: link.id, key, openSpace: async () => { throw new Error("gone"); } });
    expect((await alex.manifest()).spaces).toEqual([]);
  });

  it("recalls inside the named space and never another person's private context", async () => {
    const { connect, jeff, home } = await household();
    await jeff.write({ type: "memory", title: "Lisbon tram schedule", body: "Buy a viva viagem card" }, { agent: USER });
    await home.write({ type: "preference", title: "School pickup is at 4" }, { agent: USER });
    const jeffMuse = await connect("jeff", "muse");
    const alexMuse = await connect("alex", "muse");
    const homeId = (await home.manifest()).space!.id;

    const tram = (await jeffMuse("satchel_recall", { query: "tram card" })).json();
    expect(tram.results.map((r: { record: { title: string; space?: string } }) => [r.record.title, r.record.space])).toEqual([
      ["Lisbon tram schedule", "private"],
    ]);
    expect((await jeffMuse("satchel_recall", { query: "tram", space: "Home" })).json().results).toEqual([]);

    const pickup = (await jeffMuse("satchel_recall", { query: "school pickup", space: "Home" })).json();
    expect(pickup.results.map((r: { record: { title: string; space: string } }) => [r.record.title, r.record.space])).toEqual([
      ["School pickup is at 4", homeId],
    ]);

    const alex = JSON.stringify((await alexMuse("satchel_recall", { query: "pottery passport tram" })).json());
    expect(alex).not.toContain("pottery");
    expect(alex).not.toContain("passport");
    expect(alex).not.toContain("tram");
    expect((await alexMuse("satchel_recall", { query: "school pickup" })).json().results[0].record.title).toBe("School pickup is at 4");
  });

  it("reports a space it can't open without failing the rest", async () => {
    const { connect, jeff, sheets } = await household();
    await jeff.linkSpace({ id: "spc_gone", name: "Old trip", target: sealTarget({ kind: "google-sheets", spreadsheetId: "missing", refreshToken: "rt" }, key), joinedAt: "" });
    sheets.set("missing", new FakeSheetsClient()); // exists but has no manifest: treated as moved or deleted
    const muse = await connect("jeff", "muse");
    const handoff = (await muse("satchel_handoff")).text;
    expect(handoff).toContain("## Your own context");
    expect(handoff).toContain("Couldn't open this space");
  });

  it("gives readers read-only access and lets members address each other by name", async () => {
    const { home, alex } = await household();
    const alexId = (await alex.manifest()).owner!.memberId;
    const [owner] = (await home.manifest()).members!;
    await home.addMember({ memberId: alexId, name: "Alex" }, "reader");
    await expect(home.write({ type: "thread", title: "x" }, { agent: `${alexId}/muse` })).rejects.toThrow();
    expect((await home.sendMessage({ to: "alex/muse", body: "FYI" }, { agent: `${owner.memberId}/grok` })).record.to).toBe(`${alexId}/muse`);
    expect((await home.sendMessage({ to: "all", body: "Dinner at 7" }, { agent: `${owner.memberId}/grok` })).record.to).toBe("all");
    expect((await home.inbox(`${alexId}/grok`)).map((m) => m.body)).toEqual(["Dinner at 7"]);
    await expect(home.sendMessage({ to: "user", body: "?" }, { agent: `${owner.memberId}/grok` })).rejects.toBeInstanceOf(ValidationError);
  });
});

const url = process.env.DATABASE_URL;
describe.skipIf(!url)("Postgres shared space logins", () => {
  it("gives a member a login limited to the space's schema, and can drop it", async () => {
    const pool = new pg.Pool({ connectionString: url });
    const schema = `space_${Date.now()}`;
    try {
      const owner = new PostgresAdapter({ connection: pool, schema });
      const ownerSatchel = new Satchel(owner);
      await ownerSatchel.initShared({ name: "Home" }, { memberId: "mem_A", name: "Jeff" });
      const member = await createPostgresMember({ ownerUrl: url!, schema, query: (sql) => pool.query(sql) });
      expect(member.url).toContain(member.role);

      const asMember = new PostgresAdapter({ connection: member.url, schema });
      const space = new Satchel(asMember);
      await space.addMember({ memberId: "mem_B", name: "Alex" }, "editor");
      await space.sendMessage({ to: "mem_A", body: "hi" }, { agent: "mem_B/muse" });
      expect((await ownerSatchel.inbox("mem_A/muse")).map((m) => m.body)).toEqual(["hi"]);
      // The log is append-only for members.
      const memberPool = new pg.Pool({ connectionString: member.url });
      await expect(memberPool.query(`DELETE FROM "${schema}".log`)).rejects.toThrow(/permission denied/);
      await memberPool.end();
      await asMember.close();

      await dropPostgresMember({ schema, role: member.role, query: (sql) => pool.query(sql) });
      const gone = new pg.Pool({ connectionString: member.url });
      await expect(gone.query("SELECT 1")).rejects.toThrow();
      await gone.end();
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await pool.end();
    }
  });
  it("deletes a Postgres space: drops its schema and the members' logins", async () => {
    const pool = new pg.Pool({ connectionString: url });
    const schema = `space_del_${Date.now()}`;
    try {
      const jeff = new Satchel(new MemoryAdapter());
      const alex = new Satchel(new MemoryAdapter());
      for (const s of [jeff, alex]) await s.init();
      const adapters: PostgresAdapter[] = [];
      const openSpace = async (t: StorageTarget) => {
        if (t.kind !== "postgres") throw new Error("unexpected");
        const a = new PostgresAdapter({ connection: t.url, schema: t.schema! });
        adapters.push(a);
        return a;
      };
      const owner = (await openSpace({ kind: "postgres", url: url!, schema })) as PostgresAdapter;
      await owner.init();
      await createSpace({ priv: jeff, key, spaceName: "Home", yourName: "Jeff", space: { adapter: owner, target: { kind: "postgres", url: url!, schema } } });
      const login = await createPostgresMember({ ownerUrl: url!, schema, query: (sql) => pool.query(sql) });
      await joinSpace({ priv: alex, key, yourName: "Alex", space: { adapter: await openSpace({ kind: "postgres", url: login.url, schema }), target: { kind: "postgres", url: login.url, schema } } });
      const m = (await owner.getManifest())!;
      await owner.setManifest({ ...m, members: m.members!.map((x) => (x.role === "owner" ? x : { ...x, dbRole: login.role })) });

      const result = await deleteSpace({ priv: jeff, key, spaceId: "Home", openSpace, remove: { postgres: () => ({ query: (sql) => pool.query(sql) }) } });
      expect(result.storage).toContain(`Schema ${schema}`);
      for (const a of adapters) await a.close().catch(() => undefined);
      expect((await pool.query("SELECT 1 FROM pg_namespace WHERE nspname = $1", [schema])).rowCount).toBe(0);
      expect((await pool.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [login.role])).rowCount).toBe(0);
      expect((await jeff.manifest()).spaces).toEqual([]);
      // Alex can't reach it any more, but can still tidy it away.
      await leaveSpace({ priv: alex, spaceId: "Home", key, openSpace });
      expect((await alex.manifest()).spaces).toEqual([]);
      for (const a of adapters) await a.close().catch(() => undefined);
    } finally {
      await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await pool.end();
    }
  });
});
