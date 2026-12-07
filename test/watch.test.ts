import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  addWake,
  ChangeFeedUnavailableError,
  createPostgresMember,
  dropPostgresMember,
  ensureWatch,
  FakeSheetsClient,
  handleMcpRequest,
  handleStorageHook,
  hookToken,
  PostgresAdapter,
  removeWake,
  Satchel,
  sealCredential,
  SheetsAdapter,
  type HandlerDeps,
  type MessageRecord,
  type StorageAdapter,
} from "../src/index.js";

const key = randomBytes(32);
const resolve = async () => ["93.184.215.14"];
const target = { kind: "google-sheets" as const, spreadsheetId: "s", refreshToken: "refresh-token-must-stay-sealed" };

function wakeFetch() {
  const calls: { url: string; body: any }[] = [];
  const fetchFake: typeof fetch = async (input, init) => {
    calls.push({ url: String(input), body: JSON.parse(String(init?.body)) });
    return new Response(null, { status: 204 });
  };
  return { calls, fetchFake };
}

async function sheetsSetup() {
  const sheet = new FakeSheetsClient();
  const owner = new Satchel(new SheetsAdapter(sheet));
  await owner.init();
  for (const agent of ["muse", "dots"]) await owner.grant({ agent, read: ["message"], write: ["message"] });
  const { calls, fetchFake } = wakeFetch();
  let reads = 0;
  const deps: HandlerDeps = {
    key,
    baseUrl: "https://satchel.test",
    openStorage: async () => {
      reads++;
      return { adapter: new SheetsAdapter(sheet) };
    },
    fetch: fetchFake,
    resolve,
  };
  const wake = { key, fetch: fetchFake, resolve };
  const fresh = () => new Satchel(new SheetsAdapter(sheet));
  const channel = () => {
    expect(sheet.channels.size).toBe(1);
    const [id, c] = [...sheet.channels][0];
    return { id, ...c };
  };
  /** What Drive sends: headers only. */
  const notify = (c: { id: string; address: string; token: string }, state = "update", extra: Record<string, string> = {}) =>
    handleStorageHook(
      new Request(c.address, {
        method: "POST",
        headers: { "x-goog-channel-id": c.id, "x-goog-channel-token": c.token, "x-goog-resource-state": state, "x-goog-resource-id": "res-fake", ...extra },
      }),
      deps,
    );
  const mcp = async (agent: string) => {
    const cred = sealCredential({ v: 1, agent, storage: target, iat: "2026-12-06T00:00:00Z" }, key);
    const transport = new StreamableHTTPClientTransport(new URL("https://satchel.test/api/mcp"), {
      fetch: (input, init) => handleMcpRequest(new Request(input, init), deps),
      requestInit: { headers: { Authorization: `Bearer ${cred}` } },
    });
    const client = new Client({ name: "t", version: "1" });
    await client.connect(transport);
    return client;
  };
  return { sheet, owner, deps, wake, calls, fresh, channel, notify, mcp, reads: () => reads };
}

