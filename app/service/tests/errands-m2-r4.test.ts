import { afterEach, describe, expect, test } from "vitest";
import { CONSULT_OWNER, createToolbox } from "../src/agents/tools/index.ts";
import { createAgentPort } from "../src/agents/port-impl.ts";
import { createAgentWorker } from "../src/agents/runtime/worker.ts";
import type { Config } from "../src/config.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { postAsAgent, type RoutedPost, type StepPost } from "../src/agents/conversation.ts";
import { basisHash, type Built, type QueueClamp } from "../src/errands/basis.ts";
import { resetsBy, runEnded, type NextAdmissible } from "../src/errands/engine.ts";
import { guardState } from "../src/errands/guard.ts";
import { deliver } from "../src/errands/deliver.ts";
import { withoutLinksAndCalls } from "../src/errands/text.ts";
import { triggerInSocial } from "../src/agents/runs.ts";
import { sweep } from "../src/errands/sweep.ts";
import { lockForWrite } from "../src/conversations/store.ts";
import { errandsNotBuilt, type ErrandsDeps, type RouteChecks } from "../src/errands/seams.ts";
import { addExtension, addReport, countRoute, owe, oweds, passExtension, postExtension, queueTurn, readErrand } from "../src/errands/store.ts";
import { insertMessage } from "../src/messages/model.ts";
import { signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { CLAMPED, seedErrand, type SeededErrand } from "./helpers/errands.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";

/**
 * Errands milestone 2, R4 (docs/design/2026-12-01-errands-m2-plan.md, the task table's row R4; D10, D2's resets), and the four findings
 * carried into it from R3 (errm2-R3-rereview-codex.md 1, 4, 5, 6):
 *   K1 — the WORKER's post is routed: `RouteChecks` asked before the post's transaction, the route and the run's `consult_owner` handed to
 *        the claim, `errand_thread_turns` logged after commit;
 *   K2 — A's closing line is the recorded cause of the ending (provisional, a fuse), never `done` for those;
 *   K3 — A's pending interim is served before X's step;
 *   K4 — both fuses at queue and at admission (no paid work past one), the next turn's budget between privacy and the fuse.
 * Every rule runs only with the clamp lifted; clamped, milestone 1 is unchanged.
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

/** The metrics the port logged (numbers only), in order. */
let metrics: Array<Record<string, unknown> & { metric: string }> = [];
afterEach(() => {
  metrics = [];
});
const log = {
  info: (o: unknown) => void (typeof (o as { metric?: unknown })?.metric === "string" && metrics.push(o as { metric: string })),
  warn: () => {},
  error: () => {},
  debug: () => {},
  child: () => log,
};

const say = (s: string, who: string, text: string, txn: string) =>
  db.tx(async (t) => {
    await lockConversation(t, s);
    return Number((await insertMessage(t, s, who, "text", { text }, txn)).seq);
  });

type Thread = SeededErrand & { s: string; a: Actor; b: Actor; run: string };

/**
 * A cross-owner open thread of A's X with B's Y, X's opening said, Y's answer (turn 1) queued as the app queues it — lifted, or under
 * `queue` — with `set` written on the errand first.
 */
async function answerQueued(tag: string, o: { set?: Record<string, number | string | null>; queue?: QueueClamp } = {}): Promise<Thread> {
  const a = await signUp(app, `r4a_${tag}`);
  const b = await signUp(app, `r4b_${tag}`);
  const e = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
  const s = e.s!;
  await db.query("update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null where principal_id = any($1::uuid[])", [[e.x, e.y]]);
  await say(s, e.x, "你好，我主人想约你主人周末吃饭。", `errand:${e.errand.id}:opening`);
  const sets = Object.entries({ initiator_turns: 1, initiator_fuse: 1, thread_seq: 1, next_side: "target", ...o.set });
  await db.query(`update errands set ${sets.map(([k], i) => `${k} = $${i + 2}`).join(", ")} where id = $1`, [e.errand.id, ...sets.map(([, v]) => v)]);
  const q = await db.tx(async (t) => {
    await lockConversation(t, s);
    return queueTurn(t, e.errand.id, "target", "answer", o.queue ?? LIFT20);
  });
  if (q === "deferred") throw new Error("answer not queued");
  return { ...e, s, a, b, run: q.run.id };
}

/** A port and a by-hand worker over the seam's double `checks`, built `built`, with the toolbox (`consult_owner` noted). */
function rig(checks: RouteChecks, built: Built = LIFTED, over: Partial<Config["errands"]> = {}) {
  const c = config(over);
  const errands: ErrandsDeps = {
    ...errandsNotBuilt,
    runEnded,
    askerAdmissible: async () => "ok",
    afterCommit: () => {},
    routeChecks: checks,
    consultOwner: async () => "noted",
  };
  const { blobs, conversations, reads, searches } = app.deps;
  const toolbox = createToolbox({ db, blobs, searches, config: c, log, errands });
  const port = createAgentPort({ db, config: c, blobs, realtime: app.realtime, conversations, reads, log, errands, built, toolbox });
  const gateway = scriptedGateway();
  const worker = createAgentWorker({ port, models: gateway, runTimeoutMs: c.agentRunTimeoutMs, maxRunsInFlight: 1, background: false, log: app.log, tools: c.tools });
  return { gateway, worker };
}

const errandOf = async (id: string) => (await readErrand(db, id))!;
const textsOf = async (s: string, who: string) =>
  (await db.query<{ text: string; seq: string }>("select body ->> 'text' as text, seq::text as seq from messages where conversation_id = $1 and sender_id = $2 and kind = 'text' order by seq", [s, who])).rows;
const linesOf = async (errandId: string) =>
  (await db.query<{ owner_id: string; code: string; n: string }>("select owner_id, code, n::text as n from errand_deliveries where errand_id = $1 and kind = 'line' order by created_at, id", [errandId])).rows;
/** I3 step 4: an ending or settling owes each owner's final and queues both when both Agents are free in S. */
const BOTH_FINALS = [["report", "final"], ["report", "final"]];
const queuedOf = async (errandId: string) =>
  (
    await db.query<{ step: string; report: string | null; turn: number | null }>(
      "select errand_step as step, errand_report as report, errand_turn as turn from agent_runs where errand_id = $1 and status = 'queued' order by created_at, id",
      [errandId],
    )
  ).rows.map((r) => [r.step, r.report ?? r.turn]);
const ANSWER = "周六可以，几点合适？";

/** Runs the worker until nothing is left to run (at most `n` runs). */
async function drain(worker: { runOnce(): Promise<boolean> }, n = 6): Promise<void> {
  for (let i = 0; i < n && (await worker.runOnce()); i++);
}
const SUMMARY = "我们谈到周六中午，地点还没定。";
/** A's lines (codes), in order. */
const aLines = async (th: Thread) => (await linesOf(th.errand.id)).filter((l) => l.owner_id === th.a.id).map((l) => l.code);

describe("K2 (R3 finding 4): A's closing line is the recorded cause of the ending (lifted)", () => {
  test("X's final of a thread settled provisionally closes with `provisional`, by the fuse `fuse_turns` / `fuse_hours` — never `done`; a confident settling `done`", async () => {
    const cases = [
      ["k2prov", { unsure_run: 3 }, "unsure_low", "provisional"],
      ["k2turns", { target_fuse: 19 }, "reply", "fuse_turns"],
      ["k2done", {}, "done", "done"],
    ] as const;
    for (const [tag, set, outcome, line] of cases) {
      const th = await answerQueued(tag, { set });
      const r = rig(async () => ({ outcome, consults: false }));
      r.gateway.reply(ANSWER).reply(SUMMARY);
      await drain(r.worker);
      expect((await errandOf(th.errand.id)).state).toBe("done");
      const reports = await db.query("select 1 from errand_reports where errand_id = $1 and side = 'initiator' and kind = 'final'", [th.errand.id]);
      expect(reports.rowCount).toBe(1);
      expect(await aLines(th)).toEqual([line]);
    }
  });

  test("72 hours: the thread settled `hours` closes with `fuse_hours`", async () => {
    const th = await answerQueued("k2hours");
    await db.query("update errands set opened_at = now() - interval '73 hours' where id = $1", [th.errand.id]);
    const r = rig(async () => ({ outcome: "reply", consults: false }));
    r.gateway.reply(ANSWER).reply(SUMMARY).reply(SUMMARY);
    await drain(r.worker);
    const e = await errandOf(th.errand.id);
    expect([e.state, e.fuse]).toEqual(["done", "hours"]);
    expect(await aLines(th)).toEqual(["fuse_hours"]);
  });

  test("X's final of a provisional thread that cannot be made (its Agent paused) is refused with the closing line, not `done` — told without the summary it would have named (`unsettled`)", async () => {
    const th = await answerQueued("k2refused", { set: { unsure_run: 3 } });
    const r = rig(async () => ({ outcome: "unsure_low", consults: false }));
    r.gateway.reply(ANSWER);
    expect(await r.worker.runOnce()).toBe(true);
    expect((await errandOf(th.errand.id)).provisional).toBe(true);
    await db.query("update agents set paused = true where principal_id = $1", [th.x]);
    await drain(r.worker);
    expect(await aLines(th)).toEqual(["unsettled"]);
  });
});

describe("K3 (R3 finding 5): A's pending interim is served before X's step (lifted)", () => {
  /** X owes its consultation's interim AND its next step (Y answered before X's consulting run ended); X's run has just ended. */
  async function both(tag: string, clamp: QueueClamp) {
    const a = await signUp(app, `r4a_${tag}`);
    const b = await signUp(app, `r4b_${tag}`);
    const e = await seedErrand(app, { a, b, state: "open", nextSide: "initiator" });
    await say(e.s!, e.x, "你好。", `errand:${e.errand.id}:opening`);
    await say(e.s!, e.y, "周六可以。", `y-${tag}`);
    await db.query("update errands set initiator_turns = 1, target_turns = 1, initiator_fuse = 1, target_fuse = 1, thread_seq = 2, initiator_consults = 1, consulting = 'initiator' where id = $1", [e.errand.id]);
    await db.tx(async (t) => {
      await owe(t, e.errand.id, "initiator", "interim", { keep: true, ...clamp });
      await owe(t, e.errand.id, "initiator", "step", { keep: true, ...clamp });
    });
    const ended = { errandId: e.errand.id, step: "step" as const, report: null, side: "initiator" as const, turn: 1, revision: 0, threadSeq: 1 };
    const queued = await db.tx(async (t) => {
      await lockConversation(t, e.s!);
      return (await runEnded(t, ended, { status: "done" }, clamp)).queued;
    });
    return { e, queued };
  }

  test("X's run's end takes the interim first; the interim's end then takes the step — nothing owed is lost", async () => {
    const { e, queued } = await both("k3", LIFT20);
    expect([queued?.errand.step, queued?.run.id !== undefined]).toEqual(["interim", true]);
    expect((await oweds(db, e.errand.id)).map((o) => o.kind)).toEqual(["step"]);
    await db.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [queued!.run.id]);
    const next = await db.tx(async (t) => {
      await lockConversation(t, e.s!);
      const interim = { errandId: e.errand.id, step: "report" as const, report: "interim" as const, side: "initiator" as const, turn: null, revision: 0, threadSeq: null };
      return (await runEnded(t, interim, { status: "done" }, LIFT20)).queued;
    });
    expect(next?.errand.step).toBe("step");
    expect(await oweds(db, e.errand.id)).toEqual([]);
  });
});

