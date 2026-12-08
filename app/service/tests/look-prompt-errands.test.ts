import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LOOK_AFTER, LOOK_BEFORE, LOOK_NO_TEXT } from "../src/agents/runtime/prompt.ts";
import { ASK_AGENT } from "../src/agents/tools/ask.ts";
import { lockConversation } from "../src/conversations/store.ts";
import { BUILT, queueClamp } from "../src/errands/basis.ts";
import { CONTINUES_QUESTION, INTENT_QUESTION, NAMED_QUESTION, ROUTE_QUESTION } from "../src/errands/judge.ts";
import { takeOwed } from "../src/errands/store.ts";
import { insertMessage } from "../src/messages/model.ts";
import type { ModelCall } from "../src/models/gateway.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { hermetic } from "./errands-b-config.ts";
import { pinToPerson, seedErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge, type ScriptedAnswers } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";

pinToPerson();

/**
 * The Agent's look, task L3: never in any errand run — the opening, a step, Y's answer, a supplement (extension), an interim or final report,
 * Y's end report — to an Agent or to a person; read at the outbound request of each, the run's kind read from its row (`errand_step`,
 * `errand_report`). The owner's own reply that asks (`ask_agent` offered) is its owner's chat: included. Both Agents have a look. Walks
 * modelled on errands-int-defaults-walk.test.ts (an Agent) and errands-p4-person.test.ts (a person); synthetic data.
 */
const JUDGE = { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 2000, dailyLimit: 100_000 };
const MINE = "LOOK-X 银色短发，左眼下一颗泪痣，深蓝色风衣。";
const THEIRS = "LOOK-Y 红色双马尾，黄色雨衣，圆框眼镜。";
const gateway = scriptedGateway();
const judge = scriptedJudge();
const { app, db } = useApp({
  ...hermetic({ ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true, holdSeconds: 0, intentAt: 0.5, sweepMs: 3_600_000 }) }, { social: { enabled: true }, judge: JUDGE }),
  models: gateway,
  judge,
  agentWorker: false,
  tools: true,
});

/** What the route judge reads the next post as. */
let route: keyof typeof ROUTE_QUESTION.options = "done";
const choice = (options: Record<string, string>, top: string, p: number): Record<string, number> => {
  const keys = Object.keys(options);
  return Object.fromEntries(keys.map((k) => [k, k === top ? p : (1 - p) / (keys.length - 1)]));
};
function answers(_state: string, questions: readonly { key: string; type: string }[]): ScriptedAnswers {
  const out: ScriptedAnswers = {};
  for (const q of questions) {
    if (q.key === "intent") out.intent = choice(INTENT_QUESTION.options, "ask_contact", 0.9);
    else if (q.key === "note") out.note = choice(NAMED_QUESTION.options, "unrelated", 0.9);
    else if (q.key === "next") out.next = choice(ROUTE_QUESTION.options, route, 0.9);
    else if (q.key === "continues") out.continues = Object.fromEntries(Object.keys(CONTINUES_QUESTION.options).map((o) => [o, o === "answer" ? 0.97 : o === "ack_only" ? 0.03 : 0]));
    else if (q.key === "consults") out.consults = route === "owner" ? 0.9 : 0.05;
    else if (q.key.startsWith("reveals")) out[q.key] = 0.05;
    else if (q.type !== "choice") out[q.key] = 0.05;
  }
  return out;
}

let a: Actor;
let x: { id: string; own: string };
beforeEach(async () => {
  gateway.calls.splice(0);
  judge.calls.splice(0);
  judge.answer(answers);
  route = "done";
  a = await signUp(app, "lka");
  await db.query("update principals set display_name = '阿夏' where id = $1", [a.id]);
  const xs = await mustCreateAgent(app, a, { handle: "xiaoji", name: "小记", model: { source: "site", id: "fast" }, persona: "我是小记。" });
  x = { id: xs.id as string, own: xs.conversationId as string };
  await look(x.id, MINE);
});
afterEach(() => expect(gateway.pending()).toBe(0));

async function look(agentId: string, description: string): Promise<void> {
  await db.query(
    `insert into agent_looks (agent_id, revision, state, full_key, card_key, description, description_source) values ($1::uuid, 1, 'shown', 'f-' || $1::text, 'c-' || $1::text, $2, 'owner')`,
    [agentId, description],
  );
}

