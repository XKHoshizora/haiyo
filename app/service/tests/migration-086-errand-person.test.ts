import { afterAll, describe, expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent } from "./helpers/agents.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { lastMigration, migrationBefore, undoAfter } from "./helpers/migrations.ts";

/**
 * Migration 086 (an errand to a person: docs/design/2026-12-04-errand-to-person.md, Revision 2, R2-3; build notes N1): `errands.target_kind`
 * (`agent` | `person`; a person's target is its own target owner), one live person errand per (owner, person), the end causes `unreachable`,
 * `declined`, `no_reply`, and `messages.errand_reply_of` with its index. Down refuses, changing nothing, while a person errand or a tagged
 * message exists (it would have to destroy them); otherwise it drops what Up added and puts the old end-cause check back. Through the real
 * runner on this database; whatever happens, the last step puts every migration back.
 */
const { app, db } = useApp({ agentWorker: false });
const url = testDatabaseUrl();
const sure = { quiet: true, confirmed: true } as const;
const NAME = "086_errand_person";
const BEFORE = migrationBefore(NAME);

afterAll(async () => {
  await runMigrations(url, { quiet: true });
});

const last = async () => (await db.query<{ name: string }>("select name from pgmigrations order by run_on desc, id desc limit 1")).rows[0]!.name;
const column = async (table: string, name: string) =>
  (await db.query("select 1 from information_schema.columns where table_schema = 'public' and table_name = $1 and column_name = $2", [table, name])).rowCount === 1;
const relation = async (name: string) => (await db.query<{ t: string | null }>("select to_regclass($1)::text as t", [`public.${name}`])).rows[0]!.t !== null;
const picture = async () => ({
  targetKind: await column("errands", "target_kind"),
  replyOf: await column("messages", "errand_reply_of"),
  replyIndex: await relation("messages_errand_reply_of"),
  livePerson: await relation("errands_one_live_person"),
});
const UP = { targetKind: true, replyOf: true, replyIndex: true, livePerson: true };
const DOWN = { targetKind: false, replyOf: false, replyIndex: false, livePerson: false };
/** 086 as the last migration applied, then undone (refused or not). */
const undo = async () => {
  await undoAfter(url, NAME);
  await undoMigration(url, NAME, sure);
};

interface World {
  a: Actor;
  p: Actor;
  x: string;
  own: string;
}
async function world(tag: string): Promise<World> {
  const a = await signUp(app, `m86a_${tag}`);
  const p = await signUp(app, `m86p_${tag}`);
  const x = (await mustCreateAgent(app, a)).id as string;
  const own = (await db.query<{ c: string }>("select conversation_id as c from agent_conversations where agent_id = $1", [x])).rows[0]!.c;
  return { a, p, x, own };
}
/** An errand row of A's X toward `target` (owner `targetOwner`), `kind`, `state`; its id. */
async function errand(w: World, o: { kind: string; state: string; cause: string | null }): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `insert into errands (owner_id, initiator_id, target_id, target_owner_id, own_conversation_id, strong, state, end_reason, end_cause, target_kind)
     values ($1, $2, $3, $3, $4, true, $5, case when $5 = 'ended' then 'unavailable' end, $6::text, $7) returning id`,
    [w.a.id, w.x, w.p.id, w.own, o.state, o.cause, o.kind],
  );
  return rows[0]!.id;
}

