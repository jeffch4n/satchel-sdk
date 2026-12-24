import { createHash, randomBytes } from "node:crypto";
import type { sheets_v4 } from "@googleapis/sheets";

/**
 * The Google API library takes a noticeable share of a cold start, and a
 * request that never touches a sheet (MCP initialize, tools/list) doesn't
 * need it. Load it on first use.
 */
let googleLib: Promise<typeof import("@googleapis/sheets")> | undefined;
const loadGoogle = () => (googleLib ??= import("@googleapis/sheets"));
async function googleSheets(options: sheets_v4.Options): Promise<sheets_v4.Sheets> {
  return (await loadGoogle()).sheets(options);
}
/** A Google OAuth2 client, loading the library on first use. */
export async function googleOAuth2(clientId?: string, clientSecret?: string, redirectUri?: string) {
  const { auth } = await loadGoogle();
  return new auth.OAuth2(clientId, clientSecret, redirectUri);
}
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
 * Which writes a spreadsheet has seen. Every guarded write claims the next
 * number, `seq + 1`, as a developer metadata id on the spreadsheet, in the
 * same atomic request as its rows. Google refuses an id that is already in
 * use, so two writers that read the same `seq` cannot both land. `claims`
 * are the numbers still stored; older ones are dropped as new ones land.
 */
export interface SheetRevision {
  seq: number;
  claims: number[];
}

/** What read() returns: rows by tab, plus the revision when the client tracks one. */
export type SheetsSnapshot = Map<string, string[][]> & { revision?: SheetRevision };

/** Claim `claim` (refused if taken) and drop the old claims in `drop`, in the write's own request. */
export interface WriteGuard {
  claim: number;
  drop: number[];
}

/** Developer metadata key and id range used for write claims. Ids are spreadsheet-wide and must be positive int32s. */
export const CLAIM_KEY = "satchel.rev";
export const CLAIM_BASE = 1_500_000_000;
/** Claims kept on the sheet. A writer whose read is more than this many writes old could slip past, so keep it well above the writes that fit in one read-to-write gap. */
export const KEEP_CLAIMS = 10;

/** The guard for the write that follows `rev`. */
export function guardAfter(rev: SheetRevision): WriteGuard {
  const claim = rev.seq + 1;
  return { claim, drop: rev.claims.filter((c) => c <= claim - KEEP_CLAIMS) };
}

/** The revision once a write guarded by guardAfter(rev) has landed. */
export function revisionAfter(rev: SheetRevision): SheetRevision {
  const { claim, drop } = guardAfter(rev);
  return { seq: claim, claims: [...rev.claims.filter((c) => !drop.includes(c)), claim] };
}

/** Read the claims out of a spreadsheet's developer metadata. */
export function revisionOf(metadata: { metadataId?: number | null; metadataKey?: string | null }[]): SheetRevision {
  const claims = metadata
    .filter((m) => m.metadataKey === CLAIM_KEY && typeof m.metadataId === "number" && m.metadataId > CLAIM_BASE)
    .map((m) => m.metadataId! - CLAIM_BASE)
    .sort((a, b) => a - b);
  return { seq: claims.length ? claims[claims.length - 1] : 0, claims };
}

/**
 * The sheet changed between this adapter's read and its write, so the write
 * was refused and nothing landed. The adapter re-reads and tries again.
 */
export class SheetChangedError extends Error {
  constructor(cause?: unknown) {
    super("The spreadsheet changed while this write was being prepared");
    this.name = "SheetChangedError";
    if (cause) Object.assign(this, { cause });
  }
}

/**
 * The spreadsheet operations Satchel needs, shaped so each one is a single
 * API request: Google counts quota per request, not per row or per tab.
 * `GoogleSheetsClient` implements it against the real API; tests use
 * `FakeSheetsClient`.
 */
