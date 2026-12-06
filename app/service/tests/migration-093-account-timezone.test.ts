import { afterAll, describe, expect, it } from "vitest";
import { personZone, TIME_ZONE_HEADER } from "../src/accounts/zone.ts";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { signUp } from "./helpers/actors.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { lastMigration, migrationBefore, undoAfter } from "./helpers/migrations.ts";

/**
 * Migration 093 (a person's time zone, task TZ): `accounts.time_zone`, null (not known: UTC is read) until the person's client says one.
 * Every account that exists when it runs reads UTC; its Down drops the column. Through the real runner on this database; whatever happens,
 * the last step puts every migration back.
 */
const { app, db } = useApp({ agentWorker: false });
const url = testDatabaseUrl();
const sure = { quiet: true, confirmed: true } as const;
const NAME = "093_account_timezone";
const BEFORE = migrationBefore(NAME);

afterAll(async () => {
  await runMigrations(url, { quiet: true });
});

const last = async () => (await db.query<{ name: string }>("select name from pgmigrations order by run_on desc, id desc limit 1")).rows[0]!.name;
const hasColumn = async () =>
  (await db.query("select 1 from information_schema.columns where table_schema = 'public' and table_name = 'accounts' and column_name = 'time_zone'")).rowCount === 1;
const me = (cookie: string, zone?: string) => app.inject({ method: "GET", url: "/api/me", headers: { cookie, ...(zone ? { [TIME_ZONE_HEADER]: zone } : {}) } });

describe("093: a person's time zone", () => {
  it("is applied (the last migration or under later ones); the column is null by default, holds at most 64 characters; its Down is declared", async () => {
    expect(await last()).toBe(lastMigration());
    expect(await hasColumn()).toBe(true);
    const a = await signUp(app, "m93_new");
    await db.query("insert into accounts (principal_id) values ($1) on conflict do nothing", [a.id]);
    expect((await db.query("select time_zone from accounts where principal_id = $1", [a.id])).rows).toEqual([{ time_zone: null }]);
    await db.query("update accounts set time_zone = 'Asia/Tokyo' where principal_id = $1", [a.id]);
    await expect(db.query("update accounts set time_zone = $2 where principal_id = $1", [a.id, "x".repeat(65)])).rejects.toThrow(/check/);
    await expect(db.query("update accounts set time_zone = '' where principal_id = $1", [a.id])).rejects.toThrow(/check/);
    const removes = DOWN_REMOVES[NAME] ?? "";
    expect(removes).toMatch(/time_zone/);
    expect(removes).toMatch(/UTC/);
  });

  it("an account that existed before 093 reads UTC after it; Down drops the column and nothing else; this code on the older schema still answers /api/me and reads UTC", async () => {
    const withRow = await signUp(app, "m93_row");
    try {
      await undoAfter(url, NAME);
      await undoMigration(url, NAME, sure);
      expect(await last()).toBe(BEFORE);
      expect(await hasColumn()).toBe(false);
      // This code on that schema (the window before the older code starts, and the older migrations' tests): the zone is read as UTC and
      // a carried one is not stored, and /api/me answers as ever.
      expect((await me(withRow.cookie, "Asia/Tokyo")).statusCode).toBe(200);
      expect(await personZone(db, withRow.id)).toBe("UTC");
      await db.query("insert into accounts (principal_id, new_notes) values ($1, 'vault') on conflict (principal_id) do update set new_notes = 'vault'", [withRow.id]);
      await runMigrations(url, { quiet: true });
      expect(await last()).toBe(lastMigration());
      expect((await db.query("select new_notes, time_zone from accounts where principal_id = $1", [withRow.id])).rows).toEqual([{ new_notes: "vault", time_zone: null }]);
      expect(await personZone(db, withRow.id)).toBe("UTC");
      expect((await me(withRow.cookie, "Asia/Tokyo")).statusCode).toBe(200);
      expect(await personZone(db, withRow.id)).toBe("Asia/Tokyo");
      await undoAfter(url, NAME);
      await undoMigration(url, NAME, sure);
      expect(await hasColumn()).toBe(false);
      expect((await db.query("select new_notes from accounts where principal_id = $1", [withRow.id])).rows).toEqual([{ new_notes: "vault" }]);
    } finally {
      await runMigrations(url, { quiet: true });
    }
    expect(await last()).toBe(lastMigration());
  }, 120_000);
});
