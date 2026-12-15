import pg from "pg";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ASK_AGENT } from "../src/agents/tools/ask.ts";
import type { Config } from "../src/config.ts";
import { INTENT_QUESTION } from "../src/errands/judge.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent } from "./helpers/agents.ts";
import { CLAMPED, M1_ERRANDS, seedErrand } from "./helpers/errands.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge, type ScriptedAnswers } from "./helpers/judge.ts";
import { grant, METER_ENV } from "./helpers/metering.ts";
import { scriptedGateway } from "./helpers/models.ts";

/**
 * Errands, integration part 2, I1c (plan "Integration"): money and the switch matrix of milestone 1, both lanes real.
 *  - Who pays: the opening and X's report are A's (lane `own`); Y's answer is B's (lane `others`, its caller A); each run that made a call
 *    is settled exactly once (one `usage_records` row), whatever ended the thread; the errand's judge calls are in both counts (the site's
 *    `judge_usage` and errands' own `errand_judge_usage`).
 *  - The switches: `ERRANDS.enabled` off, `SOCIAL.enabled` off, `onlyOwners` without the owner — the Agent is not offered `ask_agent` and
 *    nothing of an errand is made; `crossOwner` off — another owner's Agent is never the recipient (`not_named`).
 *  - 105 observed threads: an owner observing 105 errand threads (S) syncs them all with one access statement (`socialCanSendMany`) and a
 *    fixed number of errand statements, however many there are.
 * (With `ERRANDS` unset the whole suite is green: the full-suite run of the integration report.)
 */
const JUDGE = { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 2000, dailyLimit: 100_000 };
// (I3's flip: milestone 1's money — the opening, Y's one answer, X's final — pinned to the clamp with milestone 1's numbers.)
const ERRANDS = { enabled: true, crossOwner: true, holdSeconds: 0, sweepMs: 3_600_000, intentAt: 0.5, useAt: 0.5, typedAt: 0.5, namedAt: 0.5, relatedAt: 0.5, revealsAt: 0.5, ...M1_ERRANDS };
const gateway = scriptedGateway();
const judge = scriptedJudge();
const { app, db } = useApp({
  ...hermetic({ ...METER_ENV, ERRANDS: JSON.stringify(ERRANDS) }, { social: { enabled: true }, judge: JUDGE }),
  models: gateway,
  judge,
  agentWorker: false,
  tools: true,
  errandsBuilt: CLAMPED,
});

const PAID = { source: "site", id: "meter_paid" } as const;
const intentYes = (): ScriptedAnswers => ({ intent: Object.fromEntries(Object.keys(INTENT_QUESTION.options).map((o) => [o, o === "ask_contact" ? 0.9 : o === "mention" ? 0.1 : 0])) });
function answers(state: string, questions: readonly { key: string }[]): ScriptedAnswers {
  if (!state.startsWith("{")) return {};
  const parsed = JSON.parse(state) as Record<string, unknown>;
  if ("said" in parsed) return intentYes();
  return Object.fromEntries(questions.map((q) => [q.key, q.key.startsWith("reveals_") ? 0.05 : 0.1]));
}

let txn = 0;
const say = async (who: Actor, conv: string, text: string) => {
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `money${++txn}` });
  if (sent.status !== 201) throw new Error(`say: ${sent.status}`);
};
async function runAll(): Promise<number> {
  let n = 0;
  for (;;) {
    await app.deps.errands.idle();
    if (!(await app.agentWorker.runOnce())) {
      await new Promise((done) => setTimeout(done, 50));
      await app.deps.errands.idle();
      if (!(await app.agentWorker.runOnce())) return n;
    }
    n++;
  }
}

let a: Actor;
let b: Actor;
let x: { id: string; own: string };
let y: { id: string; own: string };
beforeEach(async () => {
  gateway.calls.splice(0);
  judge.calls.splice(0);
  judge.answer(answers);
  a = await signUp(app, "mona");
  b = await signUp(app, "monb");
  await befriend(app, a, b);
  await grant(db, a.id, 50_000_000n);
  await grant(db, b.id, 50_000_000n);
  const xs = await mustCreateAgent(app, a, { handle: "mx", name: "小记", model: PAID, persona: "我是小记。" });
  const ys = await mustCreateAgent(app, b, { handle: "my", name: "阿默", model: PAID, persona: "我是阿默。" });
  x = { id: xs.id as string, own: xs.conversationId as string };
  y = { id: ys.id as string, own: ys.conversationId as string };
  await db.query("update agents set contact_policy = 'contacts' where principal_id = $1", [y.id]);
  await db.query("update principals set name_changed_at = now() - interval '30 days'");
});

