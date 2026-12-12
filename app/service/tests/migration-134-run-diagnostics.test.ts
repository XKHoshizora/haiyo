import { expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { undoAfter } from "./helpers/migrations.ts";

const { db } = useApp({ agentWorker: false });

it("134 leaves a run's record unknown until written and its Down takes only the record away", async () => {
  const url = testDatabaseUrl();
  const name = "134_run_diagnostics";
  const column = async () =>
    (await db.query("select data_type, is_nullable, column_default from information_schema.columns where table_schema = 'public' and table_name = 'agent_runs' and column_name = 'diagnostics'")).rows;
  const shape = [{ data_type: "jsonb", is_nullable: "YES", column_default: null }];
  expect(DOWN_REMOVES[name]).toContain("agent_runs.diagnostics");
  expect(await column()).toEqual(shape);
  try {
    await undoAfter(url, name);
    await undoMigration(url, name, { quiet: true, confirmed: true });
    expect(await column()).toEqual([]);
  } finally {
    await runMigrations(url, { quiet: true });
  }
  expect(await column()).toEqual(shape);
}, 120_000);
