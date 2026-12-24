import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ownerExchange, type OwnerExchange } from "../src/agents/exchange.ts";
import { countFrom, createTimer } from "../src/agents/timers/store.ts";
import { moveKey, TIMER, TIMER_NOTES, TIMER_QUESTION } from "../src/agents/timers/words.ts";
import { forgetRemovedContext } from "../src/messages/removed.ts";
import type { ModelCall } from "../src/models/gateway.ts";
import { api, befriend, group, signUp, type Actor } from "./helpers/actors.ts";
import { latestRunId, mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { MULTIPART, multipart } from "./helpers/multipart.ts";

/**
 * A reminder agreed over a few lines (README "An Agent's timers"): what the decision model is shown before a timer is saved is the short
 * exchange — the owner's own lines and the Agent's last one — and never anyone else's words. The model's answers are scripted: what it
 * says of such exchanges is measured by scripts/calibrate-timers.ts. The owner lives in Shanghai; "now" is Wednesday 2026-12-16 14:05.
 */
const gateway = scriptedGateway();
const judge = scriptedJudge();
const JUDGE = { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 500, dailyLimit: 1000 };
const NOW = new Date("2026-12-16T06:05:00Z");
const { app, db } = useApp({
  env: { ...SITE_ENV, SITE_TIMEZONE: "Asia/Shanghai", JUDGE: JSON.stringify(JUDGE), CHAT_CHOICES: "on", AGENTS: JSON.stringify({ autoRetryDelaysMs: [0, 0] }) },
  models: gateway,
  judge,
  agentWorker: false,
  tools: true,
  timersNow: () => NOW,
});
beforeEach(() => {
  judge.calls.length = 0;
  judge.answer(() => ({ [TIMER_QUESTION.key]: 0.95 }));
});
afterEach(() => {
  expect(gateway.pending()).toBe(0);
  (gateway.calls as ModelCall[]).length = 0;
});

const MOM = { do: "set", repeat: "once", date: "2026-12-17", time: "15:00", what: "给妈妈打电话" };
const PILLS = { do: "set", repeat: "daily", time: "08:00", what: "吃药" };
let txn = 0;
const say = async (who: Actor, conv: string, text: string, replyToSeq?: number): Promise<number> => {
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `te${++txn}`, ...(replyToSeq === undefined ? {} : { replyToSeq }) });
  expect(sent.status).toBe(201);
  return sent.json.message.seq as number;
};
const inShanghai = (who: Actor) =>
  db.query("insert into accounts (principal_id, time_zone) values ($1, 'Asia/Shanghai') on conflict (principal_id) do update set time_zone = excluded.time_zone", [who.id]);
interface Where { owner: Actor; agent: any; conv: string }
async function owned(name: string): Promise<Where> {
  const owner = await signUp(app, name);
  await inShanghai(owner);
  const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" }, persona: "简短地回答。" });
  return { owner, agent, conv: agent.conversationId };
}
async function grouped(name: string, handle: string): Promise<Where & { member: Actor }> {
  const owner = await signUp(app, name);
  await inShanghai(owner);
  const member = await signUp(app, `${name}_m`);
  const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" }, persona: "简短。", handle });
  const conv = await group(app, owner, "打卡群", [member, await signUp(app, `${name}_n`)]);
  expect((await api(app, owner, "POST", `/api/conversations/${conv}/members`, { principalId: agent.id })).status).toBe(201);
  return { owner, member, agent, conv };
}
/** The Agent answers what waits for it with `text`, or calls the tool first. */
async function answers(text: string, call?: Record<string, unknown>): Promise<Record<string, any> | undefined> {
  if (call) gateway.callTools([{ name: TIMER, input: call }]);
  gateway.reply(text);
  expect(await app.agentWorker.runOnce()).toBe(true);
  if (gateway.pending() > 0) {
    const { rows } = await db.query("select purpose, lane, status, error, triggered_by, covers_seq, created_at, started_at, finished_at from agent_runs order by created_at desc limit 4");
    throw new Error(`the reply did not call the model: ${JSON.stringify(rows)}`);
  }
  return call ? ((gateway.calls.at(-1)!.steps ?? []).at(-1)!.results[0]!.output as Record<string, any>) : undefined;
}
/** The Agent answers with `text` and options under it: the card's seq. */
const offers = async (w: Where, text: string, question: string, options: string[]): Promise<number> => {
  gateway.callTools([{ name: "offer_choices", input: { question, options } }]);
  await answers(text);
  return (await db.query<{ seq: number }>("select max(seq)::int as seq from messages where conversation_id = $1", [w.conv])).rows[0]!.seq;
};
const taps = async (who: Actor, w: Where, card: number, option: number) =>
  expect((await api(app, who, "POST", `/api/conversations/${w.conv}/messages/${card}/card`, { option, clientTxn: `te${++txn}` })).status).toBe(201);
