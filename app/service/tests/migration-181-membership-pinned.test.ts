import { expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { api, group, signUp } from "./helpers/actors.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { undoAfter } from "./helpers/migrations.ts";

const { app, db } = useApp({ agentWorker: false });
const url = testDatabaseUrl();
const NAME = "181_membership_pinned";

it("nobody's chat starts pinned, and taking the pins back keeps the seats and a sync that works", async () => {
  const a = await signUp(app, "pin_a");
  const id = await group(app, a, "群聊", [await signUp(app, "pin_b"), await signUp(app, "pin_c")]);
  const stays = async () => (await db.query("select id, read_seq, muted from memberships where conversation_id = $1 order by id", [id])).rows;
  const pins = async () => (await db.query("select pinned from memberships where conversation_id = $1", [id])).rows;
  const saved = await stays();
  expect(await pins()).toEqual(Array(3).fill({ pinned: false }));
  try {
    await undoAfter(url, NAME);
    expect((await api(app, a, "PUT", `/api/conversations/${id}/pin`, { pinned: true })).status).toBe(200);
    await undoMigration(url, NAME, { quiet: true, confirmed: true });
    expect(await stays()).toEqual(saved);
    // The old schema can still serve a sync while an operator rolls the service back.
    const sync = await api(app, a, "GET", "/api/sync");
    expect(sync.status).toBe(200);
    expect(sync.json.conversations.find((c: { id: string }) => c.id === id).pinned).toBeUndefined();
  } finally {
    await runMigrations(url, { quiet: true });
  }
  expect(await pins()).toEqual(Array(3).fill({ pinned: false }));
  expect(DOWN_REMOVES[NAME]).toMatch(/^181's Down drops memberships\.pinned/);
});
