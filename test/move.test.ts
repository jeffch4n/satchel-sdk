import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import pg from "pg";
import {
  createSpace,
  exportFiles,
  FakeSheetsClient,
  followMove,
  handleMcpRequest,
  joinSpace,
  MemoryAdapter,
  moveSpaceToPostgres,
  moveStore,
  PostgresAdapter,
  Satchel,
  sealCredential,
  sealTarget,
  SheetsAdapter,
  StorageMovingError,
  USER,
  type HandlerDeps,
  type StorageAdapter,
  type StorageTarget,
} from "../src/index.js";

const key = randomBytes(32);
const ALL = ["preference", "memory", "thread", "message"] as const;
const grant = (agent: string) => ({ agent, read: [...ALL], write: [...ALL], tokenId: `kid-${agent}` });
const noWait = { settleMs: 0 };

const url = process.env.DATABASE_URL;
const pool = url ? new pg.Pool({ connectionString: url }) : undefined;
const schemas: string[] = [];
afterAll(async () => {
  if (!pool) return;
  for (const s of schemas) await pool.query(`DROP SCHEMA IF EXISTS "${s}" CASCADE`);
  const { rows } = await pool.query(`SELECT rolname FROM pg_roles WHERE rolname LIKE 'satchel_m_%'`);
  for (const r of rows) await pool.query(`DROP OWNED BY ${r.rolname}; DROP ROLE ${r.rolname}`).catch(() => undefined);
  await pool.end();
});

