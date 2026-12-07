import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { ChangeFeedUnavailableError, VersionConflictError } from "../core/adapter.js";
import { Satchel, USER } from "../core/satchel.js";
import type { Manifest, MessageRecord, StorageWatch } from "../core/types.js";
import { MAX_WAKE_FAILURES, wakeRecipients, type WakeDeps, type WakeReport } from "../a2a/wake.js";
import { openJson, sealJson, type KeyRing, type StorageTarget } from "./credentials.js";
import { describeStorageError, publicOrigin, redactSecrets, type HandlerDeps } from "./handler.js";

/**
 * Storage change notifications: the user's storage itself tells Satchel when
 * it changes, so a message written straight into storage (by a script, a
 * self-hosted server, another app) still wakes its recipients, without
 * polling. Satchel's own sends wake recipients on the spot and mark the
 * message `wokenAt`, so they are skipped here.
 *
 * Stateless: the notification URL carries the store's access sealed with the
 * server key (`sath1_`), and the channel id, expiry and Drive resource id
 * live in the store's own manifest (`watch`). Drive channels last a day at
 * most, so Satchel renews them lazily, whenever an agent calls it or a
 * notification arrives. There is no list of users for a cron job to walk.
 */

const HOOK_PREFIX = "sath1_";
/** Drive allows a file channel at most a day. */
export const DRIVE_WATCH_MS = 24 * 3_600_000 - 60_000;
/** Renew a Drive channel when less than this is left. */
export const RENEW_BEFORE_MS = 12 * 3_600_000;
/** Remake a Postgres trigger this often, so it follows key rotation. */
export const TRIGGER_REFRESH_MS = 30 * 86_400_000;
/** After a store said it can't send notifications, try again after this long. */
export const UNAVAILABLE_RETRY_MS = 86_400_000;
/** Only messages this recent are woken from a notification, so turning it on doesn't replay old mail. */
export const WAKE_WINDOW_MS = 86_400_000;
/** Most messages one notification wakes, so a request stays short. */
export const MAX_WAKES_PER_NOTIFICATION = 10;

interface HookTarget {
  v: 1;
  /** The channel or trigger id this URL was made for. */
  id: string;
  storage: StorageTarget;
}

export interface WatchDeps {
  key: KeyRing;
  /** Public https origin of this server, e.g. https://satchel.example. */
  baseUrl: string;
  clock?: () => number;
}

/** The value Drive echoes as X-Goog-Channel-Token and pg_net sends as X-Satchel-Hook-Token. */
export function hookToken(key: KeyRing, id: string): string {
  const primary = Array.isArray(key) ? key[0] : key;
  return createHmac("sha256", primary).update(`satchel-hook:${id}`).digest("base64url");
}

function tokenMatches(key: KeyRing, id: string, token: string | null): boolean {
  if (!token) return false;
  const given = Buffer.from(token);
  for (const k of Array.isArray(key) ? key : [key]) {
    const want = Buffer.from(hookToken(k, id));
    if (want.length === given.length && timingSafeEqual(want, given)) return true;
  }
  return false;
}

/** True while some agent in this store has a wake-up endpoint that still works. */
export function wantsWatch(manifest: Manifest | null): boolean {
  return !!manifest?.grants.some((g) => g.wake?.some((w) => (w.failures ?? 0) < MAX_WAKE_FAILURES));
}

export type WatchOutcome = "started" | "renewed" | "stopped" | "unchanged" | "unavailable";

/**
 * Start, renew or stop this store's change notification, as needed. Cheap
 * when nothing is due: it reads the manifest (usually already loaded for the
 * request) and returns. Call it after a request that touched the store.
 */
