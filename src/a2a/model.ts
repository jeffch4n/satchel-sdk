import type { MessageRecord } from "../core/types.js";

/**
 * The A2A data model, as far as Satchel uses it. Satchel speaks A2A 1.0
 * (https://a2a-protocol.org) and, for agents that haven't upgraded, 0.3.
 * The two differ mostly in spelling: 1.0 uses ProtoJSON enums
 * ("TASK_STATE_COMPLETED", "ROLE_USER") and wraps results; 0.3 uses
 * lowercase enums and `kind` tags.
 */
export type A2AVersion = "1.0" | "0.3";
export const A2A_VERSIONS: readonly A2AVersion[] = ["1.0", "0.3"];

/** Extension URI for Satchel's own fields in A2A `metadata`. */
export const SATCHEL_EXTENSION = "https://github.com/jeffch4n/satchel-sdk/blob/main/docs/A2A.md";

export type TaskState = "submitted" | "working" | "completed" | "canceled" | "failed" | "rejected" | "input-required" | "auth-required";

export interface A2APart {
  text?: string;
  data?: unknown;
  url?: string;
  raw?: string;
  /** 0.3 */
  kind?: "text" | "data" | "file";
  file?: unknown;
  mediaType?: string;
  metadata?: Record<string, unknown>;
}

export interface A2AMessage {
  messageId: string;
  role: string;
  parts: A2APart[];
  contextId?: string;
  taskId?: string;
  referenceTaskIds?: string[];
  metadata?: Record<string, unknown>;
  extensions?: string[];
  kind?: "message";
}

export interface A2ATask {
  id: string;
  contextId: string;
  status: { state: string; timestamp?: string; message?: A2AMessage };
  history?: A2AMessage[];
  metadata?: Record<string, unknown>;
  kind?: "task";
}

/** What Satchel adds under metadata.satchel, so receivers know who wrote to whom. */
export interface SatchelMeta {
  from: string;
  to: string;
  subject: string;
  replyTo?: string;
  threadId?: string;
  expiresAt: string;
  readBy: string[];
}

export const stateName = (state: TaskState, v: A2AVersion) =>
  v === "0.3" ? state : `TASK_STATE_${state.toUpperCase().replace(/-/g, "_")}`;

/** Accepts either spelling: "completed", "TASK_STATE_COMPLETED". */
export const parseState = (value: string | undefined): TaskState | undefined => {
  if (!value) return undefined;
  const v = value.toLowerCase().replace(/^task_state_/, "").replace(/_/g, "-");
  return (["submitted", "working", "completed", "canceled", "failed", "rejected", "input-required", "auth-required"] as const).find(
    (s) => s === v,
  );
};

const roleName = (role: "user" | "agent", v: A2AVersion) => (v === "0.3" ? role : `ROLE_${role.toUpperCase()}`);

/** A message is a task: its thread, or itself when it starts a conversation. */
export const contextOf = (m: MessageRecord) => m.threadId ?? m.replyTo ?? m.id;

export function satchelMeta(m: MessageRecord): SatchelMeta {
  const meta: SatchelMeta = { from: m.source.agent, to: m.to, subject: m.title, expiresAt: m.expiresAt, readBy: m.readBy };
  if (m.replyTo) meta.replyTo = m.replyTo;
  if (m.threadId) meta.threadId = m.threadId;
  return meta;
}

/**
 * A Satchel message as an A2A message. `role` is from the viewer's side: what
 * the viewer sent is "user" (A2A's client role), what others sent is "agent".
 */
export function toA2AMessage(m: MessageRecord, v: A2AVersion, viewer?: string): A2AMessage {
  const part: A2APart = v === "0.3" ? { kind: "text", text: m.body } : { text: m.body };
  const msg: A2AMessage = {
    messageId: m.id,
    role: roleName(viewer && m.source.agent === viewer ? "user" : "agent", v),
    parts: [part],
    contextId: contextOf(m),
    taskId: m.replyTo ?? m.id,
    metadata: { satchel: satchelMeta(m) },
  };
  if (m.replyTo) msg.referenceTaskIds = [m.replyTo];
  if (v === "0.3") msg.kind = "message";
  return msg;
}

/**
 * The sender's view of a message as a task: submitted until the recipient
 * reads it, working once read, completed once someone replies.
 */
export function taskState(m: MessageRecord, replies: MessageRecord[]): TaskState {
  if (replies.length) return "completed";
  return m.readBy.length ? "working" : "submitted";
}

export function toA2ATask(
  m: MessageRecord,
  replies: MessageRecord[],
  v: A2AVersion,
  opts: { viewer?: string; historyLength?: number } = {},
): A2ATask {
  const state = taskState(m, replies);
  const last = replies.at(-1);
  let history = [m, ...replies].map((r) => toA2AMessage(r, v, opts.viewer));
  if (opts.historyLength !== undefined) history = opts.historyLength > 0 ? history.slice(-opts.historyLength) : [];
  const task: A2ATask = {
    id: m.id,
    contextId: contextOf(m),
    status: { state: stateName(state, v), timestamp: last?.createdAt ?? m.updatedAt },
    metadata: { satchel: satchelMeta(m) },
  };
  if (last) task.status.message = toA2AMessage(last, v, opts.viewer);
  if (history.length) task.history = history;
  if (v === "0.3") task.kind = "task";
  return task;
}

/**
 * The text of an incoming A2A message. Text parts are joined; structured
 * data parts are kept as JSON. Files aren't stored: Satchel holds short notes.
 */
export function textOf(message: A2AMessage): { text: string } | { unsupported: string } {
  const out: string[] = [];
  for (const p of message.parts ?? []) {
    if (typeof p.text === "string") out.push(p.text);
    else if (p.data !== undefined) out.push(JSON.stringify(p.data));
    else return { unsupported: p.mediaType ?? "file" };
  }
  return { text: out.join("\n\n") };
}