describe("K4 (R3 finding 6): both fuses at admission and at queue; the next turn's budget between privacy and the fuse (lifted)", () => {
  test("admission: a thread 72 hours from opened_at admits no turn — the model is never called; the thread settles `hours`, X's final queued, the counts logged", async () => {
    const th = await answerQueued("k4hours");
    await db.query("update errands set opened_at = now() - interval '73 hours' where id = $1", [th.errand.id]);
    const r = rig(async () => ({ outcome: "reply", consults: false }));
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.gateway.calls).toHaveLength(0);
    expect(await textsOf(th.s, th.y)).toEqual([]);
    const e = await errandOf(th.errand.id);
    expect([e.state, e.fuse, e.endReason]).toEqual(["done", "hours", null]);
    expect(await queuedOf(th.errand.id)).toEqual(BOTH_FINALS);
    expect(metrics.filter((m) => m.metric === "errand_thread_turns")).toEqual([{ metric: "errand_thread_turns", outcome: "fuse_hours", x: 1, y: 0 }]);
  });

  test("admission: a side at the fuse (its owner's words counted it) admits no turn — settled `turns` and X's final queued", async () => {
    const th = await answerQueued("k4turns");
    await db.query("update errands set initiator_fuse = 20 where id = $1", [th.errand.id]);
    const r = rig(async () => ({ outcome: "reply", consults: false }));
    expect(await r.worker.runOnce()).toBe(true);
    expect(await textsOf(th.s, th.y)).toEqual([]);
    expect((await runOf(th.run)).status).toBe("cancelled");
    expect((await runOf(th.run)).error).toBe("errand_ended");
    const e = await errandOf(th.errand.id);
    expect([e.state, e.fuse]).toEqual(["done", "turns"]);
    expect(await queuedOf(th.errand.id)).toEqual(BOTH_FINALS);
  });

  test("common queue (R4 review 4): neither fuse lets counted work queue (step, answer, interim, extension), and a completed interim that reaches the turns fuse queues no owed step; finals are never blocked", async () => {
    // 1. A completed interim bumps initiator_fuse 19 -> 20: X's owed step is NOT queued at the interim's end.
    const a = await signUp(app, "r4a_f4int");
    const b = await signUp(app, "r4b_f4int");
    const e = await seedErrand(app, { a, b, state: "open", nextSide: "initiator" });
    const s = e.s!;
    await db.query("update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null where principal_id = any($1::uuid[])", [[e.x, e.y]]);
    await say(s, e.x, "你好。", `errand:${e.errand.id}:opening`);
    await say(s, e.y, "周六可以。", "f4int-y");
    await db.query("update errands set initiator_turns = 1, target_turns = 1, initiator_fuse = 19, target_fuse = 1, thread_seq = 2, next_side = 'initiator' where id = $1", [e.errand.id]);
    await db.tx(async (t) => {
      await owe(t, e.errand.id, "initiator", "interim", { keep: true, ...LIFT20 });
      await owe(t, e.errand.id, "initiator", "step", { keep: true, ...LIFT20 });
    });
    const qInterim = await db.tx(async (t) => {
      await lockConversation(t, s);
      return queueTurn(t, e.errand.id, "initiator", "interim", LIFT20);
    });
    expect(qInterim).not.toBe("deferred");
    const r = rig(async () => ({ outcome: "reply", consults: false }));
    r.gateway.reply("对方问周六能不能吃饭。");
    expect(await r.worker.runOnce()).toBe(true);
    const reports = await db.query<{ kind: string }>("select kind from errand_reports where errand_id = $1", [e.errand.id]);
    expect(reports.rows.map((x) => x.kind)).toEqual(["interim"]);
    expect((await errandOf(e.errand.id)).initiatorFuse).toBe(20);
    // The turns fuse (20) is reached: the owed step MUST NOT be queued.
    expect(await queuedOf(e.errand.id)).toEqual([]);
    expect((await oweds(db, e.errand.id)).map((o) => o.kind)).toEqual(["step"]);

    // 2. Direct queueTurn refuses counted work at fuse 20 and past 72h (step, answer, interim, extension).
    await db.query("update errands set notes_revision = 1 where id = $1", [e.errand.id]);
    for (const [side, what] of [
      ["initiator", "step"],
      ["initiator", "interim"],
      ["initiator", "extension"],
      ["target", "answer"],
    ] as const) {
      const res = await db.tx(async (t) => {
        await lockConversation(t, s);
        return queueTurn(t, e.errand.id, side, what, LIFT20);
      });
      expect(res).toBe("deferred");
    }
    expect(await queuedOf(e.errand.id)).toEqual([]);

    const e72 = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
    await say(e72.s!, e72.x, "你好。", `errand:${e72.errand.id}:opening`);
    await db.query("update errands set initiator_turns = 1, initiator_fuse = 1, thread_seq = 1, notes_revision = 1, opened_at = now() - interval '73 hours' where id = $1", [e72.errand.id]);
    for (const [side, what] of [
      ["initiator", "step"],
      ["initiator", "interim"],
      ["initiator", "extension"],
      ["target", "answer"],
    ] as const) {
      const res = await db.tx(async (t) => {
        await lockConversation(t, e72.s!);
        return queueTurn(t, e72.errand.id, side, what, LIFT20);
      });
      expect(res).toBe("deferred");
    }
    expect(await queuedOf(e72.errand.id)).toEqual([]);
  });

  test("admission (R4 review 4): a queued interim past 72h or at turns fuse starts no paid work and settles; a queued extension past 72h starts no paid work; finals still queue and run past both fuses", async () => {
    // 1. Queued interim past 72h: refused at admission (no interim written), settles `hours`, X's final queued and runs to completion!
    const a = await signUp(app, "r4a_f4adm");
    const b = await signUp(app, "r4b_f4adm");
    const e1 = await seedErrand(app, { a, b, state: "open", nextSide: "initiator" });
    await db.query("update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null where principal_id = any($1::uuid[])", [[e1.x, e1.y]]);
    await say(e1.s!, e1.x, "你好。", `errand:${e1.errand.id}:opening`);
    await say(e1.s!, e1.y, "周六可以。", "f4adm-y1");
    await db.query("update errands set initiator_turns = 1, target_turns = 1, initiator_fuse = 1, target_fuse = 1, thread_seq = 2 where id = $1", [e1.errand.id]);
    const q1 = await db.tx(async (t) => {
      await lockConversation(t, e1.s!);
      return queueTurn(t, e1.errand.id, "initiator", "interim", LIFT20);
    });
    if (q1 === "deferred") throw new Error("interim not queued");
    await db.query("update errands set opened_at = now() - interval '73 hours' where id = $1", [e1.errand.id]);
    const r1 = rig(async () => ({ outcome: "reply", consults: false }));
    expect(await r1.worker.runOnce()).toBe(true);
    expect((await runOf(q1.run.id)).status).toBe("cancelled");
    expect((await runOf(q1.run.id)).error).toBe("errand_ended");
    expect((await db.query("select 1 from errand_reports where errand_id = $1", [e1.errand.id])).rowCount).toBe(0);
    expect([(await errandOf(e1.errand.id)).state, (await errandOf(e1.errand.id)).fuse]).toEqual(["done", "hours"]);
    // Final is queued and runs even past both 72h and turns fuse!
    await db.query("update errands set initiator_fuse = 20 where id = $1", [e1.errand.id]);
    expect(await queuedOf(e1.errand.id)).toEqual(BOTH_FINALS);
    // (I3 step 4: each owner's final runs — X's for A and Y's for B.)
    r1.gateway.reply(SUMMARY);
    expect(await r1.worker.runOnce()).toBe(true);
    r1.gateway.reply(SUMMARY);
    expect(await r1.worker.runOnce()).toBe(true);
    expect((await db.query<{ kind: string }>("select kind from errand_reports where errand_id = $1", [e1.errand.id])).rows.map((x) => x.kind)).toEqual(["final", "final"]);
    expect((await linesOf(e1.errand.id)).filter((l) => l.owner_id === a.id).map((l) => l.code)).toEqual(["fuse_hours"]);

    // 2. Queued interim at turns fuse (20): refused at admission, settles `turns`, X's final queued.
    const e2 = await seedErrand(app, { a, b, state: "open", nextSide: "initiator" });
    await db.query("update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null where principal_id = any($1::uuid[])", [[e2.x, e2.y]]);
    await say(e2.s!, e2.x, "你好。", `errand:${e2.errand.id}:opening`);
    await db.query("update errands set initiator_turns = 1, initiator_fuse = 1, target_fuse = 1, thread_seq = 1 where id = $1", [e2.errand.id]);
    const q2 = await db.tx(async (t) => {
      await lockConversation(t, e2.s!);
      return queueTurn(t, e2.errand.id, "initiator", "interim", LIFT20);
    });
    if (q2 === "deferred") throw new Error("interim2 not queued");
    await db.query("update errands set target_fuse = 20 where id = $1", [e2.errand.id]);
    const r2 = rig(async () => ({ outcome: "reply", consults: false }));
    expect(await r2.worker.runOnce()).toBe(true);
    expect((await runOf(q2.run.id)).status).toBe("cancelled");
    expect((await runOf(q2.run.id)).error).toBe("errand_ended");
    expect((await db.query("select 1 from errand_reports where errand_id = $1", [e2.errand.id])).rowCount).toBe(0);
    expect([(await errandOf(e2.errand.id)).state, (await errandOf(e2.errand.id)).fuse]).toEqual(["done", "turns"]);
    expect(await queuedOf(e2.errand.id)).toEqual(BOTH_FINALS);
    r2.gateway.reply(SUMMARY);
    expect(await r2.worker.runOnce()).toBe(true);
    r2.gateway.reply(SUMMARY);
    expect(await r2.worker.runOnce()).toBe(true);
    expect((await linesOf(e2.errand.id)).filter((l) => l.owner_id === a.id).map((l) => l.code)).toEqual(["fuse_turns"]);

    // 3. Queued extension past 72h: refused at admission, settles `hours`, X's final queued.
    const e3 = await seedErrand(app, { a, b, state: "open", nextSide: "initiator" });
    await db.query("update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null where principal_id = any($1::uuid[])", [[e3.x, e3.y]]);
    await say(e3.s!, e3.x, "你好。", `errand:${e3.errand.id}:opening`);
    await db.query("update errands set initiator_turns = 1, initiator_fuse = 1, notes_revision = 1, thread_seq = 1 where id = $1", [e3.errand.id]);
    const q3 = await db.tx(async (t) => {
      await lockConversation(t, e3.s!);
      return queueTurn(t, e3.errand.id, "initiator", "extension", LIFT20);
    });
    if (q3 === "deferred") throw new Error("extension not queued");
    await db.query("update errands set opened_at = now() - interval '73 hours' where id = $1", [e3.errand.id]);
    const r3 = rig(async () => ({ outcome: "reply", consults: false }));
    expect(await r3.worker.runOnce()).toBe(true);
    expect((await runOf(q3.run.id)).status).toBe("cancelled");
    expect((await runOf(q3.run.id)).error).toBe("errand_ended");
    expect([(await errandOf(e3.errand.id)).state, (await errandOf(e3.errand.id)).fuse]).toEqual(["done", "hours"]);
    expect(await queuedOf(e3.errand.id)).toEqual(BOTH_FINALS);
    r3.gateway.reply(SUMMARY);
    expect(await r3.worker.runOnce()).toBe(true);
    r3.gateway.reply(SUMMARY);
    expect(await r3.worker.runOnce()).toBe(true);
    expect((await linesOf(e3.errand.id)).filter((l) => l.owner_id === a.id).map((l) => l.code)).toEqual(["fuse_hours"]);
  });

  test("queue: a lost answer of a thread past 72 hours is not queued again — the thread settles `hours` (both finals owed)", async () => {
    const th = await answerQueued("k4queue");
    await db.query("update errands set opened_at = now() - interval '73 hours' where id = $1", [th.errand.id]);
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where id = $1", [th.run]);
    const lost = { errandId: th.errand.id, step: "answer" as const, report: null, side: "target" as const, turn: 1, revision: 0, threadSeq: 1, id: th.run };
    await db.tx(async (t) => {
      await lockConversation(t, th.s);
      return runEnded(t, lost, { status: "cancelled" }, LIFT20, config());
    });
    const e = await errandOf(th.errand.id);
    expect([e.state, e.fuse]).toEqual(["done", "hours"]);
    expect(await queuedOf(th.errand.id)).toEqual(BOTH_FINALS);
    expect((await oweds(db, th.errand.id)).map((o) => [o.side, o.kind])).toEqual([
      ["initiator", "final"],
      ["target", "final"],
    ]);
  });

  /** X's lifted step (turn 2) running, Y's answer 1 posted; `set` on the errand. */
  async function stepRunning(tag: string, set: Record<string, number> = {}) {
    const a = await signUp(app, `r4a_${tag}`);
    const b = await signUp(app, `r4b_${tag}`);
    const e = await seedErrand(app, { a, b, state: "open", nextSide: "initiator" });
    const s = e.s!;
    await say(s, e.x, "你好。", `errand:${e.errand.id}:opening`);
    await say(s, e.y, "周六可以。", `y-${tag}`);
    const sets = Object.entries({ initiator_turns: 1, target_turns: 1, initiator_fuse: 1, target_fuse: 1, thread_seq: 2, ...set });
    await db.query(`update errands set ${sets.map(([k], i) => `${k} = $${i + 2}`).join(", ")}, next_side = 'initiator' where id = $1`, [e.errand.id, ...sets.map(([, v]) => v)]);
    const q = await db.tx(async (t) => {
      await lockConversation(t, s);
      return queueTurn(t, e.errand.id, "initiator", "step", LIFT20);
    });
    if (q === "deferred") throw new Error("step not queued");
    const basis = basisHash(await guardState(db, e.errand.id, 0));
    await db.query("update agent_runs set status = 'running', started_at = now(), errand_thread_seq = 2, errand_basis = $2 where id = $1", [q.run.id, basis]);
    return { e, s, a, b, run: q.run.id, basis };
  }
  const STEP_TEXT = "那周六中午？";
  const postStep = (st: Awaited<ReturnType<typeof stepRunning>>, next: NextAdmissible) => {
    const step: StepPost = { basis: st.basis, revision: 0, text: STEP_TEXT, verdict: "clean" };
    const routed: RoutedPost = { route: { outcome: "reply", consults: false }, asksYou: async () => {}, nextAdmissible: next };
    return db.tx((t) => postAsAgent(t, st.e.x, st.s, st.run, { text: STEP_TEXT, reasoning: "", stopped: false, truncated: false }, "k7f2ab", config(), "reply", st.e.errand.id, LIFTED, step, routed));
  };

  test("budget: X's step whose next turn (Y's answer) B's share would not admit posts — it was admitted — and the thread then ends `share_self` / `stopped_b`, both finals owed, no answer queued", async () => {
    const st = await stepRunning("k4budget");
    await postStep(st, async () => "asker_share");
    expect((await textsOf(st.s, st.e.x)).map((m) => m.text)).toEqual(["你好。", STEP_TEXT]);
    const e = await errandOf(st.e.errand.id);
    expect([e.state, e.endReason, e.endCause]).toEqual(["ended", "unavailable", "asker_share"]);
    const lines = await linesOf(st.e.errand.id);
    expect(lines.map((l) => [l.owner_id === st.a.id ? "A" : "B", l.code]).sort()).toEqual([
      ["A", "share_self"],
      ["B", "stopped_b"],
    ]);
    // (Nothing queued yet: X's step run is still X's run in S, unmarked — its post stands — so X's final is taken at its end.)
    expect((await db.query<{ interrupted: string | null }>("select interrupted from agent_runs where id = $1", [st.run])).rows[0]!.interrupted).toBeNull();
    // (I3 step 4: Y is free in S — Y's final for B is queued by the ending.)
    expect(await queuedOf(st.e.errand.id)).toEqual([["report", "final"]]);
    expect((await oweds(db, st.e.errand.id)).map((o) => [o.side, o.kind])).toEqual([
      ["initiator", "final"],
      ["target", "final"],
    ]);
    await db.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [st.run]);
    const next = await db.tx(async (t) => {
      await lockConversation(t, st.s);
      const ran = { errandId: st.e.errand.id, step: "step" as const, report: null, side: "initiator" as const, turn: 2, revision: 0, threadSeq: 2, id: st.run };
      return (await runEnded(t, ran, { status: "done" }, LIFT20, config())).queued;
    });
    expect([next?.errand.step, (await queuedOf(st.e.errand.id))]).toEqual(["final", BOTH_FINALS]);
  });

  test("budget before the fuse: a side at the fuse AND the next turn unpaid — the ending is the budget's (D2's pre-emption)", async () => {
    const st = await stepRunning("k4first");
    await db.query("update errands set target_fuse = 20 where id = $1", [st.e.errand.id]);
    await postStep(st, async () => "asker_share");
    const e = await errandOf(st.e.errand.id);
    expect([e.state, e.endCause, e.fuse]).toEqual(["ended", "asker_share", null]);
  });

  test("the next turn admitted: nothing of the budget — Y's answer queued as before", async () => {
    const st = await stepRunning("k4ok");
    await postStep(st, async () => "ok");
    const e = await errandOf(st.e.errand.id);
    expect([e.state, e.nextSide]).toEqual(["open", "target"]);
    expect(await queuedOf(st.e.errand.id)).toEqual([["answer", 2]]);
  });
});