describe("086: an errand to a person", () => {
  it("is applied (the last migration or under the folder's later ones) and has added everything; its Down is declared (it refuses, and what it drops)", async () => {
    expect(await last()).toBe(lastMigration());
    expect(await picture()).toEqual(UP);
    const removes = DOWN_REMOVES[NAME] ?? "";
    expect(removes).toMatch(/REFUSES/);
    expect(removes).toMatch(/target_kind/);
    expect(removes).toMatch(/errand_reply_of/);
    expect(removes).toMatch(/must be undone before 085/);
  });

  it("Up: an existing errand reads `agent`; a person's target is its own target owner; one live person errand per owner and person; the new causes and nothing else", async () => {
    const w = await world("up");
    try {
      await undo();
      expect(await last()).toBe(BEFORE);
      expect(await picture()).toEqual(DOWN);
      // An Agent errand as the code before 086 writes it (no target_kind).
      const y = (await mustCreateAgent(app, w.p)).id as string;
      const old = (
        await db.query<{ id: string }>(
          `insert into errands (owner_id, initiator_id, target_id, target_owner_id, own_conversation_id, strong, state) values ($1, $2, $3, $4, $5, true, 'drafting') returning id`,
          [w.a.id, w.x, y, w.p.id, w.own],
        )
      ).rows[0]!.id;
      await runMigrations(url, { quiet: true });
      expect(await last()).toBe(lastMigration());
      expect((await db.query<{ k: string }>("select target_kind as k from errands where id = $1", [old])).rows[0]!.k).toBe("agent");

      // A person errand: target = target owner = P.
      await db.query("update errands set state = 'ended', end_reason = 'withdrawn' where id = $1", [old]);
      const insert = (state: string, target = w.p.id, targetOwner = w.p.id, kind = "person") =>
        db.query(
          `insert into errands (owner_id, initiator_id, target_id, target_owner_id, own_conversation_id, strong, state, end_reason, target_kind)
           values ($1, $2, $3, $4, $5, true, $6, case when $6 = 'ended' then 'withdrawn' end, $7) returning id`,
          [w.a.id, w.x, target, targetOwner, w.own, state, kind],
        );
      await expect(insert("drafting", y, w.p.id)).rejects.toThrow(/errands_person_target/);
      await expect(insert("drafting", w.p.id, w.p.id, "group")).rejects.toThrow(/errands_target_kind_check/);
      const first = (await insert("drafting")).rows[0]!.id as string;
      // A second live one of A's toward P — from another Agent of A's too — is refused; an ended one is not counted.
      const x2 = (await mustCreateAgent(app, w.a)).id as string;
      await expect(
        db.query(
          `insert into errands (owner_id, initiator_id, target_id, target_owner_id, own_conversation_id, strong, state, target_kind) values ($1, $2, $3, $3, $4, true, 'drafting', 'person')`,
          [w.a.id, x2, w.p.id, w.own],
        ),
      ).rejects.toThrow(/errands_one_live_person/);
      await insert("ended");
      // The end causes: the three new ones are taken, anything else is refused as before.
      for (const cause of ["unreachable", "declined", "no_reply", "switch"]) {
        await db.query("update errands set state = 'ended', end_reason = 'unavailable', end_cause = $2 where id = $1", [first, cause]);
      }
      await expect(db.query("update errands set end_cause = 'bogus' where id = $1", [first])).rejects.toThrow(/errands_end_cause_check/);
      // A message tagged with the errand.
      const m = await db.query<{ id: string }>(
        "insert into messages (conversation_id, seq, sender_id, kind, body, errand_reply_of) values ($1, 999, $2, 'text', '{\"text\":\"t\"}'::jsonb, $3) returning id",
        [w.own, w.a.id, first],
      );
      expect(m.rows).toHaveLength(1);
      await expect(
        db.query("insert into messages (conversation_id, seq, sender_id, kind, body, errand_reply_of) values ($1, 998, $2, 'text', '{}'::jsonb, gen_random_uuid())", [w.own, w.a.id]),
      ).rejects.toThrow(/foreign key/);
    } finally {
      await runMigrations(url, { quiet: true });
    }
  }, 120_000);

  it("Down REFUSES while a person errand exists, or a message tagged for one — nothing changed; once both are gone it drops what Up added and the old causes hold; Up again gives the same", async () => {
    const w = await world("down");
    try {
      await undoAfter(url, NAME);
      const person = await errand(w, { kind: "person", state: "ended", cause: "unreachable" });
      const refused = async (pattern: RegExp) => {
        await expect(undoMigration(url, NAME, sure)).rejects.toThrow(pattern);
        expect(await last()).toBe(NAME);
        expect(await picture()).toEqual(UP);
      };
      await refused(/086 Down refused \(1: an errand to a person\): 1 errand/);
      // The tagged message alone (its errand an Agent's, as no code writes — the refusal reads the column, not the errand).
      const y = (await mustCreateAgent(app, w.p)).id as string;
      await db.query("update errands set target_kind = 'agent', target_id = $2 where id = $1", [person, y]);
      await db.query(
        "insert into messages (conversation_id, seq, sender_id, kind, body, errand_reply_of) values ($1, 999, $2, 'text', '{\"text\":\"t\"}'::jsonb, $3)",
        [w.own, w.a.id, person],
      );
      await db.query("update errands set end_cause = 'switch' where id = $1", [person]);
      await refused(/086 Down refused \(2: a message tagged for an errand\): 1 message/);
      await db.query("update messages set errand_reply_of = null where errand_reply_of = $1", [person]);
      // A cause the old check does not hold, alone.
      await db.query("update errands set end_cause = 'no_reply' where id = $1", [person]);
      await refused(/086 Down refused \(3: an end cause the code before 086 cannot read\): 1 errand/);
      await db.query("update errands set end_cause = 'switch' where id = $1", [person]);

      await undoMigration(url, NAME, sure);
      expect(await last()).toBe(BEFORE);
      expect(await picture()).toEqual(DOWN);
      await expect(db.query("update errands set end_cause = 'unreachable' where id = $1", [person])).rejects.toThrow(/errands_end_cause_check/);

      await runMigrations(url, { quiet: true });
      expect(await last()).toBe(lastMigration());
      expect(await picture()).toEqual(UP);
      expect((await db.query<{ k: string }>("select target_kind as k from errands where id = $1", [person])).rows[0]!.k).toBe("agent");
    } finally {
      await runMigrations(url, { quiet: true });
    }
  }, 120_000);
});
