import { createHash } from "node:crypto";
import pg from "pg";
import {
  ChangeFeedUnavailableError,
  StoreNotEmptyError,
  type ChangeFeed,
  VersionConflictError,
  type LogFilter,
  type PutResult,
  type RecordWrite,
  type SearchHit,
  type SearchOptions,
  type StorageAdapter,
} from "../core/adapter.js";
import { publicOnlyStream } from "../core/network.js";
import { keywordSearch } from "../core/recall.js";
import type { ContextRecord, LogEvent, Manifest, RecordType } from "../core/types.js";

export interface PostgresOptions {
  /** A connection string, e.g. a Supabase or Neon URL, or an existing pool. */
  connection: string | pg.Pool;
  /** Schema to keep Satchel's tables in. Default "satchel". */
  schema?: string;
  /**
   * Refuse to connect to private, local or metadata addresses. Turn this on
   * when the connection string comes from someone else, as on a hosted
   * server. Only applies when `connection` is a string.
   */
  publicOnly?: boolean;
}

/**
 * Connection pools a warm server instance keeps between requests, one per
 * database login. Opening a Postgres connection costs a TCP and TLS handshake
 * plus authentication, often several hundred milliseconds; reusing one costs
 * nothing. Memory only, keyed by a hash of the URL, and bounded: the least
 * recently used pool is closed when the cap is reached.
 */
const sharedPools = new Map<string, pg.Pool>();
const MAX_SHARED_POOLS = 50;

export interface SharedPoolOptions {
  /** Refuse private, local and metadata addresses (see PostgresOptions.publicOnly). */
  publicOnly?: boolean;
  /**
   * Called once for each new pool, for example with Vercel's
   * `attachDatabasePool` so idle connections are released before the
   * instance is suspended.
   */
  onCreate?: (pool: pg.Pool) => void;
}

/**
 * A pool for this connection string that outlives the request, for servers
 * that handle many short requests (serverless functions). Pass it as
 * `connection` and don't end it: the adapter's close() leaves it open.
 */
export function sharedPostgresPool(url: string, opts: SharedPoolOptions = {}): pg.Pool {
  const key = createHash("sha256").update(`${opts.publicOnly ? 1 : 0}|${url}`).digest("base64url");
  const existing = sharedPools.get(key);
  if (existing) {
    // Most recently used goes last, so eviction takes the oldest.
    sharedPools.delete(key);
    sharedPools.set(key, existing);
    return existing;
  }
  if (sharedPools.size >= MAX_SHARED_POOLS) {
    const [oldestKey, oldest] = sharedPools.entries().next().value as [string, pg.Pool];
    sharedPools.delete(oldestKey);
    oldest.end().catch(() => undefined);
  }
  const pool = new pg.Pool({
    connectionString: url,
    max: 2,
    connectionTimeoutMillis: 5_000,
    // Long enough to serve an agent's next call, short enough not to pin the database.
    idleTimeoutMillis: 30_000,
    allowExitOnIdle: true,
    ...(opts.publicOnly ? { stream: publicOnlyStream() } : {}),
  });
  // A dropped idle connection must not crash the process; the pool replaces it.
  pool.on("error", () => undefined);
  sharedPools.set(key, pool);
  opts.onCreate?.(pool);
  return pool;
}

const UNIQUE_VIOLATION = "23505";
const UNDEFINED_COLUMN = "42703";
const DUPLICATE_COLUMN = "42701";
const INSUFFICIENT_PRIVILEGE = "42501";

/**
 * Stored generated document for full-text search. Title weighs more than the
 * body, which weighs more than thread lists. Punctuation is turned into
 * spaces first so "$250/night" is searchable as 250 and night, not one token.
 * English stemming matches "hotels" to "hotel" and "connecting" to "connection".
 * No external embedding service: this is Postgres's own tsvector.
 */
const SEARCH_VECTOR = `setweight(to_tsvector('english', regexp_replace(coalesce(data->>'title', ''), '[^[:alnum:]]+', ' ', 'g')), 'A') || setweight(to_tsvector('english', regexp_replace(coalesce(data->>'body', ''), '[^[:alnum:]]+', ' ', 'g')), 'B') || setweight(to_tsvector('english', regexp_replace(coalesce(data->>'next', '') || ' ' || coalesce(data->>'decided', '') || ' ' || coalesce(data->>'open', '') || ' ' || coalesce(data->>'kind', ''), '[^[:alnum:]]+', ' ', 'g')), 'C')`;

