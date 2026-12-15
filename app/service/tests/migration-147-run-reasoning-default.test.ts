import { expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { signUp } from "./helpers/actors.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { undoAfter } from "./helpers/migrations.ts";

const { app, db } = useApp({ agentWorker: false });
const migration = "147_run_reasoning_default";

it("a run may record that its reply was made at the model's own default; Down leaves such a run without a level and refuses the value again", async () => {
  const url = testDatabaseUrl();
  expect(DOWN_REMOVES[migration]).toContain("no line under them");
  const owner = await signUp(app, "dflt147");
  const run = async (reasoning: string) =>
    (await db.query<{ id: string }>(
      `insert into agent_runs (purpose, owner_id, status, started_at, caller_id, lane, source, model, charge_to, reasoning)
       values ('memory', $1, 'running', now(), $1, 'own', 'site', 'fast', 'memory', $2) returning id`,
      [owner.id, reasoning],
    )).rows[0]!.id;
  const left = await run("default");
  const sent = await run("high");
  const level = async (id: string) => (await db.query<{ reasoning: string | null }>("select reasoning from agent_runs where id = $1", [id])).rows[0]!.reasoning;
  try {
    await undoAfter(url, migration);
    await undoMigration(url, migration, { quiet: true, confirmed: true });
    expect([await level(left), await level(sent)]).toEqual([null, "high"]);
    await expect(run("default")).rejects.toMatchObject({ code: "23514" });
  } finally {
    await runMigrations(url, { quiet: true });
  }
  expect(await level(await run("default"))).toBe("default");
  await db.query("update agent_runs set status = 'cancelled', finished_at = now() where owner_id = $1", [owner.id]);
}, 120_000);
