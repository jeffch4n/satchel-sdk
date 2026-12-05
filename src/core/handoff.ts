import { quoteFromBody } from "./capture.js";
import { buildProfile, PROFILE_LIMITS } from "./profile.js";
import { isCurrent, type ContextRecord, type MemoryRecord, type MessageRecord, type ThreadRecord } from "./types.js";

const STALE_DAYS = 14;
/** How many memories a handoff includes. Cited ones come first. */
export const HANDOFF_MEMORY_LIMIT = 6;
const MEMORY_BODY_LIMIT = 180;
const CITATIONS_SHOWN = 4;

const STOP = new Set(
  "a an the and or of to for in on at by is it my me we our your you from with as be was were this that".split(" "),
);

/**
 * Compact text another assistant can pick up from. This is a standing profile,
 * not the whole store: who the user is (name, timezone, tone), a bounded set
 * of preferences, the active thread, and the records those decisions rest on.
 * Older detail stays put until someone looks it up. Callers pass only records
 * the reader may see. Private records, and records that were superseded or
 * forgotten, are filtered again here, so a citation or a memory line never
 * surfaces one.
 *
 * A short notebook alone drifts: the next agent overwrites a good conclusion
 * with a weaker one. The bracketed ids and the memory lines are the way back
 * to the record the conclusion came from.
 */
export function handoffText(
  records: ContextRecord[],
  options: {
    threadId?: string;
    now?: Date;
    messages?: MessageRecord[];
    /** Display names in a shared space: "mem_B/muse" → "Alex's muse". */
    nameOf?: (writerOrMember: string) => string;
  } = {},
): string {
  const nameOf = options.nameOf ?? ((s: string) => s);
  const now = options.now ?? new Date();
  const visible = records.filter((r) => r.sensitivity !== "private" && isCurrent(r));
  const visibleIds = new Set(visible.map((r) => r.id));
  const threads = visible.filter((r): r is ThreadRecord => r.type === "thread");
  const thread = options.threadId
    ? threads.find((t) => t.id === options.threadId)
    : [...threads].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id))[0];
  const memories = visible.filter((r): r is MemoryRecord => r.type === "memory");
  const citations = thread ? visibleCitations(thread, visibleIds) : {};
  const citedIds = new Set(Object.values(citations).flat());
  const picked = selectMemories(memories, thread, citations);
  const profile = buildProfile(visible, {
    excludeIds: [...(thread ? [thread.id] : []), ...picked.map((m) => m.id)],
  });

  const lines: string[] = [];
  const messages = options.messages ?? [];
  if (messages.length) {
    lines.push(`Messages for you (${messages.length}):`);
    for (const m of messages) {
      const about = m.threadId ? `, about thread ${m.threadId}` : "";
      lines.push(`- From ${nameOf(m.source.agent)}, ${m.createdAt.slice(0, 10)}${about} [id ${m.id}]: ${m.body}`);
    }
    lines.push("Tell me about these, then mark them read.", "");
  }

  const about = [...profile.identity, ...profile.timezone, ...profile.tone];
  if (about.length) {
    section(lines, "About you:");
    for (const record of about) lines.push(factLine(record, now, citedIds.has(record.id)));
  }
  if (profile.preferences.length) {
    section(lines, "Preferences:");
    for (const record of profile.preferences) lines.push(factLine(record, now, citedIds.has(record.id)));
    if (profile.omittedPreferences) lines.push(`- ... and ${profile.omittedPreferences} more preferences`);
  }
  if (thread) {
    section(lines, `Continuing: ${thread.title}`);
    lines.push("", "Decided (don't reopen these):");
    if (thread.decided.some((item) => citations[item]?.length)) {
      lines.push("Open a bracketed id with satchel_get before you replace that item.");
    }
    lines.push(...decidedLines(thread.decided, citations));
    lines.push("", "Still open:");
    lines.push(...bullets(thread.open, "nothing"));
    const owner = thread.assignee ? ` (${nameOf(thread.assignee)})` : "";
    lines.push("", `Next step${owner}: ${thread.next || "ask me what to do next"}`);
    if (thread.status === "confirmed") lines.push("Status: confirmed by me.");
    else lines.push("Nothing here is booked or confirmed unless it says so.");
    if (thread.body) lines.push("", "Notes:", clip(thread.body, 400));
  }
  if (picked.length) {
    lines.push("", "Memories (open an id with satchel_get):");
    for (const memory of picked) lines.push(memoryLine(memory));
  }
  const recent = profile.recent.filter((record) => record.type === "thread");
  if (recent.length) {
    section(lines, "Recent:");
    for (const record of recent) lines.push(recentLine(record));
  }
  if (!lines.length) return "No shared context yet.";
  if (lines[lines.length - 1] !== "") lines.push("");
  lines.push("This is a standing profile, not everything stored.");
  return lines.join("\n").trim() + "\n";
}

const section = (lines: string[], title: string) => {
  if (lines.length && lines[lines.length - 1] !== "") lines.push("");
  lines.push(title);
};

