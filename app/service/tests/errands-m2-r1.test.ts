import pg from "pg";
import { describe, expect, test } from "vitest";
import { createAgentPort, nextPageWeight, recoverRuns } from "../src/agents/port-impl.ts";
import { interruptRuns, triggerInSocial } from "../src/agents/runs.ts";
import { REPORT_TURN } from "../src/agents/runtime/prompt.ts";
import { createAgentWorker } from "../src/agents/runtime/worker.ts";
import { lockAgent } from "../src/agents/store.ts";
import type { Config } from "../src/config.ts";
import { lockConversation, lockForWrite } from "../src/conversations/store.ts";
import type { Db, Tx } from "../src/db.ts";
import type { Built, QueueClamp } from "../src/errands/basis.ts";
import { deliverPending } from "../src/errands/deliver.ts";
import { keepOwed, lateMessage, oweFinals, postTurn, refuseReport, reportEnded, runEnded } from "../src/errands/engine.ts";
import { loadReport } from "../src/errands/loaders.ts";
import { errandsNotBuilt, type ErrandsDeps } from "../src/errands/seams.ts";
import { addReport, endErrand, lockErrand, oweFinal, oweds, owedKey, queueSummary, queueTurn, readErrand, refuseOwed, settleErrand, takeOwed } from "../src/errands/store.ts";
import { sweep } from "../src/errands/sweep.ts";
import { insertMessage } from "../src/messages/model.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { CLAMPED, M1_QUEUE, seedErrand, setOwed, type SeededErrand } from "./helpers/errands.ts";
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
const LIFT20: QueueClamp = { built: LIFTED, turnsPerSide: 20 };

const config = (over: Partial<Config["errands"]> = {}): Config => ({
  ...app.deps.config,
  social: { ...app.deps.config.social, enabled: true },
  errands: { ...app.deps.config.errands, enabled: true, crossOwner: true, turnsPerSide: 20, ...over },
});
const log = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} };
const errandsDeps: ErrandsDeps = { ...errandsNotBuilt, runEnded, askerAdmissible: async () => "ok", afterCommit: () => {} };

/**
 * A port and a by-hand worker. Each `runOnce` is followed by the outbox (`deliverPending`), as the app's `afterCommit` delivers after every
 * commit: R2 fix round 2, F1 — a report obligation goes only in the transaction that stores its report's message in A's chat, and what it
 * derives is queued then.
 */
