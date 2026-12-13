import { expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { api, group, signUp } from "./helpers/actors.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { undoAfter } from "./helpers/migrations.ts";

const { app, db } = useApp({ agentWorker: false });
const url = testDatabaseUrl();
const NAME = "138_membership_mute";

it("new and existing stays start unmuted and taking mute back keeps the same members and read markers", async () => {
  const a = await signUp(app, "mute_a");
  const id = await group(app, a, "群聊", [await signUp(app, "mute_b"), await signUp(app, "mute_c")]);
  const stays = async () => (await db.query("select id, read_seq from memberships where conversation_id = $1 order by id", [id])).rows;
  const defaults = async () => expect((await db.query("select muted from memberships where conversation_id = $1", [id])).rows).toEqual(Array(3).fill({ muted: false }));
  const saved = await stays();
  await defaults();
  try {
    await undoAfter(url, NAME);
    expect((await api(app, a, "PUT", `/api/conversations/${id}/mute`, { muted: true })).status).toBe(200);
    await undoMigration(url, NAME, { quiet: true, confirmed: true });
    expect((await db.query(`select 1 from information_schema.columns where table_schema = 'public' and table_name = 'memberships'
                            and column_name = 'muted'`)).rowCount).toBe(0);
    expect(saved.length).toBe(3);
    expect(JSON.stringify(await stays()) === JSON.stringify(saved)).toBe(true);
    // The old schema can still serve a sync while an operator rolls the service back.
    const sync = await api(app, a, "GET", "/api/sync");
    expect(sync.status).toBe(200);
    expect(sync.json.conversations.find((c: { id: string }) => c.id === id).muted).toBeUndefined();
  } finally {
    await runMigrations(url, { quiet: true });
  }
  await defaults();
  expect(DOWN_REMOVES[NAME]).toMatch(/^138's Down drops memberships\.muted/);
});
