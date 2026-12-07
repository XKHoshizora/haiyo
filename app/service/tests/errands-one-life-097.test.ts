import { afterAll, describe, expect, it } from "vitest";
import { ensureSocial } from "../src/conversations/store.ts";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent } from "./helpers/agents.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { lastMigration, migrationBefore, undoAfter } from "./helpers/migrations.ts";

/**
 * Migration 097 (a person card has one life: docs/design/2026-12-08-person-card-one-life.md, revision 2, §8 — the page calls it 096; this
 * lane's number is 097, after 093–096 of the lanes that merge before it): `errands.person_last_at` backfilled from the card's tagged
 * messages; the old code's reopened cards legacy-closed (`done`, unfixed obligations and queued turn/extension/interim runs gone, a fixed
 * `late` where the person said more than the reports reached); every unposted supplement of a done card removed and told
 * (`supplement_unsent`); the live counters of the ordinary open cards rebased; the version raised on every row touched; no Agent errand
 * read or changed. Down REFUSES while a person card is open or done inside 720 hours; otherwise it drops the column. Each legacy shape is
 * written as the code before 097 wrote it, on the schema under 097, then Up runs through the real runner. Synthetic data.
 */
const { app, db } = useApp({ agentWorker: false });
const url = testDatabaseUrl();
const sure = { quiet: true, confirmed: true } as const;
const NAME = "097_person_card_one_life";
const BEFORE = migrationBefore(NAME);

afterAll(async () => {
  await runMigrations(url, { quiet: true });
});

const last = async () => (await db.query<{ name: string }>("select name from pgmigrations order by run_on desc, id desc limit 1")).rows[0]!.name;
const hasColumn = async () =>
  (await db.query("select 1 from information_schema.columns where table_schema = 'public' and table_name = 'errands' and column_name = 'person_last_at'")).rowCount === 1;

interface World {
  a: Actor;
  p: Actor;
  x: string;
  own: string;
  s: string;
  /** S's last seq when the world was made (its own first messages): every fixture seq is after it. */
  base: number;
}
async function world(tag: string): Promise<World> {
  const a = await signUp(app, `m97a_${tag}`);
  const p = await signUp(app, `m97p_${tag}`);
  const x = (await mustCreateAgent(app, a)).id as string;
  const own = (await db.query<{ c: string }>("select conversation_id as c from agent_conversations where agent_id = $1", [x])).rows[0]!.c;
  const s = await db.tx(async (t) => (await ensureSocial(t, p.id, x)).conversationId);
  const base = (await db.query<{ n: number }>("select coalesce(max(seq), 0)::int as n from messages where conversation_id = $1", [s])).rows[0]!.n;
  return { a, p, x, own, s, base };
}
/** A person card of A's X to P in S as the code before 097 wrote it; its id. */
async function card(w: World, o: { state: string; endSeq?: number | null; opened?: string; extra?: string; values?: unknown[] }): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `insert into errands (owner_id, initiator_id, target_id, target_owner_id, own_conversation_id, conversation_id, strong, state, opened_at, end_seq, target_kind, version)
     values ($1, $2, $3, $3, $4, $5, true, $6, now() - $7::interval, $8, 'person', 1000) returning id`,
    [w.a.id, w.x, w.p.id, w.own, w.s, o.state, o.opened ?? "2 hours", o.endSeq ?? null],
  );
  return rows[0]!.id;
}
/** Message `seq` in S by `sender`, tagged with `tag` (or not), `ago` before now; the opening carries its client_txn. */
async function msg(w: World, seq: number, sender: string, tag: string | null, ago: string, opening = false): Promise<void> {
  await db.query(
    `insert into messages (conversation_id, seq, sender_id, kind, body, errand_reply_of, client_txn, created_at)
     values ($1, $2, $3, 'text', '{"text":"t"}'::jsonb, $4, $5, now() - $6::interval)`,
    [w.s, w.base + seq, sender, tag, opening && tag ? `errand:${tag}:opening` : null, ago],
  );
}
const run = async (w: World, id: string, step: string, status: string, turn: number | null = null, report: string | null = null) =>
  (await db.query<{ id: string }>(
    `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, errand_id, errand_step, errand_report, errand_turn, errand_revision)
     values ('reply', $1, $2, $3, $4, $4, 'own', 'human', 1, $5, $6, $7, $8, 0) returning id`,
    [status, w.s, w.x, w.a.id, id, step, report, turn],
  )).rows[0]!.id;
