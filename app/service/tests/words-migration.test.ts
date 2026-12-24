import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import type { Queryable } from "../src/db.ts";
import { DOWN_REMOVES } from "../src/migrate.ts";
import { seal, sealBody } from "../src/words/lock.ts";
import { signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { migrationsAfter, MIGRATIONS_DIR } from "./helpers/migrations.ts";

const { app, db } = useApp({ env: SITE_ENV, agentWorker: false });
const parts = (name: string) => readFileSync(path.join(MIGRATIONS_DIR, `${name}.sql`), "utf8").split("-- Down Migration") as [string, string];
const [up, down] = parts("177_words_locked");
const ALONE = "179_words_alone";
const [upAlone, downAlone] = parts(ALONE);
const [, downSearch] = parts("178_search_by_time");
/** Those since with an index of their own on what 177 made: undone before the others and applied after them, as the runner would. */
const later = migrationsAfter(ALONE).map(parts).filter(([sql]) => sql.includes("words_open("));

/** The columns, indexes, checks, functions and tables of the schema, as Postgres writes them. */
async function shape(q: Queryable): Promise<string[]> {
  const { rows } = await q.query<{ s: string }>(
    `select indexdef as s from pg_indexes where schemaname = 'public'
     union all select conrelid::regclass || ' ' || conname || ' ' || pg_get_constraintdef(oid) from pg_constraint where connamespace = 'public'::regnamespace
     union all select 'function ' || oid::regprocedure from pg_proc where pronamespace = 'public'::regnamespace
     union all select 'column ' || table_name || '.' || column_name || ' ' || data_type || ' ' || is_nullable from information_schema.columns where table_schema = 'public'
     union all select 'table ' || tablename from pg_tables where schemaname = 'public'`,
  );
  return rows.map((r) => r.s).sort();
}

it("177 and 179 are undone while nothing is locked, and applied again they make the same", async () => {
  const before = await shape(db);
  await db.tx(async (t) => {
    for (const [, undo] of later.toReversed()) await t.query(undo);
    await t.query(downAlone);
    const alone = await shape(t);
    expect(alone.filter((s) => /errand_marks.*record|what_mac|plain_/.test(s))).toEqual([]);
    expect(alone.filter((s) => /agent_timers_one_per_ask/.test(s))).toEqual([expect.stringMatching(/said_seq, rule, what\)/)]);
    await t.query(down);
    const without = await shape(t);
    expect(without.filter((s) => /words_open|words_locked|text_keys|words_found/.test(s))).toEqual([]);
    expect(without.filter((s) => /char_length\(text\).* 9000/.test(s))).toHaveLength(2);
    await t.query(up);
    expect(await shape(t)).toEqual(alone);
    await t.query(upAlone);
    // (The desk's check on its hashes comes back for new rows alone: a hash made with a key is none it would take.)
    for (const [apply] of later) await t.query(apply);
    expect(await shape(t)).toEqual(before);
  });
  expect(DOWN_REMOVES[ALONE]).toMatch(/errand_marks\.record.*agent_timers\.what_mac/);
});

it("the Downs of 177 and of the two after it refuse while a text or a body is locked, say how many, and change nothing", async () => {
  const who = await signUp(app, "undone");
  await db.query("insert into owner_notes (owner_id, text) values ($1, $2)", [who.id, seal("locked")]);
  const agent = await mustCreateAgent(app, who);
  await db.query("insert into memory_changes (owner_id, agent_id, status, ops, resolved_at) values ($1, $2, 'undone', $3::jsonb, now())", [who.id, agent.id, JSON.stringify(sealBody([{ op: "add", text: "locked" }]))]);
  const locked = "(select count(*) from owner_notes) + (select count(*) from memory_changes) + (select 3 * count(*) from mail_outbox) + (select count(*) from agents where persona <> '') + (select count(*) from whispers)";
  const { rows } = await db.query<{ n: string }>(`select (${locked})::text as n`);
  const before = await shape(db);
  for (const [number, taken] of [[177, down], [178, downSearch], [179, downAlone]] as const) {
    // (Before it takes anything away: it is the first thing the Down does.)
    expect(taken.replace(/^--.*\n/gm, "").trimStart().startsWith("do $$"), `${number}`).toBe(true);
    await expect(db.query(taken)).rejects.toThrow(`${number} Down refused: ${rows[0]!.n} stored values are locked, and the code before 177 cannot open them`);
  }
  expect(await shape(db)).toEqual(before);
  expect((await db.query<{ text: string }>("select text from owner_notes")).rows).toEqual([{ text: "locked" }]);
});

it("179 takes what an ask remembers out of its key: whole, whatever its length and the order of its pieces; one that cannot be read goes, and no other mark is touched", async () => {
  const ids = [1, 2, 3].map((n) => `00000000-0000-4000-8000-00000000000${n}`);
  const record = (names: string) => JSON.stringify({ v: 2, asked: [names] });
  const keysOf = (id: string, text: string, pad: number) => {
    const encoded = Buffer.from(text, "utf8").toString("base64url");
    return (encoded.match(/.{1,1500}/g) ?? [""]).map((c, i) => `errand-ask:${id}:${String(i).padStart(pad, "0")}:${c}`);
  };
  const long = record("阿默 & 小郑?>~ ".repeat(3000));
  const others = ["errand-deciding:x:7", "errand-answer:y", "material_since"];
  await db.tx(async (t) => {
    await t.query(downAlone);
    await t.query("insert into errand_marks (key, at) select k, '2026-12-01T00:00:00Z' from unnest($1::text[]) k", [[...keysOf(ids[0]!, long, 0).reverse(), ...keysOf(ids[1]!, record("阿默"), 3), `errand-ask:${ids[2]}:0:%%%`, ...others]]);
    await t.query(upAlone);
    const { rows } = await t.query<{ key: string; record: string | null; at: Date }>("select key, record, at from errand_marks order by key");
    expect(rows.map((r) => r.key).sort()).toEqual([`errand-ask:${ids[0]}`, `errand-ask:${ids[1]}`, ...others].sort());
    expect(rows.flatMap((r) => (r.record === null ? [] : [[r.key, r.record === long, r.record === record("阿默"), r.at.toISOString()]])).sort()).toEqual([
      [`errand-ask:${ids[0]}`, true, false, "2026-12-01T00:00:00.000Z"],
      [`errand-ask:${ids[1]}`, false, true, "2026-12-01T00:00:00.000Z"],
    ]);
    // (Open still, and found by the index the job asks.)
    expect((await t.query("select 1 from errand_marks where public.words_open(record)")).rowCount).toBe(2);
    await t.query(downAlone);
    expect((await t.query<{ key: string }>("select key from errand_marks")).rows.map((r) => r.key).sort()).toEqual([...others].sort());
    await t.query(upAlone);
  });
});
