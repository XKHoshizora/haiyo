import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import type { Queryable } from "../src/db.ts";
import { readRecord, saidSha256, storeRecord, type AskRecord } from "../src/errands/askback.ts";
import { useApp } from "./helpers/harness.ts";
import { sqlOf } from "./helpers/migrations.ts";

const { db } = useApp({ agentWorker: false });
const [up, down] = sqlOf("open_copies");

const column = async (q: Queryable) =>
  (await q.query<{ nullable: string }>("select is_nullable as nullable from information_schema.columns where table_schema = 'public' and table_name = 'message_cards' and column_name = 'search_text'")).rows.map((r) => r.nullable);
const marks = async (q: Queryable) => (await q.query<{ key: string }>("select key from errand_marks order by key")).rows.map((r) => r.key);

it("a question's words stand nowhere beside its message, and no ask has names in its key; the records asks are answered by stay", async () => {
  expect(await column(db)).toEqual([]);
  await db.tx(async (t) => {
    await t.query(down);
    expect(await column(t)).toEqual(["YES"]);
    const [old, now] = [randomUUID(), randomUUID()];
    const record: AskRecord = { v: 2, reason: "many", strong: null, saidSha256: saidSha256("问问小明"), turns: 1, asked: [], mapped: [], keys: [] };
    await storeRecord(t, now, record);
    const others = [`errand-answer:${old}`, `errand-extension-retry:${old}:2`];
    await t.query("insert into errand_marks (key) select unnest($1::text[])", [[`errand-ask:${old}:000:5bCP5piO`, `errand-ask:${old}:001:5bCP5piO`, ...others]]);
    await t.query(up);
    expect(await column(t)).toEqual([]);
    expect(await marks(t)).toEqual([`errand-ask:${now}`, ...others].sort());
    expect(await readRecord(t, now)).toEqual(record);
  });
});
