import { ulid } from "ulid";
import type { StorageAdapter } from "../core/adapter.js";
import { Satchel, ValidationError } from "../core/satchel.js";
import type { Member, MemberRole, SpaceLink } from "../core/types.js";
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
  if (manifest.space.deletedAt) throw new ValidationError("This space was deleted by its owner");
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
 * A space that can't be reached any more (say its owner deleted it) is
 * still dropped from your Satchel.
 */
export async function leaveSpace(opts: {
  priv: Satchel;
  spaceId: string;
  openSpace?: (target: StorageTarget) => Promise<StorageAdapter>;
  key: KeyRing;
}): Promise<void> {
  const manifest = await opts.priv.manifest();
  const link = findLink(manifest.spaces, opts.spaceId);
  const target = openTarget(link.target, opts.key);
  if (target && opts.openSpace && manifest.owner) {
    let shared: Satchel | undefined;
    try {
      shared = new Satchel((await reach(opts.openSpace, target, opts.key, manifest.owner.memberId)).adapter);
      await shared.manifest();
    } catch {
      shared = undefined; // gone or unreachable: just drop it from this Satchel
    }
    if (shared) {
      const sm = await shared.manifest();
      const me = sm.space?.deletedAt ? undefined : sm.members?.find((m) => m.memberId === manifest.owner!.memberId);
      if (me?.role === "owner") throw new ValidationError("You own this space: delete it instead of leaving");
      if (me) await shared.removeMember(me.memberId);
    }
  }
  await opts.priv.unlinkSpace(link.id);
}

/**
 * Disconnecting an assistant: stop waking it for messages in the shared
 * spaces too. Its private grant goes with `revoke`; its wake-up endpoints in
 * each space's manifest go here. A space that can't be reached is skipped.
 */
export async function stopWakingInSpaces(opts: {
  priv: Satchel;
  agent: string;
  openSpace: (target: StorageTarget) => Promise<StorageAdapter>;
  key: KeyRing;
}): Promise<void> {
  const manifest = await opts.priv.manifest();
  const memberId = manifest.owner?.memberId;
  if (!memberId) return;
  await Promise.all(
    (manifest.spaces ?? []).map(async (link) => {
      try {
        const target = openTarget(link.target, opts.key);
        if (!target) return;
        const { adapter } = await reach(opts.openSpace, target, opts.key, memberId);
        const space = await adapter.getManifest();
        const grant = space?.grants.find((g) => g.agent === `${memberId}/${opts.agent}`);
        if (!space || !grant?.wake) return;
        delete grant.wake;
        await adapter.setManifest(space);
      } catch {
        // Gone or unreachable. Event subscriptions there end on their own within a week.
      }
    }),
  );
}

/** How to remove a deleted space's storage. Each is optional; without one, the person is told what's left to do. */
export interface SpaceRemover {
  /** Move a Google Sheet to the owner's Drive trash. */
  trashSheet?(target: Extract<StorageTarget, { kind: "google-sheets" }>): Promise<void>;
  /** Run SQL on a Postgres space as its owner. */
  postgres?(url: string, schema: string): { query(sql: string): Promise<unknown>; close?(): Promise<void> };
}

export interface DeleteResult {
  name: string;
  /** What happened to the storage, in a sentence for the person. */
  storage: string;
}

/**
 * The owner deletes a shared space. In order:
 *   1. Every member and grant is removed and the space is marked deleted, so
 *      no assistant can use it again, and members' Satchels drop their link
 *      next time they reach it.
 *   2. Its storage goes: a Google Sheet to the owner's Drive trash (restorable
 *      there for 30 days), a Postgres schema and its member logins are
 *      dropped, a GitHub repo is emptied (the repo itself stays; only the
 *      owner can delete it on GitHub).
 *   3. It's removed from the owner's Satchel.
 * If step 2 fails the space is still deleted; the result says what's left.
 */
export async function deleteSpace(opts: {
  priv: Satchel;
  key: KeyRing;
  spaceId: string;
  openSpace: (target: StorageTarget) => Promise<StorageAdapter>;
  remove?: SpaceRemover;
}): Promise<DeleteResult> {
  const mine = await opts.priv.manifest();
  const link = findLink(mine.spaces, opts.spaceId);
  const meId = mine.owner?.memberId;
  const target = openTarget(link.target, opts.key);
  if (!target || !meId) throw new ValidationError("This space's access can't be read, so it can't be deleted from here");
  const { adapter, live } = await reach(opts.openSpace, target, opts.key, meId);
  const shared = new Satchel(adapter);
  const sm = await shared.manifest();
  if (sm.space?.kind !== "shared" || sm.space.id !== link.id) throw new ValidationError("That space can't be found where it used to be");
  if (sm.space.deletedAt) {
    await opts.priv.unlinkSpace(link.id);
    return { name: link.name, storage: "It was already deleted." };
  }
  const members = await shared.deleteShared(meId);
  const storage = await removeStorage(live, adapter, members, opts.remove ?? {}).catch(
    (err: Error) => `Its ${where(live)} couldn't be removed (${err.message}); remove it yourself.`,
  );
  await opts.priv.unlinkSpace(link.id);
  return { name: link.name, storage };
}

async function removeStorage(target: StorageTarget, adapter: StorageAdapter, members: Member[], remove: SpaceRemover): Promise<string> {
  if (target.kind === "google-sheets") {
    if (!remove.trashSheet) return "Delete its sheet in Google Drive to remove the data.";
    await remove.trashSheet(target);
    return "Its sheet is in your Google Drive trash for 30 days, then it's gone.";
  }
  if (target.kind === "postgres") {
    const schema = target.schema ?? "satchel";
    if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new ValidationError(`Invalid schema name: ${schema}`);
    if (!remove.postgres) return `Drop schema ${schema} in your database to remove the data.`;
    const db = remove.postgres(target.url, schema);
    try {
      for (const m of members) if (m.dbRole) await dropPostgresMember({ schema, role: m.dbRole, query: db.query });
      await db.query(`DROP SCHEMA "${schema}" CASCADE`);
    } finally {
      await db.close?.().catch(() => undefined);
    }
    return `Schema ${schema} and the members' database logins are gone.`;
  }
  // GitHub: empty the repo but keep the marker, so members' Satchels see it was deleted.
  const marker = await adapter.getManifest();
  await adapter.clear?.();
  if (marker) await adapter.setManifest(marker);
  return `The repo ${target.owner}/${target.repo} is now empty; delete it on GitHub if you don't need it.`;
}

const where = (t: StorageTarget) => (t.kind === "google-sheets" ? "sheet" : t.kind === "postgres" ? "database schema" : "repo");

function findLink(spaces: SpaceLink[] | undefined, idOrName: string): SpaceLink {
  const link = spaces?.find((s) => s.id === idOrName || s.name.toLowerCase() === idOrName.trim().toLowerCase());
  if (!link) throw new ValidationError(`You aren't in a space "${idOrName}"`);
  return link;
}

/** Open a space, following a move; `live` is where it is now. */
async function reach(
  open: (target: StorageTarget) => Promise<StorageAdapter>,
  target: StorageTarget,
  key: KeyRing,
  memberId: string,
): Promise<{ adapter: StorageAdapter; live: StorageTarget }> {
  const { storage, movedTarget } = await followMove({ adapter: await open(target) }, { key, open: async (t) => ({ adapter: await open(t) }) }, memberId);
  return { adapter: storage.adapter, live: (movedTarget && openTarget(movedTarget, key)) || target };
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
