import { createHash } from "node:crypto";
import {
  StoreNotEmptyError,
  VersionConflictError,
  type LogFilter,
  type PutResult,
  type RecordWrite,
  type StorageAdapter,
} from "../core/adapter.js";
import { markdownToRecord, recordToMarkdown, stableJson } from "../core/files.js";
import { RECORD_TYPES, type ContextRecord, type LogEvent, type Manifest, type RecordType } from "../core/types.js";

const FOLDERS: Record<RecordType, string> = {
  preference: "preferences",
  memory: "memories",
  thread: "threads",
  message: "messages",
};

export interface GitHubFile {
  path: string;
  content: string;
  sha: string;
}

/** Minimal GitHub Contents API contract. `GitHubFetchClient` talks to GitHub; `FakeGitHubClient` is for tests. */
export interface GitHubClient {
  getFile(path: string): Promise<GitHubFile | null>;
  listDir(dir: string): Promise<{ path: string; sha: string }[]>;
  /** Write a file; if `sha` is given, GitHub enforces atomic CAS (409 on mismatch). */
  putFile(path: string, content: string, message: string, sha?: string): Promise<string>;
  deleteFile(path: string, message: string, sha: string): Promise<void>;
}

export class GitHubConflictError extends Error {
  constructor(path: string) {
    super(`GitHub SHA conflict on ${path}`);
    this.name = "GitHubConflictError";
  }
}

export interface GitHubClientOptions {
  owner: string;
  repo: string;
  token: string;
  branch?: string;
  /** Optional subfolder inside the repo, e.g. "satchel". */
  prefix?: string;
  fetch?: typeof fetch;
}

