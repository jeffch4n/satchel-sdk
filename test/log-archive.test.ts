/**
 * The Sheets Log is read on every write, so old rows move to the "Log archive"
 * tab. History (readLog) still sees everything; writes only read the Log.
 */
import { describe, expect, it } from "vitest";
import { FakeSheetsClient, LOG_ARCHIVE_AT, LOG_ARCHIVE_TAB, Satchel, SheetsAdapter, USER, type LogEvent } from "../src/index.js";

const DAY = 24 * 60 * 60 * 1000;

function event(i: number, at: Date): LogEvent {
  return {
    at: at.toISOString(),
    action: "create",
    recordId: `rec_${String(i).padStart(5, "0")}`,
    recordType: "memory",
    agent: USER,
    version: 1,
    idempotencyKey: `key-${i}`,
  };
}

/** A sheet whose Log has `old` rows from 30 days ago and `recent` rows from today. */
async function sheetWith(old: number, recent: number) {
  const sheet = new FakeSheetsClient();
  const setup = new SheetsAdapter(sheet);
  await new Satchel(setup).init();
  const now = Date.now();
  const events = [
    ...Array.from({ length: old }, (_, i) => event(i, new Date(now - 30 * DAY + i))),
    ...Array.from({ length: recent }, (_, i) => event(old + i, new Date(now - 60_000 + i))),
  ];
  await new SheetsAdapter(sheet).importAll([], events);
  return { sheet, events };
}

const rows = (sheet: FakeSheetsClient, tab: string) => (sheet.data.get(tab)?.length ?? 1) - 1;

describe("Log archive", () => {
  it("moves week-old rows out of the Log once it passes the limit, and history still has them all", async () => {
    const { sheet, events } = await sheetWith(LOG_ARCHIVE_AT, 50);
    const satchel = new Satchel(new SheetsAdapter(sheet, { cache: true }));
    const written = await satchel.write({ type: "memory", title: "new" }, { agent: USER, idempotencyKey: "fresh" });
    expect(written.status).toBe("written");

    // 1,051 rows: the oldest 851 move, and the Log keeps its newest 200.
    expect(rows(sheet, LOG_ARCHIVE_TAB)).toBe(851);
    expect(rows(sheet, "Log")).toBe(200);

    const history = await new SheetsAdapter(sheet).readLog();
    expect(history.map((e) => e.idempotencyKey)).toEqual([...events.map((e) => e.idempotencyKey), "fresh"]);
  });

  it("keeps rows from the last week and the newest 200 rows in the Log", async () => {
    const { sheet } = await sheetWith(150, LOG_ARCHIVE_AT);
    await new Satchel(new SheetsAdapter(sheet, { cache: true })).write({ type: "memory", title: "x" }, { agent: USER });
    expect(rows(sheet, LOG_ARCHIVE_TAB)).toBe(150);
    expect(rows(sheet, "Log")).toBe(LOG_ARCHIVE_AT + 1);

    const { sheet: small } = await sheetWith(LOG_ARCHIVE_AT + 50, 0);
    await new Satchel(new SheetsAdapter(small, { cache: true })).write({ type: "memory", title: "x" }, { agent: USER });
    expect(rows(small, "Log")).toBe(200);
  });

  it("doesn't touch a Log under the limit", async () => {
    const { sheet } = await sheetWith(500, 0);
    const before = sheet.calls.write;
    await new Satchel(new SheetsAdapter(sheet, { cache: true })).write({ type: "memory", title: "x" }, { agent: USER });
    expect(sheet.calls.write - before).toBe(1);
    expect(rows(sheet, "Log")).toBe(501);
  });

  it("still recognizes a retry of a recent write after archiving", async () => {
    const { sheet } = await sheetWith(LOG_ARCHIVE_AT, 0);
    const satchel = new Satchel(new SheetsAdapter(sheet));
    const first = await satchel.write({ type: "memory", title: "once" }, { agent: USER, idempotencyKey: "retry-me" });
    expect(rows(sheet, LOG_ARCHIVE_TAB)).toBeGreaterThan(0);
    const again = await new Satchel(new SheetsAdapter(sheet)).write({ type: "memory", title: "once" }, { agent: USER, idempotencyKey: "retry-me" });
    expect(again.status).toBe("replayed");
    expect(again.status === "replayed" && first.status === "written" && again.record.id === first.record.id).toBe(true);
  });

  it("two writers racing past the limit archive the rows once and lose nothing", async () => {
    const { sheet, events } = await sheetWith(LOG_ARCHIVE_AT, 0);
    const a = new Satchel(new SheetsAdapter(sheet, { cache: true }));
    const b = new Satchel(new SheetsAdapter(sheet, { cache: true }));
    await Promise.all([
      a.write({ type: "memory", title: "a" }, { agent: USER, idempotencyKey: "a" }),
      b.write({ type: "memory", title: "b" }, { agent: USER, idempotencyKey: "b" }),
    ]);
    const keys = (await new SheetsAdapter(sheet).readLog()).map((e) => e.idempotencyKey);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys.sort()).toEqual([...events.map((e) => e.idempotencyKey), "a", "b"].sort());
  });

  it("reads only the Log when a history filter starts inside it", async () => {
    const { sheet } = await sheetWith(LOG_ARCHIVE_AT, 10);
    const adapter = new SheetsAdapter(sheet, { cache: true });
    await new Satchel(adapter).write({ type: "memory", title: "x" }, { agent: USER });
    const reads = sheet.calls.read;
    const recent = await adapter.readLog({ since: new Date(Date.now() - DAY).toISOString() });
    expect(recent).toHaveLength(11);
    expect(sheet.calls.read).toBe(reads);
  });
});
