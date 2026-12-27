import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SAID_MAX } from "../src/agents/exchange.ts";
import { TIMERS_PER_AGENT } from "../src/agents/timers/store.ts";
import { TIMER, TIMER_QUESTION } from "../src/agents/timers/words.ts";
import type { ModelCall } from "../src/models/gateway.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";

/**
 * The page 「定时任务」 (README "An Agent's timers"): all of a person's timers in one list, one made there by its owner's own words with no
 * message of theirs, and one changed there as a whole. The owner lives in Shanghai; "now" is Wednesday 2026-12-16 14:05 there.
 */
const gateway = scriptedGateway();
const judge = scriptedJudge();
const JUDGE = { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 500, dailyLimit: 1000 };
let NOW = new Date("2026-12-16T06:05:00Z");
const { app, db } = useApp({ env: { ...SITE_ENV, SITE_TIMEZONE: "Asia/Shanghai", JUDGE: JSON.stringify(JUDGE) }, models: gateway, judge, agentWorker: false, tools: true, timersNow: () => NOW });

beforeEach(() => {
  NOW = new Date("2026-12-16T06:05:00Z");
  judge.calls.length = 0;
  judge.answer(() => ({ [TIMER_QUESTION.key]: 0.95 }));
});
afterEach(() => {
  expect(gateway.pending()).toBe(0);
  (gateway.calls as ModelCall[]).length = 0;
});

const FAST = { source: "site", id: "fast" } as const;
const DAILY_9PM = { repeat: "daily", time: "21:00" } as const;
let txn = 0;
const inShanghai = (who: Actor) =>
  db.query("insert into accounts (principal_id, time_zone) values ($1, 'Asia/Shanghai') on conflict (principal_id) do update set time_zone = excluded.time_zone", [who.id]);
async function owned(name: string) {
  const owner = await signUp(app, name);
  await inShanghai(owner);
  const agent = await mustCreateAgent(app, owner, { model: FAST, persona: "简短地回答。" });
  return { owner, agent, conv: agent.conversationId as string };
}
const say = async (who: Actor, conv: string, text: string): Promise<number> => {
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `tp${++txn}` });
  if (sent.status !== 201) throw new Error(`say: ${sent.status} ${JSON.stringify(sent.json)}`);
  return sent.json.message.seq as number;
};
/** What the form sends: the owner's words, and when. */
const make = (who: Actor, body: Record<string, unknown>) => api(app, who, "POST", "/api/timers", { id: randomUUID(), ...body });
const change = (who: Actor, id: string, body: unknown) => api(app, who, "PATCH", `/api/timers/${id}`, body);
const all = async (who: Actor): Promise<any[]> => (await api(app, who, "GET", "/api/timers")).json.timers;
const wire = async (who: Actor, conv: string) => (await api(app, who, "GET", `/api/conversations/${conv}/messages`)).json.messages as Array<Record<string, any>>;
const textsOf = (call: ModelCall): string[] => call.messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])));
const lastUser = (call: ModelCall): string => {
  const m = [...call.messages].reverse().find((x) => x.role === "user")!;
  return m.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("");
};
/** The moment `iso` comes and the one reply due then is made. */
async function comes(iso: string, answer: string): Promise<string> {
  expect(await app.timers.tick(new Date(iso))).toBe(1);
  gateway.reply(answer);
  expect(await app.agentWorker.runOnce()).toBe(true);
  return lastUser(gateway.calls.at(-1)!);
}
/** The owner says `text` and the Agent's reply calls its tool as `calls` say; what each call was answered. */
async function does(w: { owner: Actor; conv: string }, text: string, calls: Array<Record<string, unknown>>) {
  await say(w.owner, w.conv, text);
  for (const input of calls) gateway.callTools([{ name: TIMER, input }]);
  gateway.reply("好。");
  expect(await app.agentWorker.runOnce()).toBe(true);
  return gateway.calls.at(-1)!.steps!.map((s) => s.results[0]!.output as Record<string, any>);
}