function rig(built: Built, c: Config = config(), gateway: ScriptedGateway = scriptedGateway(), errands: ErrandsDeps = errandsDeps) {
  const { blobs, conversations, reads } = app.deps;
  const port = createAgentPort({ db, config: c, blobs, realtime: app.realtime, conversations, reads, log, errands, built });
  const byHand = createAgentWorker({ port, models: gateway, runTimeoutMs: c.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: c.tools });
  const worker = Object.assign(Object.create(byHand) as typeof byHand, {
    runOnce: async () => {
      const ran = await byHand.runOnce();
      await deliverPending({ db, config: c, log });
      return ran;
    },
  });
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
/**
 * R2S: what is owed AND every refused obligation — a refused one stays a row of `errand_obligations`, discharged once its told line is in
 * A's chat (then no longer in `oweds`, what is owed): its side, kind, endpoint, tries, refusal, and whether its line is stored (`told`).
 */
const owedOrRefused = async (errandId: string) =>
  (
    await db.query<{ side: string; kind: string; upto: string | null; tries: number; refused_at: Date | null; told: boolean }>(
      `select side, kind, upto_seq::text as upto, tries, refused_at, refusal_line_id is not null as told from errand_obligations
        where errand_id = $1 and ((report_message_id is null and refusal_line_id is null) or refused_at is not null) order by side, kind, upto_seq`,
      [errandId],
    )
  ).rows.map((r) => ({ side: r.side, kind: r.kind, uptoSeq: r.upto === null ? null : Number(r.upto), tries: r.tries, refusedAt: r.refused_at, told: r.told }));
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
    // (I3 step 4: the settling owes both finals; X is busy, so the run it queues is Y's final for B.)
    expect([posted.settled, posted.queued?.errand.step ?? null]).toEqual([true, "final"]);
    const e = (await readErrand(db, t0.errand.id))!;
    expect(e.endSeq).toBe(t0.seqs.at(-1));
    expect((await oweds(db, t0.errand.id)).map((o) => [o.side, o.kind, o.uptoSeq])).toEqual([["initiator", "final", e.endSeq], ["target", "final", e.endSeq]]);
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
    // (R1S: a refusal tells A — the table refuses one that names no line.)
    await db.tx(async (t) => refuseReport(t, (await lockErrand(t, t0.errand.id))!, { id: first, report: "final" }));
    expect((await oweds(db, t0.errand.id)).map((o) => [o.kind, o.refusedAt !== null])).toEqual([["final", true]]);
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
    expect((await owedOrRefused(t0.errand.id)).map((o) => [o.kind, String(o.uptoSeq), o.refusedAt !== null])).toEqual([["final", endSeq, true]]);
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
      return oweFinals(t, t0.errand.id, M1_QUEUE);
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
    let owed = await owedOrRefused(t0.errand.id);
    expect(owed.map((o) => [o.side, o.kind, o.uptoSeq, o.tries, o.refusedAt !== null])).toEqual([["initiator", "final", endSeq, 1, true]]);
    // (Fix round 2, finding 1, §5: "A reads `points_self` and `no_summary`" — both to A, in the refusal's one transaction.)
    expect((await linesOf(t0.errand.id)).map((l) => `${l.owner_id === t0.a.id ? "A" : "?"}:${l.code}`).sort()).toEqual(["A:no_summary", "A:points_self"]);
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
    owed = await owedOrRefused(t0.errand.id);
    expect(owed.map((o) => [o.kind, o.tries, o.refusedAt !== null])).toEqual([["final", 2, true]]);
    expect((await linesOf(t0.errand.id)).map((l) => l.code).sort()).toEqual(["no_summary", "points_self"]);
    // (Fix round 2, finding 1: the repeated press's answer is the app's usual points error — its run `failed` `no_quota`, with the reset
    // as the account gives it, exactly as the first refusal's.)
    const ended = await db.query<{ id: string; status: string; error: string; resets: boolean }>(
      "select id, status, error, resets_at is not null as resets from agent_runs where errand_id = $1 order by created_at, id",
      [t0.errand.id],
    );
    const [first, again] = [ended.rows[0]!, ended.rows.find((x) => x.id === pressed.id)!];
    expect([again.status, again.error, again.resets]).toEqual(["failed", "no_quota", first.resets]);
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
      await queueTurn(t, t0.errand.id, "initiator", "final", M1_QUEUE);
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
      await queueTurn(t, t0.errand.id, "initiator", "final", M1_QUEUE);
    });
    const r = rig(CLAMPED, config({ stepThreadWeight: 22 }));
    r.gateway.reply("对方说周六可以。");
    expect(await r.worker.runOnce()).toBe(true);
    for (const [i, line] of LINES.slice(1, 5).entries()) await say(t0.s, i % 2 === 0 ? t0.b.id : t0.y, line, `lateC-${i}`);
    await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      await queueTurn(t, t0.errand.id, "initiator", "late", M1_QUEUE);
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
    expect((await linesOf(t0.errand.id)).map((l) => l.code).sort()).toEqual(["no_summary", "points_self"]);
  });

  test("#2: a final queued as milestone 1 queued it (covering S's words after the settling) is never admitted past end_seq: owed again at end_seq and written there", async () => {
    const t0 = await thread("f2");
    await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      await settleErrand(t, t0.errand.id, 72);
    });
    const endSeq = (await readErrand(db, t0.errand.id))!.endSeq!;
    await say(t0.s, t0.b.id, "其实周日更好。", "f2-after");
    await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      await queueTurn(t, t0.errand.id, "initiator", "final", M1_QUEUE);
    });
    const r = rig(LIFTED);
    r.gateway.reply("对方说周六可以。");
    // (Fix round 2, finding 2: not admitted — `done` admits X's final only at `covers_seq` = `end_seq` — so no call; owed again at end_seq.)
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.gateway.calls.length).toBe(0);
    expect(await r.worker.runOnce()).toBe(true);
    expect(requestOf(r.gateway, 0)).not.toContain("其实周日更好");
    expect((await reportsOf(t0.errand.id)).map((x) => [x.kind, x.upto])).toEqual([["final", String(endSeq)]]);
    // (B's words after the endpoint are what a late report is for: owed at the final's end, `oweUnread`.)
    expect((await runsOf(t0.errand.id)).map((x) => [x.status, x.errand_report, x.covers])).toEqual([
      ["cancelled", "final", String(endSeq + 1)],
      ["done", "final", String(endSeq)],
      ["queued", "late", String(endSeq + 1)],
    ]);
    await dropQueued(t0.errand.id);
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
      // (I3 step 4: the ending owes and queues each owner's final — Y's beside X's.)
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
      // (I3 step 4: Y's final for B, taken when Y's refused answer frees its slot.)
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

  test("#5: a later page whose running summary cannot be given whole makes no call (never a page without what the pages before came to) — and, fix round 2, its final is recorded refused with the done line", async () => {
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
    expect((await runsOf(t0.errand.id)).at(-1)!.error).toBe("context_too_small");
    const endSeq = (await readErrand(db, t0.errand.id))!.endSeq;
    expect((await owedOrRefused(t0.errand.id)).map((o) => [o.kind, o.uptoSeq, o.refusedAt !== null])).toEqual([["final", endSeq, true]]);
    expect((await linesOf(t0.errand.id)).map((l) => l.code)).toEqual(["done"]);
    await dropQueued(t0.errand.id);
  });

  test("#6, #7: with X's final refused, B's later words owe a late report (from end_seq); the final the owner then asks for never rewinds where the next late reads from", async () => {
    const t0 = await thread("f67");
    await settledFinal(t0);
    await withModel([t0.x], PAID);
    const r = rig(LIFTED);
    expect(await r.worker.runOnce()).toBe(true);
    expect((await owedOrRefused(t0.errand.id)).map((o) => [o.kind, o.refusedAt !== null])).toEqual([["final", true]]);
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
    for (const [tag, clamp] of [["f6L", LIFT20], ["f6C", M1_QUEUE]] as const) {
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
    expect((await linesOf(t0.errand.id)).map((l) => l.code).sort()).toEqual(["no_summary", "points_self"]);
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

  test("#9: owing X's final twice before it posts queues one run; its one obligation stands behind its ticket (R1S), no second", async () => {
    const t0 = await thread("f9");
    await settledFinal(t0);
    const again = await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      return oweFinals(t, t0.errand.id, LIFT20);
    });
    expect(again).toBe(null);
    expect((await runsOf(t0.errand.id)).map((x) => x.status)).toEqual(["queued"]);
    const endSeq = (await readErrand(db, t0.errand.id))!.endSeq;
    expect((await oweds(db, t0.errand.id)).map((o) => [o.kind, o.uptoSeq, o.refusedAt])).toEqual([["final", endSeq, null]]);
    await dropQueued(t0.errand.id);
  });

  test("#11: clamped, admission sends milestone 1's statement (five bindings, no reports arm)", async () => {
    const t0 = await thread("f11");
    await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      await settleErrand(t, t0.errand.id, 72);
      await queueTurn(t, t0.errand.id, "initiator", "final", M1_QUEUE);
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

// ---------- fix round 2

/** A message of `who` in S as the send route stores it and triggers it (runs.ts `triggerInSocial`), with `built` (lifted, or the constants). */
const socialSay = (t0: Thread, who: Actor, text: string, txn: string, built?: Built) =>
  db.tx(async (t) => {
    const lock = await lockForWrite(t, t0.s, who.id);
    const message = await insertMessage(t, t0.s, who.id, "text", { text }, txn);
    return triggerInSocial(t, lock, message, config(), built);
  });

/** One statement a recorded transaction sent, with the rows it returned. */
interface Seen {
  text: string;
  values: unknown[];
  rows: Array<Record<string, unknown>>;
}

/** `db` whose transactions each record every statement they send, in order, with what each returned (the lock-order oracle's reading). */
function recording(into: Seen[][]): Db {
  return {
    get pool() {
      return db.pool;
    },
    query: ((...args: unknown[]) => (db.query as (...a: unknown[]) => unknown)(...args)) as Db["query"],
    close: () => db.close(),
    tx: <T,>(fn: (t: Tx) => Promise<T>) =>
      db.tx((t) => {
        const sent: Seen[] = [];
        into.push(sent);
        const proxy = new Proxy(t, {
          get(target, p) {
            if (p === "query") {
              return async (q: string | { text: string; values?: unknown[] }, values?: unknown[]) => {
                const entry: Seen = typeof q === "string" ? { text: q, values: values ?? [], rows: [] } : { text: q.text, values: q.values ?? values ?? [], rows: [] };
                sent.push(entry);
                const out = (await (target.query as (...a: unknown[]) => Promise<unknown>)(q, values)) as { rows?: Array<Record<string, unknown>> } | undefined;
                entry.rows = out?.rows ?? [];
                return out;
              };
            }
            const v = Reflect.get(target, p, target) as unknown;
            return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
          },
        });
        return fn(proxy as Tx);
      }),
  };
}

const flat = (text: string): string => text.replace(/\s+/g, " ").trim();
const RUN_ROW_LOCK = /^select .* from agent_runs where id = \$1 for update$/;
const ACCOUNT_LOCK = /^select tier, balance_micro::text from accounts where principal_id = \$1 for update$/;
const ERRAND_LOCK = /from errands e where e\.id = \$1 for update$/;
const THREAD_LOCK = /^select e\.id from errands e where e\.id = \$2 or \(e\.conversation_id = \$1 and .* order by e\.id for update$/;

/**
 * The oracle (basis.ts's order: … → the errands → the run → the account), over one recorded transaction: the thread's errands are locked
 * in ONE statement in id order before the run's row, the run's row before the account, and every errand row taken after the account (a
 * `lockErrand`, or what `takeOwed` takes `skip locked`) is one taken before it. The ids the thread lock took.
 */
function holdsLockOrder(sent: readonly Seen[]): string[] {
  const at = (re: RegExp) => sent.findIndex((s) => re.test(flat(s.text)));
  const thread = at(THREAD_LOCK);
  const runRow = at(RUN_ROW_LOCK);
  const account = at(ACCOUNT_LOCK);
  expect(thread).toBeGreaterThanOrEqual(0);
  expect(runRow).toBeGreaterThan(thread);
  expect(account).toBeGreaterThan(runRow);
  const held = sent[thread]!.rows.map((r) => String(r.id));
  expect([...held].sort()).toEqual(held);
  for (const s of sent.slice(account)) {
    const t = flat(s.text);
    if (ERRAND_LOCK.test(t)) expect(held).toContain(String(s.values[0]));
    if (/ from errands e .* for update of e skip locked$/.test(t)) for (const r of s.rows) expect(held).toContain(String(r.id));
  }
  return held;
}

describe("R1 fix round 2: a report obligation goes only with its post or a recorded refusal (lifted unless said)", () => {
  test("#3: A speaks in S after End: the queued final, cancelled by A's words, is owed again at end_seq and written (never left for nobody)", async () => {
    const t0 = await thread("g3");
    await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      await endErrand(t, t0.errand.id, "cancelled", { by: t0.a.id });
      await oweFinals(t, t0.errand.id, LIFT20);
    });
    const endSeq = String((await readErrand(db, t0.errand.id))!.endSeq);
    const before = (await linesOf(t0.errand.id)).map((l) => l.code);
    await socialSay(t0, t0.a, "算了。", "g3-a", LIFTED);
    expect((await runsOf(t0.errand.id)).map((x) => [x.status, x.error, x.covers])).toEqual([
      ["cancelled", "owner_spoke", endSeq],
      ["queued", null, endSeq],
    ]);
    const r = rig(LIFTED);
    r.gateway.reply("对方说周六可以，后来主人结束了。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(requestOf(r.gateway, 0)).not.toContain("算了");
    expect((await reportsOf(t0.errand.id)).map((x) => [x.kind, x.upto])).toEqual([["final", endSeq]]);
    expect(await oweds(db, t0.errand.id)).toEqual([]);
    // The ending's line alone (no done line on an ended errand).
    expect((await linesOf(t0.errand.id)).map((l) => l.code)).toEqual(before);
  });

  test("#3: A speaks while a DONE errand's final is queued: owed again at end_seq (not S's last seq) and admitted", async () => {
    const t0 = await thread("g3d");
    await settledFinal(t0);
    const endSeq = String((await readErrand(db, t0.errand.id))!.endSeq);
    // (Not listening: A's words are an interjection, not a late message.)
    await db.query("update errands set listening_until = null where id = $1", [t0.errand.id]);
    await socialSay(t0, t0.a, "等等。", "g3d-a", LIFTED);
    expect((await runsOf(t0.errand.id)).map((x) => [x.status, x.covers])).toEqual([
      ["cancelled", endSeq],
      ["queued", endSeq],
    ]);
    const r = rig(LIFTED);
    r.gateway.reply("对方说周六可以。");
    expect(await r.worker.runOnce()).toBe(true);
    expect((await reportsOf(t0.errand.id)).map((x) => [x.kind, x.upto])).toEqual([["final", endSeq]]);
  });

  test("#5: an ENDED errand's final that hits context_too_small is recorded refused (the owner's button) WITH its own line to A (R1S: never the ending's line alone), never a bare done", async () => {
    const t0 = await thread("g5e", LINES.slice(0, 3));
    const run = await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      await endErrand(t, t0.errand.id, "cancelled", { by: t0.a.id });
      return (await oweFinals(t, t0.errand.id, LIFT20))!.run.id;
    });
    const before = (await linesOf(t0.errand.id)).map((l) => l.code);
    await db.query("update agent_runs set status = 'running', started_at = now(), errand_basis = $3, errand_thread_seq = $2 where id = $1", [run, t0.seqs[1], "摘".repeat(400_000)]);
    await recoverRuns(db, config({ stepThreadWeight: 22 }), log, () => new Date(), LIFTED);
    const r = rig(LIFTED, config({ stepThreadWeight: 22 }));
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.gateway.calls.length).toBe(0);
    expect((await runsOf(t0.errand.id)).at(-1)!.error).toBe("context_too_small");
    const endSeq = (await readErrand(db, t0.errand.id))!.endSeq;
    expect((await owedOrRefused(t0.errand.id)).map((o) => [o.kind, o.uptoSeq, o.refusedAt !== null])).toEqual([["final", endSeq, true]]);
    expect(await reportsOf(t0.errand.id)).toEqual([]);
    // I3 step 4 (one held line per side): the refusal is told by the ending's own line, still held — A reads ONE line for the thread's
    // end, never a second with the same words; the refusal names it.
    expect((await linesOf(t0.errand.id)).map((l) => l.code)).toEqual([...before]);
    expect(before).not.toContain("done");
    const named = await db.query<{ code: string; n: string }>(
      "select d.code, d.n::text as n, o.refusal_line_id = d.id as told from errand_obligations o join errand_deliveries d on d.id = o.line_id where o.errand_id = $1",
      [t0.errand.id],
    );
    // (R2S: told — its line stored by the outbox after the run — so discharged by it.)
    // (I3 step 4: the line it names is the ending's own, A's `ended_self` — one line for the thread's end.)
    expect(named.rows).toEqual([{ code: "ended_self", n: "0", told: true }]);
  });

  test("#5: a page too heavy for its model's context is shrunk (half the weight, again) until it fits — the final is written, nothing ends context_too_small", async () => {
    // Fifteen 8 000-weight messages: at a 120 000 page the request is past the 100 000-token context; at 60 000 it fits.
    const heavy = Array.from({ length: 15 }, (_, i) => String.fromCharCode(0x4e00 + i).repeat(8000));
    const t0 = await thread("g5s", heavy);
    await settledFinal(t0);
    const r = rig(LIFTED, config({ stepThreadWeight: 120_000 }));
    for (let i = 0; i < 8; i++) r.gateway.reply(`第${i}页`);
    let ran = 0;
    while (await r.worker.runOnce()) ran++;
    expect(ran).toBeGreaterThan(1);
    expect((await runsOf(t0.errand.id)).filter((x) => x.error === "context_too_small")).toEqual([]);
    expect((await reportsOf(t0.errand.id)).map((x) => [x.kind, x.upto])).toEqual([["final", String((await readErrand(db, t0.errand.id))!.endSeq)]]);
    expect(requestOf(r.gateway, 0)).toContain(heavy[0]!);
    expect(requestOf(r.gateway, 0)).not.toContain(heavy[14]!);
    expect(requestOf(r.gateway, r.gateway.calls.length - 1)).toContain(heavy[14]!);
  });

  test("#6: B speaks while X's final is still owed (X busy), then the final is refused for A's points: the late obligation survives and is written", async () => {
    const t0 = await thread("g6");
    const busy = await db.tx((t) => queueTurn(t, t0.errand.id, "initiator", "interim", LIFT20));
    const busyId = (busy as { run: { id: string } }).run.id;
    await db.query("update agent_runs set status = 'running', started_at = now() where id = $1", [busyId]);
    await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      return postTurn(t, { errandId: t0.errand.id, turn: 1 }, { errands: { turnsPerSide: 1, lifetimeHours: 72 } }, LIFT20);
    });
    const endSeq = (await readErrand(db, t0.errand.id))!.endSeq;
    await socialSay(t0, t0.b, "其实周日更好。", "g6-b", LIFTED);
    // (R1S: the late one is fixed to S's last seq as it is owed — B's message.)
    const bSeq = Number((await db.query<{ s: string }>("select max(seq)::text as s from messages where conversation_id = $1", [t0.s])).rows[0]!.s);
    expect((await oweds(db, t0.errand.id)).map((o) => [o.kind, o.uptoSeq, o.refusedAt !== null])).toEqual([
      ["final", endSeq, false],
      ["late", bSeq, false],
      // (I3 step 4: Y's final, owed by the settling beside X's.)
      ["final", endSeq, false],
    ]);
    // X's run ends; the final is queued, and refused for A's points.
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where id = $1", [busyId]);
    await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      return takeOwed(t, { agentId: t0.x, conversationId: t0.s }, LIFT20);
    });
    await withModel([t0.x], PAID);
    // (I3 step 4: the settling queued Y's final for B too; this test follows X's — Y's ticket is set aside.)
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where errand_id = $1 and agent_id = $2 and status = 'queued'", [t0.errand.id, t0.y]);
    const r = rig(LIFTED);
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.gateway.calls.length).toBe(0);
    expect((await linesOf(t0.errand.id)).map((l) => l.code).sort()).toEqual(["done", "done_b", "no_summary", "points_self"]); // (I3 step 4: B's closing line, written by the settling)
    // The late one was queued behind the refusal; it is written with B's words.
    await withModel([t0.x], FAST);
    r.gateway.reply("后来对方说周日更好。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(requestOf(r.gateway, 0)).toContain("其实周日更好");
    expect((await reportsOf(t0.errand.id)).map((x) => x.kind)).toEqual(["late"]);
    expect((await owedOrRefused(t0.errand.id)).map((o) => [o.kind, o.refusedAt !== null])).toEqual([["final", true], ["final", false]]); // (I3 step 4: X's refused; Y's still owed — its ticket was set aside above)
  });

  test("#6, R1S: a lost late report beside a newer late obligation never moves that one's endpoint (it reads from what the reports cover, so nothing of the older range is lost); the table refuses any move", async () => {
    const t0 = await thread("g6k");
    await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      await settleErrand(t, t0.errand.id, 72);
    });
    await say(t0.s, t0.b.id, "还有一件事。", "g6k-1");
    // The lost late ticket was queued before the flip (milestone 1's ticket takes its marker: no obligation left behind it). R3, K1: a
    // lifted ticket never deletes a late, bound or not — it binds a legacy one to what it covers, so none could stand beside a newer one.
    const late = await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      return queueTurn(t, t0.errand.id, "initiator", "late", { built: CLAMPED, turnsPerSide: 20 });
    });
    const lostId = (late as { run: { id: string } }).run.id;
    const lostCovers = Number((await runsOf(t0.errand.id)).at(-1)!.covers);
    await db.query("update agent_runs set status = 'failed', error = 'provider_unavailable', finished_at = now() where id = $1", [lostId]);
    // B's newer words were owed meanwhile, fixed to their endpoint (R1S: `oweLate` fixes it).
    const newer = await say(t0.s, t0.b.id, "再补充一句。", "g6k-2");
    await db.query("insert into errand_owed (errand_id, side, kind, revision, upto_seq) values ($1, 'initiator', 'late', 0, $2)", [t0.errand.id, newer]);
    expect(await db.tx((t) => keepOwed(t, lostId))).toBe(true);
    // The newer endpoint stands (the late one reads from what the reports cover to it: the lost range is inside), the lost try counted.
    expect((await oweds(db, t0.errand.id)).map((o) => [o.kind, o.uptoSeq, o.tries])).toEqual([["late", newer, 1]]);
    expect(newer).toBeGreaterThan(lostCovers);
    // Greater tries stay.
    await db.query("update errand_owed set tries = 3 where errand_id = $1", [t0.errand.id]);
    expect(await db.tx((t) => keepOwed(t, lostId))).toBe(true);
    expect((await oweds(db, t0.errand.id)).map((o) => [o.kind, o.uptoSeq, o.tries])).toEqual([["late", newer, 3]]);
    // The table: its endpoint never moves, its kind never changes, it is never deleted without its report or a told refusal.
    const refusal = /a report obligation ends only by its report or a told refusal/;
    await expect(db.query("update errand_owed set upto_seq = $2 where errand_id = $1", [t0.errand.id, lostCovers])).rejects.toThrow(refusal);
    await expect(db.query("update errand_owed set kind = 'final' where errand_id = $1", [t0.errand.id])).rejects.toThrow(refusal);
    await expect(db.query("delete from errand_owed where errand_id = $1", [t0.errand.id])).rejects.toThrow(refusal);
    await expect(db.query("update errand_owed set refused_at = now() where errand_id = $1", [t0.errand.id])).rejects.toThrow(refusal);
    expect((await oweds(db, t0.errand.id)).map((o) => [o.kind, o.uptoSeq, o.refusedAt])).toEqual([["late", newer, null]]);
  });

  test("#6: a late report lost twice is recorded refused and A is told `late_spent`; B's next message owes it again", async () => {
    const t0 = await thread("g6l");
    await settledFinal(t0);
    const r = rig(LIFTED);
    r.gateway.reply("对方说周六可以。");
    expect(await r.worker.runOnce()).toBe(true);
    await socialSay(t0, t0.b, "还有一件事。", "g6l-1", LIFTED);
    r.gateway.fail("provider_unavailable", { status: 503 });
    expect(await r.worker.runOnce()).toBe(true);
    r.gateway.fail("provider_unavailable", { status: 503 });
    expect(await r.worker.runOnce()).toBe(true);
    expect((await owedOrRefused(t0.errand.id)).map((o) => [o.kind, o.refusedAt !== null])).toEqual([["late", true]]);
    expect((await linesOf(t0.errand.id)).map((l) => l.code)).toEqual(["done", "late_spent"]);
    await socialSay(t0, t0.b, "最后一句。", "g6l-2", LIFTED);
    expect((await runsOf(t0.errand.id)).at(-1)!.status).toBe("queued");
    await dropQueued(t0.errand.id);
  });

  test("a pause of X with its final queued on a DONE errand records the final refused with the done line (never deleted)", async () => {
    const t0 = await thread("gp");
    await settledFinal(t0);
    const endSeq = (await readErrand(db, t0.errand.id))!.endSeq;
    await db.tx(async (t) => interruptRuns(t, await lockAgent(t, t0.x, t0.s), "agent_paused", config(), LIFTED));
    expect((await runsOf(t0.errand.id)).map((x) => [x.status, x.error])).toEqual([["cancelled", "agent_paused"]]);
    expect((await oweds(db, t0.errand.id)).map((o) => [o.kind, o.uptoSeq, o.refusedAt !== null])).toEqual([["final", endSeq, true]]);
    expect((await linesOf(t0.errand.id)).map((l) => l.code)).toEqual(["done"]);
  });

  test("the sweep with the errands switch off: a done errand's owed final recorded refused with the done line (lifted); clamped, deleted with the done line (milestone 1)", async () => {
    for (const [tag, built] of [["gsL", LIFTED], ["gsC", CLAMPED]] as const) {
      const t0 = await thread(tag);
      await db.tx(async (t) => {
        await lockConversation(t, t0.s);
        await settleErrand(t, t0.errand.id, 72);
        // (Lifted, the final by obligation, fixed to `end_seq`; clamped, milestone 1's marker — no endpoint: milestone 1 never fixes one.)
        if (built === LIFTED) await oweFinal(t, t0.errand.id, "initiator");
        else await t.query("insert into errand_owed (errand_id, side, kind, revision) values ($1, 'initiator', 'final', 0)", [t0.errand.id]);
      });
      const off = { ...config(), errands: { ...config().errands, enabled: false } };
      await sweep({ db, config: off, log, built, notesPass: () => {}, post: async () => {} });
      expect((await oweds(db, t0.errand.id)).map((o) => [o.kind, o.refusedAt !== null])).toEqual(built === LIFTED ? [["final", true]] : []);
      expect((await linesOf(t0.errand.id)).map((l) => l.code)).toEqual(["done"]);
    }
  });

  test("R2, carried C5: the lifted sweep with a switch off keeps the target's report obligations whose endpoint is null (legacy rows: through the errand's end), and drops its other rows", async () => {
    const t0 = await thread("c5");
    await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      await settleErrand(t, t0.errand.id, 72);
      await oweFinal(t, t0.errand.id, "initiator");
    });
    // Legacy target rows, no endpoint: a final and a late (Y's, R5's to refuse with B's line); and an answer, which goes.
    await db.query("insert into errand_owed (errand_id, side, kind, revision) values ($1, 'target', 'final', 0), ($1, 'target', 'late', 0), ($1, 'target', 'answer', 0)", [t0.errand.id]);
    const off = { ...config(), errands: { ...config().errands, enabled: false } };
    await sweep({ db, config: off, log, built: LIFTED, notesPass: () => {}, post: async () => {} });
    expect((await oweds(db, t0.errand.id)).map((o) => [o.side, o.kind, o.uptoSeq, o.refusedAt !== null])).toEqual([
      ["initiator", "final", (await readErrand(db, t0.errand.id))!.endSeq, true],
      ["target", "final", null, false],
      ["target", "late", null, false],
    ]);
  });

  test("R2 fix round 1, finding 4 (carried C5): switched back on, the lifted sweep leaves the target's legacy report rows owed — not taken, not deleted, nothing queued for them", async () => {
    const t0 = await thread("c5on");
    await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      await settleErrand(t, t0.errand.id, 72);
    });
    await db.query("insert into errand_owed (errand_id, side, kind, revision) values ($1, 'target', 'final', 0), ($1, 'target', 'late', 0)", [t0.errand.id]);
    await sweep({ db, config: config(), log, built: LIFTED, notesPass: () => {}, post: async () => {} });
    // (R2 fix round 2, F2: bound to the errand's endpoint by the sweep — guarded by the table from then on.)
    const endSeq = (await readErrand(db, t0.errand.id))!.endSeq;
    expect((await oweds(db, t0.errand.id)).map((o) => [o.side, o.kind, o.uptoSeq, o.refusedAt])).toEqual([
      ["target", "final", endSeq, null],
      ["target", "late", endSeq, null],
    ]);
    expect((await db.query("select 1 from agent_runs where errand_id = $1 and agent_id = $2", [t0.errand.id, t0.y])).rowCount).toBeGreaterThan(0); // (I3 step 4, design I3-5: once bound, the sweep takes Y's report like any owed work)
  });

  /** A settled thread with the target's legacy report rows (no endpoint), and a second errand of the same pair, in the same S, open for Y. */
  async function legacyBeside(tag: string, before?: (t0: Thread, e2: SeededErrand) => Promise<void>) {
    const t0 = await thread(tag);
    await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      await settleErrand(t, t0.errand.id, 72);
    });
    const e2 = await seedErrand(app, { a: t0.a, b: t0.b, state: "open", x: t0.x, y: t0.y, nextSide: "target" });
    expect(e2.s).toBe(t0.s);
    await db.query("update errands set initiator_turns = 1, thread_seq = 1 where id = $1", [e2.errand.id]);
    await before?.(t0, e2);
    await db.query("insert into errand_owed (errand_id, side, kind, revision) values ($1, 'target', 'final', 0), ($1, 'target', 'late', 0)", [t0.errand.id]);
    const targetRows = async () => (await oweds(db, t0.errand.id)).filter((o) => o.side === "target").map((o) => [o.kind, o.uptoSeq]);
    return { t0, e2, targetRows };
  }

  test("I3-5 (order of takers): X's step on a NEWER open errand is taken before the OLDER settled errand's final in the same S; the final next", async () => {
    const t0 = await thread("order");
    // The older errand settles with its closing: X's final owed at the frozen endpoint, not yet taken.
    await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      expect(await settleErrand(t, t0.errand.id, 72, { built: LIFTED })).toBe(true);
    });
    const e2 = await seedErrand(app, { a: t0.a, b: t0.b, state: "open", x: t0.x, y: t0.y, nextSide: "initiator" });
    expect(e2.s).toBe(t0.s);
    await db.query("update errands set initiator_turns = 1, target_turns = 1, thread_seq = 2 where id = $1", [e2.errand.id]);
    await setOwed(db, e2.errand.id, "initiator", "step");
    const take = () =>
      db.tx(async (t) => {
        await lockConversation(t, t0.s);
        return takeOwed(t, { agentId: t0.x, conversationId: t0.s }, LIFT20);
      });
    const first = await take();
    expect([first?.errand.errandId, first?.errand.step]).toEqual([e2.errand.id, "step"]);
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where id = $1", [first!.run.id]);
    const second = await take();
    expect([second?.errand.errandId, second?.errand.step]).toEqual([t0.errand.id, "final"]);
  });

  test("R2 fix round 2, F2: ANOTHER obligation selecting Y and S (the second errand's answer, the older errand first in line) never takes or deletes the target's legacy report rows", async () => {
    const { t0, e2, targetRows } = await legacyBeside("f2other");
    const q = await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      return queueTurn(t, e2.errand.id, "target", "answer", LIFT20);
    });
    expect(q !== "deferred" && q.errand.errandId).toBe(e2.errand.id);
    expect(await targetRows()).toEqual([["final", null], ["late", null]]);
    expect((await db.query("select 1 from agent_runs where errand_id = $1", [t0.errand.id])).rowCount).toBe(0);
    // The sweep binds them to the errand's endpoint; from then on only a discharge lets them go — and still nothing takes them.
    await sweep({ db, config: config(), log, built: LIFTED, notesPass: () => {}, post: async () => {} });
    const endSeq = (await readErrand(db, t0.errand.id))!.endSeq;
    expect(await targetRows()).toEqual([["final", endSeq], ["late", endSeq]]);
    await expect(db.query("delete from errand_owed where errand_id = $1 and side = 'target'", [t0.errand.id])).rejects.toThrow(/a report obligation ends only by its report or a told refusal/);
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where errand_id = $1 and status in ('queued', 'running')", [e2.errand.id]);
    await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      await takeOwed(t, { agentId: t0.y, conversationId: t0.s }, LIFT20);
    });
    expect(await targetRows()).toEqual([["final", endSeq], ["late", endSeq]]);
    expect((await db.query("select 1 from agent_runs where errand_id = $1", [t0.errand.id])).rowCount).toBe(0);
  });

  test("R2 fix round 2, F2: Y's run ENDING (its answer on the second errand fails) takes what Y owes in S again — never the first errand's report rows, bound or not", async () => {
    // Y's answer queued BEFORE the legacy rows are there: its run's end is the first thing that looks for what Y owes in S next.
    const { t0, targetRows } = await legacyBeside("f2end", async (t1, e2) => {
      await setOwed(db, e2.errand.id, "target", "answer");
      const q = await db.tx(async (t) => {
        await lockConversation(t, t1.s);
        return takeOwed(t, { agentId: t1.y, conversationId: t1.s }, LIFT20);
      });
      expect(q?.errand.errandId).toBe(e2.errand.id);
    });
    const r = rig(LIFTED);
    r.gateway.fail("provider_unavailable", { status: 503 });
    expect(await r.worker.runOnce()).toBe(true);
    expect(await targetRows()).toEqual([["final", null], ["late", null]]);
    expect((await db.query("select 1 from agent_runs where errand_id = $1", [t0.errand.id])).rowCount).toBe(0);
    // Bound (the sweep), then Y's next run's end: still owed, still bound, still not taken.
    await sweep({ db, config: config(), log, built: LIFTED, notesPass: () => {}, post: async () => {} });
    const endSeq = (await readErrand(db, t0.errand.id))!.endSeq;
    expect(await targetRows()).toEqual([["final", endSeq], ["late", endSeq]]);
    if ((await db.query("select 1 from agent_runs where agent_id = $1 and status = 'queued'", [t0.y])).rowCount) {
      r.gateway.fail("provider_unavailable", { status: 503 });
      expect(await r.worker.runOnce()).toBe(true);
    }
    expect(await targetRows()).toEqual([["final", endSeq], ["late", endSeq]]);
    // I3 step 4 (design I3-5): once bound, a target report is taken like any owed work — Y's final has its run.
    expect((await db.query("select 1 from agent_runs where errand_id = $1 and agent_id = $2 and errand_report = 'final'", [t0.errand.id, t0.y])).rowCount).toBeGreaterThan(0);
  });
});