describe("storage change notifications (Google Drive)", () => {
  it("starts watching the Sheet once an agent can be woken, and wakes recipients of messages written straight into storage", async () => {
    const t = await sheetsSetup();
    // Nobody can be woken yet: no channel.
    expect(await ensureWatch(t.fresh(), target, { key, baseUrl: "https://satchel.test" })).toBe("unchanged");
    expect(t.sheet.channels.size).toBe(0);

    // Registering a wake-up endpoint over MCP starts the channel at the end of that request.
    const dots = await t.mcp("dots");
    await dots.callTool({ name: "satchel_wake_setup", arguments: { action: "add", url: "https://dots.test/wake" } });
    const c = t.channel();
    expect(c.address).toMatch(/^https:\/\/satchel\.test\/api\/hooks\/sath1_/);
    expect(c.address).not.toContain(target.refreshToken);
    expect(c.token).toBe(hookToken(key, c.id));
    const watch = (await t.fresh().storage.getManifest())!.watch!;
    expect(watch).toMatchObject({ kind: "drive", id: c.id, resourceId: "res-fake" });
    expect(Date.parse(watch.expiresAt!) - Date.now()).toBeGreaterThan(23 * 3_600_000);
    t.calls.length = 0; // the test wake-up

    // A script writes a message without waking anyone (no wokenAt).
    const sent = await t.owner.sendMessage({ to: "dots", body: "Hotel B is booked" }, { agent: "muse" });
    expect(sent.record.wokenAt).toBeUndefined();
    const res = await t.notify(c);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, woken: ["dots"] });
    expect(t.calls.map((x) => x.url)).toEqual(["https://dots.test/wake"]);
    expect(t.calls[0].body.task.history[0].parts[0].text).toBe("Hotel B is booked");
    expect(((await t.fresh().storage.get(sent.record.id)) as MessageRecord).wokenAt).toBeTruthy();

    // The next notification (Drive also fires for Satchel's own write) wakes nobody again.
    await t.notify(c);
    expect(t.calls).toHaveLength(1);
  });

  it("doesn't wake twice for a message Satchel sent and woke itself", async () => {
    const t = await sheetsSetup();
    await addWake(t.owner, "dots", { url: "https://dots.test/wake" }, t.wake);
    await ensureWatch(t.fresh(), target, { key, baseUrl: "https://satchel.test" });
    const muse = await t.mcp("muse");
    await muse.callTool({ name: "satchel_send_message", arguments: { to: "dots", body: "Booked" } });
    expect(t.calls).toHaveLength(1);
    await t.notify(t.channel());
    expect(t.calls).toHaveLength(1);
  });

  it("refuses forged notifications and ignores sync and stale channels without waking anyone", async () => {
    const t = await sheetsSetup();
    await addWake(t.owner, "dots", { url: "https://dots.test/wake" }, t.wake);
    await ensureWatch(t.fresh(), target, { key, baseUrl: "https://satchel.test" });
    const c = t.channel();
    await t.owner.sendMessage({ to: "dots", body: "Hi" }, { agent: "muse" });

    expect((await t.notify({ ...c, token: "guess" })).status).toBe(401);
    expect((await t.notify({ ...c, id: "other" })).status).toBe(401);
    expect((await t.notify({ ...c, address: "https://satchel.test/api/hooks/sath1_nope" })).status).toBe(404);
    expect((await handleStorageHook(new Request(c.address, { method: "POST" }), t.deps)).status).toBe(401);
    const before = t.reads();
    expect((await t.notify(c, "sync")).status).toBe(200);
    expect(t.reads()).toBe(before); // sync doesn't touch storage
    expect(t.calls).toHaveLength(0);

    // Renewed: the old channel is stopped, and its notifications no longer wake anyone.
    const later = Date.now() + 13 * 3_600_000;
    expect(await ensureWatch(t.fresh(), target, { key, baseUrl: "https://satchel.test", clock: () => later })).toBe("renewed");
    const renewed = t.channel();
    expect(renewed.id).not.toBe(c.id);
    expect(await (await t.notify(c)).json()).toMatchObject({ stale: true });
    expect(t.calls).toHaveLength(0);
    expect(await (await t.notify(renewed)).json()).toMatchObject({ woken: ["dots"] });
  });

  it("stops watching when no agent can be woken any more", async () => {
    const t = await sheetsSetup();
    const endpoint = await addWake(t.owner, "dots", { url: "https://dots.test/wake" }, t.wake);
    expect(await ensureWatch(t.fresh(), target, { key, baseUrl: "https://satchel.test" })).toBe("started");
    expect(await ensureWatch(t.fresh(), target, { key, baseUrl: "https://satchel.test" })).toBe("unchanged");
    await removeWake(t.fresh(), "dots", endpoint.id);
    expect(await ensureWatch(t.fresh(), target, { key, baseUrl: "https://satchel.test" })).toBe("stopped");
    expect(t.sheet.channels.size).toBe(0);
    expect((await t.fresh().storage.getManifest())!.watch).toBeUndefined();
  });

  it("keeps a working Drive channel when a later start is refused", async () => {
    const t = await sheetsSetup();
    await addWake(t.owner, "dots", { url: "https://dots.test/wake" }, t.wake);
    expect(await ensureWatch(t.fresh(), target, { key, baseUrl: "https://satchel.test" })).toBe("started");
    const id = t.channel().id;
    t.sheet.watch = async () => {
      throw new ChangeFeedUnavailableError("Google Drive refused the change notification: 403");
    };
    const later = Date.now() + 13 * 3_600_000;
    expect(await ensureWatch(t.fresh(), target, { key, baseUrl: "https://satchel.test", clock: () => later })).toBe("unchanged");
    expect(t.sheet.channels.size).toBe(1);
    expect(t.channel().id).toBe(id);
    const watch = (await t.fresh().storage.getManifest())!.watch!;
    expect(watch.id).toBe(id);
    expect(watch.unavailable).toBeUndefined();
  });

  it("does not record a refusal another login could still satisfy", async () => {
    const t = await sheetsSetup();
    await addWake(t.owner, "dots", { url: "https://dots.test/wake" }, t.wake);
    t.sheet.watch = async () => {
      throw new ChangeFeedUnavailableError("This database login can't add Satchel's change trigger; the database owner's login can.", {
        blocksStore: false,
      });
    };
    expect(await ensureWatch(t.fresh(), target, { key, baseUrl: "https://satchel.test" })).toBe("unchanged");
    expect((await t.fresh().storage.getManifest())!.watch).toBeUndefined();
    expect(t.sheet.channels.size).toBe(0);
  });

  it("needs a public https address, and stays off when SATCHEL_STORAGE_WATCH=0", async () => {
    const t = await sheetsSetup();
    await addWake(t.owner, "dots", { url: "https://dots.test/wake" }, t.wake);
    expect(await ensureWatch(t.fresh(), target, { key, baseUrl: "http://localhost:3000" })).toBe("unchanged");
    t.deps.watch = false;
    const dots = await t.mcp("dots");
    await dots.callTool({ name: "satchel_inbox", arguments: {} });
    expect(t.sheet.channels.size).toBe(0);
  });

  it("only wakes recent messages, so turning it on doesn't replay old mail", async () => {
    const t = await sheetsSetup();
    const old = new Satchel(t.owner.storage, { clock: () => "2026-11-01T00:00:00.000Z" });
    await old.sendMessage({ to: "dots", body: "Ancient", expiresInDays: 90 }, { agent: "muse" });
    await addWake(t.owner, "dots", { url: "https://dots.test/wake" }, t.wake);
    await ensureWatch(t.fresh(), target, { key, baseUrl: "https://satchel.test" });
    t.calls.length = 0;
    await t.notify(t.channel());
    expect(t.calls).toHaveLength(0);
  });
});

