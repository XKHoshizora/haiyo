import { beforeEach, describe, expect, test } from "vitest";
import { deliver } from "../src/errands/deliver.ts";
import type { Tx } from "../src/db.ts";
import {
  addDelivery,
  addReport,
  claimTurn,
  countMessage,
  disclosedSet,
  endErrand,
  errandOfRun,
  leaseNotesPass,
  owe,
  queueTurn,
  readErrand,
  reportWritten,
  requeueOnce,
  setNotesRevision,
  settleErrand,
  stopListening,
  takeOwed,
} from "../src/errands/store.ts";
import type { EndCause, EndReason, ErrandState, LineCode, Owed, QueuedTurn, Side } from "../src/errands/types.ts";
import { exactTs } from "../src/memory/write.ts";
import { signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent } from "./helpers/agents.ts";
import { writeFinal, seedErrand, setOwed, type SeededErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";


/** `errands/store.ts` (errands Step 0, Task 0.2): all SQL of the errand's row, against the plan's table, column by column. */
const { app, db } = useApp({ agentWorker: false });
const tx = <T>(fn: (t: Tx) => Promise<T>): Promise<T> => db.tx(fn);

let a: Actor;
let b: Actor;
beforeEach(async () => {
  a = await signUp(app, "Alice");
  b = await signUp(app, "Bob");
});

/**
 * `update errands set <sql>` on errand `id`. (084: an assignment `initiator_owed = …` / `target_owed = …` is what that side owes, an
 * `errand_owed` row now: written through `setOwed`, the rest as before.)
 */
async function set(id: string, sql: string, params: unknown[] = []): Promise<void> {
  const owed: Array<[Side, Owed | null]> = [];
  const rest = sql
    .split(/,\s*(?=\w+\s*=)/)
    .filter((part) => {
      const m = /^\s*(initiator|target)_owed\s*=\s*(?:'(\w+)'|null)\s*$/.exec(part);
      if (m) owed.push([m[1] as Side, (m[2] ?? null) as Owed | null]);
      return !m;
    })
    .join(", ");
  if (rest.trim() !== "") await db.query(`update errands set ${rest} where id = $1`, [id, ...params]);
  for (const [side, kind] of owed) await setOwed(db, id, side, kind);
}
/** The errand's row as JSON, with what it owes (084: `errand_owed`, in a fixed order) — so that "nothing changed" still covers it. */
const rowJson = async (id: string) =>
  (
    await db.query<{ j: unknown }>(
      `select to_jsonb(e) || jsonb_build_object('owed', (select coalesce(jsonb_agg(to_jsonb(o) order by o.side, o.kind), '[]'::jsonb) from errand_owed o where o.errand_id = e.id)) as j
         from errands e where id = $1`,
      [id],
    )
  ).rows[0]!.j;
const runsOfErrand = async (id: string) =>
  (await db.query<{ id: string; status: string }>("select id, status from agent_runs where errand_id = $1 order by created_at, id", [id])).rows;
const finishRuns = (id: string) => db.query("update agent_runs set status = 'done', finished_at = now() where errand_id = $1 and status in ('queued', 'running')", [id]);
const lastSeq = async (conversationId: string) =>
  Number((await db.query<{ s: string }>("select coalesce(max(seq), 0)::text as s from messages where conversation_id = $1", [conversationId])).rows[0]!.s);
/** `n` messages more in `conversationId`, sent by `senderId`. */
async function addMessages(conversationId: string, senderId: string, n: number): Promise<void> {
  const from = (await lastSeq(conversationId)) + 1;
  await db.query(
    `insert into messages (conversation_id, seq, sender_id, kind, body) select $1, s, $2, 'text', jsonb_build_object('text', 'm' || s) from generate_series($3::bigint, $4::bigint) s`,
    [conversationId, senderId, from, from + n - 1],
  );
}
/** A run of `agentId` in `conversationId`, active (or not) and of the errand when given. */
async function seedRun(o: { agentId: string; ownerId: string; conversationId: string; status: "queued" | "running" | "done"; errandId?: string; step?: string }): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, started_at, errand_id, errand_step)
     values ('reply', $1, $2, $3, $4, case when $4 <> 'queued' then now() end, $5, $6) returning id`,
    [o.conversationId, o.agentId, o.ownerId, o.status, o.errandId ?? null, o.errandId ? (o.step ?? "step") : null],
  );
  return rows[0]!.id;
}
const ownConversationOf = async (agentId: string) =>
  (await db.query<{ c: string }>("select conversation_id as c from agent_conversations where agent_id = $1", [agentId])).rows[0]!.c;

describe("claimTurn", () => {
  test("each of state, side, turn, revision and thread_seq off by one: false and the row byte-identical; exact: true and counted; again: false", async () => {
    const { errand: e } = await seedErrand(app, { a, b, state: "open" });
    await set(e.id, "next_side = 'target', target_turns = 2, revision = 3, thread_seq = 105, requeued = true");
    const exact = { errandId: e.id, side: "target" as Side, turn: 3, revision: 3, threadSeq: 105, next: "initiator" as Side, idle: false };
    const before = await rowJson(e.id);
    for (const off of [{ side: "initiator" as Side }, { turn: 2 }, { turn: 4 }, { revision: 2 }, { revision: 4 }, { threadSeq: 104 }, { threadSeq: 106 }]) {
      expect(await tx((t) => claimTurn(t, { ...exact, ...off })), JSON.stringify(off)).toBe(false);
      expect(await rowJson(e.id)).toEqual(before);
    }
    for (const state of ["done", "holding"]) {
      await set(e.id, "state = $2", [state]);
      const stateBefore = await rowJson(e.id);
      expect(await tx((t) => claimTurn(t, exact)), state).toBe(false);
      expect(await rowJson(e.id)).toEqual(stateBefore);
    }
    await set(e.id, "state = 'open'");
    expect(await tx((t) => claimTurn(t, exact))).toBe(true);
    const after = (await readErrand(db, e.id))!;
    expect([after.targetTurns, after.initiatorTurns, after.threadSeq, after.nextSide, after.requeued, after.idleSince]).toEqual([3, 0, 106, "initiator", false, null]);
    expect(await tx((t) => claimTurn(t, exact))).toBe(false);
    // `idle`: idle_since is now.
    expect(await tx((t) => claimTurn(t, { ...exact, side: "initiator", turn: 1, threadSeq: 106, next: "target", idle: true }))).toBe(true);
    expect((await readErrand(db, e.id))!.idleSince).toBeInstanceOf(Date);
  });

  test("two at once on two connections: exactly one is true", async () => {
    const { errand: e } = await seedErrand(app, { a, b, state: "open" });
    await set(e.id, "next_side = 'target'");
    const claim = { errandId: e.id, side: "target" as Side, turn: 1, revision: 0, threadSeq: 0, next: "initiator" as Side, idle: false };
    const both = await Promise.all([tx((t) => claimTurn(t, claim)), tx((t) => claimTurn(t, claim))]);
    expect(both.filter(Boolean)).toHaveLength(1);
    expect((await readErrand(db, e.id))!.targetTurns).toBe(1);
  });
});

/** What a marker needs of its errand to be taken: its state, and for the opening's markers a finished notes pass. */
const READY: Record<Owed, { side: Side; state: ErrandState; notes: number }> = {
  opening: { side: "initiator", state: "drafting", notes: 0 },
  rewrite: { side: "initiator", state: "drafting", notes: 0 },
  extension: { side: "initiator", state: "open", notes: 1 },
  step: { side: "initiator", state: "open", notes: -1 },
  interim: { side: "initiator", state: "open", notes: -1 },
  final: { side: "initiator", state: "done", notes: -1 },
  late: { side: "initiator", state: "done", notes: -1 },
  answer: { side: "target", state: "open", notes: -1 },
};
/** Use the configured cap for tests that need more than one turn. */
const TWENTY_TURNS = { turnsPerSide: 20 };
const RUN_TABLE_COLUMNS =`purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq::text as covers_seq,
  call_seqs::text[] as call_seqs, asker_ids::text[] as asker_ids, errand_id, errand_step, errand_report, errand_turn, errand_revision,
  errand_thread_seq, whisper_id, retry_of, greets, origin_seq, not_before`;

describe("queueTurn and takeOwed", () => {
  for (const cross of [false, true]) {
    test.each(Object.keys(READY) as Owed[])(`%s on an idle Agent (${cross ? "cross-owner" : "same owner"}): one run, every column the plan's table`, async (marker) => {
      const ready = READY[marker];
      const seeded = await seedErrand(app, { a, ...(cross ? { b } : {}), state: ready.state });
      const e = seeded.errand;
      await set(e.id, "notes_revision = $2, initiator_turns = 4, target_turns = 2", [ready.notes]);
      const own = marker === "opening" || marker === "rewrite";
      const where = own ? seeded.own : seeded.s!;
      await addMessages(where, a.id, 12);
      const queued = await tx((t) => queueTurn(t, e.id, ready.side, marker, TWENTY_TURNS));
      expect(queued).not.toBe("deferred");
      const q = queued as QueuedTurn;
      const runs = await runsOfErrand(e.id);
      expect(runs).toHaveLength(1);
      const covers = await lastSeq(where);
      const initiator = ready.side === "initiator";
      const ownerB = cross ? b.id : a.id;
      const { rows } = await db.query(`select ${RUN_TABLE_COLUMNS} from agent_runs where id = $1`, [runs[0]!.id]);
      expect(rows[0]).toEqual({
        purpose: "reply",
        status: "queued",
        conversation_id: where,
        agent_id: initiator ? seeded.x : seeded.y,
        owner_id: initiator ? a.id : ownerB,
        caller_id: a.id,
        lane: !initiator && cross ? "others" : "own",
        triggered_by: initiator ? "human" : "agent",
        covers_seq: String(covers),
        call_seqs: marker === "answer" ? [String(covers)] : [],
        asker_ids: [a.id],
        errand_id: e.id,
        errand_step: own ? "opening" : marker === "interim" || marker === "final" || marker === "late" ? "report" : marker,
        errand_report: marker === "interim" || marker === "final" || marker === "late" ? marker : null,
        errand_turn: marker === "step" ? 5 : marker === "answer" ? 3 : null,
        errand_revision: marker === "extension" ? 1 : 0,
        errand_thread_seq: null,
        // Every other column its default.
        whisper_id: null,
        retry_of: null,
        greets: false,
        origin_seq: null,
        not_before: null,
      });
      expect(q).toEqual({ ownerId: initiator ? a.id : ownerB, conversationId: where, run: { id: runs[0]!.id, status: "queued", retryable: false }, errand: { step: marker, own, errandId: e.id } });
      // The marker is cleared in the same transaction — but (lifted, R3 carried K1) a final or a late is a report obligation: never deleted
      // by its ticket, bound instead to what the run covers (its endpoint and delivery key), and owed until its report or a told refusal.
      const after = (await readErrand(db, e.id))!;
      const report = marker === "final" || marker === "late";
      expect([after.initiatorOwed, after.targetOwed]).toEqual([report ? marker : null, null]);
      if (report) {
        const bound = await db.query<{ upto: string }>("select upto_seq::text as upto from errand_owed where errand_id = $1 and kind = $2", [e.id, marker]);
        expect(bound.rows).toEqual([{ upto: String(covers) }]);
      }
    });
  }

  test("covers_seq is the conversation's last seq with 12 and with 105 messages; answer's call_seqs is that seq", async () => {
    for (const n of [12, 105]) {
      const seeded = await seedErrand(app, { a, b, state: "open" });
      await addMessages(seeded.s!, b.id, n);
      const covers = await lastSeq(seeded.s!);
      expect(covers).toBeGreaterThanOrEqual(n);
      await tx((t) => queueTurn(t, seeded.errand.id, "target", "answer"));
      const { rows } = await db.query<{ covers_seq: string; call_seqs: string[] }>(
        "select covers_seq::text as covers_seq, call_seqs::text[] as call_seqs from agent_runs where errand_id = $1",
        [seeded.errand.id],
      );
      expect(rows).toEqual([{ covers_seq: String(covers), call_seqs: [String(covers)] }]);
    }
  });

  test("with an active run of that Agent there: deferred, the marker set, no row; after that run ended takeOwed gives the run once; on two connections once", async () => {
    const seeded = await seedErrand(app, { a, b, state: "open" });
    const e = seeded.errand;
    const busy = await seedRun({ agentId: seeded.y, ownerId: b.id, conversationId: seeded.s!, status: "running" });
    expect(await tx((t) => queueTurn(t, e.id, "target", "answer"))).toBe("deferred");
    expect((await readErrand(db, e.id))!.targetOwed).toBe("answer");
    expect(await runsOfErrand(e.id)).toEqual([]);
    await db.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [busy]);
    const taken = await tx((t) => takeOwed(t, { agentId: seeded.y, conversationId: seeded.s! }));
    expect(taken?.errand).toEqual({ step: "answer", own: false, errandId: e.id });
    expect(await tx((t) => takeOwed(t, { agentId: seeded.y, conversationId: seeded.s! }))).toBeNull();
    expect(await runsOfErrand(e.id)).toHaveLength(1);
    // Owed again, taken by two at once: once.
    await finishRuns(e.id);
    await tx((t) => owe(t, e.id, "target", "answer"));
    const both = await Promise.all([
      tx((t) => takeOwed(t, { agentId: seeded.y, conversationId: seeded.s! })),
      tx((t) => takeOwed(t, { agentId: seeded.y, conversationId: seeded.s! })),
    ]);
    expect(both.filter((r) => r !== null)).toHaveLength(1);
    expect(await runsOfErrand(e.id)).toHaveLength(2);
  });

  test("two drafting errands of X in one own conversation, both owing opening: the older first, the second at the next call", async () => {
    const seeded = await seedErrand(app, { a, b, state: "drafting" });
    const other = (await mustCreateAgent(app, b)).id as string;
    const second = (
      await db.query<{ id: string }>(
        `insert into errands (owner_id, initiator_id, target_id, target_owner_id, own_conversation_id, strong, state, notes_revision)
         values ($1, $2, $3, $4, $5, true, 'drafting', 0) returning id`,
        [a.id, seeded.x, other, b.id, seeded.own],
      )
    ).rows[0]!.id;
    await set(seeded.errand.id, "notes_revision = 0, created_at = now() - interval '1 minute'");
    await tx((t) => owe(t, second, "initiator", "opening"));
    await tx((t) => owe(t, seeded.errand.id, "initiator", "opening"));
    const first = await tx((t) => takeOwed(t, { agentId: seeded.x, conversationId: seeded.own }));
    expect((await runsOfErrand(seeded.errand.id)).map((r) => r.id)).toEqual([first!.run.id]);
    await finishRuns(seeded.errand.id);
    const next = await tx((t) => takeOwed(t, { agentId: seeded.x, conversationId: seeded.own }));
    expect((await runsOfErrand(second)).map((r) => r.id)).toEqual([next!.run.id]);
  });

  test("an owed opening waits for the notes pass of its revision (−1: not taken, 0: taken); an extension at revision 0 needs notes_revision 1", async () => {
    const drafting = await seedErrand(app, { a, b, state: "drafting" });
    expect(drafting.errand.notesRevision).toBe(-1);
    expect(await tx((t) => queueTurn(t, drafting.errand.id, "initiator", "opening"))).toBe("deferred");
    await tx((t) => setNotesRevision(t, drafting.errand.id, 0));
    expect(await tx((t) => takeOwed(t, { agentId: drafting.x, conversationId: drafting.own }))).not.toBeNull();

    const open = await seedErrand(app, { a, b, state: "open" });
    await set(open.errand.id, "notes_revision = 0");
    expect(await tx((t) => queueTurn(t, open.errand.id, "initiator", "extension", TWENTY_TURNS))).toBe("deferred");
    await tx((t) => setNotesRevision(t, open.errand.id, 1));
    const taken = await tx((t) => takeOwed(t, { agentId: open.x, conversationId: open.s! }, TWENTY_TURNS));
    expect(taken?.errand.step).toBe("extension");
  });

  test("a stale marker cannot be claimed (endErrand cleared it; one set on an ended row by hand is not taken either)", async () => {
    const seeded = await seedErrand(app, { a, b, state: "open" });
    await seedRun({ agentId: seeded.y, ownerId: b.id, conversationId: seeded.s!, status: "running" });
    expect(await tx((t) => queueTurn(t, seeded.errand.id, "target", "answer"))).toBe("deferred");
    await tx((t) => endErrand(t, seeded.errand.id, "withdrawn"));
    const ended = (await readErrand(db, seeded.errand.id))!;
    expect([ended.state, ended.initiatorOwed, ended.targetOwed]).toEqual(["ended", "final", "final"]);
    await db.query("update agent_runs set status = 'done' where agent_id = $1", [seeded.y]);
    await tx((t) => owe(t, seeded.errand.id, "target", "answer"));
    expect((await readErrand(db, seeded.errand.id))!.targetOwed).toBe("final");
    expect(await runsOfErrand(seeded.errand.id)).toEqual([]);
    const old = await seedErrand(app, { a, b, state: "ended", opened: true });
    await set(old.errand.id, "target_owed = 'answer'");
    expect(await tx((t) => takeOwed(t, { agentId: old.y, conversationId: old.s! }))).toBeNull();
    expect(await runsOfErrand(old.errand.id)).toEqual([]);
  });
});

