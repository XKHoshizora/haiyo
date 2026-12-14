import { describe, expect, test } from "vitest";
import type { Config } from "../src/config.ts";
import type { Db } from "../src/db.ts";
import { claimTurn, readErrand } from "../src/errands/store.ts";
import { insertMessage } from "../src/messages/model.ts";
import { CONSULTS_LIMIT, createRouteChecks, logRoute, routeCounters, routeEnd, type RouteDeps } from "../src/errands/route.ts";
import type { AskRoute } from "../src/errands/seams.ts";
import { createErrands } from "../src/errands/service.ts";
import { withoutLinksAndCalls } from "../src/errands/text.ts";
import type { RouteScores, RunErrand, Side } from "../src/errands/types.ts";
import { signUp } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { seedErrand, type SeededErrand } from "./helpers/errands.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";

/**
 * Errands milestone 2, S1 (docs/design/2026-12-01-errands-m2-plan.md, the task table's row S1; D2; §2 J1/J2): `route.ts` — a post's
 * routing from the judge's scores and D2's thresholds (the first rule that holds; unsure when none does, the call failed or was refused,
 * or every threshold is null), `consults` independently; the judge shown the topic, the last ≤ 4 cleaned messages and the post only; the
 * counters' change and the ending D2 gives (bounded continuation: `routeGrace` + 2; two unanswered consultations a side); `errand_route`
 * counts only. The judge is a double (J1 builds `askRoute`). Nothing of it is reached at milestone 1 (R3 calls it at post).
 */
const { app, db } = useApp({
  ...hermetic({ ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) }, { social: { enabled: true } }),
  agentWorker: false,
});

const silent = { info: () => {}, error: () => {}, warn: () => {}, debug: () => {} };

/** The thresholds a test sets (I3 ships J1's; until then every one is null). */
const SET = { routeReplyAt: 0.6, routeReplyNoAt: 0.3, routeOwnerAt: 0.6, routeDoneAt: 0.6, routeCirclesAt: 0.6, consultsAt: 0.5 } as const;

const configWith = (over: Partial<Config["errands"]> = {}): Config => ({
  ...app.deps.config,
  social: { ...app.deps.config.social, enabled: true },
  errands: { ...app.deps.config.errands, enabled: true, crossOwner: true, ...over },
});

/** What a judge double was shown, call by call. */
interface Shown {
  ownerId: string;
  state: { topic: string; previous: readonly string[]; text: string };
}

/** A judge double answering `answer` (or throwing it when it is an Error), recording what it is shown. */
function judge(answer: RouteScores | "failed" | "spent" | Error | (() => RouteScores)): { askRoute: AskRoute; shown: Shown[] } {
  const shown: Shown[] = [];
  return {
    shown,
    askRoute: async (ownerId, state) => {
      shown.push({ ownerId, state: { topic: state.topic, previous: [...state.previous], text: state.text } });
      if (answer instanceof Error) throw answer;
      return typeof answer === "function" ? answer() : answer;
    },
  };
}

/** A log that keeps what it is given. */
function logs(): { log: RouteDeps["log"]; lines: Array<Record<string, unknown>> } {
  const lines: Array<Record<string, unknown>> = [];
  const keep = (o: unknown) => void lines.push(o as Record<string, unknown>);
  return { lines, log: { info: keep, error: keep, warn: keep } as unknown as RouteDeps["log"] };
}

const scores = (s: Partial<RouteScores>): RouteScores => ({ reply: 0, owner: 0, done: 0, circles: 0, consults: 0, ...s });

const OPENING = "你好，我主人想约你主人周末去杭州玩两天。";