const offered = () => gateway.calls.at(-1)!.tools!.map((t) => t.name);
const recall = async (who: Actor, conv: string, seq: number) => expect((await api(app, who, "POST", `/api/conversations/${conv}/messages/${seq}/recall`, {})).status).toBe(200);
const newTopic = async (w: Where) => expect((await api(app, w.owner, "POST", `/api/conversations/${w.conv}/topic`, {})).status).toBeLessThan(300);
/** Somebody comes into the group. */
const joins = async (g: Where, name: string): Promise<Actor> => {
  const late = await signUp(app, name);
  await befriend(app, g.owner, late);
  expect((await api(app, g.owner, "POST", `/api/conversations/${g.conv}/members`, { principalId: late.id })).status).toBe(201);
  return late;
};
/**
 * The first line before the owner's is no part of what they asked for. Only the timer's own request is answered: a yes to the check of what a
 * reply promised (agents/promise.ts) would make a reply of its own, which the next `runOnce` takes in place of the one awaited.
 */
const firstStoodBy = () =>
  judge.answer((_state, questions) =>
    questions.some((q) => q.key === TIMER_QUESTION.key) ? Object.fromEntries(questions.map((q) => [q.key, q.instructions.includes("`before[0].owner`") ? 0.1 : 0.95])) : {},
  );
const states = () => judge.calls.filter((c) => c.questions.some((q) => q.key === TIMER_QUESTION.key)).map((c) => JSON.parse(c.state) as Record<string, any>);
/** What setting a timer from `said` comes to, once the decision model has said yes. */
const setsFrom = (w: Where, said: OwnerExchange) => {
  const rule = { repeat: "daily" as const, time: "15:00" };
  const count = countFrom({ rule, last_on: null }, { zone: "Asia/Shanghai", held: "Asia/Shanghai" }, NOW)!;
  return db.tx((t) => createTimer(t, { agentId: w.agent.id, ownerId: w.owner.id, conversationId: w.conv, rule, what: "打电话", from: said.own, read: said.seqs, mine: [], count }));
};
const timersOf = async (agentId: string) =>
  (await db.query<{ what: string; said: string; said_seqs: number[]; state: string }>("select what, said, said_seqs::int[] as said_seqs, state from agent_timers where agent_id = $1 order by n", [agentId])).rows;

describe("a time given to a reminder just set", () => {
  const AT_NINE = { ...MOM, time: "09:00" };
  /** What the decision model says of the one running: `p`, that the new one takes its place; undefined: nothing. */
  const says = (p: number | undefined) => judge.answer((_s, questions) => Object.fromEntries(questions.flatMap((q) => (q.key === TIMER_QUESTION.key ? [[q.key, 0.95]] : q.key === moveKey(0) && p !== undefined ? [[q.key, p]] : []))));
  const setTwice = async (name: string, p: number | undefined, line: string) => {
    const w = await owned(name);
    await say(w.owner, w.conv, "明天得给妈妈打电话，提醒我一下");
    expect(await answers("定好了，明天上午九点。", AT_NINE)).toMatchObject({ state: "set", number: 1 });
    says(p);
    await say(w.owner, w.conv, line);
    return { w, out: (await answers("好。", MOM))! };
  };

  it("takes its place, though the model sets it as a new one: one is left, with every line it was asked for in", async () => {
    const { w, out } = await setTwice("te_move", 0.95, "下午三点吧");
    expect(out).toMatchObject({ state: "set", number: 2, replaced: 1, note: TIMER_NOTES.replaced });
    expect(out).not.toHaveProperty("also");
    expect((await timersOf(w.agent.id)).map((t) => [t.state, t.said])).toEqual([
      ["stopped", "明天得给妈妈打电话，提醒我一下"],
      ["on", "明天得给妈妈打电话，提醒我一下\n下午三点吧"],
    ]);
    // It was asked about with its task and its time, in the one request.
    const asked = judge.calls.at(-1)!.questions.find((q) => q.key === moveKey(0))!;
    expect(asked.instructions).toContain('"给妈妈打电话", once, Thursday 2026-12-17 09:00');
  });

  it("one more beside it is one more, and so is one nothing was answered about: the model is told that both stand", async () => {
    for (const [name, p, line] of [["te_beside", 0.1, "下午三点也说一声"], ["te_silent", undefined, "下午三点"]] as const) {
      const { w, out } = await setTwice(name, p, line);
      expect(out).toMatchObject({ state: "set", number: 2, also: [{ number: 1, what: "给妈妈打电话", next: "2026-12-17T09:00+08:00" }], note: TIMER_NOTES.beside });
      expect((await timersOf(w.agent.id)).map((t) => t.state)).toEqual(["on", "on"]);
    }
  });

  it("two set by one reply stand side by side, and one of another talk is not asked about", async () => {
    const w = await owned("te_two");
    says(0.95);
    await say(w.owner, w.conv, "明天九点和下午三点都提醒我给妈妈打电话");
    gateway.callTools([{ name: TIMER, input: AT_NINE }]);
    gateway.callTools([{ name: TIMER, input: MOM }]);
    await answers("都定好了。");
    expect((await timersOf(w.agent.id)).map((t) => t.state)).toEqual(["on", "on"]);
    await newTopic(w);
    await say(w.owner, w.conv, "每天早上八点提醒我吃药");
    expect(await answers("好。", PILLS)).toMatchObject({ state: "set", note: TIMER_NOTES.set });
    expect(judge.calls.flatMap((c) => c.questions).some((q) => q.key === moveKey(0))).toBe(false);
  });
});

