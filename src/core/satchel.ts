import { monotonicFactory } from "ulid";
import { VersionConflictError, type RecordWrite, type StorageAdapter } from "./adapter.js";
import type { ShareGate } from "./sharing.js";
import { keywordSearch, normalizeScores, type RecallHit } from "./recall.js";
import {
  FORMAT_VERSION,
  RECORD_TYPES,
  isCurrent,
  type AgentGrant,
  type ContextRecord,
  type LogEvent,
  type Manifest,
  type Member,
  type MemberRole,
  type MemoryKind,
  type MessageRecord,
  type RecordType,
  type Sensitivity,
  type SharingRules,
  type SpaceLink,
  type Source,
  type Status,
  type ThreadRecord,
} from "./types.js";

/** Ids sort in creation order, even for records made in the same millisecond. */
const ulid = monotonicFactory();

/** The agent name used for edits the user makes themselves (app, sheet, CLI). */
export const USER = "user";

/** Writer name for housekeeping Satchel does itself, such as clearing expired messages. */
export const SYSTEM = "satchel";

/** Message `to` value that reaches every agent the user has connected. */
export const ALL_AGENTS = "*";
/** Message `to` value that reaches every member's agents in a shared space. */
export const ALL_MEMBERS = "all";

/** What a member's agents may do in a shared space, by role. */
export const ROLE_GRANTS: Record<MemberRole, { read: RecordType[]; write: RecordType[] }> = {
  owner: { read: ["preference", "memory", "thread", "message"], write: ["preference", "memory", "thread", "message"] },
  editor: { read: ["preference", "memory", "thread", "message"], write: ["preference", "memory", "thread", "message"] },
  reader: { read: ["preference", "memory", "thread", "message"], write: [] },
};

/** `mem_B/muse` → `mem_B`; a plain agent name has no member. */
export const memberOf = (agent: string): string | undefined =>
  agent.includes("/") ? agent.slice(0, agent.indexOf("/")) : undefined;

/** How many records one decided item may cite. */
export const MAX_CITATIONS = 8;
const SOURCE_ID = /^[A-Za-z0-9_-]{1,80}$/;

/** satchel_recall defaults, and the most one call will return. */
export const RECALL_DEFAULT_LIMIT = 8;
export const RECALL_MAX_LIMIT = 25;
/** Extra matches fetched so grant and inbox filtering still fills `limit`. */
const RECALL_WINDOW = 50;

export const MESSAGE_DEFAULT_DAYS = 30;
export const MESSAGE_MAX_DAYS = 90;
/** Expired messages stay this long (hidden) before Satchel removes them. */
export const MESSAGE_GRACE_DAYS = 30;
export const MESSAGE_MAX_LENGTH = 4000;

export interface MessageInput {
  /** An agent name, "user", or "*" for every agent. Defaults to the sender of `replyTo`. */
  to?: string;
  body: string;
  /** Short subject; defaults to the first line of the body. */
  subject?: string;
  replyTo?: string;
  threadId?: string;
  /** Days until it expires: 1 to 90, default 30. */
  expiresInDays?: number;
}

/** A decided line, or the same line with the records it rests on. */
export type DecidedInput = string | { text: string; sources?: string[] };

/** Fields a writer may set. Omitted fields keep their stored value. */
export interface RecordInput {
  id?: string;
  type: RecordType;
  title?: string;
  body?: string;
  status?: Status;
  sensitivity?: Sensitivity;
  sourceUrl?: string;
  observedAt?: string;
  kind?: MemoryKind;
  decided?: DecidedInput[];
  open?: string[];
  /** Threads only: append items to decided without replacing the whole list. */
  addDecided?: DecidedInput[];
  /** Threads only: append items to open without replacing the whole list. */
  addOpen?: string[];
  /** Threads only: remove matching items from open. */
  removeOpen?: string[];
  /**
   * Threads only: set the records a decided item rests on. `item` is the
   * exact decided text, including one added in this same write. An empty
   * `sources` list clears the citation.
   */
  cite?: { item: string; sources: string[] }[];
  /**
   * Threads only: replace the whole citation map. Used when restoring a
   * stored thread. Omit this to keep citations for decided items that remain.
   */
  citations?: Record<string, string[]>;
  next?: string;
  /** Threads in a shared space: a memberId or member name who owns the next step. */
  assignee?: string;
  /**
   * Current records this write replaces. Each needs the version the writer
   * read. They stay stored as history and drop out of current reads.
   */
  supersedes?: { id: string; ifVersion: number }[];
}

export interface WriteOptions {
  /** Who is writing: an agent name, or USER. */
  agent: string;
  /** The version the writer read. Required when updating; omit when creating. */
  ifVersion?: number;
  /** Retrying with the same key never creates a duplicate change. */
  idempotencyKey?: string;
  /**
   * Required to set status "confirmed": only a user statement or evidence
   * (for example a booking email) may confirm something.
   */
  confirmedBy?: "user" | "evidence";
  /** Hold this for the person's approval whatever their sharing rules say. Only matters behind a share gate. */
  askFirst?: boolean;
}

export type WriteResult =
  | { status: "written" | "replayed"; record: ContextRecord }
  | {
      status: "conflict";
      current: ContextRecord | null;
      proposed: ContextRecord;
      /** The record whose version didn't match. The proposed record when it's that one. */
      conflictOn?: string;
    };

/** How many records one forget may preview or change. A wider match must name ids. */
export const FORGET_LIMIT = 50;

export interface ForgetMatch {
  id: string;
  type: RecordType;
  title: string;
  version: number;
  /** Body, shortened so a preview stays readable. */
  body: string;
}

export interface ForgetResult {
  status: "preview" | "forgotten" | "replayed" | "conflict";
  matches: ForgetMatch[];
  skipped: { id: string; reason: string }[];
  /** A text match found more than FORGET_LIMIT. Confirm with ids from the preview. */
  truncated?: boolean;
  message?: string;
  current?: ContextRecord | null;
}

export class AccessDeniedError extends Error {
  constructor(agent: string, action: "read" | "write", type: RecordType) {
    super(`Agent "${agent}" has no ${action} grant for ${type} records`);
    this.name = "AccessDeniedError";
  }
}

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}

const now = () => new Date().toISOString();

/**
 * The one place that holds Satchel's rules: merging, status, grants, privacy
 * and conflicts. It works the same over any StorageAdapter.
 */
export class Satchel {
  private readonly clock: () => string;
  private readonly ceiling?: { read: RecordType[]; write: RecordType[] };
  /**
   * Checks an assistant's writes against the person's sharing rules, on a
   * shared space opened for that assistant. It throws to stop a write.
   */
  private readonly gate?: ShareGate;

  constructor(
    readonly storage: StorageAdapter,
    clockOrOpts: (() => string) | { clock?: () => string; ceiling?: { read: RecordType[]; write: RecordType[] }; gate?: ShareGate } = now,
  ) {
    if (typeof clockOrOpts === "function") {
      this.clock = clockOrOpts;
    } else {
      this.clock = clockOrOpts.clock ?? now;
      this.ceiling = clockOrOpts.ceiling;
      this.gate = clockOrOpts.gate;
    }
  }

  /** Prepare storage and write a manifest if there is none. */
  async init(): Promise<Manifest> {
    await this.storage.init();
    const existing = await this.storage.getManifest();
    if (existing) return existing;
    const manifest: Manifest = {
      format: "satchel",
      formatVersion: FORMAT_VERSION,
      createdAt: this.clock(),
      grants: [],
    };
    await this.storage.setManifest(manifest);
    return manifest;
  }

