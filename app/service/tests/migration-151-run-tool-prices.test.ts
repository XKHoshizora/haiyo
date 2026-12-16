import { afterAll, describe, expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { signUp } from "./helpers/actors.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { lastMigration, migrationBefore, undoAfter } from "./helpers/migrations.ts";

/**
 * Migration 151 (每日额度, docs/design/2026-12-16-free-allowance.md §4): `agent_runs.search_price_micro`, `picture_price_micro` and
 * `free_daily_micro`, the prices of a web search and of a picture a reply was admitted at and the free allowance of its day (null: admitted
 * before, or pictures not priced), never below 0. Its Down drops the three and nothing else. Through the real runner on this database; whatever happens the last step puts every migration back.
 */
const { app, db } = useApp({ agentWorker: false });
const url = testDatabaseUrl();
const NAME = "151_run_tool_prices";
const BEFORE = migrationBefore(NAME);

afterAll(async () => {
  await runMigrations(url, { quiet: true });
});

const last = async () => (await db.query<{ name: string }>("select name from pgmigrations order by run_on desc, id desc limit 1")).rows[0]!.name;
const columns = async () =>
  (await db.query<{ c: string }>("select column_name as c from information_schema.columns where table_name = 'agent_runs' and column_name in ('search_price_micro', 'picture_price_micro', 'free_daily_micro') order by 1")).rows.map((r) => r.c);
/** A persona draft's run of `owner`, running, with these two prices. */
const run = (owner: string, search: number | null, picture: number | null, allowance: number | null = null) =>
  db.query("insert into agent_runs (purpose, owner_id, status, started_at, search_price_micro, picture_price_micro, free_daily_micro) values ('draft', $1, 'running', now(), $2, $3, $4)", [owner, search, picture, allowance]);

describe("151: the prices of a search and a picture a reply was admitted at", () => {
  it("is applied (the last migration or under later ones): three columns, each null or 0 or more; its Down is declared", async () => {
    expect(await last()).toBe(lastMigration());
    expect(await columns()).toEqual(["free_daily_micro", "picture_price_micro", "search_price_micro"]);
    const owner = (await signUp(app, "m151owner")).id;
    await run(owner, 13_000_000, null);
    await run(owner, null, null);
    await run(owner, 0, 0);
    await expect(run(owner, -1, null)).rejects.toThrow(/search_price_micro/);
    await expect(run(owner, null, -1)).rejects.toThrow(/picture_price_micro/);
    await run(owner, null, null, 200_000_000);
    await expect(run(owner, null, null, -1)).rejects.toThrow(/free_daily_micro/);
    expect(DOWN_REMOVES[NAME] ?? "").toMatch(/search_price_micro/);
  });

  it("Down drops the three columns and nothing else; Up brings them back", async () => {
    const owner = (await signUp(app, "m151down")).id;
    await run(owner, 7_000_000, 25_000_000);
    try {
      await undoAfter(url, NAME);
      await undoMigration(url, NAME, { quiet: true, confirmed: true });
      expect(await last()).toBe(BEFORE);
      expect(await columns()).toEqual([]);
      expect((await db.query("select 1 from agent_runs where owner_id = $1", [owner])).rowCount).toBe(1);
      await runMigrations(url, { quiet: true });
      expect(await last()).toBe(lastMigration());
      expect(await columns()).toEqual(["free_daily_micro", "picture_price_micro", "search_price_micro"]);
    } finally {
      await runMigrations(url, { quiet: true });
    }
  });
});