export interface SheetsClient {
  /**
   * Data rows of each named tab, all in one read. A tab that doesn't exist is
   * left out of the result. A client that supports guarded writes also
   * returns the sheet's revision.
   */
  read(tabs: string[]): Promise<SheetsSnapshot>;
  /** Add tabs with their header rows. */
  addTabs(tabs: { name: string; headers: string[] }[]): Promise<void>;
  /**
   * Apply every change in one request, all or nothing. Deletes in one tab
   * must come highest index first. With a guard, the request also claims
   * `guard.claim` and fails, writing nothing, if that claim is taken.
   */
  write(changes: RowWrite[], guard?: WriteGuard): Promise<void>;
  /** The current revision alone, used to tell a lost claim from another failure. */
  revision?(): Promise<SheetRevision>;
  /** Optional: a Google Drive files.watch channel on this spreadsheet. */
  watch?(opts: { id: string; address: string; token: string; expiresAt: Date }): Promise<{ resourceId?: string; expiresAt?: string }>;
  /** Optional: stop a channel made by watch. */
  stopWatch?(id: string, resourceId: string): Promise<void>;
  /** Optional: Drive's version number for this spreadsheet. Costs no Sheets quota. */
  version?(): Promise<string | null>;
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
/**
 * Last column on every record tab, and on the log. Not part of the row hash:
 * it is how a read-back tells two writers apart, not something a person edits.
 * Older sheets simply don't have the cell; an empty token means "written
 * before read-back existed".
 */
const TOKEN = "writer_token";
export const HEADERS: Record<keyof typeof TABS, string[]> = {
  manifest: ["key", "value", TOKEN],
  preference: [...COMMON, "row_hash", ...LIFE, TOKEN],
  memory: [...COMMON, "kind", "row_hash", ...LIFE, TOKEN],
  thread: [...COMMON, "decided", "still_open", "next_step", "assignee", "row_hash", ...LIFE, TOKEN],
  // woken_at is machine state, after the history columns, and not in the row hash.
  message: [...COMMON, "to", "reply_to", "thread_id", "expires_at", "read_by", "row_hash", ...LIFE, "woken_at", TOKEN],
  log: ["at", "action", "record_id", "record_type", "agent", "version", "idempotency_key", "record_json", TOKEN],
};

/**
 * Old Log rows move here so the Log stays short. Every write reads the whole
 * Log to recognize a retried idempotency key, so a Log that only grows makes
 * every save slower. The archive is read only for history (readLog), never
 * on the write path. Same columns as the Log.
 */
export const LOG_ARCHIVE_TAB = "Log archive";
/** Archive once the Log holds more rows than this. */
export const LOG_ARCHIVE_AT = 1000;
/** Rows the Log always keeps, newest last. */
const LOG_KEEP_ROWS = 200;
/** Rows newer than this stay in the Log: a retry of a write is recognized from the Log alone. */
const LOG_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
/** Don't spend a write moving fewer rows than this. */
const LOG_ARCHIVE_MIN = 100;

const HASH_COL: Record<RecordType, number> = { preference: 11, memory: 12, thread: 15, message: 16 };

/** Column of `writer_token`. Messages keep `woken_at` between the history columns and the token. */
function tokenIndex(type: RecordType): number {
  return HASH_COL[type] + 1 + LIFE.length + (type === "message" ? 1 : 0);
}

/**
 * `nonce:idempotencyKey`. The nonce makes two attempts of one key look
 * different on the sheet; the key is what a retry recognizes.
 */
function makeToken(idempotencyKey: string): string {
  return `${randomBytes(6).toString("base64url")}:${idempotencyKey}`;
}

function tokenKey(token: string): string {
  const i = token.indexOf(":");
  return i < 0 ? token : token.slice(i + 1);
}

function cellToken(type: RecordType, row: string[]): string {
  return row[tokenIndex(type)] ?? "";
}

function stampToken(type: RecordType, row: string[], token: string): string[] {
  const copy = [...row];
  const at = tokenIndex(type);
  while (copy.length <= at) copy.push("");
  copy[at] = token;
  return copy;
}

function cellsEqual(a: string[], b: string[]): boolean {
  const n = Math.max(a.length, b.length);
  for (let i = 0; i < n; i++) if ((a[i] ?? "") !== (b[i] ?? "")) return false;
  return true;
}

function recordJson(record: ContextRecord | undefined): string {
  return record ? JSON.stringify(record) : "";
}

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

const eventToRow = (e: LogEvent, token = ""): string[] => [
  e.at, e.action, e.recordId, e.recordType, e.agent, String(e.version), e.idempotencyKey,
  // A held share has no record; it uses the same cell, under its own key.
  e.share ? JSON.stringify({ share: e.share }) : recordJson(e.record),
  token,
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
  if (row[7]) {
    const cell = JSON.parse(row[7]);
    if (e.action === "hold") e.share = cell.share;
    else e.record = cell;
  }
  return e;
}

const RECORD_TABS: string[] = RECORD_TYPES.map((t) => TABS[t]);
const headersOf = (tab: string): string[] =>
  tab === LOG_ARCHIVE_TAB ? HEADERS.log : HEADERS[(Object.keys(TABS) as (keyof typeof TABS)[]).find((k) => TABS[k] === tab)!];

/** One version-checked write waiting for its read-back. `previous` is the raw row before this attempt, or null for a create. */
interface ApplyAttempt {
  kind: "apply";
  writes: RecordWrite[];
  previous: Map<string, string[] | null>;
  tokens: Map<string, string>;
}

interface RemoveAttempt {
  kind: "remove";
  id: string;
  ifVersion: number;
  event: LogEvent;
  token: string;
  type: RecordType;
}

interface ManifestAttempt {
  kind: "manifest";
  token: string;
  expected: number;
}

type Attempt = ApplyAttempt | RemoveAttempt | ManifestAttempt;

interface LoadedRow {
  record: ContextRecord;
  index: number;
  handEdited: boolean;
  token: string;
  row: string[];
  type: RecordType;
}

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
 * Concurrent writers: rows are addressed by position, so a write planned on
 * an old read could land on a row that moved, or overwrite a newer version.
 * Each write therefore claims the sheet's next revision number in the same
 * atomic batchUpdate as its rows (see SheetRevision). If anyone wrote since
 * this adapter read, the claim is taken, Google refuses the whole request,
 * and the adapter re-reads and plans the write again, so version checks and
 * row positions are always judged against the sheet as it is. A mutation is
 * one read and one write; a lost race costs one more of each.
 *
 * What the claim doesn't cover: people editing the sheet by hand (changed
 * cells are caught by the row hash, but inserting, deleting or sorting rows
 * by hand is not), and clients that don't report a revision. For those the
 * adapter falls back to reading its writer token back after each write,
 * which catches most races but not all. Postgres checks the version inside
 * the write's transaction.
 */
export class SheetsAdapter implements StorageAdapter {
  readonly kind = "google-sheets";
  /** Manifest and record tabs, as last read or written. */
  private tabs?: Map<string, string[][]>;
  private log?: string[][];
  /** Rows of the Log archive tab, loaded only by readLog. */
  private archive?: string[][];
  private loading?: Promise<void>;
  /** Set by expectWrites(): read the Log with the first records read. */
  private logWithRecords = false;
  private batchQueue?: RowWrite[];
  /** Version-checked writes queued by runBatch, confirmed once after the flush. */
  private checks?: Attempt[];
  /** Revision of the oldest data loaded; the next write claims the one after it. Unset for clients without revisions. */
  private revision?: SheetRevision;
  /** Revision the queued batch was planned on. */
  private batchRevision?: SheetRevision;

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

  async changeToken(): Promise<string | null> {
    return (await this.client.version?.().catch(() => null)) ?? null;
  }

  async init(): Promise<void> {
    this.begin();
    const all = Object.values(TABS) as string[];
    const found = await this.client.read(all);
    const missing = all.filter((t) => !found.has(t));
    if (missing.length) await this.client.addTabs(missing.map((name) => ({ name, headers: headersOf(name) })));
    for (const t of missing) found.set(t, []);
    this.revision = found.revision;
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
    return this.retrying(() => this.setManifestOnce(manifest));
  }