describe("fix round 1: only runnable errands owe a run", () => {
  test("a dead marker on an older errand of the same pair does not stop a younger errand's run from being taken", async () => {
    const older = await seedErrand(app, { a, b, state: "ended", opened: true });
    // A marker left on the ended row by hand (what a stray requeue wrote before this fix), and one on a done errand of the pair.
    await set(older.errand.id, "target_owed = 'answer', created_at = now() - interval '2 hours'");
    const done = await seedErrand(app, { a, b, state: "done", x: older.x, y: older.y });
    await set(done.errand.id, "target_owed = 'answer', created_at = now() - interval '1 hour'");
    const younger = await seedErrand(app, { a, b, state: "open", x: older.x, y: older.y });
    expect([done.s, younger.s]).toEqual([older.s, older.s]);
    const queued = await tx((t) => queueTurn(t, younger.errand.id, "target", "answer"));
    expect(queued).not.toBe("deferred");
    expect((await runsOfErrand(younger.errand.id)).map((r) => r.id)).toEqual([(queued as QueuedTurn).run.id]);
    expect(await runsOfErrand(older.errand.id)).toEqual([]);
    expect(await runsOfErrand(done.errand.id)).toEqual([]);
  });

  test("an older errand still waiting for its notes pass does not hold up a younger one's opening", async () => {
    const older = await seedErrand(app, { a, b, state: "drafting" });
    await set(older.errand.id, "initiator_owed = 'opening', created_at = now() - interval '1 hour'");
    const other = (await mustCreateAgent(app, b)).id as string;
    const younger = await seedErrand(app, { a, b, state: "drafting", x: older.x, y: other });
    await set(younger.errand.id, "notes_revision = 0");
    const queued = await tx((t) => queueTurn(t, younger.errand.id, "initiator", "opening"));
    expect((queued as QueuedTurn).errand).toEqual({ step: "opening", own: true, errandId: younger.errand.id });
    expect((await runsOfErrand(younger.errand.id))).toHaveLength(1);
  });

  test("owe on an ended errand (and a marker its state does not admit) writes nothing", async () => {
    const { errand: e } = await seedErrand(app, { a, b, state: "open" });
    await tx((t) => endErrand(t, e.id, "withdrawn"));
    const before = await rowJson(e.id);
    for (const [side, what] of [["target", "answer"], ["initiator", "step"], ["initiator", "final"], ["target", "late"]] as Array<[Side, Owed]>) {
      await tx((t) => owe(t, e.id, side, what));
      expect(await rowJson(e.id)).toEqual(before);
    }
    expect(await tx((t) => queueTurn(t, e.id, "target", "answer"))).toBe("deferred");
    expect(await rowJson(e.id)).toEqual(before);
    // Drafting admits only the opening's markers; done only the reports.
    const drafting = (await seedErrand(app, { a, b, state: "drafting" })).errand;
    await tx((t) => owe(t, drafting.id, "initiator", "step"));
    expect((await readErrand(db, drafting.id))!.initiatorOwed).toBeNull();
    const done = (await seedErrand(app, { a, b, state: "done" })).errand;
    await tx((t) => owe(t, done.id, "target", "answer"));
    await tx((t) => owe(t, done.id, "initiator", "late"));
    expect([(await readErrand(db, done.id))!.targetOwed, (await readErrand(db, done.id))!.initiatorOwed]).toEqual([null, "late"]);
  });

  test("settleErrand drops a leftover step marker and keeps a final", async () => {
    const { errand: e } = await seedErrand(app, { a, b, state: "open" });
    await set(e.id, "initiator_owed = 'step', target_owed = 'final'");
    expect(await tx((t) => settleErrand(t, e.id, 72))).toBe(true);
    const after = (await readErrand(db, e.id))!;
    expect([after.state, after.initiatorOwed, after.targetOwed]).toEqual(["done", "final", "final"]);
    await tx((t) => owe(t, e.id, "initiator", "final"));
    expect((await readErrand(db, e.id))!.initiatorOwed).toBe("final");
  });
});

