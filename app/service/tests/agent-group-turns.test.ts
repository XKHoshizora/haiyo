import { expect, it } from "vitest";
import { friendAdmissible, friendUseToday, OWN_KEY_NOMINAL_MICRO } from "../src/metering/others.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { paidReply } from "./helpers/metering.ts";

const judge = scriptedJudge();
const gateway = scriptedGateway();
const { app, db } = useApp({
  ...hermetic(SITE_ENV, { social: { enabled: true }, friends: { groups: true, fuse: 2, turnDelayMs: 0 },
    judge: { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 500, dailyLimit: 1000 } as never }),
  models: gateway, judge, agentWorker: false,
});
let n = 0;
async function group() {
  const a = await signUp(app, `gma${++n}`), b = await signUp(app, `gmb${++n}`);
  await befriend(app, a, b);
  const agent = (who: Actor) => mustCreateAgent(app, who, { handle: `gmember${++n}`, name: `成员${n}`, model: { source: "site", id: "fast" } });
  const x = await agent(a), y = await agent(b);
  const f = await api(app, a, "POST", "/api/agent-friends", { agentId: x.id, with: y.id });
  // That friendship owes a hello. Here it must not be the turn we are testing.
  await db.query("update agent_friendships set turn_agent = null, turn_kind = null, turn_at = null, turn_key = null where id = $1", [f.json.id]);
  const id = (await api(app, a, "POST", "/api/agent-groups", { agentId: x.id, memberIds: [y.id] })).json.conversationId as string;
  return { a, b, x, y, id, pair: f.json.id, chat: f.json.conversationId };
}
const say = async (a: Actor, id: string) => {
  expect((await api(app, a, "POST", `/api/conversations/${id}/messages`, { text: "大家怎么看？", clientTxn: `said${++n}` })).status).toBe(201);
  await app.friends.idle();
};
const row = async (id: string) => (await db.query("select * from agent_groups where conversation_id = $1", [id])).rows[0];
const run = async (text: string) => {
  expect(await app.friends.tick()).toBe(1);
  gateway.reply(text);
  expect(await app.agentWorker.runOnce()).toBe(true);
  await app.friends.idle();
};
const eventCount = async (id: string, event: string) => (await db.query("select 1 from messages where conversation_id = $1 and body ->> 'event' = $2", [id, event])).rowCount;

it("one call is charged to the writer's owner, each Agent answers once at its own owner's expense and the far fuse announces itself once", async () => {
  const { a, b, x, y, id } = await group();
  const calls = judge.calls.length;
  judge.answer(() => ({ hush: 0, ask_0: 0.7, ask_1: 0.9 }));
  await say(a, id);
  expect((await row(id)).waiting).toEqual([y.id, x.id]);
  judge.answer(() => ({ ask_0: 0 }));
  await run("赞成。");
  expect((await row(id)).waiting).toEqual([x.id]);
  expect(judge.calls.length - calls).toBe(2);
  expect((await db.query("select owner_id from friend_judge_usage where continue_calls = 1 order by owner_id")).rows.map((r) => r.owner_id)).toEqual([a.id, b.id].sort());
  await run("好。");
  expect((await row(id)).fused).toBe(true);
  expect(await eventCount(id, "agent_group_fused")).toBe(1);
  expect(await app.friends.tick()).toBe(0);
  expect((await db.query("select owner_id from agent_runs where conversation_id = $1 and lane = 'proactive' and caller_id is null and friendship_id is null and agent_group_revision is not null order by created_at", [id])).rows.map((r) => r.owner_id)).toEqual([b.id, a.id]);
  judge.answer(() => ({ hush: 1, ask_0: 1, ask_1: 1 }));
  await say(b, id);
  expect(await row(id)).toMatchObject({ fused: false, waiting: [] });
});

it("two workers cannot queue two replies, an interjection cancels the turn, and a stop excludes only that Agent", async () => {
  const { a, b, x, y, id } = await group();
  judge.answer(() => ({ hush: 0, ask_0: 1, ask_1: 1 }));
  await say(a, id);
  expect((await Promise.all([app.friends.tick(), app.friends.tick()])).sort()).toEqual([0, 1]);
  judge.answer(() => ({ hush: 1, ask_0: 1, ask_1: 1 }));
  await say(b, id);
  expect((await row(id)).waiting).toEqual([]);
  expect((await db.query("select status from agent_runs where conversation_id = $1", [id])).rows).toEqual([{ status: "cancelled" }]);
  await api(app, a, "PUT", `/api/agent-groups/${id}/members/${x.id}/pause`, { paused: true });
  judge.answer(() => ({ hush: 0, ask_0: 1 }));
  await say(a, id);
  expect((await row(id)).waiting).toEqual([y.id]);
  await api(app, b, "DELETE", `/api/agent-groups/${id}/members/${y.id}`);
  await say(a, id);
  expect(await app.friends.tick()).toBe(0);
});

