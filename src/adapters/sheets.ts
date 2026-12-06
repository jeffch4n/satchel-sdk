import { createHash } from "node:crypto";
import { sheets as googleSheets, type sheets_v4 } from "@googleapis/sheets";
import {
  ChangeFeedUnavailableError,
  StoreNotEmptyError,
  type ChangeFeed,
  VersionConflictError,
  type LogFilter,
  type PutResult,
  type RecordWrite,
  type SearchHit,
  type SearchOptions,
  type StorageAdapter,
} from "../core/adapter.js";
import { keywordSearch } from "../core/recall.js";
import {
  RECORD_TYPES,
  isCurrent,
  type ContextRecord,
  type LogEvent,
  type Manifest,
  type MemoryKind,
  type RecordType,
  type Sensitivity,
  type Status,
} from "../core/types.js";

/** One change to a tab. Row indexes are 0-based and count data rows only (the header is row -1). */
export type RowWrite =
  | { kind: "append"; tab: string; rows: string[][] }
  | { kind: "update"; tab: string; index: number; row: string[] }
  | { kind: "delete"; tab: string; index: number };

/**
 * The spreadsheet operations Satchel needs, shaped so each one is a single
 * API request: Google counts quota per request, not per row or per tab.
 * `GoogleSheetsClient` implements it against the real API; tests use
 * `FakeSheetsClient`.
 */
export interface SheetsClient {
  /** Data rows of each named tab, all in one read. A tab that doesn't exist is left out of the result. */
  read(tabs: string[]): Promise<Map<string, string[][]>>;
  /** Add tabs with their header rows. */
  addTabs(tabs: { name: string; headers: string[] }[]): Promise<void>;
  /** Apply every change in one request, all or nothing. Deletes in one tab must come highest index first. */
  write(changes: RowWrite[]): Promise<void>;
  /** Optional: a Google Drive files.watch channel on this spreadsheet. */
  watch?(opts: { id: string; address: string; token: string; expiresAt: Date }): Promise<{ resourceId?: string; expiresAt?: string }>;
  /** Optional: stop a channel made by watch. */
  stopWatch?(id: string, resourceId: string): Promise<void>;
}

/** One tab per record type, plus the manifest and the change log. */
export const TABS = {
  manifest: "Manifest",
  preference: "Preferences",
  memory: "Memories",
  thread: "Threads",
  message: "Messages",
  log: "Log",
} as const;

const COMMON = [
  "id", "title", "body", "status", "sensitivity", "version",
  "source_agent", "source_url", "observed_at", "created_at", "updated_at",
];
/**
 * Appended after `row_hash` so older sheets, whose rows stop at the hash,
 * still line up. Empty cells mean the record is current.
 */
const LIFE = ["superseded_by", "forgotten_at", "forgotten_by", "supersedes"];
export const HEADERS: Record<keyof typeof TABS, string[]> = {
  manifest: ["key", "value"],
  preference: [...COMMON, "row_hash", ...LIFE],
  memory: [...COMMON, "kind", "row_hash", ...LIFE],
  thread: [...COMMON, "decided", "still_open", "next_step", "assignee", "row_hash", ...LIFE],
  // woken_at is machine state, after the history columns, and not in the row hash.
  message: [...COMMON, "to", "reply_to", "thread_id", "expires_at", "read_by", "row_hash", ...LIFE, "woken_at"],
  log: ["at", "action", "record_id", "record_type", "agent", "version", "idempotency_key", "record_json"],
};

const HASH_COL: Record<RecordType, number> = { preference: 11, memory: 12, thread: 15, message: 16 };

/** Content hash of human-editable fields so manual Sheet edits aren't silently overwritten. */
function rowHash(r: ContextRecord): string {
  const parts = [r.title, r.body, r.status, r.sensitivity];
  if (r.type === "memory") parts.push(r.kind);
  if (r.type === "thread") parts.push(decidedCell(r), joinLines(r.open), r.next, r.assignee ?? "");
  if (r.type === "message") parts.push(r.to, r.replyTo ?? "", r.threadId ?? "", r.expiresAt, joinLines(r.readBy));
  // Only when set, so a row written before these columns existed still matches.
  if (r.supersededBy || r.forgottenAt || r.forgottenBy || r.supersedes?.length) {
    parts.push(r.supersededBy ?? "", r.forgottenAt ?? "", r.forgottenBy ?? "", joinLines(r.supersedes ?? []));
  }
  return createHash("sha256").update(parts.join("\0")).digest("base64url").slice(0, 12);
}