describe("fix round 1: one lost run spends one retry", () => {
  test("the opening lost once then posted: Y's answer lost once is requeued, not spent", async () => {
    const seeded = await seedErrand(app, { a, b, state: "drafting", opened: true });
    const e = seeded.errand;
    await set(e.id, "notes_revision = 0");
    expect(typeof (await tx((t) => requeueOnce(t, e.id, "initiator", "opening")))).toBe("object");
    expect((await readErrand(db, e.id))!.requeued).toBe(true);
    await finishRuns(e.id);
    // The second opening run posted: the errand opens and the opening is counted.
    await set(e.id, "state = 'open', opened_at = now()");
    await tx((t) => countMessage(t, e.id, "initiator", "target"));
    expect((await readErrand(db, e.id))!.requeued).toBe(false);
    expect(typeof (await tx((t) => queueTurn(t, e.id, "target", "answer", { turnsPerSide: 20 })))).toBe("object");
    await finishRuns(e.id);
    // Y's answer lost once.
    const again = await tx((t) => requeueOnce(t, e.id, "target", "answer", { turnsPerSide: 20 }));
    expect(typeof again).toBe("object");
    expect((again as QueuedTurn).errand.step).toBe("answer");
  });

  test("a final report lost once then written: a later late report lost once is requeued", async () => {
    const { errand: e } = await seedErrand(app, { a, b, state: "open" });
    expect(typeof (await tx((t) => requeueOnce(t, e.id, "initiator", "final")))).toBe("object");
    await finishRuns(e.id);
    const bound = await db.query<{ upto: number }>("select upto_seq::int as upto from errand_owed where errand_id = $1 and kind = 'final'", [e.id]);
    await tx((t) => writeFinal(t, e.id, bound.rows[0]!.upto));
    await deliver({ db, log: app.log }, e.id);
    expect((await readErrand(db, e.id))!.requeued).toBe(false);
    await tx((t) => settleErrand(t, e.id, 72));
    const late = await tx((t) => requeueOnce(t, e.id, "initiator", "late"));
    expect(typeof late).toBe("object");
    expect((late as QueuedTurn).errand.step).toBe("late");
  });
});

