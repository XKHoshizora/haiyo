import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { StoredMessage } from "../src/messages/model.ts";
import type { ModelCall } from "../src/models/gateway.ts";
import { estimateTokens } from "../src/metering/tokens.ts";
import { TIMER, timerSpec, TIMER_NOTES } from "../src/agents/timers/words.ts";
import { TIMERS_PER_AGENT } from "../src/agents/timers/store.ts";
import { dueTimers, fireTimer } from "../src/agents/timers/fire.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";

/**
 * An Agent does something at a set time (docs/design/2026-12-16-agents-that-do-work.md, step 2 as built; agents/timers): the `timer`
 * tool, the worker at the hour, the reply it makes and what it is shown, the line's routes, on the real port, toolbox, worker and
 * database, with the scripted chat model. Every clock is given: the tool's (`timersNow`) and each pass of the worker (`tick(now)`).
 * The owner lives in Shanghai; "now" is Wednesday 2026-12-16 14:05 there.
 */
const gateway = scriptedGateway();
let NOW = new Date("2026-12-16T06:05:00Z");
const { app, db } = useApp({ env: { ...SITE_ENV, SITE_TIMEZONE: "Asia/Shanghai" }, models: gateway, agentWorker: false, tools: true, timersNow: () => NOW });

const published: StoredMessage[] = [];
let listening = false;
/** Every message the app publishes from now on, with what the notifier is told of it (`alertSeats`). */
const listen = () => {
  if (listening) return;
  listening = true;
  app.deps.conversations.onMessages((messages) => void published.push(...messages));
};
beforeEach(() => {
  NOW = new Date("2026-12-16T06:05:00Z");
  published.length = 0;
});
afterEach(() => {
  expect(gateway.pending()).toBe(0);
  (gateway.calls as ModelCall[]).length = 0;
});

const FAST = { source: "site", id: "fast" } as const;
const MONDAY_8 = "2026-12-21T00:00:00.000Z";
let txn = 0;
const say = async (who: Actor, conv: string, text: string): Promise<number> => {
  const sent = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `tm${++txn}` });
  if (sent.status !== 201) throw new Error(`say: ${sent.status} ${JSON.stringify(sent.json)}`);
  return sent.json.message.seq as number;
};
const inShanghai = (who: Actor) =>
  db.query("insert into accounts (principal_id, time_zone) values ($1, 'Asia/Shanghai') on conflict (principal_id) do update set time_zone = excluded.time_zone", [who.id]);
async function owned(name: string, over: Record<string, unknown> = {}) {
  const owner = await signUp(app, name);
  await inShanghai(owner);
  const agent = await mustCreateAgent(app, owner, { model: FAST, persona: "简短地回答。", ...over });
  return { owner, agent, conv: agent.conversationId as string };
}
async function grouped(name: string, handle: string) {
  const owner = await signUp(app, name);
  await inShanghai(owner);
  const member = await signUp(app, `${name}_m`);
  const agent = await mustCreateAgent(app, owner, { model: FAST, persona: "简短。", handle });
  const g = await group(app, owner, "打卡群", [member, await signUp(app, `${name}_n`)]);
  expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
  return { owner, member, agent, conv: g };
}
const textsOf = (call: ModelCall): string[] => call.messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])));
const lastUser = (call: ModelCall): string => {
  const m = [...call.messages].reverse().find((x) => x.role === "user")!;
  return m.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("");
};
const resultsOf = (call: ModelCall) => (call.steps ?? []).at(-1)!.results.map((r) => r.output as Record<string, any>);
const timersOf = async (agentId: string) =>
  (await db.query<{ id: string; n: number; rule: any; what: string; said: string; state: string; why: string | null; next_at: Date | null; missed: string | null; conversation_id: string }>(
    "select id, n, rule, what, said, state, why, next_at, missed, conversation_id from agent_timers where agent_id = $1 order by n",
    [agentId],
  )).rows;
