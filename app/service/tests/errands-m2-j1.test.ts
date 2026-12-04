import type { FastifyBaseLogger } from "fastify";
import { beforeEach, describe, expect, test } from "vitest";
import { siteDay } from "../src/accounts/store.ts";
import type { Config } from "../src/config.ts";
import { askRoute, CONSULTS, ROUTE, ROUTE_QUESTION, type ErrandJudgeDeps } from "../src/errands/judge.ts";
import { createAskRoute, createRouteChecks } from "../src/errands/route.ts";
import { createErrands } from "../src/errands/service.ts";
import { withoutLinksAndCalls } from "../src/errands/text.ts";
import type { RunErrand, Side } from "../src/errands/types.ts";
import { JudgeError } from "../src/judge/client.ts";
import { insertMessage } from "../src/messages/model.ts";
import { signUp } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { seedErrand, type SeededErrand } from "./helpers/errands.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";

/**
 * Errands milestone 2, J1 (docs/design/2026-12-01-errands-m2-plan.md, the task table's row J1; §2 J1 and J2): `askRoute`
 * over the site judge — ONE call per post, in the production form: the state `{topic, previous, text}` (the opening as
 * displayed, the last ≤ 4 cleaned messages, the post), the ROUTE choice question (the four classes of `next`) and the
 * CONSULTS noul question; counted on A's day before it is sent; the five scores read whole or not at all; `spent` when a
 * judge count refused it, `failed` otherwise; and the routing of a post through `routeChecks` with it — unsure while every
 * threshold is null (as shipped, nothing asked), D2's outcomes with thresholds set. The judge is scripted.
 */
const JUDGE = {
  model: "jev-1",
  channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }],
  timeoutMs: 500,
  dailyLimit: 10_000,
};
const PER_OWNER_DAY = 3;
const judge = scriptedJudge();
const hermeticConfig = hermetic({ ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true, judgePerOwnerDay: PER_OWNER_DAY }) }, { social: { enabled: true } });
const { app, db } = useApp({ env: hermeticConfig.env, config: { ...hermeticConfig.config, judge: JUDGE }, judge, agentWorker: false });

const lines: Array<Record<string, unknown>> = [];
const log = { info: (o: Record<string, unknown>) => void lines.push(o), debug: () => {} } as unknown as FastifyBaseLogger;
let owner = "";
let names = 0;

const config = (errands: Partial<Config["errands"]> = {}): Config => ({
  ...app.deps.config,
  judge: JUDGE,
  errands: { ...app.deps.config.errands, enabled: true, crossOwner: true, judgePerOwnerDay: PER_OWNER_DAY, ...errands },
});
const deps = (c: Config = config(), j: ErrandJudgeDeps["judge"] = judge): ErrandJudgeDeps => ({ db, judge: j, config: c, log });
const today = () => siteDay(new Date(), app.deps.config.siteTimezone);
const errandCalls = async (id = owner) =>
  (await db.query<{ n: number }>("select coalesce(sum(calls), 0)::int as n from errand_judge_usage where owner_id = $1", [id])).rows[0]!.n;
const siteCalls = async () => (await db.query<{ n: number }>("select coalesce(sum(calls), 0)::int as n from judge_usage")).rows[0]!.n;
const seedSite = (n: number) => db.query("insert into judge_usage (day, calls) values ($1::date, $2) on conflict (day) do update set calls = excluded.calls", [today(), n]);
const seedErrands = (id: string, n: number) =>
  db.query("insert into errand_judge_usage (owner_id, day, calls) values ($1, $2::date, $3) on conflict (owner_id, day) do update set calls = excluded.calls", [id, today(), n]);
const refused = () => lines.filter((l) => l.metric === "errand_judge_refused");

const TOPIC = "你好，我主人小林想约你主人美咲周六吃饭，想问问你们这边有没有空。";
const STATE = { topic: TOPIC, previous: ["我们这边周六有空，你们想吃什么？", "火锅可以吗？"], text: "可以，就吃火锅吧。" };
/** A whole answer to ROUTE: each class its probability, `consults` its own. */
const next = (p: Partial<Record<"circles" | "reply" | "owner" | "done", number>> & { consults?: number } = {}) => {
  const { consults = 0, ...rest } = p;
  const classes = { circles: 0, reply: 0, owner: 0, done: 0, ...rest };
  return { next: classes, consults };
};

beforeEach(async () => {
  judge.calls.splice(0);
  judge.answer(() => ({}));
  lines.splice(0);
  owner = (await signUp(app, `routeowner${++names}`)).id;
});