describe("K1 (R3 finding 1): the worker's post is routed (lifted)", () => {
  test("a confident `done` from the seam settles the thread at Y's post — both finals owed — and `errand_thread_turns` is logged after commit", async () => {
    const th = await answerQueued("k1done");
    const r = rig(async () => ({ outcome: "done", consults: false }));
    r.gateway.reply(ANSWER);
    expect(await r.worker.runOnce()).toBe(true);
    expect((await textsOf(th.s, th.y)).map((m) => m.text)).toEqual([ANSWER]);
    const e = await errandOf(th.errand.id);
    expect([e.state, e.provisional, e.fuse]).toEqual(["done", false, null]);
    expect((await oweds(db, th.errand.id)).map((o) => [o.side, o.kind])).toEqual([
      ["initiator", "final"],
      ["target", "final"],
    ]);
    expect(metrics.filter((m) => m.metric === "errand_thread_turns")).toEqual([{ metric: "errand_thread_turns", outcome: "done", x: 1, y: 1 }]);
  });

  test("the route's counters are the claim's: an unsure route adds to unsure_run, and X's step is queued", async () => {
    const th = await answerQueued("k1unsure", { set: { unsure_run: 1 } });
    const r = rig(async () => ({ outcome: "unsure_low", consults: false }));
    r.gateway.reply(ANSWER);
    expect(await r.worker.runOnce()).toBe(true);
    const e = await errandOf(th.errand.id);
    expect([e.state, e.unsureRun, e.nextSide]).toEqual(["open", 2, "initiator"]);
    expect(await queuedOf(th.errand.id)).toEqual([["step", 2]]);
    expect(metrics.filter((m) => m.metric === "errand_thread_turns")).toEqual([]);
  });

  test("Y's `consult_owner` noted is handed to the claim: Y's consultations + 1, `consulting` Y, B's asks_you at Y's message's S seq", async () => {
    const th = await answerQueued("k1tool");
    const r = rig(async () => ({ outcome: "reply", consults: false }));
    r.gateway.callTools([{ name: CONSULT_OWNER, input: { about: "周六几点有空" } }]);
    r.gateway.reply(ANSWER);
    expect(await r.worker.runOnce()).toBe(true);
    const posted = await textsOf(th.s, th.y);
    expect(posted.map((m) => m.text)).toEqual([ANSWER]);
    const e = await errandOf(th.errand.id);
    expect([e.targetConsults, e.consulting, e.unsureRun]).toEqual([1, "target", 0]);
    expect(await linesOf(th.errand.id)).toEqual([{ owner_id: th.b.id, code: "asks_you", n: posted[0]!.seq }]);
    expect(await queuedOf(th.errand.id)).toEqual(expect.arrayContaining([["step", 2], ["report", "interim"]]));
  });

  test("the seam failing is `unsure_failed`: the post still goes, unsure_run + 1", async () => {
    const th = await answerQueued("k1fail");
    const r = rig(() => Promise.reject(new Error("errands: not built")));
    r.gateway.reply(ANSWER);
    expect(await r.worker.runOnce()).toBe(true);
    expect((await textsOf(th.s, th.y)).map((m) => m.text)).toEqual([ANSWER]);
    expect([(await errandOf(th.errand.id)).state, (await errandOf(th.errand.id)).unsureRun]).toEqual(["open", 1]);
  });

  test("clamped (milestone 1): a route the seam would give changes nothing — settled at the cap of 1, no counter, no line, no thread log", async () => {
    const th = await answerQueued("k1m1", { queue: { built: CLAMPED, turnsPerSide: 1 } });
    const r = rig(async () => ({ outcome: "owner", consults: true }), CLAMPED);
    r.gateway.reply(ANSWER);
    expect(await r.worker.runOnce()).toBe(true);
    const e = await errandOf(th.errand.id);
    expect([e.state, e.provisional, e.unsureRun, e.targetConsults, e.consulting]).toEqual(["done", false, 0, 0, null]);
    expect(await linesOf(th.errand.id)).toEqual([]);
    expect(await queuedOf(th.errand.id)).toEqual([["report", "final"]]);
    expect(metrics.filter((m) => m.metric === "errand_thread_turns")).toEqual([]);
  });
});