const runsOf = async (agentId: string) =>
  (await db.query<{ id: string; status: string; error: string | null; triggered_by: string; lane: string; caller_id: string; call_seqs: string[]; timed: any }>(
    "select id, status, error, triggered_by, lane, caller_id, call_seqs::text[] as call_seqs, timed from agent_runs where agent_id = $1 and triggered_by = 'timed' order by created_at",
    [agentId],
  )).rows;
const wire = async (who: Actor, conv: string) => (await api(app, who, "GET", `/api/conversations/${conv}/messages`)).json.messages as Array<Record<string, any>>;

/** The owner asks for a timer and the Agent's reply sets it (`call`), answering `answer`. */
async function sets(w: { owner: Actor; conv: string }, text: string, call: Record<string, unknown>, answer = "好，下周一开始。") {
  await say(w.owner, w.conv, text);
  gateway.callTools([{ name: TIMER, input: call }]).reply(answer);
  expect(await app.agentWorker.runOnce()).toBe(true);
  return resultsOf(gateway.calls.at(-1)!)[0]!;
}
const WEEKLY = { do: "set", repeat: "weekly", weekdays: [1], time: "08:00", what: "这周的天气" };

describe("the tool as it is offered", () => {
  it("to a reply in its owner's chat and in a group, after the other tools; never to a timer's own reply; and what it costs", async () => {
    const w = await owned("tm_offer");
    await say(w.owner, w.conv, "你好");
    gateway.reply("你好。");
    await app.agentWorker.runOnce();
    const own = gateway.calls[0]!.tools!.map((t) => t.name);
    expect(own.at(-1)).toBe(TIMER);
    expect(gateway.calls[0]!.tools!.find((t) => t.name === TIMER)).toEqual(timerSpec);

    const g = await grouped("tm_offer_g", "tmoffer");
    await say(g.member, g.conv, "@tmoffer 你好");
    gateway.reply("你好。");
    await app.agentWorker.runOnce();
    expect(gateway.calls.at(-1)!.tools!.map((t) => t.name)).toContain(TIMER);

    await sets(w, "每周一早上八点告诉我这周的天气", WEEKLY);
    await app.timers.tick(new Date(MONDAY_8));
    gateway.reply("早。周三有雨。");
    await app.agentWorker.runOnce();
    expect(gateway.calls.at(-1)!.tools!.map((t) => t.name)).not.toContain(TIMER);
    // What the tool's definition costs every reply it is offered to, by the service's own estimate (reported with the lane).
    const tokens = estimateTokens(JSON.stringify(timerSpec), 1);
    console.log(`timer tool definition: ${tokens} tokens (estimate)`);
    expect(tokens).toBeLessThan(700);
  });
});