// List items are one per line in a cell, so people can read and edit them.
const joinLines = (items: string[]) => items.join("\n");
const splitLines = (cell: string) => (cell ? cell.split("\n").filter((s) => s.trim()) : []);

/**
 * Citations live on the decided line (`text [[src:id,id]]`) so a sheet made
 * before citations existed keeps the same columns and the same row hash when
 * nothing is cited. A line without the marker is a plain decided item.
 */
const SOURCE_MARK = /^(.*) \[\[src:([A-Za-z0-9_-]{1,80}(?:,[A-Za-z0-9_-]{1,80})*)\]\]$/;

function decidedCell(r: { decided: string[]; citations?: Record<string, string[]> }): string {
  return r.decided
    .map((text) => {
      const ids = r.citations?.[text];
      return ids?.length ? `${text} [[src:${ids.join(",")}]]` : text;
    })
    .join("\n");
}

function parseDecidedCell(cell: string): { decided: string[]; citations?: Record<string, string[]> } {
  const decided: string[] = [];
  const citations: Record<string, string[]> = {};
  for (const line of splitLines(cell)) {
    const mark = SOURCE_MARK.exec(line);
    if (!mark?.[1]) {
      decided.push(line);
      continue;
    }
    const ids = [...new Set(mark[2].split(","))];
    decided.push(mark[1]);
    citations[mark[1]] = ids;
  }
  return Object.keys(citations).length ? { decided, citations } : { decided };
}

function recordToRow(r: ContextRecord): string[] {
  const row = [
    r.id, r.title, r.body, r.status, r.sensitivity, String(r.version),
    r.source.agent, r.source.url ?? "", r.observedAt ?? "", r.createdAt, r.updatedAt,
  ];
  if (r.type === "memory") row.push(r.kind);
  if (r.type === "thread") row.push(decidedCell(r), joinLines(r.open), r.next, r.assignee ?? "");
  if (r.type === "message") row.push(r.to, r.replyTo ?? "", r.threadId ?? "", r.expiresAt, joinLines(r.readBy));
  row.push(rowHash(r));
  row.push(r.supersededBy ?? "", r.forgottenAt ?? "", r.forgottenBy ?? "", joinLines(r.supersedes ?? []));
  if (r.type === "message") row.push(r.wokenAt ?? "");
  return row;
}

/** Read the columns that follow the hash. Missing cells (older rows) mean current. */
function applyLife(type: RecordType, row: string[], record: ContextRecord): ContextRecord {
  const i = HASH_COL[type] + 1;
  const supersededBy = row[i] ?? "";
  const forgottenAt = row[i + 1] ?? "";
  const forgottenBy = row[i + 2] ?? "";
  const supersedes = splitLines(row[i + 3] ?? "");
  if (supersededBy) record.supersededBy = supersededBy;
  if (forgottenAt) record.forgottenAt = forgottenAt;
  if (forgottenBy) record.forgottenBy = forgottenBy;
  if (supersedes.length) record.supersedes = supersedes;
  return record;
}

function rowToRecord(type: RecordType, row: string[]): ContextRecord {
  const cell = (i: number) => row[i] ?? "";
  const base = {
    id: cell(0),
    title: cell(1),
    body: cell(2),
    status: (cell(3) || "suggested") as Status,
    sensitivity: (cell(4) || "normal") as Sensitivity,
    version: Number(cell(5)) || 1,
    source: cell(7) ? { agent: cell(6), url: cell(7) } : { agent: cell(6) },
    createdAt: cell(9),
    updatedAt: cell(10),
  };
  if (cell(8)) Object.assign(base, { observedAt: cell(8) });
  switch (type) {
    case "preference":
      return applyLife(type, row, { ...base, type });
    case "memory":
      return applyLife(type, row, { ...base, type, kind: (cell(11) || "semantic") as MemoryKind });
    case "thread": {
      const parsed = parseDecidedCell(cell(11));
      const t = {
        ...base,
        type,
        decided: parsed.decided,
        open: splitLines(cell(12)),
        next: cell(13),
        ...(parsed.citations ? { citations: parsed.citations } : {}),
        ...(cell(14) ? { assignee: cell(14) } : {}),
      };
      return applyLife(type, row, t);
    }
    case "message": {
      const m = { ...base, type, to: cell(11), expiresAt: cell(14), readBy: splitLines(cell(15)) };
      const woken = cell(HASH_COL.message + 1 + LIFE.length);
      return applyLife(type, row, {
        ...m,
        ...(cell(12) ? { replyTo: cell(12) } : {}),
        ...(cell(13) ? { threadId: cell(13) } : {}),
        ...(woken ? { wokenAt: woken } : {}),
      });
    }
  }
}

