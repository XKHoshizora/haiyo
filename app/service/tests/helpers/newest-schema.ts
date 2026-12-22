import pg from "pg";
import { afterAll } from "vitest";
import { testDatabaseUrl } from "./env.ts";
import { migrationNames } from "./migrations.ts";
import { toNewest, watchRefusals } from "./small-role.ts";

/**
 * Brings the database at `url` to the newest migration when what it has applied is not every migration, in order (vitest
 * `setupFiles`: before every test file, on its worker's database). A migration test cut short — timed out on a busy machine between taking
 * migrations back and putting them back — leaves its database below the newest; before this, every file after it on the
 * same database failed in turn on what was missing ("column … does not exist"; seen in a whole run, 2026-12-16), so one
 * slow test read as a dozen broken ones. The test cut short still fails, as it should. One look per file; the migrations
 * only when it is behind.
 */
export async function toNewestSchema(url: string): Promise<void> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  let applied: string[] = [];
  try {
    applied = (await c.query<{ name: string }>("select name from pgmigrations order by id").catch(() => ({ rows: [] as { name: string }[] }))).rows.map((r) => r.name);
  } finally {
    await c.end();
  }
  if (applied.join("\n") !== migrationNames().join("\n")) await toNewest(url);
}

watchRefusals(afterAll);

await toNewestSchema(testDatabaseUrl());
