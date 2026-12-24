import { createHmac } from "node:crypto";
import { memberOf, USER } from "../core/satchel.js";
import type { Manifest, MessageRecord } from "../core/types.js";

/**
 * The delivery half of MCP Events (SEP-3415): the body and Standard Webhooks
 * signature of what Satchel POSTs to a subscriber such as ChatGPT. The
 * JSON-RPC half (events/list, events/subscribe) is in server/events.ts.
 */

/** The one event Satchel offers. */
export const MESSAGE_EVENT = "message.received";

/** After a client rotates its signing secret, deliveries are signed with both for this long. */
export const SECRET_GRACE_MS = 10 * 60_000;

/** What an events subscription needs to deliver. Stored sealed; the callback URL is itself a capability. */
export interface EventSecret {
  url: string;
  /** Standard Webhooks secret: `whsec_` + base64 of 24 to 64 bytes. */
  secret: string;
  /** The secret before the last rotation, still signed with until `until` (ISO 8601). */
  previous?: { secret: string; until: string };
}

/** The key bytes of a `whsec_` secret, or null if it isn't a valid one. */
export function webhookKey(secret: unknown): Buffer | null {
  if (typeof secret !== "string" || !secret.startsWith("whsec_")) return null;
  const text = secret.slice(6);
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(text)) return null;
  const bytes = Buffer.from(text, "base64");
  return bytes.length >= 24 && bytes.length <= 64 ? bytes : null;
}

/** Standard Webhooks headers for one attempt. Call again for a retry: the timestamp must be fresh. */
export function signedHeaders(target: EventSecret, webhookId: string, subscriptionId: string, body: string, now = Date.now()): Record<string, string> {
  const timestamp = String(Math.floor(now / 1000));
  const secrets = [target.secret];
  if (target.previous && Date.parse(target.previous.until) > now) secrets.push(target.previous.secret);
  const signatures = secrets.flatMap((s) => {
    const key = webhookKey(s);
    return key ? [`v1,${createHmac("sha256", key).update(`${webhookId}.${timestamp}.${body}`).digest("base64")}`] : [];
  });
  return {
    "content-type": "application/json",
    "user-agent": "Satchel (MCP Events)",
    "webhook-id": webhookId,
    "webhook-timestamp": timestamp,
    "webhook-signature": signatures.join(" "),
    "x-mcp-subscription-id": subscriptionId,
  };
}

const short = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 80);

/**
 * The event for one message. It says who wrote and where, never what: the
 * text stays in the user's storage until the assistant reads it with its own
 * access. The id is the same for every attempt, so a receiver can drop repeats.
 */
export function messageEvent(m: MessageRecord, manifest: Manifest | null) {
  const sender = m.source.agent;
  const memberId = memberOf(sender);
  const member = memberId ? manifest?.members?.find((x) => x.memberId === memberId) : undefined;
  const from = sender === USER ? "the user" : member ? `${member.name}'s ${sender.slice(memberId!.length + 1)}` : sender;
  const space = manifest?.space?.kind === "shared" ? { space: manifest.space.id, spaceName: short(manifest.space.name) } : {};
  return {
    eventId: `evt_${m.id.replace(/[^A-Za-z0-9_-]/g, "_")}`,
    name: MESSAGE_EVENT,
    timestamp: m.createdAt,
    data: { messageId: m.id, from: short(from), reply: !!m.replyTo, ...space },
    cursor: null,
  };
}