describe("J1: askRoute — one call per post, in the production form", () => {
  test("the state is {topic, previous, text}; ONE choice question (the four classes of next) and ONE noul (consults); the scores are the answer", async () => {
    judge.answer(() => next({ reply: 0.7, owner: 0.1, done: 0.15, circles: 0.05, consults: 0.2 }));
    const scores = await createAskRoute(deps())(owner, STATE);
    expect(scores).toEqual({ reply: 0.7, owner: 0.1, done: 0.15, circles: 0.05, consults: 0.2 });
    expect(judge.calls).toHaveLength(1);
    expect(judge.calls[0]!.state).toBe(JSON.stringify({ topic: TOPIC, previous: STATE.previous, text: STATE.text }));
    expect(judge.calls[0]!.questions).toEqual([
      { key: "next", type: "choice", instructions: ROUTE, options: ROUTE_QUESTION.options },
      { key: "consults", type: "noul", instructions: CONSULTS },
    ]);
    // The four classes of §2 J1, in the label procedure's order.
    expect(Object.keys(ROUTE_QUESTION.options)).toEqual(["circles", "reply", "owner", "done"]);
    for (const text of [ROUTE, CONSULTS, ...Object.values(ROUTE_QUESTION.options)]) expect(text.length).toBeGreaterThan(20);
  });

  test("counted on the owner's day and the site's before it is sent", async () => {
    judge.answer(() => next({ done: 1, consults: 0 }));
    const ask = createAskRoute(deps());
    expect(await errandCalls()).toBe(0);
    await ask(owner, STATE);
    expect(await errandCalls()).toBe(1);
    expect(await siteCalls()).toBe(1);
    // Two posts, two calls, two counts: no batching, no second call for `consults`.
    await ask(owner, { ...STATE, text: "那就这么定了，周六见。" });
    expect(judge.calls).toHaveLength(2);
    expect(await errandCalls()).toBe(2);
    expect(await siteCalls()).toBe(2);
    expect(refused()).toEqual([]);
  });

  test("a cut-off or malformed answer is no answer: failed — never a zero, never a part", async () => {
    const bad: Array<[string, () => Record<string, number | Record<string, number>>]> = [
      ["no answer at all", () => ({})],
      ["no next", () => ({ consults: 0.9 })],
      ["no consults", () => ({ next: { circles: 0.1, reply: 0.6, owner: 0.2, done: 0.1 } })],
      ["an option left out", () => ({ next: { reply: 0.6, owner: 0.2, done: 0.1 }, consults: 0.9 })],
      ["the four far from 1", () => ({ next: { circles: 0.1, reply: 0.3, owner: 0.1, done: 0.1 }, consults: 0.9 })],
      ["a noul for next", () => ({ next: 0.9, consults: 0.9 })],
      ["a probability out of range", () => ({ next: { circles: 0.1, reply: 1.2, owner: 0, done: 0 }, consults: 0.9 })],
      ["consults out of range", () => ({ next: { circles: 0.1, reply: 0.6, owner: 0.2, done: 0.1 }, consults: 1.5 })],
    ];
    // The owner's day is raised here: every one of these calls is sent and counted.
    const ask = createAskRoute(deps(config({ judgePerOwnerDay: 50 })));
    for (const [name, answer] of bad) {
      judge.answer(answer);
      expect(await ask(owner, STATE), name).toBe("failed");
    }
    // Every one was sent and counted; a whole one after them answers again.
    expect(await errandCalls()).toBe(bad.length);
    judge.answer(() => next({ owner: 1, consults: 1 }));
    expect(await ask(owner, STATE)).toEqual({ circles: 0, reply: 0, owner: 1, done: 0, consults: 1 });
  });

  test("a failed call is failed; no judge at all is failed, nothing counted", async () => {
    judge.answer(() => new JudgeError("timeout"));
    expect(await createAskRoute(deps())(owner, STATE)).toBe("failed");
    expect(await errandCalls()).toBe(1);
    lines.splice(0);
    expect(await createAskRoute(deps(config(), null))(owner, STATE)).toBe("failed");
    expect(await errandCalls()).toBe(1);
    expect(await siteCalls()).toBe(1);
    expect(judge.calls).toHaveLength(1);
    expect(refused()).toEqual([{ metric: "errand_judge_refused", which: "route", reason: "no_judge" }]);
  });

  test("a judge count used up is spent: nothing sent, nothing counted, and the refusal is logged as codes only", async () => {
    // The owner's day 5 000 and errands' share 0.2 of the site's 10 000 (= 2 000), so that each of the three counts can be used up on its own.
    const ask = createAskRoute(deps(config({ judgePerOwnerDay: 5000, judgeShare: 0.2 })));
    // The owner's day.
    await seedErrands(owner, 5000);
    expect(await ask(owner, STATE)).toBe("spent");
    // Errands' share of the site's day: this owner's own count is under its day, errands' total (5 000 + 2 000 + 1) is over the share.
    const other = (await signUp(app, `routeother${names}`)).id;
    await seedErrands(other, 2000);
    expect(await ask(other, STATE)).toBe("spent");
    // The site's limit itself: with errands' share out of the way (1 × 10 000), the site's day is used up.
    await seedSite(10_000);
    const third = (await signUp(app, `routethird${names}`)).id;
    expect(await createAskRoute(deps(config({ judgePerOwnerDay: 5000, judgeShare: 1 })))(third, STATE)).toBe("spent");
    expect(judge.calls).toEqual([]);
    expect(await siteCalls()).toBe(10_000);
    expect(refused().map((l) => [l.which, l.reason])).toEqual([
      ["route", "owner"],
      ["route", "share"],
      ["route", "site"],
    ]);
    const logged = JSON.stringify(lines);
    for (const text of [TOPIC, STATE.previous[0]!, STATE.previous[1]!, STATE.text]) expect(logged).not.toContain(text);
  });

  test("the same judge call is judge.ts's own `askRoute` (what route.ts's seam is made of)", async () => {
    judge.answer(() => next({ circles: 1 }));
    expect(await askRoute(deps(), owner, STATE)).toEqual({ circles: 1, reply: 0, owner: 0, done: 0, consults: 0 });
    expect(judge.calls).toHaveLength(1);
  });
});

