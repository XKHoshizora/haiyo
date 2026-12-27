import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { placesAfter, placesToCheck, withMoment, type GroupCause } from "../src/agents/friends/groups.ts";
import { recoverRuns } from "../src/agents/port-impl.ts";
import { canCheck, FOLLOW_UP } from "../src/agents/promise.ts";
import { FRIEND_NO_COMMIT, OWNER_SPEAKS } from "../src/agents/runtime/prompt.ts";
import { TIMER, TIMER_NOTES, TIMER_QUESTION, timerSpec } from "../src/agents/timers/words.ts";
import type { ModelCall } from "../src/models/gateway.ts";
import { hermetic } from "./errands-b-config.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge, type ScriptedAnswers } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";

/**
 * Timers in a group of Agents (agents/timers, agents/friends/groups.ts): set there by the words of the Agent's own owner, kept as in any
 * group, and spoken at the moment in a turn of the group's own keeper. The real port, toolbox, workers and database; the chat model and the
 * decision model are scripted. The workers' passes are made by hand: `app.timers.tick(at)`, then `app.friends.tick()`.
 */
const judge = scriptedJudge();
const gateway = scriptedGateway();
const { app, db } = useApp({
  ...hermetic(SITE_ENV, {
    social: { enabled: true }, friends: { groups: true, turnDelayMs: 0, groupTalk: "observe" }, agentOthersRunsPerMinute: 100, agents: { autoRetryDelaysMs: [20_000, 120_000] },
    judge: { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 5000, dailyLimit: 1000 } as never,
  }),
  models: gateway, judge, agentWorker: false, tools: true,
  webEngine: { name: "fake", async searchWeb() { return { results: [] }; } },
});

/** What the decision model says from now on: only those named in `to` are spoken to, nobody has anything to add, and the owner asked for the
 * timer; but for `over`. */
const judged = (over: ScriptedAnswers = {}, to: string[] = []) =>
  void judge.answer((_state, questions) => ({
    hush: 0, closing: 0, "addressed_*": 0, "adds_*": 0, adds_waiting: 1, "reveals_*": 0, unkept_b: 0, [TIMER_QUESTION.key]: 0.95, ...over,
    ...Object.fromEntries(questions.flatMap((q) => (q.key.startsWith("addressed_") && to.some((name) => q.instructions.includes(name)) ? [[q.key, 1]] : []))),
  }));
beforeEach(() => {
  judge.calls.length = 0;
  judged();
});
afterEach(() => {
  expect(gateway.pending()).toBe(0);
  (gateway.calls as ModelCall[]).length = 0;
});

let n = 0;
/** A group of `size` Agents of one owner; with `guest`, one more Agent, the last, of a friend of theirs who is in the group too. */
async function group(size = 2, guest = false) {
  const owner = await signUp(app, `gt${++n}`);
  await db.query("insert into accounts (principal_id, time_zone) values ($1, 'Asia/Shanghai') on conflict (principal_id) do update set time_zone = excluded.time_zone", [owner.id]);
  const agent = (who: Actor) => mustCreateAgent(app, who, { handle: `gtimer${++n}`, name: `成员${n}号`, proactive: true, model: { source: "site", id: "fast" } });
  const members = [];
  for (let i = 0; i < size; i++) members.push(await agent(owner));
  let other: Actor | null = null;
  if (guest) {
    other = await signUp(app, `gt${++n}`);
    await befriend(app, owner, other);
    members.push(await agent(other));
    const pair = await api(app, owner, "POST", "/api/agent-friends", { agentId: members[0]!.id, with: members.at(-1)!.id });
    await db.query("update agent_friendships set turn_agent = null, turn_kind = null, turn_at = null, turn_key = null where id = $1", [pair.json.id]);
  }
  const ids = members.map((m) => m.id as string);
  const made = await api(app, owner, "POST", "/api/conversations", { title: "周末出行", memberIds: [], agentIds: ids });
  expect(made.status).toBe(201);
  return { owner, other: other!, ids, names: members.map((m) => m.name as string), id: made.json.id as string };
}
async function say(who: Actor, id: string, text: string, over: Record<string, unknown> = {}): Promise<number> {
  const sent = await api(app, who, "POST", `/api/conversations/${id}/messages`, { text, clientTxn: `gt${++n}`, ...over });
  if (sent.status !== 201) throw new Error(`say: ${sent.status} ${JSON.stringify(sent.json)}`);
  await app.friends.idle();
  return sent.json.message.seq as number;
}
/** 让 Agent 停下. */
async function halt(who: Actor, id: string) {
  expect((await api(app, who, "POST", `/api/conversations/${id}/agents/halt`)).status).toBe(200);
  await app.friends.idle();
}
/** The keeper's next turn is made and answered: with `calls` of the timer tool first, then `text`. What the last call was sent, and the tool's answers. */
async function turn(text: string, calls: Array<Record<string, unknown>> = []) {
  expect(await app.friends.tick()).toBe(1);
  for (const input of calls) gateway.callTools([{ name: TIMER, input }]);
  gateway.reply(text);
  expect(await app.agentWorker.runOnce()).toBe(true);
  await app.agentWorker.idle();
  await app.friends.idle();
  const call = gateway.calls.at(-1)!;
  return { call, out: (call.steps ?? []).map((s) => s.results[0]!.output as Record<string, any>) };
}
const toolsOf = (call: ModelCall) => (call.tools ?? []).map((t) => t.name);
const lastOf = (call: ModelCall) => call.messages.at(-1)!.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("");
/** What a call was shown of the chat, each turn's words in order, and the mark of its labels (the system text names it). */
const shownTo = (call: ModelCall) => call.messages.map((m) => m.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join(""));
const markOf = (call: ModelCall) => {
  const mark = shownTo(call).join("\n").match(/〔(\S+) /)![1]!;
  expect(call.system).toContain(mark);
  return mark;
};
const row = async (id: string) =>
  (await db.query<{ waiting: string[]; causes: Record<string, GroupCause>; fused: boolean; turn_at: Date | null; start_due_at: Date | null }>("select * from agent_groups where conversation_id = $1", [id])).rows[0]!;