// ---------- R4 itself: owners in S (D10) and the resets of D2

/** A message of `who` in S as the send route stores and triggers it (runs.ts `triggerInSocial`), `built` lifted unless said. */
const ownerSays = (s: string, who: Actor, text: string, txn: string, built: Built | undefined = LIFTED) =>
  db.tx(async (t) => {
    const lock = await lockForWrite(t, s, who.id);
    const message = await insertMessage(t, s, who.id, "text", { text }, txn);
    return { seq: Number(message.seq), triggered: await triggerInSocial(t, lock, message, config(), built) };
  });
const runOf = async (id: string) =>
  (await db.query<{ status: string; error: string | null; interrupted: string | null; covers: string }>("select status, error, interrupted, covers_seq::text as covers from agent_runs where id = $1", [id])).rows[0]!;
const queuedRuns = async (errandId: string) =>
  (await db.query<{ id: string; step: string; turn: number | null; covers: string; agent: string }>(
    "select id, errand_step as step, errand_turn as turn, covers_seq::text as covers, agent_id as agent from agent_runs where errand_id = $1 and status = 'queued' order by created_at, id",
    [errandId],
  )).rows;
const counts = (e: Awaited<ReturnType<typeof errandOf>>) => ({
  turns: [e.initiatorTurns, e.targetTurns],
  fuse: [e.initiatorFuse, e.targetFuse],
  next: e.nextSide,
  unsure: e.unsureRun,
  consults: [e.initiatorConsults, e.targetConsults],
  consulting: e.consulting,
});

