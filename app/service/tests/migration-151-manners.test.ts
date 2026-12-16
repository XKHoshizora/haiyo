import { afterAll, describe, expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { api, signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { lastMigration, migrationBefore, undoAfter } from "./helpers/migrations.ts";

/**
 * Migration 151 (越用越懂你, slice 1): `agent_manners` and `agent_manner_lines` — how an owner likes an Agent to speak to them, and the
 * messages of theirs it rests on. Nothing in them outlives the Agent or the message. Through the real runner on this database; whatever
 * happens the last step puts every migration back.
 */
const { app, db } = useApp({ env: SITE_ENV, agentWorker: false });
const url = testDatabaseUrl();
const NAME = "151_manners";
const BEFORE = migrationBefore(NAME);

afterAll(async () => {
  await runMigrations(url, { quiet: true });
});

const last = async () => (await db.query<{ name: string }>("select name from pgmigrations order by run_on desc, id desc limit 1")).rows[0]!.name;
const tables = async () =>
  (await db.query<{ t: string }>("select table_name as t from information_schema.tables where table_schema = 'public' and table_name like 'agent_manner%' order by 1")).rows.map((r) => r.t);
const n = async (table: string, agent: string) =>
  (await db.query<{ n: number }>(table === "agent_manners" ? "select count(*)::int as n from agent_manners where agent_id = $1" : "select count(*)::int as n from agent_manner_lines l join agent_manners a on a.id = l.manner_id where a.agent_id = $1", [agent])).rows[0]!.n;

async function world(tag: string) {
  const owner = await signUp(app, `m148_${tag}`);
  const agent = (await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" }, persona: "简短。" })) as { id: string; conversationId: string };
  const sent = await api(app, owner, "POST", `/api/conversations/${agent.conversationId}/messages`, { text: "太长了", clientTxn: `m148-${tag}` });
  const message = (await db.query<{ id: string }>("select id::text as id from messages where conversation_id = $1 and seq = $2", [agent.conversationId, sent.json.message.seq])).rows[0]!.id;
  const manner = async (text: string, against: string | null = null) =>
    (await db.query<{ id: string }>("insert into agent_manners (agent_id, direction, text, against_id, form) values ($1, 'shorter', $2, $3, 0.9) returning id", [agent.id, text, against])).rows[0]!.id;
  return { owner, agent, message, manner };
}

describe("151: how an owner likes to be spoken to", () => {
  it("is applied: a wish of a known kind, never without its wording's score, not in force until it is, resting on a message once; its Down is declared", async () => {
    expect(await last()).toBe(lastMigration());
    const w = await world("shape");
    const id = await w.manner("短一点");
    expect((await db.query<{ a: Date | null }>("select active_since as a from agent_manners where id = $1", [id])).rows[0]!.a).toBeNull();
    await expect(db.query("insert into agent_manners (agent_id, direction, text, form) values ($1, 'louder', '大声点', 0.9)", [w.agent.id])).rejects.toThrow(/direction_check/);
    await expect(db.query("insert into agent_manners (agent_id, direction, text) values ($1, 'shorter', '短一点')", [w.agent.id])).rejects.toThrow(/null value in column "form"/);
    await expect(db.query("insert into agent_manners (agent_id, direction, text, form) values ($1, 'shorter', '短一点', 1.5)", [w.agent.id])).rejects.toThrow(/form_check/);
    await expect(w.manner("")).rejects.toThrow(/text_check/);
    await db.query("insert into agent_manner_lines (manner_id, message_id, score) values ($1, $2, 0.9)", [id, w.message]);
    await expect(db.query("insert into agent_manner_lines (manner_id, message_id) values ($1, $2)", [id, w.message])).rejects.toThrow(/agent_manner_lines_pkey/);
    await expect(db.query("insert into agent_manner_lines (manner_id, message_id, score) values ($1, $2, 1.5)", [await w.manner("再短"), w.message])).rejects.toThrow(/score_check/);
    expect(DOWN_REMOVES[NAME] ?? "").toMatch(/agent_manners.*agent_manner_lines/);
  });

  it("nothing outlives what it is about: a message takes its line, a wish its lines, and the one that was against it stays, against nothing", async () => {
    const w = await world("cascade");
    const a = await w.manner("短一点");
    const against = await w.manner("长一点", a);
    for (const id of [a, against]) await db.query("insert into agent_manner_lines (manner_id, message_id) values ($1, $2)", [id, w.message]);
    await db.query("delete from agent_manners where id = $1", [a]);
    expect([await n("agent_manners", w.agent.id), await n("agent_manner_lines", w.agent.id)]).toEqual([1, 1]);
    expect((await db.query<{ x: string | null }>("select against_id as x from agent_manners where id = $1", [against])).rows[0]!.x).toBeNull();
    await db.query("delete from messages where id = $1", [w.message]);
    expect([await n("agent_manners", w.agent.id), await n("agent_manner_lines", w.agent.id)]).toEqual([1, 0]);
    const rules = await db.query<{ rule: string }>(
      "select c.confdeltype as rule from pg_constraint c where c.contype = 'f' and c.conrelid in ('agent_manners'::regclass, 'agent_manner_lines'::regclass) order by 1",
    );
    expect(rules.rows.map((r) => r.rule)).toEqual(["c", "c", "c", "n"]);
  });

  it("Down drops both tables and touches nothing else; Up puts them back, empty", async () => {
    const w = await world("down");
    await w.manner("短一点");
    try {
      await undoAfter(url, NAME);
      await undoMigration(url, NAME, { quiet: true, confirmed: true });
      expect([await last(), await tables()]).toEqual([BEFORE, []]);
      expect((await db.query("select 1 from messages where id = $1", [w.message])).rowCount).toBe(1);
      await runMigrations(url, { quiet: true });
      expect([await last(), await tables()]).toEqual([lastMigration(), ["agent_manner_lines", "agent_manners"]]);
      expect(await n("agent_manners", w.agent.id)).toBe(0);
    } finally {
      await runMigrations(url, { quiet: true });
    }
  });
});