describe("R1 fix round 2, finding 2: real settlement owes the final at end_seq (lifted)", () => {
  test("Y's answer posted through the worker settles the thread; with X busy B speaks; the final queued later covers end_seq and is written there", async () => {
    const t0 = await thread("g2");
    await db.query("update errands set target_turns = 0, next_side = 'target', thread_seq = 1 where id = $1", [t0.errand.id]);
    // X busy in S: a run of its own, running.
    const busy = await db.tx((t) => queueTurn(t, t0.errand.id, "initiator", "interim", LIFT20));
    await db.query("update agent_runs set status = 'running', started_at = now() where id = $1", [(busy as { run: { id: string } }).run.id]);
    const q = await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      return queueTurn(t, t0.errand.id, "target", "answer", LIFT20);
    });
    expect(q).not.toBe("deferred");
    const c = config({ turnsPerSide: 1 });
    const r = rig(LIFTED, c);
    r.gateway.reply("好的，周六可以。");
    expect(await r.worker.runOnce()).toBe(true);
    const e = (await readErrand(db, t0.errand.id))!;
    expect(e.state).toBe("done");
    // (R3 fix round 1, finding 4: a settling at the post owes both finals at end_seq — Y's too, never run before R5.)
    expect((await oweds(db, t0.errand.id)).map((o) => [o.side, o.kind, o.uptoSeq])).toEqual([
      ["initiator", "final", e.endSeq],
      ["target", "final", e.endSeq],
    ]);
    await say(t0.s, t0.b.id, "其实周日更好。", "g2-after");
    // X's run is lost to a restart: its end takes what X owes — the final, at end_seq.
    await recoverRuns(db, c, log, () => new Date(), LIFTED);
    const final = (await runsOf(t0.errand.id)).at(-1)!;
    expect([final.status, final.errand_report, final.covers]).toEqual(["queued", "final", String(e.endSeq)]);
    r.gateway.reply("对方说周六可以。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(requestOf(r.gateway, 1)).not.toContain("其实周日更好");
    expect((await reportsOf(t0.errand.id)).map((x) => [x.kind, x.upto])).toEqual([["final", String(e.endSeq)]]);
  });
});

describe("R1 fix round 2, finding 10: the lock-order oracle — admission and the quota refusal take every errand lock before the run row and the account", () => {
  /** Two more errands in S owing something: X's other one toward Y (a final owed) and Y's toward X (X as the target: its final owed). */
  async function crowded(t0: Thread): Promise<string[]> {
    const other = await seedErrand(app, { a: t0.a, b: t0.b, x: t0.x, y: t0.y, state: "done" });
    const reverse = await seedErrand(app, { a: t0.b, b: t0.a, x: t0.y, y: t0.x, state: "done" });
    await db.query("update errands set end_seq = 1 where id = any($1::uuid[])", [[other.errand.id, reverse.errand.id]]);
    await db.query("insert into errand_owed (errand_id, side, kind, revision, upto_seq) values ($1, 'initiator', 'final', 0, 1)", [other.errand.id]);
    await db.query("insert into errand_owed (errand_id, side, kind, revision, upto_seq) values ($1, 'target', 'final', 0, 1)", [reverse.errand.id]);
    return [t0.errand.id, other.errand.id, reverse.errand.id].sort();
  }
  const recordedRig = (into: Seen[][], built: Built, errands: ErrandsDeps) => {
    const { blobs, conversations, reads } = app.deps;
    const port = createAgentPort({ db: recording(into), config: config(), blobs, realtime: app.realtime, conversations, reads, log, errands, built });
    return createAgentWorker({ port, models: scriptedGateway(), runTimeoutMs: config().agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: config().tools });
  };
  const dropAll = (ids: readonly string[]) => db.query("update agent_runs set status = 'cancelled', finished_at = now() where errand_id = any($1::uuid[]) and status = 'queued'", [ids]);

  test("Y's answer refused at admission by A's share (it ends the errand and owes X's final)", async () => {
    const t0 = await thread("g10y");
    await db.query("update errands set target_turns = 0, next_side = 'target' where id = $1", [t0.errand.id]);
    await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      return queueTurn(t, t0.errand.id, "target", "answer", LIFT20);
    });
    const all = await crowded(t0);
    const into: Seen[][] = [];
    expect(await recordedRig(into, LIFTED, { ...errandsDeps, askerAdmissible: async () => "asker_share" }).runOnce()).toBe(true);
    expect((await readErrand(db, t0.errand.id))!.endCause).toBe("asker_share");
    const admission = into.find((sent) => sent.some((s) => ACCOUNT_LOCK.test(flat(s.text))) && sent.some((s) => /^update errands set state = 'ended'/.test(flat(s.text).replace(/^with owed as \(.*?\) /, ""))));
    expect(admission).toBeDefined();
    expect(holdsLockOrder(admission!)).toEqual(all);
    await dropAll(all);
  });

  test("X's final refused at admission for A's points (it records the refusal and takes what X owes)", async () => {
    const t0 = await thread("g10x");
    await settledFinal(t0);
    const all = await crowded(t0);
    await withModel([t0.x], PAID);
    const into: Seen[][] = [];
    expect(await recordedRig(into, LIFTED, errandsDeps).runOnce()).toBe(true);
    expect((await owedOrRefused(t0.errand.id)).map((o) => [o.kind, o.refusedAt !== null])).toEqual([["final", true]]);
    // (R1S: the refusal recorded on the obligation, naming its line.)
    const admission = into.find((sent) => sent.some((s) => ACCOUNT_LOCK.test(flat(s.text))) && sent.some((s) => /^update errand_obligations set refused_at = now\(\), tries = tries \+ 1, line_id = \$2/.test(flat(s.text))));
    expect(admission).toBeDefined();
    expect(holdsLockOrder(admission!)).toEqual(all);
    await dropAll(all);
  });

  test("clamped, the same admission takes no thread lock (milestone 1's statements)", async () => {
    const t0 = await thread("g10c");
    await db.query("update errands set target_turns = 0, next_side = 'target' where id = $1", [t0.errand.id]);
    await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      return queueTurn(t, t0.errand.id, "target", "answer");
    });
    const into: Seen[][] = [];
    expect(await recordedRig(into, CLAMPED, { ...errandsDeps, askerAdmissible: async () => "asker_share" }).runOnce()).toBe(true);
    expect(into.flat().filter((s) => THREAD_LOCK.test(flat(s.text)))).toEqual([]);
  });
});