/** An open cross-owner errand of A's X toward B's Y, its opening posted in S. */
async function openThread(tag: string): Promise<{ e: SeededErrand; a: string; b: string }> {
  const a = await signUp(app, `rt_a_${tag}`);
  const b = await signUp(app, `rt_b_${tag}`);
  const e = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
  await db.query("update errands set opening_text = $2, notes_revision = 0 where id = $1", [e.errand.id, OPENING]);
  await db.tx((t) => insertMessage(t, e.s!, e.x, "text", { text: OPENING }, `errand:${e.errand.id}:opening`));
  return { e, a: a.id, b: b.id };
}

const say = (S: string, from: string, body: Record<string, unknown>, kind: "text" | "system" = "text") =>
  db.tx((t) => insertMessage(t, S, from, kind, body as never, null));

const runOf = (e: SeededErrand, step: RunErrand["step"] = "answer", side: Side = "target"): RunErrand => ({
  errandId: e.errand.id,
  step,
  report: null,
  side,
  turn: 1,
  revision: 0,
  threadSeq: null,
});

const checks = (askRoute: AskRoute, over: Partial<Config["errands"]> = SET, log = silent as unknown as RouteDeps["log"]) =>
  createRouteChecks({ db, config: configWith(over), log, askRoute });

// ---------- D2's outcomes: the first rule that holds

describe("D2: the outcome is the first rule that holds (circles, reply, owner, done), else unsure_low", () => {
  const cases: Array<[string, Partial<RouteScores>, string]> = [
    ["circles: P(circles) ≥ circlesAt and P(reply) ≤ replyNoAt", { circles: 0.7, reply: 0.1 }, "circles"],
    ["circles at both bounds exactly", { circles: 0.6, reply: 0.3 }, "circles"],
    ["circles needs P(reply) ≤ replyNoAt: a likely reply is a reply", { circles: 0.9, reply: 0.65 }, "reply"],
    ["circles with P(reply) between the two bounds: unsure", { circles: 0.9, reply: 0.4 }, "unsure_low"],
    ["reply: P(reply) ≥ replyAt", { reply: 0.6 }, "reply"],
    ["reply before owner and done", { reply: 0.7, owner: 0.9, done: 0.9 }, "reply"],
    ["owner: P(owner) ≥ ownerAt and P(reply) ≤ replyNoAt", { owner: 0.6, reply: 0.3 }, "owner"],
    ["owner with P(reply) above replyNoAt: unsure", { owner: 0.9, reply: 0.31 }, "unsure_low"],
    ["owner before done", { owner: 0.7, done: 0.7 }, "owner"],
    ["circles before owner and done", { circles: 0.7, owner: 0.7, done: 0.7 }, "circles"],
    ["done: P(done) ≥ doneAt and P(reply) ≤ replyNoAt", { done: 0.6 }, "done"],
    ["done with P(reply) above replyNoAt: unsure", { done: 0.9, reply: 0.5 }, "unsure_low"],
    ["nothing confident enough: unsure_low", { reply: 0.5, owner: 0.5, done: 0.5, circles: 0.5 }, "unsure_low"],
  ];
  for (const [name, s, outcome] of cases) {
    test(name, async () => {
      const { e } = await openThread(`o${cases.findIndex((c) => c[0] === name)}`);
      expect((await checks(judge(scores(s)).askRoute)(runOf(e), "好的。")).outcome).toBe(outcome);
    });
  }

  test("`consults` is J2's yes alone: P(consults) ≥ consultsAt, whatever the outcome; null consultsAt is never yes", async () => {
    const { e } = await openThread("consults");
    expect(await checks(judge(scores({ reply: 0.9, consults: 0.5 })).askRoute)(runOf(e), "我问问主人。你周六有空吗？")).toEqual({ outcome: "reply", consults: true });
    expect(await checks(judge(scores({ reply: 0.4, consults: 0.49 })).askRoute)(runOf(e), "嗯。")).toEqual({ outcome: "unsure_low", consults: false });
    expect(await checks(judge(scores({ reply: 0.9, consults: 1 })).askRoute, { ...SET, consultsAt: null })(runOf(e), "我问问主人。")).toEqual({ outcome: "reply", consults: false });
  });

  test("a null threshold makes its rule never hold: only the rules whose thresholds are set decide", async () => {
    const { e } = await openThread("onenull");
    // routeReplyNoAt null: circles, owner and done can never hold; reply still can.
    const noNo = { ...SET, routeReplyNoAt: null };
    expect((await checks(judge(scores({ circles: 1, owner: 1, done: 1 })).askRoute, noNo)(runOf(e), "好。")).outcome).toBe("unsure_low");
    expect((await checks(judge(scores({ reply: 0.9 })).askRoute, noNo)(runOf(e), "好？")).outcome).toBe("reply");
    // routeReplyAt null: reply never holds; done still can.
    expect((await checks(judge(scores({ reply: 1 })).askRoute, { ...SET, routeReplyAt: null })(runOf(e), "好？")).outcome).toBe("unsure_low");
    expect((await checks(judge(scores({ done: 0.9 })).askRoute, { ...SET, routeReplyAt: null })(runOf(e), "好。")).outcome).toBe("done");
  });
});

