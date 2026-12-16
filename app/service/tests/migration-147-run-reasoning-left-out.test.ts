import { expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { signUp } from "./helpers/actors.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { undoAfter } from "./helpers/migrations.ts";

const { app, db } = useApp({ agentWorker: false });
const migration = "147_run_reasoning_left_out";

it("a run says whether its reply was made without its level; Down forgets that and keeps the level asked for", async () => {
  const url = testDatabaseUrl();
  expect(DOWN_REMOVES[migration]).toContain("level asked for again");
  const owner = await signUp(app, "left147");
  const { rows } = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, owner_id, status, started_at, caller_id, lane, source, model, charge_to, reasoning)
     values ('memory', $1, 'running', now(), $1, 'own', 'site', 'fast', 'memory', 'high') returning id`,
    [owner.id],
  );
  const id = rows[0]!.id;
  const read = async () => (await db.query("select * from agent_runs where id = $1", [id])).rows[0];
  expect(await read()).toMatchObject({ reasoning: "high", reasoning_left_out: false });
  await db.query("update agent_runs set reasoning_left_out = true where id = $1", [id]);
  try {
    await undoAfter(url, migration);
    await undoMigration(url, migration, { quiet: true, confirmed: true });
    const before = await read();
    expect(before.reasoning).toBe("high");
    expect(before).not.toHaveProperty("reasoning_left_out");
  } finally {
    await runMigrations(url, { quiet: true });
  }
  expect(await read()).toMatchObject({ reasoning: "high", reasoning_left_out: false });
  await db.query("update agent_runs set status = 'cancelled', finished_at = now() where id = $1", [id]);
}, 120_000);
