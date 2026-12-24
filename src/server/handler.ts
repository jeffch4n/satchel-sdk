import { createHash } from "node:crypto";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { StorageAdapter } from "../core/adapter.js";
import { Satchel } from "../core/satchel.js";
import { shareGate } from "../core/sharing.js";
import { PostgresAdapter, sharedPostgresPool } from "../adapters/postgres.js";
import type pg from "pg";
import { PrivateNetworkError } from "../core/network.js";
import { GitHubAdapter, GitHubFetchClient } from "../adapters/github.js";
import { googleOAuth2, GoogleSheetsClient, SheetsAdapter, StorageBusyError } from "../adapters/sheets.js";
import {
  accessProblem,
  credentialProblem,
  InvalidCredentialError,
  openCredential,
  openTarget,
  parseKeys,
  type KeyRing,
  type StorageTarget,
} from "./credentials.js";
import { followMove } from "./move.js";
import { ensureWatch } from "./watch.js";
import { eventsCall, handleEventsCall } from "./events.js";
import { signalSetup } from "./signal.js";
import { copyEventSubscriptions } from "../a2a/wake.js";
import type { AgentCredential } from "./credentials.js";
import type { Manifest } from "../core/types.js";
import { buildMcpServer, PRIVATE_SPACE, type SpaceHandle } from "./tools.js";

/** Bounded warm-lambda cache of Google OAuth access tokens (never persisted). */
const accessTokenCache = new Map<string, { token: string; expiry: number }>();
const MAX_TOKEN_CACHE = 200;

function tokenCacheKey(refreshToken: string): string {
  return createHash("sha256").update(refreshToken).digest("base64url");
}

/** Strip sealed tokens and database URLs before anything is written to logs. */
export function redactSecrets(text: string): string {
  return text
    .replace(/(sat1_|spc1_|satw1_|ss1_|st1_|jt1_|satr1_|satc1_|satd1_|sats1_|satt1_|sato1_|sath1_|satg1_)[A-Za-z0-9_-]+/g, "$1[redacted]")
    .replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, "postgres://[redacted]");
}

export interface OpenedStorage {
  adapter: StorageAdapter;
  close?: () => Promise<void>;
}

export interface HandlerDeps {
  /** The 32-byte key (or key ring, primary first) that seals credentials. */
  key: KeyRing;
  /** Connect to the user's storage. Overridable for tests. */
  openStorage: (target: StorageTarget) => Promise<OpenedStorage>;
  /**
   * Public origin, for example `https://satchel.vercel.app`. When set, a 401
   * points MCP clients at this server's OAuth metadata. Empty means "use the
   * request's own origin".
   */
  baseUrl?: string;
  /** Outbound HTTP for A2A wake-ups. Overridable for tests. */
  fetch?: typeof fetch;
  /** DNS lookup used to refuse private addresses. Overridable for tests. */
  resolve?: (host: string) => Promise<string[]>;
  /**
   * Ask the user's storage to notify this server when it changes (a Drive
   * channel or a Postgres trigger), while some agent has a wake-up endpoint.
   * Default on; SATCHEL_STORAGE_WATCH=0 turns it off.
   */
  watch?: boolean;
  /**
   * Where the person approves what their assistants want to share, e.g.
   * `https://satchel.example/api/connect/manage?tab=spaces`. Assistants pass
   * it on. Without it they're told to use `scripts/space.ts held`.
   */
  approvalsUrl?: string;
  /**
   * Run work after the response is sent, such as Vercel's or Cloudflare's
   * `waitUntil`. When set, renewing a store's change notification no longer
   * delays the answer. Without it, that work finishes before the response.
   */
  waitUntil?: (work: Promise<unknown>) => void;
}

/** A store a request touched, to start or renew its change notification afterwards. */
export interface Touched {
  satchel: Satchel;
  target: StorageTarget;
  /** In a shared space: this agent's name there, whose event subscriptions follow its private ones. */
  spaceAgent?: string;
}