describe("owe", () => {
  test("keeps the higher marker; the target takes only answer, final and late; the initiator never answer", async () => {
    const { errand: e } = await seedErrand(app, { a, b, state: "open" });
    const marker = async () => (await readErrand(db, e.id))!.initiatorOwed;
    await tx((t) => owe(t, e.id, "initiator", "step"));
    await tx((t) => owe(t, e.id, "initiator", "extension"));
    expect(await marker()).toBe("extension");
    await tx((t) => owe(t, e.id, "initiator", "step"));
    expect(await marker()).toBe("extension");
    await set(e.id, "initiator_owed = null");
    await tx((t) => owe(t, e.id, "initiator", "final"));
    await tx((t) => owe(t, e.id, "initiator", "late"));
    expect(await marker()).toBe("final");
    await set(e.id, "initiator_owed = null");
    await tx((t) => owe(t, e.id, "initiator", "late"));
    await tx((t) => owe(t, e.id, "initiator", "interim"));
    expect(await marker()).toBe("interim");
    await expect(tx((t) => owe(t, e.id, "initiator", "answer"))).rejects.toThrow();
    for (const bad of ["opening", "rewrite", "extension", "step"] as Owed[]) await expect(tx((t) => owe(t, e.id, "target", bad)), bad).rejects.toThrow();
    await tx((t) => owe(t, e.id, "target", "late"));
    await tx((t) => owe(t, e.id, "target", "answer"));
    expect((await readErrand(db, e.id))!.targetOwed).toBe("answer");
  });
});

describe("requeueOnce", () => {
  test("a run and requeued; again spent, nothing written; after a claim a run again", async () => {
    const seeded = await seedErrand(app, { a, b, state: "open" });
    const e = seeded.errand;
    const first = await tx((t) => requeueOnce(t, e.id, "target", "answer"));
    expect(typeof first).toBe("object");
    expect((await readErrand(db, e.id))!.requeued).toBe(true);
    await finishRuns(e.id);
    const before = await rowJson(e.id);
    expect(await tx((t) => requeueOnce(t, e.id, "target", "answer"))).toBe("spent");
    expect(await rowJson(e.id)).toEqual(before);
    expect(await runsOfErrand(e.id)).toHaveLength(1);
    await set(e.id, "next_side = 'target'");
    expect(await tx((t) => claimTurn(t, { errandId: e.id, side: "target", turn: 1, revision: 0, threadSeq: 0, next: "initiator", idle: false }))).toBe(true);
    // (Y's turn 2 now: lifted, see `TWENTY_TURNS`.)
    expect(typeof (await tx((t) => requeueOnce(t, e.id, "target", "answer", TWENTY_TURNS)))).toBe("object");
    expect(await runsOfErrand(e.id)).toHaveLength(2);
  });

  test("with free three times: three runs (each after the last ended), requeued still false", async () => {
    const seeded = await seedErrand(app, { a, b, state: "open" });
    for (let i = 0; i < 3; i++) {
      expect(typeof (await tx((t) => requeueOnce(t, seeded.errand.id, "target", "answer", { free: true })))).toBe("object");
      await finishRuns(seeded.errand.id);
    }
    expect(await runsOfErrand(seeded.errand.id)).toHaveLength(3);
    expect((await readErrand(db, seeded.errand.id))!.requeued).toBe(false);
  });
});

