/**
 * Two agents writing to one Google Sheet at the same moment. Every write
 * claims the sheet's next revision in the same atomic request as its rows, so
 * a write planned on an old read is refused whole and planned again.
 */
import { describe, expect, it } from "vitest";
import {
  CLAIM_BASE,
  CLAIM_KEY,
  FakeSheetsClient,
  GoogleSheetsClient,
  KEEP_CLAIMS,
  Satchel,
  SheetsAdapter,
  StorageBusyError,
  USER,
  VersionConflictError,
  type ContextRecord,
  type LogEvent,
  type RowWrite,
} from "../src/index.js";

async function seeded(n: number) {
  const client = new FakeSheetsClient();
  const owner = new Satchel(new SheetsAdapter(client));
  await owner.init();
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const w = await owner.write({ type: "memory", title: `m${i}`, body: `body ${i}` }, { agent: USER });
    if (w.status !== "written") throw new Error("not written");
    ids.push(w.record.id);
  }
  return { client, owner, ids };
}

/** Run `other` once, just before the next write from anyone else reaches the sheet. */
function interleaveOnce(client: FakeSheetsClient, other: () => Promise<void>) {
  let done = false;
  let inside = false;
  client.beforeWrite = async () => {
    if (done || inside) return;
    inside = true;
    try {
      await other();
    } finally {
      inside = false;
      done = true;
    }
  };
}

function update(record: ContextRecord, body: string, key: string): { record: ContextRecord; event: LogEvent } {
  const next = { ...record, body, version: record.version + 1, updatedAt: "2026-12-09T00:00:00.000Z" } as ContextRecord;
  return {
    record: next,
    event: { at: next.updatedAt, action: "update", recordId: next.id, recordType: next.type, agent: USER, version: next.version, idempotencyKey: key, record: next },
  };
}

const memories = (client: FakeSheetsClient) => client.data.get("Memories")!.slice(1);

