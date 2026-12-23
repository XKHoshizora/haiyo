import { afterAll, expect, it } from "vitest";
import { readRatio } from "../src/metering/tokens.ts";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { signUp } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { undoAfter } from "./helpers/migrations.ts";

/** Migration 176: a ratio learned before it knows at once how its count grows, from the last replies whose usage is kept. */
const { app, db } = useApp({ env: SITE_ENV, agentWorker: false });
const NAME = "176_ratio_line";

afterAll(async () => {
  await runMigrations(testDatabaseUrl(), { quiet: true });
});

it("176 starts each row from the last twenty replies its usage is kept of, leaves the ratios as they are both ways, and its Down is declared", async () => {
  const owner = await signUp(app, "mig176");
  const reply = async (key: string, estimate: number, reported: number, minute: number, estimated = false) => {
    const run = await db.query<{ id: string }>(
      `insert into agent_runs (purpose, owner_id, status, source, model, charge_to, input_estimate, ratio_key, created_at, finished_at)
       values ('draft', $1, 'done', 'site', 'fast', 'free', $2, $3, now() - make_interval(mins => $4::int), now()) returning id`,
      [owner.id, estimate, key, minute],
    );
    await db.query(
      `insert into usage_records (owner_id, run_id, purpose, source, model, input_tokens, estimated, outcome) values ($1, $2, 'draft', 'site', 'fast', $3, $4, 'done')`,
      [owner.id, run.rows[0]!.id, reported, estimated],
    );
  };
  const ratios = async () => (await db.query("select key, ratio, samples from token_ratios order by key")).rows;

  await undoAfter(testDatabaseUrl(), NAME);
  await undoMigration(testDatabaseUrl(), NAME, { quiet: true, confirmed: true });
  await db.query("insert into token_ratios (key, ratio, samples, updated_at) values ('site:relayed', 2, 90, now()), ('site:unseen', 1.3, 9, now())");
  // Twenty behind a relay that adds 3 000; older ones from before it, and one settled on an estimate, count for nothing.
  for (let n = 0; n < 20; n++) await reply("site:relayed", 500 + 100 * n, 3_500 + 100 * n, n);
  for (let n = 0; n < 5; n++) await reply("site:relayed", 9_000, 9_000, 100 + n);
  await reply("site:relayed", 700, 90_000, 0, true);
  const before = await ratios();

  await runMigrations(testDatabaseUrl(), { quiet: true });
  expect(await ratios()).toEqual(before);
  const relayed = await db.tx((t) => readRatio(t, "site:relayed"));
  expect(relayed.ratio).toBeCloseTo(1, 6);
  expect(relayed.added).toBe(3_000);
  expect(await db.tx((t) => readRatio(t, "site:unseen"))).toEqual({ ratio: 1.3, added: 0 });

  await undoAfter(testDatabaseUrl(), NAME);
  await undoMigration(testDatabaseUrl(), NAME, { quiet: true, confirmed: true });
  expect(await ratios()).toEqual(before);
  expect(DOWN_REMOVES[NAME] ?? "").toMatch(/five columns of token_ratios/);
}, 120_000);
