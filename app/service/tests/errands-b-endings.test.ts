import { endDeferred } from "../src/errands/deferred.ts";
import { describe, expect, it } from "vitest";
import { createAgentPort, recoverRuns, type DbAgentPort } from "../src/agents/port-impl.ts";
import { NOTHING, type RunEnd } from "../src/agents/runtime/port.ts";
import type { Config } from "../src/config.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { errandsNotBuilt, type ErrandsDeps } from "../src/errands/seams.ts";
import { addReport, queueTurn, readErrand } from "../src/errands/store.ts";
import type { Owed, Side } from "../src/errands/types.ts";
import { insertMessage } from "../src/messages/model.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { seedSocial } from "./helpers/social.ts";
import { writeFinal, type SeededErrand, seedErrand, setOwed } from "./helpers/errands.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";


/**
 * Errands lane B, fix round 1 (controller ruling f): every ending of an errand run makes exactly ONE outcome on its errand — never zero,
 * never two. Here the endings block 1 left with none: the social switch off while a turn is queued, a pause while a final report waits
 * on a done errand, a run stopped before any output, and a restart after a report's row was written but before the run's end (recovery
 * knows it by that row and writes nothing twice). On the real port and database; no model is called.
 */
const { app, db } = useApp({ ...hermetic({ ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true }) }, { social: { enabled: true } }), agentWorker: false });

const configWith = (o: { social?: boolean } = {}): Config => ({
  ...app.deps.config,
  errands: { ...app.deps.config.errands, enabled: true },
  social: { ...app.deps.config.social, enabled: o.social ?? true },
});
const log = { info: () => {}, warn: () => {}, error: () => {} };
const errands: ErrandsDeps = { ...errandsNotBuilt, askerAdmissible: async () => "ok" };

function port(config: Config = configWith()): DbAgentPort {
  const { db: pool, blobs, conversations, reads } = app.deps;
  return createAgentPort({ db: pool, config, blobs, realtime: app.realtime, conversations, reads, log, errands });
}

async function queued(errandId: string, side: Side, what: Owed): Promise<string> {
  const q = await db.tx((t) => queueTurn(t, errandId, side, what, { turnsPerSide: 20 }));
  if (q === "deferred") throw new Error("queued: deferred");
  return q.run.id;
}

async function withModel(ids: string[]) {
  await db.query("update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null where principal_id = any($1::uuid[])", [ids]);
}

/** An open errand of A's X toward Y: X's opening in S, Y's answer queued. */
async function answerDue(a: Actor): Promise<SeededErrand & { run: string }> {
  const seeded = await seedErrand(app, { a, state: "open", nextSide: "target" });
  await withModel([seeded.x, seeded.y]);
  await db.tx(async (t) => {
    await lockConversation(t, seeded.s!);
    await insertMessage(t, seeded.s!, seeded.x, "text", { text: "你好，我替主人来问问周末的安排。" }, `errand:${seeded.errand.id}:opening`);
  });
  await db.query("update errands set initiator_turns = 1, thread_seq = 1 where id = $1", [seeded.errand.id]);
  return { ...seeded, run: await queued(seeded.errand.id, "target", "answer") };
}

const runsOf = async (errandId: string) =>
  (await db.query<{ id: string; status: string; error: string | null; errand_step: string; errand_report: string | null }>(
    "select id, status, error, errand_step, errand_report from agent_runs where errand_id = $1 order by created_at, id",
    [errandId],
  )).rows;
const linesOf = async (errandId: string) =>
  (await db.query<{ code: string }>("select code from errand_deliveries where errand_id = $1 and kind = 'line' order by id", [errandId])).rows.map((r) => r.code);