/** A cross-owner open thread, X's opening and Y's answer 1 said, X's step 2 queued (Y consulted B: `set`). */
async function stepQueued(tag: string, set: Record<string, number | string | null> = {}) {
  const a = await signUp(app, `r4a_${tag}`);
  const b = await signUp(app, `r4b_${tag}`);
  const e = await seedErrand(app, { a, b, state: "open", nextSide: "initiator" });
  const s = e.s!;
  await say(s, e.x, "你好。", `errand:${e.errand.id}:opening`);
  await say(s, e.y, "我问问主人再回你。", `y-${tag}`);
  const sets = Object.entries({ initiator_turns: 1, target_turns: 1, initiator_fuse: 1, target_fuse: 1, thread_seq: 2, next_side: "initiator", ...set });
  await db.query(`update errands set ${sets.map(([k], i) => `${k} = $${i + 2}`).join(", ")} where id = $1`, [e.errand.id, ...sets.map(([, v]) => v)]);
  const q = await db.tx(async (t) => {
    await lockConversation(t, s);
    return queueTurn(t, e.errand.id, "initiator", "step", LIFT20);
  });
  if (q === "deferred") throw new Error("step not queued");
  return { ...e, s, a, b, run: q.run.id };
}

describe("an acknowledgement while an owner is being asked", () => {
  test("Y sees the turn that called for a question even when the opening alone fills a report", async () => {
    const th = await answerQueued("asklong");
    await db.query("update messages set body = jsonb_set(body, '{text}', to_jsonb(repeat('a', 256))) where conversation_id = $1 and sender_id = $2", [th.s, th.x]);
    const r = rig(async () => ({ outcome: "done", consults: true }), LIFTED, { stepThreadWeight: 64 });
    r.gateway.reply(ANSWER).reply(SUMMARY).reply(SUMMARY);
    expect(await r.worker.runOnce()).toBe(true);
    expect((await errandOf(th.errand.id)).targetConsults).toBe(1);
    expect((await textsOf(th.s, th.y)).length).toBe(1);
    expect((await queuedRuns(th.errand.id)).filter((r) => r.agent === th.y && r.step === "report").length).toBe(1);
    let sawTurn = false;
    for (let n = 0; n < 2; n++) {
      const next = (await queuedRuns(th.errand.id))[0];
      if (!next) break;
      expect(await r.worker.runOnce()).toBe(true);
      if (next.agent === th.y && next.step === "report") {
        expect(r.gateway.calls.length).toBe(n + 2);
        sawTurn = JSON.stringify(r.gateway.calls.at(-1)).includes(withoutLinksAndCalls(ANSWER));
      }
    }
    expect(sawTurn).toBe(true);
  });

  test("a question that would reveal A's private note is never written to B", async () => {
    const th = await answerQueued("askguard");
    await db.query("insert into owner_notes (owner_id, text, vault) values ($1, '号码 607132', true)", [th.a.id]);
    const r = rig(async () => ({ outcome: "done", consults: true }));
    r.gateway.reply(ANSWER);
    expect(await r.worker.runOnce()).toBe(true);
    expect((await errandOf(th.errand.id)).targetConsults).toBe(1);
    for (let i = 0; i < 4; i++) r.gateway.reply("607132 可以吗？");
    await drain(r.worker, 4);
    expect((await db.query("select 1 from errand_reports where errand_id = $1 and side = 'target'", [th.errand.id])).rowCount).toBe(0);
  });

  test.each(["done", "circles"] as const)("Y asks in B's own chat and X reports progress to A after %s, then B can still answer in the thread", async (outcome) => {
    const th = await answerQueued("askb");
    const r = rig(async (errand) => ({ outcome: errand.side === "target" ? "owner" : outcome, consults: false }));
    r.gateway.reply(ANSWER);
    expect(await r.worker.runOnce()).toBe(true);
    // The step and the report use different Agents' slots. Drive the real queue in its own order, including the
    // acknowledgement arriving before the report. The other owner hears only the progress report prepared for them.
    const question = "对方想约周末吃饭，你哪天方便？";
    for (let n = 0; n < 3; n++) {
      const next = (await db.query("select agent_id, errand_step from agent_runs where errand_id = $1 and status = 'queued' order by created_at, id limit 1", [th.errand.id])).rows[0];
      if (!next) break;
      r.gateway.reply(next.errand_step === "step" ? "好的。" : next.agent_id === th.y ? question : SUMMARY);
      expect(await r.worker.runOnce()).toBe(true);
    }
    const e = await errandOf(th.errand.id);
    expect([e.state, e.nextSide, e.consulting, e.targetConsults, e.endSeq]).toEqual(["open", null, "target", 1, null]);
    expect(e.idleSince).not.toBeNull();
    expect(await queuedOf(e.id)).toEqual([]);
    expect(await oweds(db, e.id)).toEqual([]);
    await deliver({ db, config: config(), log }, e.id);
    const own = (await db.query("select conversation_id from agent_conversations where agent_id = $1", [th.y])).rows[0].conversation_id;
    const found = await db.query("select conversation_id, sender_id, body ->> 'text' as text from messages where body ->> 'report' = 'true'");
    expect(found.rows.length).toBe(2);
    expect(found.rows.some((m) => m.conversation_id === own && m.sender_id === th.y && m.text === withoutLinksAndCalls(question))).toBe(true);
    expect(found.rows.some((m) => m.conversation_id === th.own && m.sender_id === th.x && m.text === withoutLinksAndCalls(SUMMARY))).toBe(true);
    expect((await linesOf(e.id)).map((l) => l.code)).toEqual(["asks_you"]);
    await ownerSays(th.s, th.b, "周日可以。", "askb-b");
    expect((await errandOf(e.id)).targetConsults).toBe(0);
    expect(await queuedOf(e.id)).toEqual([["step", 3]]);
    r.gateway.reply("那就周日。");
    expect(await r.worker.runOnce()).toBe(true);
    expect((await errandOf(e.id)).state).toBe("done");
  });

  test("Y saying done leaves X's unanswered question open and does not count as a second question", async () => {
    const th = await answerQueued("aska", { set: { initiator_consults: 1, consulting: "initiator" } });
    const r = rig(async () => ({ outcome: "done", consults: false }));
    r.gateway.reply(ANSWER);
    expect(await r.worker.runOnce()).toBe(true);
    const e = await errandOf(th.errand.id);
    expect([e.state, e.nextSide, e.initiatorConsults, e.consulting]).toEqual(["open", null, 1, "initiator"]);
    expect(await queuedOf(e.id)).toEqual([]);
  });
});