export async function ensureWatch(satchel: Satchel, target: StorageTarget, deps: WatchDeps): Promise<WatchOutcome> {
  const storage = satchel.storage;
  const feed = storage.changeFeed;
  const manifest = await storage.getManifest();
  if (!manifest || manifest.movedTo || manifest.space?.deletedAt) return "unchanged";
  const now = (deps.clock ?? Date.now)();
  const current = manifest.watch;

  if (!wantsWatch(manifest)) {
    if (!current) return "unchanged";
    if (feed && current.kind === feed.kind && !current.unavailable) await feed.stop(current).catch(() => undefined);
    delete manifest.watch;
    await storage.setManifest(manifest);
    return "stopped";
  }
  if (!feed || !deps.baseUrl.startsWith("https://")) return "unchanged";

  if (current?.kind === feed.kind) {
    const age = now - Date.parse(current.createdAt);
    if (current.unavailable) {
      if (age < UNAVAILABLE_RETRY_MS) return "unavailable";
    } else if (current.expiresAt ? Date.parse(current.expiresAt) - now > RENEW_BEFORE_MS : age < TRIGGER_REFRESH_MS) {
      return "unchanged";
    }
  }

  const id = randomUUID();
  const hook: HookTarget = { v: 1, id, storage: target };
  const address = `${deps.baseUrl.replace(/\/$/, "")}/api/hooks/${sealJson(hook, deps.key, HOOK_PREFIX)}`;
  const createdAt = new Date(now).toISOString();
  let next: StorageWatch;
  try {
    const started = await feed.start({ id, address, token: hookToken(deps.key, id), expiresAt: new Date(now + DRIVE_WATCH_MS) });
    next = { kind: feed.kind, id, createdAt, ...started };
    if (!next.resourceId) delete next.resourceId;
    if (!next.expiresAt) delete next.expiresAt;
  } catch (err) {
    if (!(err instanceof ChangeFeedUnavailableError)) throw err;
    // A shared-space member often cannot start this while the owner can.
    // Recording the failure would change watch.id, so the next notification
    // looks stale, and a Drive renewal would stop the channel that still works.
    if ((current && !current.unavailable) || !err.blocksStore) return "unchanged";
    next = { kind: feed.kind, id, createdAt, unavailable: err.message.slice(0, 300) };
  }
  manifest.watch = next;
  try {
    await storage.setManifest(manifest);
  } catch (err) {
    // Someone else changed the manifest meanwhile; drop this channel, the next request tries again.
    if (!next.unavailable) await feed.stop(next).catch(() => undefined);
    if (err instanceof VersionConflictError) return "unchanged";
    throw err;
  }
  // A Postgres trigger was replaced in place; a Drive channel has to be stopped.
  if (current && current.kind === "drive" && feed.kind === "drive" && !current.unavailable) await feed.stop(current).catch(() => undefined);
  if (next.unavailable) return "unavailable";
  return current && !current.unavailable ? "renewed" : "started";
}

/**
 * Wake the recipients of recent messages that no Satchel server has woken
 * yet. Each message is claimed first (its `wokenAt` set under a version
 * check, with a fixed idempotency key), so two notifications racing never
 * wake anyone twice.
 */
export async function wakeFromStorage(
  satchel: Satchel,
  wake: WakeDeps,
  opts: { ids?: string[]; clock?: () => number } = {},
): Promise<WakeReport[]> {
  const storage = satchel.storage;
  if (!wantsWatch(await storage.getManifest())) return [];
  const now = (opts.clock ?? Date.now)();
  const at = new Date(now).toISOString();
  const after = new Date(now - WAKE_WINDOW_MS).toISOString();
  const candidates = opts.ids?.length
    ? (await Promise.all(opts.ids.slice(0, MAX_WAKES_PER_NOTIFICATION).map((id) => storage.get(id)))).filter((r) => !!r)
    : await storage.list("message");
  const due = candidates
    .filter(
      (m): m is MessageRecord =>
        m.type === "message" && !m.wokenAt && m.to !== USER && !m.forgottenAt && m.createdAt >= after && m.expiresAt > at,
    )
    .sort((a, b) => a.id.localeCompare(b.id))
    .slice(0, MAX_WAKES_PER_NOTIFICATION);

  const reports: WakeReport[] = [];
  for (const m of due) {
    const claimed: MessageRecord = { ...m, wokenAt: at, version: m.version + 1 };
    try {
      const { replayed } = await storage.put(claimed, m.version, {
        at,
        action: "update",
        recordId: m.id,
        recordType: "message",
        agent: "satchel",
        version: claimed.version,
        idempotencyKey: `wake:${m.id}`,
        record: claimed,
      });
      if (replayed) continue; // another notification got it first
    } catch (err) {
      if (err instanceof VersionConflictError) continue;
      throw err;
    }
    reports.push(await wakeRecipients(satchel, claimed, wake));
  }
  return reports;
}