/**
 * Postgres adapter for advanced users. Works with any Postgres 13+,
 * including Supabase and Neon. Each write is one transaction, and version
 * checks happen in the UPDATE itself, so concurrent writers are safe.
 * Recall uses a stored tsvector and a GIN index, not an external search service.
 */
export class PostgresAdapter implements StorageAdapter {
  readonly kind = "postgres";
  private readonly pool: pg.Pool;
  private readonly ownsPool: boolean;
  private readonly s: string;

  constructor(options: PostgresOptions) {
    const schema = options.schema ?? "satchel";
    if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error(`Invalid schema name: ${schema}`);
    this.s = `"${schema}"`;
    this.ownsPool = typeof options.connection === "string";
    this.pool =
      typeof options.connection === "string"
        ? new pg.Pool({
            connectionString: options.connection,
            max: 2,
            connectionTimeoutMillis: 5_000,
            idleTimeoutMillis: 10_000,
            ...(options.publicOnly ? { stream: publicOnlyStream() } : {}),
          })
        : options.connection;
  }

  async close(): Promise<void> {
    if (this.ownsPool) await this.pool.end();
  }

  /**
   * A trigger in the user's own database that POSTs to Satchel through
   * pg_net (built into Supabase) when a message is inserted without
   * `wokenAt`, that is, written by something other than a Satchel server.
   * pg_net sends after the insert commits, so writes don't wait on it.
   */
  readonly changeFeed: ChangeFeed = {
    kind: "postgres",
    start: async ({ id, address, token }) => {
      if (!/^https:\/\/[A-Za-z0-9._~:/%-]+$/.test(address)) throw new Error("Change notification address must be a plain https URL");
      if (!/^[A-Za-z0-9_-]+$/.test(token) || !/^[A-Za-z0-9_-]+$/.test(id)) throw new Error("Bad change notification id or token");
      if (!(await this.hasPgNet())) {
        try {
          await this.pool.query("CREATE EXTENSION IF NOT EXISTS pg_net");
        } catch {
          // Not installed and this login can't install it.
        }
        if (!(await this.hasPgNet())) {
          throw new ChangeFeedUnavailableError("This database has no pg_net extension, so it can't call Satchel when a message arrives. On Supabase, turn on pg_net under Database > Extensions.");
        }
      }
      // Only base64url and URL characters reach the SQL, checked above.
      const body = `jsonb_build_object('hook', '${id}', 'id', NEW.id)`;
      const headers = `jsonb_build_object('content-type', 'application/json', 'x-satchel-hook-token', '${token}')`;
      try {
        await this.tx(async (c) => {
          await c.query(`
            CREATE OR REPLACE FUNCTION ${this.s}.satchel_wake() RETURNS trigger
            LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $satchel$
            BEGIN
              PERFORM net.http_post(url := '${address}', body := ${body}, headers := ${headers});
              RETURN NEW;
            END
            $satchel$;
            DROP TRIGGER IF EXISTS satchel_wake ON ${this.s}.records;
            CREATE TRIGGER satchel_wake AFTER INSERT ON ${this.s}.records
              FOR EACH ROW WHEN (NEW.type = 'message' AND NEW.data->>'wokenAt' IS NULL)
              EXECUTE FUNCTION ${this.s}.satchel_wake();
          `);
          return {};
        });
      } catch (err) {
        if (codeOf(err) === INSUFFICIENT_PRIVILEGE || codeOf(err) === "42883") {
          // 42501: this login can't create the trigger; the owner's can. Don't
          // record that on the shared manifest. 42883: the function is missing
          // for every login, so the wait still applies.
          throw new ChangeFeedUnavailableError("This database login can't add Satchel's change trigger; the database owner's login can.", {
            blocksStore: codeOf(err) !== INSUFFICIENT_PRIVILEGE,
          });
        }
        throw err;
      }
      return {};
    },
    stop: async () => {
      await this.pool.query(`DROP TRIGGER IF EXISTS satchel_wake ON ${this.s}.records; DROP FUNCTION IF EXISTS ${this.s}.satchel_wake();`);
    },
  };