describe("R1S S3: a refusal tells the person, and the floor never refuses what splitting would make fit (lifted)", () => {
  test("nextPageWeight (R2, carried C4): halved down to weight 1 whatever the page held; null only at the smallest part", () => {
    expect(nextPageWeight(22)).toBe(11);
    expect(nextPageWeight(11)).toBe(5);
    expect(nextPageWeight(500)).toBe(250);
    expect(nextPageWeight(2)).toBe(1);
    // (R2 fix round 1, finding 8: then weight 0 — one code point of the message, loaders.ts `reportPage` — and only then nothing.)
    expect(nextPageWeight(1)).toBe(0);
    expect(nextPageWeight(0)).toBeNull();
  });

  test("R2 fix round 1, finding 8: where a weight-1 part (three ASCII quotes, larger once escaped as JSON) does not fit, ONE code point is tried and made — never context_too_small (bisected)", async () => {
    // The two pages differ by 4 bytes of the system text, which the budget's rounding (weight, then the headroom) may or may not turn into
    // a token, by where the rest of the text falls: the edge is looked for at several lengths of the parties' names (the tag), and at least
    // one must show it. (Each edge: the last summary at which 3 quotes fit, then one character more.)
    const atEdge: number[] = [];
    for (const tag of ["q8", "q8a", "q8ab", "q8abc", "q8abcd", "q8abcde"]) atEdge.push(await quotesEdge(tag));
    expect(atEdge).toContain(1);
    expect(atEdge.every((n) => n === 0 || n === 1)).toBe(true);
  }, 600_000);

  /** Finding 8's probe for one tag: what the page run makes one summary character past the edge where a 3-quote part still fits. */
  async function quotesEdge(tag: string): Promise<number> {
    const quotes = '"'.repeat(600);
    const t0 = await thread(tag, [quotes]);
    const first = await settledFinal(t0);
    const c = config({ stepThreadWeight: 500 });
    await db.query("update agent_runs set status = 'done', finished_at = now(), started_at = now(), errand_thread_seq = $2, errand_basis = '' where id = $1", [first, t0.seqs[0]]);
    /** One page run made with a summary of `n` characters: how far into the message its page went (`errand_turn`, the part's cut); 0: none made. */
    const probe = async (n: number): Promise<number> => {
      await db.query("update agent_runs set errand_basis = $2 where id = $1", [first, "摘".repeat(n)]);
      const made = await db.query<{ id: string }>(
        `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, asker_ids,
                                 errand_id, errand_step, errand_report, errand_revision)
         select purpose, 'queued', conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, '{}', asker_ids, errand_id, 'report', 'final', errand_revision
           from agent_runs where id = $1 returning id`,
        [first],
      );
      const r = rig(LIFTED, c);
      r.gateway.reply("页");
      expect(await r.worker.runOnce()).toBe(true);
      const run = (await db.query<{ error: string | null; cut: number | null }>("select error, errand_turn as cut from agent_runs where id = $1", [made.rows[0]!.id])).rows[0]!;
      await db.query("update agent_runs set status = 'cancelled', finished_at = now() where errand_id = $1 and status = 'queued'", [t0.errand.id]);
      await db.query("update agent_runs set errand_basis = null where errand_id = $1 and id <> $2", [t0.errand.id, first]);
      return r.gateway.calls.length === 0 || run.error === "context_too_small" ? 0 : (run.cut ?? 600);
    };
    let fits = 0;
    let not = 200_000;
    expect(await probe(fits)).toBeGreaterThan(0);
    expect(await probe(not)).toBe(0);
    // The edge where a weight-1 part (3 quotes) is the smallest thing that fits.
    while (not - fits > 1) {
      const mid = Math.floor((fits + not) / 2);
      if ((await probe(mid)) >= 3) fits = mid;
      else not = mid;
    }
    // Just past it, 3 quotes (6 bytes as JSON) no longer fit: one quote (2 bytes), where it does, is made (1); else nothing could be (0).
    expect(await probe(fits)).toBe(3);
    return probe(not);
  }

  test("R2, carried C4: a single message too heavy alone, at the edge where its 500-weight part no longer fits beside the running summary, is given in a SMALLER part and made — never context_too_small (bisected)", async () => {
    const heavy = "字".repeat(3000);
    const t0 = await thread("c4", [heavy]);
    const first = await settledFinal(t0);
    const c = config({ stepThreadWeight: 500 });
    // Page 1 gave the opening; page 2 is the heavy message alone, beside page 1's running summary.
    await db.query("update agent_runs set status = 'done', finished_at = now(), started_at = now(), errand_thread_seq = $2, errand_basis = '' where id = $1", [first, t0.seqs[0]]);
    /** One page run made with a summary of `n` characters: how much of the heavy message its request held (0: none made). */
    const probe = async (n: number): Promise<number> => {
      await db.query("update agent_runs set errand_basis = $2 where id = $1", [first, "摘".repeat(n)]);
      await db.query(
        `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, asker_ids,
                                 errand_id, errand_step, errand_report, errand_revision)
         select purpose, 'queued', conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, '{}', asker_ids, errand_id, 'report', 'final', errand_revision
           from agent_runs where id = $1`,
        [first],
      );
      const r = rig(LIFTED, c);
      r.gateway.reply("页");
      expect(await r.worker.runOnce()).toBe(true);
      await db.query("update agent_runs set status = 'cancelled', finished_at = now() where errand_id = $1 and status = 'queued'", [t0.errand.id]);
      // (A probe's own page — posted, its part's summary on it — is no page the next probe continues: only page 1 is.)
      await db.query("update agent_runs set errand_basis = null where errand_id = $1 and id <> $2", [t0.errand.id, first]);
      if (r.gateway.calls.length === 0) return 0;
      return Math.max(0, ...[...requestOf(r.gateway, 0).matchAll(/字+/g)].map((m) => m[0].length));
    };
    expect(await probe(0)).toBe(500);
    let fits = 0;
    let not = 200_000;
    expect(await probe(not)).toBe(0);
    while (not - fits > 1) {
      const mid = Math.floor((fits + not) / 2);
      if ((await probe(mid)) === 500) fits = mid;
      else not = mid;
    }
    // At the edge the 500-weight part does not fit: a smaller part does, and is made (R1S's floor ended it `context_too_small` here).
    const part = await probe(not);
    expect(part).toBeGreaterThan(0);
    expect(part).toBeLessThan(500);
  }, 300_000);

  test("a page of two messages at the floor that cannot fit is split to one message and made — never context_too_small (bisected at the edge)", async () => {
    // Lines of weight 10; a page of weight 22 (the floor too, as `stepThreadWeight` 22 is below 500) holds the two left after the first
    // page. The first page's running summary is grown until those two no longer fit beside it: at that edge one of them alone still does.
    const t0 = await thread("s3f", LINES.slice(0, 3));
    const first = await settledFinal(t0);
    const c = config({ stepThreadWeight: 22 });
    await db.query("update agent_runs set status = 'done', finished_at = now(), started_at = now(), errand_thread_seq = $2, errand_basis = '' where id = $1", [first, t0.seqs[1]]);
    /** One page run made with a summary of `n` characters: the lines its request held (0: none made, context_too_small). */
    const probe = async (n: number): Promise<number> => {
      await db.query("update agent_runs set errand_basis = $2 where id = $1", [first, "摘".repeat(n)]);
      await db.query(
        `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, asker_ids,
                                 errand_id, errand_step, errand_report, errand_revision)
         select purpose, 'queued', conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, '{}', asker_ids, errand_id, 'report', 'final', errand_revision
           from agent_runs where id = $1`,
        [first],
      );
      const r = rig(LIFTED, c);
      r.gateway.reply("页");
      expect(await r.worker.runOnce()).toBe(true);
      await db.query("update agent_runs set status = 'cancelled', finished_at = now() where errand_id = $1 and status = 'queued'", [t0.errand.id]);
      if (r.gateway.calls.length === 0) return 0;
      const sent = requestOf(r.gateway, 0);
      return [LINES[1], LINES[2]].filter((l) => sent.includes(l)).length;
    };
    expect(await probe(0)).toBe(2);
    let fits = 0;
    let not = 200_000;
    expect(await probe(not)).toBe(0);
    while (not - fits > 1) {
      const mid = Math.floor((fits + not) / 2);
      if ((await probe(mid)) === 2) fits = mid;
      else not = mid;
    }
    // At the edge the two-message page does not fit: it is split, and the one message is made (the floor of milestone 2's round 2 ended it
    // `context_too_small` here).
    expect(await probe(not)).toBe(1);
  }, 300_000);
});