describe("Sheets writes from two agents at once", () => {
  it("lands on the right row when another writer deleted a row above it first", async () => {
    const { client, owner, ids } = await seeded(3);
    const other = new SheetsAdapter(client);
    const first = (await owner.storage.get(ids[0]))!;
    interleaveOnce(client, async () => {
      await other.remove(ids[0], 1, { at: "2026-12-09T00:00:00Z", action: "delete", recordId: ids[0], recordType: "memory", agent: "muse", version: 1, idempotencyKey: "del-0", record: first });
    });

    const agent = new Satchel(new SheetsAdapter(client, { cache: true }));
    const res = await agent.write({ id: ids[2], type: "memory", body: "edited" }, { agent: USER, ifVersion: 1 });
    expect(res.status).toBe("written");

    const rows = memories(client);
    expect(rows.map((r) => r[0])).toEqual([ids[1], ids[2]]);
    expect(rows[0][2]).toBe("body 1"); // the row that moved up is untouched
    expect(rows[1][2]).toBe("edited");
  });

  it("gives the second of two same-version updates a conflict instead of overwriting the first", async () => {
    const { client, owner, ids } = await seeded(1);
    const base = (await owner.storage.get(ids[0]))!;
    const other = new SheetsAdapter(client);
    const theirs = update(base, "theirs", "key-theirs");
    interleaveOnce(client, async () => {
      await other.put(theirs.record, 1, theirs.event);
    });

    const mine = update(base, "mine", "key-mine");
    const err = await new SheetsAdapter(client).put(mine.record, 1, mine.event).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(VersionConflictError);
    expect((err as VersionConflictError).current).toMatchObject({ body: "theirs", version: 2 });
    expect(memories(client)).toHaveLength(1);
    expect(memories(client)[0][2]).toBe("theirs");
    const keys = client.data.get("Log")!.map((r) => r[6]);
    expect(keys).toContain("key-theirs");
    expect(keys).not.toContain("key-mine");
  });

  it("still conflicts when several writes landed between the read and the write", async () => {
    const { client, owner, ids } = await seeded(1);
    const base = (await owner.storage.get(ids[0]))!;
    const other = new SheetsAdapter(client);
    interleaveOnce(client, async () => {
      let current = base;
      for (let i = 0; i < 3; i++) {
        const next = update(current, `theirs ${i}`, `k${i}`);
        await other.put(next.record, current.version, next.event);
        current = next.record;
      }
    });
    const mine = update(base, "mine", "key-mine");
    const err = await new SheetsAdapter(client).put(mine.record, 1, mine.event).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(VersionConflictError);
    expect(memories(client)[0][2]).toBe("theirs 2");
  });

  it("runs a mark-read batch again when a message arrives before its flush, marking each once", async () => {
    const client = new FakeSheetsClient();
    const s = new Satchel(new SheetsAdapter(client));
    await s.init();
    for (const agent of ["muse", "dots", "rex"]) await s.grant({ agent, read: ["message"], write: ["message"] });
    await s.sendMessage({ to: "dots", body: "one" }, { agent: "muse" });
    await s.sendMessage({ to: "dots", body: "two" }, { agent: "muse" });
    await s.sendMessage({ to: "rex", body: "for rex" }, { agent: "muse" });
    const muse = new Satchel(new SheetsAdapter(client));
    interleaveOnce(client, async () => {
      await muse.sendMessage({ to: "dots", body: "three" }, { agent: "muse" });
    });

    const dots = new Satchel(new SheetsAdapter(client, { cache: true }));
    const inbox = await dots.inbox("dots");
    const res = await dots.markRead("dots", inbox.map((m) => m.id));
    expect(res.marked).toHaveLength(2);
    expect(new Set(res.marked).size).toBe(2);
    expect(res.skipped).toEqual([]);

    const fresh = new Satchel(new SheetsAdapter(client));
    expect((await fresh.inbox("dots")).map((m) => m.body)).toEqual(["three"]);
    expect((await fresh.inbox("rex")).map((m) => m.body)).toEqual(["for rex"]);
  });

  it("treats a write that landed but reported an error as a replay, not a second write", async () => {
    const { client, owner, ids } = await seeded(1);
    const base = (await owner.storage.get(ids[0]))!;
    let failed = false;
    client.afterWrite = async () => {
      if (failed) return;
      failed = true;
      throw Object.assign(new Error("backend error"), { status: 503 });
    };
    const mine = update(base, "mine", "key-mine");
    const res = await new SheetsAdapter(client).put(mine.record, 1, mine.event);
    expect(res.replayed).toBe(true);
    expect(res.record).toMatchObject({ body: "mine", version: 2 });
    expect(client.data.get("Log")!.filter((r) => r[6] === "key-mine")).toHaveLength(1);
  });

  it("passes on a failed write that isn't a lost claim, without retrying", async () => {
    const { client, owner, ids } = await seeded(1);
    const base = (await owner.storage.get(ids[0]))!;
    const boom = Object.assign(new Error("bad request"), { status: 400 });
    client.beforeWrite = async () => {
      throw boom;
    };
    client.calls.write = 0;
    const mine = update(base, "mine", "key-mine");
    await expect(new SheetsAdapter(client).put(mine.record, 1, mine.event)).rejects.toBe(boom);
    expect(client.calls.write).toBe(1);
  });

  it("gives up with a busy error when the sheet keeps changing first", async () => {
    const { client, owner, ids } = await seeded(1);
    const base = (await owner.storage.get(ids[0]))!;
    const other = new SheetsAdapter(client);
    let inside = false;
    let n = 0;
    client.beforeWrite = async () => {
      if (inside) return;
      inside = true;
      try {
        await other.appendLog({ at: "2026-12-09T00:00:00Z", action: "update", recordId: "x", recordType: "memory", agent: "muse", version: 1, idempotencyKey: `noise-${n++}` });
      } finally {
        inside = false;
      }
    };
    const mine = update(base, "mine", "key-mine");
    await expect(new SheetsAdapter(client).put(mine.record, 1, mine.event)).rejects.toBeInstanceOf(StorageBusyError);
    expect(memories(client)[0][2]).toBe("body 0");
    expect(n).toBe(4);
  });

  it("writes without a claim, and checks by reading back, if Google refuses the claim itself", async () => {
    const { client, owner, ids } = await seeded(1);
    const base = (await owner.storage.get(ids[0]))!;
    client.refuseClaims = true;
    client.calls.read = client.calls.write = 0;
    const mine = update(base, "mine", "key-mine");
    const res = await new SheetsAdapter(client).put(mine.record, 1, mine.event);
    expect(res.replayed).toBe(false);
    expect(memories(client)[0][2]).toBe("mine");
    expect(client.calls.write).toBe(2); // refused, then unguarded
    expect(client.calls.read).toBeGreaterThanOrEqual(2); // includes the read-back
  });

  it("keeps only the latest claims on the sheet", async () => {
    const { client } = await seeded(KEEP_CLAIMS + 5);
    const rev = await client.revision();
    expect(rev.claims).toHaveLength(KEEP_CLAIMS);
    expect(rev.claims[rev.claims.length - 1]).toBe(rev.seq);
    expect(rev.claims[0]).toBe(rev.seq - KEEP_CLAIMS + 1);
  });
});