describe("who pays", () => {
  it("the opening and X's report are A's (own); Y's answer is B's (others, called by A); every run that called is settled once; judge calls in both counts", async () => {
    const before = Number((await db.query<{ n: string }>("select coalesce(sum(calls), 0) as n from judge_usage")).rows[0]!.n);
    await say(a, x.own, `去问问 @${b.handle}.my 周六有没有空`);
    gateway.callTools([{ name: ASK_AGENT, input: {} }]).reply("好，我去问。");
    gateway.reply("阿默你好，我主人想问小林周六有没有空。");
    gateway.reply("周六有空。");
    gateway.reply("阿默说周六有空。");
    expect(await runAll()).toBe(4);
    const e = (await db.query<{ id: string; state: string }>("select id, state from errands where initiator_id = $1", [x.id])).rows[0]!;
    expect(e.state).toBe("done");
    const runs = (
      await db.query<{ step: string; owner_id: string; caller_id: string; lane: string; settled: number }>(
        `select r.errand_step as step, r.owner_id, r.caller_id, r.lane, (select count(*)::int from usage_records u where u.run_id = r.id) as settled
           from agent_runs r where r.errand_id = $1 order by r.created_at`,
        [e.id],
      )
    ).rows;
    expect(runs).toEqual([
      { step: "opening", owner_id: a.id, caller_id: a.id, lane: "own", settled: 1 },
      { step: "answer", owner_id: b.id, caller_id: a.id, lane: "others", settled: 1 },
      { step: "report", owner_id: a.id, caller_id: a.id, lane: "own", settled: 1 },
    ]);
    // The asking reply itself is an ordinary reply of A's, settled once.
    expect((await db.query("select 1 from usage_records u join agent_runs r on r.id = u.run_id where r.conversation_id = $1 and r.errand_id is null", [x.own])).rowCount).toBe(1);
    // The errand's judge calls: in the site's count and in errands' own, the same number.
    const site = Number((await db.query<{ n: string }>("select coalesce(sum(calls), 0) as n from judge_usage")).rows[0]!.n) - before;
    const errands = Number((await db.query<{ n: string }>("select coalesce(sum(calls), 0) as n from errand_judge_usage where owner_id = $1", [a.id])).rows[0]!.n);
    expect(errands).toBeGreaterThan(0);
    // (One more in the site's count alone: the asking reply, an ordinary reply that ended in words, was asked once whether it
    // announced something it did not do — docs/design/2026-12-15-said-it-would.md.)
    expect(site).toBe(errands + 1);
  });

  it("a thread ended while Y's answer runs: Y's call is still settled once, on B's side", async () => {
    await say(a, x.own, `去问问 @${b.handle}.my 周六有没有空`);
    gateway.callTools([{ name: ASK_AGENT, input: {} }]).reply("好，我去问。");
    gateway.reply("阿默你好，我主人想问周六有没有空。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    await app.deps.errands.idle();
    expect(await app.agentWorker.runOnce()).toBe(true);
    await app.deps.errands.idle();
    await new Promise((done) => setTimeout(done, 50));
    await app.deps.errands.idle();
    const e = (await db.query<{ id: string; state: string }>("select id, state from errands where initiator_id = $1", [x.id])).rows[0]!;
    expect(e.state).toBe("open");
    // B ends the thread while Y's answer is being written: the answer's post is refused, its call settled once.
    const hold = gateway.hangAfter("周六");
    const running = app.agentWorker.runOnce();
    await hold.reached;
    expect((await api(app, b, "POST", `/api/errands/${e.id}/end`, {})).status).toBe(200);
    hold.release("有空。");
    expect(await running).toBe(true);
    await app.deps.errands.idle();
    const answer = (await db.query<{ owner_id: string; settled: number }>("select r.owner_id, (select count(*)::int from usage_records u where u.run_id = r.id) as settled from agent_runs r where r.errand_id = $1 and r.errand_step = 'answer'", [e.id])).rows;
    expect(answer).toEqual([{ owner_id: b.id, settled: 1 }]);
    expect((await db.query("select state from errands where id = $1", [e.id])).rows[0]).toEqual({ state: "ended" });
  });
});

describe("the switch matrix", () => {
  const offered = async (config: Partial<Config["errands"]>, social = true): Promise<boolean> => {
    const was = { errands: app.deps.config.errands, social: app.deps.config.social };
    Object.assign(app.deps.config, { errands: { ...was.errands, ...config }, social: { ...was.social, enabled: social } });
    try {
      await say(a, x.own, `去问问 @${b.handle}.my 周六有没有空`);
      gateway.reply("好。");
      expect(await app.agentWorker.runOnce()).toBe(true);
      return gateway.calls.at(-1)!.tools?.some((t) => t.name === ASK_AGENT) ?? false;
    } finally {
      Object.assign(app.deps.config, was);
    }
  };

  it("ERRANDS off, SOCIAL off, onlyOwners without the owner: ask_agent is not offered and no errand is made; on: offered", async () => {
    expect(await offered({ enabled: false })).toBe(false);
    expect(await offered({}, false)).toBe(false);
    expect(await offered({ onlyOwners: [b.id] })).toBe(false);
    expect((await db.query("select 1 from errands")).rowCount).toBe(0);
    expect(await offered({})).toBe(true);
  });

  it("crossOwner off: another owner's Agent is never the recipient (not_named), nothing is made", async () => {
    const was = app.deps.config.errands;
    Object.assign(app.deps.config, { errands: { ...was, crossOwner: false } });
    try {
      await say(a, x.own, `去问问 @${b.handle}.my 周六有没有空`);
      gateway.callTools([{ name: ASK_AGENT, input: {} }]).reply("没找到。");
      expect(await app.agentWorker.runOnce()).toBe(true);
      const results = (gateway.calls.at(-1)!.steps ?? []).flatMap((s) => s.results.filter((r) => r.name === ASK_AGENT).map((r) => r.output as { state: string }));
      expect(results.map((r) => r.state)).toEqual(["not_named"]);
      expect((await db.query("select 1 from errands")).rowCount).toBe(0);
    } finally {
      Object.assign(app.deps.config, { errands: was });
    }
  });
});

describe("105 observed errand threads", () => {
  it("an owner observing 105 threads syncs them all: one access statement, and a fixed number of errand statements", async () => {
    const xs: string[] = [];
    const ys: string[] = [];
    for (let i = 0; i < 12; i++) xs.push((await mustCreateAgent(app, a, { handle: `tx${i}`, name: `X${i}`, model: PAID })).id as string);
    for (let i = 0; i < 9; i++) ys.push((await mustCreateAgent(app, b, { handle: `ty${i}`, name: `Y${i}`, model: PAID })).id as string);
    for (let i = 0; i < 105; i++) await seedErrand(app, { a, b, x: xs[i % 12]!, y: ys[Math.floor(i / 12)]!, state: i % 2 === 0 ? "open" : "done" });
    const spy = vi.spyOn(pg.Client.prototype, "query") as unknown as { mock: { calls: unknown[][] }; mockRestore(): void };
    let res: { json: { conversations: Array<{ errand?: unknown }> } };
    let access = 0;
    let errandStatements = 0;
    try {
      res = await api(app, a, "GET", "/api/sync");
      const sqls = spy.mock.calls.map((c) => c[0]).filter((s): s is string => typeof s === "string");
      access = sqls.filter((s) => s.includes("access_bars")).length;
      errandStatements = sqls.filter((s) => /\berrands\b/.test(s)).length;
    } finally {
      spy.mockRestore();
    }
    expect(res.json.conversations.filter((c) => c.errand !== undefined)).toHaveLength(105);
    expect(access).toBe(1);
    // A fixed number, however many threads (measured: the S fields and the own conversations' `errands`, one statement each at most).
    expect(errandStatements).toBeLessThanOrEqual(3);
  });
});