describe("D2: unsure when the judge cannot answer — and nothing asked while every threshold is null", () => {
  test("a failed or cut-off call → unsure_failed; a judge count refused → unsure_spent; a call that throws → unsure_failed; never yes", async () => {
    const { e } = await openThread("fail");
    expect(await checks(judge("failed").askRoute)(runOf(e), "好。")).toEqual({ outcome: "unsure_failed", consults: false });
    expect(await checks(judge("spent").askRoute)(runOf(e), "好。")).toEqual({ outcome: "unsure_spent", consults: false });
    expect(await checks(judge(new Error("boom")).askRoute)(runOf(e), "好。")).toEqual({ outcome: "unsure_failed", consults: false });
  });

  test("an answer that is not whole scores (missing, not a number, outside 0–1) is no answer: unsure_failed, consults no", async () => {
    const { e } = await openThread("malformed");
    const bad: unknown[] = [
      { reply: 0.9, owner: 0, done: 0, circles: 0 },
      { ...scores({ reply: 0.9, consults: 0.9 }), done: Number.NaN },
      { ...scores({ reply: 1.2, consults: 0.9 }) },
      { ...scores({ reply: 0.9, consults: -0.1 }) },
      { ...scores({ reply: 0.9 }), circles: "0" },
      null,
    ];
    for (const b of bad) {
      expect(await checks(judge(() => b as RouteScores).askRoute)(runOf(e), "好。"), JSON.stringify(b)).toEqual({ outcome: "unsure_failed", consults: false });
    }
  });

  test("every threshold null (an operator's): unsure_low and consults no, and the judge is not asked (nothing counted on A's day)", async () => {
    const { e } = await openThread("allnull");
    const j = judge(scores({ reply: 1, consults: 1 }));
    const none = { routeReplyAt: null, routeReplyNoAt: null, routeOwnerAt: null, routeDoneAt: null, routeCirclesAt: null, consultsAt: null };
    expect(await checks(j.askRoute, none)(runOf(e), "你周六有空吗？")).toEqual({ outcome: "unsure_low", consults: false });
    expect(j.shown).toEqual([]);
    // (I3's flip: the shipped configuration is no longer that — it carries J1's tuning half.)
    const shipped = app.deps.config.errands;
    expect([shipped.routeReplyAt, shipped.routeReplyNoAt, shipped.routeOwnerAt, shipped.routeDoneAt, shipped.routeCirclesAt, shipped.consultsAt]).toEqual([0.85, 0.7, 0.05, 0.3, 0.25, 0.85]);
    // consultsAt alone set: the judge is asked (J2's yes can still count).
    const c = judge(scores({ consults: 0.9 }));
    expect(await checks(c.askRoute, { ...none, consultsAt: 0.5 })(runOf(e), "我去问问主人。")).toEqual({ outcome: "unsure_low", consults: true });
    expect(c.shown).toHaveLength(1);
  });
});