  async grant(grant: AgentGrant): Promise<void> {
    if (grant.agent === USER) throw new ValidationError("The user always has full access");
    const manifest = await this.requireManifest();
    manifest.grants = manifest.grants.filter((g) => g.agent !== grant.agent).concat(grant);
    await this.storage.setManifest(manifest);
  }

  async revoke(agent: string): Promise<void> {
    const manifest = await this.requireManifest();
    manifest.grants = manifest.grants.filter((g) => g.agent !== agent);
    await this.storage.setManifest(manifest);
  }

  /**
   * Records an agent may see: only granted types, never private records, and
   * by default only current ones. Superseded and forgotten records stay stored;
   * pass `include: "retired"` or `"all"` to read them. The user sees everything
   * they're allowed to by that filter.
   */
  async list(
    agent: string,
    type?: RecordType,
    opts?: { include?: "current" | "retired" | "all" },
  ): Promise<ContextRecord[]> {
    const include = opts?.include ?? "current";
    const records = await this.storage.list(type);
    const filtered = records.filter((r) => (include === "all" ? true : include === "retired" ? !isCurrent(r) : isCurrent(r)));
    if (agent === USER) return filtered;
    const grant = await this.grantFor(agent);
    if (!grant) return [];
    const visible = this.visibleRecords(agent, filtered, grant);
    return this.redactCitations(agent, visible, grant, type);
  }

  /**
   * Records most relevant to `query`, best match first. Not the whole store:
   * the handoff carries the standing profile, and this is the lookup.
   * Postgres ranks with full-text search; every other adapter uses a keyword
   * match. The reader sees only granted types, never private records, and
   * only messages addressed to them that haven't expired, and never a
   * superseded or forgotten record — the same rules as list().
   */
  async recall(
    agent: string,
    query: string,
    opts: { limit?: number; types?: RecordType[] } = {},
  ): Promise<RecallHit[]> {
    const q = query.trim();
    if (!q) throw new ValidationError("Say what to look up");
    if (q.length > 500) throw new ValidationError("Keep the lookup under 500 characters");
    const requested = typeof opts.limit === "number" && Number.isFinite(opts.limit) ? opts.limit : RECALL_DEFAULT_LIMIT;
    const limit = Math.min(Math.max(Math.floor(requested), 1), RECALL_MAX_LIMIT);

    let types = opts.types?.length ? [...opts.types] : undefined;
    let skipSensitivity: Sensitivity | undefined;
    if (agent !== USER) {
      const grant = await this.grantFor(agent);
      if (!grant) return [];
      types = (types ?? [...RECORD_TYPES]).filter((t) => grant.read.includes(t));
      if (!types.length) return [];
      skipSensitivity = "private";
    }

    const window = Math.min(Math.max(limit * 5, limit), RECALL_WINDOW);
    const searchOpts = { limit: window, types, skipSensitivity };
    const hits = this.storage.search
      ? await this.storage.search(q, searchOpts)
      : keywordSearch((await this.storage.list()).filter(isCurrent), q, searchOpts);
    const at = this.clock();
    const visible = hits.filter((hit) => {
      const record = hit.record;
      if (!isCurrent(record)) return false;
      if (types && !types.includes(record.type)) return false;
      if (skipSensitivity && record.sensitivity === skipSensitivity) return false;
      if (record.type === "message" && agent !== USER && (!canSee(record, agent) || expired(record, at))) return false;
      return hit.score > 0;
    });
    return normalizeScores(visible.slice(0, limit));
  }

  async get(agent: string, id: string, opts?: { history?: boolean }): Promise<ContextRecord | null> {
    const record = await this.storage.get(id);
    if (!record) return null;
    if (!opts?.history && !isCurrent(record)) return null;
    if (agent === USER) return record;
    const grant = await this.grantFor(agent);
    if (!grant?.read.includes(record.type) || record.sensitivity === "private") return null;
    if (record.type === "message" && !canSee(record, agent)) return null;
    if (record.type !== "thread" || !record.citations) return record;
    const ids = new Set(this.visibleRecords(agent, (await this.storage.list()).filter(isCurrent), grant).map((r) => r.id));
    return redactRecord(record, ids);
  }

  /**
   * A message by id, including one already deleted because everyone it was
   * for has read it: that last copy comes from the log. Use it to answer or
   * look up a message, never to list an inbox.
   */
  async findMessage(agent: string, id: string): Promise<MessageRecord | null> {
    const live = await this.storage.get(id);
    if (live) {
      const seen = await this.get(agent, id);
      return seen?.type === "message" ? seen : null;
    }
    if (agent !== USER && !(await this.grantFor(agent))?.read.includes("message")) return null;
    const log = await this.storage.readLog();
    for (let i = log.length - 1; i >= 0; i--) {
      const r = log[i].record;
      if (log[i].recordId !== id || r?.type !== "message") continue;
      return agent === USER || canSee(r, agent) ? r : null;
    }
    return null;
  }

  async write(input: RecordInput, opts: WriteOptions): Promise<WriteResult> {
    if (input.type === "message") {
      throw new ValidationError("Messages are sent with sendMessage and can't be edited; send a reply instead");
    }
    await this.checkWrite(opts.agent, input.type);
    const manifest = await this.storage.getManifest();
    if (manifest?.space?.kind === "shared") {
      if (input.sensitivity === "private") {
        throw new ValidationError("A shared space can't hold private records; keep those in your own Satchel");
      }
      if (input.assignee) input = { ...input, assignee: this.resolveMember(manifest, input.assignee) };
    } else if (input.assignee) {
      throw new ValidationError("assignee is only for threads in a shared space");
    }
    const idempotencyKey = opts.idempotencyKey ?? ulid();
    const existing = input.id ? await this.storage.get(input.id) : null;

    if (existing && existing.type !== input.type) {
      throw new ValidationError(`Record ${existing.id} is a ${existing.type}, not a ${input.type}`);
    }
    if (existing && opts.ifVersion === undefined) {
      throw new ValidationError(`Updating ${existing.id} needs ifVersion (the version you read)`);
    }
    if (input.status === "confirmed" && existing?.status !== "confirmed" && !opts.confirmedBy) {
      throw new ValidationError(
        "Only a user statement or evidence can confirm a record; pass confirmedBy",
      );
    }
    if (attachesSources(input) && input.type !== "thread") {
      throw new ValidationError("Citations belong on a thread's decided items");
    }
    const attached = attachedSourceIds(input);
    if (attached.length) await this.assertCiteable(opts.agent, attached);

    if (existing && opts.ifVersion === existing.version && !isCurrent(existing)) {
      throw new ValidationError(retiredMessage(existing));
    }

    const proposed = this.merge(existing, input, opts.agent);
    const targets = await this.supersedeTargets(input.supersedes, opts.agent, proposed.id);
    if (targets.length) {
      const ids = [...(proposed.supersedes ?? [])];
      for (const t of targets) if (!ids.includes(t.id)) ids.push(t.id);
      proposed.supersedes = ids;
    }
    await this.gate?.({
      agent: opts.agent,
      kind: input.type,
      title: proposed.title,
      input,
      askFirst: opts.askFirst,
      ifVersion: opts.ifVersion,
      confirmedBy: opts.confirmedBy,
      idempotencyKey: opts.idempotencyKey,
      toName: input.assignee && manifest?.members?.find((m) => m.memberId === input.assignee)?.name,
      changes: existing?.title,
      replaces: targets.length ? targets.map((t) => t.record.title) : undefined,
    });
    const ifVersion = existing ? opts.ifVersion! : (opts.ifVersion ?? 0);
    const at = proposed.updatedAt;
    const event: LogEvent = {
      at,
      action: existing ? "update" : "create",
      recordId: proposed.id,
      recordType: proposed.type,
      agent: opts.agent,
      version: proposed.version,
      idempotencyKey,
      record: proposed,
    };
    const writes: RecordWrite[] = [{ record: proposed, ifVersion, event }];
    for (const t of targets) {
      const retired: ContextRecord = { ...t.record, supersededBy: proposed.id, version: t.record.version + 1, updatedAt: at };
      writes.push({
        record: retired,
        ifVersion: t.ifVersion,
        event: {
          at,
          action: "supersede",
          recordId: t.id,
          recordType: t.record.type,
          agent: opts.agent,
          version: retired.version,
          idempotencyKey: `${idempotencyKey}:supersede:${t.id}`,
          record: retired,
        },
      });
    }

    try {
      const { replayed } = await this.storage.apply(writes);
      if (replayed) {
        const logged = (await this.storage.readLog()).find((e) => e.idempotencyKey === idempotencyKey && e.record);
        return { status: "replayed", record: logged?.record ?? proposed };
      }
      return { status: "written", record: proposed };
    } catch (err) {
      if (!(err instanceof VersionConflictError)) throw err;
      // 3-way CRDT-lite auto-merge for collaborative threads: if both sides
      // touched disjoint fields or appended distinct list items, merge cleanly.
      if (err.recordId === proposed.id && ifVersion > 0 && proposed.type === "thread" && err.current?.type === "thread") {
        const merged = await this.tryMergeThread(ifVersion, err.current, proposed, opts.agent);
        if (merged) {
          try {
            const mergeEvent: LogEvent = { ...event, version: merged.version, record: merged };
            const { record, replayed } = await this.storage.put(merged, err.current.version, mergeEvent);
            return { status: replayed ? "replayed" : "written", record };
          } catch (retryErr) {
            if (!(retryErr instanceof VersionConflictError)) throw retryErr;
          }
        }
      }
      // A stale write of this record is kept for the user to resolve. A stale
      // version on a record being replaced writes nothing and isn't a second copy.
      if (err.recordId === proposed.id) {
        await this.storage.appendLog({
          ...event,
          action: "conflict",
          version: err.current?.version ?? 0,
          idempotencyKey: `${idempotencyKey}:conflict`,
        });
      }
      return { status: "conflict", current: err.current, proposed, conflictOn: err.recordId };
    }
  }

