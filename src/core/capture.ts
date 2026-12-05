import { AccessDeniedError, Satchel, USER, ValidationError } from "./satchel.js";
import { isCurrent, type ContextRecord, type MemoryKind, type RecordType, type Sensitivity } from "./types.js";

/**
 * Turn a chunk of conversation or notes into a few atomic records.
 *
 * The built-in extractor is deterministic and needs no model or API key.
 * Set SATCHEL_CAPTURE_LLM_URL to an OpenAI-compatible chat completions
 * endpoint to use a model instead; if that call fails, the built-in
 * extractor runs. The chunk is sent to that URL only when the variable is set.
 *
 * Every saved record is `suggested`. Capture never confirms. A shared space
 * never receives a private fact, and capture only writes into the Satchel
 * it is given, so private records are never copied across spaces.
 *
 * Each record's body ends with `Captured: "…"`, a short quote of the source
 * text. That line is how suggestions are found for confirm or dismiss.
 */

export const CAPTURE_MAX_CHARS = 20_000;
export const CAPTURE_MAX_FACTS = 12;
export const QUOTE_MAX = 180;
const CAPTURED_MARK = "Captured: ";

const WRITABLE: readonly RecordType[] = ["preference", "memory", "thread"];

const MONTH =
  "jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?";
const DAY = "\\d{1,2}(?:st|nd|rd|th)?";
const DATE = `(?:${MONTH})\\.?\\s+${DAY}(?:\\s*,?\\s*\\d{4})?(?:\\s*(?:to|through|until|-)\\s*(?:(?:${MONTH})\\.?\\s+)?${DAY}(?:\\s*,?\\s*\\d{4})?)?`;
const DATED = new RegExp(`^(?:the\\s+)?(.+?)\\s+(?:is|are|on)\\s+(${DATE})$`, "i");
const ISO_DATED = /^(?:the\s+)?(.+?)\s+(?:is|on)\s+(20\d{2}-\d{2}-\d{2})$/i;

const PRIVATE_RE =
  /\b(passwords?|passphrases?|social security|\bssn\b|passports?|credit cards?|bank accounts?|routing numbers?|api keys?|secret keys?|private keys?|passcodes?)\b|\bpin\s*(?:code|number|is|:)/i;

const USER_ROLES = new Set(["user", "human", "me"]);
const ASSISTANT_ROLES = new Set([
  "assistant", "agent", "system", "bot", "muse", "grok", "claude", "chatgpt", "dots", "satchel", "gpt",
]);

const VAGUE = new Set(["that", "this", "it", "them", "those", "these", "something", "anything"]);
const SKIP_SUBJECT = new Set([
  "problem", "issue", "question", "point", "guess", "thought", "feeling", "concern", "worry", "idea",
  "sense", "thing", "one", "other", "reason", "way", "case", "truth", "answer", "rest",
]);

export interface ExtractedFact {
  type: "preference" | "memory" | "thread";
  title: string;
  quote: string;
  detail?: string;
  kind?: MemoryKind;
  decided?: string[];
  open?: string[];
  next?: string;
  sensitivity?: Sensitivity;
}

/** A function that pulls atomic facts out of text. Quotes must come from the text. */
export type Extractor = (text: string) => ExtractedFact[] | Promise<ExtractedFact[]>;

export type CaptureItem =
  | { status: "suggested"; replayed?: boolean; record: ContextRecord; quote: string }
  | { status: "duplicate"; title: string; quote: string; matchedId?: string }
  | { status: "skipped"; title: string; quote: string; reason: string };

export interface CaptureResult {
  /** "llm" only when the model endpoint answered. A failure falls back to "rules". */
  extractor: "rules" | "llm";
  items: CaptureItem[];
}

export interface CaptureOptions {
  agent: string;
  idempotencyKey?: string;
  /** Inject an extractor. When omitted, the env LLM is used if configured, otherwise the built-in rules. */
  extractor?: Extractor;
  /** Defaults to process.env. Tests pass a plain object so they never call a configured endpoint. */
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
}

/** The quote stored on a captured record, or undefined when the body isn't one. */
export function quoteFromBody(body: string): string | undefined {
  const last = body.trim().split(/\n\n/).at(-1)?.trim() ?? "";
  const match = /^Captured: "([\s\S]*)"$/.exec(last);
  const quote = match?.[1]?.trim();
  return quote || undefined;
}