/**
 * Finish a request: run `after` (bookkeeping that must not delay the answer)
 * and then `close`. With `waitUntil`, both happen after the response is sent;
 * otherwise they run now, in that order.
 */
export async function finishLater(deps: HandlerDeps, after: (() => Promise<void>) | undefined, close: () => Promise<void>): Promise<void> {
  if (after && deps.waitUntil) {
    deps.waitUntil(after().catch(() => undefined).finally(close));
    return;
  }
  if (after) await after().catch(() => undefined);
  await close();
}

/** After the answer is ready: keep each touched store's change notification in step. Never fails the request. */
export async function keepWatching(req: Request, deps: HandlerDeps, touched: Touched[]): Promise<void> {
  if (deps.watch === false || !touched.length) return;
  const baseUrl = publicOrigin(req, deps.baseUrl);
  await Promise.all(
    touched.map((t) =>
      ensureWatch(t.satchel, t.target, { key: deps.key, baseUrl }).catch((err) =>
        console.error("[satchel/watch]", redactSecrets((err as Error)?.message ?? "")),
      ),
    ),
  );
}

/**
 * A hosted server opens databases from URLs its users paste, so by default it
 * refuses private and local addresses. Self-hosters whose database sits on a
 * private network set SATCHEL_ALLOW_PRIVATE_DATABASES=1.
 */
export function allowPrivateDatabases(env: Record<string, string | undefined> = process.env): boolean {
  return env.SATCHEL_ALLOW_PRIVATE_DATABASES === "1" || env.SATCHEL_ALLOW_PRIVATE_DATABASES === "true";
}

export type StorageErrorCategory = "storage_auth" | "storage_unreachable" | "storage_not_found" | "storage_private_address";

/**
 * Turn a storage failure into a reason an agent can pass on to the person,
 * without secrets. Unknown errors return null and stay generic.
 */
export function describeStorageError(err: unknown): { category: StorageErrorCategory; message: string } | null {
  if (err instanceof PrivateNetworkError) {
    return { category: "storage_private_address", message: "Satchel can't reach this database: it is on a private or local address. Use the database's public connection string." };
  }
  const e = err as { message?: string; code?: string | number; status?: number; response?: { status?: number; data?: { error?: string } } };
  const text = String(e?.message ?? "");
  const status = e?.response?.status ?? e?.status;
  if (e?.response?.data?.error === "invalid_grant" || /invalid_grant/.test(text)) {
    return { category: "storage_auth", message: "Satchel's Google sign-in for this person expired or was removed. Ask them to open Satchel and sign in with Google again." };
  }
  if (e?.code === "28P01" || e?.code === "28000" || /password authentication failed/i.test(text)) {
    return { category: "storage_auth", message: "The database refused Satchel's login. The password may have changed; the person should reconnect Satchel with the new connection string." };
  }
  if (/^GitHub .* failed \((401|403)\)/.test(text)) {
    return { category: "storage_auth", message: "GitHub refused Satchel's token. It may have expired or been revoked; the person should reconnect Satchel with a new token." };
  }
  if (["ENOTFOUND", "ECONNREFUSED", "ETIMEDOUT", "EHOSTUNREACH", "ECONNRESET"].includes(String(e?.code)) || /timeout expired|Connection terminated/i.test(text)) {
    return { category: "storage_unreachable", message: "Satchel couldn't reach this person's storage. The database may be paused or down; try again later." };
  }
  if (status === 404 && /sheets|spreadsheet|drive/i.test(text + JSON.stringify(e?.response?.data ?? ""))) {
    return { category: "storage_not_found", message: "Satchel's Google Sheet is gone or no longer shared. The person should open Satchel and sign in again to make a new one." };
  }
  return null;
}

export interface EnvDepsOptions {
  /**
   * Called for each new Postgres pool the server keeps between requests,
   * e.g. Vercel's `attachDatabasePool`, so idle connections close cleanly.
   */
  onPostgresPool?: (pool: pg.Pool) => void;
}

