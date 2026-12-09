import { afterAll, describe, expect, it } from "vitest";
import pg from "pg";
import {
  exportFiles,
  FakeGitHubClient,
  FakeSheetsClient,
  GitHubAdapter,
  handoffText,
  markdownToRecord,
  MemoryAdapter,
  migrate,
  PostgresAdapter,
  recordToMarkdown,
  Satchel,
  SheetsAdapter,
  StorageBusyError,
  USER,
  VersionConflictError,
  withRetry,
  type ContextRecord,
  type LogEvent,
  type ThreadRecord,
} from "../src/index.js";
import { conformance } from "../src/testing/conformance.js";

conformance("memory", async () => new MemoryAdapter());
conformance("google-sheets (fake client)", async () => new SheetsAdapter(new FakeSheetsClient()));
conformance("google-sheets (request cache)", async () => new SheetsAdapter(new FakeSheetsClient(), { cache: true }));
conformance("github (fake client)", async () => new GitHubAdapter(new FakeGitHubClient()));

// Postgres runs when DATABASE_URL is set, e.g. postgres://postgres:postgres@localhost/satchel_test
const url = process.env.DATABASE_URL;
const pool = url ? new pg.Pool({ connectionString: url }) : undefined;
const schemas: string[] = [];
const freshPostgres = async () => {
  const schema = `t_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  schemas.push(schema);
  return new PostgresAdapter({ connection: pool!, schema });
};

if (pool) {
  conformance("postgres", freshPostgres);
  afterAll(async () => {
    for (const s of schemas) await pool.query(`DROP SCHEMA IF EXISTS "${s}" CASCADE`);
    await pool.end();
  });
} else {
  describe.skip("postgres adapter (set DATABASE_URL to run)", () => it("skipped", () => {}));
}

describe("Google Sheets adapter", () => {
  it("costs one read and one write per call, and one read per request with the cache", async () => {
    const client = new FakeSheetsClient();
    const setup = new Satchel(new SheetsAdapter(client));
    await setup.init();
    for (const agent of ["muse", "dots"]) await setup.grant({ agent, read: ["preference", "message"], write: ["preference", "message"] });
    await setup.write({ type: "preference", title: "Aisle seat" }, { agent: USER });
    await setup.sendMessage({ to: "dots", body: "one" }, { agent: "muse" });
    await setup.sendMessage({ to: "dots", body: "two" }, { agent: "muse" });

    // One request: list, check the inbox, sweep, see recipients, mark two read.
    client.calls.read = client.calls.write = 0;
    const s = new Satchel(new SheetsAdapter(client, { cache: true }));
    expect(await s.list("dots", "preference")).toHaveLength(1);
    const inbox = await s.inbox("dots");
    await s.sweepExpiredMessages();
    await s.recipients();
    await s.markRead("dots", inbox.map((m) => m.id));
    expect(client.calls.read).toBe(2); // the tabs once, then the log once for the writes; a claimed write needs no read-back
    expect(client.calls.write).toBe(1); // all message deletes and log rows batched into one write

    // Without the cache each call reads afresh. A write is still one write.
    client.calls.read = client.calls.write = 0;
    const plain = new Satchel(new SheetsAdapter(client));
    await plain.write({ type: "preference", title: "Window seat" }, { agent: USER });
    expect(client.calls.write).toBe(1);
    expect(client.calls.read).toBeLessThanOrEqual(4);
  });

  it("retries 429s with backoff, then gives a clear busy error", async () => {
    const quota = Object.assign(new Error("Quota exceeded"), { status: 429 });
    const waits: number[] = [];
    const sleep = async (ms: number) => void waits.push(ms);
    let tries = 0;
    expect(await withRetry(async () => (++tries < 3 ? Promise.reject(quota) : "ok"), { sleep, baseMs: 100 })).toBe("ok");
    expect(waits).toHaveLength(2);
    expect(waits[1]).toBeGreaterThanOrEqual(200);
    await expect(withRetry(() => Promise.reject(quota), { sleep, baseMs: 1 })).rejects.toBeInstanceOf(StorageBusyError);
    // A failed write is not retried on a 5xx: it may have landed.
    tries = 0;
    const flaky = Object.assign(new Error("backend"), { status: 503 });
    await expect(withRetry(() => (tries++, Promise.reject(flaky)), { sleep })).rejects.toBe(flaky);
    expect(tries).toBe(1);
  });

  it("reads a row written before history columns existed, and adds the columns on the next edit", async () => {
    const client = new FakeSheetsClient();
    const s = new Satchel(new SheetsAdapter(client));
    await s.init();
    const created = await s.write({ type: "preference", title: "Aisle seat" }, { agent: USER });
    if (created.status !== "written") throw new Error("not written");
    const rows = client.data.get("Preferences")!;
    const hashAt = rows[0].indexOf("row_hash");
    rows[0] = rows[0].slice(0, hashAt + 1);
    rows[1] = rows[1].slice(0, hashAt + 1);

    const again = new Satchel(new SheetsAdapter(client));
    expect(await again.get(USER, created.record.id)).toMatchObject({ title: "Aisle seat" });
    expect(await again.get(USER, created.record.id)).not.toHaveProperty("supersededBy");
    await again.write({ id: created.record.id, type: "preference", body: "Always" }, { agent: USER, ifVersion: 1 });
    expect(client.data.get("Preferences")![0]).toContain("superseded_by");
    expect(client.data.get("Preferences")![0]).toContain("forgotten_at");
    expect((await again.get(USER, created.record.id))?.body).toBe("Always");
  });

  it("adds the Messages tab to a sheet made before messages existed", async () => {
    const client = new FakeSheetsClient();
    const s = new Satchel(new SheetsAdapter(client));
    await s.init();
    client.data.delete("Messages");
    await s.grant({ agent: "muse", read: ["message"], write: ["message"] });
    await s.grant({ agent: "dots", read: ["message"], write: ["message"] });
    expect(await s.inbox("dots")).toEqual([]);
    await s.sendMessage({ to: "dots", body: "hello" }, { agent: "muse" });
    expect(client.data.get("Messages")?.[0]).toContain("read_by");
    expect((await s.inbox("dots")).map((m) => m.body)).toEqual(["hello"]);
  });

  it("keeps the old thread columns, and reads a row saved before citations existed", async () => {
    const client = new FakeSheetsClient();
    const s = new Satchel(new SheetsAdapter(client));
    await s.init();
    const mem = await s.write({ type: "memory", title: "Note", body: "Gion" }, { agent: USER });
    const plain = await s.write({ type: "thread", title: "Old", decided: ["Apr 3 to 12"], next: "Book" }, { agent: USER });
    if (mem.status !== "written" || plain.status !== "written") throw new Error("not written");

    const rows = client.data.get("Threads")!;
    const plainRow = rows[1];
    // id … updated_at, decided, still_open, next, assignee, row_hash, four empty history cells, then the writer token.
    // Citations do not add a column; they are written into the decided cell.
    expect(plainRow).toHaveLength(21);
    expect(plainRow[11]).toBe("Apr 3 to 12");
    expect(plainRow.slice(16, 20)).toEqual(["", "", "", ""]);
    expect(plainRow[20]).not.toBe("");

    // A cell written by an older Satchel: plain text, same columns.
    const planted = [...plainRow];
    planted[0] = "planted-old";
    planted[1] = "Planted";
    rows.push(planted);
    const old = await s.storage.get("planted-old");
    expect(old).toMatchObject({ type: "thread", title: "Planted", decided: ["Apr 3 to 12"] });
    expect(old?.type === "thread" && old.citations).toBeUndefined();

    const cited = await s.write(
      { id: plain.record.id, type: "thread", cite: [{ item: "Apr 3 to 12", sources: [mem.record.id] }] },
      { agent: USER, ifVersion: 1 },
    );
    expect(cited.status).toBe("written");
    const citedRow = client.data.get("Threads")!.find((r) => r[0] === plain.record.id)!;
    expect(citedRow).toHaveLength(21);
    expect(citedRow[11]).toBe(`Apr 3 to 12 [[src:${mem.record.id}]]`);
    expect(citedRow[15]).not.toBe(plainRow[15]);
    expect(await s.storage.get(plain.record.id)).toMatchObject({
      citations: { "Apr 3 to 12": [mem.record.id] },
    });

    // Editing only the cited ids is a hand edit: the next write is kept as a conflict.
    citedRow[11] = "Apr 3 to 12 [[src:someone-else]]";
    const blocked = await s.write({ id: plain.record.id, type: "thread", next: "Rebook" }, { agent: USER, ifVersion: 2 });
    expect(blocked.status).toBe("conflict");
    const kept = await s.storage.get(plain.record.id);
    expect(kept).toMatchObject({ next: "Book", citations: { "Apr 3 to 12": ["someone-else"] } });
  });

  it("without revisions, read-back gives one interleaved writer VersionConflictError and keeps the winner", async () => {
    const client = new FakeSheetsClient({ revisions: false });
    const satchel = new Satchel(new SheetsAdapter(client));
    await satchel.init();
    const created = await satchel.write({ type: "preference", title: "Budget", body: "$200" }, { agent: USER });
    if (created.status !== "written") throw new Error("not written");
    const id = created.record.id;
    const a = new SheetsAdapter(client);
    const b = new SheetsAdapter(client);
    const rec = (body: string, key: string) => {
      const record: ContextRecord = { ...created.record, body, version: 2, updatedAt: "2026-12-07T00:00:00.000Z" };
      const event: LogEvent = {
        at: record.updatedAt, action: "update", recordId: id, recordType: "preference",
        agent: USER, version: 2, idempotencyKey: key, record,
      };
      return { record, event };
    };
    const left = rec("$250", "key-a");
    const right = rec("$300", "key-b");

    // Both pass the version check, A writes, B overwrites, then both read back.
    const gate = holdSheetWrites(client, new Set(["key-a", "key-b"]));
    const pA = a.put(left.record, 1, left.event);
    const pB = b.put(right.record, 1, right.event);
    await gate.bothWaiting();
    const first = gate.releaseWrite("key-a");
    await gate.applied(first.i);
    const second = gate.releaseWrite("key-b");
    await gate.applied(second.i);
    gate.disarm();
    gate.releaseReadBack(first.i);
    gate.releaseReadBack(second.i);

    const lost = await pA.catch((e: unknown) => e);
    const won = await pB;
    expect(lost).toBeInstanceOf(VersionConflictError);
    const err = lost as VersionConflictError;
    expect(err.name).toBe("VersionConflictError");
    expect(err.recordId).toBe(id);
    expect(err.expected).toBe(1);
    expect(err.current).toMatchObject({ body: "$300", version: 2 });
    expect(won).toMatchObject({ replayed: false, record: { body: "$300", version: 2 } });
    expect(await a.get(id)).toMatchObject({ body: "$300", version: 2 });

    const log = await a.readLog({ recordId: id });
    expect(log.map((e) => e.idempotencyKey)).toContain("key-b");
    expect(log.map((e) => e.idempotencyKey)).not.toContain("key-a");

    // The loser's retry is the same conflict, not a false replay of a write that did not stick.
    client.calls.write = 0;
    const retryLost = await a.put(left.record, 1, left.event).catch((e: unknown) => e);
    expect(retryLost).toBeInstanceOf(VersionConflictError);
    expect(client.calls.write).toBe(0);
    expect(await a.get(id)).toMatchObject({ body: "$300" });

    // The winner's retry is idempotent and does not write again.
    client.calls.write = 0;
    const retryWon = await b.put(right.record, 1, right.event);
    expect(retryWon.replayed).toBe(true);
    expect(retryWon.record).toMatchObject({ body: "$300", version: 2 });
    expect(client.calls.write).toBe(0);
    expect((await b.readLog({ recordId: id })).filter((e) => e.idempotencyKey === "key-b")).toHaveLength(1);
    expect((await b.readLog({ recordId: id })).map((e) => e.idempotencyKey)).not.toContain("key-a");
  });

  it("treats an overlapping retry of the same key as a replay and keeps the first record", async () => {
    const client = new FakeSheetsClient({ revisions: false });
    const satchel = new Satchel(new SheetsAdapter(client));
    await satchel.init();
    const created = await satchel.write({ type: "preference", title: "Budget", body: "$200" }, { agent: USER });
    if (created.status !== "written") throw new Error("not written");
    const id = created.record.id;
    const a = new SheetsAdapter(client);
    const b = new SheetsAdapter(client);
    const rec = (body: string) => {
      const record: ContextRecord = { ...created.record, body, version: 2, updatedAt: "2026-12-07T00:00:00.000Z" };
      const event: LogEvent = {
        at: record.updatedAt, action: "update", recordId: id, recordType: "preference",
        agent: USER, version: 2, idempotencyKey: "same-key", record,
      };
      return { record, event };
    };
    const first = rec("$250");
    const second = rec("$999");
    const gate = holdSheetWrites(client, new Set(["same-key"]));
    const pA = a.put(first.record, 1, first.event);
    const pB = b.put(second.record, 1, second.event);
    await gate.bothWaiting();
    const earlier = gate.releaseWrite("same-key");
    await gate.applied(earlier.i);
    const later = gate.releaseWrite("same-key");
    await gate.applied(later.i);
    gate.disarm();
    gate.releaseReadBack(earlier.i);
    gate.releaseReadBack(later.i);

    const results = await Promise.all([pA, pB]);
    const replayed = results.filter((r) => r.replayed);
    const written = results.filter((r) => !r.replayed);
    expect(written).toHaveLength(1);
    expect(replayed).toHaveLength(1);
    expect(written[0].record).toMatchObject({ body: earlier.body, version: 2 });
    expect(await a.get(id)).toMatchObject({ body: earlier.body, version: 2 });
    expect((await a.readLog({ recordId: id })).filter((e) => e.idempotencyKey === "same-key")).toHaveLength(1);

    const again = await a.put(second.record, 1, second.event);
    expect(again.replayed).toBe(true);
    expect(await a.get(id)).toMatchObject({ body: earlier.body, version: 2 });
  });

  it("lets the second writer win if their write lands after the first read-back", async () => {
    const client = new FakeSheetsClient({ revisions: false });
    const satchel = new Satchel(new SheetsAdapter(client));
    await satchel.init();
    const created = await satchel.write({ type: "preference", title: "Budget", body: "$200" }, { agent: USER });
    if (created.status !== "written") throw new Error("not written");
    const a = new SheetsAdapter(client);
    const b = new SheetsAdapter(client);
    const rec = (body: string, key: string): { record: ContextRecord; event: LogEvent } => {
      const record = { ...created.record, body, version: 2, updatedAt: "2026-12-07T00:00:00.000Z" };
      return {
        record,
        event: {
          at: record.updatedAt, action: "update", recordId: record.id, recordType: "preference",
          agent: USER, version: 2, idempotencyKey: key, record,
        },
      };
    };
    const left = rec("$250", "early");
    const right = rec("$300", "late");
    const gate = holdSheetWrites(client, new Set(["early", "late"]));
    const pA = a.put(left.record, 1, left.event);
    const pB = b.put(right.record, 1, right.event);
    await gate.bothWaiting();
    // A writes and reads its own token back before B is allowed to write.
    const early = gate.releaseWrite("early");
    await gate.applied(early.i);
    gate.releaseReadBack(early.i);
    const wonEarly = await pA;
    const late = gate.releaseWrite("late");
    await gate.applied(late.i);
    gate.disarm();
    gate.releaseReadBack(late.i);
    const wonLate = await pB;
    expect(wonEarly.replayed).toBe(false);
    expect(wonLate.replayed).toBe(false);
    // Sheets cannot reject B: A's check already finished, and B's read-back sees B's own token.
    expect(await a.get(created.record.id)).toMatchObject({ body: "$300", version: 2 });
  });

  it("conflicts a second create of the same id when the writes overlap", async () => {
    const client = new FakeSheetsClient({ revisions: false });
    const satchel = new Satchel(new SheetsAdapter(client));
    await satchel.init();
    const a = new SheetsAdapter(client);
    const b = new SheetsAdapter(client);
    const record = (title: string): ContextRecord => ({
      id: "fixed-id", type: "preference", title, body: "", version: 1, status: "suggested",
      sensitivity: "normal", source: { agent: USER }, createdAt: "2026-12-07T00:00:00.000Z", updatedAt: "2026-12-07T00:00:00.000Z",
    });
    const event = (record: ContextRecord, key: string): LogEvent => ({
      at: record.updatedAt, action: "create", recordId: record.id, recordType: "preference",
      agent: USER, version: 1, idempotencyKey: key, record,
    });
    const left = record("A");
    const right = record("B");
    const gate = holdSheetWrites(client, new Set(["create-a", "create-b"]));
    const pA = a.put(left, 0, event(left, "create-a"));
    const pB = b.put(right, 0, event(right, "create-b"));
    await gate.bothWaiting();
    const first = gate.releaseWrite("create-a");
    await gate.applied(first.i);
    const second = gate.releaseWrite("create-b");
    await gate.applied(second.i);
    gate.disarm();
    gate.releaseReadBack(first.i);
    gate.releaseReadBack(second.i);
    const won = await pA;
    const lost = await pB.catch((e: unknown) => e);
    expect(won.replayed).toBe(false);
    expect(lost).toBeInstanceOf(VersionConflictError);
    expect(await a.get("fixed-id")).toMatchObject({ title: "A", version: 1 });
    expect((await a.list("preference")).filter((r) => r.id === "fixed-id")).toHaveLength(1);
    const retry = await b.put(right, 0, event(right, "create-b")).catch((e: unknown) => e);
    expect(retry).toBeInstanceOf(VersionConflictError);
  });

  it("costs one write on a successful put and a second write only to drop a lost log row", async () => {
    const client = new FakeSheetsClient({ revisions: false });
    const satchel = new Satchel(new SheetsAdapter(client));
    await satchel.init();
    const created = await satchel.write({ type: "memory", title: "Note", body: "one" }, { agent: USER });
    if (created.status !== "written") throw new Error("not written");
    const sheet = new SheetsAdapter(client);
    const record: ContextRecord = { ...created.record, body: "two", version: 2, updatedAt: "2026-12-07T00:00:00.000Z" };
    const event: LogEvent = {
      at: record.updatedAt, action: "update", recordId: record.id, recordType: "memory",
      agent: USER, version: 2, idempotencyKey: "once", record,
    };
    client.calls.read = client.calls.write = 0;
    const put = await sheet.put(record, 1, event);
    expect(put.replayed).toBe(false);
    expect(client.calls.write).toBe(1);
    expect(client.calls.read).toBe(2); // the version check (records + log) and the read-back
  });
});

/**
 * Pause matching writes so a test can order two adapters: both read, then one
 * write, then the other, then each read-back. Release by idempotency key, in
 * the order the test wants the grid to change.
 */
function holdSheetWrites(client: FakeSheetsClient, keys: Set<string>) {
  let arm = true;
  let arrived = 0;
  let resolveBoth!: () => void;
  const bothWaiting = new Promise<void>((resolve) => (resolveBoth = resolve));
  const queues = new Map<string, number[]>();
  const releaseWriteFns: (() => void)[] = [];
  const untilApplied: Promise<void>[] = [];
  const markApplied: (() => void)[] = [];
  const releaseReadBackFns: (() => void)[] = [];
  const bodies: string[] = [];
  const which = new WeakMap<object, number>();
  let seq = 0;
  const keyOf = (changes: { kind: string; tab: string; rows?: string[][] }[]): { key?: string; body: string } => {
    for (const c of changes) {
      if (c.kind !== "append" || c.tab !== "Log") continue;
      const key = c.rows?.[0]?.[6];
      const raw = c.rows?.[0]?.[7] ?? "";
      const body = raw ? (JSON.parse(raw) as { body?: string }).body ?? "" : "";
      return { key, body };
    }
    return { body: "" };
  };
  client.beforeWrite = async (changes) => {
    if (!arm) return;
    const found = keyOf(changes);
    if (!found.key || !keys.has(found.key)) return;
    const i = seq++;
    which.set(changes, i);
    bodies[i] = found.body;
    untilApplied[i] = new Promise<void>((resolve) => (markApplied[i] = resolve));
    const writeAllowed = new Promise<void>((resolve) => (releaseWriteFns[i] = resolve));
    const q = queues.get(found.key) ?? [];
    q.push(i);
    queues.set(found.key, q);
    arrived++;
    if (arrived === 2) resolveBoth();
    await writeAllowed;
  };
  client.afterWrite = async (changes) => {
    if (!arm) return;
    const i = which.get(changes);
    if (i === undefined) return;
    const readBackAllowed = new Promise<void>((resolve) => (releaseReadBackFns[i] = resolve));
    markApplied[i]();
    await readBackAllowed;
  };
  return {
    bothWaiting: () => Promise.race([
      bothWaiting,
      new Promise<void>((_, reject) => setTimeout(() => reject(new Error("writers did not reach the sheet write")), 2000)),
    ]),
    releaseWrite: (key: string) => {
      const q = queues.get(key);
      const i = q?.shift();
      if (i === undefined || !releaseWriteFns[i]) throw new Error(`no writer waiting for ${key}`);
      releaseWriteFns[i]();
      return { i, body: bodies[i] };
    },
    applied: (i: number) => untilApplied[i],
    releaseReadBack: (i: number) => releaseReadBackFns[i](),
    disarm: () => {
      arm = false;
    },
  };
}

describe("migration", () => {
  it("moves messages and their read state from a Sheet to another backend", async () => {
    const sheet = new Satchel(new SheetsAdapter(new FakeSheetsClient()));
    await sheet.init();
    await sheet.grant({ agent: "muse", read: ["message"], write: ["message"] });
    await sheet.grant({ agent: "dots", read: ["message"], write: ["message"] });
    const a = await sheet.sendMessage({ to: "dots", body: "First" }, { agent: "muse" });
    await sheet.sendMessage({ to: "*", body: "Second" }, { agent: "muse" });
    await sheet.markRead("dots", [a.record.id]);
    const target = new MemoryAdapter();
    await migrate(sheet.storage, target);
    expect(await exportFiles(target)).toEqual(await exportFiles(sheet.storage));
    expect((await new Satchel(target).inbox("dots")).map((m) => m.body)).toEqual(["Second"]);
  });

  it.skipIf(!pool)("moves a beginner's Google Sheet to Postgres with nothing lost", async () => {
    const sheet = new Satchel(new SheetsAdapter(new FakeSheetsClient()));
    await sheet.init();
    await sheet.grant({ agent: "grok", read: ["preference", "thread"], write: ["thread"] });
    await sheet.write({ type: "preference", title: "Vegetarian" }, { agent: USER });
    const t = await sheet.write({ type: "thread", title: "Japan trip", decided: ["Apr 3 to 12"], next: "Pick hotel" }, { agent: USER });
    if (t.status !== "written") throw new Error("not written");
    await sheet.write({ id: t.record.id, type: "thread", open: ["Hotel A or B"] }, { agent: "grok", ifVersion: 1 });

    const target = await freshPostgres();
    await migrate(sheet.storage, target);

    expect(await exportFiles(target)).toEqual(await exportFiles(sheet.storage));
    const pgSatchel = new Satchel(target);
    expect((await pgSatchel.list("grok")).map((r) => r.title).sort()).toEqual(["Japan trip", "Vegetarian"]);
    // Writing continues where the sheet left off.
    const next = await pgSatchel.write({ id: t.record.id, type: "thread", next: "Book hotel A" }, { agent: "grok", ifVersion: 2 });
    expect(next.status === "written" && next.record.version).toBe(3);
  });
});

describe("Markdown records", () => {
  it("survive bodies with blank lines and dashes", () => {
    const record = {
      id: "01J", type: "memory" as const, kind: "procedural" as const, title: "How I pack",
      body: "\nFirst line\n---\nlast line\n\n", version: 4, status: "preferred" as const,
      sensitivity: "normal" as const, source: { agent: "dots" },
      createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-02T00:00:00.000Z",
    };
    expect(markdownToRecord(recordToMarkdown(record))).toEqual(record);
  });

  it("round-trips citations and still reads a thread that has none", () => {
    const cited: ThreadRecord = {
      id: "01J", type: "thread", title: "Japan", body: "Notes", version: 2, status: "suggested",
      sensitivity: "normal", source: { agent: "user" }, createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-02T00:00:00.000Z", decided: ["Stay in a ryokan"], open: [], next: "Book",
      citations: { "Stay in a ryokan": ["01MEM"] },
    };
    expect(markdownToRecord(recordToMarkdown(cited))).toEqual(cited);
    const { citations: _drop, ...old } = cited;
    const read = markdownToRecord(recordToMarkdown(old));
    expect(read.type === "thread" && read.citations).toBeUndefined();
  });
});

describe("Advanced features (search, 3-way thread merge, log filters, ranked handoff)", () => {
  it("auto-merges disjoint thread edits & list appends, and still flags true scalar collisions", async () => {
    const s = new Satchel(new MemoryAdapter());
    await s.init();
    await s.grant({ agent: "muse", read: ["thread"], write: ["thread"] });
    await s.grant({ agent: "dots", read: ["thread"], write: ["thread"] });

    const created = await s.write(
      { type: "thread", title: "Groceries", decided: ["Whole Foods"], open: ["Bread"], next: "Check pantry" },
      { agent: USER },
    );
    if (created.status !== "written") throw new Error("expected written");

    // Muse appends "Milk" to open and updates next (v1 -> v2)
    const r1 = await s.write(
      { id: created.record.id, type: "thread", addOpen: ["Milk"], next: "Go at 5pm" },
      { agent: "muse", ifVersion: 1 },
    );
    expect(r1.status).toBe("written");

    // Dots was still on v1, appends "Eggs" to open and adds "Cash" to decided -> should auto-merge cleanly!
    const r2 = await s.write(
      { id: created.record.id, type: "thread", addOpen: ["Eggs"], addDecided: ["Cash"] },
      { agent: "dots", ifVersion: 1 },
    );
    expect(r2.status).toBe("written");
    if (r2.status === "written" && r2.record.type === "thread") {
      expect(r2.record.version).toBe(3);
      expect(r2.record.open).toEqual(["Bread", "Milk", "Eggs"]);
      expect(r2.record.decided).toEqual(["Whole Foods", "Cash"]);
      expect(r2.record.next).toBe("Go at 5pm");
    }

    // Both editing `next` to different values from v1 must still raise a true conflict
    const r3 = await s.write(
      { id: created.record.id, type: "thread", next: "Go at 7pm" },
      { agent: "dots", ifVersion: 1 },
    );
    expect(r3.status).toBe("conflict");
  });

  it("filters readLog by action and limit", async () => {
    const s = new Satchel(new MemoryAdapter());
    await s.init();
    await s.write({ type: "preference", title: "Hotel preference", body: "Prefer quiet boutique hotels near transit" }, { agent: USER });
    await s.write({ type: "memory", title: "Tokyo ramen spots", body: "Afuri and Fuunji in Shinjuku" }, { agent: USER });
    await s.write({ type: "memory", title: "Secret hotel code", body: "VIP hotel door code 9999", sensitivity: "private" }, { agent: USER });

    const logOnly = await s.storage.readLog({ action: "create", limit: 2 });
    expect(logOnly).toHaveLength(2);
  });
});