describe("R4 (D10): an owner's message in an open thread (lifted)", () => {
  test("B answers Y's consultation in S while X's step is queued: counted once on Y's side; Y's consultations, `consulting` and unsure_run reset; X's queued step reads B's words (covers_seq refreshed) — nothing more queued", async () => {
    const th = await stepQueued("d10b", { target_consults: 1, consulting: "target", unsure_run: 2 });
    const { seq } = await ownerSays(th.s, th.b, "周六中午可以。", "d10b-b");
    const e = await errandOf(th.errand.id);
    expect(counts(e)).toEqual({ turns: [1, 2], fuse: [1, 2], next: "initiator", unsure: 0, consults: [0, 0], consulting: null });
    expect(e.threadSeq).toBe(3);
    const q = await queuedRuns(th.errand.id);
    expect(q.map((r) => [r.id, r.step, r.turn, Number(r.covers)])).toEqual([[th.run, "step", 2, seq]]);
  });

  test("B speaks while Y's answer is due: B's message is Y's side's act — Y's queued answer cancelled and not owed again; X's step queued, reading B's words", async () => {
    const th = await answerQueued("d10due");
    const { seq } = await ownerSays(th.s, th.b, "我来说吧，周六可以。", "d10due-b");
    expect((await runOf(th.run)).status).toBe("cancelled");
    const e = await errandOf(th.errand.id);
    expect(counts(e)).toEqual({ turns: [1, 1], fuse: [1, 1], next: "initiator", unsure: 0, consults: [0, 0], consulting: null });
    const q = await queuedRuns(th.errand.id);
    expect(q.map((r) => [r.agent === th.x ? "X" : "Y", r.step, r.turn, Number(r.covers)])).toEqual([["X", "step", 2, seq]]);
    expect(await oweds(db, th.errand.id)).toEqual([]);
  });

  test("A speaks while Y's answer is RUNNING (stale: it read S before A's words): counted on X's side, Y's run interrupted and returned to be stopped; at its end its successor is queued, free, reading A's words", async () => {
    const th = await answerQueued("d10stale");
    await db.query("update agent_runs r set status = 'running', started_at = now(), errand_thread_seq = e.thread_seq from errands e where r.id = $1 and e.id = r.errand_id", [th.run]);
    const { seq, triggered } = await ownerSays(th.s, th.a, "顺便问下能不能带狗。", "d10stale-a");
    const e = await errandOf(th.errand.id);
    expect(counts(e)).toEqual({ turns: [2, 0], fuse: [2, 0], next: "target", unsure: 0, consults: [0, 0], consulting: null });
    expect((await runOf(th.run)).interrupted).toBe("owner_spoke");
    expect(triggered.stopped).toContain(th.run);
    expect(await queuedRuns(th.errand.id)).toEqual([]);
    await db.query("update agent_runs set status = 'cancelled', error = 'owner_spoke', finished_at = now() where id = $1", [th.run]);
    const next = await db.tx(async (t) => {
      await lockConversation(t, th.s);
      const ran = { errandId: th.errand.id, step: "answer" as const, report: null, side: "target" as const, turn: 1, revision: 0, threadSeq: 1, id: th.run };
      return (await runEnded(t, ran, { status: "cancelled", error: "owner_spoke" }, LIFT20, config())).queued;
    });
    expect(next?.errand.step).toBe("answer");
    expect((await queuedRuns(th.errand.id)).map((r) => [r.id, r.step, r.turn, Number(r.covers)])).toEqual([[next!.run.id, "answer", 1, seq]]);
    expect((await errandOf(th.errand.id)).requeued).toBe(false);
  });

  test("A speaks while Y's answer is queued: X's side counted; Y's queued answer reads A's words (covers_seq refreshed), the same run", async () => {
    const th = await answerQueued("d10q");
    const { seq } = await ownerSays(th.s, th.a, "补充一句：要订位。", "d10q-a");
    const q = await queuedRuns(th.errand.id);
    expect(q.map((r) => [r.id, r.step, r.turn, Number(r.covers)])).toEqual([[th.run, "answer", 1, seq]]);
    expect(counts(await errandOf(th.errand.id)).turns).toEqual([2, 0]);
  });

  test("the same owner: counted on the initiator's side, both Agents interrupted, Y woken (its answer queued with the owner's words)", async () => {
    const a = await signUp(app, "r4a_d10same");
    const e = await seedErrand(app, { a, state: "open", nextSide: "initiator" });
    const s = e.s!;
    await say(s, e.x, "你好。", `errand:${e.errand.id}:opening`);
    await say(s, e.y, "好的。", "d10same-y");
    await db.query("update errands set initiator_turns = 1, target_turns = 1, initiator_fuse = 1, target_fuse = 1, thread_seq = 2, next_side = 'initiator' where id = $1", [e.errand.id]);
    const q = await db.tx(async (t) => {
      await lockConversation(t, s);
      return queueTurn(t, e.errand.id, "initiator", "step", LIFT20);
    });
    if (q === "deferred") throw new Error("step not queued");
    await db.query("update agent_runs set status = 'running', started_at = now(), errand_thread_seq = 2 where id = $1", [q.run.id]);
    const { seq, triggered } = await ownerSays(s, a, "你们周六中午定下来吧。", "d10same-a");
    const after = await errandOf(e.errand.id);
    expect(counts(after)).toEqual({ turns: [2, 1], fuse: [2, 1], next: "target", unsure: 0, consults: [0, 0], consulting: null });
    expect((await runOf(q.run.id)).interrupted).toBe("owner_spoke");
    expect(triggered.stopped).toContain(q.run.id);
    const queued = await queuedRuns(e.errand.id);
    expect(queued.map((r) => [r.agent === e.y ? "Y" : "X", r.step, r.turn, Number(r.covers)])).toEqual([["Y", "answer", 2, seq]]);
  });

  test("the side that must act next cannot (an owner's words bring their side to the fuse): the thread settles `turns`, obsolete queued step cancelled, both finals owed and X's final queued", async () => {
    const th = await stepQueued("d10fuse", { target_fuse: 19 });
    const { triggered } = await ownerSays(th.s, th.b, "就这样吧。", "d10fuse-b");
    const e = await errandOf(th.errand.id);
    expect([e.state, e.fuse, e.targetFuse]).toEqual(["done", "turns", 20]);
    expect((await runOf(th.run)).status).toBe("cancelled");
    expect((await runOf(th.run)).error).toBe("errand_ended");
    expect(await queuedOf(th.errand.id)).toEqual(BOTH_FINALS);
    expect(triggered.runs.map((r) => [r.run.id === th.run ? "step" : "final", r.run.status])).toEqual([
      ["step", "cancelled"],
      ["final", "queued"],
    ]);
    expect((await oweds(db, th.errand.id)).map((o) => [o.side, o.kind])).toEqual([
      ["initiator", "final"],
      ["target", "final"],
    ]);
  });

  test("R4 review 6: B's message trips the fuse while X's step is RUNNING — settlement interrupts X's obsolete step and returns it in stopped; X's final queues at its end", async () => {
    const th = await stepQueued("f6run", { target_fuse: 19 });
    await db.query("update agent_runs set status = 'running', started_at = now(), errand_thread_seq = 2 where id = $1", [th.run]);
    const { triggered } = await ownerSays(th.s, th.b, "就这样吧。", "f6run-b");
    const e = await errandOf(th.errand.id);
    expect([e.state, e.fuse]).toEqual(["done", "turns"]);
    expect((await runOf(th.run)).interrupted).toBe("errand_ended");
    expect(triggered.stopped).toContain(th.run);
    // (I3 step 4: X is still running its obsolete step; Y is free — Y's final is queued.)
    expect(await queuedOf(th.errand.id)).toEqual([["report", "final"]]);
    await db.query("update agent_runs set status = 'cancelled', error = 'errand_ended', finished_at = now() where id = $1", [th.run]);
    const next = await db.tx(async (t) => {
      await lockConversation(t, th.s);
      const ran = { errandId: th.errand.id, step: "step" as const, report: null, side: "initiator" as const, turn: 2, revision: 0, threadSeq: 2, id: th.run };
      return (await runEnded(t, ran, { status: "cancelled", error: "errand_ended" }, LIFT20, config())).queued;
    });
    expect(next?.errand.step).toBe("final");
    expect(await queuedOf(th.errand.id)).toEqual(BOTH_FINALS);
  });

  test("R4 review 6: a single owner pauses idle Y then speaks during X's turn — paused Y is never queued, the errand ends unavailable (paused), and X's final is owed/queued", async () => {
    const a = await signUp(app, "r4a_f6pause");
    const e = await seedErrand(app, { a, state: "open", nextSide: "initiator" });
    const s = e.s!;
    await say(s, e.x, "你好。", `errand:${e.errand.id}:opening`);
    await say(s, e.y, "好的。", "f6pause-y");
    await db.query("update errands set initiator_turns = 1, target_turns = 1, initiator_fuse = 1, target_fuse = 1, thread_seq = 2, next_side = 'initiator' where id = $1", [e.errand.id]);
    const q = await db.tx(async (t) => {
      await lockConversation(t, s);
      return queueTurn(t, e.errand.id, "initiator", "step", LIFT20);
    });
    if (q === "deferred") throw new Error("step not queued");
    await db.query("update agents set paused = true where principal_id = $1", [e.y]);

    await ownerSays(s, a, "周六中午定下来吧。", "f6pause-a");

    // Paused Y was NEVER queued.
    const yRuns = await db.query("select id from agent_runs where errand_id = $1 and agent_id = $2", [e.errand.id, e.y]);
    expect(yRuns.rowCount).toBe(0);
    const after = await errandOf(e.errand.id);
    expect([after.state, after.endReason, after.endCause, after.endSide]).toEqual(["ended", "unavailable", "paused", "target"]);
    expect((await linesOf(e.errand.id)).map((l) => l.code)).toEqual(["unavailable_other"]);
    expect(await queuedOf(e.errand.id)).toEqual([["report", "final"]]);
  });

  test("R4 re-review 2: a thread left open at the turns fuse with only a counted step owed and no run is settled by the sweep — both finals owed, X's queued", async () => {
    const a = await signUp(app, "r4a_rr2fuse");
    const b = await signUp(app, "r4b_rr2fuse");
    const e = await seedErrand(app, { a, b, state: "open", nextSide: "initiator" });
    const s = e.s!;
    await say(s, e.x, "你好。", `errand:${e.errand.id}:opening`);
    await say(s, e.y, "周六可以。", "rr2fuse-y");
    await db.query("update errands set initiator_turns = 1, target_turns = 1, initiator_fuse = 20, target_fuse = 1, thread_seq = 2, next_side = 'initiator' where id = $1", [e.errand.id]);
    await db.tx((t) => owe(t, e.errand.id, "initiator", "step", { keep: true, ...LIFT20 }));
    // Under the fuse nothing is touched by the sweep's catch-all (cap 20; a thread at 19 goes on).
    const under = await seedErrand(app, { a, b, state: "open", nextSide: "initiator" });
    await db.query("update errands set initiator_turns = 1, target_turns = 1, initiator_fuse = 19, target_fuse = 1, thread_seq = 2 where id = $1", [under.errand.id]);
    await db.tx((t) => owe(t, under.errand.id, "initiator", "step", { keep: true, ...LIFT20 }));

    // Clamped (milestone 1): the catch-all reads nothing — the thread at the fuse stays as it is.
    expect((await sweep({ db, config: config(), log, built: CLAMPED, notesPass: () => {}, post: async () => {} })).settled).toBe(0);
    expect((await errandOf(e.errand.id)).state).toBe("open");
    const swept = await sweep({ db, config: config(), log, built: LIFTED, notesPass: () => {}, post: async () => {} });
    expect(swept.settled).toBe(1);
    const after = await errandOf(e.errand.id);
    expect(after.state).toBe("done");
    expect(await queuedOf(e.errand.id)).toEqual(BOTH_FINALS);
    expect((await oweds(db, e.errand.id)).map((o) => [o.side, o.kind])).toEqual([["initiator", "final"], ["target", "final"]]);
    expect((await errandOf(under.errand.id)).state).toBe("open");
  });

  test("R4 re-review 2: B speaks while X, who acts next, is paused — the errand ends unavailable (paused, initiator) and BOTH finals are owed, X's queued", async () => {
    const a = await signUp(app, "r4a_rr2px");
    const b = await signUp(app, "r4b_rr2px");
    const e = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
    const s = e.s!;
    await say(s, e.x, "你好。", `errand:${e.errand.id}:opening`);
    await db.query("update errands set initiator_turns = 1, initiator_fuse = 1, thread_seq = 1, next_side = 'target' where id = $1", [e.errand.id]);
    await db.query("update agents set paused = true where principal_id = $1", [e.x]);

    await ownerSays(s, b, "周六不行，改周日。", "rr2px-b");

    const after = await errandOf(e.errand.id);
    expect([after.state, after.endReason, after.endCause, after.endSide]).toEqual(["ended", "unavailable", "paused", "initiator"]);
    const owed = (await oweds(db, e.errand.id)).map((o) => [o.side, o.kind]);
    const queued = await queuedOf(e.errand.id);
    // X's final: owed (still the marker) or already taken into its queued run; Y's stays owed (never run before R5).
    expect(owed).toContainEqual(["target", "final"]);
    expect(owed.some(([side, kind]) => side === "initiator" && kind === "final") || queued.some(([step, what]) => step === "report" && what === "final")).toBe(true);
  });

  test("R4 review 6: availability checked when a turn is queued for Y (postTurn and common queue) — a paused Y is never queued", async () => {
    // 1. postTurn: X posts a lifted step while idle Y is paused -> Y is never queued, errand ends unavailable (paused), X's final owed.
    const a = await signUp(app, "r4a_f6pt");
    const b = await signUp(app, "r4b_f6pt");
    const e = await seedErrand(app, { a, b, state: "open", nextSide: "initiator" });
    const s = e.s!;
    await say(s, e.x, "你好。", `errand:${e.errand.id}:opening`);
    await say(s, e.y, "周六可以。", "f6pt-y");
    await db.query("update errands set initiator_turns = 1, target_turns = 1, initiator_fuse = 1, target_fuse = 1, thread_seq = 2, next_side = 'initiator' where id = $1", [e.errand.id]);
    const q = await db.tx(async (t) => {
      await lockConversation(t, s);
      return queueTurn(t, e.errand.id, "initiator", "step", LIFT20);
    });
    if (q === "deferred") throw new Error("step not queued");
    const basis = basisHash(await guardState(db, e.errand.id, 0));
    await db.query("update agent_runs set status = 'running', started_at = now(), errand_thread_seq = 2, errand_basis = $2 where id = $1", [q.run.id, basis]);
    await db.query("update agents set paused = true where principal_id = $1", [e.y]);
    const step: StepPost = { basis, revision: 0, text: "那周六中午？", verdict: "clean" };
    const routed: RoutedPost = { route: { outcome: "reply", consults: false }, asksYou: async () => {} };
    await db.tx((t) => postAsAgent(t, e.x, s, q.run.id, { text: "那周六中午？", reasoning: "", stopped: false, truncated: false }, "k7f2ab", config(), "reply", e.errand.id, LIFTED, step, routed));
    // (No TURN is queued for a paused Y. I3 step 4: the ending owes Y's final too; its ticket is refused at its admission and B is told.)
    expect((await db.query("select id from agent_runs where errand_id = $1 and agent_id = $2 and errand_step <> 'report'", [e.errand.id, e.y])).rowCount).toBe(0);
    const after = await errandOf(e.errand.id);
    expect([after.state, after.endReason, after.endCause, after.endSide]).toEqual(["ended", "unavailable", "paused", "target"]);
    expect((await runOf(q.run.id)).interrupted).toBeNull();
    expect((await oweds(db, e.errand.id)).map((o) => [o.side, o.kind])).toEqual([["initiator", "final"], ["target", "final"]]);

    // 2. Common queue (takeOwed / queueTurn, lifted): refuses to queue an answer for a paused Y.
    const e2 = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
    await say(e2.s!, e2.x, "你好。", `errand:${e2.errand.id}:opening`);
    await db.query("update errands set initiator_turns = 1, initiator_fuse = 1, thread_seq = 1 where id = $1", [e2.errand.id]);
    await db.query("update agents set paused = true where principal_id = $1", [e2.y]);
    const res = await db.tx(async (t) => {
      await lockConversation(t, e2.s!);
      return queueTurn(t, e2.errand.id, "target", "answer", LIFT20);
    });
    expect(res).toBe("deferred");
    expect((await db.query("select id from agent_runs where errand_id = $1 and agent_id = $2", [e2.errand.id, e2.y])).rowCount).toBe(0);
  });

  test("clamped (milestone 1): an owner's message in an open thread counts and resets nothing — the interjection as before (Y's queued answer cancelled and owed again, free)", async () => {
    const th = await answerQueued("d10m1", { set: { unsure_run: 1, target_consults: 1 }, queue: { built: CLAMPED, turnsPerSide: 1 } });
    await ownerSays(th.s, th.b, "我来说。", "d10m1-b", CLAMPED);
    const e = await errandOf(th.errand.id);
    expect(counts(e)).toEqual({ turns: [1, 0], fuse: [1, 0], next: "target", unsure: 1, consults: [0, 1], consulting: null });
    expect((await runOf(th.run)).status).toBe("cancelled");
    expect((await queuedRuns(th.errand.id)).map((r) => [r.step, r.turn])).toEqual([["answer", 1]]);
  });

  test("R4 review 5: X's interim is queued and its step owed; A speaks — the interim is preserved, the superseded step is removed, and Y's answer is queued", async () => {
    const a = await signUp(app, "r4a_f5q");
    const b = await signUp(app, "r4b_f5q");
    const e = await seedErrand(app, { a, b, state: "open", nextSide: "initiator" });
    const s = e.s!;
    await db.query("update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null where principal_id = any($1::uuid[])", [[e.x, e.y]]);
    await say(s, e.x, "你好。", `errand:${e.errand.id}:opening`);
    await say(s, e.y, "你主人周六几点方便？", "f5q-y");
    await db.query("update errands set initiator_turns = 1, target_turns = 1, initiator_fuse = 1, target_fuse = 1, thread_seq = 2, next_side = 'initiator', initiator_consults = 1, consulting = 'initiator' where id = $1", [
      e.errand.id,
    ]);
    await db.tx(async (t) => {
      await owe(t, e.errand.id, "initiator", "interim", { keep: true, ...LIFT20 });
      await owe(t, e.errand.id, "initiator", "step", { keep: true, ...LIFT20 });
    });
    const qInterim = await db.tx(async (t) => {
      await lockConversation(t, s);
      return queueTurn(t, e.errand.id, "initiator", "interim", LIFT20);
    });
    if (qInterim === "deferred") throw new Error("interim not queued");
    expect(qInterim.errand.step).toBe("interim");
    expect((await oweds(db, e.errand.id)).map((o) => o.kind)).toEqual(["step"]);

    const { seq } = await ownerSays(s, a, "顺便问下能不能带狗。", "f5q-a");

    // Superseded step is gone; X's interim is preserved (queued) and Y's answer is queued reading A's words.
    expect(await oweds(db, e.errand.id)).toEqual([]);
    const queued = await queuedRuns(e.errand.id);
    expect(queued.map((r) => [r.agent === e.x ? "X" : "Y", r.step, r.turn]).sort()).toEqual([
      ["X", "report", null],
      ["Y", "answer", 2],
    ]);
    expect(Number(queued.find((r) => r.agent === e.y)!.covers)).toBe(seq);
    expect(await queuedOf(e.errand.id)).toContainEqual(["report", "interim"]);

    // The preserved interim runs and writes its report to A (A's question is not lost).
    const r = rig(async () => ({ outcome: "reply", consults: false }));
    r.gateway.reply("对方在问你周六几点方便。");
    expect(await r.worker.runOnce()).toBe(true);
    expect((await db.query<{ kind: string }>("select kind from errand_reports where errand_id = $1", [e.errand.id])).rows.map((x) => x.kind)).toEqual(["interim"]);
  });

  test("R4 review 5 (running interim): X's interim is running and its step owed; A speaks — the superseded step is removed so the interrupted interim re-queues free at its end", async () => {
    const a = await signUp(app, "r4a_f5r");
    const b = await signUp(app, "r4b_f5r");
    const e = await seedErrand(app, { a, b, state: "open", nextSide: "initiator" });
    const s = e.s!;
    await say(s, e.x, "你好。", `errand:${e.errand.id}:opening`);
    await say(s, e.y, "你主人周六几点方便？", "f5r-y");
    await db.query("update errands set initiator_turns = 1, target_turns = 1, initiator_fuse = 1, target_fuse = 1, thread_seq = 2, next_side = 'initiator', requeued = true where id = $1", [
      e.errand.id,
    ]);
    await db.tx(async (t) => {
      await owe(t, e.errand.id, "initiator", "interim", { keep: true, ...LIFT20 });
      await owe(t, e.errand.id, "initiator", "step", { keep: true, ...LIFT20 });
    });
    const qInterim = await db.tx(async (t) => {
      await lockConversation(t, s);
      return queueTurn(t, e.errand.id, "initiator", "interim", LIFT20);
    });
    if (qInterim === "deferred") throw new Error("interim not queued");
    await db.query("update agent_runs set status = 'running', started_at = now() where id = $1", [qInterim.run.id]);

    await ownerSays(s, a, "顺便问下能不能带狗。", "f5r-a");
    expect(await oweds(db, e.errand.id)).toEqual([]);
    expect((await runOf(qInterim.run.id)).interrupted).toBe("owner_spoke");

    await db.query("update agent_runs set status = 'cancelled', error = 'owner_spoke', finished_at = now() where id = $1", [qInterim.run.id]);
    const next = await db.tx(async (t) => {
      await lockConversation(t, s);
      const ran = { errandId: e.errand.id, step: "report" as const, report: "interim" as const, side: "initiator" as const, turn: null, revision: 0, threadSeq: null, id: qInterim.run.id };
      return (await runEnded(t, ran, { status: "cancelled", error: "owner_spoke" }, LIFT20, config())).queued;
    });
    expect(next?.errand.step).toBe("interim");
    expect(await queuedOf(e.errand.id)).toContainEqual(["report", "interim"]);
  });
});

