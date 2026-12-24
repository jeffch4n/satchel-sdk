import type { ContextRecord, LogAction, LogEvent, Manifest, RecordType, Sensitivity, StorageWatch } from "./types.js";

/** Optional filter pushdown for `readLog()`. */
export interface LogFilter {
  recordId?: string;
  action?: LogAction;
  since?: string;
  limit?: number;
}

/**
 * Raised by `put` / `remove` when `ifVersion` does not match what is stored.
 * Carries the stored record so the caller can show both versions side by side.
 */
export class VersionConflictError extends Error {
  constructor(
    readonly recordId: string,
    readonly expected: number,
    readonly current: ContextRecord | null,
  ) {
    super(
      `Version conflict on ${recordId}: expected ${expected}, found ${current ? current.version : "nothing"}`,
    );
    this.name = "VersionConflictError";
  }
}

export interface PutResult {
  record: ContextRecord;
  /** True when this idempotency key was already applied and nothing new was written. */
  replayed: boolean;
}

/**
 * One version-checked write inside `apply`. The record's `version` is already
 * the new version. `ifVersion` is what the writer read; 0 means "must not exist".
 */
export interface RecordWrite {
  record: ContextRecord;
  ifVersion: number;
  event: LogEvent;
}

/**
 * The storage contract every backend implements. Adapters are deliberately
 * dumb: merge rules, status rules and conflict logging live in `Satchel`.
 *
 * Third parties can write their own adapter; `test/conformance.ts` is the
 * suite an adapter must pass.
 */
export interface StorageAdapter {
  /** Human-readable backend name, e.g. "postgres". */
  readonly kind: string;

  /** Create tables / tabs if missing. Safe to call repeatedly. */
  init(): Promise<void>;

  getManifest(): Promise<Manifest | null>;
  setManifest(manifest: Manifest): Promise<void>;

  list(type?: RecordType): Promise<ContextRecord[]>;
  get(id: string): Promise<ContextRecord | null>;

  /**
   * Store `record` (whose `version` is already the new version) together with
   * its log event, as one operation where the backend allows.
   *
   * - `ifVersion` is the version the writer read; 0 means "must not exist".
   *   A mismatch throws VersionConflictError and writes nothing.
   * - If `event.idempotencyKey` was already applied, return the stored record
   *   with `replayed: true` and write nothing.
   */
  put(record: ContextRecord, ifVersion: number, event: LogEvent): Promise<PutResult>;

  /**
   * Apply every write, or none.
   *
   * - If the first event's idempotency key was already applied, write nothing
   *   and return `replayed: true`. The whole batch shares that one outcome,
   *   because the writes land together.
   * - If any `ifVersion` does not match, write nothing and throw
   *   VersionConflictError for that record.
   *
   * Used when one change updates several records, such as replacing an old
   * fact or forgetting a set of them. `put` is the one-record case.
   */
  apply(writes: RecordWrite[]): Promise<{ replayed: boolean }>;

  /** Delete with the same version and idempotency rules as `put`. */
  remove(id: string, ifVersion: number, event: LogEvent): Promise<{ replayed: boolean }>;

  /** Append an event that changes no record (e.g. a conflict). */
  appendLog(event: LogEvent): Promise<void>;

  /** Log events, oldest first. Adapters may push filters down to storage. */
  readLog(filter?: LogFilter): Promise<LogEvent[]>;

  /**
   * Optional. Records matching `query`, best first, before grants are applied.
   * Postgres ranks with full-text search. The Sheets and memory adapters use a
   * keyword match. An adapter that omits this gets that same keyword match from
   * Satchel.recall, so a lookup works on any store.
   * `limit` is a candidate window: the caller drops records the reader can't see.
   */
  search?(query: string, opts: SearchOptions): Promise<SearchHit[]>;

  /**
   * Load a full export into an EMPTY store, keeping versions and history
   * exactly. Used to move between backends. Throws if the store has records.
   */
  importAll(records: ContextRecord[], log: LogEvent[]): Promise<void>;

  /**
   * Optional: the backend can tell Satchel itself when the store changes
   * (a Google Drive channel, a Postgres trigger). Lets a message written
   * straight into storage still wake its recipients. See server/watch.ts.
   */
  readonly changeFeed?: ChangeFeed;

  /**
   * Optional: remove everything (manifest, records, log). Only used to undo
   * a move that failed partway, on a store the move found empty.
   */
  clear?(): Promise<void>;

  /**
   * Optional hint: this request is about to write. A backend that reads its
   * history separately (Sheets) can then fetch it with the first read and
   * save a round trip. Purely an optimization; ignoring it is always correct.
   */
  expectWrites?(): void;

  /**
   * Optional: a cheap value that differs once the store has changed, so a
   * poll can skip reading a store that hasn't. It may lag behind a write, so
   * take it BEFORE the read it describes. Null when it isn't known.
   */
  changeToken?(): Promise<string | null>;
}

export interface SearchOptions {
  /** How many matches to return, best first. */
  limit: number;
  types?: RecordType[];
  /** Drop records of this sensitivity before ranking, so they don't use up `limit`. */
  skipSensitivity?: Sensitivity;
}

/** A search match. `score` is higher for a closer match and is not a probability. */
export interface SearchHit {
  record: ContextRecord;
  score: number;
}

export class StoreNotEmptyError extends Error {
  constructor(kind: string) {
    super(`The ${kind} store already has records; import needs an empty store`);
    this.name = "StoreNotEmptyError";
  }
}

/**
 * A backend's own change notification. `start` asks the backend to POST to
 * `address` with `token` when the store changes; calling it again replaces
 * the old one where the backend allows only one (Postgres).
 */
export interface ChangeFeed {
  readonly kind: StorageWatch["kind"];
  start(opts: { id: string; address: string; token: string; expiresAt: Date }): Promise<{ resourceId?: string; expiresAt?: string }>;
  stop(watch: Pick<StorageWatch, "id" | "resourceId">): Promise<void>;
}

/**
 * This store can't send change notifications (say pg_net isn't installed).
 * By default Satchel records that on the store and waits a day, so it is not
 * retried on every request. `blocksStore: false` means this login can't start
 * the feed but another login might, so the failure is not recorded.
 */
export class ChangeFeedUnavailableError extends Error {
  readonly blocksStore: boolean;
  constructor(message: string, opts: { blocksStore?: boolean } = {}) {
    super(message);
    this.name = "ChangeFeedUnavailableError";
    this.blocksStore = opts.blocksStore !== false;
  }
}