// ---------- what the judge is shown (§2 J1: topic, previous ≤ 4, text; never notes or own-conversation text)

describe("§2 J1: the judge is shown the opening as displayed, the last ≤ 4 cleaned messages of this thread before the post, and the post", () => {
  test("Y's answer: counted on A's day; the opening is the topic, and (among the last four) a previous message too", async () => {
    const { e, a } = await openThread("first");
    const j = judge(scores({ reply: 0.9 }));
    await checks(j.askRoute)(runOf(e), "可以呀，周六走？");
    expect(j.shown).toEqual([{ ownerId: a, state: { topic: OPENING, previous: [withoutLinksAndCalls(OPENING).trim()], text: "可以呀，周六走？" } }]);
  });

  test("X's step: the last four readable messages, oldest first, cleaned — owners' too; fixed, system, empty and others' messages never", async () => {
    const { e, a, b } = await openThread("prev");
    const S = e.s!;
    await say(S, e.y, { text: "周六可以，你们想住哪里？" });
    await say(S, b, { text: "我周六上午有事，下午出发吧" });
    await say(S, e.x, { text: "好的，看看这个 https://example.com/hotel 怎么样 @小米" });
    await say(S, e.y, { text: "   " });
    await say(S, e.y, { text: "这是一条固定消息", fixed: true });
    await say(S, a, { event: "agents_halted", actorId: a }, "system");
    await say(S, e.y, { text: "那家不错，我们订两间？" });
    await say(S, a, { text: "订吧" });
    // In the own conversation of A and X: never shown.
    await say(e.own, a, { text: "我的私事：别告诉他们我生日" });
    const j = judge(scores({ reply: 0.9 }));
    await checks(j.askRoute)(runOf(e, "step", "initiator"), "好，我来订，周六下午见？");
    const expected = ["我周六上午有事，下午出发吧", "好的，看看这个 https://example.com/hotel 怎么样 @小米", "那家不错，我们订两间？", "订吧"].map((t) => withoutLinksAndCalls(t).trim());
    expect(j.shown).toEqual([{ ownerId: a, state: { topic: OPENING, previous: expected, text: "好，我来订，周六下午见？" } }]);
    expect(j.shown[0]!.state.previous.join("\n")).not.toContain("https://");
  });

  test("only this errand's thread: a later errand's opening in the same S starts another thread, never read as this one's", async () => {
    const { e } = await openThread("bounds");
    const S = e.s!;
    await say(S, e.y, { text: "第一件事的回答" });
    // (One live errand a pair: the other errand of S is written ended; its opening message still starts its own thread.)
    const later = await seedErrand(app, { a: { id: e.errand.ownerId } as never, x: e.x, y: e.y, state: "ended", opened: false });
    await db.query("update errands set conversation_id = $2 where id = $1", [later.errand.id, S]);
    await db.tx((t) => insertMessage(t, S, e.x, "text", { text: "另一件事" }, `errand:${later.errand.id}:opening`));
    await say(S, e.y, { text: "另一件事的回答" });
    const j = judge(scores({ reply: 0.9 }));
    await checks(j.askRoute)(runOf(e, "step", "initiator"), "好。");
    expect(j.shown[0]!.state.previous).toEqual([withoutLinksAndCalls(OPENING).trim(), "第一件事的回答"]);
  });

  test("an extension's post is routed too; the opening and reports are not (rejected: R3 never asks for them)", async () => {
    const { e } = await openThread("steps");
    const j = judge(scores({ done: 0.9 }));
    expect((await checks(j.askRoute)(runOf(e, "extension", "initiator"), "补充一点。")).outcome).toBe("done");
    await expect(checks(j.askRoute)(runOf(e, "opening", "initiator"), "你好")).rejects.toThrow(/not routed/);
    await expect(checks(j.askRoute)({ ...runOf(e, "report", "initiator"), report: "final" }, "总结")).rejects.toThrow(/not routed/);
  });

  test("an errand that is not open (or has no S) asks nothing: unsure_failed", async () => {
    const { e } = await openThread("gone");
    await db.query("update errands set state = 'ended', end_reason = 'withdrawn' where id = $1", [e.errand.id]);
    const j = judge(scores({ reply: 0.9 }));
    expect(await checks(j.askRoute)(runOf(e), "好。")).toEqual({ outcome: "unsure_failed", consults: false });
    expect(j.shown).toEqual([]);
  });
});