  private async setManifestOnce(manifest: Manifest): Promise<void> {
    this.begin();
    const rows = (await this.records()).get(TABS.manifest)!;
    const index = rows.findIndex((r) => r[0] === "manifest");
    const existing: Manifest | null = index >= 0 ? JSON.parse(rows[index][1]) : null;
    if (existing && manifest.manifestVersion !== undefined && (existing.manifestVersion ?? 0) !== manifest.manifestVersion) {
      throw new VersionConflictError("manifest", manifest.manifestVersion, null);
    }
    const next: Manifest = { ...manifest, manifestVersion: existing ? (existing.manifestVersion ?? 0) + 1 : (manifest.manifestVersion ?? 1) };
    const token = makeToken("manifest");
    const row = ["manifest", JSON.stringify(next), token];
    const attempt: ManifestAttempt = { kind: "manifest", token, expected: existing?.manifestVersion ?? 0 };
    await this.commit([
      { kind: "update", tab: TABS.manifest, index: -1, row: [...headersOf(TABS.manifest)] },
      index < 0 ? { kind: "append", tab: TABS.manifest, rows: [row] } : { kind: "update", tab: TABS.manifest, index, row },
    ]);
    await this.afterWrite(attempt);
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
    const result = await this.retrying(() => this.applyOnce(writes));
    await this.archiveOldLog();
    return result;
  }

  private async applyOnce(writes: RecordWrite[]): Promise<{ replayed: boolean }> {
    this.begin();
    if (!writes.length) return { replayed: false };
    await this.load(true, true);
    const prior = this.judge(writes[0].event.idempotencyKey);
    if (prior === "replay") return { replayed: true };
    if (prior) {
      await this.dropAttempt(writes[0].event.idempotencyKey);
      throw prior;
    }
    const previous = new Map<string, string[] | null>();
    const tokens = new Map<string, string>();
    const changes: RowWrite[] = [];
    const logRows: string[][] = [];
    for (const w of writes) {
      const found = await this.find(w.record.id);
      previous.set(w.record.id, found ? [...found.row] : null);
      if (found?.handEdited) throw new VersionConflictError(w.record.id, w.ifVersion, found.record);
      if ((found?.record.version ?? 0) !== w.ifVersion || (found && found.record.type !== w.record.type)) {
        throw new VersionConflictError(w.record.id, w.ifVersion, found?.record ?? null);
      }
      const token = makeToken(w.event.idempotencyKey);
      tokens.set(w.event.idempotencyKey, token);
      const tab = TABS[w.record.type];
      const row = stampToken(w.record.type, recordToRow(w.record), token);
      changes.push(found ? { kind: "update", tab, index: found.index, row } : { kind: "append", tab, rows: [row] });
      logRows.push(eventToRow(w.event, token));
    }
    changes.push({ kind: "append", tab: TABS.log, rows: logRows });
    await this.commit(changes);
    return this.afterWrite({ kind: "apply", writes, previous, tokens });
  }

  async remove(id: string, ifVersion: number, event: LogEvent): Promise<{ replayed: boolean }> {
    const result = await this.retrying(() => this.removeOnce(id, ifVersion, event));
    await this.archiveOldLog();
    return result;
  }

  private async removeOnce(id: string, ifVersion: number, event: LogEvent): Promise<{ replayed: boolean }> {
    this.begin();
    await this.load(true, true);
    const prior = this.judge(event.idempotencyKey);
    if (prior === "replay") return { replayed: true };
    if (prior) {
      await this.dropAttempt(event.idempotencyKey);
      throw prior;
    }
    const found = await this.find(id);
    if (!found || found.record.version !== ifVersion) {
      throw new VersionConflictError(id, ifVersion, found?.record ?? null);
    }
    const token = makeToken(event.idempotencyKey);
    await this.commit([
      { kind: "delete", tab: TABS[found.record.type], index: found.index },
      { kind: "append", tab: TABS.log, rows: [eventToRow(event, token)] },
    ]);
    return this.afterWrite({ kind: "remove", id, ifVersion, event, token, type: found.record.type });
  }

  async appendLog(event: LogEvent): Promise<void> {
    await this.retrying(async () => {
      this.begin();
      await this.load(false, true);
      if (!this.seen(event.idempotencyKey)) {
        await this.commit([{ kind: "append", tab: TABS.log, rows: [eventToRow(event)] }]);
      }
    });
    await this.archiveOldLog();
  }

  async readLog(filter?: LogFilter): Promise<LogEvent[]> {
    this.begin();
    // History older than the Log's first row is in the archive. Skip that read when the filter can't reach it.
    const oldestLive = this.log?.find((r) => r[0])?.[0];
    const recentOnly = !!filter?.since && !!oldestLive && filter.since >= oldestLive;
    await this.load(false, true, !recentOnly);
    const rows = recentOnly ? this.log! : [...(this.archive ?? []), ...this.log!];
    let events = rows.filter((r) => r[0]).map(rowToEvent);
    if (filter?.recordId) events = events.filter((e) => e.recordId === filter.recordId);
    if (filter?.action) events = events.filter((e) => e.action === filter.action);
    if (filter?.since) events = events.filter((e) => e.at >= filter.since!);
    if (filter?.limit && events.length > filter.limit) events = events.slice(-filter.limit);
    return events;
  }

  async importAll(records: ContextRecord[], log: LogEvent[]): Promise<void> {
    return this.retrying(async () => {
      this.begin();
      await this.load(true, true);
      if ((await this.list()).length > 0) throw new StoreNotEmptyError(this.kind);
      const changes: RowWrite[] = [];
      for (const t of RECORD_TYPES) {
        const rows = records.filter((r) => r.type === t).map(recordToRow);
        if (rows.length) changes.push({ kind: "append", tab: TABS[t], rows });
      }
      if (log.length) changes.push({ kind: "append", tab: TABS.log, rows: log.map((e) => eventToRow(e)) });
      if (changes.length) await this.commit(changes);
    });
  }

  /**
   * Buffer multiple writes (such as markRead across many messages) into a single
   * Sheets API batchUpdate request.
   */
  async runBatch<T>(fn: () => Promise<T>): Promise<T> {
    if (this.batchQueue) return fn();
    // If the sheet changes before the flush, nothing in the batch lands; run it again on a fresh read.
    return this.retrying(() => this.runBatchOnce(fn));
  }