const owe = (id: string, kind: string, revision = 0, upto: number | null = null) =>
  db.query("insert into errand_obligations (errand_id, side, kind, revision, upto_seq) values ($1, 'initiator', $2, $3, $4)", [id, kind, revision, upto]);
/** An unposted supplement at revision 1 (its instruction, its owed extension, its retry mark; held when `held`). */
async function supplement(w: World, id: string, state: "staged" | "passed", held = false): Promise<void> {
  const askRun = (await db.query<{ id: string }>(
    "insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, finished_at) values ('reply', 'done', $1, $2, $3, $3, 'own', 'human', now()) returning id",
    [w.own, w.x, w.a.id],
  )).rows[0]!.id;
  await db.query(
    "insert into errand_instructions (own_conversation_id, max_seq, call_seqs, ask_run_id, outcome, errand_id, revision, matched_id) values ($1, 900, array[900::bigint], $2, 'extended', $3, 1, $4)",
    [w.own, askRun, id, w.p.id],
  );
  await db.query("insert into errand_extensions (errand_id, revision, call_seqs, state) values ($1, 1, '{900}', $2)", [id, state]);
  if (state === "passed") await owe(id, "extension", 1);
  if (held) await db.query("update errand_extensions set held_text = 't', held_run = gen_random_uuid(), hold_until = now() + interval '10 seconds' where errand_id = $1", [id]);
  await db.query("insert into errand_marks (key) values ($1)", [`errand-extension-retry:${id}:1`]);
  await db.query("update errands set notes_revision = 1 where id = $1", [id]);
}
const row = async (id: string) =>
  (await db.query(
    `select state, next_side, initiator_turns, target_turns, initiator_fuse, target_fuse, consulting, unsure_run, initiator_consults, target_consults,
            provisional, notes_revision, version::text as version, ${(await hasColumn()) ? "person_last_at" : "null as person_last_at"} from errands where id = $1`,
    [id],
  )).rows[0] as Record<string, unknown>;
const owed = async (id: string) =>
  (await db.query<{ kind: string; upto: number | null }>("select kind, upto_seq::int as upto from errand_owed where errand_id = $1 order by kind", [id])).rows;
const runs = async (id: string) =>
  (await db.query<{ step: string; status: string; error: string | null; turn: number | null }>(
    "select errand_step as step, status, error, errand_turn as turn from agent_runs where errand_id = $1 order by created_at, id",
    [id],
  )).rows;
const lines = async (id: string) =>
  (await db.query<{ code: string }>("select code from errand_deliveries where errand_id = $1 and kind = 'line' order by created_at", [id])).rows.map((r) => r.code);
const tsOf = async (w: World, seq: number) => (await db.query<{ at: Date }>("select created_at as at from messages where conversation_id = $1 and seq = $2", [w.s, w.base + seq])).rows[0]!.at;