const eventToRow = (e: LogEvent): string[] => [
  e.at, e.action, e.recordId, e.recordType, e.agent, String(e.version), e.idempotencyKey,
  e.record ? JSON.stringify(e.record) : "",
];

function rowToEvent(row: string[]): LogEvent {
  const e: LogEvent = {
    at: row[0],
    action: row[1] as LogEvent["action"],
    recordId: row[2],
    recordType: row[3] as RecordType,
    agent: row[4],
    version: Number(row[5]),
    idempotencyKey: row[6],
  };
  if (row[7]) e.record = JSON.parse(row[7]);
  return e;
}

const RECORD_TABS: string[] = RECORD_TYPES.map((t) => TABS[t]);
const headersOf = (tab: string): string[] =>
  HEADERS[(Object.keys(TABS) as (keyof typeof TABS)[]).find((k) => TABS[k] === tab)!];

export interface SheetsAdapterOptions {
  /**
   * Keep what was read for the life of this adapter, and keep it up to date
   * with this adapter's own writes. Turn on only when the adapter lives for
   * one request, as the server does: it then reads the sheet once per
   * request. Off, each call reads the sheet afresh (still in one request).
   */
  cache?: boolean;
}

/**
 * Google Sheets adapter for beginners: one spreadsheet in the user's own
 * Drive, a tab per record type, one row per record. People can read and edit
 * it by hand.
 *
 * Quota: Google allows about 60 reads and 60 writes a minute per user. Every
 * call here costs at most one read (all record tabs at once, plus the log when
 * a write needs it) and one write (the record and its log row together).
 *
 * Limitation: the Sheets API has no transactions, so the version check and
 * the write are two calls. Two agents writing the same record in the same
 * second could both succeed; the log still records both. Postgres has no
 * such gap.
 */
export class SheetsAdapter implements StorageAdapter {
  readonly kind = "google-sheets";
  /** Manifest and record tabs, as last read or written. */
  private tabs?: Map<string, string[][]>;
  private log?: string[][];
  private loading?: Promise<void>;
  private batchQueue?: RowWrite[];

  constructor(
    private readonly client: SheetsClient,
    private readonly opts: SheetsAdapterOptions = {},
  ) {}

  /** Drive tells Satchel when the spreadsheet changes, if the client can watch it. */
  get changeFeed(): ChangeFeed | undefined {
    const client = this.client;
    if (!client.watch || !client.stopWatch) return undefined;
    return {
      kind: "drive",
      start: (opts) => client.watch!(opts),
      stop: async (w) => {
        if (w.resourceId) await client.stopWatch!(w.id, w.resourceId);
      },
    };
  }

  async init(): Promise<void> {
    this.begin();
    const all = Object.values(TABS) as string[];
    const found = await this.client.read(all);
    const missing = all.filter((t) => !found.has(t));
    if (missing.length) await this.client.addTabs(missing.map((name) => ({ name, headers: headersOf(name) })));
    for (const t of missing) found.set(t, []);
    this.log = found.get(TABS.log)!;
    found.delete(TABS.log);
    this.tabs = found;
  }

  async getManifest(): Promise<Manifest | null> {
    this.begin();
    const row = (await this.records()).get(TABS.manifest)!.find((r) => r[0] === "manifest");
    return row ? JSON.parse(row[1]) : null;
  }

  async setManifest(manifest: Manifest): Promise<void> {
    this.begin();
    const rows = (await this.records()).get(TABS.manifest)!;
    const index = rows.findIndex((r) => r[0] === "manifest");
    const existing: Manifest | null = index >= 0 ? JSON.parse(rows[index][1]) : null;
    if (existing && manifest.manifestVersion !== undefined && (existing.manifestVersion ?? 0) !== manifest.manifestVersion) {
      throw new VersionConflictError("manifest", manifest.manifestVersion, null);
    }
    const next: Manifest = { ...manifest, manifestVersion: existing ? (existing.manifestVersion ?? 0) + 1 : (manifest.manifestVersion ?? 1) };
    const row = ["manifest", JSON.stringify(next)];
    await this.commit([index < 0 ? { kind: "append", tab: TABS.manifest, rows: [row] } : { kind: "update", tab: TABS.manifest, index, row }]);
  }

