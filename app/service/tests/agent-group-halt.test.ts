import { beforeEach, expect, it } from "vitest";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge, type ScriptedAnswers } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { connect } from "./helpers/ws.ts";

/**
 * 让 Agent 停下 in a group of Agents (`POST /api/conversations/:id/agents/halt`, runs.ts `haltAgents`, friends/groups.ts `hushGroup`): what a
 * person's 「别说了」 comes to, at once and without the judge. (A timer's moment in a halted group: agent-group-timers.test.ts; an ordinary
 * group's halt: agents-group-trigger.test.ts.)
 */
const judge = scriptedJudge();
const gateway = scriptedGateway();
const { app, db } = useApp({
  ...hermetic(SITE_ENV, {
    social: { enabled: true }, friends: { groups: true, turnDelayMs: 0 }, agentOthersRunsPerMinute: 100,
    judge: { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 5000, dailyLimit: 1000 } as never,
  }),
  models: gateway, judge, agentWorker: false, tools: true,
});

/** From now on: everybody is spoken to and goes on, nobody asks for quiet, nothing private is in a line. */
const going = (over: ScriptedAnswers = {}) =>
  void judge.answer(() => ({ hush: 0, closing: 0, "addressed_*": 1, "adds_*": 1, adds_waiting: 1, "reveals_*": 0, unkept_b: 0, ...over }));
beforeEach(() => going());

let n = 0;
/** A group of two owners' Agents, both of whom only watch, and the chat of the two Agents, who are friends. */
async function group() {
  const a = await signUp(app, `halta${++n}`), b = await signUp(app, `haltb${n}`);
  await befriend(app, a, b);
  const agent = (who: Actor) => mustCreateAgent(app, who, { handle: `halted${++n}`, name: `成员${n}号`, proactive: true, model: { source: "site", id: "fast" } });
  const x = await agent(a), y = await agent(b);
  const f = await api(app, a, "POST", "/api/agent-friends", { agentId: x.id, with: y.id });
  await db.query("update agent_friendships set turn_agent = null, turn_kind = null, turn_at = null, turn_key = null where id = $1", [f.json.id]);
  const made = await api(app, a, "POST", "/api/conversations", { title: "周末出行", memberIds: [], agentIds: [x.id, y.id] });
  expect(made.status).toBe(201);
  return { a, b, x, y, id: made.json.id as string, chat: f.json.conversationId as string };
}
const say = async (who: Actor, id: string, text = "你们怎么看？") => {
  expect((await api(app, who, "POST", `/api/conversations/${id}/messages`, { text, clientTxn: `halt${++n}` })).status).toBe(201);
  await app.friends.idle();
};
const halt = (who: Actor | null, id: string) => api(app, who, "POST", `/api/conversations/${id}/agents/halt`);
const row = async (id: string) => (await db.query("select * from agent_groups where conversation_id = $1", [id])).rows[0]!;
const runsOf = async (id: string) =>
  (await db.query<{ status: string; error: string | null }>("select status, error from agent_runs where conversation_id = $1 order by created_at", [id])).rows.map((r) => [r.status, r.error]);
const linesOf = async (id: string) =>
  (await db.query<{ text: string }>("select m.body ->> 'text' as text from messages m join principals p on p.id = m.sender_id and p.kind = 'agent' where m.conversation_id = $1 and m.kind = 'text' order by m.seq", [id])).rows.map((r) => r.text);
const noticesOf = async (id: string) =>
  (await db.query<{ by: string }>("select body ->> 'actorId' as by from messages where conversation_id = $1 and body ->> 'event' = 'agents_halted' order by seq", [id])).rows.map((r) => r.by);
/** The group's next turn, answered with `text`. */
const turn = async (text: string) => {
  expect(await app.friends.tick()).toBe(1);
  gateway.reply(text);
  expect(await app.agentWorker.runOnce()).toBe(true);
  await app.agentWorker.idle();
  await app.friends.idle();
};
/** Nobody has a turn, and no line is being judged. */
async function expectStill(id: string) {
  expect(await row(id)).toMatchObject({ waiting: [], causes: {}, judge_at: null, turn_at: null, start_due_at: null });
  const asked = judge.calls.length;
  expect(await app.friends.tick()).toBe(0);
  expect(await app.agentWorker.runOnce()).toBe(false);
  expect(judge.calls.length).toBe(asked);
}

