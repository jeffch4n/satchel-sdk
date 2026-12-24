import { isIP } from "node:net";
import { isPrivateAddress } from "../core/network.js";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { lookup } from "node:dns/promises";
import https from "node:https";
import { monotonicFactory } from "ulid";
import { addressedTo, ALL_AGENTS, memberOf, USER, ValidationError, type Satchel } from "../core/satchel.js";
import type { Manifest, MessageRecord, WakeEndpoint } from "../core/types.js";
import { messageEvent, SECRET_GRACE_MS, signedHeaders, type EventSecret } from "./event-webhook.js";
import { openJson, sealJson } from "../server/credentials.js";
import { A2A_VERSIONS, stateName, toA2AMessage, toA2ATask, type A2AVersion } from "./model.js";

export { isPrivateAddress };

const ulid = monotonicFactory();

/** Most endpoints one agent may register. */
export const MAX_WAKE_ENDPOINTS = 5;
/** Most live MCP Events subscriptions one agent may hold. Apps may open one per chat. */
export const MAX_EVENT_SUBSCRIPTIONS = 10;
/** After this many failures in a row an endpoint is skipped until re-registered. */
export const MAX_WAKE_FAILURES = 10;
/** Per attempt. A2A recommends 10 to 30 seconds; a serverless request can't wait longer. */
export const WAKE_TIMEOUT_MS = 5_000;
/** Max response body bytes read from an Agent Card or A2A wake reply (guards against OOM). */
export const MAX_WAKE_RESPONSE_BYTES = 65_536;

const SECRET_PREFIX = "satw1_";

/** Credentials for the receiver. Stored sealed, never in readable form. */
export interface WakeSecret {
  /** Echoed as X-A2A-Notification-Token so the receiver can check it's from Satchel. */
  token?: string;
  /** Sent as `Authorization: <scheme> <credentials>`. */
  authentication?: { scheme: string; credentials?: string };
}

export interface WakeInput extends WakeSecret {
  url: string;
  mode?: "webhook" | "a2a";
  protocolVersion?: A2AVersion;
}

export interface WakeDeps {
  /** The server key (or key ring, primary first): seals/opens receiver credentials. */
  key: Buffer | Buffer[];
  fetch?: typeof fetch;
  /** Resolve a hostname to IP addresses, to refuse private networks. */
  resolve?: (host: string) => Promise<string[]>;
  timeoutMs?: number;
}

export interface WakeReport {
  /** Agents whose endpoint accepted the wake-up. */
  woken: string[];
  /** Agents with no working endpoint: they see the message when they next check. */
  waiting: string[];
  failed: { agent: string; error: string }[];
}

/** An endpoint Satchel would still call: not failing for good, and not expired. */
export const isLiveEndpoint = (w: WakeEndpoint, now = Date.now()): boolean =>
  (w.failures ?? 0) < MAX_WAKE_FAILURES && (!w.expiresAt || Date.parse(w.expiresAt) > now);

const defaultResolve = async (host: string) => (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);

/** Read at most MAX_WAKE_RESPONSE_BYTES of JSON from a remote wake/card response. */
async function readLimitedJson(res: Response): Promise<unknown> {
  const cl = Number(res.headers.get("content-length") ?? "0");
  if (cl > MAX_WAKE_RESPONSE_BYTES) throw new ValidationError("Wake-up response is too large");
  if (!res.body) return res.json();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_WAKE_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined);
        throw new ValidationError("Wake-up response is too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : null;
}

/**
 * Only public HTTPS endpoints: no credentials in the URL, no localhost, no
 * private, link-local or metadata addresses, checked again on every delivery.
 */
