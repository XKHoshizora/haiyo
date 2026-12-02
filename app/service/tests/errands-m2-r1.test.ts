import pg from "pg";
import { describe, expect, test } from "vitest";
import { createAgentPort, recoverRuns } from "../src/agents/port-impl.ts";
import { REPORT_TURN } from "../src/agents/runtime/prompt.ts";
import { createAgentWorker } from "../src/agents/runtime/worker.ts";
import type { Config } from "../src/config.ts";
import { lockConversation } from "../src/conversations/store.ts";
import type { Built, QueueClamp } from "../src/errands/basis.ts";
import { lateMessage, oweFinals, postTurn, runEnded } from "../src/errands/engine.ts";
import { loadReport } from "../src/errands/loaders.ts";
import { errandsNotBuilt, type ErrandsDeps } from "../src/errands/seams.ts";
import { addReport, endErrand, oweds, queueSummary, queueTurn, readErrand, refuseOwed, settleErrand, takeOwed } from "../src/errands/store.ts";
import { insertMessage } from "../src/messages/model.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { seedErrand, type SeededErrand } from "./helpers/errands.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway, type ScriptedGateway } from "./helpers/models.ts";

/**
 * Errands milestone 2, R1 (docs/design/2026-12-01-errands-m2-plan.md, the task table's row R1; D12): X's reports by obligation — a final
 * fixed to the frozen endpoint, read whole from the opening in pages that carry a running summary, never suppressed by an empty suffix; a
 * final its owner's points cannot pay recorded as refused with `no_summary`, and asked for again as the owner's own run; retries and late
 * coverage per obligation. Every rule here runs only with the clamp lifted (`built`, as I3's flip will); clamped, milestone 1 is unchanged.
 */
const { app, db } = useApp({
  ...hermetic({ ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) }, { social: { enabled: true } }),
  agentWorker: false,
});

const LIFTED: Built = { steps: true, extensions: true };
const CLAMPED: Built = { steps: false, extensions: false };
const LIFT20: QueueClamp = { built: LIFTED, turnsPerSide: 20 };

const config = (over: Partial<Config["errands"]> = {}): Config => ({
  ...app.deps.config,
  social: { ...app.deps.config.social, enabled: true },
  errands: { ...app.deps.config.errands, enabled: true, crossOwner: true, turnsPerSide: 20, ...over },
});
const log = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} };
const errandsDeps: ErrandsDeps = { ...errandsNotBuilt, runEnded, askerAdmissible: async () => "ok", afterCommit: () => {} };

function rig(built: Built, c: Config = config(), gateway: ScriptedGateway = scriptedGateway(), errands: ErrandsDeps = errandsDeps) {
  const { blobs, conversations, reads } = app.deps;
  const port = createAgentPort({ db, config: c, blobs, realtime: app.realtime, conversations, reads, log, errands, built });
  const worker = createAgentWorker({ port, models: gateway, runTimeoutMs: c.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: c.tools });
  return { worker, gateway, port };
}

const FAST = ["site", "fast"] as const;
const PAID = ["site", "thinker"] as const;
async function withModel(ids: string[], model: readonly [string, string]) {
  await db.query("update agents set model_source = $2, site_model_id = $3, provider_id = null, provider_model = null where principal_id = any($1::uuid[])", [ids, model[0], model[1]]);
}

const say = (s: string, who: string, text: string, txn: string) =>
  db.tx(async (t) => {
    await lockConversation(t, s);
    return Number((await insertMessage(t, s, who, "text", { text }, txn)).seq);
  });

/** Ten-character lines (ten weight each): a page of weight 22 holds two of them, or the opening ("你好。", weight 3) and one. */
const LINES = ["甲一甲一甲一甲一甲一", "乙二乙二乙二乙二乙二", "丙三丙三丙三丙三丙三", "丁四丁四丁四丁四丁四", "戊五戊五戊五戊五戊五"] as const;

type Thread = SeededErrand & { s: string; a: Actor; b: Actor; seqs: number[] };

/**
 * A cross-owner thread of A's X with B's Y, `open`, X next at 1/1: X's opening then `lines` alternating Y, X, Y … (the opening is
 * LINES-free: "你好。"). Nothing owed, no run.
 */
async function thread(tag: string, lines: readonly string[] = [LINES[0]], o: { sameOwner?: boolean } = {}): Promise<Thread> {
  const a = await signUp(app, `r1a_${tag}`);
  const b = o.sameOwner ? a : await signUp(app, `r1b_${tag}`);
  const seeded = await seedErrand(app, { a, ...(o.sameOwner ? {} : { b }), state: "open", nextSide: "target" });
  const s = seeded.s!;
  await withModel([seeded.x, seeded.y], FAST);
  const seqs = [await say(s, seeded.x, "你好。", `errand:${seeded.errand.id}:opening`)];
  for (const [i, line] of lines.entries()) seqs.push(await say(s, i % 2 === 0 ? seeded.y : seeded.x, line, `l-${tag}-${i}`));
  await db.query("update errands set initiator_turns = 1, target_turns = 1, thread_seq = 2, next_side = null where id = $1", [seeded.errand.id]);
  return { ...seeded, s, a, b, seqs };
}