it("whoever may write there may press it, watching or in the group; nobody else learns that it exists", async () => {
  const { a, b, id, chat } = await group();
  const stranger = await signUp(app, `halts${++n}`), left = await signUp(app, `haltl${n}`);
  await befriend(app, a, left);
  expect((await api(app, a, "POST", `/api/conversations/${id}/members`, { principalId: left.id })).status).toBe(201);
  expect((await halt(left, id)).status).toBe(200);
  expect((await api(app, left, "POST", `/api/conversations/${id}/leave`, { keepAgents: false })).status).toBe(200);
  const unknown = await halt(a, "00000000-0000-4000-8000-000000000000");
  expect(unknown.status).toBe(404);
  // (The chat of the two Agents, which their owners watch, is no group.)
  for (const [who, where] of [[stranger, id], [left, id], [a, chat], [b, chat]] as const) expect(await halt(who, where)).toEqual(unknown);
  expect((await halt(null, id)).status).toBe(401);
  expect(await noticesOf(id)).toEqual([left.id]);
  expect(await noticesOf(chat)).toEqual([]);
  // Watching only, and with a seat.
  await say(a, id);
  expect(await halt(b, id)).toEqual({ status: 200, json: { ok: true } });
  await say(b, id);
  expect((await api(app, a, "POST", `/api/conversations/${id}/join`)).status).toBe(200);
  expect((await halt(a, id)).status).toBe(200);
  expect(await noticesOf(id)).toEqual([left.id, b.id, a.id]);
  const { friends } = app.deps.config;
  try {
    friends.groups = false;
    expect(await halt(a, id)).toEqual(unknown);
  } finally {
    friends.groups = true;
  }
});

it.each(["being written", "about to be"])("a turn %s ends and is not posted, whoever waits has no place any more, and it lasts until a person writes; one notice", async (when) => {
  const { a, b, x, y, id } = await group();
  await say(a, id);
  expect([...(await row(id)).waiting].sort()).toEqual([x.id, y.id].sort());
  expect(await app.friends.tick()).toBe(1);
  const socket = await connect(app, a);
  const asked = judge.calls.length;
  if (when === "being written") {
    const held = gateway.hang();
    const writing = app.agentWorker.runOnce();
    await held.reached;
    expect((await halt(b, id)).status).toBe(200);
    held.release("我觉得可以去爬山。");
    await writing;
    await app.agentWorker.idle();
  } else expect((await halt(b, id)).status).toBe(200);
  await app.friends.idle();
  const notice = await socket.next((m) => m.type === "message" && m.message.system?.event === "agents_halted");
  expect(notice.message).toMatchObject({ conversationId: id, senderId: null, system: { actorId: b.id } });
  expect(notice.message.text).toContain("让 Agent 停止了接话");
  expect(await runsOf(id)).toEqual([["cancelled", "halted"]]);
  expect(await linesOf(id)).toEqual([]);
  expect(judge.calls.length).toBe(asked);
  await expectStill(id);
  // Nobody brings anything up either, however long it stays quiet; and pressed again it says nothing more.
  expect((await halt(a, id)).status).toBe(200);
  expect(await noticesOf(id)).toEqual([b.id]);
  await expectStill(id);
  await say(a, id, "好了，接着说吧");
  expect((await row(id)).waiting.length).toBe(2);
  expect((await row(id)).start_due_at).not.toBeNull();
  await turn("那就爬山。");
  expect(await linesOf(id)).toEqual(["那就爬山。"]);
  expect((await halt(b, id)).status).toBe(200);
  expect(await noticesOf(id)).toEqual([b.id, b.id]);
  await expectStill(id);
});

it.each([
  ["the next speaker is being chosen", "addressed_0"],
  ["it is asked whether the line promised something", "unkept_b"],
])("pressed as a turn has just posted, while %s, the next one does not start", async (_when, key) => {
  const { a, id } = await group();
  await say(a, id);
  const ask = judge.ask;
  let reached!: () => void, release!: () => void;
  const asking = new Promise<void>((resolve) => { reached = resolve; }), pressed = new Promise<void>((resolve) => { release = resolve; });
  going({ unkept_b: 1 });
  judge.ask = async (state, questions, signal) => {
    if (questions.some((q) => q.key === key)) {
      reached();
      await pressed;
    }
    return ask(state, questions, signal);
  };
  try {
    expect(await app.friends.tick()).toBe(1);
    gateway.reply("我去查一下天气。");
    const writing = app.agentWorker.runOnce();
    await asking;
    expect(await linesOf(id)).toEqual(["我去查一下天气。"]);
    expect((await halt(a, id)).status).toBe(200);
    release();
    await writing;
    await app.agentWorker.idle();
    await app.friends.idle();
  } finally {
    release();
    judge.ask = ask;
  }
  // What was said stays, and nobody follows it.
  expect(await linesOf(id)).toEqual(["我去查一下天气。"]);
  await expectStill(id);
});

it("a person's line still being judged is settled by it: nobody answers that one afterwards", async () => {
  const { a, b, id } = await group();
  const ask = judge.ask;
  let reached!: () => void, release!: () => void;
  const asking = new Promise<void>((resolve) => { reached = resolve; }), pressed = new Promise<void>((resolve) => { release = resolve; });
  judge.ask = async (state, questions, signal) => {
    reached();
    await pressed;
    return ask(state, questions, signal);
  };
  try {
    expect((await api(app, a, "POST", `/api/conversations/${id}/messages`, { text: "大家说说", clientTxn: `halt${++n}` })).status).toBe(201);
    await asking;
    expect((await halt(b, id)).status).toBe(200);
  } finally {
    release();
    judge.ask = ask;
  }
  await app.friends.idle();
  await expectStill(id);
});