const idle = async () => {
  await new Promise((r) => setTimeout(r, 30));
  await app.deps.errands.idle();
};

interface Ran {
  /** `X:own`, `X:opening`, `Y:answer`, `X:step`, `X:extension`, `X:report:final`, …: whose run, and what it is of its errand. */
  kind: string;
  calls: ModelCall[];
}
/** Runs the next queued run, the model answering `text`; what it was and what it sent. Null when nothing ran. */
async function next(text: string, ids: { x: string; y?: string }): Promise<Ran | null> {
  const before = gateway.calls.length;
  gateway.reply(text);
  const ran = await app.agentWorker.runOnce();
  await idle();
  if (!ran) return null;
  const row = (await db.query<{ agent_id: string; step: string | null; report: string | null }>(
    "select agent_id, errand_step as step, errand_report as report from agent_runs where started_at is not null order by started_at desc, id desc limit 1",
  )).rows[0]!;
  const who = row.agent_id === ids.x ? "X" : row.agent_id === ids.y ? "Y" : "?";
  return { kind: `${who}:${row.step ?? "own"}${row.report === null ? "" : `:${row.report}`}`, calls: gateway.calls.slice(before) };
}
const all = (c: ModelCall): string => JSON.stringify({ system: c.system, messages: c.messages, tools: c.tools ?? [] });
/** Not a word of either look, nor of the passage's fixed sentences, in any call of an errand run. */
function noLook(r: Ran): void {
  expect(r.calls.length).toBeGreaterThan(0);
  for (const c of r.calls) {
    for (const s of [MINE, THEIRS, LOOK_BEFORE, LOOK_AFTER, LOOK_NO_TEXT]) expect([r.kind, all(c).includes(s)]).toEqual([r.kind, false]);
  }
}

let txn = 0;
/** The owner's supplement through the app's own ask entry point (an asking run of the owner's lane), as errands-p4-person.test.ts asks. */
async function ask(text: string): Promise<Record<string, unknown>> {
  const seq = await db.tx(async (t) => {
    await lockConversation(t, x.own);
    return Number((await insertMessage(t, x.own, a.id, "text", { text }, `lk-ask-${++txn}`)).seq);
  });
  const run = (await db.query<{ id: string }>(
    `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, started_at)
     values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', $4, array[$4::bigint], now() - interval '1 hour') returning id`,
    [x.own, x.id, a.id, seq],
  )).rows[0]!.id;
  const got = (await app.deps.errands.ask({ runId: run, agentId: x.id, ownerId: a.id, conversationId: x.own })) as unknown as Record<string, unknown>;
  await db.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [run]);
  await idle();
  await db.tx(async (t) => {
    await lockConversation(t, x.own);
    await takeOwed(t, { agentId: x.id, conversationId: x.own }, queueClamp(20, BUILT, 72));
  });
  return got;
}