  async list(type?: RecordType): Promise<ContextRecord[]> {
    this.begin();
    const tabs = await this.records();
    const types: readonly RecordType[] = type ? [type] : RECORD_TYPES;
    const out: ContextRecord[] = [];
    for (const t of types) {
      for (const row of tabs.get(TABS[t])!) {
        if (row[0]) out.push(rowToRecord(t, row));
      }
    }
    return out.sort((a, b) => a.id.localeCompare(b.id));
  }

  /**
   * Keyword match over the rows already read. Sheets has no full-text index;
   * one read of the record tabs is the same cost as list().
   */
  async search(query: string, opts: SearchOptions): Promise<SearchHit[]> {
    return keywordSearch((await this.list()).filter(isCurrent), query, opts);
  }

  async get(id: string): Promise<ContextRecord | null> {
    this.begin();
    return (await this.find(id))?.record ?? null;
  }

  async put(record: ContextRecord, ifVersion: number, event: LogEvent): Promise<PutResult> {
    const { replayed } = await this.apply([{ record, ifVersion, event }]);
    if (replayed) return { record: (await this.find(record.id))?.record ?? record, replayed: true };
    return { record, replayed: false };
  }

  async apply(writes: RecordWrite[]): Promise<{ replayed: boolean }> {
    this.begin();
    if (!writes.length) return { replayed: false };
    await this.load(true, true);
    if (this.seen(writes[0].event.idempotencyKey)) return { replayed: true };
    const changes: RowWrite[] = [];
    for (const w of writes) {
      const found = await this.find(w.record.id);
      if (found?.handEdited) throw new VersionConflictError(w.record.id, w.ifVersion, found.record);
      if ((found?.record.version ?? 0) !== w.ifVersion || (found && found.record.type !== w.record.type)) {
        throw new VersionConflictError(w.record.id, w.ifVersion, found?.record ?? null);
      }
      const tab = TABS[w.record.type];
      const row = recordToRow(w.record);
      changes.push(found ? { kind: "update", tab, index: found.index, row } : { kind: "append", tab, rows: [row] });
    }
    changes.push({ kind: "append", tab: TABS.log, rows: writes.map((w) => eventToRow(w.event)) });
    await this.commit(changes);
    return { replayed: false };
  }

  async remove(id: string, ifVersion: number, event: LogEvent): Promise<{ replayed: boolean }> {
    this.begin();
    await this.load(true, true);
    if (this.seen(event.idempotencyKey)) return { replayed: true };
    const found = await this.find(id);
    if (!found || found.record.version !== ifVersion) {
      throw new VersionConflictError(id, ifVersion, found?.record ?? null);
    }
    await this.commit([
      { kind: "delete", tab: TABS[found.record.type], index: found.index },
      { kind: "append", tab: TABS.log, rows: [eventToRow(event)] },
    ]);
    return { replayed: false };
  }

  async appendLog(event: LogEvent): Promise<void> {
    this.begin();
    await this.load(false, true);
    if (!this.seen(event.idempotencyKey)) {
      await this.commit([{ kind: "append", tab: TABS.log, rows: [eventToRow(event)] }]);
    }
  }

  async readLog(filter?: LogFilter): Promise<LogEvent[]> {
    this.begin();
    await this.load(false, true);
    let events = this.log!.filter((r) => r[0]).map(rowToEvent);
    if (filter?.recordId) events = events.filter((e) => e.recordId === filter.recordId);
    if (filter?.action) events = events.filter((e) => e.action === filter.action);
    if (filter?.since) events = events.filter((e) => e.at >= filter.since!);
    if (filter?.limit && events.length > filter.limit) events = events.slice(-filter.limit);
    return events;
  }

  async importAll(records: ContextRecord[], log: LogEvent[]): Promise<void> {
    this.begin();
    await this.load(true, true);
    if ((await this.list()).length > 0) throw new StoreNotEmptyError(this.kind);
    const changes: RowWrite[] = [];
    for (const t of RECORD_TYPES) {
      const rows = records.filter((r) => r.type === t).map(recordToRow);
      if (rows.length) changes.push({ kind: "append", tab: TABS[t], rows });
    }
    if (log.length) changes.push({ kind: "append", tab: TABS.log, rows: log.map(eventToRow) });
    if (changes.length) await this.commit(changes);
  }