describe("endErrand", () => {
  const ROWS: Array<{ reason: EndReason; by?: "a" | "b" | "y"; cause?: EndCause; side?: Side; line: LineCode }> = [
    { reason: "withdrawn", line: "withdrawn" },
    { reason: "cancelled", by: "a", line: "ended_self" },
    { reason: "cancelled", by: "b", line: "ended_other" },
    { reason: "cancelled", by: "y", line: "ended_other" },
    { reason: "private", line: "private" },
    { reason: "expired", line: "expired" },
    { reason: "declined", line: "declined" },
    { reason: "needs_approval", line: "needs_approval" },
    { reason: "unavailable", side: "target", cause: "model", line: "unavailable_other" },
    { reason: "unavailable", cause: "asker_share", line: "unavailable_other" },
    // (I3's flip: `askerTurnsPerDay` is gone, so no ending is made with `asker_turns` any more — a stored cause only, read on B's card. Its
    // row is now the asker's share found at Y's admission, named with its side, as port-impl.ts ends it.)
    { reason: "unavailable", side: "target", cause: "asker_share", line: "unavailable_other" },
    { reason: "unavailable", cause: "others_limit", line: "unavailable_other" },
    { reason: "unavailable", side: "initiator", cause: "money", line: "unavailable_self" },
    { reason: "unavailable", line: "unavailable_self" },
  ];
  const STATES: ErrandState[] = ["drafting", "holding", "open"];

  test.each(ROWS.map((r, i) => ({ ...r, from: STATES[i % 3]! })))("$reason (by $by, cause $cause, side $side) from $from: ended, cleared, its runs ended, one line $line", async (row) => {
    const seeded: SeededErrand = await seedErrand(app, { a, b, state: row.from });
    const e = seeded.errand;
    await set(e.id, "initiator_owed = 'opening', listening_until = now() + interval '1 hour'");
    if (row.from === "open") await set(e.id, "next_side = 'target', target_owed = 'answer'");
    const queued = await seedRun({ agentId: seeded.x, ownerId: a.id, conversationId: seeded.own, status: "queued", errandId: e.id, step: "opening" });
    const running = await seedRun({ agentId: seeded.y, ownerId: b.id, conversationId: await ownConversationOf(seeded.y), status: "running", errandId: e.id, step: "answer" });
    const by = row.by === "a" ? a.id : row.by === "b" ? b.id : row.by === "y" ? seeded.y : undefined;
    const ended = await tx((t) => endErrand(t, e.id, row.reason, { ...(by ? { by } : {}), ...(row.cause ? { cause: row.cause } : {}), ...(row.side ? { side: row.side } : {}) }));
    expect(ended).not.toBeNull();
    expect(ended!.cancelled.map((c) => [c.run.id, c.run.status, c.run.error, c.ownerId, c.conversationId])).toEqual([[queued, "cancelled", "errand_ended", a.id, seeded.own]]);
    expect(ended!.running).toEqual([running]);
    expect(ended!.idle).toEqual([{ agentId: seeded.x, conversationId: seeded.own }]);
    const after = (await readErrand(db, e.id))!;
    expect([after.state, after.endReason, after.endCause, after.endSide, after.endedBy, after.initiatorOwed, after.targetOwed, after.nextSide, after.listeningUntil]).toEqual(
      ["ended", row.reason, row.cause ?? null, row.side ?? null, by ?? null, row.from === "open" ? "final" : null, row.from === "open" ? "final" : null, null, null],
    );
    expect(after.endedAt).toBeInstanceOf(Date);
    const runs = await db.query("select id, status, error, interrupted from agent_runs where errand_id = $1 order by status", [e.id]);
    expect(runs.rows).toEqual([
      { id: queued, status: "cancelled", error: "errand_ended", interrupted: null },
      { id: running, status: "running", error: null, interrupted: "errand_ended" },
    ]);
    const lines = async () => (await db.query("select owner_id, agent_id, kind, code, n::int as n from errand_deliveries where errand_id = $1", [e.id])).rows;
    const target = row.from !== "open" ? null : row.reason === "cancelled" ? "ended_self" : row.reason === "unavailable" ? "stopped_b" : null;
    const expected = [{ owner_id: a.id, agent_id: seeded.x, kind: "line", code: row.line, n: 0 }];
    if (target) expected.push({ owner_id: b.id, agent_id: seeded.y, kind: "line", code: target, n: 0 });
    expect(await lines()).toHaveLength(expected.length);
    expect(await lines()).toEqual(expect.arrayContaining(expected));
    // A second ending: null, nothing written.
    const before = await rowJson(e.id);
    expect(await tx((t) => endErrand(t, e.id, "cancelled", { by: a.id }))).toBeNull();
    expect(await rowJson(e.id)).toEqual(before);
    expect(await lines()).toHaveLength(expected.length);
  });

  test("from done: null, nothing written", async () => {
    const { errand: e } = await seedErrand(app, { a, b, state: "done" });
    const before = await rowJson(e.id);
    expect(await tx((t) => endErrand(t, e.id, "withdrawn"))).toBeNull();
    expect(await rowJson(e.id)).toEqual(before);
    expect((await db.query("select 1 from errand_deliveries where errand_id = $1", [e.id])).rowCount).toBe(0);
  });
});

describe("settleErrand and stopListening", () => {
  test("settleErrand(t, id, 72) on an open row: done, listening until opened_at + 72 h; again: false", async () => {
    const { errand: e } = await seedErrand(app, { a, b, state: "open" });
    await set(e.id, "next_side = 'target', idle_since = now(), opened_at = now() - interval '5 hours'");
    expect(await tx((t) => settleErrand(t, e.id, 72))).toBe(true);
    const { rows } = await db.query("select state, next_side, idle_since, listening_until = opened_at + interval '72 hours' as exact from errands where id = $1", [e.id]);
    expect(rows[0]).toEqual({ state: "done", next_side: null, idle_since: null, exact: true });
    expect(await tx((t) => settleErrand(t, e.id, 72))).toBe(false);
  });

  test("stopListening clears that pair's done rows in both directions and no other pair's", async () => {
    const one = await seedErrand(app, { a, b, state: "done" });
    const other = await seedErrand(app, { a, b, state: "done" });
    const reversed = (
      await db.query<{ id: string }>(
        `insert into errands (owner_id, initiator_id, target_id, target_owner_id, own_conversation_id, conversation_id, strong, state)
         values ($1, $2, $3, $1, $4, $5, true, 'done') returning id`,
        [b.id, one.y, one.x, await ownConversationOf(one.y), one.s],
      )
    ).rows[0]!.id;
    for (const id of [one.errand.id, other.errand.id, reversed]) await set(id, "listening_until = now() + interval '3 days'");
    await tx((t) => stopListening(t, one.y, one.x));
    const { rows } = await db.query<{ id: string; listening: boolean }>("select id, listening_until is not null as listening from errands");
    const listening = Object.fromEntries(rows.map((r) => [r.id, r.listening]));
    expect([listening[one.errand.id], listening[reversed], listening[other.errand.id]]).toEqual([false, false, true]);
  });
});

