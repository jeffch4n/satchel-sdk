import { afterAll, describe, expect, it } from "vitest";
import pg from "pg";
import {
  handoffText,
  isCurrent,
  keywordSearch,
  MemoryAdapter,
  PostgresAdapter,
  Satchel,
  USER,
  type ContextRecord,
  type MemoryRecord,
  type PreferenceRecord,
  type ThreadRecord,
} from "../src/index.js";

const at = "2026-12-01T00:00:00.000Z";

function pref(title: string, extra: Partial<PreferenceRecord> = {}): PreferenceRecord {
  return {
    id: extra.id ?? title,
    type: "preference",
    title,
    body: "",
    version: 1,
    status: "suggested",
    sensitivity: "normal",
    source: { agent: "user" },
    createdAt: at,
    updatedAt: at,
    ...extra,
  };
}

function memory(title: string, extra: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    id: extra.id ?? title,
    type: "memory",
    title,
    body: "",
    version: 1,
    status: "suggested",
    sensitivity: "normal",
    source: { agent: "user" },
    createdAt: at,
    updatedAt: at,
    kind: "semantic",
    ...extra,
  };
}

function thread(title: string, extra: Partial<ThreadRecord> = {}): ThreadRecord {
  return {
    id: extra.id ?? title,
    type: "thread",
    title,
    body: "",
    version: 1,
    status: "suggested",
    sensitivity: "normal",
    source: { agent: "user" },
    createdAt: at,
    updatedAt: at,
    decided: [],
    open: [],
    next: "",
    ...extra,
  };
}

describe("standing profile", () => {
  it("keeps identity, timezone and tone, and bounds the rest", () => {
    const snacks = Array.from({ length: 10 }, (_, i) =>
      pref(`Snack ${i}`, {
        id: `s${String(i).padStart(2, "0")}`,
        status: i === 0 ? "confirmed" : "suggested",
        // Older than the two preferences below, so the cap drops the oldest snacks, not those two.
        updatedAt: `2026-11-${String(i + 10).padStart(2, "0")}T00:00:00.000Z`,
      }),
    );
    const memories = Array.from({ length: 6 }, (_, i) =>
      memory(`Note ${i}`, { id: `n${i}`, updatedAt: `2026-11-0${i + 1}T00:00:00.000Z` }),
    );
    const text = handoffText(
      [
        pref("Name", { body: "Jeff", status: "confirmed" }),
        pref("Call me Jeff"),
        pref("Timezone", { body: "America/Los_Angeles", status: "confirmed" }),
        pref("Travel timezone", { body: "Europe/Lisbon", updatedAt: "2026-12-20T00:00:00.000Z" }),
        pref("Tone", { body: "Short, no emoji" }),
        pref("I am vegetarian", { updatedAt: "2026-12-19T00:00:00.000Z" }),
        pref("Passport number", { body: "X123", sensitivity: "private" }),
        ...snacks,
        ...memories,
        thread("Japan trip", {
          decided: Array.from({ length: 10 }, (_, i) => `Decision ${i}`),
          open: ["Hotel A or B"],
          next: "Book the hotel",
          updatedAt: "2026-12-20T00:00:00.000Z",
        }),
        thread("Groceries", { next: "Buy milk", updatedAt: "2026-12-15T00:00:00.000Z" }),
      ],
      { now: new Date("2026-12-21T00:00:00.000Z") },
    );

    const about = text.split("Preferences:")[0];
    expect(about).toContain("About you:\n- Name: Jeff\n- Call me Jeff\n- Timezone: America/Los_Angeles\n- Tone: Short, no emoji");
    expect(about).not.toContain("I am vegetarian");
    expect(about).not.toContain("Passport");
    expect(text).toContain("Preferences:\n- Snack 0");
    expect(text).toContain("- I am vegetarian");
    expect(text).toContain("- Travel timezone: Europe/Lisbon");
    expect(text).toContain("- ... and 4 more preferences");
    expect(text).not.toContain("Snack 1");
    expect(text).not.toContain("Passport");
    expect(text).toContain("Continuing: Japan trip");
    expect(text).toContain("- Decision 0");
    expect(text).toContain("- Decision 7");
    expect(text).not.toContain("- Decision 8");
    expect(text).toContain("- ... and 2 more");
    expect(text).toContain("Recent:\n- Groceries (thread): Buy milk");
    expect(text).not.toContain("Japan trip (thread");
    // Unrelated notes stay out of the handoff; recall is how to find them.
    expect(text).not.toContain("Note 0");
    expect(text).not.toContain("Note 5");
    expect(text).toContain("This is a standing profile, not everything stored.");
  });

  it("still flags a stale observed price", () => {
    const text = handoffText(
      [pref("Hotel A price", { body: "$240/night", observedAt: "2026-11-01T00:00:00Z" })],
      { now: new Date("2026-12-03T00:00:00Z") },
    );
    expect(text).toContain("$240/night (as of 2026-11-01, may be stale)");
  });
});

