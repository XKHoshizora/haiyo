import { afterAll, describe, expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { lastMigration, migrationBefore, undoAfter } from "./helpers/migrations.ts";
import { clearOperators } from "./helpers/operators.ts";

/**
 * Migration 115 (the back office's money, docs/design/2026-12-07-admin-foundation.md §2d, §2g): a factor proof names the one command it
 * is for (`operator_sessions.proof_hash`, whole with its operation id or absent). Through the real runner on this database; whatever
 * happens, the last step puts every migration back.
 */
const { db } = useApp({ agentWorker: false });
const url = testDatabaseUrl();
const sure = { quiet: true, confirmed: true } as const;
const NAME = "115_admin_money";
const BEFORE = migrationBefore(NAME);

afterAll(async () => {
  await runMigrations(url, { quiet: true });
});

const last = async () => (await db.query<{ name: string }>("select name from pgmigrations order by run_on desc, id desc limit 1")).rows[0]!.name;
const column = async (table: string, name: string) =>
  (await db.query("select 1 from information_schema.columns where table_schema = 'public' and table_name = $1 and column_name = $2", [table, name])).rowCount === 1;
const constraint = async (name: string) => (await db.query("select 1 from pg_constraint where conname = $1", [name])).rowCount === 1;

describe("115: the back office's money", () => {
  it("declares what its Down removes", async () => {
    expect(await last()).toBe(lastMigration());
    const removes = DOWN_REMOVES[NAME] ?? "";
    expect(removes).toMatch(/proof_hash/);
    expect(removes).toMatch(/must be undone before 114/);
  });

  it("Down forgets pending proofs and the session survives the upgrade to the latest schema", async () => {
    try {
      await undoAfter(url, NAME);
      expect(await column("operator_sessions", "proof_hash")).toBe(true);
      expect(await constraint("operator_sessions_proof_whole")).toBe(true);
      await clearOperators(db);
      await db.query(`insert into operator_auth."user" (id, name, email, "emailVerified") values ('m115_login', 'm115', 'm115@example.test', true)`);
      await db.query(`insert into operator_auth.session (id, "expiresAt", token, "updatedAt", "userId") values ('m115_session', now() + interval '1 hour', 'm115_token', now(), 'm115_login')`);
      const operator = (await db.query<{ id: string }>("insert into operators (login_id, name, role) values ('m115_login', 'm115', 'owner') returning id")).rows[0]!.id;
      await db.query(
        "insert into operator_sessions (session_id, operator_id, login_at, activity_at, factor_at, proof_operation_id, proof_hash, enrolment_only) values ('m115_session', $1, now(), now(), now(), gen_random_uuid(), $2, false)",
        [operator, "a".repeat(64)],
      );
      await undoMigration(url, NAME, sure);
      expect(await last()).toBe(BEFORE);
      expect(await column("operator_sessions", "proof_hash")).toBe(false);
      expect(await constraint("operator_sessions_proof_whole")).toBe(false);
      expect((await db.query("select proof_operation_id, factor_at is not null as factor from operator_sessions where session_id = 'm115_session'")).rows).toEqual([{ proof_operation_id: null, factor: true }]);
      await runMigrations(url, { quiet: true });
      // 165 removes the pair again. The session and its factor clock survive both migrations.
      expect((await db.query("select 1 from operator_sessions where session_id = 'm115_session' and factor_at is not null")).rowCount).toBe(1);
    } finally {
      await runMigrations(url, { quiet: true });
      await clearOperators(db);
    }
    expect(await last()).toBe(lastMigration());
  }, 120_000);
});