/** A suggestion capture saved, still waiting for the user. Ordinary suggested records are not included. */
export function isCaptureSuggestion(record: ContextRecord): boolean {
  return record.status === "suggested" && record.type !== "message" && quoteFromBody(record.body) !== undefined;
}

export function captureSummary(result: CaptureResult) {
  const suggested = [];
  const duplicates = [];
  const skipped = [];
  for (const item of result.items) {
    if (item.status === "suggested") {
      suggested.push({
        status: "suggested" as const,
        id: item.record.id,
        type: item.record.type,
        title: item.record.title,
        sensitivity: item.record.sensitivity,
        quote: item.quote,
        ...(item.replayed ? { replayed: true } : {}),
      });
    } else if (item.status === "duplicate") {
      duplicates.push({
        status: "duplicate" as const,
        title: item.title,
        ...(item.quote ? { quote: item.quote } : {}),
        ...(item.matchedId ? { matchedId: item.matchedId } : {}),
      });
    } else {
      skipped.push({
        status: "skipped" as const,
        title: item.title,
        reason: item.reason,
        ...(item.quote ? { quote: item.quote } : {}),
      });
    }
  }
  return {
    extractor: result.extractor,
    suggested,
    duplicates,
    skipped,
    note: suggested.length
      ? "Saved as suggestions only. Nothing was marked confirmed; the user confirms or dismisses them in Satchel."
      : "Nothing new was saved. Nothing was marked confirmed.",
  };
}

/**
 * Extract facts and save the new ones as `suggested` records.
 * The caller chooses the Satchel (private, or one shared space). Nothing is read from any other store.
 */
export async function captureFacts(
  satchel: Satchel,
  input: { text: string },
  opts: CaptureOptions,
): Promise<CaptureResult> {
  const text = input.text?.trim() ?? "";
  if (!text) throw new ValidationError("Capture needs the conversation or notes to read");
  if (text.length > CAPTURE_MAX_CHARS) {
    throw new ValidationError(`Capture reads at most ${CAPTURE_MAX_CHARS} characters at a time`);
  }

  const grant = opts.agent === USER ? undefined : await satchel.access(opts.agent);
  if (opts.agent !== USER && (!grant || !WRITABLE.some((type) => grant.write.includes(type)))) {
    throw new AccessDeniedError(opts.agent, "write", "memory");
  }

  const { facts, via } = await runExtractor(text, opts);
  const shared = (await satchel.manifest()).space?.kind === "shared";
  const existing = (await satchel.storage.list()).filter((record) => record.type !== "message" && isCurrent(record));
  const items: CaptureItem[] = [];
  const batchKey = (opts.idempotencyKey ?? "").slice(0, 200);

  for (const fact of facts) {
    const quote = quoteInSource(text, fact.quote);
    if (!quote || !fact.title.trim()) continue;
    const sensitivity: Sensitivity = textLooksPrivate(`${fact.title} ${quote}`) || fact.sensitivity === "private" ? "private" : "normal";
    if (shared && sensitivity === "private") {
      items.push({
        status: "skipped",
        title: "Private fact",
        quote: "",
        reason: "Private facts stay in your own Satchel and were not saved in this shared space",
      });
      continue;
    }
    if (grant && !grant.write.includes(fact.type)) {
      items.push({ status: "skipped", title: fact.title, quote, reason: `No write grant for ${fact.type} records` });
      continue;
    }

    const prior = existing.find((record) => sameFact(record.title, fact.title));
    if (prior) {
      const visible = opts.agent === USER || (prior.sensitivity !== "private" && (grant?.read.includes(prior.type) ?? true));
      items.push({
        status: "duplicate",
        title: fact.title,
        quote: sensitivity === "private" && shared ? "" : quote,
        ...(visible ? { matchedId: prior.id } : {}),
      });
      continue;
    }

    const idempotencyKey = batchKey ? `${batchKey}:${norm(fact.title).slice(0, 80)}` : undefined;
    let written;
    try {
      written = await satchel.write(
        {
          type: fact.type,
          title: fact.title,
          body: bodyWithQuote(fact.detail, quote),
          status: "suggested",
          sensitivity,
          ...(fact.type === "memory" ? { kind: fact.kind ?? "semantic" } : {}),
          ...(fact.type === "thread"
            ? { decided: fact.decided ?? [], open: fact.open ?? [], next: fact.next ?? "" }
            : {}),
        },
        { agent: opts.agent, idempotencyKey },
      );
    } catch (err) {
      if (err instanceof ValidationError && /private/i.test(err.message)) {
        items.push({
          status: "skipped",
          title: "Private fact",
          quote: "",
          reason: "Private facts stay in your own Satchel and were not saved in this shared space",
        });
        continue;
      }
      throw err;
    }
    if (written.status === "conflict" || written.record.status !== "suggested") {
      items.push({ status: "skipped", title: fact.title, quote, reason: "Could not save this as a suggestion" });
      continue;
    }
    let record = written.record;
    if (written.status === "replayed") {
      const priorEvent = (await satchel.storage.readLog()).find((event) => event.idempotencyKey === idempotencyKey && event.record);
      const stored = priorEvent ? await satchel.storage.get(priorEvent.recordId) : null;
      record = stored ?? priorEvent?.record ?? record;
    }
    if (record.type === "message") {
      items.push({ status: "skipped", title: fact.title, quote, reason: "Could not save this as a suggestion" });
      continue;
    }
    if (!existing.some((row) => row.id === record.id)) existing.push(record);
    items.push({ status: "suggested", replayed: written.status === "replayed", record, quote });
  }

  return { extractor: via, items };
}