const ok = (body: unknown = { ok: true }) =>
  new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const refuse = (status: number, error: string) =>
  new Response(JSON.stringify({ error }), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

/** Drive resource states that can mean new rows. */
const DRIVE_CHANGES = new Set(["update", "add", "untrash"]);

/**
 * POST /api/hooks/sath1_…: a change notification from Google Drive (headers
 * only) or from the Postgres trigger (JSON body). Checks that it's genuine,
 * opens the store, wakes recipients of new messages, and renews the
 * channel if it's due. Answers 200 once the notification is accepted, even
 * if waking fails, so the sender doesn't retry in a loop: the messages are
 * saved either way and agents see them on their next check.
 */
export async function handleStorageHook(req: Request, deps: HandlerDeps): Promise<Response> {
  if (req.method !== "POST") return refuse(405, "POST only");
  const sealed = new URL(req.url).pathname.split("/").pop() ?? "";
  const hook = openJson<HookTarget>(sealed, deps.key, HOOK_PREFIX);
  if (!hook || hook.v !== 1 || !hook.id || !hook.storage) return refuse(404, "Unknown hook");

  let ids: string[] | undefined;
  const channel = req.headers.get("x-goog-channel-id");
  if (channel !== null) {
    if (channel !== hook.id || !tokenMatches(deps.key, hook.id, req.headers.get("x-goog-channel-token"))) return refuse(401, "Not a Satchel channel");
    const state = req.headers.get("x-goog-resource-state") ?? "";
    // "sync" opens every channel and can arrive before Satchel has saved it.
    if (!DRIVE_CHANGES.has(state)) return ok();
  } else {
    if (!tokenMatches(deps.key, hook.id, req.headers.get("x-satchel-hook-token"))) return refuse(401, "Not a Satchel hook");
    const body = (await req.json().catch(() => null)) as { hook?: unknown; id?: unknown } | null;
    if (body?.hook !== hook.id) return refuse(401, "Not a Satchel hook");
    if (typeof body.id === "string" && body.id.length <= 64) ids = [body.id];
  }

  let opened;
  try {
    opened = await deps.openStorage(hook.storage);
  } catch (err) {
    console.error("[satchel/hooks]", redactSecrets((err as Error)?.message ?? "open failed"));
    return ok({ ok: false });
  }
  try {
    const satchel = new Satchel(opened.adapter);
    const manifest = await opened.adapter.getManifest();
    // A channel Satchel has since replaced or dropped: ignore it. A Drive channel ends within a day on its own.
    if (manifest?.watch?.id !== hook.id || manifest.movedTo) return ok({ ok: true, stale: true });
    const reports = await wakeFromStorage(satchel, { key: deps.key, fetch: deps.fetch, resolve: deps.resolve }, { ids });
    if (deps.watch !== false) {
      await ensureWatch(satchel, hook.storage, { key: deps.key, baseUrl: publicOrigin(req, deps.baseUrl) }).catch((err) =>
        console.error("[satchel/hooks] renew", redactSecrets((err as Error)?.message ?? "")),
      );
    }
    return ok({ ok: true, woken: reports.flatMap((r) => r.woken) });
  } catch (err) {
    const known = describeStorageError(err);
    console.error("[satchel/hooks]", known?.category ?? "", redactSecrets((err as Error)?.message ?? "failed"));
    return ok({ ok: false });
  } finally {
    await opened.close?.().catch(() => undefined);
  }
}