/** Default deps from environment variables, for deployment. */
export function depsFromEnv(env: Record<string, string | undefined> = process.env, opts: EnvDepsOptions = {}): HandlerDeps {
  return {
    key: parseKeys(env.SATCHEL_SECRET, env.SATCHEL_SECRET_PREVIOUS),
    baseUrl: (env.SATCHEL_URL ?? "").replace(/\/$/, "") || undefined,
    watch: env.SATCHEL_STORAGE_WATCH !== "0" && env.SATCHEL_STORAGE_WATCH !== "false",
    openStorage: async (target) => {
      if (target.kind === "postgres") {
        // A pool kept between requests: a warm instance skips the connection handshake.
        const pool = sharedPostgresPool(target.url, { publicOnly: !allowPrivateDatabases(env), onCreate: opts.onPostgresPool });
        return { adapter: new PostgresAdapter({ connection: pool, schema: target.schema }) };
      }
      if (target.kind === "github") {
        return { adapter: new GitHubAdapter(new GitHubFetchClient(target)) };
      }
      const oauth = await googleOAuth2(env.GOOGLE_CLIENT_ID, env.GOOGLE_CLIENT_SECRET);
      const cacheKey = tokenCacheKey(target.refreshToken);
      const cached = accessTokenCache.get(cacheKey);
      if (cached && cached.expiry > Date.now() + 60_000) {
        oauth.setCredentials({ refresh_token: target.refreshToken, access_token: cached.token, expiry_date: cached.expiry });
      } else {
        oauth.setCredentials({ refresh_token: target.refreshToken });
      }
      oauth.on("tokens", (t) => {
        if (t.access_token && t.expiry_date) {
          if (accessTokenCache.size >= MAX_TOKEN_CACHE) {
            const oldest = accessTokenCache.keys().next().value;
            if (oldest) accessTokenCache.delete(oldest);
          }
          accessTokenCache.set(cacheKey, { token: t.access_token, expiry: t.expiry_date });
        }
      });
      // A new adapter per request, so it may keep what it read for the request:
      // one Sheets read serves every lookup a tool call makes.
      return { adapter: new SheetsAdapter(new GoogleSheetsClient(oauth, target.spreadsheetId), { cache: true }) };
    },
  };
}

/**
 * The credential comes from `Authorization: Bearer sat1_…`, or, for clients
 * that only accept a URL, the last path segment (`/api/mcp/sat1_…`).
 */
export function credentialFrom(req: Request): string | null {
  const header = req.headers.get("authorization");
  if (header?.startsWith("Bearer ")) return header.slice(7).trim();
  const last = new URL(req.url).pathname.split("/").pop() ?? "";
  return last.startsWith("sat1_") ? last : null;
}

/** Origins a token's audience may name: the request host, and SATCHEL_URL when set. */
export function tokenOrigins(req: Request, baseUrl?: string): string[] {
  const origins = [new URL(req.url).origin];
  const configured = (baseUrl ?? "").replace(/\/$/, "");
  if (configured) {
    try {
      origins.push(new URL(configured).origin);
    } catch {
      // A bad SATCHEL_URL must not turn into an open audience.
    }
  }
  return [...new Set(origins)];
}

/** Public origin used in OAuth discovery URLs. */
export function publicOrigin(req: Request, baseUrl?: string): string {
  const configured = (baseUrl ?? "").replace(/\/$/, "");
  if (configured) return configured;
  return new URL(req.url).origin;
}

/**
 * The 401 challenge MCP clients follow to start OAuth. `resource_metadata`
 * is the protected-resource document (RFC 9728). `scope` tells the client
 * what to ask for. An `error` is set only when a token was sent and refused,
 * so a missing token starts sign-in instead of a refresh.
 */
