import { afterAll, describe, expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { lastMigration, migrationBefore, undoAfter } from "./helpers/migrations.ts";

/**
 * Migration 113 (the operator's fresh accounting day, run once: `accounting:fresh-day`): `accounting_fresh_days`, one row a run keyed by
 * the accounting date it started afresh, with the zone it ran under. Its Down drops the table. Through the real runner on this database;
 * whatever happens the last step puts every migration back.
 */
const { db } = useApp({ agentWorker: false });
const url = testDatabaseUrl();
const sure = { quiet: true, confirmed: true } as const;
const NAME = "113_accounting_fresh_days";
const BEFORE = migrationBefore(NAME);

afterAll(async () => {
  await runMigrations(url, { quiet: true });
});

const last = async () => (await db.query<{ name: string }>("select name from pgmigrations order by run_on desc, id desc limit 1")).rows[0]!.name;
const table = async () => (await db.query("select 1 from information_schema.tables where table_schema = 'public' and table_name = 'accounting_fresh_days'")).rowCount === 1;

describe("113: the fresh accounting day's mark", () => {
  it("is applied (the last migration or under later ones): one row an accounting date, with a real zone and a count; its Down is declared", async () => {
    expect(await last()).toBe(lastMigration());
    await db.query("insert into accounting_fresh_days (day, time_zone) values ('2026-12-08', 'UTC')");
    await expect(db.query("insert into accounting_fresh_days (day, time_zone) values ('2026-12-08', 'Asia/Tokyo')")).rejects.toThrow(/accounting_fresh_days_pkey/);
    await expect(db.query("insert into accounting_fresh_days (day, time_zone) values ('2026-12-09', '')")).rejects.toThrow(/check|violates/);
    await expect(db.query("insert into accounting_fresh_days (day, time_zone, removed) values ('2026-12-09', 'UTC', -1)")).rejects.toThrow(/check|violates/);
    expect((await db.query("select removed, ran_at is not null as stamped from accounting_fresh_days")).rows).toEqual([{ removed: 0, stamped: true }]);
    expect(DOWN_REMOVES[NAME] ?? "").toMatch(/accounting_fresh_days/);
  });

  it("Down drops the table (the marks are lost); Up puts it back", async () => {
    await db.query("insert into accounting_fresh_days (day, time_zone) values ('2026-12-08', 'UTC')");
    try {
      await undoAfter(url, NAME);
      await undoMigration(url, NAME, sure);
      expect(await last()).toBe(BEFORE);
      expect(await table()).toBe(false);
      await runMigrations(url, { quiet: true });
      expect(await last()).toBe(lastMigration());
      expect(await table()).toBe(true);
      expect((await db.query("select count(*)::int as n from accounting_fresh_days")).rows[0].n).toBe(0);
    } finally {
      await runMigrations(url, { quiet: true });
    }
  });
});