  private async runBatchOnce<T>(fn: () => Promise<T>): Promise<T> {
    this.batchQueue = [];
    this.checks = [];
    this.batchRevision = undefined;
    try {
      const result = await fn();
      const queued = this.batchQueue;
      const checks = this.checks ?? [];
      const base = this.batchRevision;
      this.batchQueue = undefined;
      this.checks = undefined;
      this.batchRevision = undefined;
      if (queued.length) await this.send(queued, base);
      if (checks.length) await this.confirmQueued(checks);
      return result;
    } catch (err) {
      this.batchQueue = undefined;
      this.checks = undefined;
      this.batchRevision = undefined;
      this.invalidateCache();
      throw err;
    }
  }

  /**
   * Run a write. When the sheet changed under it (SheetChangedError), nothing
   * landed: drop what was read, wait a moment so racing writers spread out,
   * and run it again from a fresh read. Inside a batch the flush does this.
   */
  private async retrying<T>(fn: () => Promise<T>): Promise<T> {
    if (this.batchQueue) return fn();
    for (let attempt = 1; ; attempt++) {
      try {
        return await fn();
      } catch (err) {
        if (!(err instanceof SheetChangedError)) throw err;
        this.invalidateCache();
        if (attempt >= MAX_WRITE_ATTEMPTS) throw new StorageBusyError(5, err);
        await new Promise<void>((r) => setTimeout(r, 20 + Math.floor(Math.random() * 80 * attempt)));
      }
    }
  }

  /**
   * A write is coming, and every write checks the Log for its idempotency
   * key. Read the Log in the same request as the records instead of a
   * second one. Only worth it with the request cache, where that read is kept.
   */
  expectWrites(): void {
    if (this.opts.cache) this.logWithRecords = true;
  }

  /** Drop the request cache so the next call re-reads the sheet (used on conflict retries). */
  invalidateCache(): void {
    this.tabs = undefined;
    this.log = undefined;
    this.archive = undefined;
    this.revision = undefined;
  }

  /**
   * Move Log rows older than a week to the Log archive tab, once the Log has
   * grown past LOG_ARCHIVE_AT rows. One guarded write: the rows are appended
   * to the archive and deleted from the Log in the same request, and it lands
   * only if nobody wrote since this adapter read the Log, so two writers can't
   * both move (and delete) the same rows. Without revision claims it doesn't
   * run. Never fails the write that triggered it.
   */
  private async archiveOldLog(tabAdded = false): Promise<void> {
    if (this.batchQueue || !this.revision || !this.log || this.log.length <= LOG_ARCHIVE_AT) return;
    const cutoff = new Date(Date.now() - LOG_KEEP_MS).toISOString();
    const max = this.log.length - LOG_KEEP_ROWS;
    let n = 0;
    while (n < max && (this.log[n][0] ?? "") < cutoff) n++;
    if (n < LOG_ARCHIVE_MIN) return;
    const moved = this.log.slice(0, n).map((r) => [...r]);
    const changes: RowWrite[] = [{ kind: "append", tab: LOG_ARCHIVE_TAB, rows: moved }];
    for (let i = 0; i < n; i++) changes.push({ kind: "delete", tab: TABS.log, index: i });
    try {
      await this.commit(changes);
      this.archive?.push(...moved);
    } catch (err) {
      if (!tabAdded && /No tab/.test(String((err as Error)?.message))) {
        // A sheet made before the archive existed: add the tab, read the Log again, and try once more.
        try {
          await this.client.addTabs([{ name: LOG_ARCHIVE_TAB, headers: HEADERS.log }]);
          await this.load(false, true);
        } catch {
          return;
        }
        return this.archiveOldLog(true);
      }
      // Someone wrote meanwhile (or Google refused): a later write tries again.
      if (!(err instanceof SheetChangedError)) console.warn(`Satchel: couldn't archive old Log rows: ${(err as Error)?.message}`.slice(0, 300));
    }
  }