/** A user's Sheet with two agents, and a world where Postgres URLs open MemoryAdapters by schema. */
async function world() {
  const sheet = new FakeSheetsClient();
  const satchel = new Satchel(new SheetsAdapter(sheet));
  await satchel.init();
  await satchel.grant(grant("muse"));
  await satchel.grant(grant("dots"));
  await satchel.write({ type: "preference", title: "Vegetarian" }, { agent: USER });
  const m = await satchel.sendMessage({ to: "dots", body: "Book the hotel" }, { agent: "muse" });
  const dbs = new Map<string, MemoryAdapter>();
  const db = (schema = "satchel") => dbs.get(schema) ?? dbs.set(schema, new MemoryAdapter()).get(schema)!;
  const deps: HandlerDeps = {
    key,
    openStorage: async (t) => ({ adapter: t.kind === "postgres" ? db(t.schema) : new SheetsAdapter(sheet, { cache: true }) }),
  };
  const sheetTarget: StorageTarget = { kind: "google-sheets", spreadsheetId: "s1", refreshToken: "rt" };
  const pgTarget: StorageTarget = { kind: "postgres", url: "postgresql://u:secret@db.example.com/postgres", schema: "satchel" };
  const call = (agent: string, name: string, args: Record<string, unknown> = {}) =>
    handleMcpRequest(
      new Request("https://satchel.test/api/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${sealCredential({ v: 1, agent, kid: `kid-${agent}`, storage: sheetTarget, iat: "2026-12-05T00:00:00Z" }, key)}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      }),
      deps,
    );
  const result = async (res: Response) => JSON.parse((await res.json()).result.content[0].text);
  return { sheet, satchel, db, deps, pgTarget, call, result, messageId: m.record.id };
}

describe("moving a Satchel to another backend", () => {
  it("copies everything, then old keys follow it without a new key", async () => {
    const w = await world();
    const from = new SheetsAdapter(w.sheet);
    const before = await exportFiles(from);
    const res = await moveStore({ from, to: w.db(), target: sealTarget(w.pgTarget, key), label: "Postgres at db.example.com", ...noWait });
    expect(res).toMatchObject({ records: 2, caughtUp: 0 });
    // The copy is exact; the Sheet is unchanged apart from the pointer.
    expect(await exportFiles(w.db())).toEqual(before);
    const sheetManifest = await from.getManifest();
    expect(sheetManifest?.movedTo?.label).toBe("Postgres at db.example.com");
    expect(sheetManifest?.lockedUntil).toBeUndefined();
    expect(JSON.stringify(sheetManifest)).not.toContain("secret");

    // Dots still holds a key for the Sheet; its write lands in the new home.
    expect((await w.result(await w.call("dots", "satchel_inbox"))).messages.map((m: { body: string }) => m.body)).toEqual(["Book the hotel"]);
    await w.call("muse", "satchel_write", { type: "memory", kind: "semantic", title: "Prefers aisle seats" });
    expect((await w.db().list("memory")).map((r) => r.title)).toEqual(["Prefers aisle seats"]);
    expect(await new SheetsAdapter(w.sheet).list("memory")).toEqual([]);
    // Disconnecting still works after the move: it's checked against the new home's grants.
    await new Satchel(w.db()).revoke("muse");
    expect((await w.call("muse", "satchel_list")).status).toBe(401);
  });

  it("refuses tool calls while the copy runs, and carries over writes that were already under way", async () => {
    const w = await world();
    const from = new SheetsAdapter(w.sheet);
    let duringLock: Response | undefined;
    await moveStore({
      from,
      to: w.db(),
      target: sealTarget(w.pgTarget, key),
      settleMs: 1,
      sleep: async () => {
        duringLock = await w.call("muse", "satchel_list");
        // A write that read the manifest before the lock still lands in the Sheet...
        await new Satchel(new SheetsAdapter(w.sheet)).write({ type: "preference", title: "Window seat" }, { agent: "muse" });
      },
    });
    expect(duringLock?.status).toBe(429);
    expect(Number(duringLock?.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await duringLock!.json()).error.message).toContain("moving");
    // ...and is not lost.
    expect((await w.db().list("preference")).map((r) => r.title).sort()).toEqual(["Vegetarian", "Window seat"]);
  });

  it("replays writes that slip in during the copy", async () => {
    const w = await world();
    const from = new SheetsAdapter(w.sheet);
    const to = w.db();
    const realImport = to.importAll.bind(to);
    to.importAll = async (records, log) => {
      await realImport(records, log);
      // Lands in the Sheet after the snapshot was taken.
      await new Satchel(new SheetsAdapter(w.sheet)).markRead("dots", [w.messageId]);
      await new Satchel(new SheetsAdapter(w.sheet)).write({ type: "preference", title: "No red-eyes" }, { agent: "dots" });
    };
    const res = await moveStore({ from, to, target: sealTarget(w.pgTarget, key), ...noWait });
    expect(res.caughtUp).toBe(2);
    expect((await to.list("preference")).map((r) => r.title).sort()).toEqual(["No red-eyes", "Vegetarian"]);
    expect(await new Satchel(to).inbox("dots")).toEqual([]);
  });

  it("undoes everything if the copy fails", async () => {
    const w = await world();
    const from = new SheetsAdapter(w.sheet);
    const to = w.db();
    to.importAll = async () => {
      throw new Error("disk full");
    };
    await expect(moveStore({ from, to, target: sealTarget(w.pgTarget, key), ...noWait })).rejects.toThrow("disk full");
    const m = await from.getManifest();
    expect(m?.lockedUntil).toBeUndefined();
    expect(m?.movedTo).toBeUndefined();
    expect(await to.getManifest()).toBeNull();
    expect((await w.result(await w.call("muse", "satchel_list"))).map((r: { title: string }) => r.title)).toContain("Vegetarian");
  });

  it("refuses a database that already holds a Satchel, and a second move", async () => {
    const w = await world();
    await new Satchel(w.db()).init();
    await expect(moveStore({ from: new SheetsAdapter(w.sheet), to: w.db(), target: "x", ...noWait })).rejects.toThrow("already holds a Satchel");
    await moveStore({ from: new SheetsAdapter(w.sheet), to: w.db("other"), target: sealTarget(w.pgTarget, key), ...noWait });
    await expect(moveStore({ from: new SheetsAdapter(w.sheet), to: w.db("third"), target: "x", ...noWait })).rejects.toThrow("already moved");
  });

  it("a lock left by a move that died expires on its own", async () => {
    const w = await world();
    const from = new SheetsAdapter(w.sheet);
    const m = (await from.getManifest())!;
    await from.setManifest({ ...m, lockedUntil: new Date(Date.now() + 20_000).toISOString() });
    await expect(followMove({ adapter: from }, { key, open: w.deps.openStorage })).rejects.toBeInstanceOf(StorageMovingError);
    await expect(followMove({ adapter: from }, { key, open: w.deps.openStorage, clock: () => Date.now() + 60_000 })).resolves.toBeTruthy();
  });
});

/** Jeff owns "Home" (a Sheet) and Alex joined it; Jeff moves it to Postgres. */
async function household(open: (t: Extract<StorageTarget, { kind: "postgres" }>) => StorageAdapter) {
  const sheets = new Map([["jeff", new FakeSheetsClient()], ["alex", new FakeSheetsClient()], ["home", new FakeSheetsClient()]]);
  const sheet = (id: string) => new SheetsAdapter(sheets.get(id)!);
  const target = (id: string, who: string): StorageTarget => ({ kind: "google-sheets", spreadsheetId: id, refreshToken: `rt-${who}` });
  const jeff = new Satchel(sheet("jeff"));
  const alex = new Satchel(sheet("alex"));
  for (const s of [jeff, alex]) {
    await s.init();
    await s.grant(grant("muse"));
  }
  const link = await createSpace({ priv: jeff, key, spaceName: "Home", yourName: "Jeff", space: { adapter: sheet("home"), target: target("home", "jeff") } });
  await joinSpace({ priv: alex, key, yourName: "Alex", space: { adapter: sheet("home"), target: target("home", "alex") } });
  const opened: string[] = [];
  const deps: HandlerDeps = {
    key,
    openStorage: async (t) => {
      if (t.kind === "postgres") {
        opened.push(decodeURIComponent(new URL(t.url).username));
        return { adapter: open(t) };
      }
      if (t.kind === "github") throw new Error("unexpected github target in move test");
      return { adapter: sheet(t.spreadsheetId) };
    },
  };
  const agent = (who: "jeff" | "alex") => async (name: string, args: Record<string, unknown> = {}) => {
    const res = await handleMcpRequest(
      new Request("https://satchel.test/api/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${sealCredential({ v: 1, agent: "muse", kid: "kid-muse", storage: target(who, who), iat: "2026-12-05T00:00:00Z" }, key)}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      }),
      deps,
    );
    const body = await res.json();
    return JSON.parse(body.result.content[0].text);
  };
  return { jeff, alex, link, sheet, opened, jeffMuse: agent("jeff"), alexMuse: agent("alex") };
}

describe("moving a shared space", () => {
  it("gives each member their own login and moves their links on their next request", async () => {
    const db = new MemoryAdapter();
    const sql: string[] = [];
    const h = await household(() => db);
    await h.jeffMuse("satchel_send_message", { space: "Home", to: "Alex", body: "Pickup Thursday at 4?" });

    const ownerUrl = "postgresql://postgres.abcref:pw@aws-0.pooler.supabase.com:5432/postgres";
    const res = await moveSpaceToPostgres({
      priv: h.jeff, key, spaceId: h.link.id, from: h.sheet("home"), ownerUrl, schema: "satchel_space_home",
      to: db, query: async (q) => void sql.push(q), ...noWait,
    });
    expect(res.logins).toBe(1);
    expect(sql.some((q) => q.startsWith("CREATE ROLE satchel_m_"))).toBe(true);
    const alexId = (await h.alex.manifest()).owner!.memberId;
    const dbRole = (await db.getManifest())!.members!.find((m) => m.memberId === alexId)!.dbRole!;
    expect(dbRole).toMatch(/^satchel_m_[a-f0-9]{10}$/);

    // Alex's link still points at the Sheet until Alex's assistant next calls.
    const alexLink = () => h.alex.manifest().then((m) => m.spaces![0].target);
    const oldTarget = await alexLink();
    const inbox = await h.alexMuse("satchel_inbox", { space: "Home" });
    expect(inbox.messages.map((m: { body: string }) => m.body)).toEqual(["Pickup Thursday at 4?"]);
    // Alex reached it with Alex's own login (keeping Supabase's pooler suffix), and the link moved.
    expect(h.opened).toContain(`${dbRole}.abcref`);
    expect(await alexLink()).not.toBe(oldTarget);
    // Jeff's link moved right away.
    await h.jeffMuse("satchel_inbox", { space: "Home" });
    expect(h.opened).toContain("postgres.abcref");

    await h.alexMuse("satchel_send_message", { space: "Home", to: "Jeff", body: "Yes" });
    expect((await db.list("message")).map((m) => m.body)).toContain("Yes");
  });

  it("only the owner can move a space", async () => {
    const h = await household(() => new MemoryAdapter());
    const alexLink = (await h.alex.manifest()).spaces![0];
    await expect(
      moveSpaceToPostgres({ priv: h.alex, key, spaceId: alexLink.id, from: h.sheet("home"), ownerUrl: "postgresql://a:b@h/db", schema: "s", to: new MemoryAdapter(), query: async () => undefined, ...noWait }),
    ).rejects.toThrow("Only the space's owner");
  });

  it.skipIf(!pool)("works against real Postgres, with real member logins", async () => {
    const schema = `satchel_space_t${Date.now()}`;
    schemas.push(schema);
    const pools: pg.Pool[] = [];
    const h = await household((t) => {
      const p = new pg.Pool({ connectionString: t.url });
      pools.push(p);
      return new PostgresAdapter({ connection: p, schema: t.schema });
    });
    try {
      await h.jeffMuse("satchel_send_message", { space: "Home", to: "Alex", body: "Pickup Thursday at 4?" });
      const to = new PostgresAdapter({ connection: pool!, schema });
      const res = await moveSpaceToPostgres({ priv: h.jeff, key, spaceId: h.link.id, from: h.sheet("home"), ownerUrl: url!, schema, to, query: (q) => pool!.query(q), ...noWait });
      expect(res.logins).toBe(1);
      const inbox = await h.alexMuse("satchel_inbox", { space: "Home" });
      expect(inbox.messages.map((m: { body: string }) => m.body)).toEqual(["Pickup Thursday at 4?"]);
      expect(h.opened.some((u) => u.startsWith("satchel_m_"))).toBe(true);
      await h.alexMuse("satchel_send_message", { space: "Home", to: "Jeff", body: "Yes" });
      expect((await h.jeffMuse("satchel_inbox", { space: "Home" })).messages.map((m: { body: string }) => m.body)).toEqual(["Yes"]);
    } finally {
      for (const p of pools) await p.end();
    }
  });
});

describe.skipIf(!pool)("moving to real Postgres", () => {
  it("moves a private Satchel and keeps writing where it left off", async () => {
    const w = await world();
    const schema = `t_move_${Date.now()}`;
    schemas.push(schema);
    const to = new PostgresAdapter({ connection: pool!, schema });
    const before = await exportFiles(new SheetsAdapter(w.sheet));
    await moveStore({ from: new SheetsAdapter(w.sheet), to, target: sealTarget({ kind: "postgres", url: url!, schema }, key), ...noWait });
    expect(await exportFiles(to)).toEqual(before);
    const s = new Satchel(to);
    await s.markRead("dots", [w.messageId]);
    expect(await s.inbox("dots")).toEqual([]);
  });
});
