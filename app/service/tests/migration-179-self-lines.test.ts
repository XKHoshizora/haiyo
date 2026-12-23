import { afterAll, describe, expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { lastMigration, migrationBefore, undoAfter } from "./helpers/migrations.ts";

/**
 * Migration 179 (自述): `agent_self_lines` — the sentences an Agent wrote about itself, each with the time it came and went — and when it
 * last tried to write. Nothing in it outlives the Agent or the note a sentence rests on. Through the real runner on this database;
 * whatever happens the last step puts every migration back.
 */
const { app, db } = useApp({ env: SITE_ENV, agentWorker: false });
const url = testDatabaseUrl();
const NAME = "179_self_lines";
const BEFORE = migrationBefore(NAME);

afterAll(async () => {
  await runMigrations(url, { quiet: true });
});

const last = async () => (await db.query<{ name: string }>("select name from pgmigrations order by run_on desc, id desc limit 1")).rows[0]!.name;
const there = async () => (await db.query<{ t: string | null }>("select to_regclass('public.agent_self_lines')::text as t")).rows[0]!.t !== null;
const n = async (agent: string) => (await db.query("select 1 from agent_self_lines where agent_id = $1", [agent])).rowCount;
const tried = async (agent: string) => (await db.query<{ at: Date | null }>("select self_tried_at as at from agents where principal_id = $1", [agent])).rows[0]!.at;
const line = (agent: string, columns = "", values = "") =>
  db.query(`insert into agent_self_lines (agent_id, text, basis, pos, persona_version${columns}) values ($1, '我喜欢下雨天。', ${values === "" ? "'words'" : values.split("|")[0]}, 1, 1${values.split("|")[1] ?? ""})`, [agent]);

async function agentOf(tag: string): Promise<string> {
  const owner = await signUp(app, `m179_${tag}`);
  return ((await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" }, persona: "简短。" })) as { id: string }).id;
}
const noteOf = async (agent: string) =>
  (await db.query<{ id: string }>("insert into agent_notes (agent_id, text, vault) values ($1, '先说结论', false) returning id", [agent])).rows[0]!.id;

describe("179: what an Agent wrote about itself", () => {
  it("is applied: a sentence of a known basis, a note's with its note and no other with one, gone only after it came, taken out only once gone; its Down is declared", async () => {
    expect(await last()).toBe(lastMigration());
    const agent = await agentOf("shape");
    await line(agent);
    await expect(line(agent, "", "'rumour'")).rejects.toThrow(/basis_check/);
    await expect(line(agent, "", "'note'")).rejects.toThrow(/check/);
    const note = await noteOf(agent);
    await expect(line(agent, ", note_id, note_version", `'words'|, '${note}', 'v'`)).rejects.toThrow(/check/);
    await expect(line(agent, ", gone_at", "'words'|, now() - interval '1 day'")).rejects.toThrow(/check/);
    await expect(line(agent, ", taken_out", "'words'|, true")).rejects.toThrow(/check/);
    await expect(db.query("insert into agent_self_lines (agent_id, text, basis, pos, persona_version) values ($1, '', 'words', 1, 1)", [agent])).rejects.toThrow(/text_check/);
    expect(await n(agent)).toBe(1);
    expect(DOWN_REMOVES[NAME] ?? "").toMatch(/agent_self_lines/);
  });

  it("nothing outlives what it is about: a note takes its sentence, an Agent all of them", async () => {
    const agent = await agentOf("cascade");
    const note = await noteOf(agent);
    await line(agent);
    await line(agent, ", note_id, note_version", `'note'|, '${note}', 'v'`);
    await db.query("delete from agent_notes where id = $1", [note]);
    expect(await n(agent)).toBe(1);
    const rules = await db.query<{ rule: string }>("select confdeltype as rule from pg_constraint where contype = 'f' and conrelid = 'agent_self_lines'::regclass");
    expect(rules.rows.map((r) => r.rule)).toEqual(["c", "c"]);
  });

  it("Down drops the table and the column and touches nothing else; Up puts them back, empty, and an Agent of before begins now while a new one has not tried", async () => {
    const agent = await agentOf("down");
    await line(agent);
    expect(await tried(agent)).toBeNull();
    try {
      await undoAfter(url, NAME);
      await undoMigration(url, NAME, { quiet: true, confirmed: true });
      expect([await last(), await there()]).toEqual([BEFORE, false]);
      expect((await db.query("select 1 from agents where principal_id = $1", [agent])).rowCount).toBe(1);
      await runMigrations(url, { quiet: true });
      expect([await last(), await there(), await n(agent)]).toEqual([lastMigration(), true, 0]);
      expect(Math.abs((await tried(agent))!.getTime() - Date.now())).toBeLessThan(300_000);
      expect(await tried(await agentOf("after"))).toBeNull();
    } finally {
      await runMigrations(url, { quiet: true });
    }
  });
});
