import { captureFacts, captureSummary } from "../core/capture.js";
import { ALL_AGENTS, Satchel, ValidationError, AccessDeniedError } from "../core/satchel.js";
import type { MessageRecord } from "../core/types.js";
import { bearerChallenge, busy, credentialFrom, finishLater, keepWatching, publicOrigin, redactSecrets, tokenOrigins, type HandlerDeps } from "../server/handler.js";
import { StorageBusyError } from "../adapters/sheets.js";
import { accessProblem, credentialProblem, InvalidCredentialError, openCredential, openTarget } from "../server/credentials.js";
import { followMove } from "../server/move.js";
import {
  contextOf,
  parseState,
  taskState,
  textOf,
  toA2ATask,
  type A2AMessage,
  type A2AVersion,
} from "./model.js";
import { addWake, describeDelivery, listWake, publicView, removeWake, wakeRecipients, type WakeDeps, type WakeInput } from "./wake.js";

export type A2AHandlerDeps = HandlerDeps;

// JSON-RPC and A2A error codes (A2A 1.0 §5.4, §9.5).
const E = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  taskNotFound: -32001,
  taskNotCancelable: -32002,
  unsupported: -32004,
  contentType: -32005,
  noExtendedCard: -32007,
  version: -32009,
} as const;

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

type Id = string | number | null;
type Params = Record<string, unknown>;

const rpc = (id: Id, body: { result: unknown } | { error: { code: number; message: string } }, v?: A2AVersion) =>
  new Response(JSON.stringify({ jsonrpc: "2.0", id, ...body }), {
    status: 200,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...(v ? { "a2a-version": v } : {}) },
  });

/**
 * Which A2A version a request speaks. The A2A-Version header (or query
 * parameter) decides; a client that sends none is 0.3 by the spec, unless it
 * calls a 1.0 method name, in which case it's a 1.0 client that left it out.
 */
function versionOf(req: Request, method: string): A2AVersion {
  const raw = req.headers.get("a2a-version") ?? new URL(req.url).searchParams.get("A2A-Version") ?? "";
  if (!raw.trim()) return /^[A-Z]/.test(method) ? "1.0" : "0.3";
  const v = raw.trim().split(".").slice(0, 2).join(".");
  if (v === "1" || v === "1.0") return "1.0";
  if (v === "0.3") return "0.3";
  throw new RpcError(E.version, `A2A version ${raw} isn't supported; use 1.0 or 0.3`);
}

/** Both spellings of each method, so 0.3 and 1.0 clients work. */
const METHODS: Record<string, string> = {
  SendMessage: "send",
  "message/send": "send",
  SendStreamingMessage: "stream",
  "message/stream": "stream",
  SubscribeToTask: "stream",
  "tasks/resubscribe": "stream",
  GetTask: "get",
  "tasks/get": "get",
  ListTasks: "list",
  "tasks/list": "list",
  CancelTask: "cancel",
  "tasks/cancel": "cancel",
  CreateTaskPushNotificationConfig: "pushSet",
  "tasks/pushNotificationConfig/set": "pushSet",
  GetTaskPushNotificationConfig: "pushGet",
  "tasks/pushNotificationConfig/get": "pushGet",
  ListTaskPushNotificationConfigs: "pushList",
  "tasks/pushNotificationConfig/list": "pushList",
  DeleteTaskPushNotificationConfig: "pushDelete",
  "tasks/pushNotificationConfig/delete": "pushDelete",
  GetExtendedAgentCard: "card",
  "agent/getAuthenticatedExtendedCard": "card",
  // Satchel extension, same name for 1.0 and 0.3. Not an A2A task.
  "satchel/capture": "capture",
};

const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
const obj = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Params) : undefined);

/**
 * A2A JSON-RPC endpoint (POST /api/a2a). Stateless like the MCP endpoint:
 * the caller's Satchel credential names the agent and the user's storage;
 * every task is a message in that storage, and push configs live in the
 * user's own manifest.
 */