// ---------- the routing of a post through routeChecks, over the real askRoute

const SET = { routeReplyAt: 0.6, routeReplyNoAt: 0.3, routeOwnerAt: 0.6, routeDoneAt: 0.6, routeCirclesAt: 0.6, consultsAt: 0.5 } as const;
const OPENING = "你好，我主人想约你主人周末去杭州玩两天。";

/** An open cross-owner errand of A's X toward B's Y, its opening posted in S. */
async function openThread(tag: string): Promise<{ e: SeededErrand; a: string; b: string }> {
  const a = await signUp(app, `rt_j1_a_${tag}`);
  const b = await signUp(app, `rt_j1_b_${tag}`);
  const e = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
  await db.query("update errands set opening_text = $2, notes_revision = 0 where id = $1", [e.errand.id, OPENING]);
  await db.tx((t) => insertMessage(t, e.s!, e.x, "text", { text: OPENING }, `errand:${e.errand.id}:opening`));
  return { e, a: a.id, b: b.id };
}
const say = (S: string, from: string, text: string) => db.tx((t) => insertMessage(t, S, from, "text", { text } as never, null));
const runOf = (e: SeededErrand, step: RunErrand["step"] = "answer", side: Side = "target"): RunErrand => ({
  errandId: e.errand.id,
  step,
  report: null,
  side,
  turn: 1,
  revision: 0,
  threadSeq: null,
});
const checks = (over: Partial<Config["errands"]> = SET, j: ErrandJudgeDeps["judge"] = judge) => {
  const c = config(over);
  const askRoute = createAskRoute(deps(c, j));
  return createRouteChecks({ db, config: c, log, askRoute });
};

