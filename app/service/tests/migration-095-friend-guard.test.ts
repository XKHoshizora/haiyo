import { afterAll, describe, expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { signUp } from "./helpers/actors.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { lastMigration, migrationBefore, undoAfter } from "./helpers/migrations.ts";

/**
 * Migration 095 (Agent friends, step A task 3): `friend_judge_usage` — the friends' judge bucket, a count of its own — and the mark of a
 * line's one redraft (`agent_friendships.turn_redraft`, `agent_runs.friend_redraft`). Through the real runner on this database; whatever
 * happens, the last step puts every migration back. The chain around it is read from the folder.
 */
const { app, db } = useApp({ agentWorker: false });
const url = testDatabaseUrl();
const NAME = "095_friend_guard";

afterAll(async () => {
  await runMigrations(url, { quiet: true });
});

const last = async () => (await db.query<{ name: string }>("select name from pgmigrations order by run_on desc, id desc limit 1")).rows[0]!.name;
const hasTable = async () => (await db.query<{ t: string | null }>("select to_regclass('public.friend_judge_usage')::text as t")).rows[0]!.t !== null;
const hasColumn = async (table: string, column: string) =>
  ((await db.query("select 1 from information_schema.columns where table_schema = 'public' and table_name = $1 and column_name = $2", [table, column])).rowCount ?? 0) === 1;

describe("095: the friends' judge bucket and the redraft's mark", () => {
  it("is applied; one row an owner and day, counts never below zero; its Down is declared", async () => {
    expect(await last()).toBe(lastMigration());
    expect(await hasTable()).toBe(true);
    expect([await hasColumn("agent_friendships", "turn_redraft"), await hasColumn("agent_runs", "friend_redraft")]).toEqual([true, true]);
    const a = await signUp(app, "m95_a");
    await db.query("insert into friend_judge_usage (owner_id, day, guard_calls) values ($1, current_date, 2)", [a.id]);
    expect((await db.query("select continue_calls, guard_calls, start_calls from friend_judge_usage where owner_id = $1", [a.id])).rows).toEqual([{ continue_calls: 0, guard_calls: 2, start_calls: 0 }]);
    await expect(db.query("insert into friend_judge_usage (owner_id, day) values ($1, current_date)", [a.id])).rejects.toThrow(/unique|duplicate/);
    await expect(db.query("update friend_judge_usage set start_calls = -1 where owner_id = $1", [a.id])).rejects.toThrow(/check/);
    expect(DOWN_REMOVES[NAME] ?? "").toMatch(/friend_judge_usage/);
  });

  it("Down drops the table and the two columns and nothing else; Up again brings them back empty", async () => {
    try {
      await undoAfter(url, NAME);
      await undoMigration(url, NAME, { quiet: true, confirmed: true });
      expect(await last()).toBe(migrationBefore(NAME));
      expect(await hasTable()).toBe(false);
      expect([await hasColumn("agent_friendships", "turn_redraft"), await hasColumn("agent_runs", "friend_redraft")]).toEqual([false, false]);
      expect(await hasColumn("agent_runs", "friendship_id")).toBe(true);
      await runMigrations(url, { quiet: true });
      expect(await hasTable()).toBe(true);
      expect((await db.query("select 1 from friend_judge_usage")).rowCount).toBe(0);
    } finally {
      await runMigrations(url, { quiet: true });
    }
    expect(await last()).toBe(lastMigration());
  }, 120_000);
});