  private async hasPgNet(): Promise<boolean> {
    const { rows } = await this.pool.query(
      `SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'net' AND p.proname = 'http_post' LIMIT 1`,
    );
    return rows.length > 0;
  }

  async init(): Promise<void> {
    await this.pool.query(`
      CREATE SCHEMA IF NOT EXISTS ${this.s};
      CREATE TABLE IF NOT EXISTS ${this.s}.manifest (
        id int PRIMARY KEY DEFAULT 1 CHECK (id = 1),
        data jsonb NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ${this.s}.records (
        id text PRIMARY KEY,
        type text NOT NULL,
        version int NOT NULL,
        updated_at timestamptz NOT NULL,
        data jsonb NOT NULL
      );
      CREATE INDEX IF NOT EXISTS records_type_idx ON ${this.s}.records (type);
      CREATE INDEX IF NOT EXISTS records_message_to_idx ON ${this.s}.records ((data->>'to'))
        WHERE type = 'message';
      CREATE TABLE IF NOT EXISTS ${this.s}.log (
        seq bigserial PRIMARY KEY,
        at timestamptz NOT NULL,
        idempotency_key text NOT NULL UNIQUE,
        record_id text NOT NULL,
        action text NOT NULL,
        event jsonb NOT NULL
      );
      CREATE INDEX IF NOT EXISTS log_record_idx ON ${this.s}.log (record_id);
      CREATE INDEX IF NOT EXISTS log_action_idx ON ${this.s}.log (action);
    `);
    // Stores created before recall existed gain the column here. CREATE TABLE
    // above is unchanged so an existing database is not recreated.
    await this.ensureSearchColumn();
  }

  /**
   * Full-text search over the stored tsvector. A store that doesn't have the
   * column yet (moved to Postgres before recall existed) gets it on the first
   * lookup, when this login can alter the table. A shared-space member login
   * can't, and falls back to a keyword match over the rows it can already read.
   */
  async search(query: string, opts: SearchOptions): Promise<SearchHit[]> {
    try {
      return await this.searchFullText(query, opts);
    } catch (err) {
      if (codeOf(err) !== UNDEFINED_COLUMN) throw err;
      try {
        await this.ensureSearchColumn();
      } catch (ddl) {
        if (codeOf(ddl) !== INSUFFICIENT_PRIVILEGE) throw ddl;
        return keywordSearch(await this.list(), query, opts);
      }
      return this.searchFullText(query, opts);
    }
  }

  async getManifest(): Promise<Manifest | null> {
    const { rows } = await this.pool.query(`SELECT data FROM ${this.s}.manifest WHERE id = 1`);
    return rows[0]?.data ?? null;
  }

  async setManifest(manifest: Manifest): Promise<void> {
    const existing = await this.getManifest();
    if (existing && manifest.manifestVersion !== undefined) {
      const next: Manifest = { ...manifest, manifestVersion: manifest.manifestVersion + 1 };
      const res = await this.pool.query(
        `UPDATE ${this.s}.manifest SET data = $1
         WHERE id = 1 AND COALESCE((data->>'manifestVersion')::int, 0) = $2`,
        [next, manifest.manifestVersion],
      );
      if (res.rowCount !== 1) throw new VersionConflictError("manifest", manifest.manifestVersion, null);
      return;
    }
    const next: Manifest = { ...manifest, manifestVersion: existing ? (existing.manifestVersion ?? 0) + 1 : (manifest.manifestVersion ?? 1) };
    await this.pool.query(
      `INSERT INTO ${this.s}.manifest (id, data) VALUES (1, $1)
       ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data`,
      [next],
    );
  }

  async list(type?: RecordType): Promise<ContextRecord[]> {
    const { rows } = type
      ? await this.pool.query(`SELECT data FROM ${this.s}.records WHERE type = $1 ORDER BY id`, [type])
      : await this.pool.query(`SELECT data FROM ${this.s}.records ORDER BY id`);
    return rows.map((r) => r.data);
  }

