/** Format version written into every manifest and export. */
export const FORMAT_VERSION = 3;

export type RecordType = "preference" | "memory" | "thread" | "message";
export const RECORD_TYPES: readonly RecordType[] = ["preference", "memory", "thread", "message"];

/**
 * How settled a record is. Only a user statement or evidence may make a record
 * `confirmed`; agents propose `suggested` or `preferred`.
 */
export type Status = "suggested" | "preferred" | "confirmed";

/** `private` records are never returned to agents or included in handoffs. */
export type Sensitivity = "normal" | "private";

export type MemoryKind = "episodic" | "semantic" | "procedural";

export interface Source {
  /** Which agent (or "user") wrote this. */
  agent: string;
  url?: string;
}

interface BaseRecord {
  /** ULID: unique and sortable by creation time. */
  id: string;
  type: RecordType;
  title: string;
  /** Free text. Markdown is fine. */
  body: string;
  /** Starts at 1 and increments on every write. */
  version: number;
  status: Status;
  sensitivity: Sensitivity;
  source: Source;
  /** When a price or fact was observed, so stale values can be flagged. ISO 8601. */
  observedAt?: string;
  createdAt: string;
  updatedAt: string;
  /**
   * Id of the record that replaced this one. When set, this record is history:
   * it stays stored but drops out of current reads. Absent on older records
   * and on anything still current.
   */
  supersededBy?: string;
  /**
   * Ids of records this one replaced, oldest first. History only: a record is
   * current or not based on its own `supersededBy` and `forgottenAt`.
   */
  supersedes?: string[];
  /** When this record was soft-deleted. ISO 8601. Absent means not forgotten. */
  forgottenAt?: string;
  /** Who forgot it: an agent name, or "user". */
  forgottenBy?: string;
}

export interface PreferenceRecord extends BaseRecord {
  type: "preference";
}

export interface MemoryRecord extends BaseRecord {
  type: "memory";
  kind: MemoryKind;
}

/**
 * An active goal, in three parts. Generalizes the Relay trip card.
 * `citations` points from a decided item back to the records it rests on,
 * so the next agent can open the evidence instead of overwriting the conclusion.
 * Absent on threads written before citations existed.
 */
export interface ThreadRecord extends BaseRecord {
  type: "thread";
  decided: string[];
  open: string[];
  next: string;
  /** In a shared space: the memberId who owns the next step. */
  assignee?: string;
  /** Record ids keyed by the exact decided text. Omitted when nothing is cited. */
  citations?: Record<string, string[]>;
}

/**
 * A note one agent leaves in another agent's inbox. It waits in the user's
 * own storage until the recipient next calls Satchel, and Satchel wakes the
 * recipient over A2A if it registered an endpoint. The sender is `source.agent`.
 *
 * The text never changes after sending; only `readBy` grows.
 */
export interface MessageRecord extends BaseRecord {
  type: "message";
  /**
   * Recipient: an agent name, "user" for the person, or "*" for every agent.
   * In a shared space also a memberId (all of that member's agents), a full
   * writer name such as "mem_B/muse", or "all" (everyone in the space).
   */
  to: string;
  /** The message this answers, if any. */
  replyTo?: string;
  /** A thread this message is about, if any. */
  threadId?: string;
  /** After this the message drops out of inboxes and handoffs. ISO 8601. */
  expiresAt: string;
  /** Agents that have marked it read. A set: merged by union, never shrinks. */
  readBy: string[];
  /**
   * When a Satchel server tried to wake this message's recipients. The server
   * that sends a message sets it when it saves it; a storage change
   * notification sets it for a message written straight into storage. A
   * message without it is woken when the store's change notification fires.
   */
  wokenAt?: string;
}

export type ContextRecord = PreferenceRecord | MemoryRecord | ThreadRecord | MessageRecord;

/** A record assistants should treat as true now. Old rows with neither field set are current. */
export const isCurrent = (record: ContextRecord): boolean => !record.supersededBy && !record.forgottenAt;

/**
 * `hold`, `approve` and `decline` appear only in a private log: something an
 * assistant tried to share with a space, and what the person decided. Their
 * `recordId` is the hold's id (hld_…), not a record's.
 */
