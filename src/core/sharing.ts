import { createHash } from "node:crypto";
import { monotonicFactory } from "ulid";
import type { StorageAdapter } from "./adapter.js";
import { textLooksPrivate } from "./capture.js";
import type { HeldShare, LogEvent, ShareKind, SharingRules } from "./types.js";

/**
 * Sharing rules for a shared space. Each person sets their own, per space, in
 * their PRIVATE manifest. The server checks everything their assistants send
 * to that space, and holds what falls outside the rules in the person's own
 * storage until they approve it. The space, and the other members, see
 * nothing before that.
 *
 * The check is deterministic: kinds of records, patterns and words. It can't
 * understand meaning, so "ask" (hold everything) is the strict setting.
 */

const ulid = monotonicFactory();

export const SHARE_KINDS: readonly ShareKind[] = ["message", "preference", "memory", "thread", "forget"];
export const SHARING_MAX_WORDS = 50;
export const SHARING_MAX_WORD_LENGTH = 60;
export const SHARING_MAX_NOTE = 500;

const KIND_LABEL: Record<ShareKind, string> = {
  message: "Messages",
  preference: "Preferences",
  memory: "Memories",
  thread: "Threads",
  forget: "Removing something",
};

/** Something an assistant is about to do in a shared space, already validated. */
export interface ShareRequest {
  /** The writer in the space, e.g. "mem_A/muse". */
  agent: string;
  kind: ShareKind;
  title: string;
  input: HeldShare["input"];
  /** The assistant asked for the person's approval itself. */
  askFirst?: boolean;
  ifVersion?: number;
  confirmedBy?: "user" | "evidence";
  idempotencyKey?: string;
  toName?: string;
  changes?: string;
  replaces?: string[];
  matches?: HeldShare["matches"];
}

/** Called before anything is written. Throws HeldForApprovalError to stop the write. */
export type ShareGate = (request: ShareRequest) => Promise<void>;

export type ShareState = "pending" | "approved" | "declined";

/** The write was not made: it waits for the person, or they already decided on it. */
export class HeldForApprovalError extends Error {
  constructor(
    readonly holdId: string,
    readonly state: ShareState,
    readonly share: HeldShare,
  ) {
    super(
      state === "pending"
        ? "Held for the user's approval. Nothing was shared yet."
        : state === "approved"
          ? "The user already approved this, and it was shared then."
          : "The user declined to share this. Nothing was shared.",
    );
    this.name = "HeldForApprovalError";
  }
}

/** Tidy rules from a form or script. Unknown values are dropped, and limits applied. */
export function cleanSharingRules(raw: Partial<SharingRules>): SharingRules {
  const mode = raw.mode === "open" || raw.mode === "rules" ? raw.mode : "ask";
  const words: string[] = [];
  for (const word of raw.words ?? []) {
    const w = String(word).normalize("NFKC").replace(/\s+/g, " ").trim().slice(0, SHARING_MAX_WORD_LENGTH);
    if (/[\p{L}\p{N}]/u.test(w) && !words.some((x) => x.toLowerCase() === w.toLowerCase())) words.push(w);
  }
  const note = raw.note?.trim().slice(0, SHARING_MAX_NOTE);
  return {
    mode,
    share: SHARE_KINDS.filter((k) => raw.share?.includes(k)),
    contact: !!raw.contact,
    money: !!raw.money,
    words: words.slice(0, SHARING_MAX_WORDS),
    ...(note ? { note } : {}),
  };
}

