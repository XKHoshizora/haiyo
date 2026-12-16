import { appendFileSync } from "node:fs";
import pg from "pg";
import type { TestProject } from "vitest/node";
import { runMigrations } from "../../src/migrate.ts";
import { baseTestDatabaseUrl, workerDatabaseUrl } from "./env.ts";
import { migrationsFingerprint } from "./migrations.ts";

const nameOf = (url: string): string => decodeURIComponent(new URL(url).pathname.replace(/^\/+/, ""));
const quoted = (name: string): string => `"${name.replace(/"/g, '""')}"`;
const literal = (text: string): string => `'${text.replace(/'/g, "''")}'`;

/** Runs `fn` on a connection to the server's `postgres` database (where databases are made). */
async function onServer<T>(url: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const admin = new URL(url);
  admin.pathname = "/postgres";
  const c = new pg.Client({ connectionString: admin.toString() });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

/** Whether database `name` exists, and the mark it carries (its comment: `migrations <fingerprint>`, or null). */
async function stateOf(c: pg.Client, name: string): Promise<{ exists: boolean; mark: string | null }> {
  const { rows } = await c.query<{ mark: string | null }>("select shobj_description(oid, 'pg_database') as mark from pg_database where datname = $1", [name]);
  return { exists: rows.length > 0, mark: rows[0]?.mark ?? null };
}

/**
 * A database made here, written to the file HAIYO_TEST_MADE names (the shard runner's): the runner drops exactly those, by
 * name, once its run is over. Without it (a plain `vitest run`) they stay, and the next run uses them again.
 */
function made(name: string): void {
  const file = process.env.HAIYO_TEST_MADE;
  if (file) appendFileSync(file, `${name}\n`);
}

/**
 * Set on every test database made or used here (the database's own settings: every connection to it has them, the app's
 * pool, a test's own client and the migrations alike): the mark of the migrations it was migrated from, and no waiting for
 * the disk at a commit (`synchronous_commit = off`). What a commit wrote is visible to every other connection at once either
 * way; only a crash of the Postgres server itself could lose the last commits, which a scratch database does not mind. On a
 * machine whose disk other test runs share, a commit that waits costs 10 to 20 ms, and one that does not about 1 ms.
 */
async function settle(c: pg.Client, name: string, mark: string): Promise<void> {
  await c.query(`alter database ${quoted(name)} set synchronous_commit = off`);
  await c.query(`comment on database ${quoted(name)} is ${literal(mark)}`);
}

/**
 * TEST_DATABASE_URL's database, migrated from the migrations as they are now. One migrated from other files (its mark is
 * another, or it has none but holds a schema) is dropped and made again first: the runner applies a migration once under
 * its name, so an edited migration would otherwise never reach it.
 */
async function baseDatabase(base: string, mark: string): Promise<void> {
  const name = nameOf(base);
  await onServer(base, async (c) => {
    const state = await stateOf(c, name);
    if (state.exists && state.mark === mark) return;
    if (state.exists) {
      // (Never migrated — the runner has just made it — it is used as it is.)
      const schema = new pg.Client({ connectionString: base });
      await schema.connect();
      const migrated = await schema.query<{ yes: boolean }>("select to_regclass('public.pgmigrations') is not null as yes").then((r) => r.rows[0]!.yes).finally(() => schema.end());
      if (!migrated) return;
      await c.query(`drop database ${quoted(name)} with (force)`);
    }
    await c.query(`create database ${quoted(name)}`);
    made(name);
  });
  await runMigrations(base, { quiet: true });
  await onServer(base, (c) => settle(c, name, mark));
}

/**
 * Worker `k`'s database (env.ts `workerDatabaseUrl`): the one an earlier run left when it carries the same mark as
 * TEST_DATABASE_URL's (migrated again, which puts back what a migration test cut short had taken away), else a new copy of
 * TEST_DATABASE_URL's (Postgres copies a database whole in a fraction of the time the migrations take). A copy refused
 * (another session on TEST_DATABASE_URL's database, which a copy needs to itself) is made by the migrations instead.
 */
export async function workerDatabase(base: string, k: number, mark: string): Promise<void> {
  const url = workerDatabaseUrl(base, k);
  const name = nameOf(url);
  await onServer(base, async (c) => {
    const state = await stateOf(c, name);
    if (state.exists && state.mark === mark) return;
    if (state.exists) await c.query(`drop database ${quoted(name)} with (force)`);
    const copied = await c.query(`create database ${quoted(name)} template ${quoted(nameOf(base))}`).then(
      () => true,
      () => false,
    );
    if (!copied) await c.query(`create database ${quoted(name)}`);
    made(name);
  });
  // (A copy is at the newest already: nothing to apply. A kept one or a new empty one is brought there.)
  await runMigrations(url, { quiet: true });
  await onServer(base, (c) => settle(c, name, mark));
}

/**
 * Runs once before the whole suite: TEST_DATABASE_URL's database at the migrations as they are now, then one database per
 * vitest worker (`project.config.maxWorkers` of them; env.ts says why). The role needs to own its test databases and to be
 * allowed to make databases (CREATEDB).
 */
export default async function setup(project: TestProject): Promise<void> {
  const base = baseTestDatabaseUrl();
  const mark = `migrations ${migrationsFingerprint()}`;
  await baseDatabase(base, mark);
  const workers = Math.max(1, project.config.maxWorkers);
  await Promise.all(Array.from({ length: workers }, (_, i) => workerDatabase(base, i + 1, mark)));
}