/** The thread settled (`done`, `end_seq` frozen) and X's final owed by obligation and queued (lifted). The run's id. */
async function settledFinal(t0: Thread): Promise<string> {
  return db.tx(async (t) => {
    await lockConversation(t, t0.s);
    expect(await settleErrand(t, t0.errand.id, 72)).toBe(true);
    const q = await oweFinals(t, t0.errand.id, LIFT20);
    if (q === null) throw new Error("not queued");
    return q.run.id;
  });
}

const runsOf = async (errandId: string) =>
  (
    await db.query<{ id: string; status: string; error: string | null; errand_report: string | null; covers: string; lane: string; caller_id: string }>(
      "select id, status, error, errand_report, covers_seq::text as covers, lane, caller_id from agent_runs where errand_id = $1 order by created_at, id",
      [errandId],
    )
  ).rows;
const reportsOf = async (errandId: string) =>
  (await db.query<{ side: string; kind: string; text: string; upto: string }>("select side, kind, text, upto_seq::text as upto from errand_reports where errand_id = $1 order by n", [errandId])).rows;
const linesOf = async (errandId: string) =>
  (await db.query<{ owner_id: string; code: string }>("select owner_id, code from errand_deliveries where errand_id = $1 and kind = 'line' order by created_at, id", [errandId])).rows;
/** A test that leaves a run of its errand queued (an outcome it asserts, not runs) drops it: the next test's worker would take it first. */
const dropQueued = (errandId: string) => db.query("update agent_runs set status = 'cancelled', finished_at = now() where errand_id = $1 and status = 'queued'", [errandId]);
const requestOf = (g: ScriptedGateway, i: number) => JSON.stringify({ system: g.calls[i]!.system, messages: g.calls[i]!.messages });

describe("R1: loadReport(side, whole)", () => {
  test("whole: from the opening (past an interim's endpoint) a page at a time to the weight, `last` once nothing readable is left to upTo", async () => {
    const t0 = await thread("load", LINES.slice(0, 5));
    const upTo = t0.seqs.at(-1)!;
    // An interim covered everything to the third line: the final reads from the opening all the same.
    await db.tx((t) => addReport(t, { errandId: t0.errand.id, side: "initiator", kind: "interim", text: "进展", uptoSeq: t0.seqs[3]! }));
    const base = { errandId: t0.errand.id, revision: 0, conversationId: t0.s, side: "initiator" as const, upTo, maxWeight: 22 };
    const p1 = await loadReport(db, { ...base, whole: true, after: null });
    expect(p1.thread.map((m) => m.text)).toEqual(["你好。", LINES[0]]);
    expect([p1.endpoint, p1.last]).toEqual([t0.seqs[1], false]);
    const p2 = await loadReport(db, { ...base, whole: true, after: p1.endpoint });
    expect(p2.thread.map((m) => m.text)).toEqual([LINES[1], LINES[2]]);
    expect([p2.endpoint, p2.last]).toEqual([t0.seqs[3], false]);
    const p3 = await loadReport(db, { ...base, whole: true, after: p2.endpoint });
    expect(p3.thread.map((m) => m.text)).toEqual([LINES[3], LINES[4]]);
    expect([p3.endpoint, p3.last]).toEqual([upTo, true]);
    // Not whole: milestone 1's range, after the interim's endpoint.
    const m1 = await loadReport(db, base);
    expect(m1.thread.map((m) => m.text)).toEqual([LINES[3], LINES[4]]);
  });
});

