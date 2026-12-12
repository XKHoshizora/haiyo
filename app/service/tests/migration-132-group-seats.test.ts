import { expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { group, signUp } from "./helpers/actors.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { undoAfter } from "./helpers/migrations.ts";

const { app, db } = useApp({ agentWorker: false });
const url = testDatabaseUrl();
const NAME = "132_group_seats";

it("new and existing stays start at version one and count from joining, even after taking the two columns back and putting them on again", async () => {
  const a = await signUp(app, "seat_a");
  const id = await group(app, a, "群聊", [await signUp(app, "seat_b"), await signUp(app, "seat_c")]);
  const defaults = async () => {
    const { rows } = await db.query("select seat_version, attention_after_seq from memberships where conversation_id = $1", [id]);
    expect(rows).toEqual(Array(3).fill({ seat_version: 1, attention_after_seq: null }));
  };
  await defaults();
  expect(DOWN_REMOVES[NAME]).toMatch(/seat_version.*attention_after_seq.*before 131/);
  try {
    await undoAfter(url, NAME);
    await db.query("update memberships set seat_version = 2, attention_after_seq = 4294967296 where conversation_id = $1", [id]);
    await undoMigration(url, NAME, { quiet: true, confirmed: true });
    expect((await db.query(`select 1 from information_schema.columns where table_schema = 'public' and table_name = 'memberships'
                            and column_name in ('seat_version', 'attention_after_seq')`)).rowCount).toBe(0);
    expect((await db.query("select 1 from memberships where conversation_id = $1 and role = 'speaker' and left_seq is null", [id])).rowCount).toBe(3);
  } finally {
    await runMigrations(url, { quiet: true });
  }
  await defaults();
});