export function bearerChallenge(issuer: string, error?: { error: string; description: string }): string {
  const parts = [
    `Bearer resource_metadata="${issuer}/.well-known/oauth-protected-resource/api/mcp"`,
    `scope="satchel"`,
  ];
  if (error) {
    parts.push(`error="${error.error}"`);
    parts.push(`error_description="${error.description.replace(/["\\]/g, "'").slice(0, 180)}"`);
  }
  return parts.join(", ");
}

const CORS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, accept, mcp-protocol-version, mcp-session-id, last-event-id",
  "access-control-expose-headers": "www-authenticate, mcp-protocol-version, mcp-session-id",
  "access-control-max-age": "86400",
};

function withCors(res: Response): Response {
  const headers = new Headers(res.headers);
  for (const [name, value] of Object.entries(CORS)) headers.set(name, value);
  return new Response(res.body, { status: res.status, headers });
}

const unauthorized = (req: Request, deps: HandlerDeps, message: string, error?: string) =>
  new Response(JSON.stringify({ error: message }), {
    status: 401,
    headers: {
      "content-type": "application/json",
      "cache-control": "no-store",
      "www-authenticate": bearerChallenge(
        publicOrigin(req, deps.baseUrl),
        error ? { error, description: message } : undefined,
      ),
    },
  });

/** Google refused for quota: tell the client when to come back instead of failing with a 500 it retries at once. */
export const busy = (err: StorageBusyError) =>
  new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32000, message: err.message } }), {
    status: 429,
    headers: { "content-type": "application/json", "retry-after": String(err.retryAfterSeconds) },
  });

/** Tools that write to storage. A hint only: a tool missing here still works, with one more read. */
const WRITING_TOOLS = new Set([
  "satchel_write",
  "satchel_forget",
  "satchel_capture",
  "satchel_send_message",
  "satchel_mark_read",
  "satchel_wake_setup",
]);

interface ToolCalls {
  /** Some message in the body is a tools/call. */
  any: boolean;
  /** Some call writes to the user's own (private) storage. */
  writesPrivate: boolean;
  /** Some call writes, possibly to a shared space. */
  writes: boolean;
}

/** What the JSON-RPC body (one message or a batch) asks of storage. */
async function toolCalls(req: Request): Promise<ToolCalls> {
  const none = { any: false, writesPrivate: false, writes: false };
  if (req.method !== "POST") return none;
  try {
    const body: unknown = await req.clone().json();
    const msgs = (Array.isArray(body) ? body : [body]) as { method?: unknown; params?: { name?: unknown; arguments?: { space?: unknown } } }[];
    const calls = msgs.filter((m) => m?.method === "tools/call");
    const writing = calls.filter((m) => WRITING_TOOLS.has(String(m.params?.name)));
    return {
      any: calls.length > 0,
      writes: writing.length > 0,
      writesPrivate: writing.some((m) => {
        const space = m.params?.arguments?.space;
        return space === undefined || space === PRIVATE_SPACE;
      }),
    };
  } catch {
    return none; // not JSON: the MCP transport refuses it without storage
  }
}

/**
 * Handle one MCP request statelessly: open the credential, connect to the
 * user's own storage, answer, disconnect. Nothing is kept between requests.
 */
export async function handleMcpRequest(req: Request, deps: HandlerDeps): Promise<Response> {
  return withCors(await dispatchMcp(req, deps));
}