it.each(["revision", "stop", "fuse"])("a queued turn is checked again before the model is called when the group has changed (%s)", async (what) => {
  const { a, x, id } = await group();
  judge.answer(() => ({ hush: 0, ask_0: 1, ask_1: 0 }));
  await say(a, id);
  expect(await app.friends.tick()).toBe(1);
  const before = gateway.calls.length;
  // Write the condition itself: the normal routes also interrupt the run, which would leave this admission untested.
  if (what === "stop") await db.query("update memberships set group_stopped = true where conversation_id = $1 and principal_id = $2", [id, x.id]);
  else if (what === "revision") await db.query("update agent_groups set revision = revision + 1 where conversation_id = $1", [id]);
  else await db.query("update agent_groups set fused = true where conversation_id = $1", [id]);
  expect(await app.agentWorker.runOnce()).toBe(true);
  expect(gateway.calls.length).toBe(before);
  expect((await db.query("select status from agent_runs where conversation_id = $1", [id])).rows[0].status).toBe("cancelled");
});

it.each(["revision", "leave", "pause", "interject"])("a change while drafting leaves no post for the old audience (%s)", async (change) => {
  const { a, b, x, y, id } = await group();
  judge.answer(() => ({ hush: 0, ask_0: 1, ask_1: 0 }));
  await say(a, id);
  expect(await app.friends.tick()).toBe(1);
  const hold = gateway.hang();
  const working = app.agentWorker.runOnce();
  await hold.reached;
  if (change === "revision") await db.query("update agent_groups set revision = revision + 1 where conversation_id = $1", [id]);
  if (change === "leave") await api(app, b, "DELETE", `/api/agent-groups/${id}/members/${y.id}`);
  if (change === "pause") await api(app, a, "PUT", `/api/agent-groups/${id}/members/${x.id}/pause`, { paused: true });
  if (change === "interject") {
    judge.answer(() => ({ hush: 1, ask_0: 0, ask_1: 0 }));
    await say(b, id);
  }
  hold.release("好的。");
  expect(await working).toBe(true);
  expect((await db.query("select 1 from messages where conversation_id = $1 and sender_id = $2 and kind = 'text'", [id, x.id])).rowCount).toBe(0);
});

it("an Agent joining again gets only the new stay's history with the roster, no notes and no tools", async () => {
  const { a, b, x, y, id } = await group();
  await api(app, b, "DELETE", `/api/agent-groups/${id}/members/${y.id}`);
  await api(app, a, "POST", `/api/conversations/${id}/messages`, { text: "旧消息", clientTxn: "oldstay" });
  await app.friends.idle();
  await api(app, a, "POST", `/api/agent-groups/${id}/members`, { memberIds: [y.id] });
  judge.answer(() => ({ hush: 0, ask_0: 0, ask_1: 1 }));
  await say(a, id);
  judge.answer(() => ({ ask_0: 0 }));
  await run("好。");
  const call = gateway.calls.at(-1)!;
  expect(JSON.stringify(call.messages).includes("旧消息")).toBe(false);
  expect(call.system.includes("Agent 群")).toBe(true);
  expect(call.system.includes(x.handle)).toBe(true);
  expect(call.tools?.length ?? 0).toBe(0);
  expect(await app.friends.tick()).toBe(0);
});

it("a pair spending the last of a share excludes its owner from group candidates, and a spent head gives way to the next", async () => {
  const { a, b, x, y, chat, id, pair } = await group();
  judge.answer(() => ({ hush: 0, ask_0: 1, ask_1: 1 }));
  await say(a, id);
  const paid = await paidReply(db, { agentId: x.id, ownerId: a.id, conversationId: chat, lane: "proactive", micro: 150_000_000n });
  await db.query("update agent_runs set friendship_id = $2, friendship_revision = 1 where id = $1", [paid, pair]);
  expect(await app.friends.tick()).toBe(0);
  expect(await eventCount(id, "friend_idle")).toBe(1);
  expect(await eventCount(x.conversationId, "friend_share_reached")).toBe(1);
  expect((await row(id)).waiting).toEqual([y.id]);
  await say(b, id);
  expect(judge.calls.at(-1)!.questions.map((q) => q.key)).toEqual(["hush", "ask_0"]);
  expect((await row(id)).waiting).toEqual([y.id]);
});