// ---------- the counters' change and D2's endings

describe("D2: what an outcome does to the counters, and when the thread ends", () => {
  test("a confident outcome resets unsure_run; unsure adds one; owner, consults yes or the tool add ONE consultation to the writer's side", () => {
    expect(routeCounters({ outcome: "reply", consults: false }, "target")).toEqual({ unsure: "reset" });
    expect(routeCounters({ outcome: "done", consults: false }, "initiator")).toEqual({ unsure: "reset" });
    expect(routeCounters({ outcome: "unsure_low", consults: false }, "target")).toEqual({ unsure: "add" });
    expect(routeCounters({ outcome: "unsure_spent", consults: false }, "target")).toEqual({ unsure: "add" });
    expect(routeCounters({ outcome: "owner", consults: false }, "target")).toEqual({ unsure: "reset", consults: { target: "add" }, consulting: "target" });
    expect(routeCounters({ outcome: "owner", consults: true }, "initiator", { consulted: true })).toEqual({ unsure: "reset", consults: { initiator: "add" }, consulting: "initiator" });
    expect(routeCounters({ outcome: "unsure_failed", consults: true }, "target")).toEqual({ unsure: "add", consults: { target: "add" }, consulting: "target" });
    expect(routeCounters({ outcome: "reply", consults: false }, "initiator", { consulted: true })).toEqual({ unsure: "reset", consults: { initiator: "add" }, consulting: "initiator" });
  });

  const counters = (unsureRun: number, initiatorConsults = 0, targetConsults = 0) => ({ unsureRun, initiatorConsults, targetConsults });
  const cfg = (routeGrace = 2) => configWith({ routeGrace });

  test("bounded continuation: with routeGrace 2 the fourth consecutive unsure post is the last (grace); the third is answered", () => {
    const unsure = { outcome: "unsure_low" as const, consults: false };
    expect(routeEnd(cfg(), unsure, counters(1))).toBeNull();
    expect(routeEnd(cfg(), unsure, counters(3))).toBeNull();
    expect(routeEnd(cfg(), unsure, counters(4))).toBe("grace");
    expect(routeEnd(cfg(0), unsure, counters(2))).toBe("grace");
    expect(routeEnd(cfg(0), unsure, counters(1))).toBeNull();
    expect(routeEnd(cfg(5), unsure, counters(6))).toBeNull();
    expect(routeEnd(cfg(5), unsure, counters(7))).toBe("grace");
  });

  test("two unanswered consultations on a side settle provisionally (consults), before any other ending; done and circles settle", () => {
    expect(CONSULTS_LIMIT).toBe(2);
    expect(routeEnd(cfg(), { outcome: "owner", consults: true }, counters(0, 0, 1))).toBeNull();
    expect(routeEnd(cfg(), { outcome: "owner", consults: true }, counters(0, 0, 2))).toBe("consults");
    expect(routeEnd(cfg(), { outcome: "reply", consults: false }, counters(0, 2, 0))).toBe("consults");
    expect(routeEnd(cfg(), { outcome: "unsure_low", consults: true }, counters(4, 2, 0))).toBe("consults");
    expect(routeEnd(cfg(), { outcome: "done", consults: true }, counters(0, 0, 2))).toBe("consults");
    expect(routeEnd(cfg(), { outcome: "done", consults: false }, counters(0, 1, 1))).toBeNull();
    expect(routeEnd(cfg(), { outcome: "done", consults: false }, counters(0))).toBe("settled");
    expect(routeEnd(cfg(), { outcome: "circles", consults: false }, counters(0))).toBe("settled");
    expect(routeEnd(cfg(), { outcome: "circles", consults: false }, counters(0, 0, 1))).toBeNull();
    expect(routeEnd(cfg(), { outcome: "circles", consults: true }, counters(0, 2, 0))).toBe("consults");
    expect(routeEnd(cfg(), { outcome: "reply", consults: false }, counters(0, 1, 1))).toBeNull();
  });
});

