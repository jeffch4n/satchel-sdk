import type { Manifest } from "../core/types.js";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

/**
 * Where an agent's credential points. Everything the server needs to reach
 * the user's storage travels inside the sealed credential, so the server
 * keeps no per-user state.
 */
export type StorageTarget =
  | { kind: "google-sheets"; spreadsheetId: string; refreshToken: string }
  | { kind: "postgres"; url: string; schema?: string }
  | { kind: "github"; owner: string; repo: string; token: string; branch?: string; prefix?: string };

export interface AgentCredential {
  v: 1;
  /** The agent this credential was issued to; must match a grant in the user's manifest. */
  agent: string;
  storage: StorageTarget;
  /** Issued at, ISO 8601. */
  iat: string;
  /** Key id; must match the grant's tokenId when the grant has one. */
  kid?: string;
  /**
   * Unix seconds when this access token stops working. Omitted on pasted
   * `sat1_` keys, which stay valid until the user replaces or disconnects them.
   */
  exp?: number;
  /**
   * Canonical MCP resource (`https://host/api/mcp`) this access token was
   * issued for. Omitted on pasted keys, which are accepted on this server
   * without an audience.
   */
  aud?: string;
}

/** A single 32-byte key or a key ring (primary first, previous keys for rotation). */
export type KeyRing = Buffer | Buffer[];

const PREFIX = "sat1_";

export class InvalidCredentialError extends Error {
  constructor() {
    super("Invalid or unreadable Satchel credential");
    this.name = "InvalidCredentialError";
  }
}

/**
 * The server key from SATCHEL_SECRET: either 32 bytes as base64, or any
 * passphrase of at least 32 characters (hashed to 32 bytes with SHA-256), so a
 * password manager's generated password works without a terminal.
 */
export function parseKey(secret: string | undefined): Buffer {
  const value = (secret ?? "").trim();
  const raw = Buffer.from(value, "base64");
  if (raw.length === 32 && /^[A-Za-z0-9+/]{43}=$/.test(value)) return raw;
  if (value.length >= 32) return createHash("sha256").update(value, "utf8").digest();
  throw new Error("SATCHEL_SECRET must be 32 bytes in base64, or a random passphrase of at least 32 characters");
}

/**
 * Parse a key ring for zero-downtime key rotation: primary SATCHEL_SECRET plus
 * optional comma-separated SATCHEL_SECRET_PREVIOUS fallback keys.
 */
export function parseKeys(primary: string | undefined, previous?: string | undefined): Buffer[] {
  const keys = [parseKey(primary)];
  if (previous) {
    for (const part of previous.split(",")) {
      const trimmed = part.trim();
      if (trimmed) keys.push(parseKey(trimmed));
    }
  }
  return keys;
}

const asKeys = (k: KeyRing): Buffer[] => (Array.isArray(k) ? k : [k]);

/** Seal any JSON value with AES-256-GCM under `prefix` (bound via AAD). Output is URL-safe. */
export function sealJson(value: unknown, key: KeyRing, prefix: string): string {
  const primary = asKeys(key)[0];
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", primary, iv);
  cipher.setAAD(Buffer.from(prefix, "utf8"));
  const body = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
  return prefix + Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
}

function tryDecrypt<T>(raw: Buffer, key: Buffer, aad?: Buffer): T | null {
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
    if (aad) decipher.setAAD(aad);
    decipher.setAuthTag(raw.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8")) as T;
  } catch {
    return null;
  }
}

/**
 * Open a value sealed by sealJson; tries every key in the ring, with AAD first
 * and a legacy no-AAD fallback so tokens sealed before AAD continue working.
 */
export function openJson<T>(token: string, key: KeyRing, prefix: string): T | null {
  if (!token.startsWith(prefix)) return null;
  const raw = Buffer.from(token.slice(prefix.length), "base64url");
  if (raw.length < 29) return null;
  const aad = Buffer.from(prefix, "utf8");
  for (const k of asKeys(key)) {
    const withAad = tryDecrypt<T>(raw, k, aad);
    if (withAad !== null) return withAad;
    const legacy = tryDecrypt<T>(raw, k);
    if (legacy !== null) return legacy;
  }
  return null;
}

const TARGET_PREFIX = "spc1_";

/**
 * Seal one member's storage access for a shared space, to keep in their
 * private manifest. Only the server key can open it, so the token or
 * database password isn't readable in the user's sheet.
 */
export function sealTarget(target: StorageTarget, key: KeyRing): string {
  return sealJson(target, key, TARGET_PREFIX);
}

export function openTarget(sealed: string, key: KeyRing): StorageTarget | null {
  return openJson<StorageTarget>(sealed, key, TARGET_PREFIX);
}

/** Seal a credential with AES-256-GCM. Output is URL-safe. */
export function sealCredential(cred: AgentCredential, key: KeyRing): string {
  return sealJson(cred, key, PREFIX);
}

export function openCredential(token: string, key: KeyRing): AgentCredential {
  const cred = openJson<AgentCredential>(token, key, PREFIX);
  if (!cred || cred.v !== 1 || !cred.agent || !cred.storage) throw new InvalidCredentialError();
  return cred;
}

/**
 * Why a credential no longer works against this manifest, or null if it
 * does: the agent was disconnected, or its key was replaced.
 */
export function credentialProblem(cred: AgentCredential, manifest: Manifest | null): string | null {
  if (!manifest) return null;
  const grant = manifest.grants.find((g) => g.agent === cred.agent);
  if (manifest.space?.kind === "shared") {
    if (grant?.tokenId && grant.tokenId !== cred.kid) {
      return `This key for "${cred.agent}" was replaced. Copy the new one from your Satchel page.`;
    }
    return null;
  }
  if (!grant) return `"${cred.agent}" was disconnected from this Satchel. Reconnect it from your Satchel page.`;
  if (grant.tokenId && grant.tokenId !== cred.kid) {
    return `This key for "${cred.agent}" was replaced. Copy the new one from your Satchel page.`;
  }
  return null;
}

/**
 * Why an opened access token can't be used, before the manifest is consulted.
 * `expired` and `audience` are OAuth failures. A pasted key has neither `exp`
 * nor `aud`, so it skips both checks.
 */
export function accessProblem(cred: AgentCredential, origins: string[], now = Date.now()): "expired" | "audience" | null {
  if (typeof cred.exp === "number" && Number.isFinite(cred.exp) && cred.exp * 1000 <= now) return "expired";
  if (cred.aud === undefined) return null;
  if (typeof cred.aud !== "string" || !audienceMatches(cred.aud, origins)) return "audience";
  return null;
}

/** True when `aud` is this server's MCP resource on one of `origins`. */
function audienceMatches(aud: string, origins: string[]): boolean {
  let url: URL;
  try {
    url = new URL(aud);
  } catch {
    return false;
  }
  if (url.search || url.hash || url.username || url.password) return false;
  if (url.pathname.replace(/\/$/, "") !== "/api/mcp") return false;
  return origins.includes(url.origin);
}