describe("understanding the time", () => {
  it("every Monday at eight: the next moment in the OWNER's zone, said back in words with the present; the owner's sentence and the Agent's note kept", async () => {
    const w = await owned("tm_weekly");
    const out = await sets(w, "每周一早上八点告诉我这周的天气", WEEKLY);
    expect(out).toMatchObject({ state: "set", number: 1, when: "每周一 8:00", next: "12月21日 周一 8:00", now: "12月16日 周三 14:05", note: TIMER_NOTES.set });
    const [timer] = await timersOf(w.agent.id);
    expect(timer).toMatchObject({ n: 1, rule: { repeat: "weekly", weekdays: [1], time: "08:00" }, what: "这周的天气", said: "每周一早上八点告诉我这周的天气", state: "on" });
    expect(timer!.next_at!.toISOString()).toBe(MONDAY_8);
    // The reply that set it names it: the line goes under it, for whoever reads the reply.
    const reply = (await wire(w.owner, w.conv)).at(-1)!;
    expect(reply.timers).toEqual([timer!.id]);
    const line = (await api(app, w.owner, "GET", `/api/conversations/${w.conv}/timers`)).json.timers;
    expect(line).toEqual([expect.objectContaining({ id: timer!.id, words: "每周一 8:00", what: "这周的天气", state: "on", next: MONDAY_8, mine: true, repeat: "weekly", time: "08:00" })]);
  });

  it("once: tomorrow at three, or in twenty minutes; a time already past is not set and is said to be past", async () => {
    const w = await owned("tm_once");
    const tomorrow = await sets(w, "明天下午三点提醒我给妈妈打电话", { do: "set", repeat: "once", date: "2026-12-17", time: "15:00", what: "给妈妈打电话" }, "好，明天下午三点提醒你。");
    expect(tomorrow).toMatchObject({ state: "set", when: "12月17日 周四 15:00", next: "12月17日 周四 15:00" });
    const soon = await sets(w, "二十分钟后叫我", { do: "set", repeat: "once", in_minutes: 20, what: "叫你" }, "好。");
    expect(soon).toMatchObject({ state: "set", next: "12月16日 周三 14:25" });
    const past = await sets(w, "今天上午十点提醒我", { do: "set", repeat: "once", time: "10:00" }, "上午十点已经过了。");
    expect(past).toMatchObject({ state: "past", now: "12月16日 周三 14:05", note: TIMER_NOTES.past });
    expect((await timersOf(w.agent.id)).map((t) => t.what)).toEqual(["给妈妈打电话", "叫你"]);
  });

  it("a shape it cannot read is answered with what is missing, and nothing is set", async () => {
    const w = await owned("tm_bad");
    expect(await sets(w, "每十分钟提醒我喝水", { do: "set", repeat: "hourly", time: "08:00" }, "我最细只能每天定时。")).toMatchObject({ error: expect.stringContaining("repeat") });
    expect(await sets(w, "每周提醒我", { do: "set", repeat: "weekly", time: "08:00" }, "哪天？")).toMatchObject({ error: expect.stringContaining("weekdays") });
    expect(await sets(w, "早上提醒我", { do: "set", repeat: "daily", time: "早上" }, "几点？")).toMatchObject({ error: expect.stringContaining("HH:MM") });
    expect(await timersOf(w.agent.id)).toEqual([]);
  });

  it("the same sentence asking for the same rule again (a retry, a second call) is the same timer; the owner's words change and stop it by its number", async () => {
    const w = await owned("tm_change");
    await say(w.owner, w.conv, "每天晚上九点提醒我吃药");
    gateway.callTools([{ name: TIMER, input: { do: "set", repeat: "daily", time: "21:00", what: "吃药" } }, { name: TIMER, input: { do: "set", repeat: "daily", time: "21:00", what: "吃药" } }]).reply("好。");
    await app.agentWorker.runOnce();
    expect(await timersOf(w.agent.id)).toHaveLength(1);
    const changed = await sets(w, "改成九点半吧", { do: "change", number: 1, time: "21:30" }, "改好了。");
    expect(changed).toMatchObject({ state: "changed", when: "每天 21:30", next: "12月16日 周三 21:30" });
    const listed = await sets(w, "我定了哪些？", { do: "list" }, "一件。");
    expect(listed.timers).toEqual([{ number: 1, when: "每天 21:30", what: "吃药", next: "12月16日 周三 21:30", where: "私聊" }]);
    const stopped = await sets(w, "不用提醒了", { do: "stop", number: 1 }, "停了。");
    expect(stopped).toMatchObject({ state: "stopped", number: 1 });
    expect(await timersOf(w.agent.id)).toEqual([expect.objectContaining({ state: "stopped", why: "owner", next_at: null })]);
    expect((await wire(w.owner, w.conv)).at(-1)!.timers).toHaveLength(1);
  });
});