describe("a reminder agreed over two messages", () => {
  it("the time comes in the second one: the decision model reads both, and the Agent's question between them", async () => {
    const w = await owned("te_time");
    const first = await say(w.owner, w.conv, "提醒我明天给妈妈打电话");
    await answers("好呀，几点提醒你？");
    const seq = await say(w.owner, w.conv, "下午三点");
    expect(await answers("好，明天下午三点提醒你。", MOM)).toMatchObject({ state: "set" });
    expect(states()).toEqual([
      {
        before: [{ owner: "提醒我明天给妈妈打电话" }, { agent: "好呀，几点提醒你？" }],
        owner_message: "下午三点",
        sent_at: expect.any(String),
        timer: { what: "给妈妈打电话", when: "once, Thursday 2026-12-17 15:00" },
      },
    ]);
    expect(await timersOf(w.agent.id)).toEqual([{ what: "给妈妈打电话", said: "提醒我明天给妈妈打电话\n下午三点", said_seqs: [first, seq], state: "on" }]);
  });

  it("two bubbles sent before one reply are one request", async () => {
    const w = await owned("te_bubbles");
    await say(w.owner, w.conv, "明天提醒我给妈妈打电话");
    await say(w.owner, w.conv, "下午三点");
    expect(await answers("好。", MOM)).toMatchObject({ state: "set" });
    expect(states()).toEqual([expect.objectContaining({ owner_message: "明天提醒我给妈妈打电话\n下午三点" })]);
    expect(states()[0]).not.toHaveProperty("before");
  });

  it("with a line of the day before, every line carries its own time: whose \"tomorrow\" is which is plain", async () => {
    const w = await owned("te_day");
    const first = await say(w.owner, w.conv, "提醒我明天给妈妈打电话");
    await answers("好呀，几点提醒你？");
    await db.query("update messages set created_at = created_at - interval '1 day' where conversation_id = $1 and seq = $2", [w.conv, first]);
    await say(w.owner, w.conv, "下午三点");
    await answers("好。", MOM);
    const clock = expect.stringMatching(/^\w+day \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    expect(states()[0]!.before).toEqual([{ owner: "提醒我明天给妈妈打电话", sent_at: clock }, { agent: "好呀，几点提醒你？", sent_at: clock }]);
    expect(states()[0]!.before[0].sent_at).not.toBe(states()[0]!.before[1].sent_at);
  });

  it("the Agent names the task and the time and the owner says yes: what they said yes to is there, as the Agent's words", async () => {
    const w = await owned("te_agree");
    await say(w.owner, w.conv, "我老是忘记吃药");
    await answers("要我每天早上八点提醒你吃药吗？");
    await say(w.owner, w.conv, "好啊");
    expect(await answers("好，每天八点。", PILLS)).toMatchObject({ state: "set" });
    expect(states()[0]).toMatchObject({ before: [{ owner: "我老是忘记吃药" }, { agent: "要我每天早上八点提醒你吃药吗？" }], owner_message: "好啊" });
  });

  it("the answer quotes an earlier line of the Agent's: that is the line it answers", async () => {
    const w = await owned("te_quote");
    await say(w.owner, w.conv, "我老是忘记吃药");
    await answers("要我每天早上八点提醒你吃药吗？");
    const offered = (await db.query<{ seq: number }>("select max(seq)::int as seq from messages where conversation_id = $1", [w.conv])).rows[0]!.seq;
    await say(w.owner, w.conv, "等下，外面下雨了吗");
    await answers("下了一点小雨。");
    await say(w.owner, w.conv, "好", offered);
    await answers("好，每天八点。", PILLS);
    expect(states()[0]!.before).toEqual([{ owner: "我老是忘记吃药" }, { agent: "要我每天早上八点提醒你吃药吗？" }, { owner: "等下，外面下雨了吗" }]);
  });

  it("no is still no: nothing is saved, and the Agent is told to name the task and the time when it asks", async () => {
    const w = await owned("te_no");
    await say(w.owner, w.conv, "我明天三点有个会");
    await answers("要不要听个笑话放松一下？");
    await say(w.owner, w.conv, "好");
    judge.answer(() => ({ [TIMER_QUESTION.key]: 0.2 }));
    expect(await answers("笑话来了。", { ...MOM, what: "开会" })).toEqual({ state: "unsure", note: TIMER_NOTES.unsure });
    expect(await timersOf(w.agent.id)).toEqual([]);
  });

  it("asked for once more after it was set, it is the same timer; another one at the same time is its own", async () => {
    const w = await owned("te_again");
    await say(w.owner, w.conv, "每天早上八点提醒我吃药");
    await answers("好。", PILLS);
    await say(w.owner, w.conv, "谢谢");
    expect(await answers("不客气。", PILLS)).toMatchObject({ state: "set", number: 1 });
    await say(w.owner, w.conv, "八点也提醒我浇花");
    expect(await answers("好。", { ...PILLS, what: "浇花" })).toMatchObject({ state: "set", number: 2 });
    expect((await timersOf(w.agent.id)).map((t) => t.what)).toEqual(["吃药", "浇花"]);
  });
});

describe("words typed with a photo or a file", () => {
  /** The owner sends a small text file holding `data`, with `text` typed under it. */
  const sayWithFile = async (w: Where, text: string, data: string): Promise<number> => {
    const up = await app.inject({
      method: "POST",
      url: `/api/conversations/${w.conv}/attachments`,
      headers: { cookie: w.owner.cookie, "content-type": MULTIPART },
      payload: multipart([{ name: "file", filename: "闹钟.txt", type: "text/plain", data }]),
    });
    expect(up.statusCode).toBe(201);
    const sent = await api(app, w.owner, "POST", `/api/conversations/${w.conv}/messages`, { attachmentId: up.json().id, clientTxn: `te${++txn}`, ...(text === "" ? {} : { text }) });
    expect(sent.status).toBe(201);
    return sent.json.message.seq as number;
  };

  it("are the owner's own: the reminder is judged by them, and nothing of the file is shown to the decision model", async () => {
    const w = await owned("te_caption");
    const seq = await sayWithFile(w, "明天下午三点提醒我交这张表", "每天早上六点叫我起床");
    expect(await answers("好。", { ...MOM, what: "交表" })).toMatchObject({ state: "set" });
    expect(states()).toEqual([{ owner_message: "明天下午三点提醒我交这张表", sent_at: expect.any(String), timer: { what: "交表", when: "once, Thursday 2026-12-17 15:00" } }]);
    expect(await timersOf(w.agent.id)).toEqual([{ what: "交表", said: "明天下午三点提醒我交这张表", said_seqs: [seq], state: "on" }]);
  });

  it("may be the line before the time; a file with no words says nothing", async () => {
    const w = await owned("te_caption2");
    await sayWithFile(w, "明天提醒我交这张表", "一张表");
    await answers("几点？");
    await say(w.owner, w.conv, "下午三点");
    await answers("好。", { ...MOM, what: "交表" });
    expect(states()[0]!.before).toEqual([{ owner: "明天提醒我交这张表" }, { agent: "几点？" }]);
    await sayWithFile(w, "", "每天早上六点叫我起床");
    expect(await answers("这是一个闹钟的说明。", { ...PILLS, what: "叫起床" })).toMatchObject({ state: "owner_only" });
    expect(states()).toHaveLength(1);
  });
});

describe("a tap on the Agent's own options", () => {
  it("answers its question: the reminder the owner typed is completed, judged by that message and the option they chose", async () => {
    const w = await owned("te_tap");
    const asked = await say(w.owner, w.conv, "明天提醒我给妈妈打电话");
    const card = await offers(w, "好呀。", "几点提醒你", ["上午十点", "下午三点"]);
    await taps(w.owner, w, card, 1);
    expect(await answers("好，明天下午三点。", MOM)).toMatchObject({ state: "set" });
    expect(offered()).toContain(TIMER);
    // Nothing else is open to a tap.
    for (const other of ["ask_agent", "my_activity"]) expect(offered()).not.toContain(other);
    expect(states()).toEqual([
      {
        before: [{ owner: "明天提醒我给妈妈打电话" }, { agent: "好呀。\n几点提醒你：上午十点 / 下午三点" }],
        owner_message: "下午三点",
        sent_at: expect.any(String),
        timer: { what: "给妈妈打电话", when: "once, Thursday 2026-12-17 15:00" },
      },
    ]);
    // Kept as what they typed and what they chose, which stands in the message that offered it.
    expect(await timersOf(w.agent.id)).toEqual([{ what: "给妈妈打电话", said: "明天提醒我给妈妈打电话\n下午三点", said_seqs: [asked, card], state: "on" }]);
  });

  it("asked in two steps, both choices are read", async () => {
    const w = await owned("te_tap2");
    await say(w.owner, w.conv, "提醒我给妈妈打电话");
    await taps(w.owner, w, await offers(w, "好呀。", "哪天", ["今天", "明天"]), 1);
    await taps(w.owner, w, await offers(w, "好。", "几点", ["上午十点", "下午三点"]), 1);
    expect(await answers("好，明天下午三点。", MOM)).toMatchObject({ state: "set" });
    expect(states()[0]).toMatchObject({ before: [{ owner: "提醒我给妈妈打电话" }, { owner: "明天" }, { agent: "好。\n几点：上午十点 / 下午三点" }], owner_message: "下午三点" });
  });

  it("no is still no: a choice of something else sets nothing", async () => {
    const w = await owned("te_tap3");
    await say(w.owner, w.conv, "我明天三点有个会");
    await taps(w.owner, w, await offers(w, "想聊点什么？", "聊什么", ["会议", "笑话"]), 0);
    judge.answer(() => ({ [TIMER_QUESTION.key]: 0.1 }));
    expect(await answers("说说看。", { ...MOM, what: "开会" })).toMatchObject({ state: "unsure" });
    expect(await timersOf(w.agent.id)).toEqual([]);
  });

  it("somebody else's tap, or one under words the owner has gone on from, is offered no timer", async () => {
    const g = await grouped("te_tap4", "tetap");
    await say(g.member, g.conv, "@tetap 每天提醒大家打卡");
    await taps(g.member, g, await offers(g, "这个得问主人。", "要我去问吗", ["要", "不用"]), 0);
    await answers("好，我去问。");
    expect(offered()).not.toContain(TIMER);
    const w = await owned("te_tap5");
    await say(w.owner, w.conv, "明天提醒我给妈妈打电话");
    const card = await offers(w, "好呀。", "几点提醒你", ["上午十点", "下午三点"]);
    // (So that the next line is not answered: they went on, and tapped after it.)
    await db.query("update agents set reply_mode = 'mention' where principal_id = $1", [w.agent.id]);
    await say(w.owner, w.conv, "不用了");
    await taps(w.owner, w, card, 1);
    await answers("好，那不提醒了。");
    expect(offered()).not.toContain(TIMER);
  });
});

describe("a tap stays what it was", () => {
  it("whatever is typed after it: a 「谢谢」 its reply does not answer, and one it does", async () => {
    const w = await owned("te_after");
    const asked = await say(w.owner, w.conv, "明天提醒我给妈妈打电话");
    const card = await offers(w, "好呀。", "几点提醒你", ["上午十点", "下午三点"]);
    // (So that the next line calls nobody: the tap's reply answers the tap alone.)
    await db.query("update agents set reply_mode = 'mention' where principal_id = $1", [w.agent.id]);
    await taps(w.owner, w, card, 1);
    await say(w.owner, w.conv, "谢谢");
    expect(await answers("好，明天下午三点。", MOM)).toMatchObject({ state: "set" });
    expect(states()[0]).toMatchObject({ before: [{ owner: "明天提醒我给妈妈打电话" }, { agent: "好呀。\n几点提醒你：上午十点 / 下午三点" }], owner_message: "下午三点" });
    expect((await timersOf(w.agent.id))[0]).toMatchObject({ said_seqs: [asked, card] });

    const both = await owned("te_after2");
    const first = await say(both.owner, both.conv, "明天提醒我给妈妈打电话");
    const offer = await offers(both, "好呀。", "几点提醒你", ["上午十点", "下午三点"]);
    await taps(both.owner, both, offer, 1);
    const thanks = await say(both.owner, both.conv, "谢谢");
    expect(await answers("好，明天下午三点。", MOM)).toMatchObject({ state: "set" });
    expect(states()[1]).toMatchObject({ before: [{ owner: "明天提醒我给妈妈打电话" }, { agent: "好呀。\n几点提醒你：上午十点 / 下午三点" }], owner_message: "下午三点\n谢谢" });
    expect((await timersOf(both.agent.id))[0]).toMatchObject({ said: "明天提醒我给妈妈打电话\n下午三点\n谢谢", said_seqs: [first, offer, thanks] });
  });

  it("when its reply failed and is tried again by itself", async () => {
    const w = await owned("te_retried");
    await say(w.owner, w.conv, "明天提醒我给妈妈打电话");
    await taps(w.owner, w, await offers(w, "好呀。", "几点提醒你", ["上午十点", "下午三点"]), 1);
    gateway.fail("provider_unavailable", { status: 503 });
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(await answers("好，明天下午三点。", MOM)).toMatchObject({ state: "set" });
    expect(offered()).toContain(TIMER);
    expect(await timersOf(w.agent.id)).toHaveLength(1);
  });

  it("but options from before a new topic complete nothing; a topic opened after the tap takes nothing from it", async () => {
    const w = await owned("te_topic");
    await say(w.owner, w.conv, "明天提醒我给妈妈打电话");
    const card = await offers(w, "好呀。", "几点提醒你", ["上午十点", "下午三点"]);
    await newTopic(w);
    // (The topic closes them, so that no tap comes; one from before it did so completes nothing either.)
    expect((await api(app, w.owner, "POST", `/api/conversations/${w.conv}/messages/${card}/card`, { option: 1, clientTxn: "te-closed" })).status).toBe(409);
    await db.query("update message_cards set closed_at = null, closed_why = null where conversation_id = $1", [w.conv]);
    await taps(w.owner, w, card, 1);
    await answers("下午三点怎么了？");
    expect(offered()).not.toContain(TIMER);
    expect(await ownerExchange(db, await latestRunId(db, w.conv))).toBeNull();

    const later = await owned("te_topic2");
    await say(later.owner, later.conv, "明天提醒我给妈妈打电话");
    await taps(later.owner, later, await offers(later, "好呀。", "几点提醒你", ["上午十点", "下午三点"]), 1);
    await answers("好，明天下午三点。", MOM);
    await newTopic(later);
    expect(await ownerExchange(db, await latestRunId(db, later.conv))).toMatchObject({ lines: ["下午三点"], before: [{ owner: "明天提醒我给妈妈打电话" }, { agent: expect.any(String) }] });
  });
});

describe("every line it was made from", () => {
  const STORY = { do: "set", repeat: "daily", time: "20:30", what: "讲睡前故事" };
  const STORY_TIME = new Date("2026-12-16T12:30:01Z");
  const EVERY_NIGHT = "每天讲个睡前故事，主角是小兔子，别吓人";
  /** The words asked for first, then the time; the first line's seq. */
  const agreed = async (w: Where, call = ""): Promise<number> => {
    const first = await say(w.owner, w.conv, call + EVERY_NIGHT);
    await answers("几点讲？");
    await say(w.owner, w.conv, `${call}八点半`);
    expect(await answers("好，每晚八点半。", STORY)).toMatchObject({ state: "set" });
    return first;
  };

  it("is what the Agent is given at the hour; a line that only stood by is left out, asked about in the same request", async () => {
    const w = await owned("te_lines");
    await say(w.owner, w.conv, "今天好累");
    await answers("辛苦啦。");
    firstStoodBy();
    const first = await agreed(w);
    const asking = judge.calls.at(-1)!;
    expect(asking.questions).toHaveLength(3);
    expect(asking.questions[0]).toBe(TIMER_QUESTION);
    expect(JSON.parse(asking.state).before).toEqual([{ owner: "今天好累" }, { owner: EVERY_NIGHT }, { agent: "几点讲？" }]);
    expect(await timersOf(w.agent.id)).toEqual([{ what: "讲睡前故事", said: `${EVERY_NIGHT}\n八点半`, said_seqs: [first, first + 2], state: "on" }]);
    expect(await app.timers.tick(STORY_TIME)).toBe(1);
    await answers("从前有一只小兔子……");
    const turn = JSON.stringify(gateway.calls.at(-1)!.messages.at(-1));
    expect(turn).toContain("主角是小兔子，别吓人");
    expect(turn).not.toContain("今天好累");
  });

  it("the first of them taken back after it is set: the timer stops, its note and its words are gone, and the reply that was about to come does not", async () => {
    const w = await owned("te_back");
    const first = await agreed(w);
    expect(await app.timers.tick(STORY_TIME)).toBe(1);
    await recall(w.owner, w.conv, first);
    expect(await timersOf(w.agent.id)).toEqual([expect.objectContaining({ what: "已撤回的事", said: "", state: "stopped" })]);
    expect(await app.agentWorker.runOnce()).toBe(false);
    const { rows } = await db.query<{ status: string; timed: object }>("select status, timed from agent_runs where agent_id = $1 and triggered_by = 'timed'", [w.agent.id]);
    expect(rows).toEqual([{ status: "stopped", timed: expect.not.objectContaining({ said: expect.anything() }) }]);
  });

  it("the same in a group; a line that is not part of it may go", async () => {
    const g = await grouped("te_backg", "tebackg");
    await say(g.owner, g.conv, "@tebackg 早");
    await answers("早呀。");
    firstStoodBy();
    const first = await agreed(g, "@tebackg ");
    await recall(g.owner, g.conv, first - 2);
    expect((await timersOf(g.agent.id))[0]).toMatchObject({ state: "on", said_seqs: [first, first + 2] });
    await recall(g.owner, g.conv, first);
    expect(await timersOf(g.agent.id)).toEqual([expect.objectContaining({ what: "已撤回的事", said: "", state: "stopped" })]);
    expect((await api(app, g.member, "GET", `/api/conversations/${g.conv}/timers`)).json.timers).toEqual([]);
  });

  it("options an operator removed take their reminder with them", async () => {
    const w = await owned("te_card");
    await say(w.owner, w.conv, "明天提醒我给妈妈打电话");
    const card = await offers(w, "好呀。", "几点提醒你", ["上午十点", "下午三点"]);
    await taps(w.owner, w, card, 1);
    await answers("好，明天下午三点。", MOM);
    const { rows } = await db.query<{ id: string; at: Date }>("select id::text, created_at as at from messages where conversation_id = $1 and seq = $2", [w.conv, card]);
    await db.tx((t) => forgetRemovedContext(t, { id: rows[0]!.id, conversationId: w.conv, seq: card, senderId: w.agent.id, createdAt: rows[0]!.at }));
    expect((await timersOf(w.agent.id))[0]).toMatchObject({ state: "stopped", said: "" });
  });

  it("in a group its note is shown only to who could read the earliest of them", async () => {
    const g = await grouped("te_note", "tenote");
    await say(g.owner, g.conv, "@tenote 明天提醒大家交表");
    const late = await joins(g, "te_note_x");
    // The options are put after somebody came: the words they stand under were said before.
    await taps(g.owner, g, await offers(g, "好。", "几点提醒", ["上午十点", "下午三点"]), 1);
    expect(await answers("好，明天下午三点。", { ...MOM, what: "提醒大家交表" })).toMatchObject({ state: "set" });
    const notes = async (who: Actor) => (await api(app, who, "GET", `/api/conversations/${g.conv}/timers`)).json.timers.map((t: any) => t.what);
    expect(await notes(g.owner)).toEqual(["提醒大家交表"]);
    expect(await notes(g.member)).toEqual(["提醒大家交表"]);
    expect(await notes(late)).toEqual([null]);
    // Nor is the Agent told it, listing for them.
    await say(late, g.conv, "@tenote 你定了什么？");
    const listed = await answers("有一件明天下午三点的。", { do: "list" });
    expect(listed!.timers).toEqual([expect.not.objectContaining({ what: expect.anything() })]);
  });

  it("a change is not made when a line it was read from was taken back while the decision model was asked", async () => {
    const w = await owned("te_change");
    await say(w.owner, w.conv, "每天早上八点提醒我吃药");
    await answers("好。", PILLS);
    const first = await say(w.owner, w.conv, "把吃药的时间改一下");
    await answers("改到几点？");
    await say(w.owner, w.conv, "九点半");
    const { ask } = judge;
    judge.ask = async (...args) => {
      await recall(w.owner, w.conv, first);
      return ask(...args);
    };
    try {
      gateway.callTools([{ name: TIMER, input: { do: "list" } }]);
      expect(await answers("那先不改。", { do: "change", number: 1, time: "09:30" })).toMatchObject({ state: "owner_only" });
    } finally {
      judge.ask = ask;
    }
    expect((await db.query("select rule from agent_timers where agent_id = $1", [w.agent.id])).rows).toEqual([{ rule: { repeat: "daily", time: "08:00" } }]);
  });
});

describe("two things at one time", () => {
  const eight = (what: string) => ({ name: TIMER, input: { ...PILLS, what } });

  it("asked for in two bubbles are two timers; the same reply made again makes no third, however it names them", async () => {
    const w = await owned("te_two");
    await say(w.owner, w.conv, "每天早上八点提醒我吃药");
    await say(w.owner, w.conv, "八点也提醒我浇花");
    gateway.callTools([eight("吃药"), eight("浇花")]).fail("provider_unavailable", { status: 503 });
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect((await timersOf(w.agent.id)).map((t) => [t.what, t.state])).toEqual([["吃药", "on"], ["浇花", "on"]]);
    expect((await api(app, w.owner, "POST", `/api/conversations/${w.conv}/runs/retry`, { runId: await latestRunId(db, w.conv) })).status).toBe(201);
    gateway.callTools([eight("记得吃药"), eight("给花浇水")]);
    await answers("好，都是八点。");
    expect((await timersOf(w.agent.id)).map((t) => t.what)).toEqual(["吃药", "浇花"]);
    const numbers = (gateway.calls.at(-1)!.steps ?? []).at(-1)!.results.map((r) => (r.output as { number: number }).number);
    expect(numbers).toEqual([1, 2]);
  });
});

describe("whose words", () => {
  it("in a group: the owner's lines to this Agent, never anyone else's and never what they said to others", async () => {
    const g = await grouped("te_group", "tegroup");
    await say(g.owner, g.conv, "@tegroup 提醒大家交表");
    await answers("哪天几点？");
    await say(g.member, g.conv, "每天早上六点叫我起床");
    await say(g.owner, g.conv, "我先去开个会");
    await say(g.owner, g.conv, "@tegroup 明天下午三点");
    expect(await answers("好。", { ...MOM, what: "提醒大家交表" })).toMatchObject({ state: "set" });
    expect(states()).toEqual([expect.objectContaining({ before: [{ owner: "@tegroup 提醒大家交表" }, { agent: "哪天几点？" }], owner_message: "@tegroup 明天下午三点" })]);
    await say(g.member, g.conv, "@tegroup 对，明天下午三点");
    expect(await answers("得主人来定。", MOM)).toMatchObject({ state: "owner_only" });
  });

  it("nothing said before somebody there joined: they could read the timer made of it", async () => {
    const g = await grouped("te_joined", "tejoined");
    await say(g.owner, g.conv, "@tejoined 提醒我给妈妈打电话");
    await answers("哪天几点？");
    const late = await signUp(app, "te_joined_x");
    await befriend(app, g.owner, late);
    expect((await api(app, g.owner, "POST", `/api/conversations/${g.conv}/members`, { principalId: late.id })).status).toBe(201);
    await say(g.owner, g.conv, "@tejoined 明天下午三点");
    await answers("要提醒你什么？", MOM);
    expect(states()[0]).not.toHaveProperty("before");
  });

  it("a quoted message is not theirs, a new topic starts afresh, and a line taken back is gone", async () => {
    const w = await owned("te_not");
    const first = await say(w.owner, w.conv, "每天早上六点叫我起床");
    await answers("好的。");
    await say(w.owner, w.conv, "这句写得怎么样", first);
    await answers("很清楚。", MOM);
    expect(states().at(-1)!.owner_message).toBe("这句写得怎么样");
    const gone = await say(w.owner, w.conv, "提醒我明天给妈妈打电话");
    await answers("几点？");
    expect((await api(app, w.owner, "POST", `/api/conversations/${w.conv}/messages/${gone}/recall`, {})).status).toBe(200);
    await say(w.owner, w.conv, "三点有空吗");
    await answers("有的。", MOM);
    expect(JSON.stringify(states().at(-1))).not.toContain("提醒我明天");
    expect((await api(app, w.owner, "POST", `/api/conversations/${w.conv}/topic`, {})).status).toBeLessThan(300);
    await say(w.owner, w.conv, "下午三点");
    await answers("什么事？", MOM);
    expect(states().at(-1)).not.toHaveProperty("before");
  });

  it("the Agent's line is never an errand's report, and a quote says which line is answered: somebody else's, none of the Agent's", async () => {
    const w = await owned("te_report");
    await say(w.owner, w.conv, "外面下雨了吗");
    await answers("下了一点小雨。");
    await db.query(
      `with c as (update conversations set seq = seq + 1 where id = $1 returning seq)
       insert into messages (conversation_id, seq, sender_id, kind, body) select $1, c.seq, $2, 'text', '{"text":"对方说：每天早上八点提醒你主人吃药吧","report":true}'::jsonb from c`,
      [w.conv, w.agent.id],
    );
    await say(w.owner, w.conv, "好");
    await answers("好。", PILLS);
    expect(states()[0]!.before).toEqual([{ owner: "外面下雨了吗" }, { agent: "下了一点小雨。" }]);

    const g = await grouped("te_quoting", "tequoting");
    await say(g.owner, g.conv, "@tequoting 早");
    await answers("要我每天早上八点提醒你吃药吗？");
    const other = await say(g.member, g.conv, "明天一起吃饭吧");
    await say(g.owner, g.conv, "@tequoting 好", other);
    await answers("好。", PILLS);
    expect(states()[1]!.before).toEqual([{ owner: "@tequoting 早" }]);
  });

  it("the last few lines, the newest kept, each no longer than a sentence kept: the state stays small", async () => {
    const w = await owned("te_small");
    for (let i = 0; i < 6; i++) {
      await say(w.owner, w.conv, `第${i}句` + "长".repeat(600));
      await answers("啊".repeat(600) + `第${i}答`);
    }
    await say(w.owner, w.conv, "明天下午三点提醒我给妈妈打电话");
    await answers("好。", MOM);
    const { before } = states()[0]!;
    expect(before.map((b: any) => (b.owner ?? b.agent).slice(0, 3))).toEqual(["第2句", "第3句", "第4句", "第5句", "啊啊啊"]);
    for (const b of before) expect((b.owner ?? b.agent).length).toBeLessThanOrEqual(500);
    // The Agent's question is where its line ends.
    expect(before.at(-1).agent.endsWith("第5答")).toBe(true);
  });

  it("any line of it taken back while the decision model was asked: nothing is set", async () => {
    const w = await owned("te_recall");
    const first = await say(w.owner, w.conv, "提醒我明天给妈妈打电话");
    await answers("几点？");
    await say(w.owner, w.conv, "下午三点");
    await answers("好。");
    const said = (await ownerExchange(db, await latestRunId(db, w.conv)))!;
    expect(said.seqs).toContain(first);
    expect((await api(app, w.owner, "POST", `/api/conversations/${w.conv}/messages/${first}/recall`, {})).status).toBe(200);
    expect(await setsFrom(w, said)).toBe("taken_back");
  });

  it.each(["left", "back"])("its Agent taken out of the group meanwhile, added again since or not (%s): nothing is set", async (now) => {
    const g = await grouped(`te_stay_${now}`, `testay${now}`);
    await say(g.owner, g.conv, `@testay${now} 每天下午三点提醒大家打卡`);
    const said = (await ownerExchange(db, await latestRunId(db, g.conv)))!;
    const members = `/api/conversations/${g.conv}/members`;
    expect((await api(app, g.owner, "DELETE", `${members}/${g.agent.id}`)).status).toBe(200);
    if (now === "back") expect((await api(app, g.owner, "POST", members, { principalId: g.agent.id })).status).toBe(201);
    expect(await setsFrom(g, said)).toBe("taken_back");
  });
});