describe("addReport and addDelivery", () => {
  test("interim, late, final, a second final; each side numbered on its own", async () => {
    const { errand: e, x } = await seedErrand(app, { a, b, state: "open" });
    const deliveries = async () =>
      (await db.query("select owner_id, agent_id, kind, code, n::int as n, report_id is not null as has_report from errand_deliveries where errand_id = $1 order by created_at, kind = 'line', id", [e.id])).rows;
    expect(await tx((t) => addReport(t, { errandId: e.id, side: "initiator", kind: "interim", text: "进展一" }))).toEqual({ n: 1 });
    expect((await readErrand(db, e.id))!.initiatorFuse).toBe(1);
    expect(await deliveries()).toEqual([{ owner_id: a.id, agent_id: x, kind: "report", code: "initiator", n: 1, has_report: true }]);
    expect(await tx((t) => addReport(t, { errandId: e.id, side: "initiator", kind: "late", text: "后来" }))).toEqual({ n: 2 });
    expect((await readErrand(db, e.id))!.initiatorLate).toBe(1);
    expect(await tx((t) => addReport(t, { errandId: e.id, side: "initiator", kind: "final", text: "结论" }))).toEqual({ n: 3 });
    const after = (await readErrand(db, e.id))!;
    expect([after.initiatorFuse, after.initiatorLate]).toEqual([1, 1]);
    // The count of interim reports is kept no more; its column stays for the release before.
    expect((await db.query("select initiator_reports as n from errands where id = $1", [e.id])).rows).toEqual([{ n: 0 }]);
    expect((await deliveries()).slice(2)).toEqual([
      { owner_id: a.id, agent_id: x, kind: "report", code: "initiator", n: 3, has_report: true },
      { owner_id: a.id, agent_id: x, kind: "line", code: "done", n: 0, has_report: false },
    ]);
    expect(await tx((t) => addReport(t, { errandId: e.id, side: "initiator", kind: "final", text: "再一次" }))).toBeNull();
    expect((await db.query("select 1 from errand_reports where errand_id = $1", [e.id])).rowCount).toBe(3);
    expect(await deliveries()).toHaveLength(4);
  });

  test("the same owner's two sides, each with n 1: two deliveries, codes initiator and target", async () => {
    const { errand: e, x, y } = await seedErrand(app, { a, state: "open" });
    await tx((t) => addReport(t, { errandId: e.id, side: "initiator", kind: "interim", text: "甲" }));
    await tx((t) => addReport(t, { errandId: e.id, side: "target", kind: "interim", text: "乙" }));
    const { rows } = await db.query("select owner_id, agent_id, code, n::int as n from errand_deliveries where errand_id = $1 order by code", [e.id]);
    expect(rows).toEqual([
      { owner_id: a.id, agent_id: x, code: "initiator", n: 1 },
      { owner_id: a.id, agent_id: y, code: "target", n: 1 },
    ]);
  });

  test("addDelivery twice on one key: true then false, one row", async () => {
    const { errand: e, x } = await seedErrand(app, { a, b, state: "open" });
    const d = { errandId: e.id, ownerId: a.id, agentId: x, kind: "vault" as const, n: 3 };
    expect(await tx((t) => addDelivery(t, d))).toBe(true);
    expect(await tx((t) => addDelivery(t, d))).toBe(false);
    expect((await db.query("select 1 from errand_deliveries where errand_id = $1", [e.id])).rowCount).toBe(1);
  });
});

describe("leaseNotesPass", () => {
  test("true; false within the lease; true after it; false once notes_revision reached the revision", async () => {
    const { errand: e } = await seedErrand(app, { a, b });
    expect(await tx((t) => leaseNotesPass(t, e.id, 0, 120))).toBe(true);
    expect(await tx((t) => leaseNotesPass(t, e.id, 0, 120))).toBe(false);
    await set(e.id, "notes_started_at = now() - interval '119 seconds'");
    expect(await tx((t) => leaseNotesPass(t, e.id, 0, 120))).toBe(false);
    await set(e.id, "notes_started_at = now() - interval '121 seconds'");
    expect(await tx((t) => leaseNotesPass(t, e.id, 0, 120))).toBe(true);
    await tx((t) => setNotesRevision(t, e.id, 0));
    expect((await readErrand(db, e.id))!.notesStartedAt).toBeNull();
    expect(await tx((t) => leaseNotesPass(t, e.id, 0, 120))).toBe(false);
    expect(await tx((t) => leaseNotesPass(t, e.id, 1, 120))).toBe(true);
  });
});

describe("disclosedSet", () => {
  test.each([12, 105])("with %i notes: an edited note and a use note vaulted since are absent, a named vault note present; instructions in revision order", async (count) => {
    const seeded = await seedErrand(app, { a, b, state: "open" });
    const e = seeded.errand;
    await db.query("update errands set opening_text = $2, revision = 1 where id = $1", [e.id, "开场白"]);
    // `count` notes: half about A, half X's own; all listed `use` at the version stored, out of the vault.
    const ids: Array<{ kind: "owner" | "self"; id: string; version: string }> = [];
    for (let i = 0; i < count; i++) {
      const kind = i % 2 === 0 ? "owner" : "self";
      const { rows } = await db.query<{ id: string; version: string }>(
        kind === "owner"
          ? `insert into owner_notes (owner_id, text, vault) values ($1, $2, false) returning id, ${exactTs("updated_at")} as version`
          : `insert into agent_notes (agent_id, text, vault) values ($1, $2, false) returning id, ${exactTs("updated_at")} as version`,
        [kind === "owner" ? a.id : seeded.x, `笔记 ${i}`],
      );
      ids.push({ kind, ...rows[0]! });
      await db.query(
        "insert into errand_notes (errand_id, revision, note_kind, note_id, note_version, vault, how) values ($1, 0, $2, $3, $4, false, 'use')",
        [e.id, kind, rows[0]!.id, rows[0]!.version],
      );
    }
    const [edited, vaulted, named, related] = ids;
    await db.query("update owner_notes set text = '改过', updated_at = updated_at + interval '1 second' where id = $1", [edited!.id]);
    await db.query("update agent_notes set vault = true where id = $1", [vaulted!.id]);
    await db.query("update owner_notes set vault = true where id = $1", [named!.id]);
    await db.query("update errand_notes set how = 'named', vault = true where note_id = $1", [named!.id]);
    await db.query("update errand_notes set how = 'related' where note_id = $1", [related!.id]);
    // Instructions: revision 1 written first, revision 0 second; the second of revision 0 has two calls.
    await addMessages(seeded.own, a.id, 3);
    const ask = await seedRun({ agentId: seeded.x, ownerId: a.id, conversationId: seeded.own, status: "done" });
    await db.query("insert into errand_instructions (own_conversation_id, max_seq, call_seqs, ask_run_id, outcome, errand_id, revision) values ($1, 3, '{3}', $2, 'extended', $3, 1)", [seeded.own, ask, e.id]);
    await db.query("insert into errand_instructions (own_conversation_id, max_seq, call_seqs, ask_run_id, outcome, errand_id, revision) values ($1, 2, '{1,2}', $2, 'started', $3, 0)", [seeded.own, ask, e.id]);

    const d = await disclosedSet(db, e.id);
    expect(d.revision).toBe(1);
    expect(d.opening).toBe("开场白");
    expect(d.instructions).toEqual(["m1\nm2", "m3"]);
    const shown = new Set(d.notes.map((n) => n.id));
    expect(shown.has(edited!.id)).toBe(false);
    expect(shown.has(vaulted!.id)).toBe(false);
    expect(shown.has(related!.id)).toBe(false);
    expect(d.notes.find((n) => n.id === named!.id)).toMatchObject({ kind: "owner", vault: true, how: "named", text: `笔记 2` });
    expect(d.notes).toHaveLength(count - 3);
    const x = d.notes.find((n) => n.kind === "self")!;
    expect(x).toMatchObject({ how: "use", vault: false, version: ids.find((i) => i.id === x.id)!.version });
    expect(d.names).toEqual({
      a: "Alice",
      b: "Bob",
      x: expect.any(String),
      y: expect.any(String),
      xHandle: expect.stringMatching(/^alice\./),
      yHandle: expect.stringMatching(/^bob\./),
    });
  });
});