describe("who", () => {
  it("in a group: the owner's own words set one there; a member asking is told it is the owner's alone, and nothing is set or stopped", async () => {
    const g = await grouped("tm_who", "tmwho");
    const out = await sets({ owner: g.member, conv: g.conv }, "@tmwho 每晚九点提醒大家打卡", { do: "set", repeat: "daily", time: "21:00", what: "提醒大家打卡" }, "这个得我的主人来定。");
    expect(out).toEqual({ state: "owner_only", note: TIMER_NOTES.owner_only });
    expect(await timersOf(g.agent.id)).toEqual([]);
    const own = await sets(g, "@tmwho 每晚九点提醒大家打卡", { do: "set", repeat: "daily", time: "21:00", what: "提醒大家打卡" }, "好，每晚九点。");
    expect(own).toMatchObject({ state: "set", when: "每天 21:00" });
    expect((await timersOf(g.agent.id))[0]).toMatchObject({ conversation_id: g.conv, state: "on" });
    expect(await sets({ owner: g.member, conv: g.conv }, "@tmwho 别提醒了", { do: "stop", number: 1 }, "得主人说。")).toMatchObject({ state: "owner_only" });
    expect((await timersOf(g.agent.id))[0]!.state).toBe("on");
    // A member sees the line and may stop it there; somebody outside the group cannot even see it.
    const seen = (await api(app, g.member, "GET", `/api/conversations/${g.conv}/timers`)).json.timers;
    expect(seen).toEqual([expect.objectContaining({ words: "每天 21:00", mine: false })]);
    const stranger = await signUp(app, "tm_who_x");
    expect((await api(app, stranger, "GET", `/api/conversations/${g.conv}/timers`)).status).toBe(404);
    expect((await api(app, stranger, "POST", `/api/timers/${seen[0].id}/stop`, {})).status).toBe(404);
    expect((await api(app, g.member, "PATCH", `/api/timers/${seen[0].id}`, { time: "20:00" })).status).toBe(404);
    const stop = await api(app, g.member, "POST", `/api/timers/${seen[0].id}/stop`, {});
    expect(stop.status).toBe(200);
    expect(stop.json).toMatchObject({ state: "stopped", why: "member" });
  });
});