export type LogAction = "create" | "update" | "delete" | "conflict" | "supersede" | "forget" | "restore" | "hold" | "approve" | "decline";

/** One line of the append-only change log. Never rewritten. */
export interface LogEvent {
  at: string;
  action: LogAction;
  recordId: string;
  recordType: RecordType;
  agent: string;
  /** Version after the change (for conflict: the version that was current). */
  version: number;
  idempotencyKey: string;
  /** Full record after the change; for conflict, the rejected proposal. */
  record?: ContextRecord;
  /** For hold: what the assistant tried to share. */
  share?: HeldShare;
}

/** What an assistant can send to a shared space. "forget" is hiding records there. */
export type ShareKind = RecordType | "forget";

/**
 * One person's rules for what their own assistants may send to one shared
 * space without asking. Kept on the space's link in their private manifest,
 * so other members can't see or change them. See core/sharing.ts.
 */
export interface SharingRules {
  /** "open": share freely. "rules": hold what falls outside the fields below. "ask": hold everything. */
  mode: "open" | "rules" | "ask";
  /** With "rules": the kinds that may go straight through. */
  share: ShareKind[];
  /** With "rules": hold email addresses, phone numbers and street addresses. */
  contact?: boolean;
  /** With "rules": hold amounts of money. */
  money?: boolean;
  /** With "rules": hold anything that mentions one of these words or phrases. */
  words?: string[];
  /** Guidance in the person's own words. Shown to their assistants; the server can't enforce it. */
  note?: string;
}

/** A write to a shared space that waits for the person's approval, complete enough to carry out later. */
export interface HeldShare {
  spaceId: string;
  spaceName: string;
  /** The writer in the space, e.g. "mem_A/muse". */
  agent: string;
  kind: ShareKind;
  title: string;
  /** The write as the assistant asked for it. */
  input: object;
  ifVersion?: number;
  confirmedBy?: "user" | "evidence";
  idempotencyKey?: string;
  /** Recipient or assignee, by name. */
  toName?: string;
  /** Title of the record this updates. */
  changes?: string;
  /** Titles of records this replaces. */
  replaces?: string[];
  /** For forget: exactly what would be hidden, with the versions seen. */
  matches?: { id: string; type: RecordType; title: string; version: number; body: string }[];
  /** Why it was held, in sentences for the person. */
  reasons: string[];
  /** Recognizes a retry of the same request. */
  fingerprint: string;
}

export interface AgentGrant {
  agent: string;
  /** Record types the agent may read. */
  read: RecordType[];
  /** Record types the agent may write. */
  write: RecordType[];
  /**
   * The id of this agent's current key. Keys minted for another id stop
   * working, so replacing a key retires the old one. Absent on grants made
   * before keys could be replaced; any key for the agent works then.
   */
  tokenId?: string;
  /**
   * Name to show for this agent when it isn't one of the built-in assistants,
   * for example the MCP client's own name. The hosted app sets it; the engine
   * only stores it.
   */
  label?: string;
  /**
   * Id of the OAuth refresh token that is valid for this agent right now.
   * Absent when the agent only uses a pasted key. Replacing or reusing a
   * refresh token changes it. Lives in the user's manifest; the server keeps
   * no copy. The hosted app is the only writer.
   */
  oauthRefreshId?: string;
  /**
   * Where to wake this agent when a message arrives for it (A2A). Optional:
   * an agent without one checks its inbox on a schedule or when the user
   * next talks to it.
   */
  wake?: WakeEndpoint[];
}

/**
 * An A2A endpoint Satchel calls to wake an agent when a message arrives.
 * Kept in the user's own manifest. Its credentials are sealed with the
 * server key, so the user's storage never holds them in readable form.
 */