const EMAIL = /[^\s@<>"']+@[^\s@<>"']+\.[a-z]{2,}/i;
const PHONE = /(?<![\w.-])(?:\+\d[\d\s().-]{7,}\d|\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}|\d{3}[.-]\d{4}|0\d{2,4}[\s-]\d{3,4}[\s-]?\d{3,4})(?![\w-])/;
const ADDRESS = /\b\d{1,6}\s+(?:[\p{L}\d.'-]+\s+){1,4}(?:street|st|avenue|ave|road|rd|boulevard|blvd|lane|ln|drive|dr|court|ct|place|pl|terrace|way)\b/iu;
const MONEY = /[$€£¥₹]\s?\d|\d\s?[€£¥₹]|\b\d[\d,.]*\s?(?:k\s)?(?:dollars?|bucks|usd|cad|aud|euros?|eur|pounds?|gbp|yen|jpy|rupees?|inr)\b|\b(?:usd|cad|aud|eur|gbp|jpy|inr)\s?\d/i;
const SSN = /(?<!\d)\d{3}-\d{2}-\d{4}(?!\d)/;
const ISO_DATE = /\b\d{4}-\d{2}-\d{2}(?:T[\d:.]+Z?)?\b/g;
/** Characters that don't show, so they can't be used to split a word. */
const INVISIBLE = /[\u00ad\u200b-\u200f\u2060-\u2064\ufeff]/g;

const normalize = (text: string) => text.normalize("NFKC").replace(INVISIBLE, "").replace(/[\u2018\u2019]/g, "'");

function hasCardNumber(text: string): boolean {
  for (const [match] of text.matchAll(/(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g)) {
    const digits = match.replace(/\D/g, "");
    let sum = 0;
    for (let i = 0; i < digits.length; i++) {
      let d = Number(digits[digits.length - 1 - i]);
      if (i % 2) d = d > 4 ? d * 2 - 9 : d * 2;
      sum += d;
    }
    if (sum % 10 === 0) return true;
  }
  return false;
}

/** Whole words only, with a plain plural or possessive, and any spacing inside a phrase. */
function mentions(text: string, word: string): boolean {
  const body = normalize(word)
    .trim()
    .split(/[\s_-]+/)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("[\\s_-]+");
  return new RegExp(`(?<![\\p{L}\\p{N}])${body}(?:'?s|es)?(?![\\p{L}\\p{N}])`, "iu").test(text);
}

/** Fields with fixed values, or a member the server already matched. Everything else is checked, ids included. */
const NOT_TEXT = new Set(["type", "status", "sensitivity", "kind", "to", "assignee"]);

function textsOf(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(textsOf);
  if (value && typeof value === "object") {
    return Object.entries(value).flatMap(([k, v]) => (NOT_TEXT.has(k) ? [] : textsOf(v)));
  }
  return [];
}

/**
 * Why this share needs the person's approval, as short sentences for them.
 * An empty list means it may go straight through. No rules means nothing is
 * held, unless the assistant asked. Rules that can't be read hold everything.
 */
export function checkSharing(rules: SharingRules | undefined, request: Pick<ShareRequest, "kind" | "input" | "askFirst">): string[] {
  const reasons: string[] = [];
  if (request.askFirst) reasons.push("Your assistant asked you to check this first");
  if (!rules || rules.mode === "open") return reasons;
  if (rules.mode !== "rules") return [...reasons, "You approve everything your assistants share here"];

  if (!Array.isArray(rules.share) || !rules.share.includes(request.kind)) {
    reasons.push(`${KIND_LABEL[request.kind] ?? "This"} need${request.kind === "forget" ? "s" : ""} your approval here`);
  }
  const texts = textsOf(request.input).map(normalize);
  const text = texts.join("\n");
  if (texts.some(textLooksPrivate) || SSN.test(text) || texts.some(hasCardNumber)) {
    reasons.push("Mentions a password, ID or account number");
  }
  const undated = text.replace(ISO_DATE, " ");
  if (rules.contact && (EMAIL.test(undated) || PHONE.test(undated) || ADDRESS.test(undated))) reasons.push("Includes contact details");
  if (rules.money && MONEY.test(undated)) reasons.push("Mentions an amount of money");
  for (const word of Array.isArray(rules.words) ? rules.words : []) {
    if (mentions(text, String(word))) reasons.push(`Mentions “${word}”`);
  }
  return reasons;
}

export interface PendingShare {
  id: string;
  /** When the assistant tried to share it. */
  at: string;
  /** The assistant's own name, e.g. "muse". */
  agent: string;
  share: HeldShare;
}

export interface ShareRecord extends PendingShare {
  state: ShareState;
  decidedAt?: string;
}

/** Every held share in a private log, with what the person decided. Oldest first. */
export function sharesIn(log: LogEvent[]): ShareRecord[] {
  const decided = new Map<string, LogEvent>();
  // The first decision stands, even if two arrived at once.
  for (const e of log) if ((e.action === "approve" || e.action === "decline") && !decided.has(e.recordId)) decided.set(e.recordId, e);
  return log.flatMap((e) => {
    if (e.action !== "hold" || !e.share) return [];
    const d = decided.get(e.recordId);
    const state: ShareState = !d ? "pending" : d.action === "approve" ? "approved" : "declined";
    return [{ id: e.recordId, at: e.at, agent: e.agent, share: e.share, state, ...(d ? { decidedAt: d.at } : {}) }];
  });
}

/** What waits for the person's approval, oldest first. Pass a log already read, or a private store. */
export async function pendingShares(from: StorageAdapter | LogEvent[]): Promise<PendingShare[]> {
  return (await shares(from)).filter((s) => s.state === "pending");
}

/** Held shares and their outcome, reading only those events from storage. */
export async function shares(from: StorageAdapter | LogEvent[]): Promise<ShareRecord[]> {
  if (Array.isArray(from)) return sharesIn(from);
  const holds = await from.readLog({ action: "hold" });
  if (!holds.length) return [];
  const [approved, declined] = await Promise.all([from.readLog({ action: "approve" }), from.readLog({ action: "decline" })]);
  return sharesIn([...holds, ...[...approved, ...declined].sort((a, b) => a.at.localeCompare(b.at))]);
}

/** Record the person's decision on a held share in their private log. */
export async function recordDecision(storage: StorageAdapter, held: PendingShare, decision: "approve" | "decline", by: string, at = new Date().toISOString()): Promise<void> {
  await storage.appendLog({
    at,
    action: decision,
    recordId: held.id,
    recordType: held.share.kind === "forget" ? "memory" : held.share.kind,
    agent: by,
    version: 0,
    idempotencyKey: `${held.id}:${decision}`,
  });
}

/**
 * The gate for one shared space: checks each write against the person's
 * rules and holds what falls outside them in their private store. If the
 * hold can't be saved, the error stops the write too, so nothing slips by.
 */
export function shareGate(opts: {
  /** The person's own private store. */
  store: StorageAdapter;
  space: { id: string; name: string; rules?: SharingRules };
  /** The assistant's private name, e.g. "muse". */
  agent: string;
  clock?: () => string;
}): ShareGate {
  return async (request) => {
    const reasons = checkSharing(opts.space.rules, request);
    if (!reasons.length) return;
    const { askFirst: _ask, ...rest } = request;
    // The same key, or the same content while it still waits, is the same request.
    const fingerprint = createHash("sha256")
      .update(JSON.stringify([opts.space.id, request.agent, request.idempotencyKey ?? [request.kind, request.input, request.ifVersion ?? null]]))
      .digest("base64url");
    const earlier = (await shares(opts.store)).filter((s) => s.share.fingerprint === fingerprint).at(-1);
    if (earlier && (earlier.state === "pending" || request.idempotencyKey)) {
      throw new HeldForApprovalError(earlier.id, earlier.state, earlier.share);
    }
    // Drop unset fields so the stored copy reads back the same on every backend.
    const share = JSON.parse(JSON.stringify({ ...rest, spaceId: opts.space.id, spaceName: opts.space.name, reasons, fingerprint })) as HeldShare;
    const id = `hld_${ulid()}`;
    await opts.store.appendLog({
      at: (opts.clock ?? (() => new Date().toISOString()))(),
      action: "hold",
      recordId: id,
      recordType: request.kind === "forget" ? "memory" : request.kind,
      agent: opts.agent,
      version: 0,
      idempotencyKey: `${id}:hold`,
      share,
    });
    throw new HeldForApprovalError(id, "pending", share);
  };
}

/** Everything a held share would put in the space, labelled, for the person to read before approving. */
export function describeShare(share: HeldShare): { label: string; text: string }[] {
  const out: { label: string; text: string }[] = [];
  const add = (label: string, value: unknown) => {
    const text = Array.isArray(value) ? value.map((v) => (typeof v === "string" ? v : String((v as { text?: string })?.text ?? ""))).filter(Boolean).join("\n") : String(value ?? "");
    if (text.trim()) out.push({ label, text });
  };
  const i = share.input as Record<string, unknown>;
  if (share.kind === "forget") {
    for (const m of share.matches ?? []) add("Remove", m.body ? `${m.title}\n${m.body}` : m.title);
    return out;
  }
  if (share.kind === "message") {
    add("To", share.toName ?? i.to);
    add("Subject", i.subject);
    add("Message", i.body);
    return out;
  }
  if (share.changes) add("Changes", share.changes);
  add("Replaces", share.replaces);
  add("Title", i.title);
  add("Details", i.body);
  add("Decided", i.decided);
  add("Add to decided", i.addDecided);
  add("Still open", i.open);
  add("Add to still open", i.addOpen);
  add("Remove from still open", i.removeOpen);
  add("Next step", i.next);
  add("Next step belongs to", share.toName);
  add("Link", i.sourceUrl);
  add("Observed", i.observedAt);
  if (!share.changes) add("Id", i.id);
  add("Status", i.status);
  return out;
}