async function resolveAndCheckWakeUrl(raw: string, resolve = defaultResolve): Promise<{ url: URL; addresses: string[] }> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ValidationError("The wake-up URL isn't a valid URL");
  }
  if (url.protocol !== "https:") throw new ValidationError("The wake-up URL must use https");
  if (url.username || url.password) throw new ValidationError("Put credentials in token or authentication, not in the URL");
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    throw new ValidationError("The wake-up URL must be a public address");
  }
  let addresses: string[];
  try {
    addresses = isIP(host) ? [host] : await resolve(host);
  } catch {
    throw new ValidationError(`Can't resolve ${host}`);
  }
  if (!addresses.length || addresses.some(isPrivateAddress)) throw new ValidationError("The wake-up URL must be a public address");
  return { url, addresses };
}

export async function checkWakeUrl(raw: string, resolve = defaultResolve): Promise<URL> {
  return (await resolveAndCheckWakeUrl(raw, resolve)).url;
}

const grantOf = async (satchel: Satchel, agent: string) => grantOfManifest(satchel, await satchel.storage.getManifest(), agent);

async function grantOfManifest(satchel: Satchel, manifest: Manifest | null, agent: string) {
  let grant = manifest?.grants.find((g) => g.agent === agent);
  if (!grant && manifest?.space?.kind === "shared") {
    // In a shared space a member's agents have their role's access without an
    // explicit grant; give this one an entry so its endpoints have a home.
    const access = await satchel.access(agent);
    if (access) manifest.grants.push((grant = { agent, read: [...access.read], write: [...access.write] }));
  }
  if (!manifest || !grant) throw new ValidationError(`"${agent}" isn't connected to this Satchel`);
  if (!grant.read.includes("message")) throw new ValidationError(`"${agent}" can't read messages, so there's nothing to wake it for`);
  return { manifest, grant };
}

/** The agent's wake-up endpoints, without their sealed credentials. */
export async function listWake(satchel: Satchel, agent: string): Promise<WakeEndpoint[]> {
  const { grant } = await grantOf(satchel, agent);
  return (grant.wake ?? []).map(publicView);
}

export const publicView = ({ secret, ...rest }: WakeEndpoint): WakeEndpoint & { hasCredentials: boolean } => ({
  ...rest,
  hasCredentials: !!secret,
});

/**
 * Register (or replace, for the same URL and mode) where to wake `agent`.
 * For mode "a2a", an Agent Card URL is resolved to its JSON-RPC endpoint.
 */
export async function addWake(satchel: Satchel, agent: string, input: WakeInput, deps: WakeDeps): Promise<WakeEndpoint> {
  if (agent === USER) throw new ValidationError("The user is reached through the app, not a wake-up endpoint");
  const mode = input.mode ?? "webhook";
  let version = input.protocolVersion ?? "1.0";
  if (!A2A_VERSIONS.includes(version)) throw new ValidationError(`protocolVersion must be one of ${A2A_VERSIONS.join(", ")}`);
  let url = (await checkWakeUrl(input.url, deps.resolve)).toString();
  if (mode === "a2a" && /\/\.well-known\/agent(-card)?\.json$/.test(new URL(url).pathname)) {
    ({ url, version } = await endpointFromCard(url, input.protocolVersion, deps));
  }
  const secret: WakeSecret = {};
  if (input.token) secret.token = input.token;
  if (input.authentication?.scheme) secret.authentication = input.authentication;

  const { manifest, grant } = await grantOf(satchel, agent);
  const others = (grant.wake ?? []).filter((w) => !(w.url === url && w.mode === mode));
  if (others.filter((w) => w.mode !== "events").length >= MAX_WAKE_ENDPOINTS) throw new ValidationError(`An agent can have at most ${MAX_WAKE_ENDPOINTS} wake-up endpoints; remove one first`);
  const endpoint: WakeEndpoint = { id: ulid(), mode, url, protocolVersion: version, createdAt: new Date().toISOString() };
  if (Object.keys(secret).length) endpoint.secret = sealJson(secret, deps.key, SECRET_PREFIX);
  grant.wake = [...others, endpoint];
  await satchel.storage.setManifest(manifest);
  return endpoint;
}