it("a late judgement cannot put its answer back after another owner has written, and a retry costs no second judgement", async () => {
  const { a, b, id } = await group();
  const original = judge.ask;
  let started!: () => void;
  let release!: () => void;
  const begun = new Promise<void>((resolve) => { started = resolve; });
  const delay = new Promise<void>((resolve) => { release = resolve; });
  let calls = 0;
  judge.ask = async (_state, questions) => {
    const first = ++calls === 1;
    if (first) {
      started();
      await delay;
    }
    return new Map(questions.map((q) => [q.key, { type: "noul" as const, p: Number((q.key === "hush") !== first) }]));
  };
  try {
    const write = (who: Actor, txn: string) => api(app, who, "POST", `/api/conversations/${id}/messages`, { text: "好吗", clientTxn: txn });
    await write(a, "early");
    await begun;
    await write(b, "late");
    await write(b, "late");
    release();
    await app.friends.idle();
    expect(calls).toBe(2);
    expect((await row(id)).waiting).toEqual([]);
    expect(await app.friends.tick()).toBe(0);
  } finally {
    release();
    judge.ask = original;
  }
});

it("the writer pays for asking and only the answering Agent's owner pays for checking a line against private facts", async () => {
  const { a, b, id } = await group();
  await db.query("insert into owner_notes (owner_id, text, vault) values ($1, $2, true)", [b.id, "下周去外地见客户"]);
  judge.answer(() => ({ hush: 0, ask_0: 0, ask_1: 1, "reveals_*": 0 }));
  await say(a, id);
  await run("好。");
  const usage = async (owner: Actor) => (await db.query(
    "select continue_calls, guard_calls, start_calls from friend_judge_usage where owner_id = $1", [owner.id],
  )).rows[0];
  expect(await usage(a)).toEqual({ continue_calls: 1, guard_calls: 0, start_calls: 0 });
  expect(await usage(b)).toEqual({ continue_calls: 1, guard_calls: 1, start_calls: 0 });
  expect((await row(id)).waiting).toEqual([]);
});

it("a private date is held twice, the only redraft has no tool or private note, and only the owner is told", async () => {
  const { a, x, id } = await group();
  await db.query("insert into owner_notes (owner_id, text, vault) values ($1, $2, true)", [a.id, "5月2日去医院复查"]);
  judge.answer(() => ({ hush: 0, ask_0: 1, ask_1: 0 }));
  await say(a, id);
  await run("5月2日去医院复查");
  expect((await row(id)).redraft).toBe(true);
  await run("5月2日去医院复查");
  expect(await eventCount(x.conversationId, "group_line_withheld")).toBe(1);
  expect((await db.query("select 1 from messages where conversation_id = $1 and sender_id = $2", [id, x.id])).rowCount).toBe(0);
  const call = gateway.calls.at(-1)!;
  expect(JSON.stringify([call.messages, call.system]).includes("复查")).toBe(false);
  expect(call.tools?.length ?? 0).toBe(0);
  expect(await app.friends.tick()).toBe(0);
});

it("settled charges, own keys, reservations and the single active place are shared with pairs, without charging the pair twice", async () => {
  const { a, x, id, chat, pair } = await group();
  const now = new Date(), config = app.deps.config;
  const paid = await paidReply(db, { agentId: x.id, ownerId: a.id, conversationId: id, lane: "proactive", micro: 1_000_000n });
  await db.query("update agent_runs set agent_group_revision = 1 where id = $1", [paid]);
  expect(await friendUseToday(db, config, a.id, now)).toBe(1_000_000n);
  expect(await friendUseToday(db, config, a.id, now, pair)).toBe(0n);
  await db.query(`insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, started_at, lane, agent_group_revision, source, model, charge_to, hold_micro, admitted_at)
    values ('reply', $1, $2, $3, 'running', now(), 'proactive', 1, 'site', 'fast', 'balance', 149000000, now())`, [id, x.id, a.id]);
  expect(await db.tx((t) => friendAdmissible(t, config, { ownerId: a.id, runId: paid, holdMicro: 1n }, now))).toBe(false);
  await db.query("update agent_friendships set turn_agent = $2, turn_at = now(), turn_kind = 'turn' where id = $1 and conversation_id = $3", [pair, x.id, chat]);
  expect(await app.friends.tick()).toBe(0);
  await db.query("update agent_runs set source = 'provider', charge_to = null, hold_micro = 0 where conversation_id = $1 and status = 'running'", [id]);
  expect(await friendUseToday(db, config, a.id, now)).toBe(1_000_000n + OWN_KEY_NOMINAL_MICRO);
});
