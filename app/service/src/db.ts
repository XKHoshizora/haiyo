import type pg from "pg";
import { wordsPool } from "./words/door.ts";

export type Queryable = Pick<pg.Pool, "query">;

/** A client inside `db.tx(...)`: everything on it runs in the caller's transaction. */
export type Tx = pg.PoolClient;

export interface Db extends Queryable {
  readonly pool: pg.Pool;
  /** Runs `fn` in one transaction; commits on return, rolls back on throw. */
  tx<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export async function tx<T>(pool: pg.Pool, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const result = await fn(client);
    await client.query("commit");
    return result;
  } catch (err) {
    try {
      await client.query("rollback");
    } catch {
      // connection is broken; the original error is the useful one
    }
    throw err;
  } finally {
    client.release();
  }
}

/** Default `statement_timeout` of a pool (`DB_STATEMENT_TIMEOUT_MS`). */
/**
 * Runs `fn` in a read-only transaction on one snapshot, so every part of an answer describes the same moment (sync and
 * catch-up; a whisper's copy: its row, its told replies and its hits).
 */
export function onSnapshot<T>(db: Db, fn: (t: Tx) => Promise<T>): Promise<T> {
  return db.tx(async (t) => {
    await t.query("set transaction isolation level repeatable read, read only");
    return fn(t);
  });
}

/** The tables this process has found there (`tableThere`), and the columns (`columnThere`, as `table.column`). */
const found = new Set<string>();

/**
 * Whether `table` is there, for code that also runs on a schema from before it: a statement that names a missing table fails and aborts
 * its caller's transaction, so this is asked first. Once found, a table is not asked for again in this process — so a service must be
 * started again after a Down took one. (A Down this very process runs, as the tests do, forgets what was found: migrate.ts.)
 */
export async function tableThere(q: Queryable, table: string): Promise<boolean> {
  if (found.has(table)) return true;
  const { rows } = await q.query<{ there: boolean }>("select to_regclass($1) is not null as there", [table]);
  if (rows[0]?.there === true) found.add(table);
  return found.has(table);
}
/** The same of a column, for code that writes it and also runs on a schema from before it. (One that only reads it says `to_jsonb(row) ->> 'column'`.) */
export async function columnThere(q: Queryable, table: string, column: string): Promise<boolean> {
  const name = `${table}.${column}`;
  if (found.has(name)) return true;
  const { rows } = await q.query<{ there: boolean }>(
    "select exists (select 1 from pg_attribute where attrelid = to_regclass($1) and attname = $2 and not attisdropped) as there",
    [table, column],
  );
  if (rows[0]?.there === true) found.add(name);
  return found.has(name);
}
export const forgetTables = (): void => found.clear();

export const DEFAULT_STATEMENT_TIMEOUT_MS = 30_000;
/** Default wait for a pool connection (`DB_ACQUIRE_TIMEOUT_MS`). */
export const DEFAULT_ACQUIRE_TIMEOUT_MS = 10_000;

/**
 * The app's pool of 20 connections: what 200 to 300 people at once keep busy (docs/status/2026-12-23-load.md). Many more make a busy
 * database slower and nobody's answer faster; and during a deploy two pools of these, with the back office's two (admin/auth.ts), stand
 * side by side in the 100 a Postgres allows unless told otherwise. Every connection has `statement_timeout` set, so no statement (lock
 * waits included) runs longer than `statementTimeoutMs`; a transaction may lower it for itself with
 * `set_config(…, true)`. Time between statements does not count: an upload streaming its body, or a sweep
 * deleting a blob inside its transaction, is not cut off by it. Whoever waits longer than `acquireTimeoutMs`
 * for a connection gets an error instead (`isBusy`, errors.ts). Migrations run on their own connection.
 * Postgres compiles no statement here (`jit` off): it compiles one whose estimated cost is high, which takes seconds, and the app's statements
 * read few rows whatever the estimate says — the first read of a page (`/api/sync`) went from 60 ms to several seconds with it on.
 */
export function createDb(
  databaseUrl: string,
  {
    statementTimeoutMs = DEFAULT_STATEMENT_TIMEOUT_MS,
    acquireTimeoutMs = DEFAULT_ACQUIRE_TIMEOUT_MS,
  }: { statementTimeoutMs?: number; acquireTimeoutMs?: number } = {},
): Db {
  const pool = wordsPool({
    connectionString: databaseUrl,
    max: 20,
    statement_timeout: statementTimeoutMs,
    connectionTimeoutMillis: acquireTimeoutMs,
    options: "-c jit=off",
  });
  // An idle client error must not crash the process.
  pool.on("error", () => {});
  return {
    pool,
    query: ((...args: unknown[]) => (pool.query as (...a: unknown[]) => unknown)(...args)) as pg.Pool["query"],
    tx: (fn) => tx(pool, fn),
    close: () => pool.end(),
  };
}