describe("GoogleSheetsClient write claims", () => {
  function stubbed() {
    const client = new GoogleSheetsClient(undefined, "sheet-1");
    const batches: unknown[] = [];
    const gets: unknown[] = [];
    const api = {
      spreadsheets: {
        batchUpdate: async (req: unknown) => (batches.push(req), { data: {} }),
        get: async (req: unknown) => {
          gets.push(req);
          return {
            data: {
              developerMetadata: [
                { metadataId: CLAIM_BASE + 7, metadataKey: CLAIM_KEY },
                { metadataId: CLAIM_BASE + 6, metadataKey: CLAIM_KEY },
                { metadataId: 42, metadataKey: "someone.else" },
              ],
              sheets: [{ properties: { sheetId: 11, title: "Memories" }, data: [{ rowData: [{ values: [{ effectiveValue: { stringValue: "a" } }] }] }] }],
            },
          };
        },
      },
    };
    Object.assign(client as object, { sheetsApi: Promise.resolve(api) });
    return { client, batches, gets };
  }

  it("reads the revision with the rows, from the spreadsheet's own metadata", async () => {
    const { client, gets } = stubbed();
    const snap = await client.read(["Memories"]);
    expect(snap.get("Memories")).toEqual([["a"]]);
    expect(snap.revision).toEqual({ seq: 7, claims: [6, 7] });
    expect((gets[0] as { fields: string }).fields).toContain("developerMetadata(metadataId,metadataKey)");
  });

  it("sends adjacent row deletes as one range", async () => {
    const { client, batches } = stubbed();
    await client.read(["Memories"]);
    const changes: RowWrite[] = [3, 2, 1, 0, 7].map((index) => ({ kind: "delete" as const, tab: "Memories", index }));
    await client.write(changes);
    const requests = (batches[0] as { requestBody: { requests: Record<string, unknown>[] } }).requestBody.requests;
    expect(requests).toEqual([
      { deleteDimension: { range: { sheetId: 11, dimension: "ROWS", startIndex: 1, endIndex: 5 } } },
      { deleteDimension: { range: { sheetId: 11, dimension: "ROWS", startIndex: 8, endIndex: 9 } } },
    ]);
  });

  it("claims first and drops old claims last, in the same batchUpdate", async () => {
    const { client, batches } = stubbed();
    await client.read(["Memories"]);
    const changes: RowWrite[] = [{ kind: "update", tab: "Memories", index: 0, row: ["b"] }];
    await client.write(changes, { claim: 8, drop: [1] });
    const requests = (batches[0] as { requestBody: { requests: Record<string, unknown>[] } }).requestBody.requests;
    expect(requests[0]).toEqual({
      createDeveloperMetadata: {
        developerMetadata: { metadataId: CLAIM_BASE + 8, metadataKey: CLAIM_KEY, location: { spreadsheet: true }, visibility: "DOCUMENT" },
      },
    });
    expect(requests[1]).toHaveProperty("updateCells");
    expect(requests[2]).toEqual({ deleteDeveloperMetadata: { dataFilter: { developerMetadataLookup: { metadataId: CLAIM_BASE + 1 } } } });
  });
});