describe("fix round 2: a disclosed set is one revision's", () => {
  /** A note (A's `owner`, or X's `self`) listed on the errand at `revision` with `how`, at its stored version. */
  async function listNote(s: SeededErrand, o: { kind?: "owner" | "self"; revision: number; how: string; vault?: boolean; text?: string }): Promise<string> {
    const kind = o.kind ?? "owner";
    const { rows } = await db.query<{ id: string; version: string }>(
      kind === "owner"
        ? `insert into owner_notes (owner_id, text, vault) values ($1, $2, $3) returning id, ${exactTs("updated_at")} as version`
        : `insert into agent_notes (agent_id, text, vault) values ($1, $2, $3) returning id, ${exactTs("updated_at")} as version`,
      [kind === "owner" ? a.id : s.x, o.text ?? "笔记", o.vault ?? false],
    );
    await db.query(
      "insert into errand_notes (errand_id, revision, note_kind, note_id, note_version, vault, how) values ($1, $2, $3, $4, $5, $6, $7)",
      [s.errand.id, o.revision, kind, rows[0]!.id, rows[0]!.version, o.vault ?? false, o.how],
    );
    return rows[0]!.id;
  }
  async function instruct(s: SeededErrand, revision: number | null, seqs: number[]): Promise<void> {
    const ask = await seedRun({ agentId: s.x, ownerId: a.id, conversationId: s.own, status: "done" });
    await db.query(
      "insert into errand_instructions (own_conversation_id, max_seq, call_seqs, ask_run_id, outcome, errand_id, revision) values ($1, $2, $3, $4, 'started', $5, $6)",
      [s.own, Math.max(...seqs), seqs, ask, s.errand.id, revision],
    );
  }
  const ids = (d: { notes: Array<{ id: string }> }) => new Set(d.notes.map((n) => n.id));

  test("the sequence: the notes pass lists vault note V as related, A taps 说 while the opening run is queued → the opening's set has no V", async () => {
    const s = await seedErrand(app, { a, b, state: "drafting" });
    const used = await listNote(s, { revision: 0, how: "use" });
    const v = await listNote(s, { revision: 0, how: "related", vault: true, text: "保险箱里的事" });
    // The pass ends: its revision recorded, the opening owed and taken.
    await tx(async (t) => {
      await setNotesRevision(t, s.errand.id, 0);
      return queueTurn(t, s.errand.id, "initiator", "opening");
    });
    const run = (await db.query<{ errand_revision: number; status: string }>("select errand_revision, status from agent_runs where errand_id = $1", [s.errand.id])).rows[0]!;
    expect(run).toEqual({ errand_revision: 0, status: "queued" });
    // A11 at M1: 说 on a related note is recorded `said` at revision + 1 and answered {applied: false}.
    await db.query(
      "update errand_notes set how = 'said', revision = (select revision + 1 from errands where id = $1) where errand_id = $1 and note_id = $2",
      [s.errand.id, v],
    );
    for (const d of [await disclosedSet(db, s.errand.id, { revision: run.errand_revision }), await disclosedSet(db, s.errand.id)]) {
      expect(d.revision).toBe(0);
      expect(ids(d).has(v)).toBe(false);
      expect(ids(d).has(used)).toBe(true);
    }
    // It joins at the next revision (an extension's acceptExtension raises it); a run of revision 0 still reads without it.
    await set(s.errand.id, "revision = 1");
    expect(ids(await disclosedSet(db, s.errand.id)).has(v)).toBe(true);
    expect(ids(await disclosedSet(db, s.errand.id, { revision: 0 })).has(v)).toBe(false);
  });

  test("an instruction and a use note staged at revision 1 on a revision-0 errand are absent; after the revision rises, present", async () => {
    const s = await seedErrand(app, { a, b, state: "open" });
    await addMessages(s.own, a.id, 2);
    await instruct(s, 0, [1]);
    await instruct(s, 1, [2]);
    const staged = await listNote(s, { revision: 1, how: "use" });
    const before = await disclosedSet(db, s.errand.id);
    expect([before.revision, before.instructions, ids(before).has(staged)]).toEqual([0, ["m1"], false]);
    await set(s.errand.id, "revision = 1");
    const after = await disclosedSet(db, s.errand.id);
    expect([after.revision, after.instructions, ids(after).has(staged)]).toEqual([1, ["m1", "m2"], true]);
  });

  test("a vault note said at revision + 1 is absent; the same row at the revision is present", async () => {
    const s = await seedErrand(app, { a, b, state: "drafting" });
    const v = await listNote(s, { revision: 1, how: "said", vault: true });
    expect(ids(await disclosedSet(db, s.errand.id)).has(v)).toBe(false);
    await db.query("update errand_notes set revision = 0 where note_id = $1", [v]);
    expect(ids(await disclosedSet(db, s.errand.id)).has(v)).toBe(true);
  });

  test("{revision: 0} after the errand moved to 1: only rows ≤ 0, and the result's revision is 0", async () => {
    const s = await seedErrand(app, { a, b, state: "open" });
    await set(s.errand.id, "revision = 1");
    await addMessages(s.own, a.id, 2);
    await instruct(s, 1, [2]);
    await instruct(s, 0, [1]);
    const zero = await listNote(s, { revision: 0, how: "use" });
    const one = await listNote(s, { revision: 1, how: "use", kind: "self" });
    const d = await disclosedSet(db, s.errand.id, { revision: 0 });
    expect([d.revision, d.instructions, [...ids(d)]]).toEqual([0, ["m1"], [zero]]);
    const now = await disclosedSet(db, s.errand.id);
    expect([now.revision, now.instructions, ids(now).has(one)]).toEqual([1, ["m1", "m2"], true]);
  });

  test("an instruction with no revision is absent", async () => {
    const s = await seedErrand(app, { a, b, state: "open" });
    await set(s.errand.id, "revision = 2");
    await addMessages(s.own, a.id, 1);
    await instruct(s, null, [1]);
    expect((await disclosedSet(db, s.errand.id)).instructions).toEqual([]);
  });

  test.each([12, 105])("with %i notes split across revisions 0 and 1: exactly the revision-0 ones", async (count) => {
    const s = await seedErrand(app, { a, b, state: "open" });
    const zero: string[] = [];
    for (let i = 0; i < count; i++) {
      const id = await listNote(s, { revision: i % 2, how: "use", kind: i % 3 === 0 ? "self" : "owner", text: `笔记 ${i}` });
      if (i % 2 === 0) zero.push(id);
    }
    const d = await disclosedSet(db, s.errand.id);
    expect(d.notes.map((n) => n.id).sort()).toEqual(zero.sort());
    expect(d.notes).toHaveLength(Math.ceil(count / 2));
  });

  test("queueTurn handing back an older errand's run names that errand (errandId)", async () => {
    // Two errands of one X (so one own conversation), each owing its opening with its notes pass finished; the older is taken first.
    const older = await seedErrand(app, { a, b, state: "drafting" });
    await set(older.errand.id, "initiator_owed = 'opening', notes_revision = 0, created_at = now() - interval '1 hour'");
    const other = (await mustCreateAgent(app, b)).id as string;
    const younger = await seedErrand(app, { a, b, state: "drafting", x: older.x, y: other });
    await set(younger.errand.id, "notes_revision = 0");
    expect(younger.own).toBe(older.own);
    const queued = (await tx((t) => queueTurn(t, younger.errand.id, "initiator", "opening"))) as QueuedTurn;
    expect(queued.errand).toEqual({ step: "opening", own: true, errandId: older.errand.id });
    expect((await runsOfErrand(older.errand.id)).map((r) => r.id)).toEqual([queued.run.id]);
    expect((await readErrand(db, younger.errand.id))!.initiatorOwed).toBe("opening");
  });

  test("setNotesRevision never moves back: 1 then 0 → true, false; it stays 1 and the lease another pass holds stays", async () => {
    const { errand: e } = await seedErrand(app, { a, b });
    expect(await tx((t) => setNotesRevision(t, e.id, 1))).toBe(true);
    await set(e.id, "notes_started_at = now()");
    expect(await tx((t) => setNotesRevision(t, e.id, 0))).toBe(false);
    const row = (await readErrand(db, e.id))!;
    expect([row.notesRevision, row.notesStartedAt]).toEqual([1, expect.any(Date)]);
  });
});