describe("R1: X's final by obligation (lifted)", () => {
  test("settled with X busy, the final stays owed at end_seq: B's later words are not in it (finals to end_seq)", async () => {
    const t0 = await thread("endseq");
    // X has a run in S (an interim) when the thread settles: the final cannot be queued at once.
    const interim = await db.tx((t) => queueTurn(t, t0.errand.id, "initiator", "interim"));
    expect(interim).not.toBe("deferred");
    const posted = await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      return postTurn(t, { errandId: t0.errand.id, turn: 1 }, { errands: { turnsPerSide: 1, lifetimeHours: 72 } }, LIFT20);
    });
    expect([posted.settled, posted.queued]).toEqual([true, null]);
    const e = (await readErrand(db, t0.errand.id))!;
    expect(e.endSeq).toBe(t0.seqs.at(-1));
    expect((await oweds(db, t0.errand.id)).map((o) => [o.side, o.kind, o.uptoSeq])).toEqual([["initiator", "final", e.endSeq]]);
    await say(t0.s, t0.b.id, "其实周日更好。", "b-after");
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where id = $1", [(interim as { run: { id: string } }).run.id]);
    const q = await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      return takeOwed(t, { agentId: t0.x, conversationId: t0.s }, LIFT20);
    });
    expect(q?.errand.step).toBe("final");
    expect((await runsOf(t0.errand.id)).at(-1)!.covers).toBe(String(e.endSeq));
    await dropQueued(t0.errand.id);
  });

  test("paged: each page one call carrying the running summary as X's own earlier answer; only the last call's text is the report", async () => {
    const t0 = await thread("paged", LINES.slice(0, 5));
    const run = await settledFinal(t0);
    const r = rig(LIFTED, config({ stepThreadWeight: 22 }));
    r.gateway.reply("摘要一");
    r.gateway.reply("摘要二");
    r.gateway.reply("最后的转述");
    for (let i = 0; i < 3; i++) expect(await r.worker.runOnce()).toBe(true);
    expect(await r.worker.runOnce()).toBe(false);
    expect(r.gateway.calls.length).toBe(3);
    // Page 1: the opening and the first line, nothing later; one turn.
    expect(requestOf(r.gateway, 0)).toContain(LINES[0]);
    expect(requestOf(r.gateway, 0)).not.toContain(LINES[1]);
    expect(r.gateway.calls[0]!.messages.length).toBe(1);
    // Page 2: its own lines, and page 1's answer as X's earlier turn — never page 1's lines again.
    expect(requestOf(r.gateway, 1)).toContain(LINES[2]);
    expect(requestOf(r.gateway, 1)).not.toContain(LINES[0]);
    expect(r.gateway.calls[1]!.messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(JSON.stringify(r.gateway.calls[1]!.messages)).toContain("摘要一");
    expect(JSON.stringify(r.gateway.calls[1]!.messages)).toContain(REPORT_TURN);
    // Page 3 (the last): page 2's summary carried, not page 1's.
    expect(JSON.stringify(r.gateway.calls[2]!.messages)).toContain("摘要二");
    expect(JSON.stringify(r.gateway.calls[2]!.messages)).not.toContain("摘要一");
    expect(requestOf(r.gateway, 2)).toContain(LINES[4]);
    // One report, the last text, covering end_seq; every page run done at end_seq; the done line once.
    const endSeq = String((await readErrand(db, t0.errand.id))!.endSeq);
    expect(await reportsOf(t0.errand.id)).toEqual([{ side: "initiator", kind: "final", text: "最后的转述", upto: endSeq }]);
    const runs = await runsOf(t0.errand.id);
    expect(runs.map((x) => [x.status, x.errand_report, x.covers])).toEqual([
      ["done", "final", endSeq],
      ["done", "final", endSeq],
      ["done", "final", endSeq],
    ]);
    expect(runs[0]!.id).toBe(run);
    expect((await linesOf(t0.errand.id)).map((l) => l.code)).toEqual(["done"]);
    expect(await oweds(db, t0.errand.id)).toEqual([]);
  });

  test("a page posted, then the process lost: start-up recovery queues the next page (same endpoint), never page 1 again", async () => {
    const t0 = await thread("pagelost", LINES.slice(0, 3));
    const run = await settledFinal(t0);
    // As page 1's post left it: the running summary on the run, its endpoint short of what it covers; still running.
    await db.query("update agent_runs set status = 'running', started_at = now(), errand_basis = '摘要一', errand_thread_seq = $2 where id = $1", [run, t0.seqs[1]]);
    await recoverRuns(db, config({ stepThreadWeight: 22 }), log, () => new Date(), LIFTED);
    const runs = await runsOf(t0.errand.id);
    expect(runs.length).toBe(2);
    expect([runs[1]!.status, runs[1]!.errand_report, runs[1]!.covers]).toEqual(["queued", "final", runs[0]!.covers]);
    const r = rig(LIFTED, config({ stepThreadWeight: 22 }));
    r.gateway.reply("最后的转述");
    expect(await r.worker.runOnce()).toBe(true);
    expect(requestOf(r.gateway, 0)).not.toContain(LINES[0]);
    expect(requestOf(r.gateway, 0)).toContain(LINES[2]);
    expect(JSON.stringify(r.gateway.calls[0]!.messages)).toContain("摘要一");
    expect((await reportsOf(t0.errand.id)).map((x) => x.text)).toEqual(["最后的转述"]);
  });

  test("the owner's press, paged: a page posted then lost continues as the owner's own run (its obligation, refused, still stands)", async () => {
    const t0 = await thread("presslost", LINES.slice(0, 3));
    const first = await settledFinal(t0);
    await db.query("update agent_runs set status = 'failed', error = 'no_quota', finished_at = now() where id = $1", [first]);
    expect(await db.tx((t) => refuseOwed(t, first))).toBe(true);
    const pressed = await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      return queueSummary(t, t0.errand.id, "initiator");
    });
    const press = pressed!.run.id;
    await db.query("update agent_runs set status = 'running', started_at = now(), errand_basis = '摘要一', errand_thread_seq = $2 where id = $1", [press, t0.seqs[1]]);
    await recoverRuns(db, config({ stepThreadWeight: 22 }), log, () => new Date(), LIFTED);
    const runs = await runsOf(t0.errand.id);
    expect(runs.map((x) => [x.status, x.lane, x.caller_id, x.covers])).toEqual([
      ["failed", "own", t0.a.id, runs[0]!.covers],
      ["failed", "own", t0.a.id, runs[0]!.covers],
      ["queued", "own", t0.a.id, runs[0]!.covers],
    ]);
    // Still refused (the button stays until a final is written).
    expect((await oweds(db, t0.errand.id)).map((o) => [o.kind, o.refusedAt !== null])).toEqual([["final", true]]);
    await dropQueued(t0.errand.id);
  });

  test("an empty suffix never suppresses a final: an interim covered everything, the final is still written, from the opening", async () => {
    const t0 = await thread("empty", [LINES[0]]);
    await db.tx((t) => addReport(t, { errandId: t0.errand.id, side: "initiator", kind: "interim", text: "进展", uptoSeq: t0.seqs.at(-1)! }));
    await settledFinal(t0);
    const r = rig(LIFTED);
    r.gateway.reply("对方说周六可以。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.gateway.calls.length).toBe(1);
    expect(requestOf(r.gateway, 0)).toContain(LINES[0]);
    expect((await reportsOf(t0.errand.id)).map((x) => x.kind)).toEqual(["interim", "final"]);
  });

  test("a lost final is retried once per obligation at its endpoint (never S's later words), the errand's requeue untouched; lost again, recorded on its obligation (the owner's button), then the done line", async () => {
    const t0 = await thread("lost");
    await settledFinal(t0);
    const endSeq = String((await readErrand(db, t0.errand.id))!.endSeq);
    await say(t0.s, t0.b.id, "其实周日更好。", "b-after");
    const r = rig(LIFTED);
    r.gateway.fail("provider_unavailable", { status: 503 });
    expect(await r.worker.runOnce()).toBe(true);
    let runs = await runsOf(t0.errand.id);
    expect(runs.map((x) => [x.status, x.covers])).toEqual([
      ["failed", endSeq],
      ["queued", endSeq],
    ]);
    expect((await readErrand(db, t0.errand.id))!.requeued).toBe(false);
    r.gateway.fail("provider_unavailable", { status: 503 });
    expect(await r.worker.runOnce()).toBe(true);
    runs = await runsOf(t0.errand.id);
    expect(runs.map((x) => x.status)).toEqual(["failed", "failed"]);
    // (Fix round 1, finding 8: a closing line only after a report or a recorded refusal.)
    expect((await oweds(db, t0.errand.id)).map((o) => [o.kind, String(o.uptoSeq), o.refusedAt !== null])).toEqual([["final", endSeq, true]]);
    expect((await linesOf(t0.errand.id)).map((l) => l.code)).toEqual(["done"]);
  });

  test("a final on an ENDED errand (owed at end_seq) is admitted and written; clamped, the same ticket is never admitted", async () => {
    for (const [tag, built] of [["endedL", LIFTED], ["endedC", CLAMPED]] as const) {
      const t0 = await thread(tag);
      const q = await db.tx(async (t) => {
        await lockConversation(t, t0.s);
        await endErrand(t, t0.errand.id, "cancelled", { by: t0.a.id });
        return oweFinals(t, t0.errand.id, LIFT20);
      });
      expect(q?.errand.step).toBe("final");
      await say(t0.s, t0.b.id, "那就算了。", `after-${tag}`);
      const r = rig(built);
      r.gateway.reply("对方说周六可以，后来主人结束了。");
      expect(await r.worker.runOnce()).toBe(true);
      if (built === LIFTED) {
        expect(r.gateway.calls.length).toBe(1);
        expect(requestOf(r.gateway, 0)).not.toContain("那就算了");
        expect(await reportsOf(t0.errand.id)).toEqual([{ side: "initiator", kind: "final", text: "对方说周六可以，后来主人结束了。", upto: String(t0.seqs.at(-1)) }]);
      } else {
        expect(r.gateway.calls.length).toBe(0);
        expect(await reportsOf(t0.errand.id)).toEqual([]);
      }
    }
  });

  test("an ending at a run's end (Y's answer unpaid: money) owes X's final at end_seq and queues it; clamped, nothing but the ending", async () => {
    for (const [tag, built] of [["moneyL", LIFTED], ["moneyC", CLAMPED]] as const) {
      // (Same owner: Y's answer is A's own run, refused by A's points — `no_quota`, as errands-b-post has it.)
      const t0 = await thread(tag, [], { sameOwner: true });
      await db.query("update errands set initiator_turns = 1, target_turns = 0, thread_seq = 1, next_side = 'target' where id = $1", [t0.errand.id]);
      const q = await db.tx(async (t) => {
        await lockConversation(t, t0.s);
        return queueTurn(t, t0.errand.id, "target", "answer", LIFT20);
      });
      expect(q).not.toBe("deferred");
      await withModel([t0.y], PAID);
      const r = rig(built);
      expect(await r.worker.runOnce()).toBe(true);
      expect((await runsOf(t0.errand.id)).map((x) => [x.status, x.error])[0]).toEqual(["failed", "no_quota"]);
      const e = (await readErrand(db, t0.errand.id))!;
      expect([e.state, e.endReason, e.endCause, e.endSide, e.endSeq]).toEqual(["ended", "unavailable", "money", "target", t0.seqs[0]]);
      const runs = await runsOf(t0.errand.id);
      if (built === LIFTED) {
        expect(runs.map((x) => [x.status, x.errand_report, x.covers])).toEqual([
          ["failed", null, runs[0]!.covers],
          ["queued", "final", String(e.endSeq)],
        ]);
        await dropQueued(t0.errand.id);
      } else {
        expect(runs.map((x) => x.status)).toEqual(["failed"]);
      }
    }
  });

  test("oweFinals writes nothing clamped (milestone 1: no final after an ending)", async () => {
    const t0 = await thread("owe-clamped");
    const q = await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      await endErrand(t, t0.errand.id, "cancelled", { by: t0.a.id });
      return oweFinals(t, t0.errand.id, {});
    });
    expect(q).toBe(null);
    expect(await oweds(db, t0.errand.id)).toEqual([]);
  });
});