const url = process.env.DATABASE_URL;
const pool = url ? new pg.Pool({ connectionString: url, max: 4 }) : null;
const schemas: string[] = [];

if (pool) {
  afterAll(async () => {
    for (const s of schemas) await pool.query(`DROP SCHEMA IF EXISTS "${s}" CASCADE`);
    await pool.query("DROP SCHEMA IF EXISTS net CASCADE");
    await pool.end();
  });

  describe("storage change notifications (Postgres)", () => {
    it("explains when pg_net is missing, and doesn't retry on every request", async () => {
      await pool.query("DROP SCHEMA IF EXISTS net CASCADE");
      const schema = `w_${Date.now()}_a`;
      schemas.push(schema);
      const adapter = new PostgresAdapter({ connection: pool, schema });
      const s = new Satchel(adapter);
      await s.init();
      await s.grant({ agent: "dots", read: ["message"], write: ["message"] });
      await addWake(s, "dots", { url: "https://dots.test/wake" }, { key, resolve, fetch: wakeFetch().fetchFake });
      const pgTarget = { kind: "postgres" as const, url: "postgres://x", schema };
      // The test login may be able to install the real pg_net; only check the fallback when it can't.
      const outcome = await ensureWatch(s, pgTarget, { key, baseUrl: "https://satchel.test" });
      if (outcome === "unavailable") {
        expect((await adapter.getManifest())!.watch!.unavailable).toMatch(/pg_net/);
        expect(await ensureWatch(s, pgTarget, { key, baseUrl: "https://satchel.test" })).toBe("unavailable");
      } else {
        await adapter.changeFeed.stop({ id: "" });
      }
    });

    it("adds a trigger that calls Satchel through pg_net for messages written outside Satchel", async () => {
      // A stand-in for pg_net that records each call instead of sending it.
      await pool.query(`
        DROP SCHEMA IF EXISTS net CASCADE;
        CREATE SCHEMA net;
        CREATE TABLE net.calls (url text, body jsonb, headers jsonb);
        CREATE FUNCTION net.http_post(url text, body jsonb, headers jsonb) RETURNS bigint LANGUAGE sql AS
          $$ INSERT INTO net.calls VALUES (url, body, headers); SELECT 1::bigint $$;
      `);
      const schema = `w_${Date.now()}_b`;
      schemas.push(schema);
      const pgTarget = { kind: "postgres" as const, url: "postgres://x", schema };
      const open = (): StorageAdapter => new PostgresAdapter({ connection: pool, schema });
      const s = new Satchel(open());
      await s.init();
      for (const agent of ["muse", "dots"]) await s.grant({ agent, read: ["message"], write: ["message"] });
      const { calls, fetchFake } = wakeFetch();
      await addWake(s, "dots", { url: "https://dots.test/wake" }, { key, resolve, fetch: fetchFake });

      expect(await ensureWatch(s, pgTarget, { key, baseUrl: "https://satchel.test" })).toBe("started");
      const watch = (await s.storage.getManifest())!.watch!;
      expect(watch).toMatchObject({ kind: "postgres" });

      // Satchel's own send (already woken) doesn't fire the trigger; a plain insert does.
      await s.sendMessage({ to: "dots", body: "Sent by Satchel" }, { agent: "muse", wakesRecipients: true });
      const outside = await s.sendMessage({ to: "dots", body: "Written by a script" }, { agent: "muse" });
      const { rows } = await pool.query("SELECT url, body, headers FROM net.calls");
      expect(rows).toHaveLength(1);
      expect(rows[0].body).toEqual({ hook: watch.id, id: outside.record.id });
      expect(rows[0].url).toMatch(/^https:\/\/satchel\.test\/api\/hooks\/sath1_/);
      expect(rows[0].url).not.toContain("postgres");
      expect(rows[0].headers["x-satchel-hook-token"]).toBe(hookToken(key, watch.id));

      // Deliver it the way pg_net would.
      const deps: HandlerDeps = { key, openStorage: async () => ({ adapter: open() }), fetch: fetchFake, resolve };
      const post = (headers: Record<string, string>) =>
        handleStorageHook(new Request(rows[0].url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(rows[0].body) }), deps);
      expect((await post({ "x-satchel-hook-token": "nope" })).status).toBe(401);
      const res = await post(rows[0].headers);
      expect(await res.json()).toMatchObject({ ok: true, woken: ["dots"] });
      expect(calls.map((c) => c.url)).toEqual(["https://dots.test/wake"]);
      await post(rows[0].headers);
      expect(calls).toHaveLength(1);

      // No endpoints left: the trigger is dropped.
      await removeWake(s, "dots", (await s.storage.getManifest())!.grants.find((g) => g.agent === "dots")!.wake![0].id);
      expect(await ensureWatch(s, pgTarget, { key, baseUrl: "https://satchel.test" })).toBe("stopped");
      await s.sendMessage({ to: "dots", body: "After" }, { agent: "muse" });
      expect((await pool.query("SELECT count(*)::int AS n FROM net.calls")).rows[0].n).toBe(1);
    });

    it("does not let a member login mark notifications unavailable or replace the owner's trigger", async () => {
      await pool.query(`
        DROP SCHEMA IF EXISTS net CASCADE;
        CREATE SCHEMA net;
        CREATE TABLE net.calls (url text, body jsonb, headers jsonb);
        CREATE FUNCTION net.http_post(url text, body jsonb, headers jsonb) RETURNS bigint LANGUAGE sql AS
          $$ INSERT INTO net.calls VALUES (url, body, headers); SELECT 1::bigint $$;
      `);
      const schema = `w_${Date.now()}_m`;
      schemas.push(schema);
      const owner = new PostgresAdapter({ connection: pool, schema });
      const satchel = new Satchel(owner);
      await satchel.init();
      await satchel.grant({ agent: "dots", read: ["message"], write: ["message"] });
      await addWake(satchel, "dots", { url: "https://dots.test/wake" }, { key, resolve, fetch: wakeFetch().fetchFake });
      const member = await createPostgresMember({ ownerUrl: url!, schema, query: (sql) => pool.query(sql) });
      const memberAdapter = new PostgresAdapter({ connection: member.url, schema });
      const memberSatchel = new Satchel(memberAdapter);
      const base = { key, baseUrl: "https://satchel.test" };
      try {
        const refused = await memberAdapter.changeFeed
          .start({ id: "membertry", address: "https://satchel.test/api/hooks/sath1_x", token: "tok", expiresAt: new Date(Date.now() + 60_000) })
          .catch((err: unknown) => err);
        expect(refused).toBeInstanceOf(ChangeFeedUnavailableError);
        expect((refused as ChangeFeedUnavailableError).blocksStore).toBe(false);

        expect(await ensureWatch(memberSatchel, { kind: "postgres", url: member.url, schema }, base)).toBe("unchanged");
        expect((await owner.getManifest())!.watch).toBeUndefined();

        expect(await ensureWatch(satchel, { kind: "postgres", url: url!, schema }, base)).toBe("started");
        const watchId = (await owner.getManifest())!.watch!.id;
        const later = Date.now() + 31 * 86_400_000;
        expect(await ensureWatch(memberSatchel, { kind: "postgres", url: member.url, schema }, { ...base, clock: () => later })).toBe("unchanged");
        const after = (await owner.getManifest())!.watch!;
        expect(after.id).toBe(watchId);
        expect(after.unavailable).toBeUndefined();
        const trig = await pool.query(
          `SELECT 1 FROM pg_trigger t
           JOIN pg_class c ON c.oid = t.tgrelid
           JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE t.tgname = 'satchel_wake' AND n.nspname = $1`,
          [schema],
        );
        expect(trig.rowCount).toBe(1);
      } finally {
        await memberAdapter.close();
        await pool.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = $1`, [member.role]);
        await dropPostgresMember({ schema, role: member.role, query: (sql) => pool.query(sql) });
      }
    });
  });
} else {
  describe.skip("Postgres change notifications (set DATABASE_URL to run)", () => it("skipped", () => {}));
}