describe("fix round 3: a run of an errand its Agent is no party to, and a report already written", () => {
  /** A report run of `kind` for `agentId` on errand `errandId` in `conversationId`, started `startedAgo` ago (null: still queued). */
  async function seedReportRun(o: {
    agentId: string;
    ownerId: string;
    conversationId: string;
    errandId: string;
    kind: "interim" | "final" | "late";
    startedAgo: string | null;
  }): Promise<string> {
    const { rows } = await db.query<{ id: string }>(
      `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, started_at, errand_id, errand_step, errand_report)
       values ('reply', $1, $2, $3, case when $6::interval is null then 'queued' else 'running' end, now() - $6::interval, $4, 'report', $5)
       returning id`,
      [o.conversationId, o.agentId, o.ownerId, o.errandId, o.kind, o.startedAgo],
    );
    return rows[0]!.id;
  }
  /** A report row of `side`, made `ago` ago, numbered after that side's rows. */
  const report = (errandId: string, side: Side, kind: "interim" | "final" | "late", ago = "0 seconds") =>
    db.query(
      `insert into errand_reports (errand_id, side, n, kind, text, created_at)
       values ($1, $2, (select count(*) + 1 from errand_reports where errand_id = $1 and side = $2), $3, 'r', now() - $4::interval)`,
      [errandId, side, kind, ago],
    );

  test("errandOfRun: the initiator's run and the target's are classed by side; a third Agent's run naming the errand, and a run of none, are null", async () => {
    const s = await seedErrand(app, { a, b, state: "open" });
    const third = (await mustCreateAgent(app, b)).id as string;
    const mine = await seedRun({ agentId: s.x, ownerId: a.id, conversationId: s.s!, status: "running", errandId: s.errand.id });
    const theirs = await seedRun({ agentId: s.y, ownerId: b.id, conversationId: s.s!, status: "done", errandId: s.errand.id, step: "answer" });
    const stranger = await seedRun({ agentId: third, ownerId: b.id, conversationId: await ownConversationOf(third), status: "running", errandId: s.errand.id });
    const plain = await seedRun({ agentId: s.x, ownerId: a.id, conversationId: s.own, status: "done" });
    expect((await errandOfRun(db, mine))!.side).toBe("initiator");
    expect(await errandOfRun(db, theirs)).toMatchObject({ errandId: s.errand.id, step: "answer", side: "target" });
    expect(await errandOfRun(db, stranger)).toBeNull();
    expect(await errandOfRun(db, plain)).toBeNull();
    expect(await errandOfRun(db, "00000000-0000-0000-0000-000000000000")).toBeNull();
  });

  test("reportWritten: an interim or late counts only a row of its side and kind made since the run began; a final, any final of its side", async () => {
    const s = await seedErrand(app, { a, b, state: "open" });
    const interim = await seedReportRun({ agentId: s.x, ownerId: a.id, conversationId: s.s!, errandId: s.errand.id, kind: "interim", startedAgo: "1 minute" });
    // An earlier interim (before the run began), the target's interim and an initiator's late: none of them is this run's.
    await report(s.errand.id, "initiator", "interim", "2 minutes");
    await report(s.errand.id, "target", "interim");
    await report(s.errand.id, "initiator", "late");
    expect(await reportWritten(db, interim)).toBe(false);
    // Its own: written.
    await tx((t) => addReport(t, { errandId: s.errand.id, side: "initiator", kind: "interim", text: "进展" }));
    expect(await reportWritten(db, interim)).toBe(true);
    await db.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [interim]);

    // The target's final, still queued: false until the target's side has a final (the initiator's is not it); then true — a second
    // final can never be written (addReport's null), so the run owes nothing.
    const final = await seedReportRun({ agentId: s.y, ownerId: b.id, conversationId: s.s!, errandId: s.errand.id, kind: "final", startedAgo: null });
    expect(await reportWritten(db, final)).toBe(false);
    await report(s.errand.id, "initiator", "final");
    expect(await reportWritten(db, final)).toBe(false);
    await report(s.errand.id, "target", "final", "1 hour");
    expect(await reportWritten(db, final)).toBe(true);
  });

  test("reportWritten: false for a run that is no report, a run of no party, a run of no errand and no run at all", async () => {
    const s = await seedErrand(app, { a, b, state: "open" });
    const third = (await mustCreateAgent(app, b)).id as string;
    await report(s.errand.id, "initiator", "final", "1 hour");
    await report(s.errand.id, "target", "final", "1 hour");
    const step = await seedRun({ agentId: s.x, ownerId: a.id, conversationId: s.s!, status: "running", errandId: s.errand.id });
    const stranger = await seedReportRun({ agentId: third, ownerId: b.id, conversationId: await ownConversationOf(third), errandId: s.errand.id, kind: "final", startedAgo: "2 hours" });
    const plain = await seedRun({ agentId: s.x, ownerId: a.id, conversationId: s.own, status: "running" });
    expect(await reportWritten(db, step)).toBe(false);
    expect(await reportWritten(db, stranger)).toBe(false);
    expect(await reportWritten(db, plain)).toBe(false);
    expect(await reportWritten(db, "00000000-0000-0000-0000-000000000000")).toBe(false);
  });
});