describe("errand_route: counts only", () => {
  test("{outcome, end?} — no text, no ids", () => {
    const { log, lines } = logs();
    logRoute(log, { outcome: "unsure_low", consults: false }, "grace");
    logRoute(log, { outcome: "reply", consults: true }, null);
    expect(lines).toEqual([
      { metric: "errand_route", outcome: "unsure_low", end: "grace" },
      { metric: "errand_route", outcome: "reply" },
    ]);
  });

  test("routeChecks itself logs nothing of the post, the thread or the judge's answer", async () => {
    const { e } = await openThread("logs");
    await say(e.s!, e.y, { text: "秘密的回答内容" });
    const { log, lines } = logs();
    await checks(judge(scores({ reply: 0.9 })).askRoute, SET, log)(runOf(e, "step", "initiator"), "要发出去的秘密文字");
    await checks(judge(new Error("秘密")).askRoute, SET, log)(runOf(e, "step", "initiator"), "要发出去的秘密文字");
    const all = JSON.stringify(lines);
    for (const s of ["秘密", OPENING, e.errand.id]) expect(all).not.toContain(s);
  });
});

// ---------- fix round 1 (the task review's findings)

/** A log that keeps every argument of every call, at any level. */
function allLogs(): { log: RouteDeps["log"]; calls: unknown[][] } {
  const calls: unknown[][] = [];
  const keep = (...args: unknown[]) => void calls.push(args);
  return { calls, log: { info: keep, error: keep, warn: keep, debug: keep, trace: keep, fatal: keep } as unknown as RouteDeps["log"] };
}

/** `db` with `then` run once, on another connection, right after the first statement that reads the errand's row has answered. */
function interleaved(then: () => Promise<void>): Db {
  let done = false;
  const hook = <T>(q: (...a: unknown[]) => Promise<T>) => async (...a: unknown[]): Promise<T> => {
    const r = await q(...a);
    if (!done && typeof a[0] === "string" && /from errands e where e\.id/.test(a[0])) {
      done = true;
      await then();
    }
    return r;
  };
  return {
    pool: db.pool,
    close: db.close,
    query: hook(db.query.bind(db) as never) as never,
    tx: (fn) => db.tx((t) => fn(new Proxy(t, { get: (o, k) => (k === "query" ? hook(o.query.bind(o) as never) : Reflect.get(o, k)) }))),
  };
}

/** A database that is down: every statement and transaction fails. */
const downDb = (): Db => ({
  pool: db.pool,
  close: db.close,
  query: (async () => {
    throw new Error("connection terminated");
  }) as never,
  tx: async () => {
    throw new Error("connection terminated");
  },
});