describe("R1: a final the owner's points cannot pay (D12; lifted)", () => {
  test("refused: recorded on the obligation, no_summary once, no report, no done line; the owner's press is A's own run, refused again counts a try and says nothing more; paid, the final is written and the obligation goes", async () => {
    const t0 = await thread("refused");
    await settledFinal(t0);
    const endSeq = (await readErrand(db, t0.errand.id))!.endSeq;
    await withModel([t0.x], PAID);
    const r = rig(LIFTED);
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.gateway.calls.length).toBe(0);
    expect((await runsOf(t0.errand.id)).map((x) => [x.status, x.error])).toEqual([["failed", "no_quota"]]);
    let owed = await oweds(db, t0.errand.id);
    expect(owed.map((o) => [o.side, o.kind, o.uptoSeq, o.tries, o.refusedAt !== null])).toEqual([["initiator", "final", endSeq, 1, true]]);
    expect(await linesOf(t0.errand.id)).toEqual([{ owner_id: t0.a.id, code: "no_summary" }]);
    expect(await reportsOf(t0.errand.id)).toEqual([]);
    const e = (await readErrand(db, t0.errand.id))!;
    expect([e.state, e.initiatorOwed]).toEqual(["done", null]);
    // The press: the owner's own run (lane own, caller A), still unpaid → one try more, no second line.
    const press = async () =>
      db.tx(async (t) => {
        await lockConversation(t, t0.s);
        return queueSummary(t, t0.errand.id, "initiator");
      });
    expect((await press())?.run.id).toBeTruthy();
    const pressed = (await runsOf(t0.errand.id)).at(-1)!;
    expect([pressed.lane, pressed.caller_id, pressed.covers]).toEqual(["own", t0.a.id, String(endSeq)]);
    expect(await r.worker.runOnce()).toBe(true);
    owed = await oweds(db, t0.errand.id);
    expect(owed.map((o) => [o.kind, o.tries, o.refusedAt !== null])).toEqual([["final", 2, true]]);
    expect((await linesOf(t0.errand.id)).map((l) => l.code)).toEqual(["no_summary"]);
    // Paid now: written, the obligation gone.
    await withModel([t0.x], FAST);
    expect((await press())?.run.id).toBeTruthy();
    r.gateway.reply("对方说周六可以。");
    expect(await r.worker.runOnce()).toBe(true);
    expect((await reportsOf(t0.errand.id)).map((x) => [x.kind, x.upto])).toEqual([["final", String(endSeq)]]);
    expect(await oweds(db, t0.errand.id)).toEqual([]);
  });

  test("clamped (milestone 1), the same unpaid final is not recorded as refused: the done line, nothing owed", async () => {
    const t0 = await thread("refusedC");
    await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      await settleErrand(t, t0.errand.id, 72);
      await queueTurn(t, t0.errand.id, "initiator", "final");
    });
    await withModel([t0.x], PAID);
    const r = rig(CLAMPED);
    expect(await r.worker.runOnce()).toBe(true);
    expect(await oweds(db, t0.errand.id)).toEqual([]);
    expect((await linesOf(t0.errand.id)).map((l) => l.code)).toEqual(["done"]);
  });
});