export async function removeWake(satchel: Satchel, agent: string, id: string): Promise<boolean> {
  const { manifest, grant } = await grantOf(satchel, agent);
  const before = grant.wake?.length ?? 0;
  grant.wake = (grant.wake ?? []).filter((w) => w.id !== id && w.url !== id);
  if (grant.wake.length === before) return false;
  if (!grant.wake.length) delete grant.wake;
  await satchel.storage.setManifest(manifest);
  return true;
}

export interface EventSubscriptionInput {
  /** Derived by the server; the same subscriber, callback and event always give the same id. */
  id: string;
  url: string;
  secret: string;
  expiresAt: string;
  verifiedAt: string;
}

/** Save (or renew, for the same id) an MCP Events subscription for `agent`. */
export async function addEventSubscription(satchel: Satchel, agent: string, input: EventSubscriptionInput, deps: WakeDeps): Promise<WakeEndpoint> {
  const { manifest, grant } = await grantOf(satchel, agent);
  const now = Date.now();
  const old = grant.wake?.find((w) => w.id === input.id && w.mode === "events");
  const before = old ? eventTarget(old, deps) : null;
  const target: EventSecret = { url: input.url, secret: input.secret };
  if (before && before.secret !== input.secret) target.previous = { secret: before.secret, until: new Date(now + SECRET_GRACE_MS).toISOString() };
  else if (before?.previous && Date.parse(before.previous.until) > now) target.previous = before.previous;
  const others = (grant.wake ?? []).filter((w) => w.id !== input.id && !(w.expiresAt && Date.parse(w.expiresAt) <= now));
  if (others.filter((w) => w.mode === "events").length >= MAX_EVENT_SUBSCRIPTIONS) {
    throw new ValidationError(`An assistant can have at most ${MAX_EVENT_SUBSCRIPTIONS} event subscriptions; end one first`);
  }
  const endpoint: WakeEndpoint = {
    id: input.id,
    mode: "events",
    url: new URL(input.url).origin,
    protocolVersion: "1.0",
    secret: sealJson(target, deps.key, SECRET_PREFIX),
    createdAt: old?.createdAt ?? new Date(now).toISOString(),
    expiresAt: input.expiresAt,
    verifiedAt: input.verifiedAt,
  };
  grant.wake = [...others, endpoint];
  await satchel.storage.setManifest(manifest);
  return endpoint;
}

/** Open an events subscription's sealed callback and secret. */
export const eventTarget = (w: WakeEndpoint, deps: Pick<WakeDeps, "key">): EventSecret | null =>
  w.secret ? openJson<EventSecret>(w.secret, deps.key, SECRET_PREFIX) : null;

const eventEndpoints = (list: WakeEndpoint[] | undefined, now: number) =>
  (list ?? []).filter((w) => w.mode === "events" && !(w.expiresAt && Date.parse(w.expiresAt) <= now));

/**
 * Give a shared space the same events subscriptions the agent has in its own
 * Satchel, so one subscription covers every space, including ones joined
 * later, and ending it ends it everywhere. Writes only when they differ.
 */
export async function copyEventSubscriptions(from: Manifest | null, agent: string, space: Satchel, spaceAgent: string): Promise<boolean> {
  const now = Date.now();
  const want = eventEndpoints(from?.grants.find((g) => g.agent === agent)?.wake, now);
  const manifest = await space.storage.getManifest();
  if (!manifest || manifest.movedTo || manifest.space?.deletedAt) return false;
  const all = manifest.grants.find((g) => g.agent === spaceAgent)?.wake ?? [];
  const have = all.filter((w) => w.mode === "events");
  const mark = (w: WakeEndpoint) => `${w.id} ${w.expiresAt} ${w.secret}`;
  if (want.length === have.length && want.every((w) => have.some((h) => mark(h) === mark(w)))) return false;
  if (want.length && !(await space.access(spaceAgent))?.read.includes("message")) return false;
  const { grant } = await grantOfManifest(space, manifest, spaceAgent);
  const next = [...all.filter((w) => w.mode !== "events"), ...want.map(({ failures, lastError, lastErrorAt, ...w }) => w)];
  if (next.length) grant.wake = next;
  else delete grant.wake;
  await space.storage.setManifest(manifest);
  return true;
}

