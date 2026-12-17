import { expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { migrationBefore, undoAfter } from "./helpers/migrations.ts";
import { ADMIN_ENV, clearOperators, enrolledOwner } from "./helpers/operators.ts";

const { app, db } = useApp({ env: ADMIN_ENV, agentWorker: false });
const url = testDatabaseUrl();
const name = "163_admin_session";
const columns = async () => (await db.query(
  `select column_name, is_nullable from information_schema.columns
    where table_schema = 'public' and table_name = 'operator_sessions' and column_name in ('proof_operation_id', 'proof_hash')
    order by column_name`,
)).rows;

it("163 retires both bindings, keeps the session clocks and restores only empty nullable fields on rollback", async () => {
  expect(migrationBefore(name)).toBe("162_group_polls");
  expect(DOWN_REMOVES[name]).toMatch(/must be undone before 162/);
  await clearOperators(db);
  const owner = await enrolledOwner(app, db);
  const clocks = async () => (await db.query("select login_at, activity_at, factor_at from operator_sessions where operator_id = $1", [owner.operatorId])).rows;
  const before = await clocks();
  expect(before).toHaveLength(1);
  try {
    await undoAfter(url, name);
    expect(await columns()).toEqual([]);
    await undoMigration(url, name, { quiet: true, confirmed: true });
    expect(await columns()).toEqual([
      { column_name: "proof_hash", is_nullable: "YES" },
      { column_name: "proof_operation_id", is_nullable: "YES" },
    ]);
    expect((await db.query("select proof_hash, proof_operation_id from operator_sessions")).rows).toEqual([{ proof_hash: null, proof_operation_id: null }]);
    await expect(db.query("update operator_sessions set proof_operation_id = gen_random_uuid()")).rejects.toMatchObject({ code: "23514" });
    await db.query("update operator_sessions set proof_operation_id = gen_random_uuid(), proof_hash = repeat('a', 64)");
    await expect(db.query("update operator_sessions set proof_hash = 'invalid'")).rejects.toMatchObject({ code: "23514" });
    await expect(db.query("update operator_sessions set factor_at = null, enrolment_only = true")).rejects.toMatchObject({ code: "23514" });
    await runMigrations(url, { quiet: true });
    expect(await columns()).toEqual([]);
    expect(await clocks()).toEqual(before);
  } finally {
    await runMigrations(url, { quiet: true });
    await clearOperators(db);
  }
}, 120_000);