  /**
   * Hide records without erasing them. With `confirm` omitted or false, this
   * only lists what would be forgotten. Pass `confirm: true` to soft-delete
   * that set: the records stay stored, the log records who forgot them, and
   * current reads skip them. Messages are left to their own expiry.
   *
   * Match by id, by a case-insensitive title or body substring, or both.
   * An agent only sees records it can read, and can only forget ones it can write.
   * Private records are invisible to agents. A shared space is its own store,
   * so a forget here cannot reach another space.
   */
  async forget(
    input: { ids?: string[]; query?: string; type?: RecordType },
    opts: {
      agent: string;
      confirm?: boolean;
      idempotencyKey?: string;
      /** Versions from a preview. If one no longer matches, nothing is forgotten. */
      expected?: { id: string; ifVersion: number }[];
      /** Hold this for the person's approval whatever their sharing rules say. */
      askFirst?: boolean;
    } = { agent: USER },
  ): Promise<ForgetResult> {
    const ids = [...new Set((input.ids ?? []).map((id) => id.trim()).filter(Boolean))];
    const query = input.query?.trim().toLowerCase() ?? "";
    if (!ids.length && !query) throw new ValidationError("Say which records to forget: an id, or text from the title or body");
    if (input.type === "message") throw new ValidationError("Messages aren't forgotten this way");
    if (ids.length > FORGET_LIMIT) throw new ValidationError(`Forget at most ${FORGET_LIMIT} records at a time`);

    const skipped: { id: string; reason: string }[] = [];
    let matches: ContextRecord[] = [];
    if (ids.length) {
      for (const id of ids) {
        const record = await this.storage.get(id);
        const reason = await this.forgetSkip(opts.agent, record, id, input.type, query);
        if (reason) skipped.push({ id, reason });
        else if (record) matches.push(record);
      }
    } else {
      for (const record of await this.storage.list(input.type)) {
        if (await this.forgetSkip(opts.agent, record, record.id, input.type, query)) continue;
        matches.push(record);
      }
    }
    matches.sort((a, b) => a.id.localeCompare(b.id));
    const truncated = !ids.length && matches.length > FORGET_LIMIT;
    if (truncated) matches = matches.slice(0, FORGET_LIMIT);

    if (!opts.confirm) return { status: "preview", matches: matches.map(forgetMatch), skipped, truncated };
    if (truncated) {
      throw new ValidationError(
        `That matches more than ${FORGET_LIMIT} records. Preview, then confirm the ids you want forgotten.`,
      );
    }
    if (opts.idempotencyKey && !matches.length) {
      const replayed = await this.replayedForget(opts.idempotencyKey);
      if (replayed) return { status: "replayed", matches: replayed, skipped };
    }
    if (!matches.length) return { status: "forgotten", matches: [], skipped };

    const expected = new Map((opts.expected ?? []).map((e) => [e.id, e.ifVersion]));
    for (const record of matches) {
      const want = expected.get(record.id);
      if (want !== undefined && want !== record.version) {
        return {
          status: "conflict",
          matches: [],
          skipped,
          message: `Record ${record.id} changed since the preview. Nothing was forgotten.`,
          current: record,
        };
      }
    }

    const found = matches.map(forgetMatch);
    await this.gate?.({
      agent: opts.agent,
      kind: "forget",
      title: found.length === 1 ? found[0].title : `${found.length} records`,
      input: { ids: found.map((m) => m.id) },
      askFirst: opts.askFirst,
      idempotencyKey: opts.idempotencyKey,
      matches: found,
    });

    const idempotencyKey = opts.idempotencyKey ?? ulid();
    const at = this.clock();
    const writes: RecordWrite[] = matches.map((record, i) => {
      const next: ContextRecord = {
        ...record,
        forgottenAt: at,
        forgottenBy: opts.agent,
        version: record.version + 1,
        updatedAt: at,
      };
      return {
        record: next,
        ifVersion: record.version,
        event: {
          at,
          action: "forget",
          recordId: record.id,
          recordType: record.type,
          agent: opts.agent,
          version: next.version,
          idempotencyKey: i === 0 ? idempotencyKey : `${idempotencyKey}:forget:${record.id}`,
          record: next,
        },
      };
    });
    try {
      const { replayed } = await this.storage.apply(writes);
      if (replayed) {
        const again = await this.replayedForget(idempotencyKey);
        return { status: "replayed", matches: again ?? writes.map((w) => forgetMatch(w.record)), skipped };
      }
      return { status: "forgotten", matches: writes.map((w) => forgetMatch(w.record)), skipped };
    } catch (err) {
      if (!(err instanceof VersionConflictError)) throw err;
      return {
        status: "conflict",
        matches: [],
        skipped,
        message: `Record ${err.recordId} changed. Nothing was forgotten.`,
        current: err.current,
      };
    }
  }

