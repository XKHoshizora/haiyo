import { afterAll, describe, expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../../src/migrate.ts";
import { signUp } from "../helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { testDatabaseUrl } from "../helpers/env.ts";
import { useApp } from "../helpers/harness.ts";
import { lastMigration, migrationBefore, undoAfter } from "../helpers/migrations.ts";

/**
 * Migration 126 (docs/design/2026-12-11-dsh-plugin-own-chat.md §How 1): `external_agents.owner_chat`, the grant of the plugin page's own
 * chat on an Agent's binding — not null, false for every row there is and every row a writer makes without naming it. Its Down drops it,
 * nothing else; its Up again makes every row false (a grant is never brought back by itself). Through the real runner on this database;
 * whatever happens, the last step puts every migration back.
 */
const { app, db } = useApp({ agentWorker: false, env: SITE_ENV });
const url = testDatabaseUrl();
const sure = { quiet: true, confirmed: true } as const;
const NAME = "126_external_owner_chat";
const BEFORE = migrationBefore(NAME);

afterAll(async () => {
  await runMigrations(url, { quiet: true });
});

const last = async () => (await db.query<{ name: string }>("select name from pgmigrations order by run_on desc, id desc limit 1")).rows[0]!.name;
const column = async () => ((await db.query("select 1 from information_schema.columns where table_name = 'external_agents' and column_name = 'owner_chat'")).rowCount ?? 0) > 0;

/** An external Agent of a new owner's on a connection of theirs, as 103's tables hold one (`owner_chat` named only when given). Its id. */
async function externalAgent(ownerChat?: boolean): Promise<string> {
  const owner = await signUp(app, `m126x${Math.floor(Math.random() * 1e9)}`);
  const made = (await mustCreateAgent(app, owner)) as { id: string };
  const c = await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key) values ($1, 'connector', 'laptop', 'pk') returning id", [owner.id]);
  await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [made.id]);
  await db.query(
    ownerChat === undefined
      ? "insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form) values ($1, $2, 'deepseek_harness', 'local', 'plugin', 'subscription', 'unknown', 'full')"
      : "insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form, owner_chat) values ($1, $2, 'deepseek_harness', 'local', 'plugin', 'subscription', 'unknown', 'full', $3)",
    ownerChat === undefined ? [made.id, c.rows[0]!.id] : [made.id, c.rows[0]!.id, ownerChat],
  );
  return made.id;
}
const grantOf = async (id: string) => (await db.query<{ g: boolean }>("select owner_chat as g from external_agents where agent_id = $1", [id])).rows[0]!.g;

describe("126: the grant on an external Agent's binding", () => {
  it("applied: false unless a writer names it, never null; its Down drops it and nothing else; Up again makes every row false", async () => {
    expect(await last()).toBe(lastMigration());
    expect(DOWN_REMOVES[NAME]).toMatch(/owner_chat/);
    const plain = await externalAgent();
    const granted = await externalAgent(true);
    expect([await grantOf(plain), await grantOf(granted)]).toEqual([false, true]);
    await expect(db.query("update external_agents set owner_chat = null where agent_id = $1", [plain])).rejects.toThrow(/owner_chat/);
    try {
      await undoAfter(url, NAME);
      await undoMigration(url, NAME, sure);
      expect(await last()).toBe(BEFORE);
      expect(await column()).toBe(false);
      // Every Agent and its binding stay.
      expect((await db.query("select agent_id from external_agents where agent_id = any($1::uuid[]) order by agent_id", [[plain, granted]])).rowCount).toBe(2);
      await runMigrations(url, { quiet: true });
      expect(await last()).toBe(lastMigration());
      expect([await grantOf(plain), await grantOf(granted)]).toEqual([false, false]);
    } finally {
      await runMigrations(url, { quiet: true });
    }
  }, 120_000);
});
