import { afterAll, describe, expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { getNotificationDetail } from "../src/push/detail.ts";
import { api, signUp } from "./helpers/actors.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { lastMigration, migrationBefore, undoAfter } from "./helpers/migrations.ts";

/**
 * Migration 088 (what a notification shows: the owner's choice, 2026-12-07): `accounts.notification_detail`, one of `full` (the
 * default), `sender`, `none`. Every account that exists when it runs reads `full`; its Down drops the column. Through the real runner on
 * this database; whatever happens, the last step puts every migration back.
 */
const { app, db } = useApp({ agentWorker: false });
const url = testDatabaseUrl();
const sure = { quiet: true, confirmed: true } as const;
const NAME = "088_notification_detail";
const BEFORE = migrationBefore(NAME);

afterAll(async () => {
  await runMigrations(url, { quiet: true });
});

const last = async () => (await db.query<{ name: string }>("select name from pgmigrations order by run_on desc, id desc limit 1")).rows[0]!.name;
const hasColumn = async () =>
  (await db.query("select 1 from information_schema.columns where table_schema = 'public' and table_name = 'accounts' and column_name = 'notification_detail'")).rowCount === 1;

describe("088: what a notification shows", () => {
  it("is applied (the last migration or under later ones); the column says full by default and holds only the three values; its Down is declared", async () => {
    expect(await last()).toBe(lastMigration());
    expect(await hasColumn()).toBe(true);
    const a = await signUp(app, "m88_new");
    await db.query("insert into accounts (principal_id) values ($1) on conflict do nothing", [a.id]);
    expect((await db.query("select notification_detail from accounts where principal_id = $1", [a.id])).rows).toEqual([{ notification_detail: "full" }]);
    for (const v of ["sender", "none", "full"]) await db.query("update accounts set notification_detail = $2 where principal_id = $1", [a.id, v]);
    await expect(db.query("update accounts set notification_detail = 'all' where principal_id = $1", [a.id])).rejects.toThrow(/check/);
    await expect(db.query("update accounts set notification_detail = null where principal_id = $1", [a.id])).rejects.toThrow(/null/);
    const removes = DOWN_REMOVES[NAME] ?? "";
    expect(removes).toMatch(/notification_detail/);
    expect(removes).toMatch(/must be undone before 087/);
  });

  it("an account that existed before 088 reads full after it (with a settings row or none); Down drops the column and nothing else; Up again gives the same", async () => {
    const withRow = await signUp(app, "m88_row");
    const withoutRow = await signUp(app, "m88_norow");
    try {
      await undoAfter(url, NAME);
      await undoMigration(url, NAME, sure);
      expect(await last()).toBe(BEFORE);
      expect(await hasColumn()).toBe(false);
      // This code on that schema (the window before the older code starts, and the older migrations' tests): GET /api/me still answers,
      // and says `none` — what every push then says (the setting cannot be read: the generic text, never `full`; NOTIF fix round 1, F).
      expect((await api(app, withRow, "GET", "/api/me")).json).toMatchObject({ id: withRow.id, notificationDetail: "none" });
      await expect(getNotificationDetail(db, withRow.id)).rejects.toMatchObject({ code: "42703" });
      // Before 088: one has a settings row (a memory setting chosen), the other none.
      await db.query("insert into accounts (principal_id, new_notes) values ($1, 'vault') on conflict (principal_id) do update set new_notes = 'vault'", [withRow.id]);
      await db.query("delete from accounts where principal_id = $1", [withoutRow.id]);
      await runMigrations(url, { quiet: true });
      expect(await last()).toBe(lastMigration());
      expect(await hasColumn()).toBe(true);
      expect((await db.query("select new_notes, notification_detail from accounts where principal_id = $1", [withRow.id])).rows).toEqual([{ new_notes: "vault", notification_detail: "full" }]);
      expect(await getNotificationDetail(db, withoutRow.id)).toBe("full");
      expect((await api(app, withRow, "GET", "/api/me")).json.notificationDetail).toBe("full");
      expect((await api(app, withoutRow, "GET", "/api/me")).json.notificationDetail).toBe("full");
      // A choice made is what Down drops; the other settings stay.
      expect((await api(app, withRow, "PATCH", "/api/me", { notificationDetail: "none" })).status).toBe(200);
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
