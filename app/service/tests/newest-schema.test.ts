import pg from "pg";
import { describe, expect, it } from "vitest";
import { testDatabaseUrl } from "./helpers/env.ts";
import { lastMigration, migrationBefore, undoAfter } from "./helpers/migrations.ts";
import { toNewestSchema } from "./helpers/newest-schema.ts";

const lastApplied = async (url: string): Promise<string> => {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    return (await c.query<{ name: string }>("select name from pgmigrations order by id desc limit 1")).rows[0]!.name;
  } finally {
    await c.end();
  }
};

describe("each test file starts on the newest schema (tests/helpers/newest-schema.ts)", () => {
  it("a database a migration test left below the newest migration is brought back to it; one at the newest is left as it is", async () => {
    const url = testDatabaseUrl();
    const newest = lastMigration();
    await undoAfter(url, migrationBefore(newest));
    expect(await lastApplied(url)).toBe(migrationBefore(newest));
    await toNewestSchema(url);
    expect(await lastApplied(url)).toBe(newest);
    await toNewestSchema(url);
    expect(await lastApplied(url)).toBe(newest);
  }, 120_000);
});