  /**
   * Make a superseded or forgotten record current again. One record, one
   * version check. The newer record keeps its note that it once replaced this
   * one; both can be current after a restore.
   */
  async restore(
    id: string,
    opts: { agent: string; ifVersion: number; idempotencyKey?: string },
  ): Promise<{ status: "restored" | "replayed"; record: ContextRecord }> {
    const existing = await this.storage.get(id);
    if (!existing || !(await this.canRead(opts.agent, existing))) throw new ValidationError(`No record ${id}`);
    if (existing.type === "message") throw new ValidationError("Messages aren't restored this way");
    if (!(await this.canWrite(opts.agent, existing.type))) throw new AccessDeniedError(opts.agent, "write", existing.type);
    if (isCurrent(existing)) throw new ValidationError(`Record ${id} is already current`);
    const at = this.clock();
    const next: ContextRecord = { ...existing, version: existing.version + 1, updatedAt: at };
    delete next.supersededBy;
    delete next.forgottenAt;
    delete next.forgottenBy;
    const idempotencyKey = opts.idempotencyKey ?? ulid();
    const { replayed } = await this.storage.apply([
      {
        record: next,
        ifVersion: opts.ifVersion,
        event: {
          at,
          action: "restore",
          recordId: id,
          recordType: existing.type,
          agent: opts.agent,
          version: next.version,
          idempotencyKey,
          record: next,
        },
      },
    ]);
    if (replayed) {
      const logged = (await this.storage.readLog()).find((e) => e.idempotencyKey === idempotencyKey && e.record);
      return { status: "replayed", record: logged?.record ?? next };
    }
    return { status: "restored", record: next };
  }

  /** Deleting is always explicit; a write that omits fields never erases them. */
  async delete(
    id: string,
    opts: { agent: string; ifVersion: number; idempotencyKey?: string },
  ): Promise<{ status: "deleted" | "replayed" | "missing" }> {
    const existing = await this.storage.get(id);
    if (!existing) return { status: "missing" };
    await this.checkWrite(opts.agent, existing.type);
    if (existing.type === "message" && opts.agent !== USER && existing.source.agent !== opts.agent) {
      throw new ValidationError("Agents can only delete messages they sent");
    }
    const { replayed } = await this.storage.remove(id, opts.ifVersion, {
      at: this.clock(),
      action: "delete",
      recordId: id,
      recordType: existing.type,
      agent: opts.agent,
      version: existing.version,
      idempotencyKey: opts.idempotencyKey ?? ulid(),
    });
    return { status: replayed ? "replayed" : "deleted" };
  }

  /**
   * Leave a message in another agent's inbox (or the user's, or every
   * agent's). It waits in the user's storage until the recipient next calls
   * Satchel. Retrying with the same idempotency key never sends it twice.
   */
  async sendMessage(
    input: MessageInput,
    opts: {
      agent: string;
      idempotencyKey?: string;
      /**
       * The caller wakes the recipients itself right after this (as the MCP
       * and A2A servers do), so the store's change notification needn't.
       */
      wakesRecipients?: boolean;
      /** Hold this for the person's approval whatever their sharing rules say. */
      askFirst?: boolean;
    },
  ): Promise<{ status: "written" | "replayed"; record: MessageRecord }> {
    await this.checkWrite(opts.agent, "message");
    const body = input.body?.trim() ?? "";
    if (!body) throw new ValidationError("A message needs a body");
    if (body.length > MESSAGE_MAX_LENGTH) {
      throw new ValidationError(`Messages are short notes: at most ${MESSAGE_MAX_LENGTH} characters. Put longer content in a thread and link it with threadId`);
    }

    let to = input.to;
    if (input.replyTo) {
      const original = await this.findMessage(opts.agent, input.replyTo);
      if (!original) throw new ValidationError(`No message ${input.replyTo} that you can read`);
      to ??= original.source.agent;
    }
    if (!to) throw new ValidationError("Say who the message is for: an agent name, \"user\", or \"*\" for every agent");
    const manifest = await this.storage.getManifest();
    if (manifest?.space?.kind === "shared") to = this.resolveRecipient(manifest, to);
    const recipients = await this.recipients();
    const memberAgent = manifest?.space?.kind === "shared" && manifest.members?.some((m) => m.memberId === memberOf(to!));
    if (to !== ALL_AGENTS && to !== USER && !recipients.includes(to) && !memberAgent) {
      throw new ValidationError(
        `"${to}" isn't connected to this Satchel or can't read messages. You can message: ${[...recipients, USER, ALL_AGENTS].join(", ")}`,
      );
    }
    if (to === opts.agent) throw new ValidationError("That's you; pick another recipient");
    if (input.threadId && (await this.storage.get(input.threadId))?.type !== "thread") {
      throw new ValidationError(`No thread ${input.threadId}`);
    }

    const days = input.expiresInDays ?? MESSAGE_DEFAULT_DAYS;
    if (!Number.isInteger(days) || days < 1 || days > MESSAGE_MAX_DAYS) {
      throw new ValidationError(`expiresInDays must be a whole number from 1 to ${MESSAGE_MAX_DAYS}`);
    }
    const title = (input.subject?.trim() || body.split("\n")[0]).slice(0, 80);
    if (this.gate) {
      const member = manifest?.members?.find((m) => m.memberId === (memberOf(to!) ?? to));
      const everyone = to === ALL_MEMBERS || to === ALL_AGENTS;
      await this.gate({
        agent: opts.agent,
        kind: "message",
        title,
        input: { ...input, to },
        askFirst: opts.askFirst,
        idempotencyKey: opts.idempotencyKey,
        toName: member ? (memberOf(to) ? `${member.name}'s ${to.slice(member.memberId.length + 1)}` : member.name) : everyone ? "Everyone in the space" : to,
      });
    }
    const at = this.clock();
    const record: MessageRecord = {
      id: ulid(),
      type: "message",
      title,
      body,
      version: 1,
      status: "suggested",
      sensitivity: "normal",
      source: { agent: opts.agent },
      createdAt: at,
      updatedAt: at,
      to,
      expiresAt: new Date(Date.parse(at) + days * 86_400_000).toISOString(),
      readBy: [],
    };
    if (input.replyTo) record.replyTo = input.replyTo;
    if (input.threadId) record.threadId = input.threadId;
    if (opts.wakesRecipients) record.wokenAt = at;

    const idempotencyKey = opts.idempotencyKey ?? ulid();
    const { record: stored, replayed } = await this.storage.put(record, 0, {
      at,
      action: "create",
      recordId: record.id,
      recordType: "message",
      agent: opts.agent,
      version: 1,
      idempotencyKey,
      record,
    });
    if (!replayed) return { status: "written", record: stored as MessageRecord };
    // A retry: answer with the message the first attempt stored, not a new id.
    const first = (await this.storage.readLog()).find((e) => e.idempotencyKey === idempotencyKey && e.action === "create");
    const original = first && (await this.storage.get(first.recordId));
    return { status: "replayed", record: (original?.type === "message" ? original : stored) as MessageRecord };
  }

  /**
   * Messages waiting for `agent`: addressed to it (or to every agent), not
   * sent by it, not expired, and by default not yet marked read. Oldest first.
   * Reading does not mark anything read; call markRead once acted on.
   */
  async inbox(agent: string, opts: { includeRead?: boolean } = {}): Promise<MessageRecord[]> {
    const at = this.clock();
    return (await this.list(agent, "message"))
      .filter((m): m is MessageRecord => m.type === "message")
      .filter(
        (m) =>
          (agent === USER ? m.to === USER : addressedTo(m, agent)) &&
          m.source.agent !== agent &&
          !expired(m, at) &&
          (opts.includeRead || !m.readBy.includes(agent)),
      );
  }

  /** Messages `agent` sent that haven't expired, with who has read them. */
  async sent(agent: string): Promise<MessageRecord[]> {
    return (await this.list(agent, "message")).filter(
      (m): m is MessageRecord => m.type === "message" && m.source.agent === agent,
    );
  }

