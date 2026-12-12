import { expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../../src/migrate.ts";
import { SITE_ENV } from "../helpers/agents.ts";
import { testDatabaseUrl } from "../helpers/env.ts";
import { useApp } from "../helpers/harness.ts";
import { undoAfter } from "../helpers/migrations.ts";
import { ownerChatKit } from "../helpers/owner-chat.ts";

const { app, db } = useApp({ env: { ...SITE_ENV, EXTERNAL: JSON.stringify({ enabled: true }) }, agentWorker: false });
const { call, person, pair, agentOn, signed } = ownerChatKit(app, db, "mj");

it("133 will not drop the record of an outstanding handout and comes back with the switch off and its counter at zero", async () => {
  const url = testDatabaseUrl();
  const name = "133_external_desk_jobs";
  const owner = await person();
  const pc = await pair(owner);
  const agent = await agentOn(owner, pc, { ownerChat: true });
  expect(DOWN_REMOVES[name]).toContain("external_desk_jobs");
  expect(DOWN_REMOVES[name]).toContain("counter");
  await signed("/api/connector/chat/desk", pc, { agentId: agent.id, enabled: true, counter: 4, mode: "ask" });
  await call(owner, "POST", `/api/conversations/${agent.conversationId}/messages`, { clientTxn: "one", text: "1", fresh: true });
  expect((await signed("/api/connector/chat/desk", pc, { agentId: agent.id, take: true, epoch: 1, mode: "ask" })).json.deliver.requestId).toBe("one");
  try {
    await undoAfter(url, name);
    const down = () => undoMigration(url, name, { quiet: true, confirmed: true });
    await expect(down()).rejects.toThrow(/133 Down refused/);
    await db.query("delete from external_desk_jobs");
    await down();
    expect((await db.query("select to_regclass('external_desk_jobs') as jobs")).rows[0].jobs).toBeNull();
  } finally {
    await runMigrations(url, { quiet: true });
  }
  expect((await db.query("select desk_enabled, desk_counter from external_agents where agent_id = $1", [agent.id])).rows[0]).toEqual({ desk_enabled: false, desk_counter: "0" });
}, 120_000);
