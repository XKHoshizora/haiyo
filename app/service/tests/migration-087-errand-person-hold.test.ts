import { afterAll, describe, expect, it } from "vitest";
import { ensureSocial } from "../src/conversations/store.ts";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { signUp } from "./helpers/actors.ts";
import { mustCreateAgent } from "./helpers/agents.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { lastMigration, migrationBefore, undoAfter } from "./helpers/migrations.ts";

/**
 * Migration 087 (an errand to a person, the integrated fix round: a supplement held like an opening; what a person thread's run was written
 * on): `errand_extensions.held_text`, `held_cited`, `held_run`, `hold_until` (all four or none, only on a `passed` row) and
 * `agent_runs.errand_wrote_on`. Down refuses, changing nothing, while a supplement is held on an open errand; otherwise it drops what Up
 * added. Through the real runner on this database; whatever happens, the last step puts every migration back.
 */
const { app, db } = useApp({ agentWorker: false });
const url = testDatabaseUrl();
const sure = { quiet: true, confirmed: true } as const;
const NAME = "087_errand_person_hold";
const BEFORE = migrationBefore(NAME);

afterAll(async () => {
  await runMigrations(url, { quiet: true });
});

const last = async () => (await db.query<{ name: string }>("select name from pgmigrations order by run_on desc, id desc limit 1")).rows[0]!.name;
const column = async (table: string, name: string) =>
  (await db.query("select 1 from information_schema.columns where table_schema = 'public' and table_name = $1 and column_name = $2", [table, name])).rowCount === 1;
const picture = async () => ({
  heldText: await column("errand_extensions", "held_text"),
  heldCited: await column("errand_extensions", "held_cited"),
  heldRun: await column("errand_extensions", "held_run"),
  holdUntil: await column("errand_extensions", "hold_until"),
  wroteOn: await column("agent_runs", "errand_wrote_on"),
});
const UP = { heldText: true, heldCited: true, heldRun: true, holdUntil: true, wroteOn: true };
const DOWN = { heldText: false, heldCited: false, heldRun: false, holdUntil: false, wroteOn: false };

/** An open person errand of a new owner's Agent with an extension row `passed` at revision 1; its id. */
async function passedExtension(tag: string): Promise<string> {
  const a = await signUp(app, `m87a_${tag}`);
  const p = await signUp(app, `m87p_${tag}`);
  const x = (await mustCreateAgent(app, a)).id as string;
  const own = (await db.query<{ c: string }>("select conversation_id as c from agent_conversations where agent_id = $1", [x])).rows[0]!.c;
  const s = await db.tx(async (t) => (await ensureSocial(t, p.id, x)).conversationId);
  const { rows } = await db.query<{ id: string }>(
    `insert into errands (owner_id, initiator_id, target_id, target_owner_id, own_conversation_id, conversation_id, strong, state, opened_at, target_kind)
     values ($1, $2, $3, $3, $4, $5, true, 'open', now(), 'person') returning id`,
    [a.id, x, p.id, own, s],
  );
  await db.query("insert into errand_extensions (errand_id, revision, call_seqs, state) values ($1, 1, '{}', 'passed')", [rows[0]!.id]);
  return rows[0]!.id;
}
const hold = (id: string) =>
  db.query("update errand_extensions set held_text = 't', held_run = gen_random_uuid(), hold_until = now() + interval '10 seconds' where errand_id = $1", [id]);

describe("087: a person errand's held supplement", () => {
  it("is applied (the last migration or under later ones) and has added everything; its Down is declared", async () => {
    expect(await last()).toBe(lastMigration());
    expect(await picture()).toEqual(UP);
    const removes = DOWN_REMOVES[NAME] ?? "";
    expect(removes).toMatch(/REFUSES/);
    expect(removes).toMatch(/held_text/);
    expect(removes).toMatch(/errand_wrote_on/);
    expect(removes).toMatch(/must be undone before 086/);
  });

  it("Up: all four held columns or none, only on a passed row", async () => {
    const id = await passedExtension("up");
    await expect(db.query("update errand_extensions set held_text = 't' where errand_id = $1", [id])).rejects.toThrow(/errand_extensions_held/);
    await expect(db.query("update errand_extensions set held_cited = '{}'::jsonb where errand_id = $1", [id])).rejects.toThrow(/errand_extensions_held/);
    await hold(id);
    await expect(db.query("update errand_extensions set state = 'posted' where errand_id = $1", [id])).rejects.toThrow(/errand_extensions_held/);
    await db.query("update errand_extensions set held_text = null, held_run = null, hold_until = null, state = 'posted' where errand_id = $1", [id]);
  });

  it("Down REFUSES while a supplement is held on an open errand — nothing changed; once its errand ended it drops what Up added; Up again gives the same", async () => {
    try {
      // (The later migrations are taken back first: 097's Down refuses while a person card is open.)
      await undoAfter(url, NAME);
      const id = await passedExtension("down");
      await hold(id);
      await expect(undoMigration(url, NAME, sure)).rejects.toThrow(/087 Down refused: 1 held supplement/);
      expect(await last()).toBe(NAME);
      expect(await picture()).toEqual(UP);
      await db.query("update errands set state = 'ended', end_reason = 'cancelled' where id = $1", [id]);
      await undoMigration(url, NAME, sure);
      expect(await last()).toBe(BEFORE);
      expect(await picture()).toEqual(DOWN);
      await runMigrations(url, { quiet: true });
      expect(await last()).toBe(lastMigration());
      expect(await picture()).toEqual(UP);
    } finally {
      await runMigrations(url, { quiet: true });
    }
  }, 120_000);
});