  /**
   * Add `agent` to each message's readBy. Read state is a set, so a version
   * clash with another reader is retried on the fresh copy rather than
   * reported as a conflict.
   */
  async markRead(
    agent: string,
    ids: string[],
  ): Promise<{ marked: string[]; skipped: { id: string; reason: string }[] }> {
    if (agent !== USER) {
      const grant = await this.grantFor(agent);
      if (!grant?.read.includes("message")) throw new AccessDeniedError(agent, "read", "message");
    }
    const marked: string[] = [];
    const skipped: { id: string; reason: string }[] = [];
    const manifest = await this.storage.getManifest();
    const run = async () => {
      // A batch can run again when the sheet changed under it; start clean.
      marked.length = 0;
      skipped.length = 0;
      for (const id of ids) {
        let done = false;
        for (let attempt = 0; attempt < 3 && !done; attempt++) {
          const m = await this.storage.get(id);
          if (m?.type !== "message" || (agent !== USER && !addressedTo(m, agent))) {
            skipped.push({ id, reason: "not a message addressed to you" });
            done = true;
            break;
          }
          if (m.readBy.includes(agent)) {
            marked.push(id);
            done = true;
            break;
          }
          const at = this.clock();
          const next: MessageRecord = { ...m, readBy: [...m.readBy, agent], version: m.version + 1, updatedAt: at };
          const event = { at, recordId: id, recordType: "message" as const, agent, version: next.version, idempotencyKey: ulid(), record: next };
          try {
            // The last reader deletes it: nobody needs it in storage any more.
            // The log keeps that final copy, so replies and lookups still work.
            if (readByAll(next, manifest)) await this.storage.remove(id, m.version, { ...event, action: "delete" });
            else await this.storage.put(next, m.version, { ...event, action: "update" });
            marked.push(id);
            done = true;
          } catch (err) {
            if (!(err instanceof VersionConflictError)) throw err;
            (this.storage as { invalidateCache?: () => void }).invalidateCache?.();
          }
        }
        if (!done) skipped.push({ id, reason: "busy; try again" });
      }
    };
    const batcher = this.storage as { runBatch?: <T>(fn: () => Promise<T>) => Promise<T> };
    if (ids.length > 1 && batcher.runBatch) await batcher.runBatch(run);
    else await run();
    return { marked, skipped };
  }

  /**
   * Remove messages everyone they were for has read (such as ones read before
   * read messages were deleted on the spot), and, as a backstop, messages
   * that expired more than MESSAGE_GRACE_DAYS ago, read or not. The log keeps
   * them. Safe to call often; does at most `max` deletes per call so a
   * request stays fast.
   */
  async sweepExpiredMessages(max = 5): Promise<number> {
    const cutoff = new Date(Date.parse(this.clock()) - MESSAGE_GRACE_DAYS * 86_400_000).toISOString();
    const manifest = await this.storage.getManifest();
    const old = (await this.storage.list("message"))
      .filter((m): m is MessageRecord => m.type === "message" && (m.expiresAt < cutoff || readByAll(m, manifest)))
      .slice(0, max);
    let removed = 0;
    for (const m of old) {
      try {
        await this.storage.remove(m.id, m.version, {
          at: this.clock(),
          action: "delete",
          recordId: m.id,
          recordType: "message",
          agent: SYSTEM,
          version: m.version,
          idempotencyKey: `expire:${m.id}`,
        });
        removed++;
      } catch (err) {
        if (!(err instanceof VersionConflictError)) throw err;
      }
    }
    return removed;
  }

  /**
   * Who a message can be addressed to: agents granted read on messages, and
   * in a shared space also each member (all their agents) and "all".
   */
  async recipients(): Promise<string[]> {
    const manifest = await this.storage.getManifest();
    const agents = (manifest?.grants ?? []).filter((g) => g.read.includes("message")).map((g) => g.agent);
    if (manifest?.space?.kind !== "shared") return agents;
    return [...agents, ...(manifest.members ?? []).map((m) => m.memberId), ALL_MEMBERS];
  }

  /** What `agent` may read and write here, after role limits. */
  async access(agent: string): Promise<AgentGrant | undefined> {
    return this.grantFor(agent);
  }

  async manifest(): Promise<Manifest> {
    return this.requireManifest();
  }

  // ---- Spaces -------------------------------------------------------------

  /**
   * The person this private Satchel belongs to. Creates their memberId the
   * first time, so older Satchels can join shared spaces without migrating.
   */
  async owner(name?: string): Promise<{ memberId: string; name: string }> {
    const manifest = await this.requireManifest();
    if (manifest.space?.kind === "shared") throw new ValidationError("A shared space has members, not an owner record");
    if (manifest.owner) {
      if (name && manifest.owner.name !== name) {
        manifest.owner = { ...manifest.owner, name };
        await this.storage.setManifest(manifest);
      }
      return manifest.owner;
    }
    manifest.owner = { memberId: `mem_${ulid()}`, name: name || "Me" };
    await this.storage.setManifest(manifest);
    return manifest.owner;
  }

  /** Turn an empty store into a shared space owned by `owner`. */
  async initShared(
    space: { id?: string; name: string },
    owner: { memberId: string; name: string },
    agents: string[] = [],
  ): Promise<Manifest> {
    await this.storage.init();
    const existing = await this.storage.getManifest();
    if (existing?.space?.kind === "shared") return existing;
    if ((await this.storage.list()).length > 0) throw new ValidationError("A shared space must start empty");
    const manifest: Manifest = {
      format: "satchel",
      formatVersion: FORMAT_VERSION,
      createdAt: this.clock(),
      space: { id: space.id ?? `spc_${ulid()}`, name: space.name, kind: "shared" },
      members: [],
      grants: [],
    };
    await this.storage.setManifest(manifest);
    await this.addMember(owner, "owner", agents);
    return this.requireManifest();
  }

  /**
   * Add or update a member of a shared space and grant their agents what
   * their role allows. A member's agents write as `${memberId}/${agent}`.
   */
  async addMember(person: { memberId: string; name: string }, role: MemberRole, agents: string[] = []): Promise<Member> {
    const manifest = await this.requireShared();
    const members = manifest.members ?? [];
    const prior = members.find((m) => m.memberId === person.memberId);
    if (prior?.role === "owner") role = "owner";
    else if (role === "owner" && members.some((m) => m.role === "owner")) role = "editor";
    const member: Member = { memberId: person.memberId, name: person.name, role, joinedAt: prior?.joinedAt ?? this.clock() };
    manifest.members = members.filter((m) => m.memberId !== person.memberId).concat(member);
    const prefix = `${person.memberId}/`;
    // Agents listed here get explicit grants; any other agent of this member gets its role's access.
    manifest.grants = manifest.grants
      .filter((g) => !g.agent.startsWith(prefix))
      .concat(agents.map((a) => ({ agent: prefix + a, ...ROLE_GRANTS[role] })));
    await this.storage.setManifest(manifest);
    return member;
  }

  /** Remove a member and every grant of their agents. The owner can't be removed; they delete the space instead. */
  async removeMember(memberId: string): Promise<void> {
    const manifest = await this.requireShared();
    const member = manifest.members?.find((m) => m.memberId === memberId);
    if (!member) return;
    if (member.role === "owner") throw new ValidationError("The owner can't be removed; delete the space instead");
    manifest.members = manifest.members!.filter((m) => m.memberId !== memberId);
    manifest.grants = manifest.grants.filter((g) => memberOf(g.agent) !== memberId);
    await this.storage.setManifest(manifest);
  }

