import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import type { Queryable } from "../src/db.ts";
import { seal, sealBody } from "../src/words/lock.ts";
import { signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";

const { app, db } = useApp({ env: SITE_ENV, agentWorker: false });
const [up, down] = readFileSync(new URL("../migrations/177_words_locked.sql", import.meta.url), "utf8").split("-- Down Migration") as [string, string];

/** The indexes, checks, functions and tables of the schema, as Postgres writes them. */
async function shape(q: Queryable): Promise<string[]> {
  const { rows } = await q.query<{ s: string }>(
    `select indexdef as s from pg_indexes where schemaname = 'public'
     union all select conrelid::regclass || ' ' || conname || ' ' || pg_get_constraintdef(oid) from pg_constraint where connamespace = 'public'::regnamespace
     union all select 'function ' || oid::regprocedure from pg_proc where pronamespace = 'public'::regnamespace
     union all select 'table ' || tablename from pg_tables where schemaname = 'public'`,
  );
  return rows.map((r) => r.s).sort();
}

it("177 is undone while nothing is locked, and applied again it makes the same", async () => {
  const before = await shape(db);
  await db.tx(async (t) => {
    await t.query(down);
    const without = await shape(t);
    expect(without.filter((s) => /words_open|text_keys|words_found/.test(s))).toEqual([]);
    expect(without.filter((s) => /char_length\(text\).* 9000/.test(s))).toHaveLength(2);
    await t.query(up);
    expect(await shape(t)).toEqual(before);
  });
});

it("177's Down refuses while a text or a body is locked, says how many, and changes nothing", async () => {
  const who = await signUp(app, "undone");
  await db.query("insert into owner_notes (owner_id, text) values ($1, $2), ($1, 'open')", [who.id, seal("locked")]);
  const agent = await mustCreateAgent(app, who);
  await db.query("insert into memory_changes (owner_id, agent_id, status, ops, resolved_at) values ($1, $2, 'undone', $3::jsonb, now())", [who.id, agent.id, JSON.stringify(sealBody([{ op: "add", text: "locked" }]))]);
  await expect(db.tx((t) => t.query(down))).rejects.toThrow("177 Down refused: 2 stored values are locked, and the code before 177 cannot open them");
  // (Never in the database's order: it would sort by what is locked, or by a random id.)
  expect((await db.query<{ text: string }>("select text from owner_notes")).rows.map((r) => r.text).sort()).toEqual(["locked", "open"]);
});
