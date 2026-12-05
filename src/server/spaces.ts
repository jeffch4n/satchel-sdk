import { ulid } from "ulid";
import type { StorageAdapter } from "../core/adapter.js";
import { Satchel, ValidationError } from "../core/satchel.js";
import type { MemberRole, SpaceLink } from "../core/types.js";
import { openTarget, sealTarget, type KeyRing, type StorageTarget } from "./credentials.js";
import { checkEmpty, followMove, moveStore, postgresLabel, type MoveResult } from "./move.js";

/**
 * Creating, joining and leaving shared spaces. Used by the web connect flow
 * (Google Sheets) and by scripts/space.ts (Postgres, or by hand).
 *
 * A shared space is its own store. Each member keeps a link to it in their
 * PRIVATE manifest, holding their own access sealed with the server key, so
 * agents reach new spaces without a new connector.
 */

export interface SpaceAccess {
  adapter: StorageAdapter;
  /** This member's own way into the space's storage. */
  target: StorageTarget;
}

/** Create a shared space in an empty store, owned by the person whose private Satchel is `priv`. */
export async function createSpace(opts: {
  priv: Satchel;
  key: KeyRing;
  spaceName: string;
  yourName?: string;
  space: SpaceAccess;
  clock?: () => string;
}): Promise<SpaceLink> {
  const name = opts.spaceName.trim();
  if (!name) throw new ValidationError("Give the space a name");
  const owner = await opts.priv.owner(opts.yourName?.trim() || undefined);
  const shared = new Satchel(opts.space.adapter);
  const manifest = await shared.initShared({ id: `spc_${ulid()}`, name }, owner);
  const link: SpaceLink = {
    id: manifest.space!.id,
    name,
    target: sealTarget(opts.space.target, opts.key),
    joinedAt: (opts.clock ?? (() => new Date().toISOString()))(),
  };
  await opts.priv.linkSpace(link);
  return link;
}

/** Join an existing shared space. Joining again updates your name and keeps your history. */
export async function joinSpace(opts: {
  priv: Satchel;
  key: KeyRing;
  yourName?: string;
  space: SpaceAccess;
  role?: Exclude<MemberRole, "owner">;
  clock?: () => string;
}): Promise<SpaceLink> {
  const shared = new Satchel(opts.space.adapter);
  const manifest = await opts.space.adapter.getManifest();
  if (manifest?.space?.kind !== "shared") throw new ValidationError("That isn't a Satchel shared space");
  if (manifest.movedTo) throw new ValidationError("This space moved to its owner's database. Ask them to invite you again from there.");
  const me = await opts.priv.owner(opts.yourName?.trim() || undefined);
  const existing = manifest.members?.find((m) => m.memberId === me.memberId);
  await shared.addMember(me, existing?.role ?? opts.role ?? "editor");
  const link: SpaceLink = {
    id: manifest.space.id,
    name: manifest.space.name,
    target: sealTarget(opts.space.target, opts.key),
    joinedAt: (opts.clock ?? (() => new Date().toISOString()))(),
  };
  await opts.priv.linkSpace(link);
  return link;
}

/**
 * Leave a space: you're removed from its members (when it can be reached)
 * and it's dropped from your Satchel. Nothing in your private context changes.
 */
export async function leaveSpace(opts: {
  priv: Satchel;
  spaceId: string;
  openSpace?: (target: StorageTarget) => Promise<StorageAdapter>;
  key: KeyRing;
}): Promise<void> {
  const manifest = await opts.priv.manifest();
  const link = manifest.spaces?.find((s) => s.id === opts.spaceId || s.name.toLowerCase() === opts.spaceId.toLowerCase());
  if (!link) throw new ValidationError(`You aren't in a space "${opts.spaceId}"`);
  const target = openTarget(link.target, opts.key);
  if (target && opts.openSpace && manifest.owner) {
    const open = opts.openSpace;
    const { storage } = await followMove({ adapter: await open(target) }, { key: opts.key, open: async (t) => ({ adapter: await open(t) }) }, manifest.owner.memberId);
    const shared = new Satchel(storage.adapter);
    const members = (await shared.manifest()).members ?? [];
    const me = members.find((m) => m.memberId === manifest.owner!.memberId);
    if (me?.role === "owner") throw new ValidationError("You own this space: remove the others or delete it instead of leaving");
    if (me) await shared.removeMember(me.memberId);
  }
  await opts.priv.unlinkSpace(link.id);
}

/**
 * Postgres shared spaces: each member gets their own database login that can
 * use only the space's schema, so removing them is a database-level REVOKE,
 * independent of Satchel. Returns the member's connection URL (a secret).
 */
