import { afterAll, describe, expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { lastMigration, migrationBefore, undoAfter } from "./helpers/migrations.ts";

/**
 * Migration 113 (the back office's money, docs/design/2026-12-07-admin-foundation.md §2d, §2g): a factor proof names the one command it
 * is for (`operator_sessions.proof_hash`, whole with its operation id or absent). Through the real runner on this database; whatever
 * happens, the last step puts every migration back.
 */
const { db } = useApp({ agentWorker: false });
const url = testDatabaseUrl();
const sure = { quiet: true, confirmed: true } as const;
const NAME = "113_admin_money";
const BEFORE = migrationBefore(NAME);

afterAll(async () => {
  await runMigrations(url, { quiet: true });
});

const last = async () => (await db.query<{ name: string }>("select name from pgmigrations order by run_on desc, id desc limit 1")).rows[0]!.name;
const column = async (table: string, name: string) =>
  (await db.query("select 1 from information_schema.columns where table_schema = 'public' and table_name = $1 and column_name = $2", [table, name])).rowCount === 1;
const constraint = async (name: string) => (await db.query("select 1 from pg_constraint where conname = $1", [name])).rowCount === 1;

describe("113: the back office's money", () => {
  it("is applied (the last migration or under later ones): a proof's hash is whole with its operation id; its Down is declared", async () => {
    expect(await last()).toBe(lastMigration());
    expect(await column("operator_sessions", "proof_hash")).toBe(true);
    expect(await constraint("operator_sessions_proof_whole")).toBe(true);
    const removes = DOWN_REMOVES[NAME] ?? "";
    expect(removes).toMatch(/proof_hash/);
    expect(removes).toMatch(/must be undone before 112/);
  });

  it("Down drops what Up added; Up again puts it back", async () => {
    try {
      await undoAfter(url, NAME);
      await undoMigration(url, NAME, sure);
      expect(await last()).toBe(BEFORE);
      expect(await column("operator_sessions", "proof_hash")).toBe(false);
      expect(await constraint("operator_sessions_proof_whole")).toBe(false);
      await runMigrations(url, { quiet: true });
      expect(await column("operator_sessions", "proof_hash")).toBe(true);
    } finally {
      await runMigrations(url, { quiet: true });
    }
    expect(await last()).toBe(lastMigration());
  }, 120_000);
});