describe("R1S S5: the lock-order oracle, extended — switch-off cancellation and opening recovery take every errand lock before the run row and the account", () => {
  const PRELOCK = /^select e\.id from errands e where e\.id in \(select r\.errand_id from agent_runs r .* for update skip locked$/;
  const RUNS_LOCK = /^select r\.id from agent_runs r where r\.status in \('queued', 'running'\) and .* for update of r$/;

  test("the owner's words with the errands switch off: the cancelled ticket's errand locked before any run row; the ticket refused told; clamped, no such statement", async () => {
    for (const [tag, built] of [["s5iL", LIFTED], ["s5iC", CLAMPED]] as const) {
      const t0 = await thread(tag);
      // (Clamped, milestone 1's final: queued as milestone 1 queues it — a lifted obligation is never on milestone 1's path.)
      if (built === LIFTED) await settledFinal(t0);
      else
        await db.tx(async (t) => {
          await lockConversation(t, t0.s);
          await settleErrand(t, t0.errand.id, 72);
          await queueTurn(t, t0.errand.id, "initiator", "final", M1_QUEUE);
        });
      const off = { ...config(), errands: { ...config().errands, enabled: false } };
      const into: Seen[][] = [];
      await recording(into).tx(async (t) => {
        const lock = await lockForWrite(t, t0.s, t0.a.id);
        const message = await insertMessage(t, t0.s, t0.a.id, "text", { text: "等等。" }, `${tag}-a`);
        return triggerInSocial(t, lock, message, off, built);
      });
      const sent = into.find((s) => s.some((x) => RUNS_LOCK.test(flat(x.text))))!;
      const prelock = sent.findIndex((s) => PRELOCK.test(flat(s.text)));
      const runs = sent.findIndex((s) => RUNS_LOCK.test(flat(s.text)));
      if (built === CLAMPED) {
        expect(prelock).toBe(-1);
        continue;
      }
      expect(prelock).toBeGreaterThanOrEqual(0);
      expect(runs).toBeGreaterThan(prelock);
      const held = sent[prelock]!.rows.map((r) => String(r.id));
      expect(held).toEqual([t0.errand.id]);
      // Every errand taken after the run rows (`endCancelled`'s `skip locked`, `lockErrand`) is one held before them.
      for (const s of sent.slice(runs)) {
        const t = flat(s.text);
        if (ERRAND_LOCK.test(t)) expect(held).toContain(String(s.values[0]));
        if (/from errands where id = any\(\$1::uuid\[\]\) order by id for update skip locked$/.test(t)) for (const r of s.rows) expect(held).toContain(String(r.id));
      }
      expect((await runsOf(t0.errand.id)).map((x) => [x.status, x.error])).toEqual([["cancelled", "owner_spoke"]]);
      expect((await oweds(db, t0.errand.id)).map((o) => [o.kind, o.refusedAt !== null])).toEqual([["final", true]]);
      expect((await linesOf(t0.errand.id)).map((l) => l.code)).toEqual(["done"]);
    }
  });

  test("an opening's recovery: X's other errand owing an opening in A's own conversation is locked with the thread, before the run row and the account", async () => {
    const a = await signUp(app, "r1a_s5o");
    const first = await seedErrand(app, { a, state: "drafting" });
    const second = await seedErrand(app, { a, x: first.x, state: "drafting" });
    expect(second.own).toBe(first.own);
    // The first one's opening is running and cannot be tried again (spent): its recovery ends it, then takes what X owes in its own
    // conversation — the second one's opening.
    await db.query("update errands set notes_revision = 0 where id = any($1::uuid[])", [[first.errand.id, second.errand.id]]);
    await db.query("update errands set requeued = true where id = $1", [first.errand.id]);
    await db.query("insert into errand_owed (errand_id, side, kind, revision) values ($1, 'initiator', 'opening', 0)", [second.errand.id]);
    await db.query(
      `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, asker_ids,
                               errand_id, errand_step, errand_revision, started_at)
       values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', 0, '{}', array[$3::uuid], $4, 'opening', 0, now())`,
      [first.own, first.x, a.id, first.errand.id],
    );
    const into: Seen[][] = [];
    await recoverRuns(recording(into), config(), log, () => new Date(), LIFTED);
    // (A run holding nothing settles without the account's row: the order is held against the run's row, which every account lock follows.)
    const recovery = into.find((sent) => sent.some((s) => THREAD_LOCK.test(flat(s.text))) && sent.some((s) => RUN_ROW_LOCK.test(flat(s.text))))!;
    const thread = recovery.findIndex((s) => THREAD_LOCK.test(flat(s.text)));
    const runRow = recovery.findIndex((s) => RUN_ROW_LOCK.test(flat(s.text)));
    expect(runRow).toBeGreaterThan(thread);
    const held = recovery[thread]!.rows.map((r) => String(r.id));
    expect(held).toEqual([first.errand.id, second.errand.id].sort());
    let taken = 0;
    for (const s of recovery.slice(runRow)) {
      const t = flat(s.text);
      if (ERRAND_LOCK.test(t)) expect(held).toContain(String(s.values[0]));
      if (/ from errands e .* for update of e skip locked$/.test(t)) for (const r of s.rows) (expect(held).toContain(String(r.id)), taken++);
    }
    expect(taken).toBeGreaterThan(0);
    // And it did take the second one's opening.
    expect((await db.query("select errand_step, status from agent_runs where errand_id = $1", [second.errand.id])).rows).toEqual([{ errand_step: "opening", status: "queued" }]);
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where errand_id = $1 and status = 'queued'", [second.errand.id]);
  });
});

// (R1S S4's route test — the press answered 402 inline — moved to tests/errands-m2-r2-press.test.ts by R2's carried C3: the route is
// registered only once built, so its app is built as after the flip there.)

describe("R1S S2: late obligations are derived after every discharge, never merged (lifted)", () => {
  const lastSeq = async (s: string) => Number((await db.query<{ s: string }>("select max(seq)::text as s from messages where conversation_id = $1", [s])).rows[0]!.s);
  /** A settled thread whose final is written: listening, nothing owed. */
  async function afterFinal(tag: string): Promise<{ t0: Thread; r: ReturnType<typeof rig> }> {
    const t0 = await thread(tag);
    await settledFinal(t0);
    const r = rig(LIFTED);
    r.gateway.reply("对方说周六可以。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(await oweds(db, t0.errand.id)).toEqual([]);
    return { t0, r };
  }

  test("B speaks while a late one is owed: the late one keeps its endpoint; the transaction that STORES its report's message in A's chat discharges it and re-derives B's later words (R2 fix round 2, F1)", async () => {
    const { t0, r } = await afterFinal("s2p");
    await socialSay(t0, t0.b, "还有一件事。", "s2p-1", LIFTED);
    const first = await lastSeq(t0.s);
    await socialSay(t0, t0.b, "再补充一句。", "s2p-2", LIFTED);
    const second = await lastSeq(t0.s);
    // One late obligation, fixed to the first words: the second is past it, owed once it is discharged.
    expect((await oweds(db, t0.errand.id)).map((o) => [o.kind, o.uptoSeq])).toEqual([["late", first]]);
    // The first late one written, through a port whose transactions are recorded (and no outbox after it): the post's own transaction
    // NAMES the report on the obligation and binds the report's outbox row to it — and discharges nothing, derives nothing.
    const into: Seen[][] = [];
    const { blobs, conversations, reads } = app.deps;
    const port = createAgentPort({ db: recording(into), config: config(), blobs, realtime: app.realtime, conversations, reads, log, errands: errandsDeps, built: LIFTED });
    const gateway = scriptedGateway();
    gateway.reply("对方还说了一件事。");
    const w = createAgentWorker({ port, models: gateway, runTimeoutMs: config().agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: config().tools });
    expect(await w.runOnce()).toBe(true);
    const post = into.find((sent) => sent.some((s) => /^insert into errand_reports/.test(flat(s.text))))!;
    expect(post.some((s) => /^with p as \(select id, upto_seq from errand_reports .*\(update errand_owed o set report_id = p\.id .* update errand_deliveries d set owed_key = o\.key/.test(flat(s.text)))).toBe(true);
    expect(post.some((s) => /^delete from errand_owed|^delete from errand_obligations|set report_message_id/.test(flat(s.text)))).toBe(false);
    expect(post.some((s) => /^insert into errand_owed/.test(flat(s.text)))).toBe(false);
    expect((await reportsOf(t0.errand.id)).map((x) => [x.kind, x.upto])).toEqual([["final", expect.any(String)], ["late", String(first)]]);
    // The report is written and its message not yet in A's chat: the obligation stands (named), no run takes it, nothing more is owed.
    const named = await db.query<{ kind: string; upto: string; named: boolean }>("select kind, upto_seq::text as upto, report_id is not null as named from errand_owed where errand_id = $1", [t0.errand.id]);
    expect(named.rows).toEqual([{ kind: "late", upto: String(first), named: true }]);
    expect((await runsOf(t0.errand.id)).filter((x) => x.status === "queued")).toEqual([]);
    // The outbox, recorded: the transaction that stores the report's message discharges the obligation (R2S: a pointer to that message,
    // never a delete) and owes the second words.
    const sent: Seen[][] = [];
    await deliverPending({ db: recording(sent), config: config(), log });
    const stored = sent.find((tx) => tx.some((s) => /insert into messages /.test(flat(s.text))) && tx.some((s) => /^update errand_owed o set report_message_id = \$3/.test(flat(s.text))))!;
    expect(stored.some((s) => /^delete from errand_owed|^delete from errand_obligations/.test(flat(s.text)))).toBe(false);
    expect(stored).toBeDefined();
    expect(stored.some((s) => /^insert into errand_owed \(errand_id, side, kind, revision, upto_seq\)/.test(flat(s.text)))).toBe(true);
    // The second words are owed (fixed to them) — and queued once that delivery committed.
    const owed = await oweds(db, t0.errand.id);
    const queued = (await runsOf(t0.errand.id)).at(-1)!;
    expect(owed.map((o) => [o.kind, o.uptoSeq, o.refusedAt])).toEqual([["late", second, null]]);
    expect([queued.status, queued.errand_report, queued.covers]).toEqual(["queued", "late", String(second)]);
    r.gateway.reply("对方最后补充了一句。");
    expect(await r.worker.runOnce()).toBe(true);
    expect(requestOf(r.gateway, 1)).toContain("再补充一句");
    expect(requestOf(r.gateway, 1)).not.toContain("还有一件事");
    expect(await oweds(db, t0.errand.id)).toEqual([]);
  });

  test("a late one lost twice beside newer words: its told refusal re-derives the NEWER words (the merge loses nothing), owed fixed to them and written", async () => {
    const { t0, r } = await afterFinal("s2l");
    await socialSay(t0, t0.b, "还有一件事。", "s2l-1", LIFTED);
    const first = await lastSeq(t0.s);
    await socialSay(t0, t0.b, "再补充一句。", "s2l-2", LIFTED);
    const second = await lastSeq(t0.s);
    r.gateway.fail("provider_unavailable", { status: 503 });
    expect(await r.worker.runOnce()).toBe(true);
    // Lost once: the same obligation, its endpoint unmoved, one try.
    expect((await oweds(db, t0.errand.id)).map((o) => [o.kind, o.uptoSeq, o.tries])).toEqual([["late", first, 1]]);
    r.gateway.fail("provider_unavailable", { status: 503 });
    expect(await r.worker.runOnce()).toBe(true);
    // Lost twice: refused, told (`late_spent` numbered by its endpoint) — and the newer words owed anew, fixed to them.
    expect((await linesOf(t0.errand.id)).map((l) => l.code)).toEqual(["done", "late_spent"]);
    expect((await oweds(db, t0.errand.id)).map((o) => [o.kind, o.uptoSeq, o.refusedAt])).toEqual([["late", second, null]]);
    r.gateway.reply("对方后来说了两件事。");
    expect(await r.worker.runOnce()).toBe(true);
    // It reads from what the reports cover (the final's endpoint): the refused words too, nothing lost.
    expect(requestOf(r.gateway, 3)).toContain("还有一件事");
    expect(requestOf(r.gateway, 3)).toContain("再补充一句");
    expect((await reportsOf(t0.errand.id)).map((x) => [x.kind, x.upto])).toEqual([["final", expect.any(String)], ["late", String(second)]]);
    expect(await oweds(db, t0.errand.id)).toEqual([]);
  });

  test("past the cap, the re-derived words are TOLD (`late_spent`), never owed; with nothing past the endpoint, nothing", async () => {
    const t0 = await thread("s2c");
    await settledFinal(t0);
    const c = config({ lateReports: 1 });
    const r = rig(LIFTED, c);
    r.gateway.reply("对方说周六可以。");
    expect(await r.worker.runOnce()).toBe(true);
    const sayB = (text: string, txn: string) =>
      db.tx(async (t) => {
        const lock = await lockForWrite(t, t0.s, t0.b.id);
        const message = await insertMessage(t, t0.s, t0.b.id, "text", { text }, txn);
        return triggerInSocial(t, lock, message, c, LIFTED);
      });
    await sayB("还有一件事。", "s2c-1");
    await sayB("再补充一句。", "s2c-2");
    r.gateway.reply("对方还说了一件事。");
    expect(await r.worker.runOnce()).toBe(true);
    // The cap (1) spent by the late one written: the second words are told, nothing owed, nothing queued.
    expect(await oweds(db, t0.errand.id)).toEqual([]);
    expect((await linesOf(t0.errand.id)).map((l) => l.code)).toEqual(["done", "late_spent"]);
    expect((await runsOf(t0.errand.id)).filter((x) => x.status === "queued")).toEqual([]);
  });
});

describe("R2, carried C2: a discharge keeps the listening cutoff it needs (lifted)", () => {
  const lastSeq = async (s: string) => Number((await db.query<{ s: string }>("select max(seq)::text as s from messages where conversation_id = $1", [s])).rows[0]!.s);

  test("B speaks twice while listening, then the access is shut at the late one's post: A is told of BOTH messages (each by its own refusal), and only then does the thread stop listening", async () => {
    const t0 = await thread("c2shut");
    await settledFinal(t0);
    const r = rig(LIFTED);
    r.gateway.reply("对方说周六可以。");
    expect(await r.worker.runOnce()).toBe(true);
    await socialSay(t0, t0.b, "还有一件事。", "c2-1", LIFTED);
    const first = await lastSeq(t0.s);
    await socialSay(t0, t0.b, "再补充一句。", "c2-2", LIFTED);
    const second = await lastSeq(t0.s);
    expect((await oweds(db, t0.errand.id)).map((o) => [o.kind, o.uptoSeq])).toEqual([["late", first]]);
    // The social switch goes off while the late one runs (after its begin, before its post): its access ended at the post.
    const c = config();
    const off = rig(LIFTED, c);
    const hold = off.gateway.hang();
    const running = off.worker.runOnce();
    await hold.reached;
    (c as { social: Config["social"] }).social = { ...c.social, enabled: false };
    hold.release("对方还说了一件事。");
    expect(await running).toBe(true);
    expect(await reportsOf(t0.errand.id)).toHaveLength(1);
    // R2S (D2, D3): the first words refused, and told once the outbox stored the line (the rig delivers after each run) — that delivery
    // discharged the first and derived the second (past its endpoint, written while listening: the cutoff HELD at the access's end, not
    // cleared). The second is owed; with the social switch still off no worker runs it, and the sweep refuses it, its line told.
    expect((await oweds(db, t0.errand.id)).map((o) => [o.kind, o.uptoSeq, o.refusedAt])).toEqual([["late", second, null]]);
    expect((await db.query<{ held: boolean }>("select listening_until <= now() as held from errands where id = $1", [t0.errand.id])).rows[0]!.held).toBe(true);
    await sweep({ db, config: c, log, built: LIFTED, notesPass: () => {}, post: async () => {} });
    await deliverPending({ db, config: c, log });
    await dropQueued(t0.errand.id);
    const told = (await db.query<{ code: string; n: string }>("select code, n::text as n from errand_deliveries where errand_id = $1 and kind = 'line' and code = 'late_spent' order by n", [t0.errand.id])).rows;
    expect(told).toEqual([{ code: "late_spent", n: String(first) }, { code: "late_spent", n: String(second) }]);
    expect(await oweds(db, t0.errand.id)).toEqual([]);
    expect((await owedOrRefused(t0.errand.id)).filter((o) => o.kind === "late").map((o) => [o.uptoSeq, o.refusedAt !== null, o.told])).toEqual([
      [first, true, true],
      [second, true, true],
    ]);
    // Nothing whose discharge derives stands: the sweep clears the held cutoff (explicit clock past the DB-recorded cutoff, regardless of DB-vs-app clock skew).
    const cutoff = (await readErrand(db, t0.errand.id))!.listeningUntil!.getTime();
    await sweep({ db, config: config(), log, built: LIFTED, notesPass: () => {}, post: async () => {}, now: () => Math.max(Date.now(), cutoff) + 1000 });
    expect((await readErrand(db, t0.errand.id))!.listeningUntil).toBeNull();
  });

  test("store.refuseOwed (R2S, D2): a late one refused through it stays owed, refused, until its line is STORED — that delivery discharges it and re-derives B's later words (owed anew, fixed to them)", async () => {
    const t0 = await thread("c2owed");
    await settledFinal(t0);
    const r = rig(LIFTED);
    r.gateway.reply("对方说周六可以。");
    expect(await r.worker.runOnce()).toBe(true);
    await socialSay(t0, t0.b, "还有一件事。", "c2o-1", LIFTED);
    const first = await lastSeq(t0.s);
    await socialSay(t0, t0.b, "再补充一句。", "c2o-2", LIFTED);
    const second = await lastSeq(t0.s);
    const late = (await runsOf(t0.errand.id)).at(-1)!;
    expect([late.status, late.errand_report, late.covers]).toEqual(["queued", "late", String(first)]);
    await db.query("update agent_runs set status = 'failed', error = 'no_quota', finished_at = now() where id = $1", [late.id]);
    expect(await db.tx((t) => refuseOwed(t, late.id, { code: "late_spent", n: first }, { config: { errands: { lateReports: 2 } }, clamp: LIFT20 }))).toBe(true);
    // Refused, its line in the outbox: still owed, refused; B's later words not derived yet.
    expect((await oweds(db, t0.errand.id)).map((o) => [o.kind, o.uptoSeq, o.refusedAt !== null])).toEqual([["late", first, true]]);
    const told = await db.query<{ n: string; key: string | null }>("select n::text as n, owed_key as key from errand_deliveries where errand_id = $1 and code = 'late_spent'", [t0.errand.id]);
    expect(told.rows).toEqual([{ n: String(first), key: owedKey(t0.errand.id, "initiator", "late", first) }]);
    // The outbox stores the line: discharged (pointing at it), and the later words owed in that transaction.
    await deliverPending({ db, config: config({ lateReports: 2 }), log });
    expect((await oweds(db, t0.errand.id)).map((o) => [o.kind, o.uptoSeq, o.refusedAt])).toEqual([["late", second, null]]);
    expect((await db.query("select 1 from errand_obligations where delivery_key = $1 and refusal_line_id is not null", [owedKey(t0.errand.id, "initiator", "late", first)])).rowCount).toBe(1);
    await dropQueued(t0.errand.id);
  });

  test("R2 fix round 1, finding 3: the listening runs out and the sweep comes before the late one is discharged — B's second message is still owed when it is", async () => {
    const t0 = await thread("c2sweep");
    await settledFinal(t0);
    const r = rig(LIFTED);
    r.gateway.reply("对方说周六可以。");
    expect(await r.worker.runOnce()).toBe(true);
    await socialSay(t0, t0.b, "还有一件事。", "c2s-1", LIFTED);
    const first = await lastSeq(t0.s);
    await socialSay(t0, t0.b, "再补充一句。", "c2s-2", LIFTED);
    const second = await lastSeq(t0.s);
    const late = (await runsOf(t0.errand.id)).at(-1)!;
    // The listening runs out (after both messages); the lifted sweep runs while the late one is still owed.
    await db.query("update errands set listening_until = clock_timestamp() where id = $1", [t0.errand.id]);
    // (The sweep's clock an hour on: past the cutoff whatever the two clocks say.)
    await sweep({ db, config: config(), log, built: LIFTED, notesPass: () => {}, post: async () => {}, now: () => Date.now() + 3_600_000 });
    await db.query("update agent_runs set status = 'failed', error = 'no_quota', finished_at = now() where id = $1", [late.id]);
    expect(await db.tx((t) => refuseOwed(t, late.id, { code: "late_spent", n: first }, { config: { errands: { lateReports: 2 } }, clamp: LIFT20 }))).toBe(true);
    // (R2S, D2: discharged, and derived, where its line is stored.)
    await deliverPending({ db, config: config({ lateReports: 2 }), log });
    expect((await oweds(db, t0.errand.id)).map((o) => [o.kind, o.uptoSeq, o.refusedAt])).toEqual([["late", second, null]]);
    await dropQueued(t0.errand.id);
  });

  test("R2 fix round 1, finding 3: refuseOwed for the first late run, retried after its refusal derived the second, refuses nothing of the second", async () => {
    const t0 = await thread("c2retry");
    await settledFinal(t0);
    const r = rig(LIFTED);
    r.gateway.reply("对方说周六可以。");
    expect(await r.worker.runOnce()).toBe(true);
    await socialSay(t0, t0.b, "还有一件事。", "c2r-1", LIFTED);
    const first = await lastSeq(t0.s);
    await socialSay(t0, t0.b, "再补充一句。", "c2r-2", LIFTED);
    const second = await lastSeq(t0.s);
    const late = (await runsOf(t0.errand.id)).at(-1)!;
    await db.query("update agent_runs set status = 'failed', error = 'no_quota', finished_at = now() where id = $1", [late.id]);
    const refuse = () => db.tx((t) => refuseOwed(t, late.id, { code: "late_spent", n: first }, { config: { errands: { lateReports: 2 } }, clamp: LIFT20 }));
    expect(await refuse()).toBe(true);
    // (R2S, D2: the line stored — the first discharged, the second derived.)
    await deliverPending({ db, config: config({ lateReports: 2 }), log });
    // Retried: a try more on the FIRST (told already), nothing of the second.
    expect(await refuse()).toBe(true);
    expect((await oweds(db, t0.errand.id)).map((o) => [o.kind, o.uptoSeq, o.refusedAt, o.tries])).toEqual([["late", second, null, 0]]);
    expect((await db.query<{ tries: number }>("select tries from errand_obligations where delivery_key = $1", [owedKey(t0.errand.id, "initiator", "late", first)])).rows).toEqual([{ tries: 2 }]);
    const told = await db.query<{ n: string }>("select n::text as n from errand_deliveries where errand_id = $1 and code = 'late_spent'", [t0.errand.id]);
    expect(told.rows).toEqual([{ n: String(first) }]);
  });
});

describe("R2, carried C1; R2S: the table accepts as discharge only a pointer to the stored evidence carrying the obligation's key", () => {
  const refusal = /a report obligation ends only by its report or a told refusal/;
  /** A settled thread with X's final owed by obligation, fixed to `end_seq`: the errand, the row's id, its endpoint and its delivery key. */
  async function owedFinal(tag: string) {
    const t0 = await thread(tag, [LINES[0], LINES[1]]);
    await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      await settleErrand(t, t0.errand.id, 72);
      expect(await oweFinal(t, t0.errand.id, "initiator")).toBe(true);
    });
    const row = (await db.query<{ id: string; upto: string; key: string }>("select id, upto_seq::text as upto, delivery_key as key from errand_owed where errand_id = $1", [t0.errand.id])).rows[0]!;
    expect(row.key).toBe(owedKey(t0.errand.id, "initiator", "final", Number(row.upto)));
    return { t0, owedId: row.id, upto: Number(row.upto), key: row.key };
  }
  const line = async (t0: Thread, code: string, n: number, key: string | null, ownerId = t0.a.id) =>
    (
      await db.query<{ id: string }>(
        "insert into errand_deliveries (errand_id, owner_id, agent_id, kind, code, n, owed_key) values ($1, $2, $3, 'line', $4, $5, $6) returning id",
        [t0.errand.id, ownerId, t0.x, code, n, key],
      )
    ).rows[0]!.id;
  const report = async (t0: Thread, upto: number, delivered: boolean) => {
    const id = (
      await db.query<{ id: string }>(
        "insert into errand_reports (errand_id, side, n, kind, text, upto_seq) values ($1, 'initiator', (select count(*) + 1 from errand_reports where errand_id = $1), 'final', '转述', $2) returning id",
        [t0.errand.id, upto],
      )
    ).rows[0]!.id;
    if (delivered) {
      await db.query("insert into errand_deliveries (errand_id, owner_id, agent_id, kind, code, n, report_id) values ($1, $2, $3, 'report', 'initiator', 1, $4)", [t0.errand.id, t0.a.id, t0.x, id]);
    }
    return id;
  };
  /** A message of X's in A's own chat with X, its `client_txn` `txn`: its id. */
  const inOwnChat = (t0: Thread, txn: string) =>
    db.tx(async (t) => {
      await lockConversation(t, t0.errand.ownConversationId!);
      return (await insertMessage(t, t0.errand.ownConversationId!, t0.x, "text", { text: "转述", report: true }, txn)).id;
    });
  /** What is owed (the view) of the errand, and every obligation row (`errand_obligations`). */
  const owed = async (errandId: string) => (await db.query("select 1 from errand_owed where errand_id = $1", [errandId])).rowCount;
  const rows = async (errandId: string) =>
    (await db.query<{ message: string | null; line: string | null }>("select report_message_id::text as message, refusal_line_id as line from errand_obligations where errand_id = $1", [errandId])).rows;

  test("a post: the report is named only with its delivery to that owner reaching the endpoint; the row is DISCHARGED (never deleted) only by a pointer to that report's STORED message whose client_txn is the obligation's key — never a pending row, a message in S, or X's message in A's chat under another key (R2S, D1)", async () => {
    const { t0, owedId, upto, key } = await owedFinal("c1post");
    await expect(db.query("delete from errand_owed where id = $1", [owedId])).rejects.toThrow(refusal);
    await expect(db.query("delete from errand_obligations where id = $1", [owedId])).rejects.toThrow(refusal);
    // A report that falls short of the endpoint (with its delivery): refused.
    const short = await report(t0, upto - 1, true);
    await expect(db.query("update errand_owed set report_id = $2 where id = $1", [owedId, short])).rejects.toThrow(refusal);
    // A report reaching it with no delivery to A at all: refused.
    await db.query("delete from errand_deliveries where report_id = $1", [short]);
    await db.query("delete from errand_reports where id = $1", [short]);
    const reported = await report(t0, upto, false);
    await expect(db.query("update errand_owed set report_id = $2 where id = $1", [owedId, reported])).rejects.toThrow(refusal);
    // Its delivery to A written (the outbox row, pending, bound to the key): named — no discharge.
    const delivery = (
      await db.query<{ id: string }>(
        "insert into errand_deliveries (errand_id, owner_id, agent_id, kind, code, n, report_id, owed_key) values ($1, $2, $3, 'report', 'initiator', 1, $4, $5) returning id",
        [t0.errand.id, t0.a.id, t0.x, reported, key],
      )
    ).rows[0]!.id;
    await db.query("update errand_owed set report_id = $2 where id = $1", [owedId, reported]);
    await expect(db.query("update errand_owed set report_id = null where id = $1", [owedId])).rejects.toThrow(refusal);
    // Discharge needs a pointer — no delete, named or not.
    await expect(db.query("delete from errand_owed where id = $1", [owedId])).rejects.toThrow(refusal);
    // A message of X's in S (the thread, not A's own chat), pointed to by the outbox row: refused.
    const inS = (await db.query<{ id: string }>("select id from messages where conversation_id = $1 and sender_id = $2 order by seq limit 1", [t0.s, t0.x])).rows[0]!.id;
    await db.query("update errand_deliveries set message_id = $2 where id = $1", [delivery, inS]);
    await expect(db.query("update errand_owed set report_message_id = $2 where id = $1", [owedId, inS])).rejects.toThrow(refusal);
    // X's report message in A's own chat, but under an UNRELATED client_txn (what round 2's trigger accepted): refused.
    const unrelated = await inOwnChat(t0, "c1post-own");
    await db.query("update errand_deliveries set message_id = $2 where id = $1", [delivery, unrelated]);
    await expect(db.query("update errand_owed set report_message_id = $2 where id = $1", [owedId, unrelated])).rejects.toThrow(refusal);
    // The right key in A's chat, while the outbox row points at another message: refused (the pointer must be that row's message).
    const keyed = await inOwnChat(t0, key);
    await expect(db.query("update errand_owed set report_message_id = $2 where id = $1", [owedId, keyed])).rejects.toThrow(refusal);
    // The outbox row bound to another key: refused.
    await db.query("update errand_deliveries set message_id = $2, owed_key = $3 where id = $1", [delivery, keyed, `${key}0`]);
    await expect(db.query("update errand_owed set report_message_id = $2 where id = $1", [owedId, keyed])).rejects.toThrow(refusal);
    await db.query("update errand_deliveries set owed_key = $2 where id = $1", [delivery, key]);
    // The stored message carrying the key, the outbox row's own, in A's own chat by X: DISCHARGED — out of what is owed, its row kept.
    await db.query("update errand_owed set report_message_id = $2 where id = $1", [owedId, keyed]);
    expect(await owed(t0.errand.id)).toBe(0);
    expect(await rows(t0.errand.id)).toEqual([{ message: String(keyed), line: null }]);
    // Discharged: immutable, and still never deleted.
    await expect(db.query("update errand_obligations set report_message_id = $2 where id = $1", [owedId, unrelated])).rejects.toThrow(refusal);
    await expect(db.query("update errand_obligations set report_message_id = null where id = $1", [owedId])).rejects.toThrow(refusal);
    await expect(db.query("update errand_obligations set refused_at = now(), line_id = $2 where id = $1", [owedId, await line(t0, "done", 5, key)])).rejects.toThrow();
    await expect(db.query("delete from errand_obligations where id = $1", [owedId])).rejects.toThrow(refusal);
    // One message discharges one obligation only.
    await expect(db.query("insert into errand_obligations (errand_id, side, kind, revision, upto_seq, report_message_id) values ($1, 'initiator', 'late', 0, $2, $3)", [t0.errand.id, upto + 1, keyed])).rejects.toThrow();
  });

  test("R2 fix round 2, F1: the worker dies between the outbox row and its message — the obligation stays owed, no run takes it again, and the sweep's outbox delivers that SAME row once: one message, then discharged", async () => {
    const t0 = await thread("c1crash");
    await settledFinal(t0);
    // X's final written by a port with no outbox after it (the process died after the post's commit).
    const { blobs, conversations, reads } = app.deps;
    const port = createAgentPort({ db, config: config(), blobs, realtime: app.realtime, conversations, reads, log, errands: errandsDeps, built: LIFTED });
    const gateway = scriptedGateway();
    gateway.reply("对方说周六可以。");
    const w = createAgentWorker({ port, models: gateway, runTimeoutMs: config().agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: config().tools });
    expect(await w.runOnce()).toBe(true);
    const ownChat = t0.errand.ownConversationId!;
    const reportsInChat = async () =>
      Number((await db.query<{ n: string }>("select count(*)::text as n from messages where conversation_id = $1 and sender_id = $2 and (body ->> 'report') = 'true'", [ownChat, t0.x])).rows[0]!.n);
    // Owed still (named, its outbox row pending); no message in A's chat; nothing queued — a second run would be a second report.
    expect((await db.query("select 1 from errand_owed where errand_id = $1 and kind = 'final' and report_id is not null", [t0.errand.id])).rowCount).toBe(1);
    expect(await reportsInChat()).toBe(0);
    await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      expect(await takeOwed(t, { agentId: t0.x, conversationId: t0.s }, LIFT20)).toBeNull();
    });
    // The sweep (its outbox pass) delivers the pending row: one message, the obligation discharged in that transaction.
    await sweep({ db, config: config(), log, built: LIFTED, notesPass: () => {}, post: async () => {} });
    expect(await reportsInChat()).toBe(1);
    expect(await oweds(db, t0.errand.id)).toEqual([]);
    // Again: nothing more (the row is delivered, idempotent).
    await sweep({ db, config: config(), log, built: LIFTED, notesPass: () => {}, post: async () => {} });
    await deliverPending({ db, config: config(), log });
    expect(await reportsInChat()).toBe(1);
    expect(await reportsOf(t0.errand.id)).toHaveLength(1);
  });

  test("a refusal: named only with the line written FOR THIS obligation's key, to that owner; DISCHARGED only once that line is STORED in A's chat under its own client_txn — a pending refusal, or the line pointing at a message under an unrelated key, discharges nothing (R2S, D2)", async () => {
    const { t0, owedId, key } = await owedFinal("c1line");
    const ending = await line(t0, "unavailable_self", 0, null);
    await expect(db.query("update errand_owed set refused_at = now(), line_id = $2 where id = $1", [owedId, ending])).rejects.toThrow(refusal);
    const others = await line(t0, "late_spent", 7, `${key}0`);
    await expect(db.query("update errand_owed set refused_at = now(), line_id = $2 where id = $1", [owedId, others])).rejects.toThrow(refusal);
    const toB = await line(t0, "done", 1, key, t0.b.id);
    await expect(db.query("update errand_owed set refused_at = now(), line_id = $2 where id = $1", [owedId, toB])).rejects.toThrow(refusal);
    await db.query("delete from errand_deliveries where id = $1", [toB]);
    const mine = await line(t0, "done", 0, key);
    await db.query("update errand_owed set refused_at = now(), line_id = $2 where id = $1", [owedId, mine]);
    // Refused: the line cannot be swapped, the refusal not taken back.
    await expect(db.query("update errand_owed set line_id = $2 where id = $1", [owedId, ending])).rejects.toThrow(refusal);
    await expect(db.query("update errand_owed set refused_at = null where id = $1", [owedId])).rejects.toThrow(refusal);
    // A PENDING REFUSAL IS NO DISCHARGE: the line is still in the outbox — still owed (refused), no pointer, no delete.
    expect(await owed(t0.errand.id)).toBe(1);
    await expect(db.query("update errand_owed set refusal_line_id = $2 where id = $1", [owedId, mine])).rejects.toThrow(refusal);
    await expect(db.query("delete from errand_owed where id = $1", [owedId])).rejects.toThrow(refusal);
    // The line pointing at X's message in A's chat under an UNRELATED client_txn: refused.
    const unrelated = await inOwnChat(t0, "c1line-own");
    await db.query("update errand_deliveries set message_id = $2 where id = $1", [mine, unrelated]);
    await expect(db.query("update errand_owed set refusal_line_id = $2 where id = $1", [owedId, mine])).rejects.toThrow(refusal);
    // Another line than the one named: refused (the table's own check).
    await expect(db.query("update errand_owed set refusal_line_id = $2 where id = $1", [owedId, ending])).rejects.toThrow();
    expect(await owed(t0.errand.id)).toBe(1);
    // The outbox stores the line in A's chat (its own client_txn): the obligation is discharged in that transaction, pointing at it.
    await db.query("update errand_deliveries set message_id = null where id = $1", [mine]);
    await deliverPending({ db, config: config(), log });
    expect(await owed(t0.errand.id)).toBe(0);
    expect(await rows(t0.errand.id)).toEqual([{ message: null, line: mine }]);
    const stored = await db.query<{ txn: string }>("select m.client_txn as txn from errand_deliveries d join messages m on m.id = d.message_id where d.id = $1", [mine]);
    expect(stored.rows).toEqual([{ txn: `errand:${t0.errand.id}:line:done:0` }]);
    // Discharged: immutable, never deleted.
    await expect(db.query("update errand_obligations set refusal_line_id = null where id = $1", [owedId])).rejects.toThrow(refusal);
    await expect(db.query("update errand_obligations set refused_at = null, line_id = null, refusal_line_id = null where id = $1", [owedId])).rejects.toThrow();
    await expect(db.query("delete from errand_obligations where id = $1", [owedId])).rejects.toThrow(refusal);
  });

  test("R2 fix round 1, finding 2: a refusal and its line are named together — a line set ahead (then a refusal naming none), or a refused row's line alone, is refused", async () => {
    const { t0, owedId, upto, key } = await owedFinal("c1pair");
    const mine = await line(t0, "done", 0, key);
    // The line set ahead of any refusal: refused at once (a later bare `refused_at` could otherwise lean on it).
    await expect(db.query("update errand_owed set line_id = $2 where id = $1", [owedId, mine])).rejects.toThrow(refusal);
    // An obligation inserted with a line and no refusal: refused.
    await db.query("delete from errand_deliveries where id = $1", [mine]);
    const lateKey = owedKey(t0.errand.id, "initiator", "late", upto);
    await expect(
      db.query("insert into errand_owed (errand_id, side, kind, revision, upto_seq, line_id) select errand_id, 'initiator', 'late', revision, upto_seq, $2 from errand_owed where id = $1", [owedId, await line(t0, "late_spent", 3, lateKey)]),
    ).rejects.toThrow(refusal);
    // Both in one statement: accepted.
    const told = await line(t0, "done", 1, key);
    await db.query("update errand_owed set refused_at = now(), line_id = $2 where id = $1", [owedId, told]);
    expect((await db.query("select line_id from errand_owed where id = $1", [owedId])).rows[0]!.line_id).toBe(told);
  });

  test("binding and refusing a row with no endpoint in ONE update is checked the same way (the key it becomes); a row becoming an obligation by its kind too", async () => {
    const t0 = await thread("c1bind");
    await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      await settleErrand(t, t0.errand.id, 72);
    });
    await db.query("insert into errand_owed (errand_id, side, kind, revision) values ($1, 'initiator', 'final', 0)", [t0.errand.id]);
    const id = (await db.query<{ id: string }>("select id from errand_owed where errand_id = $1", [t0.errand.id])).rows[0]!.id;
    const ending = await line(t0, "done", 0, null);
    await expect(db.query("update errand_owed set upto_seq = 3, refused_at = now(), line_id = $2 where id = $1", [id, ending])).rejects.toThrow(refusal);
    // A line written for the key of ANOTHER endpoint: refused.
    const elsewhere = await line(t0, "done", 2, owedKey(t0.errand.id, "initiator", "final", 4));
    await expect(db.query("update errand_owed set upto_seq = 3, refused_at = now(), line_id = $2 where id = $1", [id, elsewhere])).rejects.toThrow(refusal);
    const mine = await line(t0, "done", 1, owedKey(t0.errand.id, "initiator", "final", 3));
    await db.query("update errand_owed set upto_seq = 3, refused_at = now(), line_id = $2 where id = $1", [id, mine]);
    expect((await db.query("select delivery_key from errand_owed where id = $1", [id])).rows[0]!.delivery_key).toBe(owedKey(t0.errand.id, "initiator", "final", 3));
    // A step row turned into a refused late one in one update: its line must be its own.
    await db.query("insert into errand_owed (errand_id, side, kind, revision) values ($1, 'initiator', 'step', 0)", [t0.errand.id]);
    const step = (await db.query<{ id: string }>("select id from errand_owed where errand_id = $1 and kind = 'step'", [t0.errand.id])).rows[0]!.id;
    await expect(db.query("update errand_owed set kind = 'late', upto_seq = 3, refused_at = now(), line_id = $2 where id = $1", [step, ending])).rejects.toThrow(refusal);
    // An insert already refused names its own line too.
    await db.query("delete from errand_owed where id = $1", [step]);
    await expect(
      db.query("insert into errand_owed (errand_id, side, kind, revision, upto_seq, refused_at, line_id) values ($1, 'initiator', 'late', 0, 3, now(), $2)", [t0.errand.id, ending]),
    ).rejects.toThrow(refusal);
  });

  test("TRUNCATE is refused while the table holds a report obligation — of the table or by any cascade; a DELETE of an obligation, owed or discharged, is refused but for its errand's own cascade (R2S, D1)", async () => {
    const { t0, owedId } = await owedFinal("c1trunc");
    await expect(db.query("truncate errand_obligations")).rejects.toThrow(refusal);
    await expect(db.query("truncate errand_obligations cascade")).rejects.toThrow(refusal);
    // `errands` with everything that references it, in one statement — the shape of a clean-up, leaving no errand: refused too.
    await expect(db.query("truncate errands cascade")).rejects.toThrow(refusal);
    await expect(db.query("truncate errand_deliveries cascade")).rejects.toThrow(refusal);
    await expect(db.query("truncate errand_reports cascade")).rejects.toThrow(refusal);
    // A DELETE naming the obligation beside its errand's delete in one statement is no cascade: the errand still stands when it is read.
    await expect(db.query("with gone as (delete from errands where id = $1) delete from errand_obligations where id = $2", [t0.errand.id, owedId])).rejects.toThrow(refusal);
    expect(await owed(t0.errand.id)).toBe(1);
    // The errand's own delete (with what references it, in one transaction): its obligations go by the cascade, owed or not.
    await db.tx(async (t) => {
      for (const table of ["errand_deliveries", "errand_reports", "errand_notes", "errand_extensions", "errand_instructions"]) await t.query(`delete from ${table} where errand_id = $1`, [t0.errand.id]);
      await t.query("delete from agent_runs where errand_id = $1", [t0.errand.id]);
      await t.query("delete from errands where id = $1", [t0.errand.id]);
    });
    expect(await rows(t0.errand.id)).toEqual([]);
    // (A table that holds NO report obligation may be truncated: the browser suite's reset deletes its errands, then truncates — its start
    // is that case's test, app/web/e2e/support/system.mjs. Other tests' obligations stand in this table, so it is not tried here.)
  });

  test("the told refusals the engine writes name a line written for that obligation's key, and are discharged by it only once it is stored (R2S, D2)", async () => {
    const t0 = await thread("c1eng");
    await settledFinal(t0);
    // A port with no outbox after it: the refusal's line stays in the outbox.
    const { blobs, conversations, reads } = app.deps;
    const port = createAgentPort({ db, config: config(), blobs, realtime: app.realtime, conversations, reads, log, errands: errandsDeps, built: LIFTED });
    const gateway = scriptedGateway();
    const w = createAgentWorker({ port, models: gateway, runTimeoutMs: config().agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: config().tools });
    gateway.fail("provider_unavailable", { status: 503 });
    expect(await w.runOnce()).toBe(true);
    gateway.fail("provider_unavailable", { status: 503 });
    expect(await w.runOnce()).toBe(true);
    const named = () =>
      db.query<{ same: boolean; code: string; stored: boolean; told: boolean }>(
        `select d.owed_key = o.delivery_key as same, d.code, d.message_id is not null as stored, o.refusal_line_id is not distinct from d.id as told
           from errand_obligations o join errand_deliveries d on d.id = o.line_id where o.errand_id = $1`,
        [t0.errand.id],
      );
    // Refused, its line pending: still owed — nothing discharged by the refusal itself.
    expect((await named()).rows).toEqual([{ same: true, code: "done", stored: false, told: false }]);
    expect((await oweds(db, t0.errand.id)).map((o) => [o.kind, o.refusedAt !== null])).toEqual([["final", true]]);
    // The outbox stores the line: discharged in that transaction.
    await deliverPending({ db, config: config(), log });
    expect((await named()).rows).toEqual([{ same: true, code: "done", stored: true, told: true }]);
    expect(await oweds(db, t0.errand.id)).toEqual([]);
  });

  test("R3, carried K2 [D2]: the line that discharged a refusal is bound to its stored message for good, and one chat message discharges one obligation at most (the R2S review's sequence)", async () => {
    const { t0, owedId, upto, key } = await owedFinal("k2seq");
    // The final refused with its line (`done`, 0), stored by the outbox: discharged by that line.
    const first = await line(t0, "done", 0, key);
    await db.query("update errand_owed set refused_at = now(), line_id = $2 where id = $1", [owedId, first]);
    await deliverPending({ db, config: config(), log });
    expect(await rows(t0.errand.id)).toEqual([{ message: null, line: first }]);
    const message = (await db.query<{ m: string }>("select message_id::text as m from errand_deliveries where id = $1", [first])).rows[0]!.m;
    // A second obligation of the same errand and side (a late one, fixed), owed.
    await db.query("insert into errand_owed (errand_id, side, kind, revision, upto_seq) values ($1, 'initiator', 'late', 0, $2)", [t0.errand.id, upto]);
    const second = (await db.query<{ id: string; key: string }>("select id, delivery_key as key from errand_owed where errand_id = $1 and kind = 'late'", [t0.errand.id])).rows[0]!;
    // The review's sequence: the discharging line's message cleared and its number changed, to free `done` 0 for another keyed line —
    // refused, each alone and together: the binding is immutable once it discharged.
    await expect(db.query("update errand_deliveries set message_id = null, n = 9 where id = $1", [first])).rejects.toThrow(refusal);
    await expect(db.query("update errand_deliveries set message_id = null where id = $1", [first])).rejects.toThrow(refusal);
    await expect(db.query("update errand_deliveries set n = 9 where id = $1", [first])).rejects.toThrow(refusal);
    await expect(db.query("update errand_deliveries set code = 'late_spent' where id = $1", [first])).rejects.toThrow(refusal);
    await expect(db.query("update errand_deliveries set owed_key = null where id = $1", [first])).rejects.toThrow(refusal);
    // Fix round 1, finding 3: nor DELETED and put back in one transaction (its id and key kept — the deferred foreign keys would pass —
    // its message cleared and its number changed), nor deleted alone: refused at commit.
    const replace = (put: boolean) =>
      db.tx(async (t) => {
        await t.query("delete from errand_deliveries where id = $1", [first]);
        if (put)
          await t.query("insert into errand_deliveries (id, errand_id, owner_id, agent_id, kind, code, n, owed_key) values ($1, $2, $3, $4, 'line', 'done', 9, $5)", [first, t0.errand.id, t0.a.id, t0.x, key]);
      });
    await expect(replace(true)).rejects.toThrow(refusal);
    await expect(replace(false)).rejects.toThrow();
    expect(await rows(t0.errand.id)).toContainEqual({ message: null, line: first });
    expect((await db.query("select 1 from errand_deliveries where id = $1 and message_id = $2 and n = 0", [first, message])).rowCount).toBe(1);
    // A second keyed line pointing at that SAME stored message (under another number, as the number is held): refused by the table — one
    // chat message is the stored evidence of one keyed delivery.
    const other = await line(t0, "done", 1, second.key);
    await db.query("update errand_owed set refused_at = now(), line_id = $2 where id = $1", [second.id, other]);
    await expect(db.query("update errand_deliveries set message_id = $2 where id = $1", [other, message])).rejects.toThrow();
    // So the second obligation cannot be discharged by the first one's message: it stays owed (refused, its own line pending).
    expect((await oweds(db, t0.errand.id)).map((o) => [o.kind, o.refusedAt !== null])).toEqual([["late", true]]);
    expect(await rows(t0.errand.id)).toEqual(expect.arrayContaining([{ message: null, line: first }, { message: null, line: null }]));
  });
});