/** Confirm or dismiss capture suggestions. Only the user, and only records capture created. */
export async function reviewSuggestions(
  satchel: Satchel,
  ids: string[],
  decision: "confirm" | "dismiss",
): Promise<{ done: string[]; skipped: { id: string; reason: string }[] }> {
  const done: string[] = [];
  const skipped: { id: string; reason: string }[] = [];
  const seen = new Set<string>();
  for (const id of ids.slice(0, 50)) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const record = await satchel.storage.get(id);
    if (!record || !isCaptureSuggestion(record) || !isCurrent(record)) {
      skipped.push({ id, reason: "not an open suggestion" });
      continue;
    }
    if (decision === "confirm") {
      const result = await satchel.write(
        { id: record.id, type: record.type, title: record.title, status: "confirmed" },
        { agent: USER, ifVersion: record.version, confirmedBy: "user" },
      );
      if (result.status === "conflict") skipped.push({ id, reason: "conflict" });
      else done.push(id);
    } else {
      const result = await satchel.delete(id, { agent: USER, ifVersion: record.version });
      if (result.status === "missing") skipped.push({ id, reason: "missing" });
      else done.push(id);
    }
  }
  return { done, skipped };
}

/** Clear statements only: preferences, decisions, names, dates, and explicit "remember that". */
export function extractDeterministic(text: string): ExtractedFact[] {
  const lines = keepSpeakerLines(text.slice(0, CAPTURE_MAX_CHARS));
  const { threads, rest } = pullThreads(lines);
  const facts = [...threads];
  for (const clause of clauses(rest)) {
    const fact = matchClause(clause);
    if (!fact) continue;
    facts.push(fact);
    if (facts.length >= CAPTURE_MAX_FACTS) break;
  }
  return dedupeFacts(facts).slice(0, CAPTURE_MAX_FACTS);
}

export interface LlmExtractorOptions {
  url: string;
  apiKey?: string;
  model?: string;
  fetchImpl?: typeof fetch;
}

/** OpenAI-compatible chat completions. Throws when the response isn't usable, so the caller can fall back. */
export async function extractWithLlm(text: string, opts: LlmExtractorOptions): Promise<ExtractedFact[]> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const response = await fetchImpl(opts.url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {}),
    },
    body: JSON.stringify({
      model: opts.model || "gpt-4o-mini",
      temperature: 0,
      messages: [
        {
          role: "system",
          content:
            "Extract atomic facts the user stated or decided. Reply with a JSON array only. " +
            'Each item is {"type":"preference"|"memory"|"thread","title":"short fact","quote":"exact excerpt from the input","sensitivity":"normal"|"private"}. ' +
            'Threads may include "decided", "open", and "next" string arrays or a string. ' +
            "quote must be copied verbatim from the input, at most 180 characters. Skip chatter, questions, and guesses. " +
            "Mark passwords, passport numbers, and similar secrets as private. At most 12 items. Never mark anything confirmed.",
        },
        { role: "user", content: text.slice(0, CAPTURE_MAX_CHARS) },
      ],
    }),
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) throw new Error(`Extractor responded ${response.status}`);
  const payload = (await response.json()) as { choices?: { message?: { content?: unknown } }[] };
  const content = messageText(payload.choices?.[0]?.message?.content);
  if (!content.trim()) throw new Error("Extractor returned an empty message");
  return dedupeFacts(parseLlmFacts(content, text)).slice(0, CAPTURE_MAX_FACTS);
}