export async function createPostgresMember(opts: {
  /** The owner's connection URL; needs permission to create roles. */
  ownerUrl: string;
  schema: string;
  query: (sql: string) => Promise<unknown>;
}): Promise<{ role: string; url: string }> {
  if (!/^[a-z_][a-z0-9_]*$/.test(opts.schema)) throw new ValidationError(`Invalid schema name: ${opts.schema}`);
  const { randomBytes } = await import("node:crypto");
  const role = `satchel_m_${randomBytes(5).toString("hex")}`;
  const password = randomBytes(24).toString("base64url");
  const s = `"${opts.schema}"`;
  await opts.query(`CREATE ROLE ${role} LOGIN PASSWORD '${password}'`);
  await opts.query(`GRANT USAGE ON SCHEMA ${s} TO ${role}`);
  await opts.query(`GRANT SELECT, INSERT, UPDATE ON ${s}.manifest TO ${role}`);
  await opts.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${s}.records TO ${role}`);
  // The log is append-only for members: no UPDATE or DELETE.
  await opts.query(`GRANT SELECT, INSERT ON ${s}.log TO ${role}`);
  await opts.query(`GRANT USAGE ON ALL SEQUENCES IN SCHEMA ${s} TO ${role}`);
  const url = new URL(opts.ownerUrl);
  // Supabase's pooler names logins "<role>.<project ref>": keep the owner's suffix.
  const suffix = decodeURIComponent(url.username).match(/\.[A-Za-z0-9]+$/)?.[0] ?? "";
  url.username = role + suffix;
  url.password = password;
  return { role, url: url.toString() };
}

/** Remove a member's database login from a Postgres space. */
export async function dropPostgresMember(opts: { schema: string; role: string; query: (sql: string) => Promise<unknown> }): Promise<void> {
  if (!/^satchel_m_[a-f0-9]{10}$/.test(opts.role)) throw new ValidationError(`Not a Satchel member login: ${opts.role}`);
  const s = `"${opts.schema}"`;
  await opts.query(`REVOKE ALL ON ALL TABLES IN SCHEMA ${s} FROM ${opts.role}`);
  await opts.query(`REVOKE ALL ON ALL SEQUENCES IN SCHEMA ${s} FROM ${opts.role}`);
  await opts.query(`REVOKE USAGE ON SCHEMA ${s} FROM ${opts.role}`);
  await opts.query(`DROP ROLE ${opts.role}`);
}

/**
 * Move a Google Sheets shared space to the owner's Postgres in one step.
 * Every other member gets their own database login, sealed into the old
 * space's forwarding pointer under their memberId; their agents follow it
 * on their next call and update their own link, so nobody re-joins.
 */
export async function moveSpaceToPostgres(opts: {
  /** The owner's private Satchel. */
  priv: Satchel;
  key: KeyRing;
  spaceId: string;
  /** The space as it is now (its sheet). */
  from: StorageAdapter;
  /** The owner's connection URL; needs permission to create logins. */
  ownerUrl: string;
  schema: string;
  /** The new home, and a way to run SQL there as the owner. */
  to: StorageAdapter;
  query: (sql: string) => Promise<unknown>;
  settleMs?: number;
  sleep?: (ms: number) => Promise<void>;
}): Promise<MoveResult & { logins: number }> {
  const mine = await opts.priv.manifest();
  const link = mine.spaces?.find((s) => s.id === opts.spaceId);
  if (!link) throw new ValidationError("You aren't in that space");
  const manifest = await opts.from.getManifest();
  if (manifest?.space?.kind !== "shared" || manifest.space.id !== link.id) throw new ValidationError("That space can't be found where it used to be");
  if (manifest.movedTo) throw new ValidationError("This space already moved");
  const meId = mine.owner?.memberId;
  if (!meId || manifest.members?.find((m) => m.memberId === meId)?.role !== "owner") {
    throw new ValidationError("Only the space's owner can move it");
  }
  await checkEmpty(opts.to);

  // Logins first, so a database that can't create them fails before anything is locked.
  const logins: Record<string, string> = {};
  for (const m of manifest.members ?? []) {
    if (m.memberId === meId) continue;
    try {
      logins[m.memberId] = (await createPostgresMember({ ownerUrl: opts.ownerUrl, schema: opts.schema, query: opts.query })).url;
    } catch (err) {
      await dropLogins(opts.schema, logins, opts.query);
      throw new ValidationError(
        `Couldn't create a database login for ${m.name}: ${(err as Error).message}. Use a connection URL whose user can create roles (on Supabase, the postgres user).`,
      );
    }
  }
  const sealed = (url: string): string => sealTarget({ kind: "postgres", url, schema: opts.schema }, opts.key);
  const roleOf = (url: string) => decodeURIComponent(new URL(url).username).split(".")[0];
  const ownerTarget = sealed(opts.ownerUrl);
  try {
    const result = await moveStore({
      from: opts.from,
      to: opts.to,
      target: ownerTarget,
      members: Object.fromEntries(Object.entries(logins).map(([id, url]) => [id, sealed(url)])),
      label: postgresLabel(opts.ownerUrl, opts.schema),
      finalize: (m) => ({ ...m, members: m.members?.map((x) => (logins[x.memberId] ? { ...x, dbRole: roleOf(logins[x.memberId]) } : x)) }),
      settleMs: opts.settleMs,
      sleep: opts.sleep,
    });
    await opts.priv.linkSpace({ ...link, target: ownerTarget });
    return { ...result, logins: Object.keys(logins).length };
  } catch (err) {
    if (!(await opts.from.getManifest().catch(() => null))?.movedTo) await dropLogins(opts.schema, logins, opts.query);
    throw err;
  }
}

async function dropLogins(schema: string, logins: Record<string, string>, query: (sql: string) => Promise<unknown>): Promise<void> {
  for (const url of Object.values(logins)) {
    const role = decodeURIComponent(new URL(url).username).split(".")[0];
    await dropPostgresMember({ schema, role, query }).catch(() => undefined);
  }
}