describe("R2S D3: when the access ends, a report awaiting delivery keeps the listening cutoff until its delivery is stored", () => {
  const lastSeq = async (s: string) => Number((await db.query<{ s: string }>("select max(seq)::text as s from messages where conversation_id = $1", [s])).rows[0]!.s);

  test("a late report written and still in the outbox; B speaks past its endpoint; the access ends (closeReports) — the cutoff is HELD, not cleared; the delivery's transaction then discharges the late one and owes B's later words, read under that cutoff", async () => {
    const t0 = await thread("d3cut");
    await settledFinal(t0);
    const r = rig(LIFTED);
    r.gateway.reply("对方说周六可以。");
    expect(await r.worker.runOnce()).toBe(true);
    // B's first words: a late one owed, fixed to them, queued.
    await socialSay(t0, t0.b, "还有一件事。", "d3-1", LIFTED);
    const first = await lastSeq(t0.s);
    const late = (await runsOf(t0.errand.id)).at(-1)!;
    expect([late.status, late.errand_report, late.covers]).toEqual(["queued", "late", String(first)]);
    // The late run writes its report through a port with no outbox after it: named, its message not in A's chat yet.
    const { blobs, conversations, reads } = app.deps;
    const port = createAgentPort({ db, config: config(), blobs, realtime: app.realtime, conversations, reads, log, errands: errandsDeps, built: LIFTED });
    const gateway = scriptedGateway();
    gateway.reply("对方后来补充了一件事。");
    const w = createAgentWorker({ port, models: gateway, runTimeoutMs: config().agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: config().tools });
    expect(await w.runOnce()).toBe(true);
    expect((await db.query("select 1 from errand_owed where errand_id = $1 and kind = 'late' and report_id is not null", [t0.errand.id])).rowCount).toBe(1);
    // B speaks again past the late one's endpoint, while the thread listens: nothing new owed — the late one stands.
    await socialSay(t0, t0.b, "再补充一句。", "d3-2", LIFTED);
    const second = await lastSeq(t0.s);
    expect((await oweds(db, t0.errand.id)).map((o) => [o.kind, o.uptoSeq])).toEqual([["late", first]]);
    // The access ends: the late run's end recorded as an access ending (marked so by an ending elsewhere — social/agent-contacts.ts).
    await db.query("update agent_runs set interrupted = 'access_ended' where id = $1", [late.id]);
    await db.tx((t) =>
      reportEnded(t, { errandId: t0.errand.id, step: "report", report: "late", side: "initiator", turn: null, revision: 0, threadSeq: null, id: late.id }, { status: "cancelled", error: "access_ended" }, LIFT20, { errands: { lateReports: 2 } }),
    );
    // The listening is HELD at the access's end (no later word owes a report), not cleared: the late one's discharge still needs it.
    const held = (await db.query<{ held: boolean | null }>("select listening_until <= now() as held from errands where id = $1", [t0.errand.id])).rows[0]!.held;
    expect(held).toBe(true);
    // The outbox stores the late report: discharged, and B's second words — written while it listened — owed (and only them).
    await deliverPending({ db, config: config({ lateReports: 2 }), log });
    expect((await oweds(db, t0.errand.id)).map((o) => [o.kind, o.uptoSeq])).toEqual([["late", second]]);
    expect((await db.query("select 1 from errand_obligations where delivery_key = $1 and report_message_id is not null", [owedKey(t0.errand.id, "initiator", "late", first)])).rowCount).toBe(1);
    await dropQueued(t0.errand.id);
  });

  test("R3, carried K3 [D3]: two connections — the closing transaction begins, B's words are posted and committed on another connection BEFORE it takes the errand's row; its cutoff is read after that lock, so those words are inside the report", async () => {
    const t0 = await thread("k3cut");
    await settledFinal(t0);
    const r = rig(LIFTED);
    r.gateway.reply("对方说周六可以。");
    expect(await r.worker.runOnce()).toBe(true);
    await socialSay(t0, t0.b, "还有一件事。", "k3-1", LIFTED);
    const first = await lastSeq(t0.s);
    const late = (await runsOf(t0.errand.id)).at(-1)!;
    // The late report written through a port with no outbox after it: named, still in the outbox.
    const { blobs, conversations, reads } = app.deps;
    const port = createAgentPort({ db, config: config(), blobs, realtime: app.realtime, conversations, reads, log, errands: errandsDeps, built: LIFTED });
    const gateway = scriptedGateway();
    gateway.reply("对方后来补充了一件事。");
    const w = createAgentWorker({ port, models: gateway, runTimeoutMs: config().agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: config().tools });
    expect(await w.runOnce()).toBe(true);
    await db.query("update agent_runs set interrupted = 'access_ended' where id = $1", [late.id]);
    let second = 0;
    // Connection 1: the closing transaction BEGINS (its `now()` fixed here) …
    await db.tx(async (t) => {
      await t.query("select now()");
      // … connection 2: B speaks past the late one's endpoint while the thread still listens, and commits — before connection 1 has
      // taken the errand's row.
      await new Promise((res) => setTimeout(res, 20));
      await socialSay(t0, t0.b, "再补充一句。", "k3-2", LIFTED);
      second = await lastSeq(t0.s);
      // Connection 1 then ends the access: the errand's row, then the cutoff.
      await reportEnded(t, { errandId: t0.errand.id, step: "report", report: "late", side: "initiator", turn: null, revision: 0, threadSeq: null, id: late.id }, { status: "cancelled", error: "access_ended" }, LIFT20, { errands: { lateReports: 2 } });
    });
    expect(second).toBeGreaterThan(first);
    // B's words came before the cutoff: the late report's discharge owes them (they are inside, never lost to the transaction's start).
    await deliverPending({ db, config: config({ lateReports: 2 }), log });
    expect((await oweds(db, t0.errand.id)).map((o) => [o.kind, o.uptoSeq])).toEqual([["late", second]]);
    await dropQueued(t0.errand.id);
  });

  // FAILS until the written need W7 of the R3 report lands (a frozen S seq at the held cutoff — a column, 084 — read by loaders.ts
  // `unreportedSpeech`; neither is this row's): B's words, from a transaction begun before the cutoff, are written after it and still owed.
  test.fails("R3 fix round 1, finding 7 [D3]: the reverse order — B's transaction BEGINS before the access ends, the closing transaction commits, and only then does B write; those words came after the cutoff and owe nothing", async () => {
    const t0 = await thread("k3rev");
    await settledFinal(t0);
    const r = rig(LIFTED);
    r.gateway.reply("对方说周六可以。");
    expect(await r.worker.runOnce()).toBe(true);
    await socialSay(t0, t0.b, "还有一件事。", "k3r-1", LIFTED);
    const first = await lastSeq(t0.s);
    const late = (await runsOf(t0.errand.id)).at(-1)!;
    const { blobs, conversations, reads } = app.deps;
    const port = createAgentPort({ db, config: config(), blobs, realtime: app.realtime, conversations, reads, log, errands: errandsDeps, built: LIFTED });
    const gateway = scriptedGateway();
    gateway.reply("对方后来补充了一件事。");
    const w = createAgentWorker({ port, models: gateway, runTimeoutMs: config().agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: config().tools });
    expect(await w.runOnce()).toBe(true);
    await db.query("update agent_runs set interrupted = 'access_ended' where id = $1", [late.id]);
    let second = 0;
    // Connection 1: B's message transaction BEGINS (its `now()` fixed here, before the cutoff) …
    await db.tx(async (t) => {
      await t.query("select now()");
      await new Promise((res) => setTimeout(res, 20));
      // … connection 2: the access ends, and that transaction commits …
      await db.tx((c) =>
        reportEnded(c, { errandId: t0.errand.id, step: "report", report: "late", side: "initiator", turn: null, revision: 0, threadSeq: null, id: late.id }, { status: "cancelled", error: "access_ended" }, LIFT20, { errands: { lateReports: 2 } }),
      );
      // … and only then does connection 1 write B's words in S.
      const lock = await lockForWrite(t, t0.s, t0.b.id);
      const message = await insertMessage(t, t0.s, t0.b.id, "text", { text: "再补充一句。" }, "k3r-2");
      second = Number(message.seq);
      await triggerInSocial(t, lock, message, config(), LIFTED);
    });
    expect(second).toBeGreaterThan(first);
    // Written after the cutoff: the late report's discharge owes nothing for them.
    await deliverPending({ db, config: config({ lateReports: 2 }), log });
    expect((await db.query("select 1 from errand_obligations where delivery_key = $1 and report_message_id is not null", [owedKey(t0.errand.id, "initiator", "late", first)])).rowCount).toBe(1);
    expect(await oweds(db, t0.errand.id)).toEqual([]);
    await dropQueued(t0.errand.id);
  });
});