  /**
   * Shared space: its owner deletes it. Every member and grant goes, so no
   * agent can read or write it again, and the manifest keeps a `deletedAt`
   * marker so members' Satchels drop their link when they next reach it.
   * Removing the storage itself (the sheet, schema or repo) is the caller's
   * job. Returns the members as they were, e.g. to drop their database logins.
   */
  async deleteShared(byMemberId: string): Promise<Member[]> {
    const manifest = await this.requireShared();
    const members = manifest.members ?? [];
    if (members.find((m) => m.memberId === byMemberId)?.role !== "owner") {
      throw new ValidationError("Only the space's owner can delete it");
    }
    manifest.space = { ...manifest.space!, deletedAt: manifest.space!.deletedAt ?? this.clock() };
    manifest.members = [];
    manifest.grants = [];
    await this.storage.setManifest(manifest);
    return members;
  }

  /** Private space: remember a shared space this user joined. */
  async linkSpace(link: SpaceLink): Promise<void> {
    const manifest = await this.requireManifest();
    if (manifest.space?.kind === "shared") throw new ValidationError("Spaces are listed in your own Satchel, not a shared one");
    // Joining again or following a move must never loosen the person's rules: only setSpaceRules changes them.
    const { rules: _ignored, ...next } = link;
    const rules = manifest.spaces?.find((s) => s.id === link.id)?.rules;
    manifest.spaces = (manifest.spaces ?? []).filter((s) => s.id !== link.id).concat(rules ? { ...next, rules } : next);
    await this.storage.setManifest(manifest);
  }

  /** Private space: set what this person's assistants may share in one space without asking. */
  async setSpaceRules(id: string, rules: SharingRules): Promise<void> {
    const manifest = await this.requireManifest();
    const link = manifest.spaces?.find((s) => s.id === id);
    if (!link) throw new ValidationError(`You aren't in a space "${id}"`);
    link.rules = rules;
    await this.storage.setManifest(manifest);
  }

  async unlinkSpace(id: string): Promise<void> {
    const manifest = await this.requireManifest();
    manifest.spaces = (manifest.spaces ?? []).filter((s) => s.id !== id);
    await this.storage.setManifest(manifest);
  }

  /** "Alex", "alex" or "mem_B" → "mem_B". */
  private resolveMember(manifest: Manifest, who: string): string {
    const members = manifest.members ?? [];
    const found =
      members.find((m) => m.memberId === who) ??
      members.find((m) => m.name.toLowerCase() === who.trim().toLowerCase());
    if (!found) {
      throw new ValidationError(`No member "${who}" in this space. Members: ${members.map((m) => m.name).join(", ")}`);
    }
    return found.memberId;
  }

  /** In a shared space, accept member names: "Alex" → "mem_B", "Alex/muse" → "mem_B/muse". */
  private resolveRecipient(manifest: Manifest, to: string): string {
    if (to === USER) throw new ValidationError("In a shared space, name the member (or \"all\") instead of \"user\"");
    if (to === ALL_AGENTS || to === ALL_MEMBERS) return to;
    const [who, agent] = to.split("/", 2);
    const members = manifest.members ?? [];
    const known = members.some((m) => m.memberId === who) || members.some((m) => m.name.toLowerCase() === who.toLowerCase());
    if (!known) return to;
    const memberId = this.resolveMember(manifest, who);
    return agent ? `${memberId}/${agent}` : memberId;
  }

  private async requireShared(): Promise<Manifest> {
    const manifest = await this.requireManifest();
    if (manifest.space?.kind !== "shared") throw new ValidationError("Not a shared space");
    return manifest;
  }

  /** Conflicts still waiting for the user: the stored record has not changed since. */
  async conflicts(): Promise<
    { current: ContextRecord | null; proposed: ContextRecord; at: string; agent: string }[]
  > {
    const log = await this.storage.readLog({ action: "conflict" });
    const open = [];
    for (const e of log) {
      if (e.action !== "conflict" || !e.record) continue;
      const current = await this.storage.get(e.recordId);
      if ((current?.version ?? 0) === e.version) {
        open.push({ current, proposed: e.record, at: e.at, agent: e.agent });
      }
    }
    return open;
  }

  /** Every version a record has had, oldest first, for review or undo. */
  async history(id: string): Promise<LogEvent[]> {
    return this.storage.readLog({ recordId: id });
  }

  /** Attempt a clean 3-way merge of a thread conflict against its base version in the log. */
  private async tryMergeThread(
    baseVersion: number,
    current: ThreadRecord,
    proposed: ThreadRecord,
    agent: string,
  ): Promise<ThreadRecord | null> {
    const hist = await this.history(proposed.id);
    const baseEvent = hist.find((e) => (e.action === "create" || e.action === "update") && e.version === baseVersion && e.record?.type === "thread");
    const base = baseEvent?.record?.type === "thread" ? baseEvent.record : undefined;
    if (!base) return null;

    const pickScalar = <T>(b: T, c: T, p: T): { ok: true; value: T } | { ok: false } => {
      if (p === b) return { ok: true, value: c };
      if (c === b) return { ok: true, value: p };
      if (c === p) return { ok: true, value: c };
      return { ok: false };
    };

    const title = pickScalar(base.title, current.title, proposed.title);
    const body = pickScalar(base.body, current.body, proposed.body);
    const next = pickScalar(base.next, current.next, proposed.next);
    const status = pickScalar(base.status, current.status, proposed.status);
    const sensitivity = pickScalar(base.sensitivity, current.sensitivity, proposed.sensitivity);
    const assignee = pickScalar(base.assignee, current.assignee, proposed.assignee);
    if (!title.ok || !body.ok || !next.ok || !status.ok || !sensitivity.ok || !assignee.ok) return null;

    const merged: ThreadRecord = {
      ...current,
      title: title.value,
      body: body.value,
      next: next.value,
      status: status.value,
      sensitivity: sensitivity.value,
      decided: mergeStringSet(base.decided, current.decided, proposed.decided),
      open: mergeStringSet(base.open, current.open, proposed.open),
      version: current.version + 1,
      source: { agent },
      updatedAt: this.clock(),
    };
    if (assignee.value) merged.assignee = assignee.value;
    else delete merged.assignee;
    return merged;
  }

