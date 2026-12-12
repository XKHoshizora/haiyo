import { expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../../src/migrate.ts";
import { SITE_ENV } from "../helpers/agents.ts";
import { testDatabaseUrl } from "../helpers/env.ts";
import { useApp } from "../helpers/harness.ts";
import { undoAfter } from "../helpers/migrations.ts";
import { ownerChatKit } from "../helpers/owner-chat.ts";

const { app, db } = useApp({ env: { ...SITE_ENV, EXTERNAL: JSON.stringify({ enabled: true }) }, agentWorker: false });
const { call, person, pair, agentOn, signed } = ownerChatKit(app, db, "mj");

it("133 keeps a session opened before its first receipt and refuses to drop its topic", async () => {
  const url = testDatabaseUrl();
  const name = "133_desk_sessions";
  const owner = await person();
  const pc = await pair(owner);
  const agent = await agentOn(owner, pc, { ownerChat: true });
  expect(DOWN_REMOVES[name]).toContain("external_desk_sessions");
  const opened = await signed("/api/connector/chat/desk", pc, { agentId: agent.id, open: "s", mode: "ask" });
  expect(opened.status).toBe(200);
  try {
    await undoAfter(url, name);
    const down = () => undoMigration(url, name, { quiet: true, confirmed: true });
    await expect(down()).rejects.toThrow(/133 Down refused/);
    await db.query("delete from external_desk_sessions where agent_id = $1", [agent.id]);
    await down();
    expect((await db.query("select to_regclass('external_desk_sessions') as sessions")).rows[0].sessions).toBeNull();
  } finally {
    await runMigrations(url, { quiet: true });
  }
}, 120_000);

it("132 will not drop the record of an outstanding handout and comes back with the switch off", async () => {
  const url = testDatabaseUrl();
  const name = "132_external_desk_jobs";
  const owner = await person();
  const pc = await pair(owner);
  const agent = await agentOn(owner, pc, { ownerChat: true });
  expect(DOWN_REMOVES[name]).toContain("external_desk_jobs");
  await signed("/api/connector/chat/desk", pc, { agentId: agent.id, enabled: true, epoch: 0, mode: "ask" });
  await call(owner, "POST", `/api/conversations/${agent.conversationId}/messages`, { clientTxn: "one", text: "1" });
  await signed("/api/connector/chat/desk", pc, { agentId: agent.id, take: true, epoch: 1, mode: "ask" });
  try {
    await undoAfter(url, name);
    const down = () => undoMigration(url, name, { quiet: true, confirmed: true });
    await expect(down()).rejects.toThrow(/132 Down refused/);
    await db.query("delete from external_desk_jobs");
    await down();
    expect((await db.query("select to_regclass('external_desk_jobs') as jobs")).rows[0].jobs).toBeNull();
  } finally {
    await runMigrations(url, { quiet: true });
  }
  expect((await db.query("select desk_enabled from external_agents where agent_id = $1", [agent.id])).rows[0].desk_enabled).toBe(false);
});