describe("R2S D4: a delivery that discharges a report obligation takes the errand's row BEFORE its outbox rows, as every post does (lifted)", () => {
  const DELIVERY_ROWS_LOCK = /^select .* from errand_deliveries d where d\.id = any\(\$1::uuid\[\]\) and d\.message_id is null order by d\.id for update$/;
  const DISCHARGE = /^update errand_owed o set report_message_id = \$3/;

  /** A settled thread whose final report is written through a port with no outbox after it: named, its message still in the outbox. */
  async function writtenFinal(tag: string): Promise<Thread> {
    const t0 = await thread(tag);
    await settledFinal(t0);
    const { blobs, conversations, reads } = app.deps;
    const port = createAgentPort({ db, config: config(), blobs, realtime: app.realtime, conversations, reads, log, errands: errandsDeps, built: LIFTED });
    const gateway = scriptedGateway();
    gateway.reply("对方说周六可以。");
    const w = createAgentWorker({ port, models: gateway, runTimeoutMs: config().agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: config().tools });
    expect(await w.runOnce()).toBe(true);
    expect((await db.query("select 1 from errand_owed where errand_id = $1 and kind = 'final' and report_id is not null", [t0.errand.id])).rowCount).toBe(1);
    expect((await db.query("select 1 from errand_deliveries where errand_id = $1 and kind = 'report' and message_id is null and owed_key is not null", [t0.errand.id])).rowCount).toBe(1);
    return t0;
  }

  test("the oracle, over the delivery's transaction: the errand's row before the outbox rows, the discharge after; a line written for no obligation (milestone 1's) takes no errand lock", async () => {
    const t0 = await writtenFinal("d4o");
    const sent: Seen[][] = [];
    await deliverPending({ db: recording(sent), config: config(), log });
    const stored = sent.find((tx) => tx.some((s) => DISCHARGE.test(flat(s.text))))!;
    expect(stored).toBeDefined();
    const at = (re: RegExp) => stored.findIndex((s) => re.test(flat(s.text)));
    const errand = at(ERRAND_LOCK);
    const rows = at(DELIVERY_ROWS_LOCK);
    expect(errand).toBeGreaterThanOrEqual(0);
    expect(String(stored[errand]!.values[0])).toBe(t0.errand.id);
    expect(rows).toBeGreaterThan(errand);
    expect(at(DISCHARGE)).toBeGreaterThan(rows);
    // Every errand lock after the outbox rows is that errand's own, already held (a re-lock: no wait).
    for (const s of stored.slice(rows)) if (ERRAND_LOCK.test(flat(s.text))) expect(String(s.values[0])).toBe(t0.errand.id);
    expect((await db.query("select 1 from errand_obligations where errand_id = $1 and kind = 'final' and report_message_id is not null", [t0.errand.id])).rowCount).toBe(1);
    // A line written for no obligation (every milestone-1 line): its delivery's statements as before — no errand lock.
    const t1 = await thread("d4m");
    await db.query("insert into errand_deliveries (errand_id, owner_id, agent_id, kind, code, n) values ($1, $2, $3, 'line', 'done', 1)", [t1.errand.id, t1.a.id, t1.x]);
    const plain: Seen[][] = [];
    await deliverPending({ db: recording(plain), config: config(), log });
    const line = plain.find((tx) => tx.some((s) => DELIVERY_ROWS_LOCK.test(flat(s.text))))!;
    expect(line).toBeDefined();
    expect(line.some((s) => ERRAND_LOCK.test(flat(s.text)))).toBe(false);
    expect((await db.query("select 1 from errand_deliveries where errand_id = $1 and message_id is not null", [t1.errand.id])).rowCount).toBe(1);
    await dropQueued(t0.errand.id);
  });

  test("two connections: a post holding the errand, then taking its outbox row, is never crossed by a delivery holding that row and waiting for the errand", async () => {
    const t0 = await writtenFinal("d4c");
    const pending = (await db.query<{ id: string }>("select id from errand_deliveries where errand_id = $1 and kind = 'report' and message_id is null", [t0.errand.id])).rows[0]!.id;
    const c = await db.pool.connect();
    try {
      await c.query("begin");
      // Connection 1, as a post does (port-impl.ts `postReport`): the errand's row first.
      await c.query("select id from errands where id = $1 for update", [t0.errand.id]);
      const pid = (await c.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]!.pid;
      // Connection 2: the delivery. It waits for the errand — holding no outbox row.
      const delivering = deliverPending({ db, config: config(), log });
      let waiting = false;
      for (let i = 0; i < 100 && !waiting; i++) {
        waiting = ((await db.query("select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))", [pid])).rowCount ?? 0) > 0;
        if (!waiting) await new Promise((r) => setTimeout(r, 50));
      }
      expect(waiting).toBe(true);
      // Connection 1 then takes the outbox row, as a post's statements do after the errand: free (nowait) — the delivery does not hold it.
      expect((await c.query("select id from errand_deliveries where id = $1 for update nowait", [pending])).rowCount).toBe(1);
      await c.query("commit");
      await delivering;
    } catch (err) {
      await c.query("rollback").catch(() => undefined);
      throw err;
    } finally {
      c.release();
    }
    // Once the post's transaction ends, the delivery stores the report and discharges its obligation.
    expect((await db.query("select 1 from errand_deliveries where id = $1 and message_id is not null", [pending])).rowCount).toBe(1);
    expect((await db.query("select 1 from errand_obligations where errand_id = $1 and kind = 'final' and report_message_id is not null", [t0.errand.id])).rowCount).toBe(1);
    await dropQueued(t0.errand.id);
  });
});