  /**
   * Buffer multiple writes (such as markRead across many messages) into a single
   * Sheets API batchUpdate request.
   */
  async runBatch<T>(fn: () => Promise<T>): Promise<T> {
    if (this.batchQueue) return fn();
    this.batchQueue = [];
    try {
      const result = await fn();
      const pending = this.batchQueue;
      this.batchQueue = undefined;
      if (pending.length) {
        try {
          await this.client.write(pending);
        } catch (err) {
          this.tabs = undefined;
          this.log = undefined;
          throw err;
        }
      }
      return result;
    } catch (err) {
      this.batchQueue = undefined;
      this.tabs = undefined;
      this.log = undefined;
      throw err;
    }
  }

  /** Drop the request cache so the next call re-reads the sheet (used on conflict retries). */
  invalidateCache(): void {
    this.tabs = undefined;
    this.log = undefined;
  }

  /** Without the request cache, every call starts from a fresh read. */
  private begin(): void {
    if (!this.opts.cache && !this.batchQueue) {
      this.tabs = undefined;
      this.log = undefined;
    }
  }

  private async records(): Promise<Map<string, string[][]>> {
    await this.load(true, false);
    return this.tabs!;
  }

  /**
   * Read what's not loaded yet, in one request: the manifest and record tabs,
   * and the log when asked. A sheet made before a record type existed (such
   * as Messages) gets the tab added the first time it is read, so older
   * Satchels keep working without a manual upgrade.
   */
  private async load(records: boolean, log: boolean): Promise<void> {
    // Tools look things up in parallel; let them share one read.
    while (this.loading) await this.loading;
    const done = this.read(records, log);
    this.loading = done.finally(() => (this.loading = undefined));
    await this.loading;
  }

  private async read(records: boolean, log: boolean): Promise<void> {
    const wanted = [
      ...(records && !this.tabs ? [TABS.manifest, ...RECORD_TABS] : []),
      ...(log && !this.log ? [TABS.log] : []),
    ];
    if (!wanted.length) return;
    const found = await this.client.read(wanted);
    const missing = wanted.filter((t) => !found.has(t));
    // Only upgrade a sheet that is already a Satchel (it has a Manifest tab).
    const isSatchel = found.has(TABS.manifest) || (!wanted.includes(TABS.manifest) && !!this.tabs);
    if (missing.length && isSatchel && missing.some((t) => t !== TABS.manifest)) {
      const add = missing.filter((t) => t !== TABS.manifest);
      await this.client.addTabs(add.map((name) => ({ name, headers: headersOf(name) })));
    }
    for (const t of missing) found.set(t, []);
    if (wanted.includes(TABS.log)) this.log = found.get(TABS.log)!;
    found.delete(TABS.log);
    if (wanted.includes(TABS.manifest)) this.tabs = found;
  }

  /**
   * Write, then mirror the change into what this adapter has loaded.
   * A record-tab write also refreshes that tab's header, in the same request,
   * so a sheet made before the history columns existed grows them on the next edit.
   */
  private async commit(changes: RowWrite[]): Promise<void> {
    const all = this.withHeaders(changes);
    if (this.batchQueue) {
      this.batchQueue.push(...all);
    } else {
      try {
        await this.client.write(all);
      } catch (err) {
        this.tabs = undefined;
        this.log = undefined;
        throw err;
      }
    }
    for (const c of all) {
      const rows = c.tab === TABS.log ? this.log : this.tabs?.get(c.tab);
      if (!rows) continue;
      if (c.kind === "append") rows.push(...c.rows.map((r) => [...r]));
      else if (c.kind === "update") {
        if (c.index < 0) continue; // header row; the data cache starts under it
        rows[c.index] = [...c.row];
      } else rows.splice(c.index, 1);
    }
  }

  /** Header refresh for each record tab this batch edits, once. Index -1 is the header row. */
  private withHeaders(changes: RowWrite[]): RowWrite[] {
    const queued = this.batchQueue ?? [];
    const seen = new Set(
      [...queued, ...changes].filter((c) => c.kind === "update" && c.index < 0).map((c) => c.tab),
    );
    const headers: RowWrite[] = [];
    for (const c of changes) {
      if (c.tab === TABS.log || c.tab === TABS.manifest || seen.has(c.tab)) continue;
      if (c.kind === "append" || c.kind === "update" || c.kind === "delete") {
        seen.add(c.tab);
        headers.push({ kind: "update", tab: c.tab, index: -1, row: [...headersOf(c.tab)] });
      }
    }
    return [...headers, ...changes];
  }