function factLine(record: ContextRecord, now: Date, cited: boolean): string {
  const captured = quoteFromBody(record.body);
  const body = record.body && !captured ? `: ${clip(record.body, 180)}` : "";
  const id = cited ? ` [${record.id}]` : "";
  let line = `- ${clip(record.title, 120)}${id}${body}`;
  if (record.status === "suggested" && captured) line += " (suggested, not confirmed yet)";
  if (record.observedAt) {
    const days = (now.getTime() - Date.parse(record.observedAt)) / 86_400_000;
    const day = record.observedAt.slice(0, 10);
    line += days > STALE_DAYS ? ` (as of ${day}, may be stale)` : ` (as of ${day})`;
  }
  return line;
}

function recentLine(record: ContextRecord): string {
  const title = clip(record.title, 120);
  const next = record.type === "thread" && record.next ? `: ${clip(record.next, 80)}` : "";
  return `- ${title} (thread)${next}`;
}

function decidedLines(items: string[], citations: Record<string, string[]>): string[] {
  if (!items.length) return ["- nothing yet"];
  const shown = items.slice(0, PROFILE_LIMITS.threadItems).map((item) => decisionLine(item, citations[item]));
  const more = items.length - PROFILE_LIMITS.threadItems;
  if (more > 0) shown.push(`- ... and ${more} more`);
  return shown;
}

const bullets = (items: string[], empty: string) => {
  if (!items.length) return [`- ${empty}`];
  const shown = items.slice(0, PROFILE_LIMITS.threadItems).map((item) => `- ${item}`);
  const more = items.length - PROFILE_LIMITS.threadItems;
  if (more > 0) shown.push(`- ... and ${more} more`);
  return shown;
};

function decisionLine(text: string, sources: string[] | undefined): string {
  if (!sources?.length) return `- ${text}`;
  const shown = sources.slice(0, CITATIONS_SHOWN);
  const extra = sources.length - shown.length;
  return `- ${text} [${shown.join(", ")}${extra > 0 ? ` +${extra}` : ""}]`;
}

function visibleCitations(thread: ThreadRecord, visibleIds: Set<string>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [item, sources] of Object.entries(thread.citations ?? {})) {
    const keep = sources.filter((id) => visibleIds.has(id));
    if (keep.length) out[item] = keep;
  }
  return out;
}

/** Cited memories first, then ones that share words with the thread, capped. */
function selectMemories(
  memories: MemoryRecord[],
  thread: ThreadRecord | undefined,
  citations: Record<string, string[]>,
): MemoryRecord[] {
  const byId = new Map(memories.map((m) => [m.id, m]));
  const chosen: MemoryRecord[] = [];
  const seen = new Set<string>();
  const add = (memory: MemoryRecord | undefined) => {
    if (!memory || seen.has(memory.id) || chosen.length >= HANDOFF_MEMORY_LIMIT) return;
    seen.add(memory.id);
    chosen.push(memory);
  };
  if (thread) {
    for (const item of thread.decided) {
      for (const id of citations[item] ?? []) add(byId.get(id));
    }
  }
  const rest = memories.filter((m) => !seen.has(m.id));
  const want = thread ? tokens(threadBlob(thread)) : new Set<string>();
  const ranked =
    thread && want.size > 0
      ? rest
          .map((m) => ({ m, score: scoreMemory(m, want) }))
          .filter((s) => s.score > 0)
          .sort((a, b) => b.score - a.score || b.m.updatedAt.localeCompare(a.m.updatedAt))
          .map((s) => s.m)
      : [...rest].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  for (const memory of ranked) add(memory);
  return chosen;
}

function threadBlob(thread: ThreadRecord): string {
  return [thread.title, thread.body, thread.next, ...thread.decided, ...thread.open].join(" ");
}

function tokens(text: string): Set<string> {
  const out = new Set<string>();
  for (const word of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (word.length > 2 && !STOP.has(word)) out.add(word);
  }
  return out;
}

function scoreMemory(memory: MemoryRecord, want: Set<string>): number {
  let score = 0;
  for (const word of tokens(memory.title)) if (want.has(word)) score += 3;
  for (const word of tokens(memory.body)) if (want.has(word)) score += 1;
  return score;
}

function memoryLine(memory: MemoryRecord): string {
  const when = (memory.observedAt ?? memory.updatedAt).slice(0, 10);
  const dated = /^\d{4}-\d{2}-\d{2}$/.test(when) ? `, ${when}` : "";
  const captured = quoteFromBody(memory.body);
  const shown = captured ? clip(captured, MEMORY_BODY_LIMIT) : memory.body ? clip(memory.body, MEMORY_BODY_LIMIT) : "";
  const body = shown ? `: ${shown}` : "";
  const suggested = memory.status === "suggested" && captured ? " (suggested, not confirmed yet)" : "";
  return `- ${memory.id} "${memory.title}" (${memory.kind}${dated})${body}${suggested}`;
}

const clip = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  return `${flat.slice(0, max - 1).trimEnd()}…`;
};