describe("fix round 1", () => {
  test("an extension's post resets unsure_run and X's unanswered consultations (D2), even when its routing is unsure", async () => {
    const { e } = await openThread("ext");
    await db.query("update errands set unsure_run = 3, initiator_consults = 1, next_side = 'initiator' where id = $1", [e.errand.id]);
    const route = await checks(judge("spent").askRoute)(runOf(e, "extension", "initiator"), "补充一点：主人说周日也行。");
    expect(route).toEqual({ outcome: "unsure_spent", consults: false });
    const change = routeCounters(route, "initiator", { step: "extension" });
    expect(change).toEqual({ unsure: "reset", consults: { initiator: "reset" } });
    // R3's handoff: the claim applies the change, and the counters routeEnd reads are the row's, read in the claim's transaction.
    const after = await db.tx(async (t) => {
      const before = (await readErrand(t, e.errand.id))!;
      const claimed = await claimTurn(t, { errandId: e.errand.id, side: "initiator", turn: before.initiatorTurns + 1, revision: before.revision, threadSeq: before.threadSeq, next: "target", idle: false, counters: change });
      expect(claimed).toBe(true);
      return (await readErrand(t, e.errand.id))!;
    });
    expect([after.unsureRun, after.initiatorConsults, after.targetConsults]).toEqual([0, 0, 0]);
    expect(routeEnd(configWith(), route, after)).toBeNull();
    // An ordinary step's unsure post adds one, as before.
    expect(routeCounters(route, "initiator", { step: "step" })).toEqual({ unsure: "add" });
    // An extension that consults A again: reset (one change cannot reset and add), X consulted now.
    expect(routeCounters({ outcome: "owner", consults: true }, "initiator", { step: "extension", consulted: true })).toEqual({ unsure: "reset", consults: { initiator: "reset" }, consulting: "initiator" });
  });

  test("R3's handoff: one consultation claimed is one on the row (no second count), and the second one ends the thread", async () => {
    const { e } = await openThread("handoff");
    const owner = { outcome: "owner" as const, consults: true };
    const claim = () =>
      db.tx(async (t) => {
        const before = (await readErrand(t, e.errand.id))!;
        expect(await claimTurn(t, { errandId: e.errand.id, side: "target", turn: before.targetTurns + 1, revision: before.revision, threadSeq: before.threadSeq, next: "initiator", idle: false, counters: routeCounters(owner, "target", { consulted: true }) })).toBe(true);
        return (await readErrand(t, e.errand.id))!;
      });
    const first = await claim();
    expect(first.targetConsults).toBe(1);
    expect(routeEnd(configWith(), owner, first)).toBeNull();
    await db.query("update errands set next_side = 'target' where id = $1", [e.errand.id]);
    expect(routeEnd(configWith(), owner, await claim())).toBe("consults");
  });

  test("the errand and its thread are read on one snapshot: an End and an owner's message after it are never shown to the judge", async () => {
    const { e, a } = await openThread("race");
    await say(e.s!, e.y, { text: "第一句回答" });
    const ended = interleaved(async () => {
      await db.query("update errands set state = 'ended', end_reason = 'withdrawn' where id = $1", [e.errand.id]);
      await say(e.s!, a, { text: "结束之后主人说的话" });
    });
    const j = judge(scores({ reply: 0.9 }));
    await createRouteChecks({ db: ended, config: configWith(SET), log: silent as never, askRoute: j.askRoute })(runOf(e, "step", "initiator"), "好。");
    expect(JSON.stringify(j.shown)).not.toContain("结束之后");
  });

  test("a read that fails is an unsure post (unsure_failed), never a rejection; with every threshold null nothing is read at all", async () => {
    const { e } = await openThread("down");
    const j = judge(scores({ reply: 0.9 }));
    expect(await createRouteChecks({ db: downDb(),config: configWith(SET), log: silent as never, askRoute: j.askRoute })(runOf(e), "好。")).toEqual({ outcome: "unsure_failed", consults: false });
    const none = { routeReplyAt: null, routeReplyNoAt: null, routeOwnerAt: null, routeDoneAt: null, routeCirclesAt: null, consultsAt: null };
    expect(await createRouteChecks({ db: downDb(),config: configWith(none), log: silent as never, askRoute: j.askRoute })(runOf(e), "好。")).toEqual({ outcome: "unsure_low", consults: false });
    expect(j.shown).toEqual([]);
  });

  test("circles: X repeating its opening after Y answered sees the opening among the previous messages", async () => {
    const { e } = await openThread("repeat");
    await say(e.s!, e.y, { text: "可以，周六走。" });
    const j = judge(scores({ circles: 0.9 }));
    await checks(j.askRoute)(runOf(e, "step", "initiator"), OPENING);
    expect(j.shown[0]!.state.previous).toEqual([OPENING, "可以，周六走。"].map((t) => withoutLinksAndCalls(t).trim()));
  });

  test("errand_route is {outcome, end?} exactly (§2): no consults field", () => {
    const { log, calls } = allLogs();
    logRoute(log, { outcome: "reply", consults: true }, null);
    logRoute(log, { outcome: "owner", consults: true }, "consults");
    expect(calls.map((c) => c[0])).toEqual([
      { metric: "errand_route", outcome: "reply" },
      { metric: "errand_route", outcome: "owner", end: "consults" },
    ]);
  });

  test("owner and done are read against their own thresholds (distinct values)", async () => {
    const { e } = await openThread("distinct");
    const D = { ...SET, routeOwnerAt: 0.55, routeDoneAt: 0.65, routeCirclesAt: 0.75 };
    const out = async (s: Partial<RouteScores>) => (await checks(judge(scores(s)).askRoute, D)(runOf(e), "好。")).outcome;
    expect(await out({ owner: 0.6 })).toBe("owner");
    expect(await out({ done: 0.6 })).toBe("unsure_low");
    expect(await out({ done: 0.65 })).toBe("done");
    expect(await out({ owner: 0.54 })).toBe("unsure_low");
    expect(await out({ circles: 0.7 })).toBe("unsure_low");
    expect(await out({ circles: 0.75 })).toBe("circles");
  });

  test("routeChecks emits no log entry at all, whatever the judge answers", async () => {
    const { e } = await openThread("nolog");
    await say(e.s!, e.y, { text: "秘密的回答内容" });
    const { log, calls } = allLogs();
    for (const a of [scores({ reply: 0.9, consults: 0.9 }), "failed" as const, "spent" as const, new Error("秘密")]) {
      await checks(judge(a).askRoute, SET, log)(runOf(e, "step", "initiator"), "要发出去的秘密文字");
    }
    await createRouteChecks({ db: downDb(),config: configWith(SET), log, askRoute: judge(scores({})).askRoute })(runOf(e), "秘密");
    expect(calls).toEqual([]);
  });
});