describe("R3, carried K1 [D1]: a legacy report row with no endpoint is bound before it is queued — never deleted by its ticket (lifted)", () => {
  const refusal = /a report obligation ends only by its report or a told refusal/;
  for (const kind of ["final", "late"] as const) {
    test(`a migrated initiator ${kind} (no endpoint, no key): takeOwed binds it to the run's covers_seq and its delivery key in the ticket's transaction, and the table guards it from then on`, async () => {
      const t0 = await thread(`k1${kind}`);
      await db.tx(async (t) => {
        await lockConversation(t, t0.s);
        await settleErrand(t, t0.errand.id, 72);
      });
      // A row as 084's Up writes it from milestone 1's marker: no endpoint, so no key and no trigger of the table's.
      await db.query("insert into errand_owed (errand_id, side, kind, revision) select id, 'initiator', $2, revision from errands where id = $1", [t0.errand.id, kind]);
      const q = await db.tx(async (t) => {
        await lockConversation(t, t0.s);
        return takeOwed(t, { agentId: t0.x, conversationId: t0.s }, LIFT20);
      });
      expect(q?.errand.step).toBe(kind);
      const run = (await runsOf(t0.errand.id)).at(-1)!;
      expect([run.status, run.errand_report]).toEqual(["queued", kind]);
      // Not deleted: still owed, bound to what its run covers, its key the table's.
      const row = (await db.query<{ id: string; upto: string | null; key: string | null }>("select id, upto_seq::text as upto, delivery_key as key from errand_owed where errand_id = $1 and kind = $2", [t0.errand.id, kind])).rows;
      expect(row.map((r) => [r.upto, r.key])).toEqual([[run.covers, owedKey(t0.errand.id, "initiator", kind, Number(run.covers))]]);
      // Guarded: its delete (what the ticket did before) is refused; it ends only by its report or a told refusal.
      await expect(db.query("delete from errand_owed where id = $1", [row[0]!.id])).rejects.toThrow(refusal);
      await dropQueued(t0.errand.id);
    });
  }

  test("R3 fix round 1, finding 2: a migrated initiator final on a settled thread where B spoke AFTER the settling is bound to the frozen end_seq (never S's later seq), before its run is made — so the run covers end_seq and is admitted", async () => {
    const t0 = await thread("k1late");
    await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      await settleErrand(t, t0.errand.id, 72);
    });
    const endSeq = Number((await db.query<{ s: string }>("select end_seq::text as s from errands where id = $1", [t0.errand.id])).rows[0]!.s);
    // B speaks in S after the settling (listening): S's last seq moves past the frozen endpoint.
    const after = await say(t0.s, t0.b.id, "还有一件事。", "k1late-b");
    expect(after).toBeGreaterThan(endSeq);
    await db.query("insert into errand_owed (errand_id, side, kind, revision) select id, 'initiator', 'final', revision from errands where id = $1", [t0.errand.id]);
    await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      return takeOwed(t, { agentId: t0.x, conversationId: t0.s }, LIFT20);
    });
    const run = (await runsOf(t0.errand.id)).at(-1)!;
    expect([run.errand_report, Number(run.covers)]).toEqual(["final", endSeq]);
    const row = (await db.query<{ upto: string | null; key: string | null }>("select upto_seq::text as upto, delivery_key as key from errand_owed where errand_id = $1 and kind = 'final'", [t0.errand.id])).rows;
    expect(row).toEqual([{ upto: String(endSeq), key: owedKey(t0.errand.id, "initiator", "final", endSeq) }]);
    // The run is admitted (the port's claim at begin: a final on a `done` errand only at `covers_seq` = `end_seq`) and writes the final.
    const r = rig(LIFTED);
    r.gateway.reply("对方说周六可以。");
    expect(await r.worker.runOnce()).toBe(true);
    expect((await reportsOf(t0.errand.id)).map((p) => [p.kind, Number(p.upto)])).toEqual([["final", endSeq]]);
    await dropQueued(t0.errand.id);
  });

  test("R3 fix round 1, finding 2 (why 084's Up does not bind): a final bound to its endpoint is refused by the shipped (clamped) ticket — milestone 1's own `takeOwed` deletes what it takes, which the table refuses for a bound row; the unbound marker goes as milestone 1 takes it", async () => {
    const t0 = await thread("k1up");
    await db.tx(async (t) => {
      await lockConversation(t, t0.s);
      await settleErrand(t, t0.errand.id, 72);
    });
    // As Up would write it if it bound: the final fixed at end_seq.
    await db.query("insert into errand_owed (errand_id, side, kind, revision, upto_seq) select id, 'initiator', 'final', revision, end_seq from errands where id = $1", [t0.errand.id]);
    const clampedTicket = () =>
      db.tx(async (t) => {
        await lockConversation(t, t0.s);
        return takeOwed(t, { agentId: t0.x, conversationId: t0.s }, { built: CLAMPED, turnsPerSide: 20 });
      });
    await expect(clampedTicket()).rejects.toThrow(/a report obligation ends only by its report or a told refusal/);
    // Unbound (what Up writes), milestone 1's ticket takes it as before.
    const t1 = await thread("k1up1");
    await db.tx(async (t) => {
      await lockConversation(t, t1.s);
      await settleErrand(t, t1.errand.id, 72);
    });
    await db.query("insert into errand_owed (errand_id, side, kind, revision) select id, 'initiator', 'final', revision from errands where id = $1", [t1.errand.id]);
    const q = await db.tx(async (t) => {
      await lockConversation(t, t1.s);
      return takeOwed(t, { agentId: t1.x, conversationId: t1.s }, { built: CLAMPED, turnsPerSide: 20 });
    });
    expect(q?.errand.step).toBe("final");
    expect(await oweds(db, t1.errand.id)).toEqual([]);
    await dropQueued(t1.errand.id);
  });
});