  /** Without the request cache, every call starts from a fresh read. */
  private begin(): void {
    if (!this.opts.cache && !this.batchQueue) this.invalidateCache();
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
  private async load(records: boolean, log: boolean, archive = false): Promise<void> {
    // Tools look things up in parallel; let them share one read.
    while (this.loading) await this.loading;
    const done = this.read(records, log, archive);
    this.loading = done.finally(() => (this.loading = undefined));
    await this.loading;
  }

  private async read(records: boolean, log: boolean, archive = false): Promise<void> {
    if (records && this.logWithRecords) log = true;
    const wanted = [
      ...(records && !this.tabs ? [TABS.manifest, ...RECORD_TABS] : []),
      ...(log && !this.log ? [TABS.log] : []),
      ...(archive && !this.archive ? [LOG_ARCHIVE_TAB] : []),
    ];
    if (!wanted.length) return;
    const found = await this.client.read(wanted);
    // Keep the oldest revision: a write is only safe if nothing changed since the first thing it read.
    if (!this.tabs && !this.log) this.revision = found.revision;
    const missing = wanted.filter((t) => !found.has(t));
    // Only upgrade a sheet that is already a Satchel (it has a Manifest tab).
    const isSatchel = found.has(TABS.manifest) || found.has(TABS.log) || (!wanted.includes(TABS.manifest) && !!this.tabs);
    if (missing.length && isSatchel && missing.some((t) => t !== TABS.manifest)) {
      const add = missing.filter((t) => t !== TABS.manifest);
      await this.client.addTabs(add.map((name) => ({ name, headers: headersOf(name) })));
    }
    for (const t of missing) found.set(t, []);
    if (wanted.includes(TABS.log)) this.log = found.get(TABS.log)!;
    found.delete(TABS.log);
    if (wanted.includes(LOG_ARCHIVE_TAB)) this.archive = found.get(LOG_ARCHIVE_TAB)!;
    found.delete(LOG_ARCHIVE_TAB);
    if (wanted.includes(TABS.manifest)) this.tabs = found;
  }

  /**
   * Write, then mirror the change into what this adapter has loaded.
   * A record-tab write also refreshes that tab's header, in the same request,
   * so a sheet made before the history columns existed grows them on the next edit.
   */
  private async commit(changes: RowWrite[]): Promise<void> {
    const all = this.withHeaders(this.orderWrites(changes));
    if (this.batchQueue) {
      this.batchRevision ??= this.revision;
      this.batchQueue.push(...all);
    } else {
      await this.send(all, this.revision);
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

  /**
   * One write request. With a revision, it claims the next one, so it lands
   * only if nobody wrote since that read. A refused claim becomes
   * SheetChangedError; anything else is passed on.
   */
  private async send(changes: RowWrite[], base: SheetRevision | undefined): Promise<void> {
    try {
      await this.client.write(changes, base && guardAfter(base));
    } catch (err) {
      this.invalidateCache();
      if (!base || !this.client.revision) throw err;
      const now = await this.client.revision().catch(() => undefined);
      if (now && now.seq !== base.seq) throw new SheetChangedError(err);
      // Nobody wrote, yet Google refused the claim itself: write without it, as before claims existed.
      if (now && statusOf(err) === 400 && /metadata/i.test(String((err as Error)?.message))) {
        console.warn(`Satchel: Google refused a write claim, writing unguarded: ${(err as Error).message}`.slice(0, 300));
        await this.client.write(changes);
        return;
      }
      throw err;
    }
    if (base) this.revision = revisionAfter(base);
  }

  /** Header refresh for each record tab this batch edits, once. Index -1 is the header row. */
  private withHeaders(changes: RowWrite[]): RowWrite[] {
    const queued = this.batchQueue ?? [];
    const seen = new Set(
      [...queued, ...changes].filter((c) => c.kind === "update" && c.index < 0).map((c) => c.tab),
    );
    const headers: RowWrite[] = [];
    for (const c of changes) {
      if (c.tab === TABS.log || c.tab === LOG_ARCHIVE_TAB || c.tab === TABS.manifest || seen.has(c.tab)) continue;
      if (c.kind === "append" || c.kind === "update" || c.kind === "delete") {
        seen.add(c.tab);
        headers.push({ kind: "update", tab: c.tab, index: -1, row: [...headersOf(c.tab)] });
      }
    }
    return [...headers, ...changes];
  }

  /** Deletes in one tab go highest index first so earlier indexes stay put. */
  private orderWrites(changes: RowWrite[]): RowWrite[] {
    const keep: RowWrite[] = [];
    const dels: Extract<RowWrite, { kind: "delete" }>[] = [];
    for (const c of changes) {
      if (c.kind === "delete") dels.push(c);
      else keep.push(c);
    }
    dels.sort((a, b) => (a.tab === b.tab ? b.index - a.index : a.tab.localeCompare(b.tab)));
    return [...keep, ...dels];
  }

  private async find(id: string): Promise<LoadedRow | null> {
    await this.records();
    return this.findLoaded(id);
  }

  private findLoaded(id: string): LoadedRow | null {
    if (!this.tabs) return null;
    for (const t of RECORD_TYPES) {
      const rows = this.tabs.get(TABS[t]) ?? [];
      const index = rows.findIndex((r) => r[0] === id);
      if (index >= 0) {
        const record = rowToRecord(t, rows[index]);
        const storedHash = rows[index][HASH_COL[t]] ?? "";
        return {
          record,
          index,
          handEdited: Boolean(storedHash && storedHash !== rowHash(record)),
          token: cellToken(t, rows[index]),
          row: rows[index],
          type: t,
        };
      }
    }
    return null;
  }

  private seen(key: string): boolean {
    return this.log!.some((r) => r[6] === key);
  }

  /**
   * The key is already in the log. A retry of a write that landed is a replay.
   * A key whose row was overwritten by a different writer, at the version this
   * key claims, is a phantom: the batch landed and then lost the read-back,
   * and the process died before the log row was removed. A later version counts
   * as a replay, matching Postgres (the key was applied, then someone else wrote).
   * That is wrong in one case: this key lost, and a third writer has since
   * moved the version on. Sheets keeps only the latest token, so that history
   * is gone.
   */
  private judge(key: string): "replay" | VersionConflictError | null {
    const logged = this.log!.find((r) => r[6] === key);
    if (!logged) return null;
    const event = rowToEvent(logged);
    const found = this.findLoaded(event.recordId);
    if (event.action === "delete") {
      if (!found) return "replay";
      // The row is still here, so this delete is not what the sheet shows.
      return new VersionConflictError(event.recordId, event.version, found.record);
    }
    if (!found) return "replay";
    if (!found.token || tokenKey(found.token) === key) return "replay";
    if (found.record.version > event.version) return "replay";
    const expected = event.action === "create" || event.version < 1 ? 0 : event.version - 1;
    return new VersionConflictError(event.recordId, expected, found.record);
  }

  /** Queue the read-back while a batch is open; otherwise do it now. */
  private async afterWrite(attempt: ApplyAttempt): Promise<{ replayed: boolean }>;
  private async afterWrite(attempt: RemoveAttempt): Promise<{ replayed: boolean }>;
  private async afterWrite(attempt: ManifestAttempt): Promise<void>;
  private async afterWrite(attempt: Attempt): Promise<{ replayed: boolean } | void> {
    // A claimed write landed only if nobody wrote since our read: nothing to check.
    if (this.batchQueue ? this.batchRevision : this.revision) {
      return attempt.kind === "manifest" ? undefined : { replayed: false };
    }
    if (this.batchQueue) {
      (this.checks ??= []).push(attempt);
      return attempt.kind === "manifest" ? undefined : { replayed: false };
    }
    if (attempt.kind === "manifest") {
      await this.confirmQueued([attempt]);
      return;
    }
    const [result] = await this.confirmQueued([attempt]);
    return result ?? { replayed: false };
  }

  /** One read for every queued attempt, then the same checks a single write uses. */
  private async confirmQueued(checks: Attempt[]): Promise<{ replayed: boolean }[]> {
    const tabs = new Set<string>([TABS.log]);
    for (const c of checks) {
      if (c.kind === "apply") for (const w of c.writes) tabs.add(TABS[w.record.type]);
      else if (c.kind === "remove") tabs.add(TABS[c.type]);
      else tabs.add(TABS.manifest);
    }
    this.adopt(await this.client.read([...tabs]));
    const results: { replayed: boolean }[] = [];
    for (const c of checks) {
      if (c.kind === "apply") results.push(await this.settleApply(c));
      else if (c.kind === "remove") results.push(await this.settleRemove(c));
      else {
        this.settleManifest(c);
        results.push({ replayed: false });
      }
    }
    return results;
  }

  private adopt(fresh: Map<string, string[][]>): void {
    if (!this.tabs) this.tabs = new Map();
    for (const [tab, rows] of fresh) {
      const copy = rows.map((r) => [...r]);
      if (tab === TABS.log) this.log = copy;
      else this.tabs.set(tab, copy);
    }
  }

  private async settleApply(attempt: ApplyAttempt): Promise<{ replayed: boolean }> {
    const primary = attempt.writes[0];
    const key = primary.event.idempotencyKey;
    const first = (this.log ?? []).find((r) => r[6] === key);
    const ourJson = recordJson(primary.event.record);
    if (first && (first[7] ?? "") !== ourJson) {
      const found = this.findLoaded(primary.record.id);
      // A different writer owns the row. This key did not stick, even though
      // another attempt of it was logged first. Don't put that attempt back
      // on top of the writer who won.
      if (found && found.token && tokenKey(found.token) !== key) {
        await this.compensate(attempt);
        throw new VersionConflictError(primary.record.id, primary.ifVersion, found.record);
      }
      await this.restoreFirst(attempt, first);
      return { replayed: true };
    }
    for (const w of attempt.writes) {
      const rows = this.rowsOf(w.record.type);
      const token = attempt.tokens.get(w.event.idempotencyKey) ?? "";
      const matches = rows.map((r, i) => ({ r, i })).filter(({ r }) => r[0] === w.record.id);
      if (!matches.length) {
        await this.compensate(attempt);
        throw new VersionConflictError(w.record.id, w.ifVersion, null);
      }
      const got = cellToken(w.record.type, matches[0].r);
      if (got === token || tokenKey(got) === w.event.idempotencyKey) continue;
      await this.compensate(attempt);
      throw new VersionConflictError(w.record.id, w.ifVersion, rowToRecord(w.record.type, matches[0].r));
    }
    await this.alignWon(attempt);
    return { replayed: false };
  }

  private async settleRemove(attempt: RemoveAttempt): Promise<{ replayed: boolean }> {
    const { id, ifVersion, event, type } = attempt;
    const still = (this.rowsOf(type)).find((r) => r[0] === id);
    const first = (this.log ?? []).find((r) => r[6] === event.idempotencyKey);
    const ourJson = recordJson(event.record);
    if (first && (first[7] ?? "") !== ourJson && (!still || tokenKey(cellToken(type, still)) === event.idempotencyKey)) {
      await this.trimExtras([event.idempotencyKey]);
      return { replayed: true };
    }
    if (still) {
      await this.dropAttempt(event.idempotencyKey);
      throw new VersionConflictError(id, ifVersion, rowToRecord(type, still));
    }
    await this.trimExtras([event.idempotencyKey]);
    return { replayed: false };
  }

  private settleManifest(attempt: ManifestAttempt): void {
    const row = (this.tabs?.get(TABS.manifest) ?? []).find((r) => r[0] === "manifest");
    if (row?.[2] === attempt.token) return;
    throw new VersionConflictError("manifest", attempt.expected, null);
  }

  /** Put back rows from this batch that we still own, and drop the log lines that over-claim. */
  private async compensate(attempt: ApplyAttempt): Promise<void> {
    const changes: RowWrite[] = [];
    for (const w of attempt.writes) {
      const type = w.record.type;
      const tab = TABS[type];
      const token = attempt.tokens.get(w.event.idempotencyKey) ?? "";
      const rows = this.rowsOf(type);
      const owned = rows.map((r, i) => ({ r, i })).filter(({ r }) => cellToken(type, r) === token);
      const prev = attempt.previous.get(w.record.id) ?? null;
      if (prev) {
        if (owned.length) changes.push({ kind: "update", tab, index: owned[0].i, row: prev });
      } else {
        for (const o of [...owned].sort((a, b) => b.i - a.i)) changes.push({ kind: "delete", tab, index: o.i });
      }
    }
    for (const index of this.logIndexes((k) => this.attemptKey(attempt, k), false)) {
      changes.push({ kind: "delete", tab: TABS.log, index });
    }
    if (changes.length) await this.commit(changes);
  }

  /**
   * This attempt lost an idempotency race to an earlier one with the same key.
   * Put that attempt's record back when the row still carries this key, drop
   * our extra copies, and leave a different writer's row alone.
   */
  private async restoreFirst(attempt: ApplyAttempt, first: string[]): Promise<void> {
    const changes: RowWrite[] = [];
    const token = first[8] ?? "";
    const record = first[7] ? (JSON.parse(first[7]) as ContextRecord) : undefined;
    if (record && token) {
      const tab = TABS[record.type];
      const rows = this.rowsOf(record.type);
      const index = rows.findIndex((r) => r[0] === record.id);
      if (index >= 0 && tokenKey(cellToken(record.type, rows[index])) === tokenKey(token)) {
        const want = stampToken(record.type, recordToRow(record), token);
        if (!cellsEqual(rows[index], want)) changes.push({ kind: "update", tab, index, row: want });
      }
    }
    for (const w of attempt.writes) {
      const type = w.record.type;
      const our = attempt.tokens.get(w.event.idempotencyKey) ?? "";
      const rows = this.rowsOf(type);
      const owned = rows.map((r, i) => ({ r, i })).filter(({ r }) => cellToken(type, r) === our && r[0] === w.record.id);
      for (const o of owned.sort((a, b) => b.i - a.i)) {
        if (record && o.i === rows.findIndex((r) => r[0] === record.id) && our !== token) {
          // The canonical row is updated above; deleting it would race that update.
          continue;
        }
        if (our === token) continue;
        changes.push({ kind: "delete", tab: TABS[type], index: o.i });
      }
    }
    for (const index of this.logIndexes((k) => this.attemptKey(attempt, k), true)) {
      changes.push({ kind: "delete", tab: TABS.log, index });
    }
    if (changes.length) await this.commit(changes);
  }

  /** A same-key retry overwrote our row. Put our record back; it is the first log line. */
  private async alignWon(attempt: ApplyAttempt): Promise<void> {
    const changes: RowWrite[] = [];
    for (const w of attempt.writes) {
      const type = w.record.type;
      const token = attempt.tokens.get(w.event.idempotencyKey) ?? "";
      const rows = this.rowsOf(type);
      const index = rows.findIndex((r) => r[0] === w.record.id);
      if (index < 0) continue;
      const got = cellToken(type, rows[index]);
      if (got === token || tokenKey(got) !== w.event.idempotencyKey) continue;
      changes.push({ kind: "update", tab: TABS[type], index, row: stampToken(type, recordToRow(w.record), token) });
    }
    for (const index of this.logIndexes((k) => this.attemptKey(attempt, k), true)) {
      changes.push({ kind: "delete", tab: TABS.log, index });
    }
    if (changes.length) await this.commit(changes);
  }

  private async trimExtras(keys: string[]): Promise<void> {
    const wanted = new Set(keys);
    const indexes = this.logIndexes((k) => wanted.has(k), true);
    if (indexes.length) await this.commit(indexes.map((index) => ({ kind: "delete" as const, tab: TABS.log, index })));
  }

  private async dropAttempt(key: string): Promise<void> {
    // Re-read so a log row appended by the other writer is in the index we delete.
    this.adopt(await this.client.read([TABS.log]));
    const fresh = this.logIndexes((k) => k === key || k.startsWith(`${key}:`), false);
    if (fresh.length) await this.commit(fresh.map((index) => ({ kind: "delete" as const, tab: TABS.log, index })));
  }

  private attemptKey(attempt: ApplyAttempt, key: string): boolean {
    if (attempt.tokens.has(key)) return true;
    const primary = attempt.writes[0].event.idempotencyKey;
    return key === primary || key.startsWith(`${primary}:`);
  }

  private rowsOf(type: RecordType): string[][] {
    return this.tabs?.get(TABS[type]) ?? [];
  }

  /** Indexes of log rows `match` accepts. `keepFirst` leaves the earliest row of each key. Highest index first. */
  private logIndexes(match: (key: string) => boolean, keepFirst: boolean): number[] {
    const seen = new Set<string>();
    const drop: number[] = [];
    (this.log ?? []).forEach((r, i) => {
      const k = r[6] ?? "";
      if (!k || !match(k)) return;
      if (keepFirst && !seen.has(k)) {
        seen.add(k);
        return;
      }
      drop.push(i);
    });
    return drop.sort((a, b) => b - a);
  }
}

/** Tries for one write when other writers keep changing the sheet first. */
const MAX_WRITE_ATTEMPTS = 4;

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
  private sheetsApi?: Promise<sheets_v4.Sheets>;
  private sheetIds = new Map<string, number>();

  constructor(
    private readonly auth: sheets_v4.Options["auth"],
    private readonly spreadsheetId: string,
    private readonly retry: RetryOptions = {},
  ) {}

  private api(): Promise<sheets_v4.Sheets> {
    return (this.sheetsApi ??= googleSheets({ version: "v4", auth: this.auth }));
  }

  /** A Drive call with the same Google sign-in the Sheets calls use. */
  private async drive<T>(path: string, data?: unknown): Promise<T> {
    const client = this.auth as { request?: (o: { url: string; method: string; data?: unknown }) => Promise<{ data: T }> };
    if (typeof client?.request !== "function") throw new ChangeFeedUnavailableError("This Google sign-in can't call Drive");
    const res = await withRetry(() => client.request!({ url: `https://www.googleapis.com/drive/v3/${path}`, ...(data === undefined ? { method: "GET" } : { method: "POST", data }) }), {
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

  async version(): Promise<string | null> {
    const res = await this.drive<{ version?: string }>(`files/${encodeURIComponent(this.spreadsheetId)}?fields=version&supportsAllDrives=true`);
    return res.version ?? null;
  }

  /** Create the user's Satchel spreadsheet with all tabs and headers. Returns its id. */
  static async create(auth: sheets_v4.Options["auth"], title = "Satchel"): Promise<string> {
    const api = await googleSheets({ version: "v4", auth });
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
  async read(tabs: string[]): Promise<SheetsSnapshot> {
    try {
      return await this.readExisting(tabs);
    } catch (err) {
      if (statusOf(err) !== 400) throw err;
      const existing = await this.titles();
      const present = tabs.filter((t) => existing.has(t));
      if (present.length) return this.readExisting(present);
      return Object.assign(new Map<string, string[][]>(), { revision: await this.revision() });
    }
  }

  /** The write claims on the spreadsheet (its own developer metadata), in one small read. */
  async revision(): Promise<SheetRevision> {
    const res = await withRetry(
      async () => (await this.api()).spreadsheets.get({ spreadsheetId: this.spreadsheetId, fields: "developerMetadata(metadataId,metadataKey)" }),
      { retryServerErrors: true, ...this.retry },
    );
    return revisionOf(res.data.developerMetadata ?? []);
  }

  private async readExisting(tabs: string[]): Promise<SheetsSnapshot> {
    const res = await withRetry(
      async () =>
        (await this.api()).spreadsheets.get({
          spreadsheetId: this.spreadsheetId,
          ranges: tabs.map((t) => `'${t}'!A2:Z`),
          includeGridData: true,
          fields: "developerMetadata(metadataId,metadataKey),sheets(properties(sheetId,title),data(rowData(values(effectiveValue))))",
        }),
      { retryServerErrors: true, ...this.retry },
    );
    const out: SheetsSnapshot = new Map<string, string[][]>();
    out.revision = revisionOf(res.data.developerMetadata ?? []);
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
      async () => (await this.api()).spreadsheets.get({ spreadsheetId: this.spreadsheetId, fields: "sheets.properties(sheetId,title)" }),
      { retryServerErrors: true, ...this.retry },
    );
    this.sheetIds.clear();
    for (const s of res.data.sheets ?? []) this.sheetIds.set(s.properties!.title!, s.properties!.sheetId!);
    return new Set(this.sheetIds.keys());
  }

  async addTabs(tabs: { name: string; headers: string[] }[]): Promise<void> {
    if (!tabs.length) return;
    const res = await withRetry(
      async () =>
        (await this.api()).spreadsheets.batchUpdate({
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
      async () =>
        (await this.api()).spreadsheets.values.batchUpdate({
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
   *
   * With a guard, the first request creates developer metadata with the id
   * CLAIM_BASE + guard.claim. Google refuses an id already in use, and then
   * applies none of the requests. That also makes a retry after a server
   * error safe: if the first try landed, the retry's claim is taken.
   */
  async write(changes: RowWrite[], guard?: WriteGuard): Promise<void> {
    if (!changes.length) return;
    if (changes.some((c) => !this.sheetIds.has(c.tab))) await this.titles();
    const sheetId = (tab: string) => {
      const id = this.sheetIds.get(tab);
      if (id === undefined) throw new Error(`No tab ${tab}`);
      return id;
    };
    // Adjacent single-row deletes (highest index first, as orderWrites sends them) become one range.
    const merged: (RowWrite | { kind: "deleteRange"; tab: string; start: number; end: number })[] = [];
    for (const c of changes) {
      const last = merged[merged.length - 1];
      if (c.kind === "delete" && last?.kind === "deleteRange" && last.tab === c.tab && last.start === c.index + 1) last.start = c.index;
      else merged.push(c.kind === "delete" ? { kind: "deleteRange", tab: c.tab, start: c.index, end: c.index + 1 } : c);
    }
    const rowRequests: sheets_v4.Schema$Request[] = merged.map((c) => {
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
        case "deleteRange":
          return {
            deleteDimension: {
              range: { sheetId: sheetId(c.tab), dimension: "ROWS", startIndex: c.start + 1, endIndex: c.end + 1 },
            },
          };
        default:
          throw new Error(`Unknown row change ${(c as { kind: string }).kind}`);
      }
    });
    const requests: sheets_v4.Schema$Request[] = guard
      ? [
          {
            createDeveloperMetadata: {
              developerMetadata: {
                metadataId: CLAIM_BASE + guard.claim,
                metadataKey: CLAIM_KEY,
                location: { spreadsheet: true },
                visibility: "DOCUMENT",
              },
            },
          },
          ...rowRequests,
          ...guard.drop.map((c) => ({
            deleteDeveloperMetadata: { dataFilter: { developerMetadataLookup: { metadataId: CLAIM_BASE + c } } },
          })),
        ]
      : rowRequests;
    await withRetry(
      async () => (await this.api()).spreadsheets.batchUpdate({ spreadsheetId: this.spreadsheetId, requestBody: { requests } }),
      { ...(guard ? { retryServerErrors: true } : {}), ...this.retry },
    );
  }
}

/** In-memory SheetsClient for tests and local development. Counts API-shaped calls. */
export class FakeSheetsClient implements SheetsClient {
  readonly data = new Map<string, string[][]>();
  readonly calls = { read: 0, write: 0, addTabs: 0 };
  /** Write claims stored on the sheet, as Google keeps developer metadata ids. */
  readonly claims = new Set<number>();
  private readonly revisions: boolean;

  /** Test hook: refuse every claim, as if Google would not take the developer metadata. */
  refuseClaims = false;

  /** `revisions: false` acts like a client without guarded writes, so the adapter falls back to read-back. */
  constructor(opts: { revisions?: boolean } = {}) {
    this.revisions = opts.revisions ?? true;
  }

  async revision(): Promise<SheetRevision> {
    return revisionOf([...this.claims].map((c) => ({ metadataId: CLAIM_BASE + c, metadataKey: CLAIM_KEY })));
  }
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
  async version(): Promise<string | null> {
    return String(this.calls.write);
  }

  async read(tabs: string[]): Promise<SheetsSnapshot> {
    this.calls.read++;
    const out: SheetsSnapshot = new Map<string, string[][]>();
    for (const t of tabs) {
      const rows = this.data.get(t);
      if (rows) out.set(t, rows.slice(1).map((r) => [...r]));
    }
    if (this.revisions) out.revision = await this.revision();
    return out;
  }
  async addTabs(tabs: { name: string; headers: string[] }[]): Promise<void> {
    this.calls.addTabs++;
    for (const t of tabs) this.data.set(t.name, [[...t.headers]]);
  }
  /**
   * Test hooks. `beforeWrite` runs before the grid changes; `afterWrite` runs
   * after, and write() does not resolve until it does. A hook that calls back
   * into the adapter should ignore the writes it causes, or this deadlocks.
   */
  beforeWrite?: (changes: RowWrite[]) => Promise<void>;
  afterWrite?: (changes: RowWrite[]) => Promise<void>;

  async write(changes: RowWrite[], guard?: WriteGuard): Promise<void> {
    this.calls.write++;
    if (this.beforeWrite) await this.beforeWrite(changes);
    for (const c of changes) if (!this.data.has(c.tab)) throw new Error(`No tab ${c.tab}`);
    if (guard && this.revisions) {
      if (this.refuseClaims) throw Object.assign(new Error("Invalid requests[0].createDeveloperMetadata: refused"), { status: 400 });
      if (this.claims.has(guard.claim)) {
        throw Object.assign(new Error(`Invalid requests[0].createDeveloperMetadata: Developer metadata ID ${CLAIM_BASE + guard.claim} is already in use`), { status: 400 });
      }
      this.claims.add(guard.claim);
      for (const c of guard.drop) this.claims.delete(c);
    }
    for (const c of changes) {
      const t = this.data.get(c.tab)!;
      if (c.kind === "append") t.push(...c.rows.map((r) => [...r]));
      else if (c.kind === "update") t[c.index + 1] = [...c.row];
      else t.splice(c.index + 1, 1);
    }
    if (this.afterWrite) await this.afterWrite(changes);
  }
}
