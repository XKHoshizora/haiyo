import { expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { api, group, signUp } from "./helpers/actors.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { undoAfter } from "./helpers/migrations.ts";

const { app, db } = useApp({ agentWorker: false });
const url = testDatabaseUrl();
const NAME = "149_group_last_slices";

it("149 makes every group here quiet from now, seats nobody anew, and a sync survives it being taken back", async () => {
  const a = await signUp(app, "slices_a");
  const id = await group(app, a, "群聊", [await signUp(app, "slices_b"), await signUp(app, "slices_c")]);
  const room = (await db.query<{ id: string }>("insert into conversations (type, creator_id) values ('agent_social', $1) returning id", [a.id])).rows[0]!.id;
  await db.query("insert into agent_groups (conversation_id, revision) values ($1, 7)", [room]);
  const stays = async () => (await db.query("select id, role, seat_version, read_seq from memberships where conversation_id = $1 order by id", [id])).rows;
  const saved = await stays();
  try {
    await undoAfter(url, NAME);
    await undoMigration(url, NAME, { quiet: true, confirmed: true });
    expect((await db.query(`select 1 from information_schema.columns where table_schema = 'public'
                             and ((table_name = 'memberships' and column_name = 'removed') or (table_name = 'agent_groups' and column_name like 'start%'))`)).rowCount).toBe(0);
    const sync = await api(app, a, "GET", "/api/sync");
    expect(sync.status).toBe(200);
    expect(sync.json.conversations.find((c: { id: string }) => c.id === id).removed).toBeUndefined();
  } finally {
    await runMigrations(url, { quiet: true });
  }
  expect(await stays()).toEqual(saved);
  expect((await db.query("select 1 from memberships where conversation_id = $1 and removed", [id])).rowCount).toBe(0);
  const [now] = (await db.query("select revision, start_backoff, start_lease_token, now() - start_due_at < interval '5 minutes' as fresh from agent_groups where conversation_id = $1", [room])).rows;
  expect(now).toEqual({ revision: 7, start_backoff: 0, start_lease_token: null, fresh: true });
  expect(DOWN_REMOVES[NAME]).toMatch(/^149's Down forgets/);
});
