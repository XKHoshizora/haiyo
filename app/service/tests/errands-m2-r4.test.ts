import { afterEach, describe, expect, test } from "vitest";
import { CONSULT_OWNER, createToolbox } from "../src/agents/tools/index.ts";
import { createAgentPort } from "../src/agents/port-impl.ts";
import { createAgentWorker } from "../src/agents/runtime/worker.ts";
import type { Config } from "../src/config.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { postAsAgent, type RoutedPost, type StepPost } from "../src/agents/conversation.ts";
import { basisHash, type Built, type QueueClamp } from "../src/errands/basis.ts";
import { runEnded, type NextAdmissible } from "../src/errands/engine.ts";
import { guardState } from "../src/errands/guard.ts";
import { errandsNotBuilt, type ErrandsDeps, type RouteChecks } from "../src/errands/seams.ts";
import { owe, oweds, queueTurn, readErrand } from "../src/errands/store.ts";
import { insertMessage } from "../src/messages/model.ts";
import { signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { seedErrand, type SeededErrand } from "./helpers/errands.ts";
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
const CLAMPED: Built = { steps: false, extensions: false };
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

  test("X's final of a provisional thread that cannot be made (its Agent paused) is refused with the cause's line, not `done`", async () => {
    const th = await answerQueued("k2refused", { set: { unsure_run: 3 } });
    const r = rig(async () => ({ outcome: "unsure_low", consults: false }));
    r.gateway.reply(ANSWER);
    expect(await r.worker.runOnce()).toBe(true);
    expect((await errandOf(th.errand.id)).provisional).toBe(true);
    await db.query("update agents set paused = true where principal_id = $1", [th.x]);
    await drain(r.worker);
    expect(await aLines(th)).toEqual(["provisional"]);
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
    expect(await queuedOf(th.errand.id)).toEqual([["report", "final"]]);
    expect(metrics.filter((m) => m.metric === "errand_thread_turns")).toEqual([{ metric: "errand_thread_turns", outcome: "fuse_hours", x: 1, y: 0 }]);
  });

  test("admission: a side at the fuse (its owner's words counted it) admits no turn — no model call; settled `turns`", async () => {
    const th = await answerQueued("k4turns", { set: { initiator_fuse: 20 } });
    const r = rig(async () => ({ outcome: "reply", consults: false }));
    expect(await r.worker.runOnce()).toBe(true);
    expect(r.gateway.calls).toHaveLength(0);
    const e = await errandOf(th.errand.id);
    expect([e.state, e.fuse]).toEqual(["done", "turns"]);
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
    expect(await queuedOf(th.errand.id)).toEqual([["report", "final"]]);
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
    expect(await queuedOf(st.e.errand.id)).toEqual([]);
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
    expect([next?.errand.step, (await queuedOf(st.e.errand.id))]).toEqual(["final", [["report", "final"]]]);
  });

  test("budget before the fuse: a side at the fuse AND the next turn unpaid — the ending is the budget's (D2's pre-emption)", async () => {
    const st = await stepRunning("k4first", { target_fuse: 20 });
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
    expect(await queuedOf(th.errand.id)).toEqual([["step", 2]]);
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
    const th = await answerQueued("k1m1", { queue: { turnsPerSide: 1 } });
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