describe("one made on the page", () => {
  it.each([
    ["once", { repeat: "once", date: "2026-12-17", time: "15:00" }, { repeat: "once", date: "2026-12-17", time: "15:00" }, "2026-12-17T07:00:00.000Z"],
    ["every day", { repeat: "daily", time: "08:00" }, { repeat: "daily", time: "08:00" }, "2026-12-17T00:00:00.000Z"],
    ["on days of the week", { repeat: "weekly", weekdays: [5, 1], time: "08:00" }, { repeat: "weekly", weekdays: [1, 5], time: "08:00" }, "2026-12-18T00:00:00.000Z"],
    ["on all seven", { repeat: "weekly", weekdays: [1, 2, 3, 4, 5, 6, 7], time: "08:00" }, { repeat: "daily", time: "08:00" }, "2026-12-17T00:00:00.000Z"],
    ["every month", { repeat: "monthly", day: 1, time: "09:00" }, { repeat: "monthly", day: 1, time: "09:00" }, "2027-01-01T01:00:00.000Z"],
  ])("%s: on at once, in the owner's own chat and on their clock", async (name, rule, shown, next) => {
    const w = await owned(`tp_${name.replace(/ /g, "_")}`);
    const made = await make(w.owner, { agentId: w.agent.id, what: "告诉我天气", rule });
    expect(made).toMatchObject({ status: 201, json: { agentId: w.agent.id, conversationId: w.conv, where: { own: true, title: null }, rule: shown, what: "告诉我天气", state: "on", next, missed: null, outcome: null, mine: true } });
    expect(await all(w.owner)).toEqual([made.json]);
  });

  it("puts no message in the chat; at its hour the Agent is told what it is always told, with the form's words where the words it had said stand", async () => {
    const w = await owned("tp_words");
    const before = await wire(w.owner, w.conv);
    const words = "看看北京和上海明天的天气，\n要下雨就提醒我带伞";
    const { json: timer } = await make(w.owner, { agentId: w.agent.id, what: `  ${words}\n`, rule: DAILY_9PM });
    expect(timer.what).toBe(words);
    expect(await wire(w.owner, w.conv)).toEqual(before);
    const fact = await comes("2026-12-16T13:00:01Z", "明天北京有雨，带伞。");
    expect(fact).toBe(
      `（系统：主人在 12月16日 让你定时做「${words}」（定时 1），当时的原话是：「${words}」。现在是 12月16日 周三 21:00，到了约定的时间。就做「${words}」这一件事：直接说要说的，不用解释这是按时发的，也不用每次打招呼。）`,
    );
    const answer = (await wire(w.owner, w.conv)).at(-1)!;
    expect(answer).toMatchObject({ text: "明天北京有雨，带伞。", timed: { id: timer.id } });
    // The line under that answer, and a later reply's history, know it as any other.
    expect((await api(app, w.owner, "GET", `/api/conversations/${w.conv}/timers`)).json.timers).toEqual([expect.objectContaining({ id: timer.id, what: words })]);
    await say(w.owner, w.conv, "谢谢");
    gateway.reply("不客气。");
    await app.agentWorker.runOnce();
    expect(textsOf(gateway.calls.at(-1)!).join("\n")).toContain(`（系统：到了主人 12月16日 定的时间 12月16日 周三 21:00：「${words}」）`);
  });

  it("the first thing said after a new topic is known to the next reply, as any answer is — without what the owner had said before it", async () => {
    const w = await owned("tp_topic");
    await does(w, "每天晚上九点提醒我吃药", [{ do: "set", repeat: "daily", time: "21:00", what: "吃药" }]);
    expect((await api(app, w.owner, "POST", `/api/conversations/${w.conv}/topic`, {})).status).toBeLessThan(300);
    // (At its hour it is told whole what it was asked: that is the task.)
    expect(await comes("2026-12-16T13:00:01Z", "该服药了，饭后。")).toContain("每天晚上九点提醒我吃药");
    await say(w.owner, w.conv, "再说一遍？");
    gateway.reply("该服药了。");
    await app.agentWorker.runOnce();
    const shown = textsOf(gateway.calls.at(-1)!).join("\n");
    expect(shown).toContain("（系统：到了主人 12月16日 定的时间 12月16日 周三 21:00，下面是你按时发的。）");
    expect(shown).toContain("该服药了，饭后。");
    expect(shown).not.toContain("吃药");
  });

  it("is one the Agent knows: listed, moved and stopped by its owner's words in the chat", async () => {
    const w = await owned("tp_tool");
    await make(w.owner, { agentId: w.agent.id, what: "提醒我吃药", rule: DAILY_9PM });
    const [listed, moved] = await does(w, "吃药的改成九点半", [{ do: "list" }, { do: "change", number: 1, time: "21:30" }]);
    expect(listed!.timers).toEqual([{ number: 1, rule: DAILY_9PM, what: "提醒我吃药", next: "2026-12-16T21:00+08:00", where: "own" }]);
    expect(moved).toMatchObject({ state: "changed", what: "提醒我吃药", rule: { repeat: "daily", time: "21:30" } });
    const [, stopped] = await does(w, "不用提醒吃药了", [{ do: "list" }, { do: "stop", number: 1 }]);
    expect(stopped).toMatchObject({ state: "stopped" });
    // And 撤销 beside 「已停掉」, as for any.
    const [{ id }] = await all(w.owner);
    expect((await api(app, w.owner, "POST", `/api/timers/${id}/resume`, {})).json).toMatchObject({ state: "on", what: "提醒我吃药" });
  });

  it("stays when a message is taken back, and when the chat has none: it was made from no message", async () => {
    const w = await owned("tp_recall");
    const seq = await say(w.owner, w.conv, "你好");
    gateway.reply("你好。");
    await app.agentWorker.runOnce();
    await make(w.owner, { agentId: w.agent.id, what: "提醒我吃药", rule: DAILY_9PM });
    expect((await api(app, w.owner, "POST", `/api/conversations/${w.conv}/messages/${seq}/recall`, {})).status).toBe(200);
    expect(await all(w.owner)).toEqual([expect.objectContaining({ state: "on", what: "提醒我吃药" })]);
  });

  it("the same request again — its answer lost, two taps at once — is the same timer, as it is by now: nothing done to it since is undone", async () => {
    const w = await owned("tp_twice");
    const body = { id: randomUUID(), agentId: w.agent.id, what: "提醒我吃药", rule: DAILY_9PM };
    const both = await Promise.all([make(w.owner, body), make(w.owner, body)]);
    expect(both.map((r) => [r.status, r.json.id])).toEqual([[201, body.id], [201, body.id]]);
    expect(await change(w.owner, body.id, { what: "提醒我吃维生素", rule: { repeat: "daily", time: "22:00" } })).toMatchObject({ status: 200 });
    expect(await make(w.owner, body)).toMatchObject({ status: 201, json: { id: body.id, what: "提醒我吃维生素", rule: { time: "22:00" } } });
    expect(await all(w.owner)).toEqual([expect.objectContaining({ what: "提醒我吃维生素", rule: { repeat: "daily", time: "22:00" } })]);
    // A once whose moment has come in between: the timer it made, not 「已经过了」.
    const once = { id: randomUUID(), agentId: w.agent.id, what: "给妈妈打电话", rule: { repeat: "once", date: "2026-12-16", time: "15:00" } };
    expect((await make(w.owner, once)).status).toBe(201);
    NOW = new Date("2026-12-16T07:00:30Z");
    expect(await make(w.owner, once)).toMatchObject({ status: 201, json: { id: once.id, state: "on" } });
    // One stopped since is not set going again by it.
    await api(app, w.owner, "POST", `/api/timers/${body.id}/stop`, {});
    expect((await make(w.owner, body)).json).toMatchObject({ id: body.id, state: "stopped" });
    // And nobody else's by its id.
    const other = await owned("tp_twice_x");
    expect((await make(other.owner, { ...body, agentId: other.agent.id })).status).toBe(404);
    expect(await all(other.owner)).toEqual([]);
  });

  it("what cannot be: said by its own code, and nothing is made", async () => {
    const w = await owned("tp_not");
    const refused = async (body: Record<string, unknown>) => {
      const { status, json } = await make(w.owner, { agentId: w.agent.id, what: "提醒我", rule: DAILY_9PM, ...body });
      return [status, json.error];
    };
    expect(await refused({ rule: { repeat: "once", date: "2026-12-16", time: "14:00" } })).toEqual([409, "timer_past"]);
    for (const rule of [
      { repeat: "once", date: "2027-02-29", time: "14:00" },
      { repeat: "once", time: "18:00" },
      { repeat: "weekly", weekdays: [], time: "08:00" },
      { repeat: "monthly", day: 32, time: "08:00" },
      { repeat: "daily", time: "8点" },
      { repeat: "daily", time: "08:00", day: 1 },
    ])
      expect([rule, ...(await refused({ rule }))]).toEqual([rule, 400, "invalid_request"]);
    expect(await refused({ what: "  \n " })).toEqual([400, "invalid_request"]);
    expect(await refused({ what: "字".repeat(SAID_MAX + 1) })).toEqual([400, "invalid_request"]);
    const other = await owned("tp_not_x");
    expect(await refused({ agentId: other.agent.id })).toEqual([404, "not_found"]);
    expect(await all(w.owner)).toEqual([]);
    // As long as it may be, whole.
    expect((await make(w.owner, { agentId: w.agent.id, what: "字".repeat(SAID_MAX), rule: DAILY_9PM })).json.what).toBe("字".repeat(SAID_MAX));
  });

  it("day 31 is the last day of a shorter month", async () => {
    const w = await owned("tp_31");
    NOW = new Date("2027-02-03T00:00:00Z");
    expect((await make(w.owner, { agentId: w.agent.id, what: "交房租", rule: { repeat: "monthly", day: 31, time: "09:00" } })).json).toMatchObject({ rule: { day: 31 }, next: "2027-02-28T01:00:00.000Z" });
  });

  it("an Agent paused may be given one (its moments are skipped until it goes on); one deleted, or one of its owner's own computer, may not; and there is a limit for each", async () => {
    const w = await owned("tp_agent");
    await api(app, w.owner, "POST", `/api/agents/${w.agent.id}/pause`, {});
    expect((await make(w.owner, { agentId: w.agent.id, what: "提醒我吃药", rule: DAILY_9PM })).status).toBe(201);
    await db.query(
      `insert into agent_timers (agent_id, owner_id, conversation_id, n, rule, what, said, next_at)
       select $1, $2, $3, n, '{"repeat":"daily","time":"08:00"}', '事', '话', now() + interval '1 day' from generate_series(2, $4::int) n`,
      [w.agent.id, w.owner.id, w.conv, TIMERS_PER_AGENT],
    );
    expect(await make(w.owner, { agentId: w.agent.id, what: "再来一件", rule: DAILY_9PM })).toMatchObject({ status: 409, json: { error: "timer_full" } });
    // (Every one of them is on the page, however many.)
    expect(await all(w.owner)).toHaveLength(TIMERS_PER_AGENT);
    const elsewhere = await mustCreateAgent(app, w.owner, { model: FAST });
    await db.query("update agents set producer = 'external', model_source = null, site_model_id = null where principal_id = $1", [elsewhere.id]);
    expect(await make(w.owner, { agentId: elsewhere.id, what: "提醒我", rule: DAILY_9PM })).toMatchObject({ status: 409, json: { error: "not_offered" } });
    expect((await api(app, w.owner, "DELETE", `/api/agents/${w.agent.id}`)).status).toBeLessThan(300);
    expect(await make(w.owner, { agentId: w.agent.id, what: "提醒我", rule: DAILY_9PM })).toMatchObject({ status: 409, json: { error: "agent_deleted" } });
    // Its timers ended with it, and are no longer on the page.
    expect(await all(w.owner)).toEqual([]);
  });
});