describe("at the hour", () => {
  it("an ordinary reply of the owner's lane, in the same room, shown the owner's sentence as the fact it is; marked as come by itself; ringing as any message; the timer moves to next week", async () => {
    const w = await owned("tm_hour");
    await sets(w, "每周一早上八点告诉我这周的天气", WEEKLY);
    listen();
    expect(await app.timers.tick(new Date("2026-12-20T23:59:59Z"))).toBe(0);
    expect(await app.timers.tick(new Date("2026-12-21T00:00:05Z"))).toBe(1);
    const [run] = await runsOf(w.agent.id);
    expect(run).toMatchObject({ status: "queued", triggered_by: "timed", lane: "own", caller_id: w.owner.id, call_seqs: [] });
    gateway.reply("早。周三有雨，带伞。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    const call = gateway.calls.at(-1)!;
    const fact = lastUser(call);
    expect(fact).toContain("（系统：主人在 12月16日 对你说过：「每周一早上八点告诉我这周的天气」");
    expect(fact).toContain("现在是 12月21日 周一 8:00，到了约定的时间");
    expect(fact).toContain("不用解释这是按时发的");
    // Never as if the owner had just written: the owner's message is shown once, where it was said.
    expect(textsOf(call).filter((t) => t === "每周一早上八点告诉我这周的天气")).toHaveLength(1);
    const answer = (await wire(w.owner, w.conv)).at(-1)!;
    expect(answer).toMatchObject({ text: "早。周三有雨，带伞。", timed: { id: run!.timed.id, at: MONDAY_8 } });
    expect(published.find((m) => m.body.text === "早。周三有雨，带伞。")?.alertSeats).toHaveLength(1);
    expect((await timersOf(w.agent.id))[0]!.next_at!.toISOString()).toBe("2026-12-28T00:00:00.000Z");
    // A later reply sees the fact before the answer, in the system's voice.
    await say(w.owner, w.conv, "谢谢");
    gateway.reply("不客气。");
    await app.agentWorker.runOnce();
    const later = textsOf(gateway.calls.at(-1)!);
    const at = later.findIndex((t) => t.includes("（系统：到了主人 12月16日 定的时间 12月21日 周一 8:00"));
    expect(at).toBeGreaterThan(-1);
    expect(later.slice(at + 1).join("\n")).toContain("早。周三有雨，带伞。");
  });

  it("in a group: the reply goes to the group, for everyone there", async () => {
    const g = await grouped("tm_hour_g", "tmhourg");
    await sets(g, "@tmhourg 每晚九点提醒大家打卡", { do: "set", repeat: "daily", time: "21:00", what: "提醒大家打卡" }, "好。");
    listen();
    expect(await app.timers.tick(new Date("2026-12-16T13:00:01Z"))).toBe(1);
    gateway.reply("九点了，大家记得打卡。");
    await app.agentWorker.runOnce();
    expect(lastUser(gateway.calls.at(-1)!)).toContain("现在是 12月16日 周三 21:00");
    const seen = (await wire(g.member, g.conv)).at(-1)!;
    expect(seen).toMatchObject({ text: "九点了，大家记得打卡。", timed: { at: "2026-12-16T13:00:00.000Z" } });
    expect(published.find((m) => m.body.text === "九点了，大家记得打卡。")?.alertSeats).toHaveLength(3);
  });

  it("exactly once, with two passes at the same moment; a service down for three days fires once, late, and counts the next moment from now", async () => {
    const w = await owned("tm_once_only");
    await sets(w, "每天晚上九点提醒我吃药", { do: "set", repeat: "daily", time: "21:00", what: "吃药" }, "好。");
    const late = new Date("2026-12-19T15:00:00Z");
    // Two processes' workers at once (two transactions on the same due timer): one makes the reply, the other finds it gone.
    const [due] = await dueTimers(db, late, 10);
    const fired = await Promise.all([db.tx((t) => fireTimer(t, app.deps.config, due!, late)), db.tx((t) => fireTimer(t, app.deps.config, due!, late))]);
    expect(fired.map((f) => Object.keys(f)[0]).sort()).toEqual(["gone", "queued"]);
    // And one more pass at that moment does nothing more.
    expect(await app.timers.tick(late)).toBe(0);
    expect(await runsOf(w.agent.id)).toHaveLength(1);
    expect((await timersOf(w.agent.id))[0]!.next_at!.toISOString()).toBe("2026-12-20T13:00:00.000Z");
    gateway.reply("该吃药了。");
    await app.agentWorker.runOnce();
    expect(lastUser(gateway.calls.at(-1)!)).toContain("约定的时间是 12月16日 周三 21:00，现在是 12月19日 周六 23:00，晚了一些");
  });

  it("waits its turn behind a reply under way there, then comes", async () => {
    const w = await owned("tm_busy");
    await sets(w, "每天晚上九点提醒我吃药", { do: "set", repeat: "daily", time: "21:00", what: "吃药" }, "好。");
    await say(w.owner, w.conv, "在吗");
    expect(await app.timers.tick(new Date("2026-12-16T13:00:01Z"))).toBe(0);
    gateway.reply("在。");
    await app.agentWorker.runOnce();
    expect(await app.timers.tick(new Date("2026-12-16T13:00:20Z"))).toBe(1);
    gateway.reply("该吃药了。");
    await app.agentWorker.runOnce();
    expect((await wire(w.owner, w.conv)).at(-1)).toMatchObject({ text: "该吃药了。", timed: expect.any(Object) });
  });

  it("an owner's message while the timer's reply is queued waits for it and gets its own reply after", async () => {
    const w = await owned("tm_fold");
    await sets(w, "每天晚上九点提醒我吃药", { do: "set", repeat: "daily", time: "21:00", what: "吃药" }, "好。");
    expect(await app.timers.tick(new Date("2026-12-16T13:00:01Z"))).toBe(1);
    await say(w.owner, w.conv, "顺便问一下明天天气");
    gateway.reply("该吃药了。");
    await app.agentWorker.runOnce();
    expect(lastUser(gateway.calls.at(-1)!)).toContain("（系统：主人在");
    gateway.reply("明天晴。");
    await app.agentWorker.runOnce();
    expect(lastUser(gateway.calls.at(-1)!)).toContain("顺便问一下明天天气");
    expect((await wire(w.owner, w.conv)).slice(-2).map((m) => m.text)).toEqual(["该吃药了。", "明天晴。"]);
  });

  it("paused: that moment is skipped quietly and the list says so; deleted, left the group, group gone: the timer stops", async () => {
    const w = await owned("tm_paused");
    await sets(w, "每天晚上九点提醒我吃药", { do: "set", repeat: "daily", time: "21:00", what: "吃药" }, "好。");
    expect((await api(app, w.owner, "POST", `/api/agents/${w.agent.id}/pause`, {})).status).toBe(200);
    expect(await app.timers.tick(new Date("2026-12-16T13:00:01Z"))).toBe(0);
    expect(await runsOf(w.agent.id)).toEqual([]);
    expect((await timersOf(w.agent.id))[0]).toMatchObject({ state: "on", missed: "paused" });
    const listed = (await api(app, w.owner, "GET", `/api/agents/${w.agent.id}/timers`)).json.timers[0];
    expect(listed).toMatchObject({ missed: "paused", next: "2026-12-17T13:00:00.000Z" });

    const g = await grouped("tm_left", "tmleft");
    await sets(g, "@tmleft 每晚九点提醒大家打卡", { do: "set", repeat: "daily", time: "21:00", what: "打卡" }, "好。");
    expect((await api(app, g.owner, "DELETE", `/api/conversations/${g.conv}/members/${g.agent.id}`)).status).toBe(200);
    await app.timers.tick(new Date("2026-12-16T13:00:01Z"));
    expect((await timersOf(g.agent.id))[0]).toMatchObject({ state: "stopped", why: "left" });

    const d = await owned("tm_deleted");
    await sets(d, "每天晚上九点提醒我吃药", { do: "set", repeat: "daily", time: "21:00", what: "吃药" }, "好。");
    expect((await api(app, d.owner, "DELETE", `/api/agents/${d.agent.id}`)).status).toBe(200);
    await app.timers.tick(new Date("2026-12-16T13:00:01Z"));
    expect((await timersOf(d.agent.id))[0]).toMatchObject({ state: "stopped", why: "deleted" });

    const c = await grouped("tm_gone", "tmgone");
    await sets(c, "@tmgone 每晚九点提醒大家打卡", { do: "set", repeat: "daily", time: "21:00", what: "打卡" }, "好。");
    await db.query("update conversations set closed_at = now() where id = $1", [c.conv]);
    await app.timers.tick(new Date("2026-12-16T13:00:01Z"));
    expect((await timersOf(c.agent.id))[0]).toMatchObject({ state: "stopped", why: "gone" });
  });

  it("an owner without points: nothing is shown in the room, the run ends quietly, and the list says points were short", async () => {
    const w = await owned("tm_points", { model: { source: "site", id: "thinker" } });
    // (Its setting reply ran on the free model; the timer's own reply is on the paid one, and this account holds nothing.)
    await db.query("update agents set site_model_id = 'fast' where principal_id = $1", [w.agent.id]);
    await sets(w, "每天晚上九点提醒我吃药", { do: "set", repeat: "daily", time: "21:00", what: "吃药" }, "好。");
    await db.query("update agents set site_model_id = 'thinker' where principal_id = $1", [w.agent.id]);
    expect(await app.timers.tick(new Date("2026-12-16T13:00:01Z"))).toBe(1);
    await app.agentWorker.runOnce();
    expect(await runsOf(w.agent.id)).toEqual([expect.objectContaining({ status: "cancelled", error: null })]);
    expect((await wire(w.owner, w.conv)).at(-1)!.text).toBe("好。");
    expect((await api(app, w.owner, "GET", `/api/conversations/${w.conv}/run`)).json.run).toMatchObject({ status: "cancelled" });
    expect((await timersOf(w.agent.id))[0]).toMatchObject({ state: "on", missed: "points" });
  });

  it("memory off changes nothing: the timer keeps the owner's sentence itself", async () => {
    const w = await owned("tm_nomemory");
    expect((await api(app, w.owner, "PATCH", `/api/agents/${w.agent.id}`, { memory: false })).status).toBe(200);
    await sets(w, "每天晚上九点提醒我吃药", { do: "set", repeat: "daily", time: "21:00", what: "吃药" }, "好。");
    expect(await app.timers.tick(new Date("2026-12-16T13:00:01Z"))).toBe(1);
    gateway.reply("该吃药了。");
    await app.agentWorker.runOnce();
    expect(lastUser(gateway.calls.at(-1)!)).toContain("「每天晚上九点提醒我吃药」");
  });
});

describe("it goes unread", () => {
  it("after three answers in a row its owner has not opened, the next one stops and says so once, with 继续; a read in between starts the count again", async () => {
    const w = await owned("tm_unread");
    await sets(w, "每天晚上九点提醒我吃药", { do: "set", repeat: "daily", time: "21:00", what: "吃药" }, "好。");
    const fire = async (iso: string, text: string) => {
      expect(await app.timers.tick(new Date(iso))).toBe(1);
      gateway.reply(text);
      await app.agentWorker.runOnce();
    };
    await fire("2026-12-16T13:00:01Z", "该吃药了 1");
    await fire("2026-12-17T13:00:01Z", "该吃药了 2");
    // The owner opened the chat: the count starts again.
    const seq = (await wire(w.owner, w.conv)).at(-1)!.seq;
    expect((await api(app, w.owner, "POST", `/api/conversations/${w.conv}/read`, { seq })).status).toBe(200);
    await fire("2026-12-18T13:00:01Z", "该吃药了 3");
    await fire("2026-12-19T13:00:01Z", "该吃药了 4");
    await fire("2026-12-20T13:00:01Z", "该吃药了 5");
    expect((await timersOf(w.agent.id))[0]!.state).toBe("on");
    await fire("2026-12-21T13:00:01Z", "前几次你都没看，我先停了。");
    const fact = lastUser(gateway.calls.at(-1)!);
    expect(fact).toContain("你按时发的最近几条，主人都还没看");
    expect(fact).toContain("「继续」");
    expect((await wire(w.owner, w.conv)).at(-1)).toMatchObject({ timed: { stop: true } });
    expect((await timersOf(w.agent.id))[0]).toMatchObject({ state: "paused", why: "unread", next_at: null });
    expect(await app.timers.tick(new Date("2026-12-22T13:00:01Z"))).toBe(0);
    // One tap goes on: from now, the next moment.
    NOW = new Date("2026-12-22T14:00:00Z");
    const id = (await timersOf(w.agent.id))[0]!.id;
    const on = await api(app, w.owner, "POST", `/api/timers/${id}/resume`, {});
    expect(on.json).toMatchObject({ state: "on", next: "2026-12-23T13:00:00.000Z" });
  });

  it("is a rule of the owner's own chat only: a group's go on", async () => {
    const g = await grouped("tm_unread_g", "tmunreadg");
    await sets(g, "@tmunreadg 每晚九点提醒大家打卡", { do: "set", repeat: "daily", time: "21:00", what: "打卡" }, "好。");
    for (const day of [16, 17, 18, 19, 20]) {
      expect(await app.timers.tick(new Date(`2026-12-${day}T13:00:01Z`))).toBe(1);
      gateway.reply(`打卡 ${day}`);
      await app.agentWorker.runOnce();
    }
    expect((await timersOf(g.agent.id))[0]!.state).toBe("on");
  });
});

describe("the line and the page", () => {
  it("改 moves the clock time at once (a once's day too); a time already past is refused; the page lists it with where it is", async () => {
    const w = await owned("tm_edit");
    await sets(w, "每周一早上八点告诉我这周的天气", WEEKLY);
    const id = (await timersOf(w.agent.id))[0]!.id;
    const moved = await api(app, w.owner, "PATCH", `/api/timers/${id}`, { time: "07:30" });
    expect(moved.json).toMatchObject({ words: "每周一 7:30", next: "2026-12-20T23:30:00.000Z", state: "on" });
    await sets(w, "明天下午三点提醒我给妈妈打电话", { do: "set", repeat: "once", date: "2026-12-17", time: "15:00", what: "给妈妈打电话" }, "好。");
    const once = (await timersOf(w.agent.id))[1]!.id;
    expect((await api(app, w.owner, "PATCH", `/api/timers/${once}`, { date: "2026-12-18", time: "16:00" })).json).toMatchObject({ words: "12月18日 周五 16:00", date: "2026-12-18", time: "16:00" });
    expect((await api(app, w.owner, "PATCH", `/api/timers/${once}`, { date: "2026-12-01", time: "16:00" })).json).toMatchObject({ error: "timer_past" });
    const page = (await api(app, w.owner, "GET", `/api/agents/${w.agent.id}/timers`)).json.timers;
    expect(page.map((t: any) => [t.what, t.where.own, t.state])).toEqual([
      ["这周的天气", true, "on"],
      ["给妈妈打电话", true, "on"],
    ]);
    expect((await api(app, (await signUp(app, "tm_edit_x")), "GET", `/api/agents/${w.agent.id}/timers`)).status).toBe(404);
  });

  it("最近做了什么 counts what each timer made", async () => {
    const w = await owned("tm_activity");
    await sets(w, "每天晚上九点提醒我吃药", { do: "set", repeat: "daily", time: "21:00", what: "吃药" }, "好。");
    for (const day of [16, 17]) {
      await app.timers.tick(new Date(`2026-12-${day}T13:00:01Z`));
      gateway.reply("该吃药了。");
      await app.agentWorker.runOnce();
    }
    const items = (await api(app, w.owner, "GET", `/api/agents/${w.agent.id}/activity`)).json.items;
    expect(items).toContainEqual(expect.objectContaining({ kind: "timed", what: "吃药", room: "own", count: 2 }));
  });

  it("a cap far from any use, silent: the tool says full", async () => {
    const w = await owned("tm_full");
    await db.query(
      `insert into agent_timers (agent_id, owner_id, conversation_id, n, rule, what, said, next_at)
       select $1, $2, $3, n, '{"repeat":"daily","time":"08:00"}', '事', '话', now() + interval '1 day' from generate_series(1, $4::int) n`,
      [w.agent.id, w.owner.id, w.conv, TIMERS_PER_AGENT],
    );
    expect(await sets(w, "每天晚上九点提醒我吃药", { do: "set", repeat: "daily", time: "21:00", what: "吃药" }, "定不了了。")).toEqual({ state: "full", note: TIMER_NOTES.full });
  });
});

describe("a timer's reply that failed", () => {
  it("is made again by its owner's 重试, from the same fact", async () => {
    const w = await owned("tm_retry");
    await sets(w, "每天晚上九点提醒我吃药", { do: "set", repeat: "daily", time: "21:00", what: "吃药" }, "好。");
    await app.timers.tick(new Date("2026-12-16T13:00:01Z"));
    gateway.fail("provider_unavailable");
    await app.agentWorker.runOnce();
    const [failed] = await runsOf(w.agent.id);
    expect(failed).toMatchObject({ status: "failed" });
    const retried = await api(app, w.owner, "POST", `/api/conversations/${w.conv}/runs/retry`, { runId: failed!.id });
    expect(retried.status).toBe(201);
    gateway.reply("该吃药了。");
    await app.agentWorker.runOnce();
    expect(lastUser(gateway.calls.at(-1)!)).toContain("「每天晚上九点提醒我吃药」");
    expect((await wire(w.owner, w.conv)).at(-1)).toMatchObject({ text: "该吃药了。", timed: { id: failed!.timed.id } });
  });
});