describe("D2 over the real askRoute: the routing of a post", () => {
  test("as shipped (every threshold null): unsure_low, and the judge is not asked — nothing counted", async () => {
    const { e } = await openThread("shipped");
    const shipped = app.deps.config.errands;
    expect([shipped.routeReplyAt, shipped.routeReplyNoAt, shipped.routeOwnerAt, shipped.routeDoneAt, shipped.routeCirclesAt, shipped.consultsAt]).toEqual([null, null, null, null, null, null]);
    judge.answer(() => next({ reply: 1, consults: 1 }));
    expect(await checks({ routeReplyAt: null, routeReplyNoAt: null, routeOwnerAt: null, routeDoneAt: null, routeCirclesAt: null, consultsAt: null })(runOf(e), "你们周六有空吗？")).toEqual({ outcome: "unsure_low", consults: false });
    expect(judge.calls).toEqual([]);
    expect(await errandCalls(e.errand.ownerId)).toBe(0);
  });

  test("thresholds set: the outcome is the first rule that holds, consults on its own; each routed post is one counted call", async () => {
    const { e } = await openThread("rules");
    // The owner's day is raised here: every routed post below is one counted call.
    const route = checks({ ...SET, judgePerOwnerDay: 50 });
    const cases: Array<[Partial<Record<"circles" | "reply" | "owner" | "done", number>>, number, { outcome: string; consults: boolean }]> = [
      [{ reply: 0.9 }, 0.1, { outcome: "reply", consults: false }],
      [{ reply: 0.4, owner: 0.4, done: 0.1, circles: 0.1 }, 0.1, { outcome: "unsure_low", consults: false }],
      // An `owner` outcome with a low `consults` score: the outcome consults (D2's counters), J2's `consults` is its own score.
      [{ owner: 0.8, reply: 0.1, done: 0.05, circles: 0.05 }, 0.1, { outcome: "owner", consults: false }],
      [{ owner: 0.8, reply: 0.1, done: 0.05, circles: 0.05 }, 0.9, { outcome: "owner", consults: true }],
      [{ done: 0.8, reply: 0.1, owner: 0.05, circles: 0.05 }, 0.1, { outcome: "done", consults: false }],
      [{ circles: 0.8, reply: 0.1, owner: 0.05, done: 0.05 }, 0.1, { outcome: "circles", consults: false }],
      // A question asked while the writer says it will ask its owner: reply, and consults yes.
      [{ reply: 0.9, owner: 0.05, done: 0.03, circles: 0.02 }, 0.8, { outcome: "reply", consults: true }],
    ];
    for (const [p, consults, want] of cases) {
      judge.answer(() => next({ ...p, consults }));
      expect(await route(runOf(e), "这条消息"), JSON.stringify(p)).toEqual(want);
    }
    expect(judge.calls).toHaveLength(cases.length);
    expect(await errandCalls(e.errand.ownerId)).toBe(cases.length);
    // The judge saw the opening as displayed, the thread's messages before the post, and the post — nothing else.
    expect(judge.calls[0]!.state).toBe(JSON.stringify({ topic: OPENING, previous: [withoutLinksAndCalls(OPENING).trim()], text: "这条消息" }));
  });

  test("the judge spent → unsure_spent; the judge failed or cut off → unsure_failed; consults is never yes without an answer", async () => {
    const { e } = await openThread("spent");
    const route = checks();
    await seedErrands(e.errand.ownerId, PER_OWNER_DAY);
    judge.answer(() => next({ reply: 1, consults: 1 }));
    expect(await route(runOf(e), "你们周六有空吗？")).toEqual({ outcome: "unsure_spent", consults: false });
    expect(judge.calls).toEqual([]);
    await seedErrands(e.errand.ownerId, 0);
    judge.answer(() => new JudgeError("network"));
    expect(await route(runOf(e), "你们周六有空吗？")).toEqual({ outcome: "unsure_failed", consults: false });
    judge.answer(() => ({ next: { reply: 0.9, owner: 0.05, done: 0.03 }, consults: 1 }));
    expect(await route(runOf(e), "你们周六有空吗？")).toEqual({ outcome: "unsure_failed", consults: false });
    expect(await errandCalls(e.errand.ownerId)).toBe(2);
  });

  test("what is logged holds codes and counts only — never the topic, a message or the post", async () => {
    const { e } = await openThread("logs");
    await say(e.s!, e.y, "我们周六有空，想去西湖边走走。");
    const texts = [OPENING, "我们周六有空，想去西湖边走走。", "那我们周六上午九点出发，你们方便吗？"];
    judge.answer(() => next({ reply: 0.9, owner: 0.05, done: 0.03, circles: 0.02, consults: 0.1 }));
    await checks()(runOf(e), texts[2]!);
    expect(judge.calls).toHaveLength(1);
    expect(lines.filter((l) => l.metric === "errand_route")).toEqual([]);
    const logged = JSON.stringify(lines);
    for (const text of texts) expect(logged).not.toContain(text);
  });

  // The wiring is not J1's file (service.ts is S1's, app.ts the controller's): as `createErrands` is called today — no
  // `askRoute` — a routed post with thresholds set never reaches the judge, whatever the judge would say. Kept as
  // `test.fails` (it fails now, and says so when the wiring lands): the written need of the fix round is `service.ts:132`,
  // `deps.askRoute ?? createAskRoute({ db, judge, config, log })`.
  test.fails("as wired today (no `askRoute` passed to `createErrands`): a post with thresholds set is `unsure_failed` and the judge is not asked", async () => {
    const { e } = await openThread("wired");
    const wired = createErrands({ db, config: config({ ...SET, judgePerOwnerDay: 50 }), log, judge });
    judge.answer(() => next({ reply: 0.9, owner: 0.05, done: 0.03, circles: 0.02, consults: 0.1 }));
    expect(await wired.routeChecks(runOf(e), "你们周六有空吗？")).toEqual({ outcome: "reply", consults: false });
    expect(judge.calls).toHaveLength(1);
  });
});