async function runExtractor(
  text: string,
  opts: CaptureOptions,
): Promise<{ facts: ExtractedFact[]; via: "rules" | "llm" }> {
  if (opts.extractor) {
    try {
      return { facts: sanitize(await opts.extractor(text), text), via: "rules" };
    } catch {
      return { facts: sanitize(extractDeterministic(text), text), via: "rules" };
    }
  }
  const env = opts.env ?? process.env;
  const url = env.SATCHEL_CAPTURE_LLM_URL?.trim();
  if (!url) return { facts: sanitize(extractDeterministic(text), text), via: "rules" };
  try {
    const facts = await extractWithLlm(text, {
      url,
      apiKey: env.SATCHEL_CAPTURE_LLM_KEY,
      model: env.SATCHEL_CAPTURE_LLM_MODEL,
      fetchImpl: opts.fetch,
    });
    return { facts: sanitize(facts, text), via: "llm" };
  } catch {
    return { facts: sanitize(extractDeterministic(text), text), via: "rules" };
  }
}

function sanitize(facts: ExtractedFact[], source: string): ExtractedFact[] {
  const out: ExtractedFact[] = [];
  for (const fact of facts) {
    if (fact.type !== "preference" && fact.type !== "memory" && fact.type !== "thread") continue;
    const title = cleanTitle(fact.title);
    const quote = quoteInSource(source, fact.quote);
    if (!title || !quote) continue;
    const sensitivity: Sensitivity = textLooksPrivate(`${title} ${quote}`) || fact.sensitivity === "private" ? "private" : "normal";
    out.push({ ...fact, title, quote, sensitivity });
  }
  return dedupeFacts(out).slice(0, CAPTURE_MAX_FACTS);
}

function keepSpeakerLines(text: string): string[] {
  const raw = text.split(/\n/).map((line) => line.trim()).filter((line) => line.length > 0);
  const labeled = raw.some((line) => {
    const role = roleOf(line);
    return role === "user" || role === "assistant";
  });
  if (!labeled) return raw;
  const out: string[] = [];
  let speaker: "user" | "assistant" | "none" = "none";
  for (const line of raw) {
    const role = roleOf(line);
    if (role === "user") {
      speaker = "user";
      const rest = line.replace(/^[^:]{1,40}:\s+/, "").trim();
      if (rest) out.push(rest);
      continue;
    }
    if (role === "assistant") {
      speaker = "assistant";
      continue;
    }
    if (speaker !== "assistant") out.push(line);
  }
  return out;
}

function roleOf(line: string): "user" | "assistant" | undefined {
  const match = /^([A-Za-z][\w-]{0,24}):\s+/.exec(line);
  if (!match) return undefined;
  const name = match[1].toLowerCase();
  if (USER_ROLES.has(name)) return "user";
  if (ASSISTANT_ROLES.has(name)) return "assistant";
  return undefined;
}