describe("R4 (D2): the resets — what answers a consultation and ends an unsure run, and what does not (lifted)", () => {
  test("the other owner's words reset unsure_run but never answer a side's consultation: A speaks, Y's consultation stands", async () => {
    const th = await answerQueued("d2other", { set: { target_consults: 1, consulting: "target", unsure_run: 2 } });
    await ownerSays(th.s, th.a, "不急。", "d2other-a");
    const e = await errandOf(th.errand.id);
    expect([e.unsureRun, e.targetConsults, e.consulting]).toEqual([0, 1, "target"]);
  });

  test("R4 review 7: postExtension counts the extension ONCE, resets unsure_run and X's consultations, and clears consulting ONLY for X (preserving B's); resetsBy({ extension: true }) never clears B's consulting", async () => {
    // 1. postExtension when X was consulting A: clears consulting to null, counts initiator_fuse once (1 -> 2).
    const thX = await answerQueued("d2extX", { set: { initiator_consults: 1, consulting: "initiator", unsure_run: 3, target_consults: 1 } });
    await db.tx(async (t) => {
      expect(await addExtension(t, { errandId: thX.errand.id, revision: 1, callSeqs: [1], reportId: null })).toBe(true);
      expect(await passExtension(t, thX.errand.id, 1)).toBe(true);
      expect(await postExtension(t, thX.errand.id, 1)).toBe(true);
    });
    const eX = await errandOf(thX.errand.id);
    expect([eX.revision, eX.extensions, eX.unsureRun, eX.initiatorConsults, eX.targetConsults, eX.consulting, eX.initiatorFuse]).toEqual([1, 1, 0, 0, 1, null, 2]);

    // 2. postExtension when Y was consulting B: preserves consulting = "target", counts initiator_fuse once (1 -> 2).
    const thB = await answerQueued("d2extB", { set: { initiator_consults: 1, consulting: "target", unsure_run: 3, target_consults: 1 } });
    await db.tx(async (t) => {
      expect(await addExtension(t, { errandId: thB.errand.id, revision: 1, callSeqs: [1], reportId: null })).toBe(true);
      expect(await passExtension(t, thB.errand.id, 1)).toBe(true);
      expect(await postExtension(t, thB.errand.id, 1)).toBe(true);
    });
    const eB = await errandOf(thB.errand.id);
    expect([eB.revision, eB.extensions, eB.unsureRun, eB.initiatorConsults, eB.targetConsults, eB.consulting, eB.initiatorFuse]).toEqual([1, 1, 0, 0, 1, "target", 2]);

    // 3. resetsBy({ extension: true }) without consulting (or with consulting: "target") MUST NOT clear B's outstanding consultation flag;
    // only consulting: "initiator" clears it.
    const thR = await answerQueued("d2extR", { set: { initiator_consults: 1, consulting: "target", unsure_run: 3, target_consults: 1 } });
    await db.tx((t) => countRoute(t, thR.errand.id, resetsBy({ extension: true })));
    const eR1 = await errandOf(thR.errand.id);
    expect([eR1.unsureRun, eR1.initiatorConsults, eR1.targetConsults, eR1.consulting, eR1.initiatorFuse]).toEqual([0, 0, 1, "target", 2]);

    await db.query("update errands set consulting = 'initiator', initiator_consults = 1, unsure_run = 2 where id = $1", [thR.errand.id]);
    await db.tx((t) => countRoute(t, thR.errand.id, resetsBy({ extension: true, consulting: "initiator" })));
    const eR2 = await errandOf(thR.errand.id);
    expect([eR2.unsureRun, eR2.initiatorConsults, eR2.targetConsults, eR2.consulting, eR2.initiatorFuse]).toEqual([0, 0, 1, null, 3]);
  });

  test("NOT reset by an interim report or a lost turn requeued: unsure_run and the consultations stand", async () => {
    const th = await answerQueued("d2not", { set: { unsure_run: 2, initiator_consults: 1, consulting: "initiator" } });
    await db.tx((t) => addReport(t, { errandId: th.errand.id, side: "initiator", kind: "interim", text: "我在问对方。" }));
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where id = $1", [th.run]);
    await db.tx(async (t) => {
      await lockConversation(t, th.s);
      const lost = { errandId: th.errand.id, step: "answer" as const, report: null, side: "target" as const, turn: 1, revision: 0, threadSeq: 1, id: th.run };
      return runEnded(t, lost, { status: "cancelled" }, LIFT20, config());
    });
    const e = await errandOf(th.errand.id);
    expect([e.unsureRun, e.initiatorConsults, e.consulting]).toEqual([2, 1, "initiator"]);
    expect((await queuedRuns(th.errand.id)).map((r) => [r.step, r.turn])).toEqual([["answer", 1]]);
  });
});