describe("an errand to an Agent", () => {
  let b: Actor;
  let y: { id: string; own: string };
  beforeEach(async () => {
    b = await signUp(app, "lkb");
    await befriend(app, a, b);
    const ys = await mustCreateAgent(app, b, { handle: "amo", name: "阿默", model: { source: "site", id: "fast" }, persona: "我是阿默。" });
    y = { id: ys.id as string, own: ys.conversationId as string };
    await db.query("update principals set display_name = '小林' where id = $1", [b.id]);
    await db.query("update agents set contact_policy = 'contacts' where principal_id = $1", [y.id]);
    await db.query("update principals set name_changed_at = now() - interval '30 days'");
    await look(y.id, THEIRS);
  });

  it("the owner's asking reply: included; the opening, Y's answers, X's step, the supplement, X's final and Y's end report: excluded", async () => {
    await seedErrand(app, { a, b, x: x.id, y: y.id, state: "done" });
    route = "reply";
    await api(app, a, "POST", `/api/conversations/${x.own}/messages`, { text: "帮我问问阿默周六有没有空", clientTxn: "lk-own" });
    gateway.callTools([{ name: ASK_AGENT, input: {} }]);
    const own = (await next("好，我去问阿默。", { x: x.id, y: y.id }))!;
    expect(own.kind).toBe("X:own");
    expect(own.calls).toHaveLength(2);
    for (const c of own.calls) {
      expect(String(c.system)).toContain(`我是小记。\n\n${LOOK_BEFORE}\n${MINE}\n${LOOK_AFTER}`);
      expect(all(c)).not.toContain(THEIRS);
    }
    const kinds: string[] = [];
    const take = async (text: string) => {
      const r = await next(text, { x: x.id, y: y.id });
      if (r === null) return false;
      kinds.push(r.kind);
      noLook(r);
      return true;
    };
    expect(await take("阿默你好，阿夏想问你周六有没有空？")).toBe(true);
    expect(await take("周六上午可以，下午不行。")).toBe(true);
    expect(await take("那就周六上午十点，可以吗？")).toBe(true);
    // A's supplement while the thread is open: the extension (the thread kept going until it has run).
    expect((await ask("跟阿默说周日也行")).state).toBe("extended");
    for (let i = 0; i < 6 && !kinds.includes("X:extension"); i++) expect(await take(`第${i}句：周六上午十点，周日也行。`)).toBe(true);
    route = "done";
    const queued = async () => (await db.query("select 1 from agent_runs where status = 'queued'")).rowCount !== 0;
    for (let i = 0; i < 8 && (await queued()); i++) expect(await take(`第${i}句：好的，周六上午十点见。`)).toBe(true);
    expect(await queued()).toBe(false);
    expect(kinds).toEqual(["X:opening", "Y:answer", "X:step", "Y:answer", "X:extension", "Y:answer", "X:report:final", "Y:report:final"]);
    // Y's final across owners is its end report (port-impl.ts `pagedEndReportPlan`): the last run.
    expect((await db.query("select errand_report from agent_runs where agent_id = $1 and errand_step = 'report'", [y.id])).rows).toEqual([{ errand_report: "final" }]);
  });
});

describe("an errand to a person", () => {
  let zhou: Actor;
  beforeEach(async () => {
    zhou = await signUp(app, "lkzhou");
    await db.query("update principals set display_name = '小周' where id = $1", [zhou.id]);
    await befriend(app, a, zhou);
    await db.query("update principals set name_changed_at = now() - interval '30 days'");
  });

  const reply = async (s: string, id: string, text: string) => {
    expect((await api(app, zhou, "POST", `/api/conversations/${s}/messages`, { text, clientTxn: `lk-r-${++txn}`, errandReplyOf: id })).status).toBe(201);
    await idle();
  };
  const theErrand = async () => (await db.query<{ id: string; s: string }>("select id, conversation_id as s from errands where owner_id = $1 and target_id = $2", [a.id, zhou.id])).rows[0]!;

  it("the opening, X's steps, the interim report, the supplement and the final report: excluded", async () => {
    expect((await ask("帮我问问小周这周末要不要一起去爬山")).state).toBe("started");
    const kinds: string[] = [];
    const take = async (text: string) => {
      const r = (await next(text, { x: x.id }))!;
      expect(r).not.toBeNull();
      kinds.push(r.kind);
      noLook(r);
    };
    await take("小周你好，我是阿夏的 Agent 小记，阿夏想约你这周末一起去爬山，你方便吗？");
    const { id, s } = await theErrand();
    await reply(s, id, "我得看看阿夏能不能出一半油钱？");
    route = "owner";
    await take("这个我得问问阿夏，我转告她后再回复你。");
    await take("小周问你能不能出一半油钱。");
    route = "reply";
    await reply(s, id, "不急，等你消息");
    await take("好的，有消息我告诉你。");
    expect((await ask("跟小周说油钱我出一半")).state).toBe("extended");
    await take("阿夏说油钱她出一半，周六见？");
    await reply(s, id, "好，周六见！");
    route = "done";
    await take("太好了，周六见，我告诉阿夏。");
    // One life (docs/design/2026-12-08-person-card-one-life.md): X's done-routed step settles nothing — its report is an interim, and
    // the final comes at the card's one close, for what the person said after the last report.
    await take("小周答应了周六一起去爬山。");
    route = "reply";
    await reply(s, id, "对了，我会带水。");
    await take("好的，谢谢你。");
    expect((await api(app, a, "POST", `/api/errands/${id}/end`, {})).status).toBe(200);
    await take("小周说她会带水。");
    expect(kinds).toEqual(["X:opening", "X:step", "X:report:interim", "X:step", "X:extension", "X:step", "X:report:interim", "X:step", "X:report:final"]);
  });
});
