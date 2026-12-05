import {
  StoreNotEmptyError,
  VersionConflictError,
  type LogFilter,
  type PutResult,
  type RecordWrite,
  type SearchHit,
  type SearchOptions,
  type StorageAdapter,
} from "../core/adapter.js";
import { keywordSearch } from "../core/recall.js";
import { isCurrent, type ContextRecord, type LogEvent, type Manifest, type RecordType } from "../core/types.js";

const clone = <T>(value: T): T => structuredClone(value);

/**
 * In-memory reference adapter. Used in tests and as the simplest example
 * for anyone writing their own adapter.
 */
export class MemoryAdapter implements StorageAdapter {
  readonly kind = "memory";
  private manifest: Manifest | null = null;
  private records = new Map<string, ContextRecord>();
  private log: LogEvent[] = [];

  async init(): Promise<void> {}

  async getManifest(): Promise<Manifest | null> {
    return this.manifest && clone(this.manifest);
  }

  async setManifest(manifest: Manifest): Promise<void> {
    this.manifest = clone(manifest);
  }

  async list(type?: RecordType): Promise<ContextRecord[]> {
    return [...this.records.values()]
      .filter((r) => !type || r.type === type)
      .sort((a, b) => a.id.localeCompare(b.id))
      .map(clone);
  }

  /** Keyword match. There is no index; the store is already in memory. */
  async search(query: string, opts: SearchOptions): Promise<SearchHit[]> {
    return keywordSearch((await this.list()).filter(isCurrent), query, opts);
  }

  async get(id: string): Promise<ContextRecord | null> {
    const record = this.records.get(id);
    return record ? clone(record) : null;
  }

  async put(record: ContextRecord, ifVersion: number, event: LogEvent): Promise<PutResult> {
    const { replayed } = await this.apply([{ record, ifVersion, event }]);
    if (replayed) return { record: clone(this.records.get(record.id) ?? record), replayed: true };
    return { record: clone(record), replayed: false };
  }

  async apply(writes: RecordWrite[]): Promise<{ replayed: boolean }> {
    if (!writes.length) return { replayed: false };
    if (this.seen(writes[0].event.idempotencyKey)) return { replayed: true };
    for (const w of writes) this.checkVersion(w.record.id, w.ifVersion, w.record.type);
    for (const w of writes) {
      this.records.set(w.record.id, clone(w.record));
      this.log.push(clone(w.event));
    }
    return { replayed: false };
  }

  async remove(id: string, ifVersion: number, event: LogEvent): Promise<{ replayed: boolean }> {
    if (this.seen(event.idempotencyKey)) return { replayed: true };
    this.checkVersion(id, ifVersion);
    this.records.delete(id);
    this.log.push(clone(event));
    return { replayed: false };
  }

  async appendLog(event: LogEvent): Promise<void> {
    if (!this.seen(event.idempotencyKey)) this.log.push(clone(event));
  }

  async readLog(filter?: LogFilter): Promise<LogEvent[]> {
    let events = this.log;
    if (filter?.recordId) events = events.filter((e) => e.recordId === filter.recordId);
    if (filter?.action) events = events.filter((e) => e.action === filter.action);
    if (filter?.since) events = events.filter((e) => e.at >= filter.since!);
    if (filter?.limit && events.length > filter.limit) events = events.slice(-filter.limit);
    return events.map(clone);
  }

  async importAll(records: ContextRecord[], log: LogEvent[]): Promise<void> {
    if (this.records.size > 0) throw new StoreNotEmptyError(this.kind);
    for (const r of records) this.records.set(r.id, clone(r));
    this.log.push(...log.map(clone));
  }

  async clear(): Promise<void> {
    this.manifest = null;
    this.records.clear();
    this.log = [];
  }

  private seen(key: string): boolean {
    return this.log.some((e) => e.idempotencyKey === key);
  }

  private checkVersion(id: string, ifVersion: number, type?: ContextRecord["type"]): void {
    const current = this.records.get(id) ?? null;
    if ((current?.version ?? 0) !== ifVersion || (type && current && current.type !== type)) {
      throw new VersionConflictError(id, ifVersion, current && clone(current));
    }
  }
}