  private async find(id: string): Promise<{ record: ContextRecord; index: number; handEdited: boolean } | null> {
    const tabs = await this.records();
    for (const t of RECORD_TYPES) {
      const rows = tabs.get(TABS[t])!;
      const index = rows.findIndex((r) => r[0] === id);
      if (index >= 0) {
        const record = rowToRecord(t, rows[index]);
        const storedHash = rows[index][HASH_COL[t]] ?? "";
        const handEdited = Boolean(storedHash && storedHash !== rowHash(record));
        return { record, index, handEdited };
      }
    }
    return null;
  }

  private seen(key: string): boolean {
    return this.log!.some((r) => r[6] === key);
  }
}

/** Raised when Google keeps refusing for quota after a few retries. */
export class StorageBusyError extends Error {
  constructor(readonly retryAfterSeconds: number, cause?: unknown) {
    super(
      "Google Sheets is rate limiting this Satchel right now (too many requests a minute). " +
        `Try again in about ${retryAfterSeconds} seconds.`,
    );
    this.name = "StorageBusyError";
    if (cause) Object.assign(this, { cause });
  }
}

const statusOf = (err: unknown): number | undefined => {
  const e = err as { status?: unknown; code?: unknown; response?: { status?: unknown } };
  for (const v of [e?.response?.status, e?.status, e?.code]) {
    const n = Number(v);
    if (Number.isInteger(n) && n >= 100 && n < 600) return n;
  }
  return undefined;
};

export interface RetryOptions {
  /** Retries after the first try. */
  retries?: number;
  /** First wait in ms; doubles each time, plus jitter. */
  baseMs?: number;
  /** Also retry 5xx errors. Only safe for reads: a write may have landed. */
  retryServerErrors?: boolean;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Run a Google API call, retrying 429 (and, for reads, 5xx) with exponential
 * backoff and jitter. The waits stay short (under about 8 seconds in all) so a
 * serverless request finishes; if Google still refuses, StorageBusyError.
 */
export async function withRetry<T>(fn: () => Promise<T>, opts: RetryOptions = {}): Promise<T> {
  const retries = opts.retries ?? 3;
  const base = opts.baseMs ?? 1000;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const status = statusOf(err);
      const retryable = status === 429 || (opts.retryServerErrors && status !== undefined && status >= 500);
      if (!retryable) throw err;
      if (attempt >= retries) throw status === 429 ? new StorageBusyError(60, err) : err;
      await sleep(base * 2 ** attempt + Math.floor(Math.random() * base));
    }
  }
}

type Cell = sheets_v4.Schema$CellData;
const cellText = (c: Cell | undefined): string => {
  const v = c?.effectiveValue;
  if (!v) return "";
  if (v.stringValue !== undefined && v.stringValue !== null) return v.stringValue;
  if (v.numberValue !== undefined && v.numberValue !== null) return String(v.numberValue);
  if (v.boolValue !== undefined && v.boolValue !== null) return String(v.boolValue);
  return "";
};
const toCells = (row: string[]): sheets_v4.Schema$RowData => ({
  values: row.map((v) => ({ userEnteredValue: { stringValue: v } })),
});

/**
 * SheetsClient over the real Google Sheets API. `auth` is any googleapis auth
 * client (OAuth2 for a signed-in user). Request only the `drive.file` scope:
 * the app then sees the one spreadsheet it created and nothing else in Drive.
 *
 * Every method is one API request (two for addTabs), retried on 429.
 */
export class GoogleSheetsClient implements SheetsClient {
  private readonly api: sheets_v4.Sheets;
  private sheetIds = new Map<string, number>();

  constructor(
    private readonly auth: sheets_v4.Options["auth"],
    private readonly spreadsheetId: string,
    private readonly retry: RetryOptions = {},
  ) {
    this.api = googleSheets({ version: "v4", auth });
  }

  /** A Drive call with the same Google sign-in the Sheets calls use. */
  private async drive<T>(path: string, data: unknown): Promise<T> {
    const client = this.auth as { request?: (o: { url: string; method: string; data: unknown }) => Promise<{ data: T }> };
    if (typeof client?.request !== "function") throw new ChangeFeedUnavailableError("This Google sign-in can't call Drive");
    const res = await withRetry(() => client.request!({ url: `https://www.googleapis.com/drive/v3/${path}`, method: "POST", data }), {
      retryServerErrors: true,
      ...this.retry,
    });
    return res.data;
  }

