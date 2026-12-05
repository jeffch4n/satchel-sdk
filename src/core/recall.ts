import type { SearchHit, SearchOptions } from "./adapter.js";
import type { ContextRecord } from "./types.js";

/** What satchel_recall returns. `score` is 1 for the closest match in that result. */
export interface RecallHit {
  record: ContextRecord;
  score: number;
}

const STOP = new Set(
  "the a an and or of to for in on at my me i is it with from by be this that what your".split(" "),
);

/**
 * Rank records by how many query words they contain. Title matches count more
 * than body matches. A trailing "s" is stripped so "hotels" meets "hotel";
 * this is not stemming, so "connecting" does not meet "connection" (Postgres
 * full-text search does). Used for the memory and Sheets adapters, and for
 * any adapter that doesn't implement search itself.
 */
export function keywordSearch(records: ContextRecord[], query: string, opts: SearchOptions): SearchHit[] {
  const terms = tokens(query);
  if (!terms.length || opts.limit <= 0) return [];
  const phrase = terms.join(" ");
  const hits: SearchHit[] = [];
  for (const record of records) {
    if (opts.types && !opts.types.includes(record.type)) continue;
    if (opts.skipSensitivity && record.sensitivity === opts.skipSensitivity) continue;
    const { title, rest } = fields(record);
    let score = 0;
    let matched = 0;
    for (const term of terms) {
      const inTitle = title.includes(term);
      const inRest = rest.includes(term);
      if (inTitle) score += 3;
      if (inRest) score += 1;
      if (inTitle || inRest) matched++;
    }
    if (!matched) continue;
    score += matched / terms.length;
    if (title.includes(phrase)) score += 2;
    hits.push({ record, score });
  }
  hits.sort(
    (a, b) => b.score - a.score || b.record.updatedAt.localeCompare(a.record.updatedAt) || b.record.id.localeCompare(a.record.id),
  );
  return hits.slice(0, opts.limit);
}

/** Scale scores so the closest match is 1. Order is unchanged. */
export function normalizeScores<T extends { score: number }>(hits: T[]): T[] {
  const best = hits.reduce((max, hit) => Math.max(max, hit.score), 0);
  if (best <= 0) return [];
  return hits.map((hit) => ({ ...hit, score: Math.round((hit.score / best) * 1000) / 1000 }));
}

function fields(record: ContextRecord): { title: string; rest: string } {
  const rest = [record.body];
  if (record.type === "thread") rest.push(record.decided.join(" "), record.open.join(" "), record.next);
  if (record.type === "memory") rest.push(record.kind);
  return { title: words(record.title).join(" "), rest: words(rest.filter(Boolean).join(" ")).join(" ") };
}

function tokens(query: string): string[] {
  const out: string[] = [];
  for (const word of words(query)) {
    if (word.length < 2 || STOP.has(word) || out.includes(word)) continue;
    out.push(word);
  }
  return out;
}

function words(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map(stem);
}

/** One trailing s, so plurals match. Not a stemmer. */
function stem(word: string): string {
  if (word.length > 4 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}