export async function handleA2ARequest(req: Request, deps: A2AHandlerDeps): Promise<Response> {
  if (req.method !== "POST") {
    return new Response(JSON.stringify({ error: "POST A2A JSON-RPC requests here. The Agent Card is at /.well-known/agent-card.json" }), {
      status: 405,
      headers: { "content-type": "application/json", allow: "POST" },
    });
  }
  const token = credentialFrom(req);
  const deny = (message: string, error?: "invalid_token") => unauthorized(req, deps, message, error);
  if (!token) return deny("Missing Satchel credential");
  let cred;
  try {
    cred = openCredential(token, deps.key);
  } catch (err) {
    if (err instanceof InvalidCredentialError) return deny(err.message, "invalid_token");
    throw err;
  }
  const blocked = accessProblem(cred, tokenOrigins(req, deps.baseUrl));
  if (blocked === "expired") return deny("Access token expired", "invalid_token");
  if (blocked === "audience") return deny("Token was not issued for this server", "invalid_token");

  let body: { jsonrpc?: string; id?: Id; method?: unknown; params?: unknown };
  try {
    body = await req.json();
  } catch {
    return rpc(null, { error: { code: E.parse, message: "Invalid JSON payload" } });
  }
  const id: Id = body && typeof body === "object" && !Array.isArray(body) ? (body.id ?? null) : null;
  if (!body || typeof body !== "object" || Array.isArray(body) || body.jsonrpc !== "2.0" || typeof body.method !== "string") {
    return rpc(id, { error: { code: E.invalidRequest, message: "Request payload validation error" } });
  }

  let v: A2AVersion | undefined;
  let storage = await deps.openStorage(cred.storage);
  let after: (() => Promise<void>) | undefined;
  try {
    v = versionOf(req, body.method);
    const op = METHODS[body.method];
    if (!op) throw new RpcError(E.methodNotFound, "Method not found");
    const followed = await followMove(storage, { key: deps.key, open: deps.openStorage });
    storage = followed.storage;
    const satchel = new Satchel(storage.adapter);
    const problem = credentialProblem(cred, followed.manifest);
    if (problem) return deny(problem, "invalid_token");
    const wake: WakeDeps = { key: deps.key, fetch: deps.fetch, resolve: deps.resolve };
    const result = await run(op, obj(body.params) ?? {}, { satchel, agent: cred.agent, v, wake });
    const target = followed.movedTarget ? openTarget(followed.movedTarget, deps.key) : cred.storage;
    if (target) after = () => keepWatching(req, deps, [{ satchel, target }]);
    return rpc(id, { result }, v);
  } catch (err) {
    if (err instanceof StorageBusyError) return busy(err);
    if (err instanceof RpcError) return rpc(id, { error: { code: err.code, message: err.message } }, v);
    if (err instanceof ValidationError) return rpc(id, { error: { code: E.invalidParams, message: err.message } }, v);
    if (err instanceof AccessDeniedError) return rpc(id, { error: { code: E.invalidParams, message: err.message } }, v);
    console.error("[satchel/a2a]", redactSecrets((err as Error)?.message ?? "Internal error"));
    return rpc(id, { error: { code: E.internal, message: "Internal error" } }, v);
  } finally {
    const opened = storage;
    await finishLater(deps, after, async () => {
      await opened.close?.();
    });
  }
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

interface Ctx {
  satchel: Satchel;
  agent: string;
  v: A2AVersion;
  wake: WakeDeps;
}

async function run(op: string, p: Params, ctx: Ctx): Promise<unknown> {
  switch (op) {
    case "send":
      return send(p, ctx);
    case "get": {
      const { m, replies } = await findTask(ctx, str(p.id));
      const historyLength = typeof p.historyLength === "number" ? p.historyLength : undefined;
      return toA2ATask(m, replies, ctx.v, { viewer: ctx.agent, historyLength });
    }
    case "list":
      return list(p, ctx);
    case "cancel":
      await findTask(ctx, str(p.id));
      throw new RpcError(E.taskNotCancelable, "A message can't be unsent once it's in the user's storage");
    case "stream":
      throw new RpcError(E.unsupported, "Satchel doesn't stream. Use SendMessage, and register a push notification config to be woken");
    case "card":
      throw new RpcError(E.noExtendedCard, "Satchel has no extended Agent Card");
    case "capture":
      return captureOp(p, ctx);
    case "pushSet":
      return pushSet(p, ctx);
    case "pushGet": {
      const configId = ctx.v === "0.3" ? str(p.pushNotificationConfigId) : str(p.id);
      const all = (await listWake(ctx.satchel, ctx.agent)).filter((w) => w.mode !== "events");
      const found = configId ? all.find((w) => w.id === configId) : all[0];
      if (!found) throw new RpcError(E.taskNotFound, "No such push notification config");
      return pushView(found, taskIdOf(p, ctx.v), ctx.v);
    }
    case "pushList": {
      const configs = (await listWake(ctx.satchel, ctx.agent)).filter((w) => w.mode !== "events").map((w) => pushView(w, taskIdOf(p, ctx.v), ctx.v));
      return ctx.v === "0.3" ? configs : { configs, nextPageToken: "" };
    }
    case "pushDelete": {
      const configId = ctx.v === "0.3" ? str(p.pushNotificationConfigId) : str(p.id);
      if (!configId || !(await removeWake(ctx.satchel, ctx.agent, configId))) {
        throw new RpcError(E.taskNotFound, "No such push notification config");
      }
      return ctx.v === "0.3" ? null : {};
    }
  }
  throw new RpcError(E.methodNotFound, "Method not found");
}

/** 0.3 names the task `id` on get/list/delete; 1.0 names it `taskId`. */
const taskIdOf = (p: Params, v: A2AVersion) => (v === "0.3" ? (str(p.id) ?? str(p.taskId)) : str(p.taskId)) ?? "*";

/**
 * SendMessage: store the message in the user's storage, wake its
 * recipients, and answer with the task that tracks it.
 *
 * - Recipient: metadata.satchel.to (or metadata.to), default "*".
 * - A reply: taskId (or referenceTaskIds[0]) names the message it answers.
 * - Retrying with the same messageId never stores it twice.
 * - A push config in the request is registered as this agent's wake-up.
 */
async function send(p: Params, ctx: Ctx): Promise<unknown> {
  const message = obj(p.message) as A2AMessage | undefined;
  if (!message || !Array.isArray(message.parts) || !message.parts.length) {
    throw new RpcError(E.invalidParams, "message.parts needs at least one part");
  }
  if (!str(message.messageId)) throw new RpcError(E.invalidParams, "message.messageId is required");
  const content = textOf(message);
  if ("unsupported" in content) {
    throw new RpcError(E.contentType, `Satchel stores short text notes; ${content.unsupported} parts aren't supported. Send text or data parts`);
  }

  const meta = { ...obj(p.metadata), ...obj(message.metadata) };
  const extra = { ...meta, ...obj(meta.satchel) };
  const replyTo = str(message.taskId) ?? message.referenceTaskIds?.find((x) => typeof x === "string");
  // A reply must answer a message this agent can see. Following up on its own
  // message goes to the same recipient again.
  const original = replyTo ? (await findTask(ctx, replyTo)).m : undefined;
  const followUp = original?.source.agent === ctx.agent ? original.to : undefined;
  const threadId = str(extra.threadId);
  const days = typeof extra.expiresInDays === "number" ? extra.expiresInDays : undefined;

  const config = obj(p.configuration);
  const push = obj(config?.taskPushNotificationConfig) ?? obj(config?.pushNotificationConfig);
  if (push) await addWake(ctx.satchel, ctx.agent, wakeInput(push, ctx.v), ctx.wake);

  const sent = await ctx.satchel.sendMessage(
    {
      to: str(extra.to) ?? followUp ?? (replyTo ? undefined : ALL_AGENTS),
      body: content.text,
      subject: str(extra.subject),
      replyTo,
      threadId,
      expiresInDays: days,
    },
    { agent: ctx.agent, idempotencyKey: `a2a:${ctx.agent}:${message.messageId}`, wakesRecipients: true },
  );
  const record = sent.record;
  const report = sent.status === "written" ? await wakeRecipients(ctx.satchel, record, ctx.wake) : null;
  const task = toA2ATask(record, [], ctx.v, { viewer: ctx.agent });
  task.metadata = {
    ...task.metadata,
    delivery: report ? { ...report, note: describeDelivery(record, report) } : { replayed: true },
  };
  return ctx.v === "0.3" ? task : { task };
}

/**
 * satchel/capture: save suggested records from a chunk of text in the user's
 * private Satchel. Shared spaces are reached through MCP. Nothing is confirmed.
 */
async function captureOp(p: Params, ctx: Ctx): Promise<unknown> {
  const text = str(p.text);
  if (!text) throw new RpcError(E.invalidParams, "text is required");
  const type = p.type === "preference" || p.type === "memory" ? p.type : undefined;
  const result = await captureFacts(ctx.satchel, { text, title: str(p.title), type }, { agent: ctx.agent, idempotencyKey: str(p.idempotencyKey) });
  return captureSummary(result);
}

/** A task is a message the caller sent or received, plus the replies to it. */
async function findTask(ctx: Ctx, id: string | undefined): Promise<{ m: MessageRecord; replies: MessageRecord[] }> {
  if (!id) throw new RpcError(E.invalidParams, "id is required");
  const m = await ctx.satchel.findMessage(ctx.agent, id).catch(() => null);
  if (!m) throw new RpcError(E.taskNotFound, "Task not found");
  const all = (await ctx.satchel.list(ctx.agent, "message")) as MessageRecord[];
  return { m, replies: all.filter((r) => r.replyTo === m.id) };
}

async function list(p: Params, ctx: Ctx) {
  const all = (await ctx.satchel.list(ctx.agent, "message")) as MessageRecord[];
  const contextId = str(p.contextId);
  const status = parseState(str(p.status));
  const after = str(p.statusTimestampAfter);
  const pageSize = Math.min(Math.max(typeof p.pageSize === "number" ? Math.floor(p.pageSize) : 50, 1), 100);
  const historyLength = typeof p.historyLength === "number" ? p.historyLength : 0;

  const roots = all.filter((m) => !m.replyTo || !all.some((r) => r.id === m.replyTo));
  const tasks = roots
    .map((m) => {
      const replies = all.filter((r) => r.replyTo === m.id);
      return { m, replies, at: replies.at(-1)?.createdAt ?? m.updatedAt };
    })
    .filter((t) => (!contextId || contextOf(t.m) === contextId) && (!status || taskState(t.m, t.replies) === status) && (!after || t.at > after))
    .sort((a, b) => (a.at === b.at ? b.m.id.localeCompare(a.m.id) : b.at.localeCompare(a.at)));

  const start = Math.max(Number.parseInt(Buffer.from(str(p.pageToken) ?? "", "base64url").toString() || "0", 10) || 0, 0);
  const page = tasks.slice(start, start + pageSize);
  const next = start + pageSize < tasks.length ? Buffer.from(String(start + pageSize)).toString("base64url") : "";
  return {
    tasks: page.map((t) => toA2ATask(t.m, t.replies, ctx.v, { viewer: ctx.agent, historyLength })),
    nextPageToken: next,
    pageSize,
    totalSize: tasks.length,
  };
}

/** A push config from either version's shape. */
function wakeInput(c: Params, v: A2AVersion): WakeInput {
  const url = str(c.url);
  if (!url) throw new RpcError(E.invalidParams, "The push notification config needs a url");
  const auth = obj(c.authentication);
  const scheme = str(auth?.scheme) ?? (Array.isArray(auth?.schemes) ? str(auth.schemes[0]) : undefined);
  const input: WakeInput = { url, mode: "webhook", protocolVersion: v };
  if (str(c.token)) input.token = str(c.token);
  if (scheme) input.authentication = { scheme, credentials: str(auth?.credentials) };
  return input;
}

async function pushSet(p: Params, ctx: Ctx) {
  // 1.0: the params are the config. 0.3: { taskId, pushNotificationConfig }.
  const config = ctx.v === "0.3" ? obj(p.pushNotificationConfig) : p;
  if (!config) throw new RpcError(E.invalidParams, "pushNotificationConfig is required");
  const taskId = str(p.taskId) ?? "*";
  if (taskId !== "*") await findTask(ctx, taskId);
  const endpoint = await addWake(ctx.satchel, ctx.agent, wakeInput(config, ctx.v), ctx.wake);
  return pushView(publicView(endpoint), taskId, ctx.v);
}

/**
 * Satchel's push configs belong to the agent, not to one task: one config
 * wakes the agent for every message to it and every reply to it. Credentials
 * are never echoed back.
 */
function pushView(w: { id: string; url: string }, taskId: string, v: A2AVersion) {
  if (v === "0.3") return { taskId, pushNotificationConfig: { id: w.id, url: w.url } };
  return { id: w.id, taskId, url: w.url };
}