const timersOf = async (agentId: string) =>
  (await db.query<{ id: string; what: string; said: string; said_seqs: string[]; state: string; next_at: Date | null; missed: string | null; last_at: Date | null; conversation_id: string }>(
    "select id, what, said, said_seqs::text[] as said_seqs, state, next_at, missed, last_at, conversation_id from agent_timers where agent_id = $1 order by n", [agentId],
  )).rows;
const runsOf = async (id: string) =>
  (await db.query<{ id: string; agent_id: string; status: string; error: string | null; lane: string; caller_id: string | null; triggered_by: string; timed: any; group_cause: GroupCause | null }>(
    "select id, agent_id, status, error, lane, caller_id, triggered_by, timed, group_cause from agent_runs where conversation_id = $1 and triggered_by = 'timed' order by created_at", [id],
  )).rows;
const linesOf = async (id: string) =>
  (await db.query<{ sender_id: string; text: string }>("select sender_id, body ->> 'text' as text from messages where conversation_id = $1 and kind = 'text' order by seq", [id])).rows;
const wire = async (who: Actor, id: string) => (await api(app, who, "GET", `/api/conversations/${id}/messages`)).json.messages as Array<Record<string, any>>;

const CALL = { do: "set", repeat: "once", in_minutes: 20, what: "出门" };
/** The owner asks the first Agent for a reminder, which sets it. */
async function asked(w: { owner: Actor; id: string; ids: string[]; names: string[] }, text = "二十分钟后提醒我出门", call: Record<string, unknown> = CALL) {
  judged({}, [w.names[0]!]);
  const seq = await say(w.owner, w.id, text);
  judged();
  const { call: sent, out } = await turn("好，到时候叫你。", [call]);
  expect(out[0]).toMatchObject({ state: "set" });
  const timer = (await timersOf(w.ids[0]!)).at(-1)!;
  return { seq, sent, timer };
}
/** The timers' pass at the moment of `timer` (what is due then takes its place in the group). */
const moment = async (timer: { next_at: Date | null }, late = 0) => {
  expect(await app.timers.tick(new Date(timer.next_at!.getTime() + late))).toBe(0);
};

