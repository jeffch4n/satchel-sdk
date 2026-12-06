import { VersionConflictError, type StorageAdapter } from "../core/adapter.js";
import { exportFiles, importFiles } from "../core/files.js";
import { isPrivateHostname } from "../core/network.js";
import { SYSTEM, ValidationError } from "../core/satchel.js";
import type { LogEvent, Manifest, MovedTo } from "../core/types.js";
import { StorageBusyError } from "../adapters/sheets.js";
import { openTarget, type KeyRing, type StorageTarget } from "./credentials.js";

/**
 * Moving a Satchel (private or shared) from one backend to another, e.g. a
 * beginner's Google Sheet to their own Postgres or Supabase, in one step:
 *
 *   1. Lock: the old store's manifest gets `lockedUntil`. The server refuses
 *      tool calls on a locked store with a 429 and Retry-After, so assistants
 *      wait a few seconds instead of writing into a store being copied.
 *   2. Settle: wait a moment so a write already under way lands first.
 *   3. Copy everything (records, versions, history, grants, messages and
 *      their read state), then replay any log event the copy missed.
 *   4. Point the old store at the new one (`movedTo`, sealed). Old keys keep
 *      working: the server follows the pointer, so no assistant needs a new
 *      key. The old store stays as it was, as a frozen backup.
 *
 * If anything fails before step 4, the lock is lifted, the new store is
 * emptied again, and nothing changed.
 */

export interface MoveOptions {
  from: StorageAdapter;
  /** The new home. Must be empty. */
  to: StorageAdapter;
  /** Sealed access to the new home (sealTarget), for the owner or private user. */
  target: string;
  /** Shared spaces: each other member's own sealed access, by memberId. */
  members?: Record<string, string>;
  /** Shown to the user, e.g. "Postgres at db.example.supabase.co". Never include a password. */
  label?: string;
  /** Adjust the manifest the new home gets, e.g. to record members' database logins. */
  finalize?: (manifest: Manifest) => Manifest;
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Wait after locking so writes already under way land before the copy. Default 4 s. */
  settleMs?: number;
  /** How long the lock holds if the move dies partway. Default 2 minutes. */
  lockMs?: number;
}

export interface MoveResult {
  records: number;
  events: number;
  /** Log events written during the copy and replayed onto the new home. */
  caughtUp: number;
}

/** A store being moved refuses requests for a moment; clients see a 429 with Retry-After. */
export class StorageMovingError extends StorageBusyError {
  constructor(retryAfterSeconds: number) {
    super(retryAfterSeconds);
    this.message = `This Satchel is moving to a new database. Try again in about ${retryAfterSeconds} seconds.`;
    this.name = "StorageMovingError";
  }
}

/** Throws unless `to` holds no Satchel yet. Creates its tables if missing. */
export async function checkEmpty(to: StorageAdapter): Promise<void> {
  await to.init();
  if ((await to.getManifest()) || (await to.list()).length) {
    throw new ValidationError("That database already holds a Satchel here. Pick another schema, or empty this one first.");
  }
}

const strip = (m: Manifest): Manifest => {
  const { lockedUntil: _l, movedTo: _m, ...rest } = m;
  return rest;
};

export async function moveStore(o: MoveOptions): Promise<MoveResult> {
  const now = o.clock ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const start = await o.from.getManifest();
  if (!start) throw new ValidationError("There's nothing to move yet");
  if (start.movedTo) throw new ValidationError("This Satchel already moved");
  if (start.lockedUntil && Date.parse(start.lockedUntil) > now()) {
    throw new ValidationError("A move is already under way. Give it two minutes, then reload.");
  }
  await checkEmpty(o.to);

  await o.from.setManifest({ ...start, lockedUntil: new Date(now() + (o.lockMs ?? 120_000)).toISOString() });
  let committed = false;
  try {
    await sleep(o.settleMs ?? 4000);
    // Copy records and history, then write the manifest once. Adapters that
    // count every setManifest bump the version when the lock is taken; that
    // bump is bookkeeping, so the new home keeps the version the user had.
    const files = await exportFiles(o.from);
    const latest = strip((await o.from.getManifest()) ?? start);
    if (
      latest.manifestVersion !== undefined &&
      start.manifestVersion !== undefined &&
      latest.manifestVersion === start.manifestVersion + 1
    ) {
      latest.manifestVersion = start.manifestVersion;
    }
    const home = o.finalize ? o.finalize(structuredClone(latest)) : latest;
    files["manifest.json"] = JSON.stringify(home);
    await importFiles(o.to, files);
    let caughtUp = await catchUp(o.from, o.to, { prune: true });
    const movedTo: MovedTo = {
      kind: o.to.kind,
      at: new Date(now()).toISOString(),
      target: o.target,
      ...(o.members && Object.keys(o.members).length ? { members: o.members } : {}),
      ...(o.label ? { label: o.label } : {}),
    };
    // The source keeps the version its own adapter counted, including the lock.
    const onSource = strip((await o.from.getManifest()) ?? start);
    await o.from.setManifest({ ...onSource, movedTo });
    committed = true;

    // A write that read the manifest before the lock may still have landed. Carry it over.
    caughtUp += await catchUp(o.from, o.to, { prune: false });
    const after = await o.from.getManifest();
    // ...and if it rewrote the manifest, it dropped the pointer: put it back.
    if (!after?.movedTo) await o.from.setManifest({ ...strip(after ?? onSource), movedTo });
    return { records: (await o.to.list()).length, events: (await o.to.readLog()).length, caughtUp };
  } catch (err) {
    if (committed) throw err;
    const m = await o.from.getManifest().catch(() => null);
    if (m) await o.from.setManifest(strip(m)).catch(() => undefined);
    await o.to.clear?.().catch(() => undefined);
    throw err;
  }
}