async function dispatchMcp(req: Request, deps: HandlerDeps): Promise<Response> {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
  const token = credentialFrom(req);
  if (!token) return unauthorized(req, deps, "Missing Satchel credential");
  let cred;
  try {
    cred = openCredential(token, deps.key);
  } catch (err) {
    if (err instanceof InvalidCredentialError) return unauthorized(req, deps, err.message, "invalid_token");
    throw err;
  }
  const blocked = accessProblem(cred, tokenOrigins(req, deps.baseUrl));
  if (blocked === "expired") return unauthorized(req, deps, "Access token expired", "invalid_token");
  if (blocked === "audience") return unauthorized(req, deps, "Token was not issued for this server", "invalid_token");

  const events = await eventsCall(req);
  if (events) {
    try {
      const res = await handleEventsCall(events, cred, deps);
      return res instanceof Response ? res : unauthorized(req, deps, res.problem, "invalid_token");
    } catch (err) {
      return failed(err, events.id);
    }
  }

  let storage = await deps.openStorage(cred.storage);
  const opened: OpenedStorage[] = [storage];
  let after: (() => Promise<void>) | undefined;
  try {
    // Only tool calls touch storage. initialize, tools/list and notifications
    // are answered without reading the user's sheet, which saves quota.
    let shared: SpaceHandle[] = [];
    let satchel = new Satchel(storage.adapter);
    const touched: Touched[] = [];
    const calls = await toolCalls(req);
    if (calls.any) {
      // A write checks the history for its idempotency key: fetch it with the first read.
      if (calls.writesPrivate) storage.adapter.expectWrites?.();
      // If the Satchel moved (say from a Sheet to Postgres), old keys follow it there.
      const followed = await followMove(storage, { key: deps.key, open: deps.openStorage });
      if (followed.storage !== storage) opened.push((storage = followed.storage));
      satchel = new Satchel(storage.adapter);
      // A disconnected agent or a replaced key is refused here, with a reason the agent can pass on.
      const problem = credentialProblem(cred, followed.manifest);
      if (problem) return unauthorized(req, deps, problem, "invalid_token");
      const target = followed.movedTarget ? openTarget(followed.movedTarget, deps.key) : cred.storage;
      if (target) touched.push({ satchel, target });
      shared = await sharedSpaces(satchel, cred.agent, deps, opened, touched, calls.writes);
    }
    const server = buildMcpServer(satchel, cred.agent, { wake: { key: deps.key, fetch: deps.fetch, resolve: deps.resolve }, shared, approvalsUrl: deps.approvalsUrl, wakeScript: () => signalSetup(req, cred, deps) });
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // stateless
      enableJsonResponse: true,
    });
    await server.connect(transport);
    const res = await transport.handleRequest(req);
    // Read the whole body before closing storage, so no tool call is cut off.
    const body = await res.text();
    await server.close();
    if (touched.length) after = () => followUp(req, deps, cred.agent, touched);
    return new Response(body || null, { status: res.status, headers: res.headers });
  } catch (err) {
    return failed(err);
  } finally {
    await finishLater(deps, after, async () => {
      await Promise.all(opened.map((s) => s.close?.().catch(() => undefined)));
    });
  }
}

/** A storage or server failure, as a JSON-RPC error without secrets. */
function failed(err: unknown, id: string | number | null = null): Response {
  if (err instanceof StorageBusyError) return busy(err);
  const msg = redactSecrets((err as Error)?.message ?? "Internal server error");
  console.error("[satchel/mcp]", msg);
  const known = describeStorageError(err);
  const error = known
    ? { code: -32603, message: known.message, data: { category: known.category } }
    : { code: -32603, message: "Internal error. Satchel couldn't finish this request; try again in a minute." };
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, error }), {
    status: 500,
    headers: { "content-type": "application/json" },
  });
}

/** After an answer: give spaces joined since the last subscribe the agent's event subscriptions, then renew watches. */
async function followUp(req: Request, deps: HandlerDeps, agent: string, touched: Touched[]): Promise<void> {
  const spaces = touched.filter((t) => t.spaceAgent);
  const priv = touched.find((t) => !t.spaceAgent);
  if (priv && spaces.length) {
    const from = await priv.satchel.storage.getManifest().catch(() => null);
    if (from) await Promise.all(spaces.map((t) => copyEventSubscriptions(from, agent, t.satchel, t.spaceAgent!).catch(() => false)));
  }
  await keepWatching(req, deps, touched);
}