function pullThreads(lines: string[]): { threads: ExtractedFact[]; rest: string[] } {
  const threads: ExtractedFact[] = [];
  const rest: string[] = [];
  let current: { title: string; decided: string[]; open: string[]; next: string; quotes: string[] } | null = null;
  const flush = (keep: boolean) => {
    if (!current) return;
    if (keep && (current.decided.length || current.open.length || current.next)) {
      threads.push({
        type: "thread",
        title: cleanTitle(current.title),
        quote: current.quotes.join(" "),
        decided: current.decided,
        open: current.open,
        next: current.next,
        sensitivity: textLooksPrivate(current.quotes.join(" ")) ? "private" : "normal",
      });
    } else {
      rest.push(...current.quotes);
    }
    current = null;
  };
  for (const line of lines) {
    const header = /^(?:thread|plan)\s*:\s*(.+)$/i.exec(line);
    if (header) {
      flush(true);
      current = { title: header[1], decided: [], open: [], next: "", quotes: [line] };
      continue;
    }
    if (current) {
      const decided = /^(?:decided|decision)\s*:\s*(.+)$/i.exec(line);
      const open = /^(?:still\s+open|open)\s*:\s*(.+)$/i.exec(line);
      const next = /^(?:next(?:\s+step)?)\s*:\s*(.+)$/i.exec(line);
      if (decided || open || next) {
        current.quotes.push(line);
        if (decided) current.decided.push(cleanPiece(decided[1]));
        if (open) current.open.push(cleanPiece(open[1]));
        if (next) current.next = cleanPiece(next[1]);
        continue;
      }
      flush(true);
    }
    rest.push(line);
  }
  flush(true);
  return { threads, rest };
}

function clauses(lines: string[]): string[] {
  const out: string[] = [];
  for (const line of lines) {
    const stripped = line.replace(/^[-*•]\s+/, "").trim();
    if (!stripped) continue;
    const parts = stripped
      .split(/(?<=[.!?])\s+|\s*;\s*|\s*,\s+and\s+|\s*,\s+(?=(?:max|budget)\b)/i)
      .map((part) => part.trim())
      .filter(Boolean);
    for (const part of parts) {
      if (part.length < 8 || part.length > 400 || part.endsWith("?")) continue;
      if (/^(?:do|does|did|what|when|where|why|how|who|which|can|could|would|should|is|are|am)\b/i.test(part)) continue;
      out.push(part);
    }
  }
  return out;
}

