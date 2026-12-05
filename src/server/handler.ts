import { createHash } from "node:crypto";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { auth as googleAuth } from "@googleapis/sheets";
import type { StorageAdapter } from "../core/adapter.js";
import { Satchel } from "../core/satchel.js";
import { PostgresAdapter } from "../adapters/postgres.js";
import { GitHubAdapter, GitHubFetchClient } from "../adapters/github.js";
import { GoogleSheetsClient, SheetsAdapter, StorageBusyError } from "../adapters/sheets.js";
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
import { buildMcpServer, type SpaceHandle } from "./tools.js";

/** Bounded warm-lambda cache of Google OAuth access tokens (never persisted). */
const accessTokenCache = new Map<string, { token: string; expiry: number }>();
const MAX_TOKEN_CACHE = 200;

function tokenCacheKey(refreshToken: string): string {
  return createHash("sha256").update(refreshToken).digest("base64url");
}

/** Strip sealed tokens and database URLs before anything is written to logs. */
export function redactSecrets(text: string): string {
  return text
    .replace(/(sat1_|spc1_|satw1_|ss1_|st1_|jt1_|satr1_|satc1_|satd1_|sats1_|satt1_|sato1_)[A-Za-z0-9_-]+/g, "$1[redacted]")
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
}

/** Default deps from environment variables, for deployment. */
export function depsFromEnv(env: Record<string, string | undefined> = process.env): HandlerDeps {
  return {
    key: parseKeys(env.SATCHEL_SECRET, env.SATCHEL_SECRET_PREVIOUS),
    baseUrl: (env.SATCHEL_URL ?? "").replace(/\/$/, "") || undefined,
    openStorage: async (target) => {
      if (target.kind === "postgres") {
        const adapter = new PostgresAdapter({ connection: target.url, schema: target.schema });
        return { adapter, close: () => adapter.close() };
      }
      if (target.kind === "github") {
        return { adapter: new GitHubAdapter(new GitHubFetchClient(target)) };
      }
      const oauth = new googleAuth.OAuth2(env.GOOGLE_CLIENT_ID, env.GOOGLE_CLIENT_SECRET);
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

/** True if the JSON-RPC body (one message or a batch) includes a tools/call. */
async function callsTools(req: Request): Promise<boolean> {
  if (req.method !== "POST") return false;
  try {
    const body: unknown = await req.clone().json();
    const msgs = Array.isArray(body) ? body : [body];
    return msgs.some((m) => (m as { method?: unknown })?.method === "tools/call");
  } catch {
    return false; // not JSON: the MCP transport refuses it without storage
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

  let storage = await deps.openStorage(cred.storage);
  const opened: OpenedStorage[] = [storage];
  try {
    // Only tool calls touch storage. initialize, tools/list and notifications
    // are answered without reading the user's sheet, which saves quota.
    let shared: SpaceHandle[] = [];
    let satchel = new Satchel(storage.adapter);
    if (await callsTools(req)) {
      // If the Satchel moved (say from a Sheet to Postgres), old keys follow it there.
      const followed = await followMove(storage, { key: deps.key, open: deps.openStorage });
      if (followed.storage !== storage) opened.push((storage = followed.storage));
      satchel = new Satchel(storage.adapter);
      // A disconnected agent or a replaced key is refused here, with a reason the agent can pass on.
      const problem = credentialProblem(cred, followed.manifest);
      if (problem) return unauthorized(req, deps, problem, "invalid_token");
      shared = await sharedSpaces(satchel, cred.agent, deps, opened);
    }
    const server = buildMcpServer(satchel, cred.agent, { wake: { key: deps.key, fetch: deps.fetch, resolve: deps.resolve }, shared });
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // stateless
      enableJsonResponse: true,
    });
    await server.connect(transport);
    const res = await transport.handleRequest(req);
    // Read the whole body before closing storage, so no tool call is cut off.
    const body = await res.text();
    await server.close();
    return new Response(body || null, { status: res.status, headers: res.headers });
  } catch (err) {
    if (err instanceof StorageBusyError) return busy(err);
    const msg = redactSecrets((err as Error)?.message ?? "Internal server error");
    console.error("[satchel/mcp]", msg);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32603, message: "Internal error" } }), {
      status: 500,
      headers: { "content-type": "application/json" },
    });
  } finally {
    await Promise.all(opened.map((s) => s.close?.().catch(() => undefined)));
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
      open: () =>
        (opening ??= (async () => {
          const target = openTarget(link.target, deps.key);
          if (!target) throw new Error("This space's access can't be read; join it again");
          const first = await deps.openStorage(target);
          opened.push(first);
          const { storage, manifest: space, movedTarget } = await followMove(first, { key: deps.key, open: deps.openStorage }, memberId);
          if (storage !== first) opened.push(storage);
          if (space?.space?.id !== link.id) throw new Error("This space was moved or deleted");
          if (space.space.deletedAt) {
            // Its owner deleted it: drop it from this member's Satchel too.
            await priv.unlinkSpace(link.id).catch(() => undefined);
            throw new Error("This space was deleted by its owner");
          }
          // The space moved since this member last used it: keep their own link pointing at the new home.
          if (movedTarget) await priv.linkSpace({ ...link, target: movedTarget }).catch(() => undefined);
          return new Satchel(storage.adapter, { ceiling });
        })()),
    };
  });
}
