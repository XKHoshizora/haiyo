import { afterAll, describe, expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { api, signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { lastMigration, migrationBefore, undoAfter } from "./helpers/migrations.ts";

/**
 * Migration 119 (越用越懂你, slice 0): `note_uses`, `lesson_digests`, `lesson_digest_items`, `agents.learned_digest`. Nothing in them
 * outlives what it is about: a row goes with its note, its message, its Agent or its owner. Its Down drops them. Through the real
 * runner on this database; whatever happens the last step puts every migration back.
 */
const { app, db } = useApp({ env: SITE_ENV, agentWorker: false });
const url = testDatabaseUrl();
const sure = { quiet: true, confirmed: true } as const;
const NAME = "119_learned";
const BEFORE = migrationBefore(NAME);

afterAll(async () => {
  await runMigrations(url, { quiet: true });
});

const last = async () => (await db.query<{ name: string }>("select name from pgmigrations order by run_on desc, id desc limit 1")).rows[0]!.name;
const tables = async () =>
  (await db.query<{ t: string }>("select table_name as t from information_schema.tables where table_schema = 'public' and table_name in ('note_uses', 'lesson_digests', 'lesson_digest_items') order by 1")).rows.map((r) => r.t);
const hasColumn = async () => (await db.query("select 1 from information_schema.columns where table_name = 'agents' and column_name = 'learned_digest'")).rowCount === 1;
const n = async (table: string) => (await db.query<{ n: number }>(`select count(*)::int as n from ${table}`)).rows[0]!.n;

async function world(tag: string) {
  const owner = await signUp(app, `m119_${tag}`);
  const agent = (await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" }, persona: "简短。" })) as { id: string; conversationId: string };
  const sent = await api(app, owner, "POST", `/api/conversations/${agent.conversationId}/messages`, { text: "你好", clientTxn: `m119-${tag}` });
  const message = (await db.query<{ id: string }>("select id::text as id from messages where conversation_id = $1 and seq = $2", [agent.conversationId, sent.json.message.seq])).rows[0]!.id;
  const ownerNote = (await db.query<{ id: string }>("insert into owner_notes (owner_id, text) values ($1, '不吃香菜') returning id", [owner.id])).rows[0]!.id;
  const agentNote = (await db.query<{ id: string }>("insert into agent_notes (agent_id, text) values ($1, '回答要短') returning id", [agent.id])).rows[0]!.id;
  return { owner, agent, message, ownerNote, agentNote };
}

describe("119: what an owner is shown of their Agent learning", () => {
  it("is applied: one use a note, of exactly one room; a digest a week an Agent; an Agent mentions the week's note unless told not to; its Down is declared", async () => {
    expect(await last()).toBe(lastMigration());
    const w = await world("shape");
    await db.query("insert into note_uses (owner_note_id, message_id, agent_id) values ($1, $2, $3)", [w.ownerNote, w.message, w.agent.id]);
    await expect(db.query("insert into note_uses (owner_note_id, message_id, agent_id) values ($1, $2, $3)", [w.ownerNote, w.message, w.agent.id])).rejects.toThrow(/note_uses_owner_note_idx/);
    await db.query("insert into note_uses (agent_note_id, message_id, agent_id) values ($1, $2, $3)", [w.agentNote, w.message, w.agent.id]);
    await expect(db.query("insert into note_uses (agent_note_id, message_id, agent_id) values ($1, $2, $3)", [w.agentNote, w.message, w.agent.id])).rejects.toThrow(/note_uses_agent_note_idx/);
    await expect(db.query("insert into note_uses (message_id, agent_id) values ($1, $2)", [w.message, w.agent.id])).rejects.toThrow(/note_uses_one_note/);
    await expect(db.query("insert into note_uses (owner_note_id, agent_note_id, message_id, agent_id) values ($1, $2, $3, $4)", [w.ownerNote, w.agentNote, w.message, w.agent.id])).rejects.toThrow(/note_uses_one_note/);

    const digest = (await db.query<{ id: string }>("insert into lesson_digests (agent_id, owner_id, week, text, items_total) values ($1, $2, '2026-12-08', '这周记下了两件事。', 2) returning id", [w.agent.id, w.owner.id])).rows[0]!.id;
    await expect(db.query("insert into lesson_digests (agent_id, owner_id, week, items_total) values ($1, $2, '2026-12-08', 1)", [w.agent.id, w.owner.id])).rejects.toThrow(/lesson_digests_agent_id_week_key/);
    await expect(db.query("insert into lesson_digests (agent_id, owner_id, week, text, items_total) values ($1, $2, '2026-12-15', '', 1)", [w.agent.id, w.owner.id])).rejects.toThrow(/check|violates/);
    await db.query("insert into lesson_digest_items (digest_id, owner_note_id) values ($1, $2)", [digest, w.ownerNote]);
    await db.query("insert into lesson_digest_items (digest_id, agent_note_id) values ($1, $2)", [digest, w.agentNote]);
    await expect(db.query("insert into lesson_digest_items (digest_id, owner_note_id) values ($1, $2)", [digest, w.ownerNote])).rejects.toThrow(/lesson_digest_items_owner_note_idx/);
    await expect(db.query("insert into lesson_digest_items (digest_id) values ($1)", [digest])).rejects.toThrow(/lesson_digest_items_one_note/);
    expect((await db.query<{ d: boolean }>("select learned_digest as d from agents where principal_id = $1", [w.agent.id])).rows[0]!.d).toBe(true);
    expect(DOWN_REMOVES[NAME] ?? "").toMatch(/note_uses.*lesson_digests.*learned_digest/);
  });

  it("nothing outlives what it is about: a note that goes takes its use and its digest row; a message its use; a digest its rows", async () => {
    const w = await world("cascade");
    await db.query("insert into note_uses (owner_note_id, message_id, agent_id) values ($1, $2, $3)", [w.ownerNote, w.message, w.agent.id]);
    await db.query("insert into note_uses (agent_note_id, message_id, agent_id) values ($1, $2, $3)", [w.agentNote, w.message, w.agent.id]);
    const digest = (await db.query<{ id: string }>("insert into lesson_digests (agent_id, owner_id, week, text, items_total) values ($1, $2, '2026-12-08', '两件事。', 2) returning id", [w.agent.id, w.owner.id])).rows[0]!.id;
    await db.query("insert into lesson_digest_items (digest_id, owner_note_id) values ($1, $2)", [digest, w.ownerNote]);
    await db.query("insert into lesson_digest_items (digest_id, agent_note_id) values ($1, $2)", [digest, w.agentNote]);

    await db.query("delete from owner_notes where id = $1", [w.ownerNote]);
    expect([await n("note_uses"), await n("lesson_digest_items")]).toEqual([1, 1]);
    await db.query("delete from messages where id = $1", [w.message]);
    expect(await n("note_uses")).toBe(0);
    await db.query("delete from lesson_digests where id = $1", [digest]);
    expect(await n("lesson_digest_items")).toBe(0);
    // Every reference to a principal cascades too (an account or an Agent that is really deleted takes its rows).
    const rules = await db.query<{ t: string; rule: string }>(
      `select c.conrelid::regclass::text as t, c.confdeltype as rule from pg_constraint c
        where c.contype = 'f' and c.conrelid in ('note_uses'::regclass, 'lesson_digests'::regclass, 'lesson_digest_items'::regclass)`,
    );
    expect(rules.rows.length).toBe(9);
    expect(rules.rows.every((r) => r.rule === "c")).toBe(true);
  });

  it("Down drops the tables and the column; Up puts them back, empty", async () => {
    const w = await world("down");
    await db.query("insert into note_uses (owner_note_id, message_id, agent_id) values ($1, $2, $3)", [w.ownerNote, w.message, w.agent.id]);
    try {
      await undoAfter(url, NAME);
      await undoMigration(url, NAME, sure);
      expect(await last()).toBe(BEFORE);
      expect([await tables(), await hasColumn()]).toEqual([[], false]);
      // The note and the message it pointed at are untouched.
      expect((await db.query("select 1 from owner_notes where id = $1", [w.ownerNote])).rowCount).toBe(1);
      await runMigrations(url, { quiet: true });
      expect(await last()).toBe(lastMigration());
      expect([await tables(), await hasColumn()]).toEqual([["lesson_digest_items", "lesson_digests", "note_uses"], true]);
      expect(await n("note_uses")).toBe(0);
    } finally {
      await runMigrations(url, { quiet: true });
    }
  });
});
