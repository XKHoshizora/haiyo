import { expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { undoAfter } from "./helpers/migrations.ts";

const { db } = useApp({ agentWorker: false });
const migration = "166_site_run_alerts";

it("the alert index starts with finished_at and can be dropped and rebuilt", async () => {
  const url = testDatabaseUrl();
  const index = async () => (await db.query<{ indexdef: string }>(
    "select indexdef from pg_indexes where tablename = 'agent_runs' and indexname = 'agent_runs_site_finished_at'",
  )).rows[0]?.indexdef;
  expect(await index()).toContain("btree (finished_at)");
  expect(DOWN_REMOVES[migration]).toContain("agent_runs_site_finished_at");
  try {
    await undoAfter(url, migration);
    await undoMigration(url, migration, { quiet: true, confirmed: true });
    expect(await index()).toBeUndefined();
  } finally {
    await runMigrations(url, { quiet: true });
  }
  expect(await index()).toContain("btree (finished_at)");
}, 120_000);