describe("the list of all", () => {
  it("those of every Agent of mine, next to come first, then what ended, the latest first; never anybody else's", async () => {
    const w = await owned("tp_all");
    const second = await mustCreateAgent(app, w.owner, { model: FAST, handle: "tpallb" });
    const member = await signUp(app, "tp_all_m");
    const g = await group(app, w.owner, "打卡群", [member, await signUp(app, "tp_all_n")]);
    expect((await api(app, w.owner, "POST", `/api/conversations/${g}/members`, { principalId: second.id })).status).toBe(201);
    await does({ owner: w.owner, conv: g }, "@tpallb 每晚八点提醒大家打卡", [{ do: "set", repeat: "daily", time: "20:00", what: "提醒大家打卡" }]);
    await make(w.owner, { agentId: w.agent.id, what: "明早的事", rule: { repeat: "daily", time: "08:00" } });
    await make(w.owner, { agentId: second.id, what: "今晚的事", rule: { repeat: "daily", time: "18:00" } });
    const ended = [];
    for (const what of ["先停的", "后停的"]) {
      const { json } = await make(w.owner, { agentId: w.agent.id, what, rule: DAILY_9PM });
      await api(app, w.owner, "POST", `/api/timers/${json.id}/stop`, {});
      ended.push(json.id);
    }
    expect((await all(w.owner)).map((t) => [t.what, t.agentId, t.where.own ? null : t.where.title, t.state])).toEqual([
      ["今晚的事", second.id, null, "on"],
      ["提醒大家打卡", second.id, "打卡群", "on"],
      ["明早的事", w.agent.id, null, "on"],
      ["后停的", w.agent.id, null, "stopped"],
      ["先停的", w.agent.id, null, "stopped"],
    ]);
    // One Agent's page is its part of the same list.
    expect((await api(app, w.owner, "GET", `/api/agents/${w.agent.id}/timers`)).json.timers.map((t: any) => t.what)).toEqual(["明早的事", "后停的", "先停的"]);
    expect(await all(member)).toEqual([]);
    expect((await api(app, null, "GET", "/api/timers")).status).toBe(401);
    // One stopped of itself has no next moment: it stands with those that run, last of them.
    await db.query("update agent_timers set state = 'paused', why = 'unread', next_at = null where what = 'x' or id = (select id from agent_timers where agent_id = $1 and state = 'on')", [w.agent.id]);
    expect((await all(w.owner)).map((t) => t.state)).toEqual(["on", "on", "paused", "stopped", "stopped"]);
  });
});