/**
 * Replay onto `to` every log event of `from` it lacks, with the same
 * idempotency keys. Before the switch-over (`prune`), also drop records the
 * source no longer has. A replay that would overwrite a newer write is kept
 * as a conflict in the log instead, so nothing is lost.
 */
async function catchUp(from: StorageAdapter, to: StorageAdapter, opts: { prune: boolean }): Promise<number> {
  const have = new Set((await to.readLog()).map((e) => e.idempotencyKey));
  const missing = (await from.readLog()).filter((e) => !have.has(e.idempotencyKey));
  for (const e of missing) await replay(to, e);
  if (opts.prune) {
    const keep = new Set((await from.list()).map((r) => r.id));
    for (const r of await to.list()) {
      if (keep.has(r.id)) continue;
      await to.remove(r.id, r.version, {
        at: new Date().toISOString(),
        action: "delete",
        recordId: r.id,
        recordType: r.type,
        agent: SYSTEM,
        version: r.version,
        idempotencyKey: `move:${r.id}:${r.version}`,
      });
    }
  }
  return missing.length;
}

async function replay(to: StorageAdapter, e: LogEvent): Promise<void> {
  const asConflict = () => to.appendLog({ ...e, action: "conflict", idempotencyKey: `${e.idempotencyKey}:move` });
  try {
    if ((e.action === "create" || e.action === "update") && e.record) {
      await to.put(e.record, e.action === "create" ? 0 : e.record.version - 1, e);
    } else if (e.action === "delete") {
      const current = await to.get(e.recordId);
      if (current && current.version <= e.version) await to.remove(e.recordId, current.version, e);
      else if (current) await asConflict();
      else await to.appendLog(e);
    } else {
      await to.appendLog(e);
    }
  } catch (err) {
    if (!(err instanceof VersionConflictError)) throw err;
    await asConflict();
  }
}

/** What the server needs to follow a moved store. */
export interface FollowDeps<S extends { adapter: StorageAdapter; close?: () => Promise<void> }> {
  key: KeyRing;
  open: (target: StorageTarget) => Promise<S>;
  clock?: () => number;
}

export interface Followed<S> {
  /** The store to use: the new home if it moved, else the one given. */
  storage: S;
  manifest: Manifest | null;
  /** Set when it moved: the sealed access that was followed. */
  movedTarget?: string;
  /** Set when it moved: the pointer that was followed. */
  movedTo?: MovedTo;
}

/**
 * Read a store's manifest and, if it moved, open its new home instead. A
 * store being moved throws StorageMovingError. For a shared space pass the
 * caller's memberId, so each member reaches it with their own login.
 */
export async function followMove<S extends { adapter: StorageAdapter; close?: () => Promise<void> }>(
  storage: S,
  deps: FollowDeps<S>,
  memberId?: string,
): Promise<Followed<S>> {
  const manifest = await storage.adapter.getManifest();
  const moved = manifest?.movedTo;
  if (!moved) {
    const until = manifest?.lockedUntil ? Date.parse(manifest.lockedUntil) - (deps.clock ?? Date.now)() : 0;
    if (until > 0) throw new StorageMovingError(Math.min(30, Math.max(2, Math.ceil(until / 1000))));
    return { storage, manifest };
  }
  let sealed = moved.target;
  if (manifest?.space?.kind === "shared" && memberId) {
    const owner = manifest.members?.find((m) => m.role === "owner")?.memberId;
    const own = moved.members?.[memberId];
    if (own) sealed = own;
    else if (memberId !== owner) throw new ValidationError("This space moved, and you weren't a member when it did. Ask its owner to invite you again.");
  }
  const target = openTarget(sealed, deps.key);
  if (!target) throw new Error("This Satchel moved, but its new address can't be read with this server's key");
  const next = await deps.open(target);
  await storage.close?.().catch(() => undefined);
  return { storage: next, manifest: await next.adapter.getManifest(), movedTarget: sealed, movedTo: moved };
}

/** "postgres://user:pw@db.x.supabase.co:5432/postgres" → "db.x.supabase.co"; never the password. */
export function postgresLabel(url: string, schema?: string): string {
  let host = "your database";
  try {
    host = new URL(url).hostname || host;
  } catch {
    // keep the generic label
  }
  return `Postgres at ${host}${schema && schema !== "satchel" ? `, schema ${schema}` : ""}`;
}

/** Validate a pasted connection URL. Returns it trimmed. */
export function checkPostgresUrl(raw: string, options: { publicOnly?: boolean } = {}): string {
  const url = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ValidationError("That doesn't look like a connection URL. It starts with postgresql://");
  }
  if (!/^postgres(ql)?:$/.test(parsed.protocol) || !parsed.hostname) {
    throw new ValidationError("That doesn't look like a Postgres connection URL. It starts with postgresql://");
  }
  if (url.includes("[YOUR-PASSWORD]") || url.includes("[password]")) {
    throw new ValidationError("Put your database password into the URL in place of [YOUR-PASSWORD].");
  }
  if (options.publicOnly) {
    const hostParam = parsed.searchParams.get("host") ?? parsed.searchParams.get("hostaddr");
    if (isPrivateHostname(parsed.hostname) || (hostParam !== null && (hostParam.startsWith("/") || isPrivateHostname(hostParam)))) {
      throw new ValidationError("Use your database's public address. Satchel can't connect to local or private network addresses.");
    }
  }
  return url;
}