describe("keyword recall", () => {
  async function store() {
    const s = new Satchel(new MemoryAdapter());
    await s.init();
    await s.grant({ agent: "muse", read: ["preference", "memory", "thread", "message"], write: ["message"] });
    await s.grant({ agent: "grok", read: ["preference", "memory", "thread", "message"], write: ["message"] });
    await s.grant({ agent: "dots", read: ["message"], write: [] });
    await s.write({ type: "preference", title: "Window seat" }, { agent: USER });
    await s.write({ type: "memory", title: "Trip notes", body: "Sat by the window once" }, { agent: USER });
    await s.write({ type: "preference", title: "Passport number", body: "X123", sensitivity: "private" }, { agent: USER });
    await s.write({ type: "thread", title: "Japan trip", next: "Compare the hotels", open: ["Hotel A or B"] }, { agent: USER });
    await s.write({ type: "memory", title: "Database connection pooling", body: "Use a pooler" }, { agent: USER });
    return s;
  }

  it("ranks a title match ahead of a body match and caps the list", async () => {
    const s = await store();
    const hits = await s.recall(USER, "window");
    expect(hits.map((hit) => hit.record.title)).toEqual(["Window seat", "Trip notes"]);
    expect(hits[0].score).toBe(1);
    expect(hits[1].score).toBeLessThan(1);
    expect(await s.recall(USER, "window", { limit: 1 })).toHaveLength(1);
    expect((await s.recall(USER, "window", { types: ["memory"] })).map((hit) => hit.record.title)).toEqual(["Trip notes"]);
  });

  it("plural-matches and does not stem", () => {
    const records: ContextRecord[] = [
      thread("Japan trip", { next: "Compare the hotels" }),
      memory("Database connection pooling"),
    ];
    expect(keywordSearch(records, "hotels", { limit: 5 }).map((hit) => hit.record.title)).toEqual(["Japan trip"]);
    expect(keywordSearch(records, "connecting", { limit: 5 })).toEqual([]);
  });

  it("hides private records and messages the agent can't see, including expired ones", async () => {
    let now = "2026-12-01T00:00:00.000Z";
    const s = new Satchel(new MemoryAdapter(), () => now);
    await s.init();
    await s.grant({ agent: "muse", read: ["preference", "message"], write: ["message"] });
    await s.grant({ agent: "grok", read: ["message"], write: ["message"] });
    await s.grant({ agent: "dots", read: ["message"], write: [] });
    await s.write({ type: "preference", title: "Passport number", body: "X123", sensitivity: "private" }, { agent: USER });
    await s.sendMessage({ to: "muse", body: "Hotel B is booked", expiresInDays: 1 }, { agent: "grok" });

    expect((await s.recall("muse", "hotel")).map((hit) => hit.record.body)).toEqual(["Hotel B is booked"]);
    expect(await s.recall("dots", "hotel")).toEqual([]);
    expect(await s.recall("muse", "passport")).toEqual([]);
    expect((await s.recall(USER, "passport")).map((hit) => hit.record.title)).toEqual(["Passport number"]);

    now = "2026-12-05T00:00:00.000Z";
    expect(await s.recall("muse", "hotel")).toEqual([]);
    expect((await s.recall(USER, "hotel")).map((hit) => hit.record.body)).toEqual(["Hotel B is booked"]);
  });

  it("falls back to the keyword match when the adapter has no search of its own", async () => {
    const adapter = new MemoryAdapter();
    (adapter as { search?: unknown }).search = undefined;
    const s = new Satchel(adapter);
    await s.init();
    await s.write({ type: "preference", title: "Window seat" }, { agent: USER });
    expect((await s.recall(USER, "window")).map((hit) => hit.record.title)).toEqual(["Window seat"]);
  });

  it("skips superseded and forgotten records in recall and in the profile", async () => {
    const s = new Satchel(new MemoryAdapter());
    await s.init();
    const old = await s.write({ type: "preference", title: "Window seat" }, { agent: USER });
    const note = await s.write({ type: "memory", title: "Old hotel note", body: "The window seat hotel" }, { agent: USER });
    if (old.status !== "written" || note.status !== "written") throw new Error("not written");
    const next = await s.write(
      { type: "preference", title: "Aisle seat", supersedes: [{ id: old.record.id, ifVersion: old.record.version }] },
      { agent: USER },
    );
    if (next.status !== "written") throw new Error("not written");
    await s.forget({ ids: [note.record.id] }, { agent: USER, confirm: true });

    expect(isCurrent((await s.storage.get(old.record.id))!)).toBe(false);
    expect(isCurrent((await s.storage.get(note.record.id))!)).toBe(false);
    expect((await s.recall(USER, "window")).map((hit) => hit.record.title)).toEqual([]);
    expect((await s.recall(USER, "seat")).map((hit) => hit.record.title)).toEqual(["Aisle seat"]);
    const text = handoffText(await s.storage.list());
    expect(text).toContain("Aisle seat");
    expect(text).not.toContain("Window seat");
    expect(text).not.toContain("Old hotel note");
  });

  it("rejects an empty lookup", async () => {
    const s = await store();
    await expect(s.recall(USER, "   ")).rejects.toThrow(/look up/);
  });
});