  async get(id: string): Promise<ContextRecord | null> {
    const { rows } = await this.pool.query(`SELECT data FROM ${this.s}.records WHERE id = $1`, [id]);
    return rows[0]?.data ?? null;
  }

  async put(record: ContextRecord, ifVersion: number, event: LogEvent): Promise<PutResult> {
    const { replayed } = await this.apply([{ record, ifVersion, event }]);
    if (!replayed) return { record, replayed: false };
    return { record: (await this.get(record.id)) ?? record, replayed: true };
  }

  async apply(writes: RecordWrite[]): Promise<{ replayed: boolean }> {
    if (!writes.length) return { replayed: false };
    const primary = writes[0].event.idempotencyKey;
    return this.tx(
      async (c) => {
        if (await this.seen(c, primary)) return { replayed: true };
        for (const w of writes) {
          const current = await this.getWith(c, w.record.id);
          if ((current?.version ?? 0) !== w.ifVersion || (current && current.type !== w.record.type)) {
            throw new VersionConflictError(w.record.id, w.ifVersion, current);
          }
          const res =
            w.ifVersion === 0
              ? await c.query(
                  `INSERT INTO ${this.s}.records (id, type, version, updated_at, data)
                   VALUES ($1, $2, $3, $4, $5) ON CONFLICT (id) DO NOTHING`,
                  [w.record.id, w.record.type, w.record.version, w.record.updatedAt, w.record],
                )
              : await c.query(
                  `UPDATE ${this.s}.records SET version = $3, updated_at = $4, data = $5
                   WHERE id = $1 AND type = $2 AND version = $6`,
                  [w.record.id, w.record.type, w.record.version, w.record.updatedAt, w.record, w.ifVersion],
                );
          if (res.rowCount !== 1) {
            throw new VersionConflictError(w.record.id, w.ifVersion, await this.getWith(c, w.record.id));
          }
          await this.insertLog(c, w.event);
        }
        return { replayed: false };
      },
      primary,
      async () => ({ replayed: true }),
    );
  }

  async remove(id: string, ifVersion: number, event: LogEvent): Promise<{ replayed: boolean }> {
    return this.tx(async (c) => {
      if (await this.seen(c, event.idempotencyKey)) return { replayed: true };
      const res = await c.query(`DELETE FROM ${this.s}.records WHERE id = $1 AND version = $2`, [
        id,
        ifVersion,
      ]);
      if (res.rowCount !== 1) {
        throw new VersionConflictError(id, ifVersion, await this.getWith(c, id));
      }
      await this.insertLog(c, event);
      return { replayed: false };
    }, event.idempotencyKey, async () => ({ replayed: true }));
  }

  async appendLog(event: LogEvent): Promise<void> {
    await this.pool.query(
      `INSERT INTO ${this.s}.log (at, idempotency_key, record_id, action, event)
       VALUES ($1, $2, $3, $4, $5) ON CONFLICT (idempotency_key) DO NOTHING`,
      [event.at, event.idempotencyKey, event.recordId, event.action, event],
    );
  }

  async readLog(filter?: LogFilter): Promise<LogEvent[]> {
    const conds: string[] = [];
    const params: unknown[] = [];
    if (filter?.recordId) {
      params.push(filter.recordId);
      conds.push(`record_id = $${params.length}`);
    }
    if (filter?.action) {
      params.push(filter.action);
      conds.push(`action = $${params.length}`);
    }
    if (filter?.since) {
      params.push(filter.since);
      conds.push(`at >= $${params.length}`);
    }
    const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
    if (filter?.limit) {
      params.push(filter.limit);
      const { rows } = await this.pool.query(
        `SELECT event FROM (
           SELECT seq, event FROM ${this.s}.log ${where} ORDER BY seq DESC LIMIT $${params.length}
         ) sub ORDER BY seq ASC`,
        params,
      );
      return rows.map((r) => r.event);
    }
    const { rows } = await this.pool.query(`SELECT event FROM ${this.s}.log ${where} ORDER BY seq`, params);
    return rows.map((r) => r.event);
  }

