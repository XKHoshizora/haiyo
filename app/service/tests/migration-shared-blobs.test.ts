import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import type { Queryable } from "../src/db.ts";
import { signUp } from "./helpers/actors.ts";
import { useApp } from "./helpers/harness.ts";
import { sqlOf } from "./helpers/migrations.ts";

const { app, db } = useApp({ agentWorker: false });
const [up, down] = sqlOf("shared_blobs");

it("several attachments may name one stored file; undone only while none do, and then each file has one row again", async () => {
  const a = await signUp(app, "msb_a");
  const conv = (await db.query<{ id: string }>("insert into conversations (type, creator_id) values ('group', $1) returning id", [a.id])).rows[0]!.id;
  const store = async (q: Queryable, key: string) =>
    (await q.query<{ id: string }>("insert into attachments (conversation_id, uploader_id, blob_key, name, size, mime) values ($1, $2, $3, 'a.txt', 1, 'text/plain') returning id", [conv, a.id, key])).rows[0]!.id;
  const [one, two] = [`att-${randomUUID()}`, `att-${randomUUID()}`];
  await db.tx(async (t) => {
    await store(t, one);
    const again = await store(t, one);
    await store(t, two);
    await t.query("savepoint before");
    await expect(t.query(down)).rejects.toThrow("Down refused: 1 stored files stand in more than one message");
    await t.query("rollback to savepoint before");
    await store(t, two);

    await t.query("rollback to savepoint before");
    await t.query("delete from attachments where id = $1", [again]);
    await t.query(down);
    await t.query("savepoint undone");
    await expect(store(t, one)).rejects.toThrow(/attachments_blob_key_key/);
    await t.query("rollback to savepoint undone");
    await t.query(up);
    await store(t, one);
    expect((await t.query("select 1 from attachments where blob_key = $1", [one])).rowCount).toBe(2);
  });
});