  /**
   * Ask Drive to POST to `address` when this spreadsheet changes (files.watch).
   * Drive ends a file channel after a day at most; Satchel renews it.
   */
  async watch(opts: { id: string; address: string; token: string; expiresAt: Date }): Promise<{ resourceId?: string; expiresAt?: string }> {
    let res: { resourceId?: string; expiration?: string };
    try {
      res = await this.drive(`files/${encodeURIComponent(this.spreadsheetId)}/watch?supportsAllDrives=true`, {
        id: opts.id,
        type: "web_hook",
        address: opts.address,
        token: opts.token,
        expiration: String(opts.expiresAt.getTime()),
      });
    } catch (err) {
      // Drive API off in the Google Cloud project, the sign-in lacks access to this file, or Google
      // won't call this address. Don't retry each request; Satchel tries again a day later.
      const status = statusOf(err);
      if (status && status >= 400 && status < 500 && status !== 429) throw new ChangeFeedUnavailableError(`Google Drive refused the change notification: ${(err as Error).message}`.slice(0, 300));
      throw err;
    }
    const expiration = Number(res.expiration);
    return { resourceId: res.resourceId, expiresAt: Number.isFinite(expiration) && expiration > 0 ? new Date(expiration).toISOString() : opts.expiresAt.toISOString() };
  }

  async stopWatch(id: string, resourceId: string): Promise<void> {
    try {
      await this.drive("channels/stop", { id, resourceId });
    } catch (err) {
      if (statusOf(err) !== 404) throw err; // already gone
    }
  }

  /** Create the user's Satchel spreadsheet with all tabs and headers. Returns its id. */
  static async create(auth: sheets_v4.Options["auth"], title = "Satchel"): Promise<string> {
    const api = googleSheets({ version: "v4", auth });
    const keys = Object.keys(TABS) as (keyof typeof TABS)[];
    const res = await withRetry(() =>
      api.spreadsheets.create({
        requestBody: {
          properties: { title },
          sheets: keys.map((k) => ({
            properties: { title: TABS[k], gridProperties: { frozenRowCount: 1 } },
            data: [{ rowData: [{ values: HEADERS[k].map((h) => ({ userEnteredValue: { stringValue: h } })) }] }],
          })),
        },
      }),
    );
    return res.data.spreadsheetId!;
  }

  /**
   * One spreadsheets.get with a range per tab returns the rows and the tab
   * ids together. If a tab is missing, Google refuses the whole request, so
   * look up which tabs exist and ask again for just those.
   */
  async read(tabs: string[]): Promise<Map<string, string[][]>> {
    try {
      return await this.readExisting(tabs);
    } catch (err) {
      if (statusOf(err) !== 400) throw err;
      const existing = await this.titles();
      const present = tabs.filter((t) => existing.has(t));
      return present.length ? this.readExisting(present) : new Map();
    }
  }

  private async readExisting(tabs: string[]): Promise<Map<string, string[][]>> {
    const res = await withRetry(
      () =>
        this.api.spreadsheets.get({
          spreadsheetId: this.spreadsheetId,
          ranges: tabs.map((t) => `'${t}'!A2:Z`),
          includeGridData: true,
          fields: "sheets(properties(sheetId,title),data(rowData(values(effectiveValue))))",
        }),
      { retryServerErrors: true, ...this.retry },
    );
    const out = new Map<string, string[][]>();
    for (const s of res.data.sheets ?? []) {
      const title = s.properties!.title!;
      this.sheetIds.set(title, s.properties!.sheetId!);
      const rows = (s.data?.[0]?.rowData ?? []).map((r) => (r.values ?? []).map(cellText));
      // Google omits trailing empty cells; drop trailing empty rows too, as values.get did.
      while (rows.length && rows[rows.length - 1].every((c) => c === "")) rows.pop();
      out.set(title, rows);
    }
    return out;
  }

  private async titles(): Promise<Set<string>> {
    const res = await withRetry(
      () => this.api.spreadsheets.get({ spreadsheetId: this.spreadsheetId, fields: "sheets.properties(sheetId,title)" }),
      { retryServerErrors: true, ...this.retry },
    );
    this.sheetIds.clear();
    for (const s of res.data.sheets ?? []) this.sheetIds.set(s.properties!.title!, s.properties!.sheetId!);
    return new Set(this.sheetIds.keys());
  }

