import { afterAll, describe, expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { publishSite } from "../src/site-config.ts";
import { signUp } from "./helpers/actors.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { lastMigration, migrationBefore, undoAfter } from "./helpers/migrations.ts";

/**
 * Migration 124 (站点模型, docs/design/2026-12-10-admin-site-models-and-prices.md, revision 2): the table `site_settings (name, value,
 * updated_at, audit_id)` — a setting the back office changed, by its declared name — and `agent_runs.input_micro_per_token`,
 * `output_micro_per_token`, the unit prices a run was admitted at (both or neither). Its Down drops all three. Through the real runner on
 * this database; whatever happens the last step puts every migration back. The running app meanwhile reads no setting from a table that
 * is gone: its models are the deployment's (src/site-models.ts).
 */
const MODEL = {
  id: "m124/fast",
  label: "Fast",
  tier: "free",
  protocol: "openai_chat",
  baseUrl: "https://api.example.test/v1",
  apiKeyEnv: "M124_TEST_KEY",
  model: "fast-1",
  inputMicroPerToken: 1,
  outputMicroPerToken: 2,
  maxOutputTokens: 4096,
  contextTokens: 100000,
  vision: false,
  pdf: false,
  reasoning: [],
};
const { app, db } = useApp({ agentWorker: false, env: { M124_TEST_KEY: "not-a-real-key", SITE_MODELS: JSON.stringify([MODEL]) } });
const url = testDatabaseUrl();
const sure = { quiet: true, confirmed: true } as const;
const NAME = "124_site_settings";
const BEFORE = migrationBefore(NAME);

afterAll(async () => {
  await runMigrations(url, { quiet: true });
});

const last = async () => (await db.query<{ name: string }>("select name from pgmigrations order by run_on desc, id desc limit 1")).rows[0]!.name;
const there = async () => (await db.query("select 1 from information_schema.tables where table_schema = 'public' and table_name = 'site_settings'")).rowCount === 1;
/** 124's two prices on a run (migration 148 adds a third, for cached input, which is its own). */
const priceColumns = async () =>
  (await db.query<{ c: string }>("select column_name as c from information_schema.columns where table_name = 'agent_runs' and column_name in ('input_micro_per_token', 'output_micro_per_token') order by 1")).rows.map((r) => r.c);
const put = (name: string, value: unknown = { [MODEL.id]: { inputMicroPerToken: 9 } }, audit: number | null = 1) =>
  db.query("insert into site_settings (name, value, audit_id) values ($1, $2::jsonb, $3)", [name, JSON.stringify(value), audit]);
/** A persona draft's run of `owner` (no Agent, no conversation), running, with these two prices. */
const run = async (owner: string, prices: [number | null, number | null]) =>
  db.query("insert into agent_runs (purpose, owner_id, status, started_at, input_micro_per_token, output_micro_per_token) values ('draft', $1, 'running', now(), $2, $3)", [owner, ...prices]);

describe("124: the back office's settings, and the prices a run was admitted at", () => {
  it("is applied (the last migration or under later ones): one row per declared name, an object for its value, the time, the audit row; the two prices on a run, both or neither, none below 0; its Down is declared", async () => {
    expect(await last()).toBe(lastMigration());
    await put("site_model_overrides");
    expect((await db.query("select name, value, updated_at > now() - interval '1 minute' as fresh from site_settings")).rows).toEqual([
      { name: "site_model_overrides", value: { [MODEL.id]: { inputMicroPerToken: 9 } }, fresh: true },
    ]);
    await expect(put("site_model_overrides")).rejects.toThrow(/site_settings_pkey/);
    await expect(put("Site-Models")).rejects.toThrow(/name/);
    await expect(put("other", [1, 2])).rejects.toThrow(/value/);
    await expect(put("other", {}, null)).rejects.toThrow(/audit_id/);
    expect(await priceColumns()).toEqual(["input_micro_per_token", "output_micro_per_token"]);
    const owner = (await signUp(app, "m124owner")).id;
    await run(owner, [1, 2]);
    await run(owner, [null, null]);
    await expect(run(owner, [1, null])).rejects.toThrow(/agent_runs_admitted_prices_check/);
    await expect(run(owner, [-1, 2])).rejects.toThrow(/input_micro_per_token/);
    expect(DOWN_REMOVES[NAME] ?? "").toMatch(/site_settings/);
  });

  it("Down drops the table and the two columns and nothing else, and the running app goes on with the deployment's models; Up brings them back empty", async () => {
    // (What the back office says of a model is read from site_versions since migration 155, which goes first when 124 is undone.)
    await db.query("insert into site_versions (body, audit_id) values ($1::jsonb, 1)", [JSON.stringify({ models: [{ id: MODEL.id, inputMicroPerToken: 9 }], jobs: {} })]);
    await publishSite(db, app.deps.config);
    expect(app.deps.config.siteModels[0]!.inputMicroPerToken).toBe(9);
    const tables = async () => (await db.query<{ n: number }>("select count(*)::int as n from information_schema.tables where table_schema = 'public'")).rows[0]!.n;
    try {
      await undoAfter(url, NAME);
      const before = await tables();
      await undoMigration(url, NAME, sure);
      expect(await last()).toBe(BEFORE);
      expect(await there()).toBe(false);
      expect(await priceColumns()).toEqual([]);
      expect(await tables()).toBe(before - 1);
      // The app on the older schema: the table read again is "no change", never an error; a core path answers.
      await publishSite(db, app.deps.config);
      expect(app.deps.config.siteModels[0]!.inputMicroPerToken).toBe(1);
      expect((await app.inject({ method: "GET", url: "/api/health" })).statusCode).toBe(200);
      await runMigrations(url, { quiet: true });
      expect(await last()).toBe(lastMigration());
      expect((await db.query("select 1 from site_settings")).rowCount).toBe(0);
      expect(await priceColumns()).toEqual(["input_micro_per_token", "output_micro_per_token"]);
    } finally {
      await runMigrations(url, { quiet: true });
      await publishSite(db, app.deps.config);
    }
  });
});