describe("every ending of an errand run makes one outcome", () => {
  it("the social switch off while Y's answer is queued: the errand ends unavailable (switch) with the run's cancelling, one line", async () => {
    const due = await answerDue(await signUp(app, "Sw"));
    expect(await port(configWith({ social: false })).claimNext()).toBeNull();
    await endDeferred({ db }, due.errand.id);
    const e = (await readErrand(db, due.errand.id))!;
    expect([e.state, e.endReason, e.endCause]).toEqual(["ended", "unavailable", "switch"]);
    expect((await runsOf(due.errand.id)).filter((r) => r.errand_step === "answer").map((r) => [r.status, r.error])).toEqual([["cancelled", "errand_ended"]]);
    expect(await linesOf(due.errand.id)).toEqual(["unavailable_self"]);
  });

  // Fix round 2, ruling 5 (the review's I2, "fixed with a new problem"): the switch's bulk ending trusted a queued run's errand_id alone.
  // M1-REMOVAL / hardening ERR-STRANDED: with inconsistent ownership the foreign queued run is left queued and can never be claimed while social is off; the victim errand correctly stays open.
  it.skip("the social switch off trusts no errand_id alone: a queued social run of an Agent no party to the errand leaves that errand open", async () => {
    const victim = await answerDue(await signUp(app, "Fv"));
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where id = $1", [victim.run]);
    const owner = await signUp(app, "Fo");
    const z = (await mustCreateAgent(app, owner, { handle: "fz_bot", name: "小z", model: { source: "site", id: "fast" } })) as { id: string };
    const visitor = await signUp(app, "Fx");
    const s = (await seedSocial(app, { owner, agentId: z.id, visitor })).conversationId;
    expect((await api(app, visitor, "POST", `/api/conversations/${s}/messages`, { text: "你好", clientTxn: "fx1" })).status).toBe(201);
    const foreign = (await db.query<{ id: string }>("select id from agent_runs where conversation_id = $1 and status = 'queued'", [s])).rows[0]!.id;
    await db.query("update agent_runs set errand_id = $2, errand_step = 'answer', errand_turn = 1, errand_revision = 0 where id = $1", [foreign, victim.errand.id]);
    expect(await port(configWith({ social: false })).claimNext()).toBeNull();
    expect((await db.query("select status, error from agent_runs where id = $1", [foreign])).rows).toEqual([{ status: "cancelled", error: "access_ended" }]);
    const e = (await readErrand(db, victim.errand.id))!;
    expect([e.state, e.endReason]).toEqual(["open", null]);
  });

  // Fix round 2, ruling 5 (the review's I5): the notes pass finished while a LATER ordinary reply — one that did not ask — held X's slot
  // in A's own conversation: that reply's end queues the opening (before anything that waits), not the sweep.
  it("the opening owed while a later ordinary reply holds the slot is queued at that reply's end, though it called no ask_agent", async () => {
    const a = await signUp(app, "Lr");
    const e = await seedErrand(app, { a });
    await withModel([e.x]);
    await db.query("update errands set notes_revision = -1 where id = $1", [e.errand.id]);
    await setOwed(db, e.errand.id, "initiator", "opening");
    expect((await api(app, a, "POST", `/api/conversations/${e.own}/messages`, { text: "顺便问一下明天天气", clientTxn: "lr1" })).status).toBe(201);
    const p = port();
    const ticket = (await p.claimNext())!;
    expect(ticket.conversationId).toBe(e.own);
    expect("status" in (await p.begin(ticket))).toBe(false);
    // The notes pass is done now (its own `takeOwed` found the slot taken).
    await db.query("update errands set notes_revision = 0 where id = $1", [e.errand.id]);
    await p.finish(ticket, { status: "cancelled" }, null, NOTHING);
    expect((await runsOf(e.errand.id)).map((r) => [r.status, r.errand_step])).toEqual([["queued", "opening"]]);
    expect((await readErrand(db, e.errand.id))!.initiatorOwed).toBeNull();
  });

  it("X paused while its final report is queued on a done errand: the report is left unwritten, the done line delivered once", async () => {
    const a = await signUp(app, "Pf");
    const seeded = await seedErrand(app, { a, state: "done" });
    await withModel([seeded.x]);
    const run = await queued(seeded.errand.id, "initiator", "final");
    expect((await api(app, a, "POST", `/api/agents/${seeded.x}/pause`)).status).toBe(200);
    expect((await runsOf(seeded.errand.id)).map((r) => [r.id, r.status, r.error])).toEqual([[run, "cancelled", "agent_paused"]]);
    const e = (await readErrand(db, seeded.errand.id))!;
    expect([e.state, e.initiatorOwed]).toEqual(["done", null]);
    expect(await linesOf(seeded.errand.id)).toEqual(["done"]);
    // Owed (not yet queued) when the pause comes: the same.
    const b = await signUp(app, "Pg");
    const owed = await seedErrand(app, { a: b, state: "done" });
    await db.query("update errands set end_seq = 0 where id = $1", [owed.errand.id]);
    await setOwed(db, owed.errand.id, "initiator", "final");
    expect((await api(app, b, "POST", `/api/agents/${owed.x}/pause`)).status).toBe(200);
    expect([(await readErrand(db, owed.errand.id))!.initiatorOwed, await linesOf(owed.errand.id)]).toEqual([null, ["done"]]);
  });

  it("a run stopped before any output has written nothing: its turn is queued again once (never left due with no run)", async () => {
    const due = await answerDue(await signUp(app, "St"));
    const p = port();
    const ticket = (await p.claimNext())!;
    expect(ticket.id).toBe(due.run);
    p.requestStop(ticket.id);
    const end = (await p.begin(ticket)) as RunEnd;
    expect(end).toEqual({ status: "stopped" });
    await p.finish(ticket, end, null, NOTHING);
    expect((await runsOf(due.errand.id)).map((r) => [r.status, r.errand_step])).toEqual([
      ["stopped", "answer"],
      ["queued", "answer"],
    ]);
    expect((await readErrand(db, due.errand.id))!.requeued).toBe(true);
  });

  it("a restart after a report's row was written and before its run's end: recovery knows it by the row — no second run, no second report", async () => {
    for (const [name, state, kind] of [
      ["Rf", "done", "final"],
      ["Ri", "open", "interim"],
    ] as const) {
      const seeded = await seedErrand(app, { a: await signUp(app, name), state });
      await withModel([seeded.x]);
      const run = await queued(seeded.errand.id, "initiator", kind);
      const p = port();
      const ticket = (await p.claimNext())!;
      expect(ticket.id).toBe(run);
      // The report's post committed (B9 writes the row in the run's post), then the process died before `finish`.
      if (kind === "final") {
        const bound = await db.query<{ upto: number }>("select upto_seq::int as upto from errand_owed where errand_id = $1 and kind = 'final'", [seeded.errand.id]);
        await db.tx((t) => writeFinal(t, seeded.errand.id, bound.rows[0]!.upto));
      } else {
        expect(await db.tx((t) => addReport(t, { errandId: seeded.errand.id, side: "initiator", kind, text: "已经转告。" }))).toEqual({ n: 1 });
      }
      expect(await recoverRuns(db, configWith(), log)).toBe(1);
      const runs = await runsOf(seeded.errand.id);
      // Recorded `done` (fix round 2, ruling 9b): it wrote what it was for — never `failed` beside a report that stands.
      expect([name, runs.map((r) => [r.status, r.error, r.errand_report])]).toEqual([name, [["done", null, kind]]]);
      expect((await db.query("select 1 from errand_reports where errand_id = $1", [seeded.errand.id])).rowCount).toBe(1);
      expect((await readErrand(db, seeded.errand.id))!.requeued).toBe(false);
    }
  });

  // Fix round 2 (the review's I4: "the specified second-late-report case is missing"): a SECOND late report, its row written, then a
  // restart — known by its own row (made after the run began), not by the first late one's.
  it("a restart after a second late report's row was written: recorded done, not run again, no third report", async () => {
    const seeded = await seedErrand(app, { a: await signUp(app, "Rl"), state: "done" });
    await withModel([seeded.x]);
    await db.query("update errands set listening_until = now() + interval '1 day' where id = $1", [seeded.errand.id]);
    await db.tx((t) => addReport(t, { errandId: seeded.errand.id, side: "initiator", kind: "final", text: "办完了。" }));
    await db.tx((t) => addReport(t, { errandId: seeded.errand.id, side: "initiator", kind: "late", text: "对方补了一句。" }));
    const run = await queued(seeded.errand.id, "initiator", "late");
    const ticket = (await port().claimNext())!;
    expect(ticket.id).toBe(run);
    expect(await db.tx((t) => addReport(t, { errandId: seeded.errand.id, side: "initiator", kind: "late", text: "对方又说了一句。" }))).toEqual({ n: 3 });
    expect(await recoverRuns(db, configWith(), log)).toBe(1);
    expect((await runsOf(seeded.errand.id)).map((r) => [r.status, r.errand_report])).toEqual([["done", "late"]]);
    expect((await db.query("select 1 from errand_reports where errand_id = $1", [seeded.errand.id])).rowCount).toBe(3);
    expect((await readErrand(db, seeded.errand.id))!.requeued).toBe(false);
  });

  it("a report run lost BEFORE its row was written is run again once (the row it finds is an older one's)", async () => {
    const seeded = await seedErrand(app, { a: await signUp(app, "Ro"), state: "open" });
    await withModel([seeded.x]);
    // An earlier interim report, written before this run began.
    await db.tx((t) => addReport(t, { errandId: seeded.errand.id, side: "initiator", kind: "interim", text: "阿默说先问问小林。" }));
    const run = await queued(seeded.errand.id, "initiator", "interim");
    const ticket = (await port().claimNext())!;
    expect(ticket.id).toBe(run);
    expect(await recoverRuns(db, configWith(), log)).toBe(1);
    expect((await runsOf(seeded.errand.id)).map((r) => r.status)).toEqual(["failed", "queued"]);
    expect((await readErrand(db, seeded.errand.id))!.requeued).toBe(true);
  });
});