function matchClause(clause: string): ExtractedFact | null {
  const remember = /^(?:please\s+)?(?:remember|note|don'?t forget|do not forget)(?:\s+that)?[:,]?\s+(.+)/i.exec(clause);
  const core = (remember?.[1] ?? clause).replace(/[.!\s]+$/, "").trim();
  const quote = clause.replace(/[.!\s]+$/, "").trim();
  const fact = matchCore(core, quote);
  if (fact) return fact;
  if (remember && core.length >= 8 && !VAGUE.has(core.toLowerCase())) {
    return memory(cleanTitle(core), quote);
  }
  return null;
}

function matchCore(core: string, quote: string): ExtractedFact | null {
  const name = /^(?:my name is|call me)\s+([A-Z][\p{L}'’-]+(?:\s+[A-Z][\p{L}'’-]+){0,2})$/u.exec(core);
  if (name) return memory(`Name is ${name[1]}`, quote);

  const relation =
    /^my (partner|wife|husband|spouse|son|daughter|kid|child|mom|mother|dad|father|brother|sister|friend)(?:'s name)? is ([A-Z][\p{L}'’-]+(?:\s+[A-Z][\p{L}'’-]+){0,2})$/iu.exec(
      core,
    );
  if (relation) return memory(`${cap(relation[1])} is ${relation[2]}`, quote);

  const diet = /^(?:i|we)(?:'m| am| are)\s+((?:a |an )?(?:vegetarian|vegan|pescatarian)|allergic to .+)$/i.exec(core);
  if (diet) {
    const rest = diet[1].replace(/^(?:a|an)\s+/i, "");
    return preference(cap(rest), quote);
  }

  const called = /^(?:i am|i'm)\s+([A-Z][\p{L}'’-]+(?:\s+[A-Z][\p{L}'’-]+){0,2})$/u.exec(core);
  if (called && !/^(?:vegetarian|vegan|pescatarian)$/i.test(called[1])) return memory(`Name is ${called[1]}`, quote);

  const likes = /^(?:i|we)\s+(?:really\s+)?(?:(?:do not|don't)\s+)?(prefer|like|love|hate|dislike|want|need)\s+(.+)$/i.exec(core);
  if (likes && !vague(likes[2])) {
    const verb = likes[1].toLowerCase();
    const negative = /^(?:i|we)\s+(?:really\s+)?(?:do not|don't)\s+/i.test(core);
    return preference(`${stance(verb, negative)} ${cleanPiece(likes[2])}`, quote);
  }

  const always = /^(?:i|we)\s+(always|never)\s+(.+)$/i.exec(core);
  if (always && !vague(always[2])) return preference(`${cap(always[1])} ${cleanPiece(always[2])}`, quote);

  const rather = /^(?:i|we)'?d rather\s+(.+)$/i.exec(core);
  if (rather && !vague(rather[1])) return preference(`Prefers ${cleanPiece(rather[1])}`, quote);

  const decided = /^(?:we|i)\s+(?:have\s+)?(decided|agreed|chosen|picked|booked)\s+(?:on\s+|that\s+|to\s+)?(.+)$/i.exec(core);
  if (decided && !vague(decided[2])) {
    const prefix = decided[1].toLowerCase() === "booked" ? "Booked" : "Decided";
    return memory(`${prefix}: ${cleanPiece(decided[2])}`, quote);
  }

  const goWith = /^(?:let's|lets)\s+go with\s+(.+)$/i.exec(core);
  if (goWith && !vague(goWith[1])) return memory(`Decided: ${cleanPiece(goWith[1])}`, quote);

  const decidedLine = /^(?:decided|decision)\s*:\s*(.+)$/i.exec(core);
  if (decidedLine) return memory(`Decided: ${cleanPiece(decidedLine[1])}`, quote);

  const next = /^(?:next step(?:\s+is)?|next)\s*:\s*(.+)$/i.exec(core) ?? /^next step is\s+(.+)$/i.exec(core);
  if (next) return memory(`Next step: ${cleanPiece(next[1])}`, quote);

  const open = /^(?:still\s+open|open)\s*:\s*(.+)$/i.exec(core);
  if (open) return memory(`Still open: ${cleanPiece(open[1])}`, quote);

  const budget = /^(?:the\s+)?(?:max(?:imum)?|budget|limit|cap)\s+(?:is\s+)?(.+)$/i.exec(core);
  if (budget && /\$[\d,]+/.test(budget[1])) return memory(`Budget: ${cleanPiece(budget[1])}`, quote);

  const dated = DATED.exec(core) ?? ISO_DATED.exec(core);
  if (dated && !vague(dated[1]) && !SKIP_SUBJECT.has(dated[1].trim().toLowerCase())) {
    return memory(`${cleanPiece(dated[1])} is ${cleanPiece(dated[2])}`, quote);
  }

  const mine = /^my ([a-z][a-z\s]{0,40}?) is ([a-z0-9$][^,\n]{0,80})/i.exec(core);
  if (mine) {
    const subject = mine[1].trim().toLowerCase();
    if (!SKIP_SUBJECT.has(subject) && subject.split(/\s+/).length <= 4 && !vague(mine[2])) {
      const title = `${cap(mine[1].trim())} is ${cleanPiece(mine[2])}`;
      const type = /favorite|preference/.test(subject) ? "preference" : "memory";
      return type === "preference" ? preference(title, quote) : memory(title, quote);
    }
  }

  const theIs = /^(?:the\s+)([a-z][\w\s]{2,40}?) is ([a-z0-9$][^,\n]{0,80})/i.exec(core);
  if (theIs && textLooksPrivate(core)) return memory(`${cap(theIs[1].trim())} is ${cleanPiece(theIs[2])}`, quote);

  return null;
}

function stance(verb: string, negative: boolean): string {
  if (negative || verb === "hate" || verb === "dislike") return "Dislikes";
  if (verb === "prefer") return "Prefers";
  if (verb === "like") return "Likes";
  if (verb === "love") return "Loves";
  if (verb === "want") return "Wants";
  if (verb === "need") return "Needs";
  return cap(verb);
}

function preference(title: string, quote: string): ExtractedFact {
  return { type: "preference", title: cleanTitle(title), quote, sensitivity: textLooksPrivate(`${title} ${quote}`) ? "private" : "normal" };
}

function memory(title: string, quote: string): ExtractedFact {
  return {
    type: "memory",
    kind: "semantic",
    title: cleanTitle(title),
    quote,
    sensitivity: textLooksPrivate(`${title} ${quote}`) ? "private" : "normal",
  };
}

/** True when text looks like a secret agents should not see, such as a password or passport number. */
export function textLooksPrivate(text: string): boolean {
  return PRIVATE_RE.test(text) || /^\s*private\s*:/i.test(text);
}

function vague(value: string): boolean {
  return VAGUE.has(value.trim().toLowerCase().replace(/[.!]+$/, ""));
}

function cap(value: string): string {
  const text = value.trim();
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

function cleanPiece(value: string): string {
  let text = value.trim().replace(/^["']+|["']+$/g, "").replace(/[.!\s]+$/, "");
  text = text.replace(/^(?:the|that|to)\s+/i, "");
  if (text.length > 120) text = `${text.slice(0, 117).trimEnd()}…`;
  return text;
}

function cleanTitle(value: string): string {
  const text = cleanPiece(value);
  if (!text) return "";
  const titled = text.charAt(0).toUpperCase() + text.slice(1);
  return titled.length > 80 ? `${titled.slice(0, 77).trimEnd()}…` : titled;
}

function bodyWithQuote(detail: string | undefined, quote: string): string {
  const line = `${CAPTURED_MARK}"${quote.replace(/\s+/g, " ").trim().replaceAll('"', "'")}"`;
  const extra = detail?.trim();
  return extra ? `${extra}\n\n${line}` : line;
}

function quoteInSource(source: string, quote: string): string | undefined {
  const flat = (value: string) => value.replace(/\s+/g, " ").trim();
  const needle = flat(quote).replace(/…$/, "").trim();
  if (needle.length < 6) return undefined;
  if (!flat(source).includes(needle)) return undefined;
  const clipped = needle.length > QUOTE_MAX ? `${needle.slice(0, QUOTE_MAX - 1).trimEnd()}…` : needle;
  return clipped;
}

function norm(value: string): string {
  return value.toLowerCase().replace(/['’]/g, "").replace(/[^a-z0-9$]+/g, " ").trim().replace(/\s+/g, " ");
}

const STOP = new Set(["the", "and", "for", "that", "this", "with", "from", "your", "have", "has", "was", "are", "but", "not", "you", "its"]);

function tokenSet(value: string): Set<string> {
  return new Set(
    norm(value)
      .split(" ")
      .map((word) => (word.endsWith("s") && word.length > 4 ? word.slice(0, -1) : word))
      .filter((word) => word.length > 2 && !STOP.has(word)),
  );
}

function sameFact(a: string, b: string): boolean {
  const left = norm(a);
  const right = norm(b);
  if (!left || !right) return false;
  if (left === right) return true;
  const ta = tokenSet(a);
  const tb = tokenSet(b);
  if (ta.size === 0 || tb.size === 0) return false;
  const [small, big] = ta.size <= tb.size ? [ta, tb] : [tb, ta];
  for (const token of small) if (!big.has(token)) return false;
  if (small.size >= 2) return true;
  return [...small][0].length >= 5;
}

function dedupeFacts(facts: ExtractedFact[]): ExtractedFact[] {
  const kept: ExtractedFact[] = [];
  for (const fact of facts) {
    if (!fact.title.trim()) continue;
    if (kept.some((item) => sameFact(item.title, fact.title))) continue;
    kept.push(fact);
  }
  return kept;
}

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (part && typeof part === "object" && "text" in part && typeof part.text === "string" ? part.text : "")).join("");
}

function parseLlmFacts(raw: string, source: string): ExtractedFact[] {
  const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const start = trimmed.indexOf("[");
  const end = trimmed.lastIndexOf("]");
  if (start < 0 || end < start) throw new Error("Extractor did not return a JSON array");
  const parsed = JSON.parse(trimmed.slice(start, end + 1)) as unknown;
  if (!Array.isArray(parsed)) throw new Error("Extractor did not return a JSON array");
  const facts: ExtractedFact[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    if (row.type !== "preference" && row.type !== "memory" && row.type !== "thread") continue;
    if (typeof row.title !== "string" || typeof row.quote !== "string") continue;
    const fact: ExtractedFact = {
      type: row.type,
      title: row.title,
      quote: row.quote,
      sensitivity: row.sensitivity === "private" ? "private" : "normal",
    };
    if (row.type === "memory" && (row.kind === "episodic" || row.kind === "procedural" || row.kind === "semantic")) fact.kind = row.kind;
    if (row.type === "thread") {
      fact.decided = stringList(row.decided);
      fact.open = stringList(row.open);
      fact.next = typeof row.next === "string" ? row.next : "";
    }
    if (quoteInSource(source, fact.quote)) facts.push(fact);
  }
  return facts;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean).slice(0, 12);
}