/** Pick the JSON-RPC interface from an A2A Agent Card (1.0 or 0.3). */
async function endpointFromCard(cardUrl: string, want: A2AVersion | undefined, deps: WakeDeps): Promise<{ url: string; version: A2AVersion }> {
  const res = await timedFetch(deps, cardUrl, { headers: { accept: "application/json" } });
  if (!res.ok) throw new ValidationError(`Couldn't read the Agent Card (HTTP ${res.status})`);
  const card = (await readLimitedJson(res)) as {
    supportedInterfaces?: { url: string; protocolBinding: string; protocolVersion: string }[];
    url?: string;
    preferredTransport?: string;
    additionalInterfaces?: { url: string; transport: string }[];
  };
  const options: { url: string; version: A2AVersion }[] = [];
  for (const i of card.supportedInterfaces ?? []) {
    const v = A2A_VERSIONS.find((x) => i.protocolVersion?.startsWith(x));
    if (i.protocolBinding === "JSONRPC" && v) options.push({ url: i.url, version: v });
  }
  if (card.url && (card.preferredTransport ?? "JSONRPC") === "JSONRPC") options.push({ url: card.url, version: "0.3" });
  for (const i of card.additionalInterfaces ?? []) if (i.transport === "JSONRPC") options.push({ url: i.url, version: "0.3" });
  const pick = options.find((o) => !want || o.version === want) ?? options[0];
  if (!pick) throw new ValidationError("That Agent Card has no JSON-RPC interface Satchel can call");
  await checkWakeUrl(pick.url, deps.resolve);
  return pick;
}

