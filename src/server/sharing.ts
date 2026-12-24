import type { StorageAdapter } from "../core/adapter.js";
import { recordDecision, shares, type ShareRecord, type ShareState } from "../core/sharing.js";
import { AccessDeniedError, Satchel, USER, ValidationError, type MessageInput, type RecordInput } from "../core/satchel.js";
import { wakeRecipients, type WakeDeps } from "../a2a/wake.js";
import { openTarget, type KeyRing, type StorageTarget } from "./credentials.js";
import { followMove } from "./move.js";

export interface DecisionResult {
  /**
   * "approved": it's in the space now. "declined": it never will be.
   * "conflict": the record changed in the space meanwhile, so nothing was
   * written and the request is closed; the assistant can propose it again.
   */
  status: "approved" | "declined" | "conflict";
  held: ShareRecord;
}

/**
 * The person's decision on something an assistant tried to share. Approving
 * carries out the assistant's original write, as that assistant, with the
 * usual checks: the assistant's role, versions and conflicts. If it can't be
 * done (say the space is unreachable) this throws and the request stays
 * pending. Approving twice never shares twice.
 *
 * Only call this for the person themselves (a signed-in page, or a script
 * they run). It must never be reachable with an assistant's key.
 */
export async function decideShare(opts: {
  /** The person's private Satchel. */
  priv: Satchel;
  key: KeyRing;
  /** The hold's id, hld_…. */
  id: string;
  decision: "approve" | "decline";
  openSpace: (target: StorageTarget) => Promise<StorageAdapter>;
  /** Wake a message's recipients once it's sent. */
  wake?: WakeDeps;
}): Promise<DecisionResult> {
  const held = (await shares(opts.priv.storage)).find((s) => s.id === opts.id);
  if (!held) throw new ValidationError("That request can't be found");
  if (held.state !== "pending") throw new ValidationError(`You already ${held.state} this`);
  if (opts.decision === "decline") {
    await recordDecision(opts.priv.storage, held, "decline", USER);
    return { status: "declined", held: { ...held, state: "declined" } };
  }

  const { share } = held;
  const mine = await opts.priv.manifest();
  const link = mine.spaces?.find((s) => s.id === share.spaceId);
  const target = link && openTarget(link.target, opts.key);
  if (!target) throw new ValidationError(`You aren't in ${share.spaceName} anymore, so this can't be shared. Decline it to clear it.`);
  const { storage } = await followMove(
    { adapter: await opts.openSpace(target) },
    { key: opts.key, open: async (t) => ({ adapter: await opts.openSpace(t) }) },
    mine.owner?.memberId,
  );
  const space = new Satchel(storage.adapter);
  const sm = await space.manifest();
  if (sm.space?.id !== share.spaceId || sm.space.deletedAt) throw new ValidationError(`${share.spaceName} was moved or deleted, so this can't be shared. Decline it to clear it.`);

  // The assistant's own key when it sent one, so its later retry is recognized too.
  const write = { agent: share.agent, idempotencyKey: share.idempotencyKey ?? held.id };
  let conflict = false;
  try {
    if (share.kind === "message") {
      const sent = await space.sendMessage(share.input as MessageInput, { ...write, wakesRecipients: !!opts.wake });
      if (sent.status === "written" && opts.wake) await wakeRecipients(space, sent.record, opts.wake).catch(() => undefined);
    } else if (share.kind === "forget") {
      const matches = share.matches ?? [];
      const result = await space.forget(
        { ids: matches.map((m) => m.id) },
        { ...write, confirm: true, expected: matches.map((m) => ({ id: m.id, ifVersion: m.version })) },
      );
      conflict = result.status === "conflict" || (result.status === "forgotten" && result.matches.length < matches.length);
    } else {
      const result = await space.write(share.input as RecordInput, { ...write, ifVersion: share.ifVersion, confirmedBy: share.confirmedBy });
      conflict = result.status === "conflict";
    }
  } catch (err) {
    if (err instanceof AccessDeniedError) throw new ValidationError(`Your assistants can't write to ${share.spaceName} anymore, so this can't be shared.`);
    throw err;
  }
  const state: ShareState = conflict ? "declined" : "approved";
  await recordDecision(opts.priv.storage, held, conflict ? "decline" : "approve", USER);
  return { status: conflict ? "conflict" : "approved", held: { ...held, state } };
}