// ---------- wired in service.ts

// I3's flip: with no `askRoute` given the service builds J1's `createAskRoute` over its own judge (was: a double that never answers).
describe("service.ts: `routeChecks` is built, over the `askRoute` given, else J1's over the service's judge", () => {
  test("with no askRoute and no judge configured: thresholds set (and as shipped) → unsure_failed; every threshold null → unsure_low", async () => {
    const { e } = await openThread("wired");
    const set = createErrands({ db, config: configWith(SET), log: silent as never, judge: null });
    expect(await set.routeChecks(runOf(e), "好？")).toEqual({ outcome: "unsure_failed", consults: false });
    const shipped = createErrands({ db, config: app.deps.config, log: silent as never, judge: null });
    expect(await shipped.routeChecks(runOf(e), "好？")).toEqual({ outcome: "unsure_failed", consults: false });
    const none = { routeReplyAt: null, routeReplyNoAt: null, routeOwnerAt: null, routeDoneAt: null, routeCirclesAt: null, consultsAt: null };
    const closed = createErrands({ db, config: configWith(none), log: silent as never, judge: null });
    expect(await closed.routeChecks(runOf(e), "好？")).toEqual({ outcome: "unsure_low", consults: false });
  });

  test("with askRoute given: it decides", async () => {
    const { e } = await openThread("wired2");
    const j = judge(scores({ owner: 0.9, consults: 0.9 }));
    const errands = createErrands({ db, config: configWith(SET), log: silent as never, judge: null, askRoute: j.askRoute });
    expect(await errands.routeChecks(runOf(e), "我去问问主人。")).toEqual({ outcome: "owner", consults: true });
  });
});