/** Pinned HTTPS request using the already-validated IP (prevents TOCTOU DNS rebinding). */
function pinnedHttpsFetch(url: URL, ip: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const family = isIP(ip) === 6 ? 6 : 4;
  return new Promise((resolve, reject) => {
    const req = https.request(
      url,
      {
        method: init.method ?? "GET",
        headers: init.headers as Record<string, string> | undefined,
        timeout: timeoutMs,
        lookup: (_hostname, opts, cb) => {
          if (typeof opts === "object" && opts && "all" in opts && opts.all) {
            (cb as (err: null, addrs: { address: string; family: number }[]) => void)(null, [{ address: ip, family }]);
          } else {
            (cb as (err: null, address: string, family: number) => void)(null, ip, family);
          }
        },
      },
      (res) => {
        const status = res.statusCode ?? 500;
        if (status >= 300 && status < 400) {
          res.resume();
          reject(new ValidationError("Wake-up endpoints cannot redirect"));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.byteLength;
          if (total > MAX_WAKE_RESPONSE_BYTES) {
            res.destroy();
            reject(new ValidationError("Wake-up response is too large"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          const headers = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (typeof v === "string") headers.set(k, v);
            else if (Array.isArray(v)) headers.set(k, v.join(", "));
          }
          const body = Buffer.concat(chunks);
          resolve(new Response(status === 204 || status === 304 ? null : body, { status, headers }));
        });
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new Error("Wake-up timed out")));
    req.on("error", reject);
    if (typeof init.body === "string") req.write(init.body);
    req.end();
  });
}

async function timedFetch(deps: WakeDeps, url: string, init: RequestInit): Promise<Response> {
  const { url: parsed, addresses } = await resolveAndCheckWakeUrl(url, deps.resolve);
  const timeoutMs = deps.timeoutMs ?? WAKE_TIMEOUT_MS;
  if (deps.fetch) {
    return deps.fetch(url, {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  }
  return pinnedHttpsFetch(parsed, addresses[0], init, timeoutMs);
}

/** The agents a message should wake: its recipient, or every agent for "*", never the sender. */
async function recipientsOf(satchel: Satchel, m: MessageRecord): Promise<string[]> {
  if (m.to === USER) return [];
  const manifest = await satchel.storage.getManifest();
  if (manifest?.space?.kind === "shared") {
    // A shared space: the agents with entries in this space's manifest that the
    // message is addressed to, plus any addressed member who has none (they
    // can't be woken, so they're reported as waiting under their member id).
    const members = manifest.members ?? [];
    const agents = manifest.grants
      .map((g) => g.agent)
      .filter((a) => a !== m.source.agent && members.some((x) => x.memberId === memberOf(a)) && addressedTo(m, a));
    if (memberOf(m.to) && !agents.includes(m.to) && members.some((x) => x.memberId === memberOf(m.to))) agents.push(m.to);
    for (const x of members) {
      const addressed = m.to === x.memberId || ((m.to === "all" || m.to === ALL_AGENTS) && x.memberId !== memberOf(m.source.agent));
      if (addressed && !agents.some((a) => memberOf(a) === x.memberId)) agents.push(x.memberId);
    }
    return agents;
  }
  const all = await satchel.recipients();
  return (m.to === ALL_AGENTS ? all : all.filter((a) => a === m.to)).filter((a) => a !== m.source.agent);
}

/**
 * What a recipient is sent. A reply to something the recipient sent updates
 * that task (A2A status update); anything else arrives as a new task.
 */
function webhookBody(m: MessageRecord, original: MessageRecord | null, agent: string, v: A2AVersion): unknown {
  if (original && original.source.agent === agent) {
    const task = toA2ATask(original, [m], v, { viewer: agent });
    if (v === "0.3") return task;
    return {
      statusUpdate: {
        taskId: original.id,
        contextId: task.contextId,
        status: { state: stateName("completed", v), timestamp: m.createdAt, message: toA2AMessage(m, v, agent) },
        metadata: task.metadata,
      },
    };
  }
  const task = toA2ATask(m, [], v, { viewer: agent });
  return v === "0.3" ? task : { task };
}

/** For mode "a2a": the message, sent to the agent's own A2A server. */
function sendMessageBody(m: MessageRecord, agent: string, v: A2AVersion): unknown {
  const message = toA2AMessage(m, v, agent);
  // From the receiving server's side, Satchel is the client: role user.
  message.role = v === "0.3" ? "user" : "ROLE_USER";
  const from = m.source.agent === USER ? "the user" : m.source.agent;
  const text = `Satchel message from ${from}${m.title && m.title !== m.body.split("\n")[0] ? ` (${m.title})` : ""}:\n\n${m.body}`;
  message.parts = [v === "0.3" ? { kind: "text", text } : { text }];
  delete message.taskId; // the receiver's task ids are its own
  return {
    jsonrpc: "2.0",
    id: m.id,
    method: v === "0.3" ? "message/send" : "SendMessage",
    params: { message, configuration: v === "0.3" ? { blocking: false } : { returnImmediately: true } },
  };
}

async function deliver(
  endpoint: WakeEndpoint,
  m: MessageRecord,
  original: MessageRecord | null,
  agent: string,
  deps: WakeDeps,
  manifest: Manifest | null = null,
): Promise<void> {
  if (endpoint.mode === "events") {
    const target = eventTarget(endpoint, deps);
    if (!target) throw new Error("its saved credentials can't be opened; subscribe again");
    const event = messageEvent(m, manifest);
    const body = JSON.stringify(event);
    // OpenAI's guide wants webhook-id to equal eventId, which is unique per message here.
    await post(deps, target.url, () => signedHeaders(target, event.eventId, endpoint.id, body), body);
    return;
  }
  const secret = endpoint.secret ? openJson<WakeSecret>(endpoint.secret, deps.key, SECRET_PREFIX) : null;
  if (endpoint.secret && !secret) throw new Error("its saved credentials can't be opened; register it again");
  const v = endpoint.protocolVersion;
  const headers: Record<string, string> = {
    "content-type": endpoint.mode === "webhook" && v === "1.0" ? "application/a2a+json" : "application/json",
    "a2a-version": v,
    "user-agent": "Satchel (A2A)",
  };
  if (secret?.authentication) headers.authorization = `${secret.authentication.scheme} ${secret.authentication.credentials ?? ""}`.trim();
  if (secret?.token) headers["x-a2a-notification-token"] = secret.token;
  const body = JSON.stringify(endpoint.mode === "a2a" ? sendMessageBody(m, agent, v) : webhookBody(m, original, agent, v));

  await post(deps, endpoint.url, () => headers, body, async (res) => {
    if (endpoint.mode !== "a2a") return;
    const reply = (await readLimitedJson(res).catch(() => null)) as { error?: { message?: string } } | null;
    if (reply?.error) throw new Error(`A2A error: ${reply.error.message ?? "unknown"}`);
  });
}

/** POST with one retry on network errors, 5xx and 429. `headers` is asked again for each attempt. */
async function post(deps: WakeDeps, url: string, headers: () => Record<string, string>, body: string, accepted?: (res: Response) => Promise<void>): Promise<void> {
  let lastError = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 500));
    try {
      const res = await timedFetch(deps, url, { method: "POST", headers: headers(), body });
      if (res.ok) {
        await accepted?.(res);
        return;
      }
      lastError = `HTTP ${res.status}`;
      if (res.status < 500 && res.status !== 429) break; // the receiver said no; retrying won't help
    } catch (err) {
      if (err instanceof ValidationError) throw err;
      lastError = (err as Error).message;
      if (lastError.startsWith("A2A error")) break;
    }
  }
  throw new Error(lastError || "no response");
}