/** Zero-dependency GitHub Contents API client using native fetch. */
export class GitHubFetchClient implements GitHubClient {
  private readonly base: string;
  private readonly prefix: string;
  private readonly branch?: string;
  private readonly headers: Record<string, string>;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: GitHubClientOptions) {
    this.base = `https://api.github.com/repos/${encodeURIComponent(opts.owner)}/${encodeURIComponent(opts.repo)}/contents`;
    this.prefix = (opts.prefix ?? "").replace(/^\/+|\/+$/g, "");
    this.branch = opts.branch;
    this.fetchImpl = opts.fetch ?? fetch;
    this.headers = {
      authorization: `Bearer ${opts.token}`,
      accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "Satchel",
    };
  }

  private full(path: string): string {
    const clean = path.replace(/^\/+/, "");
    return this.prefix ? `${this.prefix}/${clean}` : clean;
  }

  private url(path: string, withRef = false): string {
    const encoded = this.full(path).split("/").map(encodeURIComponent).join("/");
    const ref = withRef && this.branch ? `?ref=${encodeURIComponent(this.branch)}` : "";
    return `${this.base}/${encoded}${ref}`;
  }

  async getFile(path: string): Promise<GitHubFile | null> {
    const res = await this.fetchImpl(this.url(path, true), { headers: this.headers });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`GitHub GET ${path} failed (${res.status})`);
    const data = (await res.json()) as { content?: string; sha: string };
    const content = Buffer.from((data.content ?? "").replace(/\n/g, ""), "base64").toString("utf8");
    return { path, content, sha: data.sha };
  }

  async listDir(dir: string): Promise<{ path: string; sha: string }[]> {
    const res = await this.fetchImpl(this.url(dir, true), { headers: this.headers });
    if (res.status === 404) return [];
    if (!res.ok) throw new Error(`GitHub list ${dir} failed (${res.status})`);
    const data = (await res.json()) as { type: string; name: string; sha: string }[];
    if (!Array.isArray(data)) return [];
    return data.filter((e) => e.type === "file").map((e) => ({ path: `${dir}/${e.name}`, sha: e.sha }));
  }

  async putFile(path: string, content: string, message: string, sha?: string): Promise<string> {
    const body: Record<string, unknown> = {
      message,
      content: Buffer.from(content, "utf8").toString("base64"),
    };
    if (sha) body.sha = sha;
    if (this.branch) body.branch = this.branch;
    const res = await this.fetchImpl(this.url(path), {
      method: "PUT",
      headers: { ...this.headers, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (res.status === 409 || res.status === 422) throw new GitHubConflictError(path);
    if (!res.ok) throw new Error(`GitHub PUT ${path} failed (${res.status})`);
    const data = (await res.json()) as { content: { sha: string } };
    return data.content.sha;
  }

  async deleteFile(path: string, message: string, sha: string): Promise<void> {
    const body: Record<string, unknown> = { message, sha };
    if (this.branch) body.branch = this.branch;
    const res = await this.fetchImpl(this.url(path), {
      method: "DELETE",
      headers: { ...this.headers, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (res.status === 409 || res.status === 422) throw new GitHubConflictError(path);
    if (!res.ok && res.status !== 404) throw new Error(`GitHub DELETE ${path} failed (${res.status})`);
  }
}

/** In-memory GitHub Contents API simulator with real SHA CAS enforcement for tests. */
export class FakeGitHubClient implements GitHubClient {
  files = new Map<string, { content: string; sha: string }>();

  private shaOf(content: string): string {
    return createHash("sha1").update(`blob ${Buffer.byteLength(content)}\0${content}`).digest("hex");
  }

  async getFile(path: string): Promise<GitHubFile | null> {
    const f = this.files.get(path);
    return f ? { path, content: f.content, sha: f.sha } : null;
  }

  async listDir(dir: string): Promise<{ path: string; sha: string }[]> {
    const prefix = `${dir}/`;
    const out: { path: string; sha: string }[] = [];
    for (const [path, f] of this.files) {
      if (path.startsWith(prefix) && !path.slice(prefix.length).includes("/")) {
        out.push({ path, sha: f.sha });
      }
    }
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  async putFile(path: string, content: string, _message: string, sha?: string): Promise<string> {
    const existing = this.files.get(path);
    if (sha && existing?.sha !== sha) throw new GitHubConflictError(path);
    if (!sha && existing) throw new GitHubConflictError(path);
    const nextSha = this.shaOf(content);
    this.files.set(path, { content, sha: nextSha });
    return nextSha;
  }

  async deleteFile(path: string, _message: string, sha: string): Promise<void> {
    const existing = this.files.get(path);
    if (!existing) return;
    if (existing.sha !== sha) throw new GitHubConflictError(path);
    this.files.delete(path);
  }
}

/**
 * Git-backed Markdown storage adapter. Stores records in the exact portable
 * layout from `files.ts` (`manifest.json`, `preferences/<id>.md`, `log/<YYYY-MM>.jsonl`)
 * and uses Git blob SHAs for atomic compare-and-swap.
 */
export class GitHubAdapter implements StorageAdapter {
  readonly kind = "github";

  constructor(private readonly client: GitHubClient) {}

  async init(): Promise<void> {}

  async getManifest(): Promise<Manifest | null> {
    const f = await this.client.getFile("manifest.json");
    return f ? (JSON.parse(f.content) as Manifest) : null;
  }

  async setManifest(manifest: Manifest): Promise<void> {
    const existingFile = await this.client.getFile("manifest.json");
    const existing = existingFile ? (JSON.parse(existingFile.content) as Manifest) : null;
    if (existing && manifest.manifestVersion !== undefined && (existing.manifestVersion ?? 0) !== manifest.manifestVersion) {
      throw new VersionConflictError("manifest", manifest.manifestVersion, null);
    }
    const next: Manifest = {
      ...manifest,
      manifestVersion: existing ? (existing.manifestVersion ?? 0) + 1 : (manifest.manifestVersion ?? 1),
    };
    try {
      await this.client.putFile("manifest.json", stableJson(next, 2) + "\n", "satchel: update manifest", existingFile?.sha);
    } catch (err) {
      if (err instanceof GitHubConflictError) throw new VersionConflictError("manifest", manifest.manifestVersion ?? 0, null);
      throw err;
    }
  }

  async list(type?: RecordType): Promise<ContextRecord[]> {
    const types: readonly RecordType[] = type ? [type] : RECORD_TYPES;
    const out: ContextRecord[] = [];
    for (const t of types) {
      const entries = await this.client.listDir(FOLDERS[t]);
      const files = await Promise.all(entries.filter((e) => e.path.endsWith(".md")).map((e) => this.client.getFile(e.path)));
      for (const f of files) {
        if (f) out.push(markdownToRecord(f.content));
      }
    }
    return out.sort((a, b) => a.id.localeCompare(b.id));
  }

  async get(id: string): Promise<ContextRecord | null> {
    return (await this.find(id))?.record ?? null;
  }

  async put(record: ContextRecord, ifVersion: number, event: LogEvent): Promise<PutResult> {
    const { replayed } = await this.apply([{ record, ifVersion, event }]);
    if (!replayed) return { record, replayed: false };
    return { record: (await this.get(record.id)) ?? record, replayed: true };
  }

  async apply(writes: RecordWrite[]): Promise<{ replayed: boolean }> {
    if (!writes.length) return { replayed: false };
    if (await this.seen(writes[0].event.idempotencyKey)) return { replayed: true };
    // Pre-validate every version before mutating any file.
    const checked: { write: RecordWrite; found: { record: ContextRecord; path: string; sha: string } | null }[] = [];
    for (const w of writes) {
      const found = await this.find(w.record.id);
      if ((found?.record.version ?? 0) !== w.ifVersion) {
        throw new VersionConflictError(w.record.id, w.ifVersion, found?.record ?? null);
      }
      if (found && found.record.type !== w.record.type) {
        throw new VersionConflictError(w.record.id, w.ifVersion, found.record);
      }
      checked.push({ write: w, found });
    }
    for (const { write: w, found } of checked) {
      const path = `${FOLDERS[w.record.type]}/${w.record.id}.md`;
      try {
        await this.client.putFile(path, recordToMarkdown(w.record), `satchel: ${w.event.action} ${w.record.type} ${w.record.id}`, found?.sha);
      } catch (err) {
        if (err instanceof GitHubConflictError) {
          throw new VersionConflictError(w.record.id, w.ifVersion, await this.get(w.record.id));
        }
        throw err;
      }
      await this.appendLog(w.event);
    }
    return { replayed: false };
  }

  async remove(id: string, ifVersion: number, event: LogEvent): Promise<{ replayed: boolean }> {
    if (await this.seen(event.idempotencyKey)) return { replayed: true };
    const found = await this.find(id);
    if (!found || found.record.version !== ifVersion) {
      throw new VersionConflictError(id, ifVersion, found?.record ?? null);
    }
    try {
      await this.client.deleteFile(found.path, `satchel: delete ${found.record.type} ${id}`, found.sha);
    } catch (err) {
      if (err instanceof GitHubConflictError) {
        throw new VersionConflictError(id, ifVersion, await this.get(id));
      }
      throw err;
    }
    await this.appendLog(event);
    return { replayed: false };
  }

  async appendLog(event: LogEvent): Promise<void> {
    const path = `log/${event.at.slice(0, 7)}.jsonl`;
    const line = stableJson(event) + "\n";
    for (let attempt = 0; attempt < 3; attempt++) {
      const existing = await this.client.getFile(path);
      if (existing && existing.content.includes(`"idempotencyKey":${JSON.stringify(event.idempotencyKey)}`)) return;
      try {
        await this.client.putFile(path, (existing?.content ?? "") + line, `satchel: log ${event.action} ${event.recordId}`, existing?.sha);
        return;
      } catch (err) {
        if (!(err instanceof GitHubConflictError) || attempt === 2) throw err;
      }
    }
  }

  async readLog(filter?: LogFilter): Promise<LogEvent[]> {
    const entries = await this.client.listDir("log");
    const files = await Promise.all(entries.filter((e) => e.path.endsWith(".jsonl")).map((e) => this.client.getFile(e.path)));
    let events: LogEvent[] = [];
    for (const f of files) {
      if (!f) continue;
      for (const line of f.content.split("\n")) {
        if (line.trim()) events.push(JSON.parse(line) as LogEvent);
      }
    }
    events.sort((a, b) => a.at.localeCompare(b.at));
    if (filter?.recordId) events = events.filter((e) => e.recordId === filter.recordId);
    if (filter?.action) events = events.filter((e) => e.action === filter.action);
    if (filter?.since) events = events.filter((e) => e.at >= filter.since!);
    if (filter?.limit && events.length > filter.limit) events = events.slice(-filter.limit);
    return events;
  }

  async importAll(records: ContextRecord[], log: LogEvent[]): Promise<void> {
    if ((await this.list()).length > 0) throw new StoreNotEmptyError(this.kind);
    for (const r of records) {
      await this.client.putFile(`${FOLDERS[r.type]}/${r.id}.md`, recordToMarkdown(r), `satchel: import ${r.type} ${r.id}`);
    }
    const byMonth = new Map<string, string>();
    for (const e of log) {
      const path = `log/${e.at.slice(0, 7)}.jsonl`;
      byMonth.set(path, (byMonth.get(path) ?? "") + stableJson(e) + "\n");
    }
    for (const [path, content] of byMonth) {
      const existing = await this.client.getFile(path);
      await this.client.putFile(path, (existing?.content ?? "") + content, `satchel: import ${path}`, existing?.sha);
    }
  }

  async clear(): Promise<void> {
    const manifest = await this.client.getFile("manifest.json");
    if (manifest) await this.client.deleteFile("manifest.json", "satchel: clear manifest", manifest.sha);
    for (const dir of [...Object.values(FOLDERS), "log"]) {
      for (const e of await this.client.listDir(dir)) {
        await this.client.deleteFile(e.path, `satchel: clear ${e.path}`, e.sha);
      }
    }
  }

  private async find(id: string): Promise<{ record: ContextRecord; path: string; sha: string } | null> {
    for (const t of RECORD_TYPES) {
      const path = `${FOLDERS[t]}/${id}.md`;
      const f = await this.client.getFile(path);
      if (f) return { record: markdownToRecord(f.content), path, sha: f.sha };
    }
    return null;
  }

  private async seen(key: string): Promise<boolean> {
    const events = await this.readLog();
    return events.some((e) => e.idempotencyKey === key);
  }
}