  private merge(existing: ContextRecord | null, input: RecordInput, agent: string): ContextRecord {
    const at = this.clock();
    const source: Source = { agent };
    if (input.sourceUrl) source.url = input.sourceUrl;
    const pick = <T>(value: T | undefined, fallback: T): T =>
      value === undefined ? fallback : value;

    const base = {
      id: existing?.id ?? input.id ?? ulid(),
      title: pick(input.title, existing?.title ?? ""),
      body: pick(input.body, existing?.body ?? ""),
      version: (existing?.version ?? 0) + 1,
      status: pick(input.status, existing?.status ?? "suggested"),
      sensitivity: pick(input.sensitivity, existing?.sensitivity ?? "normal"),
      source,
      createdAt: existing?.createdAt ?? at,
      updatedAt: at,
    };
    const observedAt = pick(input.observedAt, existing?.observedAt);
    if (observedAt) Object.assign(base, { observedAt });
    if (existing?.supersedes?.length) Object.assign(base, { supersedes: [...existing.supersedes] });
    if (!base.title) throw new ValidationError("A record needs a title");

    switch (input.type) {
      case "preference":
        return { ...base, type: "preference" };
      case "memory": {
        const prev = existing?.type === "memory" ? existing : undefined;
        return { ...base, type: "memory", kind: pick(input.kind, prev?.kind ?? "semantic") };
      }
      case "thread": {
        const prev = existing?.type === "thread" ? existing : undefined;
        // Sources named on this write replace that item's citations. Items
        // left as plain text keep whatever they already cited.
        const specified = new Map<string, string[]>();
        const takeSources = (text: string, sources: string[] | undefined) => {
          if (sources === undefined) return;
          specified.set(text, normalizeSources(sources) ?? []);
        };

        let decided: string[];
        if (input.decided !== undefined) {
          decided = [];
          for (const item of input.decided) {
            if (typeof item === "string") {
              decided.push(item);
              continue;
            }
            const text = item.text.trim();
            if (!text) continue;
            if (!decided.includes(text)) decided.push(text);
            takeSources(text, item.sources);
          }
        } else {
          decided = [...(prev?.decided ?? [])];
        }
        for (const item of input.addDecided ?? []) {
          const text = (typeof item === "string" ? item : item.text).trim();
          if (!text) continue;
          if (!decided.includes(text)) decided.push(text);
          if (typeof item !== "string") takeSources(text, item.sources);
        }
        for (const c of input.cite ?? []) {
          const text = c.item.trim();
          if (!text) continue;
          if (!decided.includes(text)) {
            throw new ValidationError(`"${text}" isn't decided yet. Add it with decided or addDecided in the same write.`);
          }
          takeSources(text, c.sources ?? []);
        }

        let open = [...pick(input.open, prev?.open ?? [])];
        if (input.removeOpen?.length) {
          const drop = new Set(input.removeOpen.map((s) => s.trim().toLowerCase()));
          open = open.filter((item) => !drop.has(item.trim().toLowerCase()));
        }
        for (const item of input.addOpen ?? []) {
          const t = item.trim();
          if (t && !open.includes(t)) open.push(t);
        }
        const citations: Record<string, string[]> = {};
        const priorCitations = input.citations !== undefined ? input.citations : (prev?.citations ?? {});
        for (const text of decided) {
          const sources = specified.has(text) ? specified.get(text)! : storedIds(priorCitations[text]);
          if (sources?.length) citations[text] = sources;
        }
        const thread: ThreadRecord = {
          ...base,
          type: "thread",
          decided,
          open,
          next: pick(input.next, prev?.next ?? ""),
        };
        const assignee = pick(input.assignee, prev?.assignee);
        if (assignee) thread.assignee = assignee;
        if (Object.keys(citations).length) thread.citations = citations;
        return thread;
      }
      case "message":
        throw new ValidationError("Messages are sent with sendMessage");
    }
  }

  private async supersedeTargets(
    requested: { id: string; ifVersion: number }[] | undefined,
    agent: string,
    nextId: string,
  ): Promise<{ id: string; ifVersion: number; record: ContextRecord }[]> {
    if (!requested?.length) return [];
    const seen = new Set<string>();
    const out: { id: string; ifVersion: number; record: ContextRecord }[] = [];
    for (const t of requested) {
      if (!t?.id || seen.has(t.id)) continue;
      seen.add(t.id);
      if (t.id === nextId) throw new ValidationError("A record can't replace itself");
      if (!Number.isInteger(t.ifVersion) || t.ifVersion < 1) {
        throw new ValidationError(`Replacing ${t.id} needs the version you read`);
      }
      const record = await this.storage.get(t.id);
      if (!record || !(await this.canRead(agent, record))) {
        throw new ValidationError(`No current record ${t.id} that you can change`);
      }
      if (record.type === "message") throw new ValidationError("Messages can't be replaced this way");
      if (!(await this.canWrite(agent, record.type))) throw new AccessDeniedError(agent, "write", record.type);
      // Version mismatches are left to apply(), so a retry of the same idempotency key still replays.
      if (record.version === t.ifVersion && !isCurrent(record)) throw new ValidationError(retiredMessage(record));
      out.push({ id: t.id, ifVersion: t.ifVersion, record });
    }
    if (out.length > 20) throw new ValidationError("A write can replace at most 20 records");
    return out;
  }

  /**
   * Why this record can't be forgotten, or null when it can.
   * `query` is already trimmed and lowercased; an empty query matches everything.
   * Suggested records are included: status does not keep a fact current.
   */
  private async forgetSkip(
    agent: string,
    record: ContextRecord | null,
    id: string,
    type: RecordType | undefined,
    query: string,
  ): Promise<string | null> {
    if (!record || !(await this.canRead(agent, record))) return `No current record ${id} that you can change`;
    if (record.type === "message") return "Messages aren't forgotten this way";
    if (type && record.type !== type) return `Record ${id} is a ${record.type}, not a ${type}`;
    if (!isCurrent(record)) return record.forgottenAt ? "Already forgotten" : "Already superseded";
    if (!(await this.canWrite(agent, record.type))) return `You can't change ${record.type} records`;
    if (query && !`${record.title}\n${record.body}`.toLowerCase().includes(query)) return "Doesn't match that text";
    return null;
  }

  private async replayedForget(key: string): Promise<ForgetMatch[] | null> {
    const log = await this.storage.readLog();
    const hit = log.find((e) => e.idempotencyKey === key);
    if (!hit) return null;
    if (hit.action !== "forget") throw new ValidationError("That idempotency key was already used");
    return log
      .filter(
        (e) =>
          e.action === "forget" &&
          e.record &&
          (e.idempotencyKey === key || e.idempotencyKey.startsWith(`${key}:forget:`)),
      )
      .map((e) => forgetMatch(e.record!));
  }

  private async canRead(agent: string, record: ContextRecord): Promise<boolean> {
    if (agent === USER) return true;
    if (record.sensitivity === "private") return false;
    const grant = await this.grantFor(agent);
    if (!grant?.read.includes(record.type)) return false;
    if (record.type === "message" && !canSee(record, agent)) return false;
    return true;
  }

  private async canWrite(agent: string, type: RecordType): Promise<boolean> {
    if (agent === USER) return true;
    const grant = await this.grantFor(agent);
    return !!grant?.write.includes(type);
  }

  /**
   * Drop citation ids this agent cannot open, including records that were
   * superseded or forgotten. Stored citations stay as they are; a memory made
   * private or replaced later disappears from the agent's view of the thread
   * without a rewrite, and never appears in a shared space.
   */
  private async redactCitations(
    agent: string,
    visible: ContextRecord[],
    grant: AgentGrant,
    type: RecordType | undefined,
  ): Promise<ContextRecord[]> {
    const needs = visible.some((r) => r.type === "thread" && r.citations && Object.keys(r.citations).length > 0);
    if (!needs) return visible;
    const source = (type ? await this.storage.list() : visible).filter(isCurrent);
    const ids = new Set(this.visibleRecords(agent, source, grant).map((r) => r.id));
    return visible.map((r) => redactRecord(r, ids));
  }

  private visibleRecords(agent: string, records: ContextRecord[], grant: AgentGrant): ContextRecord[] {
    const at = this.clock();
    return records.filter(
      (r) =>
        grant.read.includes(r.type) &&
        r.sensitivity !== "private" &&
        (r.type !== "message" || (canSee(r, agent) && !expired(r, at))),
    );
  }