/**
 * Ask a callback to prove it wants deliveries: it must echo a one-time
 * challenge. Returns why it didn't, or null when it did.
 */
export async function verifyCallback(target: EventSecret, subscriptionId: string, deps: WakeDeps): Promise<"challenge_failed" | "timeout" | "connection_refused" | "http_4xx" | "http_5xx" | null> {
  const challenge = randomBytes(24).toString("base64url");
  const body = JSON.stringify({ type: "verification", challenge });
  const headers = signedHeaders(target, `msg_verification_${randomBytes(12).toString("hex")}`, subscriptionId, body);
  let res: Response;
  try {
    res = await timedFetch(deps, target.url, { method: "POST", headers, body });
  } catch (err) {
    if (err instanceof ValidationError) throw err;
    return /time/i.test(`${(err as Error).name} ${(err as Error).message}`) ? "timeout" : "connection_refused";
  }
  if (!res.ok) return res.status >= 500 ? "http_5xx" : "http_4xx";
  const reply = (await readLimitedJson(res).catch(() => null)) as { challenge?: unknown } | null;
  const given = Buffer.from(typeof reply?.challenge === "string" ? reply.challenge : "");
  const want = Buffer.from(challenge);
  return given.length === want.length && timingSafeEqual(given, want) ? null : "challenge_failed";
}

/**
 * Wake every recipient of `m` that registered an endpoint. Delivery is
 * attempted at least once (one retry on network errors and 5xx) and runs
 * before the request returns, since a serverless function may be frozen
 * after it answers. Failures are counted in the user's manifest.
 */