export interface OpenedAgent {
  satchel: Satchel;
  manifest: Manifest;
  shared: SpaceHandle[];
  /** The private store, then each shared space once opened. */
  touched: Touched[];
  close(): Promise<void>;
}

/**
 * Open the user's own store for one agent, following a move, and check that
 * the agent is still connected. Shared spaces open on demand. `problem` says
 * why the credential no longer works.
 */
export async function openAgent(cred: AgentCredential, deps: HandlerDeps): Promise<OpenedAgent | { problem: string }> {
  const opened = [await deps.openStorage(cred.storage)];
  const close = async () => {
    await Promise.all(opened.map((s) => s.close?.().catch(() => undefined)));
  };
  try {
    const followed = await followMove(opened[0], { key: deps.key, open: deps.openStorage });
    if (followed.storage !== opened[0]) opened.push(followed.storage);
    const problem = followed.manifest ? credentialProblem(cred, followed.manifest) : "This Satchel is empty or gone";
    if (problem || !followed.manifest) {
      await close();
      return { problem: problem ?? "" };
    }
    const satchel = new Satchel(followed.storage.adapter);
    const target = followed.movedTarget ? openTarget(followed.movedTarget, deps.key) : cred.storage;
    const touched: Touched[] = target ? [{ satchel, target }] : [];
    const shared = await sharedSpaces(satchel, cred.agent, deps, opened, touched);
    return { satchel, manifest: followed.manifest, shared, touched, close };
  } catch (err) {
    await close();
    throw err;
  }
}

/**
 * The shared spaces this user joined, listed in their private manifest. Each
 * opens only if a tool call needs it, with this member's own access for that
 * space, so one space's credentials can never reach another.
 */
async function sharedSpaces(
  priv: Satchel,
  agent: string,
  deps: HandlerDeps,
  opened: OpenedStorage[],
  touched: Touched[] = [],
  writes = false,
): Promise<SpaceHandle[]> {
  const manifest = await priv.storage.getManifest();
  const memberId = manifest?.owner?.memberId;
  if (!memberId || !manifest?.spaces?.length) return [];
  const privateGrant = manifest.grants.find((g) => g.agent === agent);
  const ceiling = privateGrant ? { read: privateGrant.read, write: privateGrant.write } : undefined;
  return manifest.spaces.map((link) => {
    let opening: Promise<Satchel> | undefined;
    return {
      id: link.id,
      name: link.name,
      kind: "shared" as const,
      agent: `${memberId}/${agent}`,
      rules: link.rules,
      open: () =>
        (opening ??= (async () => {
          const target = openTarget(link.target, deps.key);
          if (!target) throw new Error("This space's access can't be read; join it again");
          const first = await deps.openStorage(target);
          opened.push(first);
          if (writes) first.adapter.expectWrites?.();
          const { storage, manifest: spaceManifest, movedTarget } = await followMove(first, { key: deps.key, open: deps.openStorage }, memberId);
          if (storage !== first) opened.push(storage);
          if (spaceManifest?.space?.id !== link.id) throw new Error("This space was moved or deleted");
          if (spaceManifest.space.deletedAt) {
            // Its owner deleted it: drop it from this member's Satchel too.
            await priv.unlinkSpace(link.id).catch(() => undefined);
            throw new Error("This space was deleted by its owner");
          }
          // The space moved since this member last used it: keep their own link pointing at the new home.
          if (movedTarget) await priv.linkSpace({ ...link, target: movedTarget }).catch(() => undefined);
          const space = new Satchel(storage.adapter, {
            ceiling,
            // The person's own sharing rules, from their private manifest: assistants can't reach or change them.
            gate: shareGate({ store: priv.storage, space: link, agent }),
          });
          const spaceTarget = movedTarget ? openTarget(movedTarget, deps.key) : target;
          if (spaceTarget) touched.push({ satchel: space, target: spaceTarget, spaceAgent: `${memberId}/${agent}` });
          return space;
        })()),
    };
  });
}
