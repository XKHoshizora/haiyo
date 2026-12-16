import pg from "pg";
import type { TestProject } from "vitest/node";
import { runMigrations } from "../../src/migrate.ts";
import { baseTestDatabaseUrl, workerDatabaseUrl } from "./env.ts";

const nameOf = (url: string): string => decodeURIComponent(new URL(url).pathname.replace(/^\/+/, ""));
const quoted = (name: string): string => `"${name.replace(/"/g, '""')}"`;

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

/**
 * A test database does not wait for the disk at each commit (`synchronous_commit = off`, set on the database: every
 * connection to it, the app's pool, a test's own client and the migrations alike). What a commit wrote is visible to every
 * other connection at once either way; only a crash of the Postgres server itself could lose the last commits, which a
 * scratch database does not mind. On a machine whose disk other test runs share, a commit that waits costs 10 to 20 ms
 * and one that does not about 1 ms. A role that may not change the database (not its owner) leaves it as it is.
 */
async function noWaitForDisk(c: pg.Client, name: string): Promise<void> {
  await c.query(`alter database ${quoted(name)} set synchronous_commit = off`).catch(() => {});
}

/**
 * Worker `k`'s database (env.ts `workerDatabaseUrl`) as the run needs it: a copy of TEST_DATABASE_URL's when there is none
 * (Postgres copies a database whole in a fraction of the time the migrations take), else the one an earlier run left,
 * migrated as TEST_DATABASE_URL's was. A copy refused (another session on TEST_DATABASE_URL's database, which a copy needs
 * to itself) is made by the migrations instead.
 */
async function workerDatabase(base: string, k: number): Promise<void> {
  const url = workerDatabaseUrl(base, k);
  const name = nameOf(url);
  const made = await onServer(base, async (c) => {
    const there = (await c.query("select 1 from pg_database where datname = $1", [name])).rowCount !== 0;
    if (!there) {
      const copied = await c.query(`create database ${quoted(name)} template ${quoted(nameOf(base))}`).then(
        () => true,
        () => false,
      );
      if (!copied) await c.query(`create database ${quoted(name)}`);
      await noWaitForDisk(c, name);
      return copied;
    }
    await noWaitForDisk(c, name);
    return false;
  });
  if (!made) await runMigrations(url, { quiet: true });
}

/**
 * Runs once before the whole suite: migrates TEST_DATABASE_URL, then readies one database per vitest worker
 * (`project.config.maxWorkers` of them; env.ts says why). Nothing is dropped here: the next run uses them again, and the
 * shard runner (scripts/dev/shard-tests.mjs) drops the ones it made once its run is over.
 */
export default async function setup(project: TestProject): Promise<void> {
  const base = baseTestDatabaseUrl();
  await onServer(base, (c) => noWaitForDisk(c, nameOf(base)));
  await runMigrations(base, { quiet: true });
  const workers = Math.max(1, project.config.maxWorkers);
  await Promise.all(Array.from({ length: workers }, (_, i) => workerDatabase(base, i + 1)));
}