  async addTabs(tabs: { name: string; headers: string[] }[]): Promise<void> {
    if (!tabs.length) return;
    const res = await withRetry(
      () =>
        this.api.spreadsheets.batchUpdate({
          spreadsheetId: this.spreadsheetId,
          requestBody: {
            requests: tabs.map((t) => ({ addSheet: { properties: { title: t.name, gridProperties: { frozenRowCount: 1 } } } })),
          },
        }),
      this.retry,
    );
    (res.data.replies ?? []).forEach((r, i) => {
      const id = r.addSheet?.properties?.sheetId;
      if (id !== undefined && id !== null) this.sheetIds.set(tabs[i].name, id);
    });
    await withRetry(
      () =>
        this.api.spreadsheets.values.batchUpdate({
          spreadsheetId: this.spreadsheetId,
          requestBody: {
            valueInputOption: "RAW",
            data: tabs.map((t) => ({ range: `'${t.name}'!A1`, values: [t.headers] })),
          },
        }),
      this.retry,
    );
  }

  /**
   * All changes in one spreadsheets.batchUpdate, which Google applies
   * atomically: a record and its log row land together or not at all.
   * Values are written as plain strings (like valueInputOption RAW).
   */
  async write(changes: RowWrite[]): Promise<void> {
    if (!changes.length) return;
    if (changes.some((c) => !this.sheetIds.has(c.tab))) await this.titles();
    const sheetId = (tab: string) => {
      const id = this.sheetIds.get(tab);
      if (id === undefined) throw new Error(`No tab ${tab}`);
      return id;
    };
    const requests: sheets_v4.Schema$Request[] = changes.map((c) => {
      switch (c.kind) {
        case "append":
          return { appendCells: { sheetId: sheetId(c.tab), rows: c.rows.map(toCells), fields: "userEnteredValue" } };
        case "update":
          return {
            updateCells: {
              start: { sheetId: sheetId(c.tab), rowIndex: c.index + 1, columnIndex: 0 },
              rows: [toCells(c.row)],
              fields: "userEnteredValue",
            },
          };
        case "delete":
          return {
            deleteDimension: {
              range: { sheetId: sheetId(c.tab), dimension: "ROWS", startIndex: c.index + 1, endIndex: c.index + 2 },
            },
          };
      }
    });
    await withRetry(
      () => this.api.spreadsheets.batchUpdate({ spreadsheetId: this.spreadsheetId, requestBody: { requests } }),
      this.retry,
    );
  }
}

/** In-memory SheetsClient for tests and local development. Counts API-shaped calls. */
export class FakeSheetsClient implements SheetsClient {
  readonly data = new Map<string, string[][]>();
  readonly calls = { read: 0, write: 0, addTabs: 0 };
  /** Live Drive channels, by id. */
  readonly channels = new Map<string, { address: string; token: string; expiresAt: string; resourceId: string }>();

  async watch(opts: { id: string; address: string; token: string; expiresAt: Date }) {
    const channel = { address: opts.address, token: opts.token, expiresAt: opts.expiresAt.toISOString(), resourceId: "res-fake" };
    this.channels.set(opts.id, channel);
    return { resourceId: channel.resourceId, expiresAt: channel.expiresAt };
  }
  async stopWatch(id: string): Promise<void> {
    this.channels.delete(id);
  }

  async read(tabs: string[]): Promise<Map<string, string[][]>> {
    this.calls.read++;
    const out = new Map<string, string[][]>();
    for (const t of tabs) {
      const rows = this.data.get(t);
      if (rows) out.set(t, rows.slice(1).map((r) => [...r]));
    }
    return out;
  }
  async addTabs(tabs: { name: string; headers: string[] }[]): Promise<void> {
    this.calls.addTabs++;
    for (const t of tabs) this.data.set(t.name, [[...t.headers]]);
  }
  async write(changes: RowWrite[]): Promise<void> {
    this.calls.write++;
    for (const c of changes) if (!this.data.has(c.tab)) throw new Error(`No tab ${c.tab}`);
    for (const c of changes) {
      const t = this.data.get(c.tab)!;
      if (c.kind === "append") t.push(...c.rows.map((r) => [...r]));
      else if (c.kind === "update") t[c.index + 1] = [...c.row];
      else t.splice(c.index + 1, 1);
    }
  }
}