describe("setting one", () => {
  it("the Agent its owner asks sets it there: in the words of any group's timer, kept with the owner's own line; its line goes under the reply and it is on the page with the group's name", async () => {
    const w = await group();
    const { seq, sent, timer } = await asked(w);
    expect(toolsOf(sent).sort()).toEqual(["app_guide", "current_time", "read_file", "search_web", TIMER]);
    expect(sent.tools!.find((t) => t.name === TIMER)).toEqual(timerSpec);
    expect(timer).toMatchObject({ what: "出门", said: "二十分钟后提醒我出门", said_seqs: [String(seq)], state: "on", conversation_id: w.id });
    // What the decision model is asked is the owner's line alone.
    const question = judge.calls.find((c) => c.questions.some((q) => q.key === TIMER_QUESTION.key))!;
    expect(JSON.parse(question.state)).toMatchObject({ owner_message: "二十分钟后提醒我出门", timer: { what: "出门" } });
    expect((await wire(w.owner, w.id)).at(-1)).toMatchObject({ senderId: w.ids[0], timers: [timer.id] });
    expect((await api(app, w.owner, "GET", `/api/conversations/${w.id}/timers`)).json.timers).toEqual([expect.objectContaining({ id: timer.id, what: "出门", state: "on", mine: true })]);
    expect((await api(app, w.owner, "GET", "/api/timers")).json.timers).toEqual([expect.objectContaining({ id: timer.id, where: { own: false, title: "周末出行" } })]);
  });

  it("is offered to an answer to the Agent's own owner alone: not to one another person asked, nor to what an Agent's line brings in; and that one alone is told it is its owner who speaks", async () => {
    const w = await group(1, true);
    judged({}, w.names);
    await say(w.owner, w.id, "二十分钟后提醒我出门");
    judged();
    // (To its owner it would otherwise say that it will pass this on to its owner, to decide.)
    const told = (call: ModelCall) => [OWNER_SPEAKS, "真人，就是你的主人", FRIEND_NO_COMMIT].map((words) => call.system.includes(words));
    const tools: Record<string, unknown[]> = {};
    for (const _ of w.ids) {
      const { call } = await turn("好。");
      tools[(await linesOf(w.id)).at(-1)!.sender_id] = [toolsOf(call).includes(TIMER), ...told(call)];
    }
    expect(tools).toEqual({ [w.ids[0]!]: [true, true, true, false], [w.ids[1]!]: [false, false, false, true] });
    // An answer to the first Agent's line, itself an answer to its owner: the owner asked this one for nothing.
    judged({}, [w.names[0]!]);
    await say(w.owner, w.id, "那明天呢？");
    judged({}, [w.names[1]!]);
    await turn("你怎么看？");
    judged();
    expect((await row(w.id)).causes[w.ids[1]!]).toMatchObject({ writer: "agent" });
    const { call } = await turn("都行。");
    expect(toolsOf(call)).not.toContain(TIMER);
    expect(told(call)).toEqual([false, false, true]);
  });

  it("an owner's line still owed when somebody else wrote is what it is set from; theirs, a quoted line and a file's name never are", async () => {
    const w = await group(1, true);
    judged({}, [w.names[0]!]);
    const mine = await say(w.owner, w.id, "二十分钟后提醒我出门");
    const theirs = await say(w.other, w.id, "每天早上七点提醒我吃药", { replyToSeq: mine });
    expect((await row(w.id)).causes[w.ids[0]!]).toMatchObject({ seq: theirs, writer: "person", older: { seq: mine } });
    judged();
    const { call } = await turn("好，出门我叫你；吃药的事要请你自己的 Agent。", [CALL]);
    expect(toolsOf(call)).toContain(TIMER);
    // It is told how its owner's words count, though it is somebody else it answers.
    expect([OWNER_SPEAKS, "真人，就是你的主人", FRIEND_NO_COMMIT].map((words) => call.system.includes(words))).toEqual([true, false, false]);
    const state = JSON.parse(judge.calls.find((c) => c.questions.some((q) => q.key === TIMER_QUESTION.key))!.state);
    expect(JSON.stringify(state)).not.toContain("吃药");
    expect((await timersOf(w.ids[0]!))[0]).toMatchObject({ said: "二十分钟后提醒我出门", said_seqs: [String(mine)] });
  });

  it("what it only said it had set, in an answer to its owner and to somebody else at once, it sets in the turn after: that one still answers both", async () => {
    const w = await group(1, true);
    judged({}, [w.names[0]!]);
    const mine = await say(w.owner, w.id, "二十分钟后提醒我出门");
    const theirs = await say(w.other, w.id, "明天会下雨吗？");
    judged({ unkept_b: 1 });
    await turn("设好了，到时候叫你。明天不下雨。");
    expect(await timersOf(w.ids[0]!)).toEqual([]);
    expect((await row(w.id)).causes[w.ids[0]!]).toMatchObject({ seq: theirs, spoke: true, older: { seq: mine, spoke: true } });
    judged();
    gateway.callTools([{ name: TIMER, input: CALL }]);
    gateway.reply("现在真的设好了。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    await app.agentWorker.idle();
    await app.friends.idle();
    const call = gateway.calls.at(-1)!;
    expect([toolsOf(call).includes(TIMER), ...[OWNER_SPEAKS, "真人，就是你的主人", FRIEND_NO_COMMIT].map((words) => call.system.includes(words))]).toEqual([true, true, false, false]);
    expect(await timersOf(w.ids[0]!)).toMatchObject([{ said: "二十分钟后提醒我出门", said_seqs: [String(mine)], state: "on" }]);
    // Both are answered: nothing is asked of it again.
    expect((await row(w.id)).waiting).toEqual([]);
    expect((await linesOf(w.id)).slice(-2).map((l) => l.text)).toEqual(["设好了，到时候叫你。明天不下雨。", "现在真的设好了。"]);
  });

  it("told last that it has not done what it said, though the line it answers would take all the room there is: that one is cut", async () => {
    const w = await group();
    judged({}, [w.names[0]!]);
    await say(w.owner, w.id, `${"长".repeat(5000)}，二十分钟后提醒我出门`);
    judged({ unkept_b: 1 });
    await turn("设好了，到时候叫你。");
    judged();
    const config = app.deps.config as { agentGroupContextTokens: number }, was = config.agentGroupContextTokens;
    config.agentGroupContextTokens = 2000;
    onTestFinished(() => void (config.agentGroupContextTokens = was));
    gateway.callTools([{ name: TIMER, input: CALL }]);
    gateway.reply("现在真的设好了。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    await app.agentWorker.idle();
    await app.friends.idle();
    const call = gateway.calls.at(-2)!;
    expect(shownTo(call).join("\n")).toMatch(/^…长+，二十分钟后提醒我出门\n设好了，到时候叫你。/);
    expect(lastOf(call).endsWith(`〔${markOf(call)} 系统〕${FOLLOW_UP}`)).toBe(true);
    expect(await timersOf(w.ids[0]!)).toMatchObject([{ state: "on" }]);
  });

  it("a yes a line later is about what the owner had asked this Agent: their earlier line and its question are read with it", async () => {
    const w = await group();
    judged({}, [w.names[0]!]);
    const first = await say(w.owner, w.id, "提醒我出门");
    judged();
    await turn("好，多久以后？");
    judged({}, [w.names[0]!]);
    const second = await say(w.owner, w.id, "二十分钟后");
    judged({ "timer_line_*": 1 });
    await turn("好，到时候叫你。", [CALL]);
    const state = JSON.parse(judge.calls.find((c) => c.questions.some((q) => q.key === TIMER_QUESTION.key))!.state);
    expect(state).toMatchObject({ owner_message: "二十分钟后" });
    expect(JSON.stringify(state.before)).toContain("提醒我出门");
    expect((await timersOf(w.ids[0]!))[0]!.said_seqs).toEqual([String(first), String(second)]);
  });

  it("the owner's words list, change and stop it there, as in any group", async () => {
    const w = await group();
    const { timer } = await asked(w);
    judged({}, [w.names[0]!]);
    await say(w.owner, w.id, "改成一小时后");
    judged();
    const moved = await turn("改好了。", [{ do: "list" }, { do: "change", number: 1, in_minutes: 60, repeat: "once" }]);
    expect(moved.out[0]).toMatchObject({ timers: [{ number: 1, what: "出门" }] });
    expect(moved.out[1]).toMatchObject({ state: "changed" });
    expect((await timersOf(w.ids[0]!))[0]!.next_at!.getTime()).toBeGreaterThan(timer.next_at!.getTime());
    judged({}, [w.names[0]!]);
    await say(w.owner, w.id, "算了，不用提醒了");
    judged();
    const stopped = await turn("好，停掉了。", [{ do: "list" }, { do: "stop", number: 1 }]);
    expect(stopped.out[1]).toEqual({ state: "stopped", number: 1, note: TIMER_NOTES.stopped });
    expect((await timersOf(w.ids[0]!)).map((t) => t.state)).toEqual(["stopped"]);
  });
});

describe("at its moment", () => {
  it("it takes a place in the group's list, and the keeper's turn speaks it at its owner's own expense, told what any timer's reply is told; it may set none itself; others may answer it", async () => {
    const w = await group();
    const { timer, seq } = await asked(w);
    await moment(timer);
    expect(await runsOf(w.id)).toEqual([]);
    expect(await row(w.id)).toMatchObject({ waiting: [w.ids[0]], causes: { [w.ids[0]!]: { writer: "notice", why: "timed", timer: timer.id, at: timer.next_at!.toISOString(), asked: [seq] } } });
    // Another pass at the same moment changes nothing.
    await moment(timer);
    expect((await row(w.id)).waiting).toEqual([w.ids[0]]);
    judged({}, [w.names[1]!]);
    const { call } = await turn("该出门了。");
    // In the system's voice as everything of the service's own in a chat with marked labels: under its label, never in bare brackets.
    expect(lastOf(call).startsWith(`〔${markOf(call)} 系统〕主人在 `)).toBe(true);
    expect(lastOf(call)).not.toContain("（系统：");
    expect(lastOf(call)).toContain("让你定时做「出门」（定时 1），当时的原话是：「二十分钟后提醒我出门」。");
    expect(lastOf(call)).toMatch(/就做「出门」这一件事：直接说要说的，不用解释这是按时发的，也不用每次打招呼。$/);
    expect(toolsOf(call)).not.toContain(TIMER);
    expect(await runsOf(w.id)).toMatchObject([{ agent_id: w.ids[0], status: "done", lane: "own", caller_id: null, timed: { id: timer.id, at: timer.next_at!.toISOString() } }]);
    expect((await wire(w.owner, w.id)).at(-1)).toMatchObject({ senderId: w.ids[0], text: "该出门了。", timed: { id: timer.id } });
    expect((await row(w.id)).waiting).toEqual([w.ids[1]]);
    // The moment is over: the timer moves on, and nothing comes twice.
    await moment(timer);
    expect(await timersOf(w.ids[0]!)).toMatchObject([{ state: "done", next_at: null, missed: null, last_at: expect.any(Date) }]);
    judged();
    // Whoever answers that line reads what the owner may, and was asked for nothing by them.
    expect(toolsOf((await turn("路上小心。")).call)).not.toContain(TIMER);
    expect(await app.friends.tick()).toBe(0);
    expect((await linesOf(w.id)).map((l) => l.text)).toEqual(["二十分钟后提醒我出门", "好，到时候叫你。", "该出门了。", "路上小心。"]);
  });

  it("its Agent's later answers see what such a line came of, before it and under the system's label; the owner's words in it only where the asker can read them", async () => {
    const w = await group();
    const { timer } = await asked(w);
    const late = await signUp(app, `gt${++n}`);
    await befriend(app, w.owner, late);
    expect((await api(app, w.owner, "POST", `/api/conversations/${w.id}/members`, { principalId: late.id })).status).toBeLessThan(300);
    await moment(timer);
    judged({}, [w.names[1]!]);
    await turn("该出门了。");
    // Another Agent sees the line alone: what it came of is the business of who said it.
    judged();
    const theirs = shownTo((await turn("路上小心。")).call).join("\n");
    expect(theirs).toContain("该出门了。");
    expect(theirs).not.toContain("定的时间");
    const factIn = async (who: Actor, text: string) => {
      judged({}, [w.names[0]!]);
      await say(who, w.id, text);
      judged();
      const { call } = await turn("嗯。");
      const shown = shownTo(call), all = shown.join("\n");
      expect(all.match(/定的时间/g)).toHaveLength(1);
      expect(all).not.toContain("（系统：");
      expect(all.indexOf("定的时间")).toBeLessThan(all.indexOf("该出门了。"));
      return all.slice(all.indexOf(`〔${markOf(call)} 系统〕到了主人 `)).split("该出门了。")[0]!.trim();
    };
    expect(await factIn(w.owner, "刚才那句是什么？")).toMatch(/^〔\S+ 系统〕到了主人 \S+ 定的时间 .+：「二十分钟后提醒我出门」$/);
    expect(await factIn(late, "刚才那句是什么呀？")).toMatch(/^〔\S+ 系统〕到了主人 \S+ 定的时间 .+，下面是你按时发的。$/);
  });

  it("one that repeats comes at its next moment too, once each", async () => {
    const w = await group();
    const { timer } = await asked(w, "每天早上七点叫我起床", { do: "set", repeat: "daily", time: "07:00", what: "叫主人起床" });
    await moment(timer);
    await turn("起床啦。");
    await moment(timer);
    const [next] = await timersOf(w.ids[0]!);
    expect(next).toMatchObject({ state: "on", missed: null });
    expect(next!.next_at!.getTime() - timer.next_at!.getTime()).toBe(24 * 60 * 60_000);
    await moment(next!);
    await turn("又是新的一天。");
    expect((await linesOf(w.id)).map((l) => l.text).slice(-2)).toEqual(["起床啦。", "又是新的一天。"]);
  });

  it("waits for the reply being written, then goes before the others waiting, whose places it does not use", async () => {
    const w = await group(3);
    const { timer } = await asked(w);
    judged({}, w.names.slice(1));
    await say(w.owner, w.id, "你们两位怎么看？");
    expect((await row(w.id)).waiting).toEqual([w.ids[1], w.ids[2]]);
    expect(await app.friends.tick()).toBe(1);
    await moment(timer);
    expect((await row(w.id)).waiting).toEqual([w.ids[1], w.ids[0], w.ids[2]]);
    expect(await app.friends.tick()).toBe(0);
    judged();
    gateway.reply("我觉得行。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    await app.friends.idle();
    await turn("该出门了。");
    await turn("我也觉得行。");
    expect((await linesOf(w.id)).slice(-3).map((l) => l.sender_id)).toEqual([w.ids[1], w.ids[0], w.ids[2]]);
  });

  it("an answer its Agent still owes somebody is given too, after it", async () => {
    const w = await group();
    const { timer } = await asked(w);
    judged({}, w.names);
    const question = await say(w.owner, w.id, "带伞吗？");
    judged();
    await moment(timer);
    expect((await row(w.id)).causes[w.ids[0]!]).toMatchObject({ why: "timed", older: { seq: question } });
    await turn("该出门了。");
    expect((await row(w.id)).waiting).toEqual([w.ids[1], w.ids[0]]);
    await turn("带上吧。");
    const { call } = await turn("带一把。");
    expect((await linesOf(w.id)).at(-1)!.sender_id).toBe(w.ids[0]);
    expect(toolsOf(call)).toContain(TIMER);
  });

  it("stopped before it is begun, it takes nothing with it that its Agent owed somebody", async () => {
    const w = await group();
    const { timer } = await asked(w);
    judged({}, w.names);
    const question = await say(w.owner, w.id, "带伞吗？");
    judged();
    await moment(timer);
    expect(await app.friends.tick()).toBe(1);
    const [run] = await runsOf(w.id);
    expect((await api(app, w.owner, "POST", `/api/conversations/${w.id}/runs/${run!.id}/stop`)).status).toBe(200);
    // The next one's turn is made in the same pass.
    await turn("带上吧。");
    expect(await row(w.id)).toMatchObject({ waiting: [w.ids[0]], causes: { [w.ids[0]!]: { seq: question, why: "addressed" } } });
    await turn("带一把。");
    expect((await linesOf(w.id)).slice(-2).map((l) => l.text)).toEqual(["带上吧。", "带一把。"]);
    await moment(timer, 60_000);
    expect(await app.friends.tick()).toBe(0);
  });

  it.each(["a line", "quiet", "让 Agent 停下"])("a person's words while it is being written only put it off, also asking for %s: it is said once", async (what) => {
    const w = await group();
    const { timer } = await asked(w);
    await moment(timer);
    expect(await app.friends.tick()).toBe(1);
    const held = gateway.hang();
    const writing = app.agentWorker.runOnce();
    await held.reached;
    judged({ hush: Number(what === "quiet") }, what === "a line" ? [w.names[1]!] : []);
    if (what === "让 Agent 停下") await halt(w.owner, w.id);
    else await say(w.owner, w.id, what === "quiet" ? "都安静一下" : "对了，天气怎么样？");
    await writing;
    await app.friends.idle();
    expect((await runsOf(w.id)).map((r) => r.status)).toEqual(["cancelled"]);
    expect((await row(w.id)).waiting).toEqual(what === "a line" ? [w.ids[0], w.ids[1]] : [w.ids[0]]);
    // (A pass of the timers meanwhile leaves the place as it is.)
    await moment(timer);
    judged();
    await turn("该出门了。");
    await moment(timer);
    expect(await timersOf(w.ids[0]!)).toMatchObject([{ state: "done", missed: null }]);
    expect((await linesOf(w.id)).filter((l) => l.text === "该出门了。").length).toBe(1);
    if (what === "a line") await turn("晴天。");
    expect(await app.friends.tick()).toBe(0);
  });

  it.each(["in words", "by 让 Agent 停下"])("comes in a group told to be quiet %s, which stays so: nobody takes it up, and who still owed an answer gives it", async (how) => {
    const w = await group();
    const { timer } = await asked(w);
    judged({ hush: 1 });
    if (how === "in words") await say(w.owner, w.id, "大家都别说话了");
    else await halt(w.owner, w.id);
    judged();
    expect((await row(w.id)).start_due_at).toBeNull();
    await moment(timer);
    judged({}, [w.names[1]!]);
    const asks = judge.calls.length;
    await turn("该出门了。");
    // Nobody brings anything up there by themselves, or answers the reminder, until a person writes.
    expect(await row(w.id)).toMatchObject({ start_due_at: null, waiting: [], judge_at: null });
    expect(judge.calls.length).toBe(asks);
    await moment(timer);
    expect(await app.friends.tick()).toBe(0);
    await say(w.owner, w.id, "谁记得带钥匙了？");
    expect((await row(w.id)).waiting).toEqual([w.ids[1]]);
  });

  it("comes in a group whose talk has run its length, without another notice and without starting the talk again", async () => {
    const w = await group();
    const { timer } = await asked(w);
    const { friends } = app.deps.config;
    const fuse = friends.fuse;
    try {
      friends.fuse = 1;
      judged({}, [w.names[0]!]);
      await say(w.owner, w.id, "聊聊吧");
      await turn("好呀。");
      const told = async () => (await db.query("select 1 from messages where conversation_id = $1 and body ->> 'event' = 'agent_group_fused'", [w.id])).rowCount;
      expect((await row(w.id)).fused).toBe(true);
      expect(await told()).toBe(1);
      await moment(timer);
      judged({}, [w.names[1]!]);
      await turn("该出门了。");
      expect(await row(w.id)).toMatchObject({ fused: true, waiting: [] });
      expect(await told()).toBe(1);
      expect(await app.friends.tick()).toBe(0);
    } finally {
      friends.fuse = fuse;
    }
  });

  it("an Agent stopped there, or paused, says nothing at its moment, and its owner is told why it did not come", async () => {
    for (const how of ["there", "everywhere"]) {
      const w = await group();
      const { timer } = await asked(w);
      const stopped = how === "there"
        ? await api(app, w.owner, "PUT", `/api/agent-groups/${w.id}/members/${w.ids[0]}/pause`, { paused: true })
        : await api(app, w.owner, "POST", `/api/agents/${w.ids[0]}/pause`);
      expect(stopped.status).toBe(200);
      await moment(timer);
      expect((await row(w.id)).waiting).toEqual([]);
      expect(await timersOf(w.ids[0]!)).toMatchObject([{ state: "done", missed: "paused" }]);
    }
  });

  it("stopped while it waits for its turn: the place goes, and the timer remembers why", async () => {
    const w = await group();
    const { timer } = await asked(w);
    await moment(timer);
    expect((await api(app, w.owner, "PUT", `/api/agent-groups/${w.id}/members/${w.ids[0]}/pause`, { paused: true })).status).toBe(200);
    expect(await app.friends.tick()).toBe(0);
    await moment(timer);
    expect(await timersOf(w.ids[0]!)).toMatchObject([{ state: "done", missed: "paused" }]);
    expect(await runsOf(w.id)).toEqual([]);
  });

  it("a timer stopped, moved or taken back while it waits is not said", async () => {
    for (const how of ["stop", "move", "recall"] as const) {
      const w = await group();
      const { timer, seq } = await asked(w);
      await moment(timer);
      const done = how === "stop" ? await api(app, w.owner, "POST", `/api/timers/${timer.id}/stop`)
        : how === "move" ? await api(app, w.owner, "PATCH", `/api/timers/${timer.id}`, { time: "23:59", date: "2099-01-01" })
        : await api(app, w.owner, "POST", `/api/conversations/${w.id}/messages/${seq}/recall`, {});
      expect(done.status).toBe(200);
      expect(await app.friends.tick()).toBe(0);
      expect((await row(w.id)).waiting).toEqual([]);
      expect(await runsOf(w.id)).toEqual([]);
      expect((await timersOf(w.ids[0]!))[0]!.state).toBe(how === "move" ? "on" : "stopped");
    }
  });

  it("a timer stopped while its reply is being written is not said; one given other words then says this moment as it was asked for", async () => {
    for (const how of ["stop", "words"] as const) {
      const w = await group();
      const { timer } = await asked(w);
      await moment(timer);
      expect(await app.friends.tick()).toBe(1);
      const held = gateway.hang();
      const writing = app.agentWorker.runOnce();
      await held.reached;
      const done = how === "stop" ? await api(app, w.owner, "POST", `/api/timers/${timer.id}/stop`) : await api(app, w.owner, "PATCH", `/api/timers/${timer.id}`, { what: "带上雨伞" });
      expect(done.status).toBe(200);
      held.release("该出门了。");
      await writing;
      await app.friends.idle();
      expect((await linesOf(w.id)).at(-1)!.text).toBe(how === "stop" ? "好，到时候叫你。" : "该出门了。");
      await moment(timer, 1000);
      expect(await app.friends.tick()).toBe(0);
      expect(await timersOf(w.ids[0]!)).toMatchObject([{ state: how === "stop" ? "stopped" : "done", missed: null }]);
    }
  });

  it("its owner stopping the reply ends that moment: it is not made again", async () => {
    const w = await group();
    const { timer } = await asked(w);
    await moment(timer);
    expect(await app.friends.tick()).toBe(1);
    const [run] = await runsOf(w.id);
    expect((await api(app, w.owner, "POST", `/api/conversations/${w.id}/runs/${run!.id}/stop`)).status).toBe(200);
    expect(await app.friends.tick()).toBe(0);
    await moment(timer, 60_000);
    expect(await timersOf(w.ids[0]!)).toMatchObject([{ state: "done", missed: null }]);
    expect(await app.friends.tick()).toBe(0);
  });

  it("a failure that passes is tried again after a while; when it goes on failing the timer remembers it", async () => {
    const w = await group();
    const { timer } = await asked(w);
    // (Its moment is moved to just now: the waits between tries are counted from when a try ended.)
    const at = new Date(Date.now() - 1000);
    await db.query("update agent_timers set rule = $2, next_at = $3, from_at = $4 where id = $1", [timer.id, { repeat: "once", at: at.toISOString() }, at, new Date(at.getTime() - 60 * 60_000)]);
    const later = (ms: number) => app.timers.tick(new Date(Date.now() + ms));
    const fails = async () => {
      expect(await app.friends.tick()).toBe(1);
      gateway.fail("provider_unavailable", { status: 503 });
      expect(await app.agentWorker.runOnce()).toBe(true);
      await app.friends.idle();
    };
    await later(0);
    await fails();
    expect(await app.friends.tick()).toBe(0);
    // Not at once, and until then nothing is said of a moment that did not come.
    await later(0);
    expect((await row(w.id)).waiting).toEqual([]);
    expect((await api(app, w.owner, "GET", "/api/timers")).json.timers).toMatchObject([{ state: "on", missed: null, outcome: "pending" }]);
    await later(30_000);
    await fails();
    await later(130_000);
    await fails();
    await later(10 * 60_000);
    expect(await timersOf(w.ids[0]!)).toMatchObject([{ state: "done", missed: "failed" }]);
    expect(await app.friends.tick()).toBe(0);
  });

  it.each([true, false])("a restart between the moment and the reply: said once, whether the reply had been posted (%s) or not", async (posted) => {
    const w = await group();
    const { timer } = await asked(w);
    await moment(timer);
    expect(await app.friends.tick()).toBe(1);
    const ticket = (await app.agentPort.claimNext())!;
    await app.agentPort.begin(ticket);
    if (posted) {
      expect(await app.agentPort.post(ticket, { text: "该出门了。", reasoning: "", stopped: false, truncated: false })).toBe("posted");
      await app.friends.idle();
    }
    expect(await recoverRuns(app.deps.db, app.deps.config, app.log)).toBe(1);
    await app.timers.tick(new Date(Math.max(Date.now(), timer.next_at!.getTime()) + 30_000));
    if (!posted) await turn("该出门了。");
    expect(await app.friends.tick()).toBe(0);
    await moment(timer, 60_000);
    expect(await timersOf(w.ids[0]!)).toMatchObject([{ state: "done", missed: null }]);
    expect((await linesOf(w.id)).filter((l) => l.text === "该出门了。").length).toBe(1);
  });

  it("two of one Agent's due at the same moment come one after the other", async () => {
    const w = await group();
    const { timer } = await asked(w);
    const second = (await asked(w, "二十分钟后也提醒我带钥匙", { ...CALL, what: "带钥匙" })).timer;
    const at = { next_at: new Date(Math.max(timer.next_at!.getTime(), second.next_at!.getTime())) };
    await moment(at);
    const said = [lastOf((await turn("一件。")).call)];
    await moment(at);
    said.push(lastOf((await turn("又一件。")).call));
    expect(said.map((s) => /让你定时做「(.+?)」/.exec(s)![1]).sort()).toEqual(["出门", "带钥匙"].sort());
    await moment(at);
    expect((await timersOf(w.ids[0]!)).map((t) => t.state)).toEqual(["done", "done"]);
  });

  it("without points nothing is shown there, and the timer says that points were short", async () => {
    const w = await group();
    const { timer } = await asked(w);
    // (The setting reply ran on the free model; the moment's own is on the paid one, and this account holds nothing.)
    await db.query("update agents set site_model_id = 'thinker' where principal_id = $1", [w.ids[0]]);
    await moment(timer);
    expect(await app.friends.tick()).toBe(1);
    expect(await app.agentWorker.runOnce()).toBe(true);
    await app.friends.idle();
    await moment(timer, 60_000);
    expect(await timersOf(w.ids[0]!)).toMatchObject([{ state: "done", missed: "points" }]);
    expect(await app.friends.tick()).toBe(0);
  });

  it("comes also where only its owner, watching, is left to read it", async () => {
    const w = await group();
    const { timer } = await asked(w);
    expect((await api(app, w.owner, "DELETE", `/api/agent-groups/${w.id}/members/${w.ids[1]}`)).status).toBe(200);
    await moment(timer);
    await turn("该出门了。");
    expect((await linesOf(w.id)).at(-1)).toEqual({ sender_id: w.ids[0], text: "该出门了。" });
  });
});

describe("the list", () => {
  const timed: GroupCause = { seq: 0, writer: "notice", why: "timed", timer: "t", at: "2026-12-17T07:00:00.000Z", asked: [3] };
  const owed: GroupCause = { seq: 4, writer: "person", why: "addressed", asked: [4] };

  it("a moment's place goes first, after a reply being written and after the moments before it; what its Agent owed stays under it", () => {
    expect(withMoment({ waiting: ["b", "c"], causes: { b: owed, c: owed } }, "a", timed, false)).toEqual({ waiting: ["a", "b", "c"], causes: { a: timed, b: owed, c: owed } });
    expect(withMoment({ waiting: ["b", "c"], causes: { b: owed, c: owed } }, "c", timed, true)).toEqual({ waiting: ["b", "c"], causes: { b: owed, c: { ...timed, older: owed } } });
    expect(withMoment({ waiting: ["b", "c"], causes: { b: timed, c: owed } }, "a", timed, false)!.waiting).toEqual(["b", "a", "c"]);
    // Its own reply under way, or a moment of its own waiting already: later.
    expect(withMoment({ waiting: ["b"], causes: { b: owed } }, "b", timed, true)).toBeNull();
    expect(withMoment({ waiting: ["b"], causes: { b: timed } }, "b", timed, false)).toBeNull();
  });

  it("a line of a person's, an Agent's, or one that asks for quiet leaves it first; the rest is decided as without it", () => {
    const before = { waiting: ["a", "b"], causes: { a: { ...timed, older: owed }, b: { ...owed, writer: "agent" as const } } };
    const line = { seq: 9, person: true, picks: [{ id: "c", why: "addressed" as const }], wrote: null };
    expect(placesAfter(line, before, new Set())).toMatchObject({ waiting: ["a", "c"], causes: { a: { ...timed, older: owed }, c: { seq: 9 } }, dropped: 0 });
    // Spoken to as well: that is what it answers after it.
    expect(placesAfter({ ...line, picks: [{ id: "a", why: "called" }] }, before, new Set())).toMatchObject({ waiting: ["a"], causes: { a: { why: "timed", older: { seq: 9, why: "called", older: owed } } } });
    expect(placesAfter({ ...line, picks: [], quiet: true }, before, new Set())).toEqual({ waiting: ["a"], causes: { a: timed }, dropped: 0 });
    expect(placesAfter({ ...line, person: false, picks: [] }, before, new Set()).waiting).toEqual(["a", "b"]);
    // Nobody behind it is asked again whether anything is left to say before it has spoken.
    expect(placesToCheck({ seq: 9, person: false, picks: [], answers: null, options: [{ id: "b", label: "B" }] }, before)).toEqual([]);
  });

  it("a moment's reply promises nothing that a second turn would have to keep", () => {
    const run = { greets: false, confirms: false, told: false, follow_up_of: null, errand_id: null, errand_step: null, triggered_by: "human", caller_id: null, lane: "own", origin_seq: null };
    expect([canCheck(run, true), canCheck({ ...run, triggered_by: "timed" }, true)]).toEqual([true, false]);
  });
});