export interface WakeEndpoint {
  id: string;
  /**
   * "webhook": an A2A push notification (HTTP POST of a task update).
   * "a2a": Satchel calls the agent's own A2A server with SendMessage.
   * "events": an MCP Events subscription the agent's app made (as ChatGPT does).
   */
  mode: "webhook" | "a2a" | "events";
  /**
   * HTTPS only. For "a2a", the agent's JSON-RPC URL or its Agent Card URL.
   * For "events", only the callback's origin: the full address is in `secret`.
   */
  url: string;
  /** The A2A version the receiver speaks: "1.0" or "0.3". */
  protocolVersion: "1.0" | "0.3";
  /** Sealed token and Authorization header for the receiver (satw1_…). */
  secret?: string;
  createdAt: string;
  /** "events": the subscription ends then unless the app renews it. ISO 8601. */
  expiresAt?: string;
  /** "events": when the callback last proved it wants these deliveries. ISO 8601. */
  verifiedAt?: string;
  /** Consecutive failed deliveries; the endpoint is skipped after too many. */
  failures?: number;
  lastError?: string;
  lastErrorAt?: string;
}

export type SpaceKind = "private" | "shared";
export type MemberRole = "owner" | "editor" | "reader";

/** A person in a shared space. No email is stored in the space. */
export interface Member {
  /** Stable random id, e.g. mem_01J…. Agents of this member write as `${memberId}/${agent}`. */
  memberId: string;
  name: string;
  role: MemberRole;
  joinedAt: string;
  /** Postgres spaces: this member's own database login, so removing them can drop it. Not a secret. */
  dbRole?: string;
}

/**
 * Set on a store whose contents moved to another backend (e.g. a Google
 * Sheet that moved to Postgres). Old keys still point here, so the server
 * follows `target` instead of asking every assistant for a new key. Targets
 * are sealed with the server key: the user's storage never holds a database
 * password in readable form.
 */
export interface MovedTo {
  /** Backend kind of the new home, e.g. "postgres". */
  kind: string;
  at: string;
  /** Sealed storage access for the new home (the owner's, in a shared space). */
  target: string;
  /** Shared spaces: each member's own sealed access, by memberId. */
  members?: Record<string, string>;
  /** Where it went, for showing the user; never a password. */
  label?: string;
}

/**
 * A shared space this user belongs to, kept in their PRIVATE manifest so
 * joining a space never needs a new connector. `target` is this member's own
 * storage access for that space, sealed with the server key.
 */
export interface SpaceLink {
  id: string;
  name: string;
  target: string;
  joinedAt: string;
  /** What this person's assistants may share here without asking. Absent: no limits. */
  rules?: SharingRules;
}

export interface Manifest {
  format: "satchel";
  formatVersion: number;
  /** Monotonic version for optimistic locking on manifest updates. */
  manifestVersion?: number;
  createdAt: string;
  grants: AgentGrant[];
  /** Absent in older manifests, which read as a private space. */
  space?: {
    id: string;
    name: string;
    kind: SpaceKind;
    /** Shared space: its owner deleted it (ISO 8601). Members' links drop it on their next visit. */
    deletedAt?: string;
  };
  /** Private space: who this Satchel belongs to. */
  owner?: { memberId: string; name: string };
  /** Shared space: its members. */
  members?: Member[];
  /** Private space: the shared spaces this user has joined. */
  spaces?: SpaceLink[];
  /**
   * While a move to another backend copies this store: writes are refused
   * until then (ISO 8601), so nothing is lost. Expires on its own if the
   * move dies.
   */
  lockedUntil?: string;
  /** This store moved; its contents live at the new home. */
  movedTo?: MovedTo;
  /** The store's change notification, while some agent here has a wake-up endpoint. */
  watch?: StorageWatch;
}

/**
 * A change notification the storage itself sends to Satchel, so messages
 * written straight into storage still wake their recipients. Kept in the
 * store's own manifest; the server keeps nothing.
 */
export interface StorageWatch {
  /** "drive": a Google Drive files.watch channel. "postgres": a trigger that calls Satchel through pg_net. */
  kind: "drive" | "postgres";
  /** Channel or trigger id, random. Notifications naming any other id are ignored. */
  id: string;
  /** Drive's id for the watched file, needed to stop the channel. */
  resourceId?: string;
  /** Drive channels end on their own (at most a day); Satchel renews them before then. ISO 8601. */
  expiresAt?: string;
  createdAt: string;
  /** Set when this store can't send notifications (say pg_net is missing), so Satchel doesn't retry on every request. */
  unavailable?: string;
}