  /** A citation has to point at a current record in this same store that the writer can read. */
  private async assertCiteable(agent: string, ids: string[]): Promise<void> {
    const grant = agent === USER ? undefined : await this.grantFor(agent);
    for (const id of ids) {
      const record = await this.storage.get(id);
      const current = record && isCurrent(record);
      if (agent !== USER) {
        if (!current || record.sensitivity === "private" || record.type === "message" || !grant?.read.includes(record.type)) {
          throw new ValidationError(`No record ${id} that you can cite. Cite a current memory, preference, or thread you can read.`);
        }
        continue;
      }
      if (!record) throw new ValidationError(`No record ${id} to cite`);
      if (!current) throw new ValidationError(`Record ${id} is no longer current. Cite the record that replaced it, or restore it first.`);
      if (record.sensitivity === "private") {
        throw new ValidationError("Private records can't be cited, because the citation would point other agents at them");
      }
      if (record.type === "message") {
        throw new ValidationError("Messages can't be cited; cite a memory, preference, or thread");
      }
    }
  }

  private async checkWrite(agent: string, type: RecordType): Promise<void> {
    if (agent === USER) return;
    const grant = await this.grantFor(agent);
    if (!grant?.write.includes(type)) throw new AccessDeniedError(agent, "write", type);
  }

  /**
   * The agent's grant. In a shared space it also needs its member to still be
   * a member, and a member can never do more than their role allows: a
   * removed member's agents fail closed even if a stale grant remains.
   */
  private async grantFor(agent: string): Promise<AgentGrant | undefined> {
    const manifest = await this.storage.getManifest();
    const explicit = manifest?.grants.find((g) => g.agent === agent);
    if (manifest?.space?.kind !== "shared") return explicit;
    const member = manifest.members?.find((m) => m.memberId === memberOf(agent));
    if (!member) return undefined;
    const allowed = ROLE_GRANTS[member.role];
    // Without a narrower grant, each of a member's agents gets what their role allows,
    // capped by the agent's private grant ceiling so a read-only agent cannot escalate.
    const grant = explicit ?? { agent, ...allowed };
    let read = grant.read.filter((t) => allowed.read.includes(t));
    let write = grant.write.filter((t) => allowed.write.includes(t));
    if (this.ceiling) {
      read = read.filter((t) => this.ceiling!.read.includes(t));
      write = write.filter((t) => this.ceiling!.write.includes(t));
    }
    return { agent, read, write };
  }

  private async requireManifest(): Promise<Manifest> {
    const manifest = await this.storage.getManifest();
    if (!manifest) throw new ValidationError("Call init() first");
    return manifest;
  }
}

/** Commutative 3-way set merge: preserves additions & removals from both sides relative to base. */
function mergeStringSet(base: string[], current: string[], proposed: string[]): string[] {
  const baseSet = new Set(base);
  const propSet = new Set(proposed);
  const removedByProp = new Set(base.filter((x) => !propSet.has(x)));
  const out = current.filter((x) => !removedByProp.has(x));
  for (const item of proposed) {
    if (!baseSet.has(item) && !out.includes(item)) out.push(item);
  }
  return out;
}

const retiredMessage = (record: ContextRecord) =>
  record.forgottenAt
    ? `Record ${record.id} was forgotten. Restore it before editing.`
    : `Record ${record.id} was replaced by ${record.supersededBy}. It is history now.`;

const forgetMatch = (record: ContextRecord): ForgetMatch => ({
  id: record.id,
  type: record.type,
  title: record.title,
  version: record.version,
  body: record.body.length > 280 ? `${record.body.slice(0, 277)}…` : record.body,
});

/** Whether a message is for this agent: by name, by its member, or to everyone. */
export const addressedTo = (m: MessageRecord, agent: string) =>
  m.to === agent ||
  m.to === ALL_AGENTS ||
  m.to === ALL_MEMBERS ||
  (memberOf(agent) !== undefined && m.to === memberOf(agent));

/**
 * Whether everyone a message was for has read it, so it can be deleted.
 * - One agent, or "user": that one has read it.
 * - "*" in a private Satchel: every other agent that can read messages.
 * - In a shared space, read state counts per member (a person), since a
 *   space doesn't list each member's assistants: a member has read it when
 *   any of their assistants has. A message to a member needs that member;
 *   "all" (or "*") needs every member except the sender's own.
 * With nobody to read it, it is never "read by all" and waits for expiry.
 */
export function readByAll(m: MessageRecord, manifest: Manifest | null): boolean {
  const shared = manifest?.space?.kind === "shared";
  const memberRead = (memberId: string) => m.readBy.some((r) => memberOf(r) === memberId);
  if (m.to === ALL_AGENTS || m.to === ALL_MEMBERS) {
    if (shared) {
      const sender = memberOf(m.source.agent);
      const members = (manifest!.members ?? []).map((x) => x.memberId).filter((id) => id !== sender);
      return members.length > 0 && members.every(memberRead);
    }
    const agents = (manifest?.grants ?? [])
      .filter((g) => g.read.includes("message") && g.agent !== m.source.agent)
      .map((g) => g.agent);
    return agents.length > 0 && agents.every((a) => m.readBy.includes(a));
  }
  if (shared && manifest!.members?.some((x) => x.memberId === m.to)) return memberRead(m.to);
  return m.readBy.includes(m.to);
}

/** An agent sees messages addressed to it, or sent by it. */
const canSee = (m: MessageRecord, agent: string) => addressedTo(m, agent) || m.source.agent === agent;

const expired = (m: MessageRecord, at: string) => m.expiresAt <= at;

const attachesSources = (input: RecordInput) =>
  input.cite !== undefined ||
  input.citations !== undefined ||
  (input.decided ?? []).some((item) => typeof item !== "string") ||
  (input.addDecided ?? []).some((item) => typeof item !== "string");

/** Ids the writer is attaching now. Citations already stored are not rechecked. */
function attachedSourceIds(input: RecordInput): string[] {
  const ids: string[] = [];
  const take = (sources: string[] | undefined) => {
    if (sources === undefined) return;
    ids.push(...(normalizeSources(sources) ?? []));
  };
  for (const item of input.decided ?? []) if (typeof item !== "string") take(item.sources);
  for (const item of input.addDecided ?? []) if (typeof item !== "string") take(item.sources);
  for (const c of input.cite ?? []) take(c.sources);
  return [...new Set(ids)];
}

function normalizeSources(sources: string[]): string[] {
  const out: string[] = [];
  for (const raw of sources) {
    if (typeof raw !== "string") throw new ValidationError("Source ids are record ids");
    const id = raw.trim();
    if (!id) continue;
    if (!SOURCE_ID.test(id)) throw new ValidationError(`"${id.slice(0, 80)}" is not a record id`);
    if (!out.includes(id)) out.push(id);
  }
  if (out.length > MAX_CITATIONS) throw new ValidationError(`Cite at most ${MAX_CITATIONS} records on one decision`);
  return out;
}

/** Ids already stored on a thread. Junk left by a hand edit is dropped, not thrown. */
function storedIds(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value.filter((id): id is string => typeof id === "string" && SOURCE_ID.test(id));
  return out.length ? [...new Set(out)] : undefined;
}

/** Hide citation ids the reader cannot open. The stored thread is left unchanged. */
function redactRecord(record: ContextRecord, visibleIds: Set<string>): ContextRecord {
  if (record.type !== "thread" || !record.citations) return record;
  const citations: Record<string, string[]> = {};
  let changed = false;
  for (const [item, sources] of Object.entries(record.citations)) {
    const keep = sources.filter((id) => visibleIds.has(id));
    if (keep.length !== sources.length) changed = true;
    if (keep.length) citations[item] = keep;
  }
  if (Object.keys(citations).length !== Object.keys(record.citations).length) changed = true;
  if (!changed) return record;
  if (!Object.keys(citations).length) {
    const { citations: _drop, ...rest } = record;
    return rest;
  }
  return { ...record, citations };
}