describe("改 on the page: the words and the rule", () => {
  it("one set in the chat: the Agent is told the new words alone from then on; the message it was set from taken back still ends it", async () => {
    const w = await owned("tp_edit");
    const seq = await say(w.owner, w.conv, "每天晚上九点提醒我吃药");
    gateway.callTools([{ name: TIMER, input: { do: "set", repeat: "daily", time: "21:00", what: "吃药" } }]).reply("好。");
    await app.agentWorker.runOnce();
    const [{ id }] = await all(w.owner);
    const changed = await change(w.owner, id, { what: "提醒我吃维生素", rule: { repeat: "weekly", weekdays: [3], time: "21:30" } });
    expect(changed).toMatchObject({ status: 200, json: { id, what: "提醒我吃维生素", rule: { repeat: "weekly", weekdays: [3], time: "21:30" }, next: "2026-12-16T13:30:00.000Z", state: "on" } });
    const fact = await comes("2026-12-16T13:30:01Z", "该吃维生素了。");
    expect(fact).toContain("让你定时做「提醒我吃维生素」（定时 1），当时的原话是：「提醒我吃维生素」");
    expect(fact).not.toContain("吃药");
    expect((await api(app, w.owner, "POST", `/api/conversations/${w.conv}/messages/${seq}/recall`, {})).status).toBe(200);
    expect(await all(w.owner)).toEqual([expect.objectContaining({ id, state: "stopped" })]);
  });

  it("the time alone keeps what the owner had said; the words alone keep the next moment, also of one that is due and has yet to come", async () => {
    const w = await owned("tp_parts");
    await does(w, "每天晚上九点提醒我吃药，饭后吃", [{ do: "set", repeat: "daily", time: "21:00", what: "吃药" }]);
    const [{ id }] = await all(w.owner);
    expect((await change(w.owner, id, { what: "吃药", rule: { repeat: "daily", time: "20:00" } })).json).toMatchObject({ what: "吃药", next: "2026-12-16T12:00:00.000Z" });
    expect(await comes("2026-12-16T12:00:01Z", "该吃药了。")).toContain("让你定时做「吃药」（定时 1），当时的原话是：「每天晚上九点提醒我吃药，饭后吃」");
    const { json: once } = await make(w.owner, { agentId: w.agent.id, what: "给妈妈打电话", rule: { repeat: "once", date: "2026-12-17", time: "15:00" } });
    NOW = new Date("2026-12-17T07:00:20Z");
    expect(await change(w.owner, once.id, { what: "给爸爸打电话", rule: once.rule })).toMatchObject({ status: 200, json: { what: "给爸爸打电话", next: once.next } });
    // Nothing changed: nothing is.
    expect((await change(w.owner, once.id, { what: "给爸爸打电话", rule: once.rule })).status).toBe(200);
  });

  it("one of the two alone: what is not sent stays as it is by now, whoever changed it since; a paused one goes on by either", async () => {
    const w = await owned("tp_alone");
    const { json: timer } = await make(w.owner, { agentId: w.agent.id, what: "告诉我天气", rule: DAILY_9PM });
    // Two devices that opened the same form: one changes the words, the other the time.
    expect((await change(w.owner, timer.id, { what: "告诉我北京的天气" })).json).toMatchObject({ what: "告诉我北京的天气", rule: DAILY_9PM, next: timer.next });
    expect((await change(w.owner, timer.id, { rule: { repeat: "weekly", weekdays: [3], time: "20:00" } })).json).toMatchObject({ what: "告诉我北京的天气", rule: { repeat: "weekly", weekdays: [3], time: "20:00" } });
    expect((await change(w.owner, timer.id, {})).status).toBe(400);
    await db.query("update agent_timers set state = 'paused', why = 'unread', next_at = null where id = $1", [timer.id]);
    expect((await change(w.owner, timer.id, { what: "告诉我上海的天气" })).json).toMatchObject({ state: "on", what: "告诉我上海的天气", rule: { repeat: "weekly" }, next: "2026-12-16T12:00:00.000Z" });
  });

  it("what was done stays what it was: 「最近做了什么」 goes on saying the words of each moment, and a once says 已做完 for its own answer alone", async () => {
    const w = await owned("tp_record");
    const { json: timer } = await make(w.owner, { agentId: w.agent.id, what: "告诉我天气", rule: DAILY_9PM });
    const done = async () =>
      ((await api(app, w.owner, "GET", `/api/agents/${w.agent.id}/activity`)).json.items as any[]).filter((i) => i.kind === "timed").map((i) => [i.what, i.count]);
    for (const day of [16, 17]) await comes(`2026-12-${day}T13:00:01Z`, "晴。");
    // (Another hour is no other thing to do.)
    NOW = new Date("2026-12-18T01:00:00Z");
    await change(w.owner, timer.id, { rule: { repeat: "daily", time: "20:00" } });
    await comes("2026-12-18T12:00:01Z", "晴。");
    NOW = new Date("2026-12-19T01:00:00Z");
    await change(w.owner, timer.id, { what: "交房租", rule: { repeat: "once", date: "2026-12-19", time: "15:00" } });
    expect(await done()).toEqual([["告诉我天气", 3]]);
    expect(await app.timers.tick(new Date("2026-12-19T07:00:01Z"))).toBe(1);
    expect(await all(w.owner)).toEqual([expect.objectContaining({ state: "done", outcome: "pending" })]);
    gateway.reply("今天交房租。");
    await app.agentWorker.runOnce();
    expect(await all(w.owner)).toEqual([expect.objectContaining({ state: "done", outcome: "posted" })]);
    expect(await done()).toEqual([["交房租", 1], ["告诉我天气", 3]]);
  });

  it("in a group: who could read it asked for reads the new words, its Agent says them there", async () => {
    const w = await owned("tp_group");
    const agent = await mustCreateAgent(app, w.owner, { model: FAST, handle: "tpgroup" });
    const member = await signUp(app, "tp_group_m");
    const g = await group(app, w.owner, "打卡群", [member, await signUp(app, "tp_group_n")]);
    await api(app, w.owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id });
    await does({ owner: w.owner, conv: g }, "@tpgroup 每晚九点提醒大家打卡", [{ do: "set", repeat: "daily", time: "21:00", what: "提醒大家打卡" }]);
    const [{ id }] = await all(w.owner);
    expect((await change(member, id, { what: "别的", rule: DAILY_9PM })).status).toBe(404);
    expect((await change(w.owner, id, { what: "提醒大家交周报", rule: DAILY_9PM })).json).toMatchObject({ what: "提醒大家交周报", where: { own: false, title: "打卡群" } });
    expect((await api(app, member, "GET", `/api/conversations/${g}/timers`)).json.timers).toEqual([expect.objectContaining({ what: "提醒大家交周报" })]);
    expect(await comes("2026-12-16T13:00:01Z", "大家交周报。")).toContain("就做「提醒大家交周报」这一件事");
  });

  it("one that stopped of itself, unread, goes on by it and is counted anew", async () => {
    const w = await owned("tp_paused");
    const { json: timer } = await make(w.owner, { agentId: w.agent.id, what: "提醒我吃药", rule: DAILY_9PM });
    for (const day of [16, 17, 18, 19]) await comes(`2026-12-${day}T13:00:01Z`, "该吃药了。");
    expect(await all(w.owner)).toEqual([expect.objectContaining({ state: "paused", why: "unread", next: null })]);
    NOW = new Date("2026-12-20T01:00:00Z");
    expect((await change(w.owner, timer.id, { what: "提醒我吃药", rule: { repeat: "daily", time: "20:00" } })).json).toMatchObject({ state: "on", next: "2026-12-20T12:00:00.000Z" });
    expect(await comes("2026-12-20T12:00:01Z", "该吃药了。")).not.toContain("主人都还没看");
  });

  it("a change starts the count of unread answers anew; and a once does its one thing, however much went unread", async () => {
    const w = await owned("tp_unread");
    const { json: timer } = await make(w.owner, { agentId: w.agent.id, what: "提醒我吃药", rule: DAILY_9PM });
    for (const day of [16, 17, 18]) await comes(`2026-12-${day}T13:00:01Z`, "该吃药了。");
    NOW = new Date("2026-12-19T01:00:00Z");
    await change(w.owner, timer.id, { rule: { repeat: "daily", time: "20:00" } });
    for (const day of [19, 20, 21]) expect(await comes(`2026-12-${day}T12:00:01Z`, "该吃药了。")).not.toContain("主人都还没看");
    NOW = new Date("2026-12-22T01:00:00Z");
    await change(w.owner, timer.id, { what: "交房租", rule: { repeat: "once", date: "2026-12-22", time: "15:00" } });
    await db.query("update agent_timers set unread_from = '2000-01-01' where id = $1", [timer.id]);
    expect(await comes("2026-12-22T07:00:01Z", "今天交房租。")).toContain("就做「交房租」这一件事");
    expect(await all(w.owner)).toEqual([expect.objectContaining({ state: "done", outcome: "posted", why: null })]);
  });

  it("refused as 改 in the chat is: a moment past, one that ended, the same one twice, no rule at all; and that one field still stands", async () => {
    const w = await owned("tp_refuse");
    await does(w, "每天早上八点提醒我吃药和浇花", [
      { do: "set", repeat: "daily", time: "08:00", what: "吃药" },
      { do: "set", repeat: "daily", time: "08:00", what: "浇花" },
    ]);
    const flowers = (await all(w.owner)).find((t) => t.what === "浇花");
    const refused = async (body: unknown) => {
      const { status, json } = await change(w.owner, flowers.id, body);
      return [status, json.error];
    };
    const EIGHT = { repeat: "daily", time: "08:00" };
    expect(await refused({ what: "吃药", rule: EIGHT })).toEqual([409, "timer_same"]);
    expect(await refused({ what: "浇花", rule: { repeat: "once", date: "2026-12-16", time: "08:00" } })).toEqual([409, "timer_past"]);
    expect(await refused({ what: "", rule: EIGHT })).toEqual([400, "invalid_request"]);
    expect(await refused({ what: "浇花", rule: { repeat: "weekly", time: "08:00" } })).toEqual([400, "invalid_request"]);
    expect(await refused({ time: "09:00", date: "2026-12-20" })).toEqual([400, "invalid_request"]);
    expect(await refused({ time: "九点" })).toEqual([400, "invalid_request"]);
    expect((await change(w.owner, flowers.id, { time: "09:00" })).json).toMatchObject({ what: "浇花", rule: { time: "09:00" } });
    await api(app, w.owner, "POST", `/api/timers/${flowers.id}/stop`, {});
    expect(await refused({ what: "浇花", rule: EIGHT })).toEqual([409, "timer_ended"]);
  });
});
