import pg from "pg";
import { runMigrations } from "../../src/migrate.ts";
import { testDatabaseUrl } from "./env.ts";
import { lastMigration } from "./migrations.ts";

/**
 * Brings the database at `url` to the newest migration when the last one applied is another (vitest `setupFiles`: before
 * every test file, on its worker's database). A migration test cut short — timed out on a busy machine between taking
 * migrations back and putting them back — leaves its database below the newest; before this, every file after it on the
 * same database failed in turn on what was missing ("column … does not exist"; seen in a whole run, 2026-12-16), so one
 * slow test read as a dozen broken ones. The test cut short still fails, as it should. One look per file; the migrations
 * only when it is behind.
 */
export async function toNewestSchema(url: string): Promise<void> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  let last: string | undefined;
  try {
    last = (await c.query<{ name: string }>("select name from pgmigrations order by id desc limit 1").catch(() => ({ rows: [] }))).rows[0]?.name;
  } finally {
    await c.end();
  }
  if (last !== lastMigration()) await runMigrations(url, { quiet: true });
}

await toNewestSchema(testDatabaseUrl());
