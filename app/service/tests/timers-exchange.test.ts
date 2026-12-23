import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ownerExchange } from "../src/agents/timers/exchange.ts";
import { countFrom, createTimer } from "../src/agents/timers/store.ts";
import { TIMER, TIMER_NOTES, TIMER_QUESTION } from "../src/agents/timers/words.ts";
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
  env: { ...SITE_ENV, SITE_TIMEZONE: "Asia/Shanghai", JUDGE: JSON.stringify(JUDGE), CHAT_CHOICES: "on" },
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
  return call ? ((gateway.calls.at(-1)!.steps ?? []).at(-1)!.results[0]!.output as Record<string, any>) : undefined;
}
const states = () => judge.calls.filter((c) => c.questions.some((q) => q.key === TIMER_QUESTION.key)).map((c) => JSON.parse(c.state) as Record<string, any>);
const timersOf = async (agentId: string) =>
  (await db.query<{ what: string; said: string; said_seq: number; state: string }>("select what, said, said_seq::int as said_seq, state from agent_timers where agent_id = $1 order by n", [agentId])).rows;

describe("a reminder agreed over two messages", () => {
  it("the time comes in the second one: the decision model reads both, and the Agent's question between them", async () => {
    const w = await owned("te_time");
    await say(w.owner, w.conv, "提醒我明天给妈妈打电话");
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
    expect(await timersOf(w.agent.id)).toEqual([{ what: "给妈妈打电话", said: "下午三点", said_seq: seq, state: "on" }]);
  });

  it("two bubbles sent before one reply are one request", async () => {
    const w = await owned("te_bubbles");
    await say(w.owner, w.conv, "明天提醒我给妈妈打电话");
    await say(w.owner, w.conv, "下午三点");
    expect(await answers("好。", MOM)).toMatchObject({ state: "set" });
    expect(states()).toEqual([expect.objectContaining({ owner_message: "明天提醒我给妈妈打电话\n下午三点" })]);
    expect(states()[0]).not.toHaveProperty("before");
  });

  it("a line of the day before carries its own time: its \"tomorrow\" is today", async () => {
    const w = await owned("te_day");
    const first = await say(w.owner, w.conv, "提醒我明天给妈妈打电话");
    await answers("好呀，几点提醒你？");
    await db.query("update messages set created_at = created_at - interval '1 day' where conversation_id = $1 and seq = $2", [w.conv, first]);
    await say(w.owner, w.conv, "下午三点");
    await answers("好。", MOM);
    expect(states()[0]!.before).toEqual([{ owner: "提醒我明天给妈妈打电话", sent_at: expect.stringMatching(/^\w+day \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/) }, { agent: "好呀，几点提醒你？" }]);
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
    expect(await timersOf(w.agent.id)).toEqual([{ what: "交表", said: "明天下午三点提醒我交这张表", said_seq: seq, state: "on" }]);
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
  /** The Agent answers with `text` and options under it: the card's seq. */
  const offers = async (w: Where, text: string, question: string, options: string[]): Promise<number> => {
    gateway.callTools([{ name: "offer_choices", input: { question, options } }]);
    await answers(text);
    return (await db.query<{ seq: number }>("select max(seq)::int as seq from messages where conversation_id = $1", [w.conv])).rows[0]!.seq;
  };
  const taps = async (who: Actor, w: Where, card: number, option: number) =>
    expect((await api(app, who, "POST", `/api/conversations/${w.conv}/messages/${card}/card`, { option, clientTxn: `te${++txn}` })).status).toBe(201);
  const offered = () => gateway.calls.at(-1)!.tools!.map((t) => t.name);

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
    // Kept as what they typed, where they typed it.
    expect(await timersOf(w.agent.id)).toEqual([{ what: "给妈妈打电话", said: "明天提醒我给妈妈打电话", said_seq: asked, state: "on" }]);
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
    const rule = { repeat: "daily" as const, time: "15:00" };
    const count = countFrom({ rule, last_on: null }, { zone: "Asia/Shanghai", held: "Asia/Shanghai" }, NOW)!;
    const made = await db.tx((t) => createTimer(t, { agentId: w.agent.id, ownerId: w.owner.id, conversationId: w.conv, rule, what: "给妈妈打电话", said: said.said, saidSeq: said.seq, seqs: said.seqs, count }));
    expect(made).toBe("taken_back");
  });
});