describe("R1: late per obligation (lifted)", () => {
  test("a late range longer than a page is one late report (paged), not a second late slot spent", async () => {
    const t0 = await thread("late", [LINES[0]]);
    await settledFinal(t0);
    const r = rig(LIFTED, config({ stepThreadWeight: 22 }));
    r.gateway.reply("对方说周六可以。");
    expect(await r.worker.runOnce()).toBe(true);
    // B's and Y's later words: four lines, two pages.
    for (const [i, line] of LINES.slice(1, 5).entries()) await say(t0.s, i % 2 === 0 ? t0.b.id : t0.y, line, `late-${i}`);
    const q = await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      return queueTurn(t, t0.errand.id, "initiator", "late", LIFT20);
    });
    expect(q).not.toBe("deferred");
    r.gateway.reply("后来摘要");
    r.gateway.reply("后来的转述");
    expect(await r.worker.runOnce()).toBe(true);
    expect(await r.worker.runOnce()).toBe(true);
    expect(await r.worker.runOnce()).toBe(false);
    expect(requestOf(r.gateway, 1)).toContain(LINES[1]);
    expect(requestOf(r.gateway, 1)).not.toContain(LINES[3]);
    expect(JSON.stringify(r.gateway.calls[2]!.messages)).toContain("后来摘要");
    expect((await reportsOf(t0.errand.id)).map((x) => [x.kind, x.text])).toEqual([
      ["final", "对方说周六可以。"],
      ["late", "后来的转述"],
    ]);
    expect((await readErrand(db, t0.errand.id))!.initiatorLate).toBe(1);
  });

  test("clamped (milestone 1), the same late range is cut at the weight and the rest owed as a second late report", async () => {
    const t0 = await thread("lateC", [LINES[0]]);
    await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      await settleErrand(t, t0.errand.id, 72);
      await queueTurn(t, t0.errand.id, "initiator", "final");
    });
    const r = rig(CLAMPED, config({ stepThreadWeight: 22 }));
    r.gateway.reply("对方说周六可以。");
    expect(await r.worker.runOnce()).toBe(true);
    for (const [i, line] of LINES.slice(1, 5).entries()) await say(t0.s, i % 2 === 0 ? t0.b.id : t0.y, line, `lateC-${i}`);
    await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      await queueTurn(t, t0.errand.id, "initiator", "late");
    });
    r.gateway.reply("后来一");
    r.gateway.reply("后来二");
    expect(await r.worker.runOnce()).toBe(true);
    expect(await r.worker.runOnce()).toBe(true);
    expect((await reportsOf(t0.errand.id)).map((x) => x.kind)).toEqual(["final", "late", "late"]);
  });
});