  async importAll(records: ContextRecord[], log: LogEvent[]): Promise<void> {
    await this.tx(async (c) => {
      const { rows } = await c.query(`SELECT count(*)::int AS n FROM ${this.s}.records`);
      if (rows[0].n > 0) throw new StoreNotEmptyError(this.kind);
      for (const r of records) {
        await c.query(
          `INSERT INTO ${this.s}.records (id, type, version, updated_at, data) VALUES ($1, $2, $3, $4, $5)`,
          [r.id, r.type, r.version, r.updatedAt, r],
        );
      }
      for (const e of log) await this.insertLog(c, e);
    });
  }

  async clear(): Promise<void> {
    await this.pool.query(`TRUNCATE ${this.s}.manifest, ${this.s}.records, ${this.s}.log`);
  }

  /** The schema this adapter keeps its tables in. */
  get schema(): string {
    return this.s.slice(1, -1);
  }

  private async tx<T>(
    fn: (c: pg.PoolClient) => Promise<T>,
    idempotencyKey?: string,
    onDuplicateKey?: () => Promise<T>,
  ): Promise<T> {
    const c = await this.pool.connect();
    let destroy = false;
    try {
      await c.query("BEGIN");
      const result = await fn(c);
      await c.query("COMMIT");
      return result;
    } catch (err) {
      await c.query("ROLLBACK").catch(() => {
        destroy = true;
      });
      // Two retries of the same write raced: the other one won, so this is a replay.
      if (
        onDuplicateKey &&
        codeOf(err) === UNIQUE_VIOLATION &&
        idempotencyKey &&
        (await this.seen(this.pool, idempotencyKey))
      ) {
        return onDuplicateKey();
      }
      throw err;
    } finally {
      c.release(destroy);
    }
  }

  private async seen(c: pg.Pool | pg.PoolClient, key: string): Promise<boolean> {
    const { rowCount } = await c.query(`SELECT 1 FROM ${this.s}.log WHERE idempotency_key = $1`, [key]);
    return rowCount === 1;
  }

  private async getWith(c: pg.PoolClient, id: string): Promise<ContextRecord | null> {
    const { rows } = await c.query(`SELECT data FROM ${this.s}.records WHERE id = $1`, [id]);
    return rows[0]?.data ?? null;
  }

  private async ensureSearchColumn(): Promise<void> {
    try {
      await this.pool.query(
        `ALTER TABLE ${this.s}.records ADD COLUMN IF NOT EXISTS search_vector tsvector GENERATED ALWAYS AS (${SEARCH_VECTOR}) STORED`,
      );
    } catch (err) {
      // Two lookups racing to add the column: the other one won.
      if (codeOf(err) !== DUPLICATE_COLUMN) throw err;
    }
    await this.pool.query(`CREATE INDEX IF NOT EXISTS records_search_idx ON ${this.s}.records USING gin (search_vector)`);
  }

  private async searchFullText(query: string, opts: SearchOptions): Promise<SearchHit[]> {
    const types = opts.types?.length ? opts.types.join(",") : null;
    const { rows } = await this.pool.query(
      `SELECT data, ts_rank(search_vector, q)::float8 AS score
       FROM ${this.s}.records, websearch_to_tsquery('english', $1) q
       WHERE search_vector @@ q
         AND ($2::text IS NULL OR type = ANY(string_to_array($2, ',')))
         AND ($3::text IS NULL OR coalesce(data->>'sensitivity', 'normal') IS DISTINCT FROM $3)
         AND coalesce(data->>'supersededBy', '') = ''
         AND coalesce(data->>'forgottenAt', '') = ''
       ORDER BY score DESC, updated_at DESC
       LIMIT $4`,
      [query, types, opts.skipSensitivity ?? null, opts.limit],
    );
    return rows
      .map((row) => ({ record: row.data as ContextRecord, score: Number(row.score) }))
      .filter((hit) => hit.score > 0);
  }

  private async insertLog(c: pg.PoolClient, event: LogEvent): Promise<void> {
    await c.query(
      `INSERT INTO ${this.s}.log (at, idempotency_key, record_id, action, event) VALUES ($1, $2, $3, $4, $5)`,
      [event.at, event.idempotencyKey, event.recordId, event.action, event],
    );
  }
}

const codeOf = (err: unknown) => (err as { code?: string }).code;