export async function wakeRecipients(satchel: Satchel, m: MessageRecord, deps: WakeDeps): Promise<WakeReport> {
  const report: WakeReport = { woken: [], waiting: [], failed: [] };
  const manifest = await satchel.storage.getManifest();
  if (!manifest) return report;
  const original = m.replyTo ? await satchel.findMessage(USER, m.replyTo) : null;
  const outcomes = new Map<string, { ok: boolean; error?: string }>();

  await Promise.all(
    (await recipientsOf(satchel, m)).map(async (agent) => {
      const endpoints = (manifest.grants.find((g) => g.agent === agent)?.wake ?? []).filter((w) => isLiveEndpoint(w));
      if (!endpoints.length) return void report.waiting.push(agent);
      const results = await Promise.all(
        endpoints.map(async (w) => {
          try {
            await deliver(w, m, original?.type === "message" ? original : null, agent, deps, manifest);
            outcomes.set(w.id, { ok: true });
            return null;
          } catch (err) {
            const error = (err as Error).message.slice(0, 200);
            outcomes.set(w.id, { ok: false, error });
            return error;
          }
        }),
      );
      if (results.some((e) => e === null)) report.woken.push(agent);
      else report.failed.push({ agent, error: results.join("; ") });
    }),
  );

  // Record failures (and clear them on success) on a fresh copy of the manifest.
  const changed = [...outcomes].some(([id, o]) => !o.ok || manifest.grants.some((g) => g.wake?.some((w) => w.id === id && w.failures)));
  if (changed) {
    (satchel.storage as { invalidateCache?: () => void }).invalidateCache?.();
    const fresh = await satchel.storage.getManifest();
    if (fresh) {
      const at = new Date().toISOString();
      for (const g of fresh.grants) {
        for (const w of g.wake ?? []) {
          const o = outcomes.get(w.id);
          if (!o) continue;
          if (o.ok) {
            delete w.failures;
            delete w.lastError;
            delete w.lastErrorAt;
          } else {
            w.failures = (w.failures ?? 0) + 1;
            w.lastError = o.error;
            w.lastErrorAt = at;
          }
        }
      }
      await satchel.storage.setManifest(fresh).catch(() => undefined);
    }
  }
  report.woken.sort();
  report.waiting.sort();
  return report;
}

/** Send a test wake-up to one endpoint, so an agent can check its setup. */
export async function testWake(satchel: Satchel, agent: string, id: string, deps: WakeDeps): Promise<{ ok: boolean; error?: string }> {
  const { grant } = await grantOf(satchel, agent);
  const endpoint = grant.wake?.find((w) => w.id === id || w.url === id);
  if (!endpoint) throw new ValidationError(`No wake-up endpoint ${id}`);
  const at = new Date().toISOString();
  const ping: MessageRecord = {
    id: `ping-${ulid()}`,
    type: "message",
    title: "Satchel test wake-up",
    body: "This is a test from Satchel. Nothing to do.",
    version: 1,
    status: "suggested",
    sensitivity: "normal",
    source: { agent: "satchel" },
    createdAt: at,
    updatedAt: at,
    to: agent,
    expiresAt: at,
    readBy: [],
  };
  try {
    await deliver(endpoint, ping, null, agent, deps, await satchel.storage.getManifest());
    return { ok: true };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

/** One line for the sending agent: who was woken, who will see it later, and when to involve the person. */
export function describeDelivery(m: MessageRecord, r: WakeReport): string {
  if (m.to === USER) return "Saved for the user; they'll see it in the Satchel app.";
  const parts: string[] = [];
  if (r.woken.length) parts.push(`Woke ${r.woken.join(", ")}.`);
  const later = [...r.waiting, ...r.failed.map((f) => f.agent)];
  if (later.length) {
    parts.push(
      `${later.join(", ")} can't be woken right now, so ${later.length > 1 ? "they'll" : "it'll"} see it on ${later.length > 1 ? "their" : "its"} next scheduled check or when the user next talks to ${later.length > 1 ? "them" : "it"}. ` +
        "If it's urgent, ask the user to mention it there.",
    );
  }
  if (!parts.length) parts.push("No other assistant can read messages yet.");
  return parts.join(" ");
}