const url = process.env.DATABASE_URL;
if (url) {
  describe("postgres full-text recall", () => {
    const pool = new pg.Pool({ connectionString: url });
    const schemas: string[] = [];
    const roles: string[] = [];

    afterAll(async () => {
      for (const schema of schemas) await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      for (const role of roles) await pool.query(`DROP ROLE IF EXISTS ${role}`);
      await pool.end();
    });

    async function fresh() {
      const schema = `t_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      schemas.push(schema);
      const adapter = new PostgresAdapter({ connection: pool, schema });
      const s = new Satchel(adapter);
      await s.init();
      return { s, schema };
    }

    it("stems, ranks and keeps the GIN index, which the keyword fallback does not", async () => {
      const { s, schema } = await fresh();
      await s.grant({ agent: "grok", read: ["preference", "thread"], write: [] });
      await s.write({ type: "memory", title: "Database connection pooling", body: "Use a pooler" }, { agent: USER });
      await s.write({ type: "preference", title: "Vegetarian", body: "No meat" }, { agent: USER });
      await s.write(
        { type: "thread", title: "Japan trip", decided: ["Max $250/night"], open: ["Hotel A or B"], next: "Compare the hotels" },
        { agent: USER },
      );
      await s.write({ type: "preference", title: "Passport number", body: "X123", sensitivity: "private" }, { agent: USER });

      const records = await s.storage.list();
      expect(keywordSearch(records, "connecting", { limit: 5 }).map((hit) => hit.record.title)).not.toContain(
        "Database connection pooling",
      );

      const hits = await s.recall(USER, "connecting");
      expect(hits.map((hit) => hit.record.title)).toEqual(["Database connection pooling"]);
      expect(hits[0].score).toBe(1);

      expect((await s.recall(USER, "hotels")).map((hit) => hit.record.title)).toContain("Japan trip");
      expect((await s.recall(USER, "250")).map((hit) => hit.record.title)).toContain("Japan trip");
      // grok can't read memories, and never sees a private preference.
      expect(await s.recall("grok", "connecting")).toEqual([]);
      expect(await s.recall("grok", "passport")).toEqual([]);

      const seat = await s.write({ type: "preference", title: "Window seat" }, { agent: USER });
      if (seat.status !== "written") throw new Error("not written");
      await s.write(
        { type: "preference", title: "Aisle seat", supersedes: [{ id: seat.record.id, ifVersion: seat.record.version }] },
        { agent: USER },
      );
      expect((await s.recall(USER, "window")).map((hit) => hit.record.title)).toEqual([]);
      expect((await s.recall(USER, "aisle")).map((hit) => hit.record.title)).toEqual(["Aisle seat"]);
      expect((await s.recall(USER, "passport")).map((hit) => hit.record.title)).toContain("Passport number");

      const index = await pool.query(`SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND indexname = 'records_search_idx'`, [
        schema,
      ]);
      expect(String(index.rows[0].indexdef).toLowerCase()).toContain("using gin");
    });

    it("adds the search column to a store created before recall existed", async () => {
      const { s, schema } = await fresh();
      await s.write({ type: "memory", title: "Database connection pooling" }, { agent: USER });
      await pool.query(`ALTER TABLE "${schema}".records DROP COLUMN search_vector`);
      const hits = await s.recall(USER, "connecting");
      expect(hits.map((hit) => hit.record.title)).toEqual(["Database connection pooling"]);
      const column = await pool.query(
        `SELECT 1 FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'records' AND column_name = 'search_vector'`,
        [schema],
      );
      expect(column.rowCount).toBe(1);
    });

    it("uses a keyword match when this login cannot add the column", async () => {
      const { s, schema } = await fresh();
      await s.write({ type: "preference", title: "Window seat", body: "Always" }, { agent: USER });
      await pool.query(`ALTER TABLE "${schema}".records DROP COLUMN search_vector`);
      const role = `r_${Math.random().toString(16).slice(2, 12)}`;
      roles.push(role);
      await pool.query(`CREATE ROLE ${role} LOGIN PASSWORD 'pw'`);
      await pool.query(`GRANT USAGE ON SCHEMA "${schema}" TO ${role}`);
      await pool.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON "${schema}".records TO ${role}`);
      const member = new PostgresAdapter({ connection: `postgres://${role}:pw@127.0.0.1:5432/satchel_test`, schema });
      try {
        const hits = await new Satchel(member).recall(USER, "window seat");
        expect(hits.map((hit) => hit.record.title)).toEqual(["Window seat"]);
        const column = await pool.query(
          `SELECT 1 FROM information_schema.columns WHERE table_schema = $1 AND table_name = 'records' AND column_name = 'search_vector'`,
          [schema],
        );
        expect(column.rowCount).toBe(0);
      } finally {
        await member.close();
      }
    });
  });
} else {
  describe.skip("postgres full-text recall (set DATABASE_URL to run)", () => {
    it("skipped", () => {});
  });
}
