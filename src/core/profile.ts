import { isCurrent, type ContextRecord } from "./types.js";

/**
 * How much of the store the handoff may carry. The handoff is the standing
 * profile an assistant sees on every task. Anything past these caps stays in
 * storage until satchel_recall (or satchel_list) asks for it.
 */
export const PROFILE_LIMITS = {
  identity: 3,
  timezone: 1,
  tone: 3,
  preferences: 8,
  recent: 5,
  /** Decided and still-open bullets on the active thread. */
  threadItems: 8,
} as const;

export interface Profile {
  identity: ContextRecord[];
  timezone: ContextRecord[];
  tone: ContextRecord[];
  preferences: ContextRecord[];
  recent: ContextRecord[];
  omittedPreferences: number;
  omittedRecent: number;
}

/**
 * Which always-on slot a record belongs in, judged from its title.
 *
 * Titles are matched as labels ("Timezone", "Call me Jeff"), not as words
 * that happen to appear in a longer sentence, so "Hotel style" stays a
 * preference and "Tone" is how to talk to the user. Memories use the same
 * labels: a "Name" memory is identity, not something search has to stumble on.
 * Anything else is a standing preference (if it's a preference) or recent.
 */
export function profileSlot(record: ContextRecord): "identity" | "timezone" | "tone" | null {
  if (record.type !== "preference" && record.type !== "memory") return null;
  const title = record.title.trim().toLowerCase().replace(/\s+/g, " ");
  if (/\btime ?zones?\b/.test(title) || title === "tz") return "timezone";
  if (
    /^(name|my name|full name|nickname|preferred name|pronouns|my pronouns|who i am|identity|about me)$/.test(title) ||
    /^(call me|my name is)\b/.test(title) ||
    /^(role|my role|job title|occupation|what i do)$/.test(title)
  ) {
    return "identity";
  }
  if (/^(my )?(tone|voice|formality|writing style|communication style|response style|how to talk to me)\b/.test(title)) {
    return "tone";
  }
  return null;
}

/**
 * The standing profile: who the user is, how to talk to them, a bounded set
 * of preferences, and the newest other memories and threads. `excludeIds`
 * drops the thread the handoff is about to show in full, so it isn't listed twice.
 * Private records and messages are ignored; callers also filter those.
 */
export function buildProfile(records: ContextRecord[], opts: { excludeIds?: string[] } = {}): Profile {
  const exclude = new Set(opts.excludeIds ?? []);
  const identity: ContextRecord[] = [];
  const timezone: ContextRecord[] = [];
  const tone: ContextRecord[] = [];
  const preferences: ContextRecord[] = [];
  const recentPool: ContextRecord[] = [];

  for (const record of records) {
    if (record.sensitivity === "private" || record.type === "message" || !isCurrent(record) || exclude.has(record.id)) continue;
    const slot = profileSlot(record);
    if (slot === "identity") identity.push(record);
    else if (slot === "timezone") timezone.push(record);
    else if (slot === "tone") tone.push(record);
    else if (record.type === "preference") preferences.push(record);
    else if (record.type === "memory" || record.type === "thread") recentPool.push(record);
  }

  const id = take(identity, PROFILE_LIMITS.identity);
  const tz = take(timezone, PROFILE_LIMITS.timezone);
  const tn = take(tone, PROFILE_LIMITS.tone);
  // A second timezone (or an extra name) still belongs in the profile, just
  // not in the always-on slot. Preferences join the preference cap; memories
  // can show up as recent.
  for (const extra of [...id.overflow, ...tz.overflow, ...tn.overflow]) {
    if (extra.type === "preference") preferences.push(extra);
    else recentPool.push(extra);
  }

  const prefs = take(preferences, PROFILE_LIMITS.preferences);
  const recentSorted = [...recentPool].sort(byRecent);
  return {
    identity: id.shown,
    timezone: tz.shown,
    tone: tn.shown,
    preferences: prefs.shown,
    recent: recentSorted.slice(0, PROFILE_LIMITS.recent),
    omittedPreferences: prefs.overflow.length,
    omittedRecent: Math.max(0, recentSorted.length - PROFILE_LIMITS.recent),
  };
}

const statusRank = (record: ContextRecord) =>
  record.status === "confirmed" ? 3 : record.status === "preferred" ? 2 : 1;

/** Settled facts outrank suggestions; within a status, newer first. */
const byStanding = (a: ContextRecord, b: ContextRecord) =>
  statusRank(b) - statusRank(a) || b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id);

const byRecent = (a: ContextRecord, b: ContextRecord) =>
  b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id);

function take(items: ContextRecord[], max: number): { shown: ContextRecord[]; overflow: ContextRecord[] } {
  const sorted = [...items].sort(byStanding);
  return { shown: sorted.slice(0, max), overflow: sorted.slice(max) };
}
