import { afterAll, describe, expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../../src/migrate.ts";
import { signUp } from "../helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { testDatabaseUrl } from "../helpers/env.ts";
import { useApp } from "../helpers/harness.ts";
import { lastMigration, migrationBefore, undoAfter } from "../helpers/migrations.ts";

/**
 * Migration 111 (docs/design/2026-12-08-external-key-billing.md D5, D6; task K1): a computer's refused key is kept for its owner's card
 * (`external_connections.check_failed` admits `key_refused`), and an external run keeps what its product reported it cost
 * (`agent_runs.external_cost_micro`, never negative, on an external run only). The Down drops the cost and clears the refused keys. Through
 * the real runner on this database, populated; whatever happens, the last step puts every migration back.
 */
const { app, db } = useApp({ agentWorker: false, env: SITE_ENV });
const url = testDatabaseUrl();
const sure = { quiet: true, confirmed: true } as const;
const NAME = "111_external_key_billing";
const BEFORE = migrationBefore(NAME);

afterAll(async () => {
  await runMigrations(url, { quiet: true });
});

const last = async () => (await db.query<{ name: string }>("select name from pgmigrations order by run_on desc, id desc limit 1")).rows[0]!.name;
const column = async (t: string, c: string) => ((await db.query("select 1 from information_schema.columns where table_name = $1 and column_name = $2", [t, c])).rowCount ?? 0) > 0;

/** A connection, and two finished runs: one of an external Agent admitted on a key, one of an in-site Agent the site ran itself. */
async function seed(): Promise<{ connection: string; external: string; site: string }> {
  const agentOf = async (external: boolean) => {
    const owner = await signUp(app, `m111x${Math.floor(Math.random() * 1e9)}`);
    const made = (await mustCreateAgent(app, owner)) as { id: string; conversationId: string };
    if (external) {
      await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [made.id]);
    }
    return { owner, made };
  };
  const x = await agentOf(true);
  const site = await agentOf(false);
  const connection = (await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key) values ($1, 'connector', 'laptop', 'pk') returning id", [x.owner.id])).rows[0]!.id;
  const run = async (a: typeof x, external: boolean) =>
    (
      await db.query<{ id: string }>(
        `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, admitted_at, started_at, finished_at, source, billing)
         values ('reply', 'done', $1, $2, $3, $3, 'own', 'human', now(), now(), now(), $4, $5) returning id`,
        [a.made.conversationId, a.made.id, a.owner.id, external ? "external" : null, external ? "key" : null],
      )
    ).rows[0]!.id;
  return { connection, external: await run(x, true), site: await run(site, false) };
}

describe("111: a refused key kept, each external run's reported cost", () => {
  it("Up admits key_refused and a cost on an external run only; the Down drops the cost and clears the refused keys; Up again", async () => {
    expect(DOWN_REMOVES[NAME]).toMatch(/external_cost_micro/);
    expect(await last()).toBe(lastMigration());
    const s = await seed();
    await db.query("update external_connections set check_failed = 'key_refused' where id = $1", [s.connection]);
    await db.query("update agent_runs set external_cost_micro = 12345678 where id = $1", [s.external]);
    // Never on a run the site paid for itself, never negative.
    await expect(db.query("update agent_runs set external_cost_micro = 1 where id = $1", [s.site])).rejects.toThrow(/agent_runs_external_cost/);
    await expect(db.query("update agent_runs set external_cost_micro = -1 where id = $1", [s.external])).rejects.toThrow(/agent_runs_external_cost/);
    await expect(db.query("update external_connections set check_failed = 'other' where id = $1", [s.connection])).rejects.toThrow(/check_failed/);
    // Who a run was offered to be paid by, and a key run's budget (F3, F4): on an external run only, a budget only on a key run.
    await expect(db.query("update agent_runs set external_launch = 'key' where id = $1", [s.site])).rejects.toThrow(/agent_runs_external_launch/);
    await expect(db.query("update agent_runs set external_launch = 'card' where id = $1", [s.external])).rejects.toThrow(/agent_runs_external_launch/);
    await expect(db.query("update agent_runs set external_launch = 'owner', external_budget_micro = 5 where id = $1", [s.external])).rejects.toThrow(/agent_runs_external_launch/);
    await db.query("update agent_runs set external_launch = 'key', external_budget_micro = 5 where id = $1", [s.external]);
    try {
      await undoAfter(url, NAME);
      await undoMigration(url, NAME, sure);
      expect(await last()).toBe(BEFORE);
      expect(await column("agent_runs", "external_cost_micro")).toBe(false);
      expect([await column("agent_runs", "external_launch"), await column("agent_runs", "external_budget_micro")]).toEqual([false, false]);
      expect((await db.query("select check_failed from external_connections where id = $1", [s.connection])).rows).toEqual([{ check_failed: null }]);
      await expect(db.query("update external_connections set check_failed = 'key_refused' where id = $1", [s.connection])).rejects.toThrow(/check_failed/);
      await db.query("update external_connections set check_failed = 'self_check_failed' where id = $1", [s.connection]);
      await runMigrations(url, { quiet: true });
      expect(await last()).toBe(lastMigration());
      expect(await column("agent_runs", "external_cost_micro")).toBe(true);
      // A failed self-check kept before is still kept.
      expect((await db.query("select check_failed from external_connections where id = $1", [s.connection])).rows).toEqual([{ check_failed: "self_check_failed" }]);
    } finally {
      await runMigrations(url, { quiet: true });
    }
  }, 120_000);
});
