import { expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../../src/migrate.ts";
import { signUp } from "../helpers/actors.ts";
import { SITE_ENV } from "../helpers/agents.ts";
import { connect, VENDORS } from "../helpers/cloud.ts";
import { testDatabaseUrl } from "../helpers/env.ts";
import { useApp } from "../helpers/harness.ts";
import { undoAfter } from "../helpers/migrations.ts";

const { app, db } = useApp({ env: { ...SITE_ENV, EXTERNAL: JSON.stringify({ enabled: true, cloud: ["claude_app"] }) }, agentWorker: false });

it("158 will not go while an assistant is connected by URL or its Agent is there, and comes back with neither sign-in nor registration", async () => {
  const url = testDatabaseUrl();
  const name = "158_external_cloud_connectors";
  const owner = await signUp(app, "downwithcloud");
  const c = await connect(app, owner, VENDORS.claude_app);
  expect(DOWN_REMOVES[name]).toMatch(/REFUSES/);
  expect(DOWN_REMOVES[name]).toContain("external_oauth_requests");
  const post = (path: string) => app.inject({ method: "POST", url: path, headers: { cookie: owner.cookie }, payload: {} });
  try {
    await undoAfter(url, name);
    const down = () => undoMigration(url, name, { quiet: true, confirmed: true });
    await expect(down()).rejects.toThrow(/158 down refused: 1 assistant/);
    expect((await post(`/api/agents/${c.agentId}/external/disconnect`)).statusCode).toBe(204);
    await expect(down()).rejects.toThrow(/0 assistant.* 1 Agent/);
    // (An Agent is deleted with all the tables there are now, some of them later than 158.)
    await runMigrations(url, { quiet: true });
    expect((await app.inject({ method: "DELETE", url: `/api/agents/${c.agentId}`, headers: { cookie: owner.cookie } })).statusCode).toBe(200);
    await undoAfter(url, name);
    await down();
    expect((await db.query("select to_regclass('external_oauth_requests') as r")).rows[0]).toEqual({ r: null });
    // (A hosted Agent is its vendor's to pay for again.)
    await expect(db.query("update external_agents set updated_at = now() where agent_id = $1", [c.agentId])).rejects.toThrow(/external_agents_hosted_vendor/);
  } finally {
    await runMigrations(url, { quiet: true });
  }
  expect((await db.query("select product, family, billing, form from external_agents where agent_id = $1", [c.agentId])).rows[0]).toEqual({ product: "claude_app", family: "hosted", billing: "subscription", form: "owner_only" });
  expect((await db.query("select 1 from external_oauth_requests")).rowCount).toBe(0);
}, 120_000);