/** Every statement text and its binding count sent by any pool connection while `fn` runs (pg's client, as errands-b-quiet counts them). */
async function statements(fn: () => Promise<unknown>): Promise<Array<{ text: string; values: number }>> {
  const seen: Array<{ text: string; values: number }> = [];
  const original = pg.Client.prototype.query;
  pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
    const q = args[0] as string | { text?: string; values?: unknown[] } | undefined;
    const text = typeof q === "string" ? q : q?.text;
    const values = Array.isArray(args[1]) ? args[1] : typeof q === "object" && Array.isArray(q?.values) ? q.values : [];
    if (typeof text === "string") seen.push({ text, values: values.length });
    return (original as (...a: unknown[]) => unknown).apply(this, args);
  } as typeof original;
  try {
    await fn();
  } finally {
    pg.Client.prototype.query = original;
  }
  return seen;
}

describe("R1 fix round 1 (the task review's findings; lifted unless said)", () => {
  test("#1: X's final refused at admission is recorded in admission's own transaction — a process lost before `finish` loses nothing", async () => {
    const t0 = await thread("f1");
    const run = await settledFinal(t0);
    await withModel([t0.x], PAID);
    const r = rig(LIFTED);
    const ticket = (await r.port.claimNext())!;
    expect(ticket.id).toBe(run);
    // (No `finish`: the process is lost right after `begin`.)
    await r.port.begin(ticket);
    const runs = await db.query<{ status: string; error: string | null }>("select status, error from agent_runs where errand_id = $1", [t0.errand.id]);
    expect(runs.rows.map((x) => [x.status, x.error])).toEqual([["failed", "no_quota"]]);
    expect((await oweds(db, t0.errand.id)).map((o) => [o.kind, o.refusedAt !== null])).toEqual([["final", true]]);
    expect((await linesOf(t0.errand.id)).map((l) => l.code)).toEqual(["no_summary"]);
  });

  test("#2: a final queued as milestone 1 queues it (covering S's words after the settling) reads only to end_seq once lifted", async () => {
    const t0 = await thread("f2");
    await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      await settleErrand(t, t0.errand.id, 72);
    });
    const endSeq = (await readErrand(db, t0.errand.id))!.endSeq!;
    await say(t0.s, t0.b.id, "其实周日更好。", "f2-after");
    await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      await queueTurn(t, t0.errand.id, "initiator", "final");
    });
    const r = rig(LIFTED);
    r.gateway.reply("对方说周六可以。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(requestOf(r.gateway, 0)).not.toContain("其实周日更好");
    expect((await reportsOf(t0.errand.id)).map((x) => [x.kind, x.upto])).toEqual([["final", String(endSeq)]]);
    await dropQueued(t0.errand.id);
  });

  // A written need (agents/runs.ts `interjection`, not R1's): kept as an expected failure until that file exempts a frozen final.
  test.fails("#3 (written need): A's words in S after an ENDED errand's final is queued leave that final owed or queued", async () => {
    const t0 = await thread("f3");
    await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      await endErrand(t, t0.errand.id, "cancelled", { by: t0.a.id });
      await oweFinals(t, t0.errand.id, LIFT20);
    });
    try {
      expect((await api(app, t0.a, "POST", `/api/conversations/${t0.s}/messages`, { text: "算了", clientTxn: "f3-a" })).status).toBe(201);
      const queued = (await runsOf(t0.errand.id)).filter((x) => x.status === "queued").length;
      expect(queued + (await oweds(db, t0.errand.id)).length).toBeGreaterThan(0);
    } finally {
      await dropQueued(t0.errand.id);
    }
  });

  test("#4: X's interim refused for A's points ends the errand and owes X's final at end_seq", async () => {
    const t0 = await thread("f4i");
    const q = await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      return queueTurn(t, t0.errand.id, "initiator", "interim", LIFT20);
    });
    expect(q).not.toBe("deferred");
    await withModel([t0.x], PAID);
    const r = rig(LIFTED);
    expect(await r.worker.runOnce()).toBe(true);
    const e = (await readErrand(db, t0.errand.id))!;
    expect([e.state, e.endCause, e.endSide]).toEqual(["ended", "money", "initiator"]);
    expect((await runsOf(t0.errand.id)).map((x) => [x.status, x.errand_report, x.covers])).toEqual([
      ["failed", "interim", String(t0.seqs.at(-1))],
      ["queued", "final", String(e.endSeq)],
    ]);
    await dropQueued(t0.errand.id);
  });

  test("#4: Y's answer refused at admission by A's share ends the errand and owes X's final at end_seq", async () => {
    const t0 = await thread("f4y");
    await db.query("update errands set target_turns = 0, next_side = 'target' where id = $1", [t0.errand.id]);
    const q = await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      return queueTurn(t, t0.errand.id, "target", "answer", LIFT20);
    });
    expect(q).not.toBe("deferred");
    const r = rig(LIFTED, config(), scriptedGateway(), { ...errandsDeps, askerAdmissible: async () => "asker_share" });
    expect(await r.worker.runOnce()).toBe(true);
    const e = (await readErrand(db, t0.errand.id))!;
    expect([e.state, e.endCause, e.endSide]).toEqual(["ended", "asker_share", "target"]);
    const runs = await runsOf(t0.errand.id);
    expect(runs.map((x) => [x.status, x.errand_report])).toEqual([
      ["cancelled", null],
      ["queued", "final"],
    ]);
    expect(runs[1]!.covers).toBe(String(e.endSeq));
    await dropQueued(t0.errand.id);
  });

  test("#5: a message heavier than a page is given whole over pages (an offset into it kept), never cut and marked complete", async () => {
    const heavy = "甲".repeat(22) + "乙".repeat(8);
    const t0 = await thread("f5", [heavy]);
    const base = { errandId: t0.errand.id, revision: 0, conversationId: t0.s, side: "initiator" as const, upTo: t0.seqs[1]!, maxWeight: 22 };
    const p1 = await loadReport(db, { ...base, whole: true, after: null });
    expect(p1.thread.map((m) => m.text)).toEqual(["你好。"]);
    const p2 = await loadReport(db, { ...base, whole: true, after: p1.endpoint, from: p1.cut });
    expect(p2.thread.map((m) => m.text)).toEqual(["甲".repeat(22)]);
    expect([p2.last, p2.cut]).toEqual([false, 22]);
    const p3 = await loadReport(db, { ...base, whole: true, after: p2.endpoint, from: p2.cut });
    expect(p3.thread.map((m) => m.text)).toEqual(["乙".repeat(8)]);
    expect([p3.endpoint, p3.last, p3.cut]).toEqual([t0.seqs[1], true, null]);
    // Through the worker: three pages, the last given the message's end; one report.
    await settledFinal(t0);
    const r = rig(LIFTED, config({ stepThreadWeight: 22 }));
    r.gateway.reply("摘要一");
    r.gateway.reply("摘要二");
    r.gateway.reply("最后的转述");
    for (let i = 0; i < 3; i++) expect(await r.worker.runOnce()).toBe(true);
    expect(requestOf(r.gateway, 2)).toContain("乙".repeat(8));
    expect(requestOf(r.gateway, 2)).not.toContain("甲甲");
    expect((await reportsOf(t0.errand.id)).map((x) => x.text)).toEqual(["最后的转述"]);
  });

  test("#5: a later page whose running summary cannot be given whole makes no call (never a page without what the pages before came to)", async () => {
    const t0 = await thread("f5s", LINES.slice(0, 3));
    const run = await settledFinal(t0);
    const summary = "摘".repeat(400_000);
    await db.query("update agent_runs set status = 'running', started_at = now(), errand_basis = $3, errand_thread_seq = $2 where id = $1", [run, t0.seqs[1], summary]);
    await recoverRuns(db, config({ stepThreadWeight: 22 }), log, () => new Date(), LIFTED);
    const r = rig(LIFTED, config({ stepThreadWeight: 22 }));
    r.gateway.reply("最后的转述");
    expect(await r.worker.runOnce()).toBe(true);
    for (const c of r.gateway.calls) expect(JSON.stringify(c.messages)).toContain("摘摘摘摘");
    expect(r.gateway.calls.length).toBe(0);
    await dropQueued(t0.errand.id);
  });

  test("#6, #7: with X's final refused, B's later words owe a late report (from end_seq); the final the owner then asks for never rewinds where the next late reads from", async () => {
    const t0 = await thread("f67");
    await settledFinal(t0);
    await withModel([t0.x], PAID);
    const r = rig(LIFTED);
    expect(await r.worker.runOnce()).toBe(true);
    expect((await oweds(db, t0.errand.id)).map((o) => [o.kind, o.refusedAt !== null])).toEqual([["final", true]]);
    await withModel([t0.x], FAST);
    const late = async (text: string, txn: string) => {
      await say(t0.s, t0.b.id, text, txn);
      return db.tx(async (t) => {
        await lockConversation(t, t0.s);
        return lateMessage(t, t0.s, t0.b.id, config(), LIFT20);
      });
    };
    expect((await late("其实周日更好。", "f67-1"))?.queued?.errand.step).toBe("late");
    r.gateway.reply("后来对方说周日更好。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(requestOf(r.gateway, 0)).toContain("其实周日更好");
    expect(requestOf(r.gateway, 0)).not.toContain(LINES[0]);
    // The owner's press: the final, written after the late.
    await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      return queueSummary(t, t0.errand.id, "initiator");
    });
    r.gateway.reply("对方说周六可以。");
    expect(await r.worker.runOnce()).toBe(true);
    expect((await reportsOf(t0.errand.id)).map((x) => x.kind)).toEqual(["late", "final"]);
    // The next late reads after the late's endpoint, not after the final's.
    expect((await late("还有，带伞。", "f67-2"))?.queued?.errand.step).toBe("late");
    r.gateway.reply("对方提醒带伞。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(requestOf(r.gateway, 2)).toContain("带伞");
    expect(requestOf(r.gateway, 2)).not.toContain("其实周日更好");
  });

  test("#6: a late message past `lateReports` says `late_spent` to A once (lifted); clamped, nothing (milestone 1)", async () => {
    for (const [tag, clamp] of [["f6L", LIFT20], ["f6C", {}]] as const) {
      const t0 = await thread(tag);
      await db.tx(async (t) => {
        await lockConversation(t, t0.s);
        await settleErrand(t, t0.errand.id, 72);
      });
      await db.query("update errands set initiator_late = 2 where id = $1", [t0.errand.id]);
      await say(t0.s, t0.b.id, "还有一件事。", `${tag}-1`);
      const q = await db.tx(async (t) => {
        await lockConversation(t, t0.s);
        return lateMessage(t, t0.s, t0.b.id, config(), clamp);
      });
      expect(q).toEqual({ queued: null });
      expect((await linesOf(t0.errand.id)).map((l) => l.code)).toEqual(clamp === LIFT20 ? ["late_spent"] : []);
    }
  });

  test("#8: after a refusal, a press lost once is tried again as the owner's own run — the refusal is no loss, and no done line follows no_summary", async () => {
    const t0 = await thread("f8p");
    await settledFinal(t0);
    const endSeq = String((await readErrand(db, t0.errand.id))!.endSeq);
    await withModel([t0.x], PAID);
    const r = rig(LIFTED);
    expect(await r.worker.runOnce()).toBe(true);
    await withModel([t0.x], FAST);
    await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      return queueSummary(t, t0.errand.id, "initiator");
    });
    r.gateway.fail("provider_unavailable", { status: 503 });
    expect(await r.worker.runOnce()).toBe(true);
    const runs = await runsOf(t0.errand.id);
    expect(runs.map((x) => [x.status, x.lane, x.caller_id, x.covers])).toEqual([
      ["failed", "own", t0.a.id, endSeq],
      ["failed", "own", t0.a.id, endSeq],
      ["queued", "own", t0.a.id, endSeq],
    ]);
    expect((await linesOf(t0.errand.id)).map((l) => l.code)).toEqual(["no_summary"]);
    await dropQueued(t0.errand.id);
  });

  test("#8: a final written on an ENDED errand closes with the ending's line alone (no done line)", async () => {
    const t0 = await thread("f8e");
    await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      await endErrand(t, t0.errand.id, "cancelled", { by: t0.a.id });
      await oweFinals(t, t0.errand.id, LIFT20);
    });
    const before = (await linesOf(t0.errand.id)).map((l) => l.code);
    const r = rig(LIFTED);
    r.gateway.reply("对方说周六可以，后来主人结束了。");
    expect(await r.worker.runOnce()).toBe(true);
    expect((await reportsOf(t0.errand.id)).map((x) => x.kind)).toEqual(["final"]);
    expect((await linesOf(t0.errand.id)).map((l) => l.code)).toEqual(before);
  });

  test("#9: owing X's final twice before it posts queues one run and leaves nothing owed behind it", async () => {
    const t0 = await thread("f9");
    await settledFinal(t0);
    const again = await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      return oweFinals(t, t0.errand.id, LIFT20);
    });
    expect(again).toBe(null);
    expect(await oweds(db, t0.errand.id)).toEqual([]);
    await dropQueued(t0.errand.id);
  });

  test("#11: clamped, admission sends milestone 1's statement (five bindings, no reports arm)", async () => {
    const t0 = await thread("f11");
    await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      await settleErrand(t, t0.errand.id, 72);
      await queueTurn(t, t0.errand.id, "initiator", "final");
    });
    const r = rig(CLAMPED);
    r.gateway.reply("对方说周六可以。");
    const seen = await statements(() => r.worker.runOnce());
    const admitted = seen.filter((s) => s.text.includes("update agent_runs r set errand_thread_seq = case when $3::boolean"));
    expect(admitted.length).toBeGreaterThan(0);
    for (const s of admitted) {
      expect(s.values).toBe(5);
      expect(s.text).not.toContain("$6");
    }
  });
});