describe("097: a person card has one life", () => {
  it("is applied (the last migration or under later ones) and adds person_last_at; its Down is declared (it refuses, what it drops, the instance stopped)", async () => {
    expect(await last()).toBe(lastMigration());
    expect(await hasColumn()).toBe(true);
    const removes = DOWN_REMOVES[NAME] ?? "";
    expect(removes).toMatch(/REFUSES/);
    expect(removes).toMatch(/person_last_at/);
    expect(removes).toMatch(/720 hours/);
    expect(removes).toMatch(/Stop the instance and its workers/);
    expect(removes).toMatch(/must be undone before the migration right under it/);
  });

  it("Up on every legacy shape: the backfill, the reopened card closed, the unposted supplements removed and told, the open counters rebased, an Agent errand untouched", async () => {
    try {
      await undoAfter(url, NAME);
      await undoMigration(url, NAME, sure);
      expect(await last()).toBe(BEFORE);
      expect(await hasColumn()).toBe(false);

      // (a) An ordinary open card: X's opening (1), P (2), X (3), P (4), X (5), P (6), P untagged (7); X's step owed and queued; the old
      // counting's counters (P's every message counted, A's words too) and routing marks.
      const wa = await world("open");
      const open = await card(wa, { state: "open" });
      await msg(wa, 1, wa.x, open, "100 minutes", true);
      await msg(wa, 2, wa.p.id, open, "90 minutes");
      await msg(wa, 3, wa.x, open, "80 minutes");
      await msg(wa, 4, wa.p.id, open, "70 minutes");
      await msg(wa, 5, wa.x, open, "60 minutes");
      await msg(wa, 6, wa.p.id, open, "50 minutes");
      await msg(wa, 7, wa.p.id, null, "40 minutes");
      await db.query(
        "update errands set initiator_turns = 5, target_turns = 4, initiator_fuse = 7, target_fuse = 6, consulting = 'initiator', unsure_run = 2, initiator_consults = 1, target_consults = 1, next_side = 'initiator' where id = $1",
        [open],
      );
      await owe(open, "step");
      await run(wa, open, "step", "queued", 6);

      // (b) A reopened legacy card: settled at seq 4 (its final written, endpoint 4), P answered again (5, 7), X (6); X's step owed and
      // queued, an interim owed, a held supplement passed at revision 1.
      const wb = await world("reopened");
      const reopened = await card(wb, { state: "open", endSeq: 4 });
      await msg(wb, 1, wb.x, reopened, "100 minutes", true);
      await msg(wb, 2, wb.p.id, reopened, "90 minutes");
      await msg(wb, 3, wb.x, reopened, "80 minutes");
      await msg(wb, 4, wb.p.id, reopened, "70 minutes");
      await msg(wb, 5, wb.p.id, reopened, "60 minutes");
      await msg(wb, 6, wb.x, reopened, "50 minutes");
      await msg(wb, 7, wb.p.id, reopened, "40 minutes");
      await msg(wb, 8, wb.p.id, null, "30 minutes");
      await db.query("insert into errand_reports (errand_id, side, n, kind, text, upto_seq) values ($1, 'initiator', 1, 'final', 'r', $2)", [reopened, wb.base + 4]);
      await owe(reopened, "step");
      await owe(reopened, "interim");
      // (One active run per Agent and conversation: the step's.)
      await run(wb, reopened, "step", "queued", 3);
      await supplement(wb, reopened, "passed", true);

      // (c) A done card with a staged supplement (its reports reached everything P said): removed and told; no late.
      const wc = await world("done");
      const done = await card(wc, { state: "done", endSeq: 2 });
      await msg(wc, 1, wc.x, done, "100 minutes", true);
      await msg(wc, 2, wc.p.id, done, "90 minutes");
      await db.query("insert into errand_reports (errand_id, side, n, kind, text, upto_seq) values ($1, 'initiator', 1, 'final', 'r', $2)", [done, wc.base + 2]);
      await supplement(wc, done, "staged");

      // (d) An Agent errand, open, with the same marks: nothing of it is read or changed.
      const wd = await world("agent");
      const b = await signUp(app, "m97b_agent");
      const y = (await mustCreateAgent(app, b)).id as string;
      const agent = (await db.query<{ id: string }>(
        `insert into errands (owner_id, initiator_id, target_id, target_owner_id, own_conversation_id, conversation_id, strong, state, opened_at, target_kind, version,
                              initiator_turns, target_turns, initiator_fuse, target_fuse, consulting, unsure_run)
         values ($1, $2, $3, $4, $5, $6, true, 'open', now() - interval '1 hour', 'agent', 1000, 3, 2, 4, 2, 'initiator', 1) returning id`,
        [wd.a.id, wd.x, y, b.id, wd.own, wd.s],
      )).rows[0]!.id;
      const agentBefore = await row(agent);

      await runMigrations(url, { quiet: true });
      expect(await last()).toBe(lastMigration());

      // (a) the backfill and the rebase: n = 2 posts of X's after the opening, p = 1 (a step owed and queued).
      const a1 = await row(open);
      expect(a1).toMatchObject({ state: "open", initiator_turns: 2, initiator_fuse: 2, target_turns: 3, target_fuse: 3, consulting: null, unsure_run: 0, initiator_consults: 0, target_consults: 0, provisional: false });
      expect((a1.person_last_at as Date).getTime()).toBe((await tsOf(wa, 6)).getTime());
      expect(BigInt(a1.version as string)).toBeGreaterThan(1000n);
      expect(await runs(open)).toEqual([{ step: "step", status: "queued", error: null, turn: 3 }]);
      expect(await owed(open)).toEqual([{ kind: "step", upto: null }]);

      // (b) legacy-closed: done, nobody's turn; unfixed obligations gone; the step and interim runs cancelled; one late fixed at S's last
      // seq (P's 5 and 7 lie beyond the final's endpoint 4); the supplement removed and told.
      const b1 = await row(reopened);
      expect(b1).toMatchObject({ state: "done", next_side: null, notes_revision: 0 });
      expect((b1.person_last_at as Date).getTime()).toBe((await tsOf(wb, 7)).getTime());
      expect(BigInt(b1.version as string)).toBeGreaterThan(1000n);
      expect(await owed(reopened)).toEqual([{ kind: "late", upto: wb.base + 8 }]);
      expect((await runs(reopened)).map((r) => [r.step, r.status, r.error])).toEqual([["step", "cancelled", "errand_ended"]]);
      expect((await db.query("select 1 from errand_extensions where errand_id = $1", [reopened])).rowCount).toBe(0);
      expect((await db.query("select revision from errand_instructions where errand_id = $1", [reopened])).rows).toEqual([{ revision: null }]);
      expect((await db.query("select 1 from errand_marks where key = $1", [`errand-extension-retry:${reopened}:1`])).rowCount).toBe(0);
      expect(await lines(reopened)).toEqual(["supplement_unsent"]);

      // (c) the done card: supplement removed and told once, nothing owed, still done.
      const c1 = await row(done);
      expect(c1).toMatchObject({ state: "done", notes_revision: 0 });
      expect(await owed(done)).toEqual([]);
      expect((await db.query("select 1 from errand_extensions where errand_id = $1", [done])).rowCount).toBe(0);
      expect(await lines(done)).toEqual(["supplement_unsent"]);

      // (d) the Agent errand: as it was, person_last_at null.
      expect(await row(agent)).toEqual({ ...agentBefore, person_last_at: null });
    } finally {
      await runMigrations(url, { quiet: true });
    }
  }, 120_000);

  it("review #2: a reopened card whose late at S's last seq was REFUSED (discharged by its told line), nothing written since — Up does not owe it again and does not fail on the delivery key", async () => {
    try {
      await undoAfter(url, NAME);
      await undoMigration(url, NAME, sure);
      expect(await last()).toBe(BEFORE);

      // Settled at seq 2 (its final, endpoint 2), P answered again (3); the old code owed a late at S's last seq (3) and refused it
      // (X paused, say): the refusal's line written for that key and stored in A–X, the late discharged by it. Nothing in S since.
      const w = await world("refused-late");
      const id = await card(w, { state: "open", endSeq: 2 });
      await msg(w, 1, w.x, id, "100 minutes", true);
      await msg(w, 2, w.p.id, id, "90 minutes");
      await msg(w, 3, w.p.id, id, "80 minutes");
      await db.query("insert into errand_reports (errand_id, side, n, kind, text, upto_seq) values ($1, 'initiator', 1, 'final', 'r', $2)", [id, w.base + 2]);
      await db.tx(async (t) => {
        const upto = w.base + 3;
        const ob = (await t.query<{ id: string; key: string }>(
          "insert into errand_obligations (errand_id, side, kind, revision, upto_seq) values ($1, 'initiator', 'late', 0, $2) returning id, delivery_key as key",
          [id, upto],
        )).rows[0]!;
        const line = (await t.query<{ id: string }>(
          "insert into errand_deliveries (errand_id, owner_id, agent_id, kind, code, n, owed_key) values ($1, $2, $3, 'line', 'paused', 1, $4) returning id",
          [id, w.a.id, w.x, ob.key],
        )).rows[0]!.id;
        await t.query("update errand_obligations set refused_at = now(), line_id = $2 where id = $1", [ob.id, line]);
        const seq = (await t.query<{ n: number }>("select coalesce(max(seq), 0)::int + 1 as n from messages where conversation_id = $1", [w.own])).rows[0]!.n;
        const m = (await t.query<{ id: string }>(
          "insert into messages (conversation_id, seq, sender_id, kind, body, client_txn) values ($1, $2, $3, 'text', '{\"text\":\"t\"}'::jsonb, $4) returning id",
          [w.own, seq, w.x, `errand:${id}:line:paused:1`],
        )).rows[0]!.id;
        await t.query("update errand_deliveries set message_id = $2 where id = $1", [line, m]);
        await t.query("update errand_obligations set refusal_line_id = $2 where id = $1", [ob.id, line]);
      });
      expect(await owed(id)).toEqual([]);

      await runMigrations(url, { quiet: true });
      expect(await last()).toBe(lastMigration());
      expect(await row(id)).toMatchObject({ state: "done", next_side: null });
      // (The refused late stands, discharged; no second late at the same endpoint.)
      expect(await owed(id)).toEqual([]);
      expect((await db.query("select 1 from errand_obligations where errand_id = $1 and kind = 'late'", [id])).rowCount).toBe(1);
    } finally {
      await runMigrations(url, { quiet: true });
    }
  }, 120_000);

  it("Down REFUSES while a person card is open, and while one is done inside 720 hours — nothing changed; otherwise it drops the column; Up again adds it", async () => {
    const wa = await world("down-open");
    const open = await card(wa, { state: "open" });
    const wb = await world("down-done");
    const done = await card(wb, { state: "done", endSeq: 1 });
    try {
      await undoAfter(url, NAME);
      await expect(undoMigration(url, NAME, sure)).rejects.toThrow(/097 Down refused \(1: an open errand to a person\): 1 errand/);
      expect(await last()).toBe(NAME);
      expect(await hasColumn()).toBe(true);

      await db.query("update errands set state = 'ended', end_reason = 'cancelled' where id = $1", [open]);
      await expect(undoMigration(url, NAME, sure)).rejects.toThrow(/097 Down refused \(2: a done errand to a person inside 720 hours\): 1 errand/);
      expect(await last()).toBe(NAME);

      // Its last update (not its opening) is what is read: an old opening with a recent update still refuses.
      await db.query("update errands set opened_at = now() - interval '800 hours', person_last_at = now() - interval '10 hours' where id = $1", [done]);
      await expect(undoMigration(url, NAME, sure)).rejects.toThrow(/097 Down refused \(2/);
      await db.query("update errands set person_last_at = now() - interval '721 hours' where id = $1", [done]);
      await undoMigration(url, NAME, sure);
      expect(await last()).toBe(BEFORE);
      expect(await hasColumn()).toBe(false);

      await runMigrations(url, { quiet: true });
      expect(await last()).toBe(lastMigration());
      expect(await hasColumn()).toBe(true);
    } finally {
      await runMigrations(url, { quiet: true });
    }
  }, 120_000);
});
