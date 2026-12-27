import { noActivity } from "./helpers/no-activity.ts";
import { expect, it, vi } from "vitest";
import { DISCUSSION } from "../src/agents/friends/group-decision.ts";
import { recoverRuns } from "../src/agents/port-impl.ts";
import { REPLY_LANGUAGE_FOR } from "../src/agents/runtime/prompt.ts";
import { leaveAgentGroups, lockGroupsForDeletion } from "../src/social/agent-groups.ts";
import { disableAgentIn } from "../src/social/reports.ts";
import { friendAdmissible, friendRoomFor, friendChatsByFriend, friendUseToday, OWN_KEY_NOMINAL_MICRO } from "../src/metering/others.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { plantedSelf } from "./helpers/planted-self.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { paidReply } from "./helpers/metering.ts";
import { announcePresence } from "../src/accounts/announce.ts";

const judge = scriptedJudge();
const gateway = scriptedGateway();
let searches = 0, refused = 0;
const { app, db } = useApp({
  ...hermetic(SITE_ENV, { social: { enabled: true }, friends: { groups: true, fuse: 2, turnDelayMs: 0, groupTalk: "observe" },
    // (`timeoutMs`: the check of whether a reply promises something has min(this, 1 s), the wait for the group's decision within it: long
    // enough that a slow machine does not lose the call.)
    judge: { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 5000, dailyLimit: 1000 } as never }),
  models: gateway, judge, agentWorker: false, tools: true,
  logStream: { write(line) {
    if (JSON.parse(line).metric === "web_query_refused") refused++;
  } },
  webEngine: { name: "fake", async searchWeb() { searches++; return { results: [] }; } },
});
plantedSelf({ app, db });
let n = 0;
async function group(paid = false) {
  const a = await signUp(app, `gma${++n}`), b = await signUp(app, `gmb${++n}`);
  await befriend(app, a, b);
  const agent = (who: Actor) => mustCreateAgent(app, who, { handle: `gmember${++n}`, name: `成员${n}`, proactive: true, model: { source: "site", id: paid && who === a ? "thinker" : "fast" } });
  const x = await agent(a), y = await agent(b);
  const f = await api(app, a, "POST", "/api/agent-friends", { agentId: x.id, with: y.id });
  // That friendship owes a hello. Here it must not be the turn we are testing.
  await db.query("update agent_friendships set turn_agent = null, turn_kind = null, turn_at = null, turn_key = null where id = $1", [f.json.id]);
  const id = (await api(app, a, "POST", "/api/conversations", { title: "g", memberIds: [], agentIds: [x.id, y.id] })).json.id as string;
  return { a, b, x, y, id, pair: f.json.id, chat: f.json.conversationId };
}
const say = async (a: Actor, id: string, text = "大家怎么看？") => {
  expect((await api(app, a, "POST", `/api/conversations/${id}/messages`, { text, clientTxn: `said${++n}` })).status).toBe(201);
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

it.each(["everywhere", "in this group alone"])("a mention of an Agent its owner paused %s says so on the message, to its writer alone; a line that calls nobody says nothing", async (where) => {
  const { a, b, y, id } = await group();
  judge.answer(() => ({ closing: 0, "adds_*": 0, hush: 1, addressed_0: 0, addressed_1: 0 }));
  if (where === "everywhere") expect((await api(app, b, "POST", `/api/agents/${y.id}/pause`)).status).toBe(200);
  else await db.query("update memberships set group_stopped = true where conversation_id = $1 and principal_id = $2", [id, y.id]);
  const name = (await db.query<{ name: string }>("select display_name as name from principals where id = $1", [y.id])).rows[0]!.name;
  const text = `@${name} 你看呢`;
  const send = (said: object) => api(app, a, "POST", `/api/conversations/${id}/messages`, { clientTxn: `said${++n}`, ...said });
  const called = await send({ text, mentions: [{ id: y.id, start: 0, length: name.length + 1 }] });
  expect(called.json.message.refused).toEqual([{ agentId: y.id, reason: "paused" }]);
  expect((await send({ text: "大家怎么看？" })).json.message.refused).toBeUndefined();
  // Who may not call it at all hears nothing of its state either, as in every group.
  await db.query("update agents set group_mentions = 'owner' where principal_id = $1", [y.id]);
  expect((await send({ text, mentions: [{ id: y.id, start: 0, length: name.length + 1 }] })).json.message.refused).toBeUndefined();
  await app.friends.idle();
});

it("that somebody left or came back is told where writing hangs on it, the chat of two Agents, and in no group of Agents", async () => {
  const { b, id, chat } = await group();
  const told: string[] = [];
  await announcePresence({ db, conversations: { publish: (what) => void told.push(...what.conversations.map((c) => c.conversationId)) } }, { error: (e: unknown) => { throw e; } }, b.id);
  expect(told).toContain(chat);
  expect(told).not.toContain(id);
});

it("lets the same Agent finish and keeps the other waiting turn exactly once", async () => {
  const { a, id, x, y } = await group();
  judge.answer(() => ({ closing: 0, "adds_*": 0, hush: 0, addressed_0: 1, addressed_1: 0.98 }));
  const text = "现在几点？";
  await say(a, id, text);
  expect(await app.friends.tick()).toBe(1);
  expect(isWaiting(await row(id), [x.id, y.id])).toBe(true);
  judge.answer(() => ({ unkept_b: 1, "reveals_*": 0, closing: 0, "adds_*": 0, adds_waiting: 1, addressed_0: 0 }));
  const before = gateway.calls.length;
  const calls = judge.calls.length;
  gateway.reply("我这就看一下。").callTools([{ name: "current_time", input: {} }]).reply("看过了。");
  expect(await app.agentWorker.runOnce()).toBe(true);
  await app.agentWorker.idle();
  await app.friends.idle();
  expect(gateway.calls.length - before).toBe(1);
  expect(isWaiting(await row(id), [x.id, y.id])).toBe(true);
  expect(await app.friends.tick()).toBe(0);
  expect(await app.agentWorker.runOnce()).toBe(true);
  await app.friends.idle();
  const checked = judge.calls.slice(calls).filter((c) => c.questions.some((q) => q.key === "unkept_b"));
  expect(checked.length).toBe(1);
  expect(JSON.parse(checked[0]!.state).person_said === text).toBe(true);
  expect(gateway.calls.length - before).toBe(3);
  expect(gateway.calls[before + 1]!.tools?.some((t) => t.name === "current_time")).toBe(true);
  await vi.waitFor(async () => {
    const runs = await db.query("select 1 from agent_runs where conversation_id = $1 and status = 'done' and diagnostics->'promise'->>'acted' = 'true'", [id]);
    expect(runs.rowCount).toBe(2);
  });
  expect(isWaiting(await row(id), [y.id])).toBe(true);
  judge.answer(() => ({ unkept_b: 0, "reveals_*": 0, closing: 1, "adds_*": 0 }));
  await run(text);
  expect(await app.friends.tick()).toBe(0);
  expect((await db.query("select 1 from agent_runs where conversation_id = $1 and agent_id = $2 and status = 'done'", [id, y.id])).rowCount).toBe(1);

  function isWaiting(group: { waiting: string[] }, agents: string[]) {
    return group.waiting.length === agents.length && agents.every((agent, i) => group.waiting[i] === agent);
  }
});

it("each candidate call is charged to the writer's owner, each Agent answers once at its own owner's expense and the far fuse announces itself once", async () => {
  const { a, b, x, y, id } = await group();
  const calls = judge.calls.length;
  judge.answer(() => ({ closing: 0, "adds_*": 0, hush: 0, addressed_0: 0.96, addressed_1: 0.98 }));
  await say(a, id);
  expect((await row(id)).waiting).toEqual([y.id, x.id]);
  judge.answer(() => ({ closing: 0, "adds_*": 0, adds_waiting: 1, addressed_0: 0 }));
  await run("赞成。");
  expect((await row(id)).waiting).toEqual([x.id]);
  // Both questions for the keeper are due as soon as the line posts. Even a
  // never-answering optional check must not delay either one, or take the last place.
  expect(judge.calls.length - calls).toBe(5);
  expect(judge.calls[calls + 4]!.questions.map((q) => q.key)).toEqual(["unkept_b"]);
  expect((await db.query("select 1 from friend_judge_usage where owner_id = any($1::uuid[]) and continue_calls = 2", [[a.id, b.id]])).rowCount).toBe(2);
  expect((await db.query("select calls from judge_usage")).rows).toEqual([{ calls: 5 }]);
  await run("好。");
  expect((await row(id)).fused).toBe(true);
  expect(await eventCount(id, "agent_group_fused")).toBe(1);
  expect(await app.friends.tick()).toBe(0);
  // Both turns answer the same person, even after another Agent has spoken. Only the second speaker
  // belongs to the writer. The first spends its own owner's share. Both still belong to the keeper.
  const paid = await db.query(
    `select owner_id, lane from agent_runs where conversation_id = $1 and caller_id is null
        and friendship_id is null and agent_group_revision is not null order by created_at`, [id],
  );
  expect(paid.rows).toEqual([{ owner_id: b.id, lane: "proactive" }, { owner_id: a.id, lane: "own" }]);
  expect(await friendUseToday(db, app.deps.config, a.id, new Date())).toBe(0n);
  expect(await friendUseToday(db, app.deps.config, b.id, new Date())).toBeGreaterThan(0n);
  judge.answer(() => ({ closing: 0, "adds_*": 0, hush: 1, addressed_0: 1, addressed_1: 1 }));
  await say(b, id);
  expect(await row(id)).toMatchObject({ fused: false, waiting: [] });
});

it("two workers cannot queue two replies, an interjection cancels the turn, and a stop excludes only that Agent", async () => {
  const { a, b, x, y, id } = await group();
  judge.answer(() => ({ closing: 0, "adds_*": 0, hush: 0, addressed_0: 1, addressed_1: 1 }));
  await say(a, id);
  expect((await Promise.all([app.friends.tick(), app.friends.tick()])).sort()).toEqual([0, 1]);
  judge.answer(() => ({ closing: 0, "adds_*": 0, hush: 1, addressed_0: 1, addressed_1: 1 }));
  await say(b, id);
  expect((await row(id)).waiting).toEqual([]);
  expect((await db.query("select status from agent_runs where conversation_id = $1", [id])).rows).toEqual([{ status: "cancelled" }]);
  await api(app, a, "PUT", `/api/agent-groups/${id}/members/${x.id}/pause`, { paused: true });
  judge.answer(() => ({ closing: 0, "adds_*": 0, hush: 0, addressed_0: 1 }));
  await say(a, id);
  expect((await row(id)).waiting).toEqual([y.id]);
  await api(app, b, "DELETE", `/api/agent-groups/${id}/members/${y.id}`);
  await say(a, id);
  expect(await app.friends.tick()).toBe(0);
});

it.each(["revision", "stop", "fuse"])("a queued turn is checked again before the model is called when the group has changed (%s)", async (what) => {
  const { a, x, id } = await group();
  judge.answer(() => ({ closing: 0, "adds_*": 0, hush: 0, addressed_0: 1, addressed_1: 0 }));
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
  judge.answer(() => ({ closing: 0, "adds_*": 0, hush: 0, addressed_0: 1, addressed_1: 0 }));
  await say(a, id);
  expect(await app.friends.tick()).toBe(1);
  const hold = gateway.hang();
  const working = app.agentWorker.runOnce();
  await hold.reached;
  if (change === "revision") await db.query("update agent_groups set revision = revision + 1 where conversation_id = $1", [id]);
  if (change === "leave") await api(app, b, "DELETE", `/api/agent-groups/${id}/members/${y.id}`);
  if (change === "pause") await api(app, a, "PUT", `/api/agent-groups/${id}/members/${x.id}/pause`, { paused: true });
  if (change === "interject") {
    judge.answer(() => ({ closing: 0, "adds_*": 0, hush: 1, addressed_0: 0, addressed_1: 0 }));
    await say(b, id);
  }
  hold.release("好的。");
  expect(await working).toBe(true);
  expect((await db.query("select 1 from messages where conversation_id = $1 and sender_id = $2 and kind = 'text'", [id, x.id])).rowCount).toBe(0);
});

it("an Agent joining again gets the new stay's history and public tools when answering another person", async () => {
  const { a, b, x, y, id } = await group();
  await api(app, b, "DELETE", `/api/agent-groups/${id}/members/${y.id}`);
  await api(app, a, "POST", `/api/conversations/${id}/messages`, { text: "旧消息", clientTxn: "oldstay" });
  await app.friends.idle();
  await api(app, a, "POST", `/api/agent-groups/${id}/members`, { memberIds: [y.id] });
  judge.answer(() => ({ closing: 0, "adds_*": 0, hush: 0, addressed_0: 0, addressed_1: 1 }));
  await say(a, id);
  judge.answer(() => ({ closing: 0, "adds_*": 0, addressed_0: 0 }));
  await run("好。");
  const call = gateway.calls.at(-1)!;
  noActivity(call);
  expect(JSON.stringify(call.messages).includes("旧消息")).toBe(false);
  expect(call.system.includes("Agent 群")).toBe(true);
  expect(call.system.includes(x.handle)).toBe(true);
  expect(call.tools?.map((t) => t.name).sort()).toEqual(["app_guide", "current_time", "read_file", "search_web"]);
  expect(call.system.includes("search_web") && call.system.includes("current_time")).toBe(true);
  expect(await app.friends.tick()).toBe(0);
});

it("a name in kana in a Chinese line, an Agent's or a person's here, makes the answer no Japanese one", async () => {
  const { a, b, x, id } = await group();
  await db.query("update principals set display_name = case when id = $1 then 'ミオ' else 'ミナ' end where id in ($1, $2)", [x.id, b.id]);
  judge.answer(() => ({ closing: 0, "adds_*": 0, hush: 0, addressed_0: 1, addressed_1: 0 }));
  await say(a, id, "请问ミオ和ミナ周日能来吗？");
  judge.answer(() => ({ closing: 0, "adds_*": 0, addressed_0: 0 }));
  await run("能来。");
  expect(gateway.calls.at(-1)!.system).toContain(REPLY_LANGUAGE_FOR.zh);
});
it("a pair spending the last of a share excludes its owner from group candidates, and a spent head gives way to the next", async () => {
  const { a, b, x, y, chat, id, pair } = await group();
  judge.answer(() => ({ closing: 0, "adds_*": 0, hush: 0, addressed_0: 1, addressed_1: 1 }));
  await say(b, id);
  const paid = await paidReply(db, { agentId: x.id, ownerId: a.id, conversationId: chat, lane: "proactive", micro: 150_000_000n });
  await db.query("update agent_runs set friendship_id = $2, friendship_revision = 1 where id = $1", [paid, pair]);
  expect(await app.friends.tick()).toBe(0);
  expect(await eventCount(id, "friend_idle")).toBe(1);
  expect(await eventCount(x.conversationId, "friend_share_reached")).toBe(1);
  expect((await row(id)).waiting).toEqual([y.id]);
  await say(b, id);
  expect(judge.calls.at(-1)!.questions.map((q) => q.key)).toEqual(["hush", "addressed_0", "adds_0", "closing", "room", "each", ...(DISCUSSION.at === null ? [] : ["discuss"])]);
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
    expect(calls).toBe(4);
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
  judge.answer(() => ({ closing: 0, "adds_*": 0, hush: 0, addressed_0: 0, addressed_1: 1, "reveals_*": 0 }));
  await say(a, id);
  await run("好。");
  const usage = async (owner: Actor) => (await db.query(
    "select continue_calls, guard_calls, start_calls from friend_judge_usage where owner_id = $1", [owner.id],
  )).rows[0];
  expect(await usage(a)).toEqual({ continue_calls: 2, guard_calls: 0, start_calls: 0 });
  // The guard's check against the private fact. (Whether the line kept its promise is counted on nobody: judge/day.ts.)
  expect(await usage(b)).toEqual({ continue_calls: 1, guard_calls: 1, start_calls: 0 });
  expect((await row(id)).waiting).toEqual([]);
});

it("with the judge away, the Agent a person calls by name answers once and nobody else does; a line nobody could check is told as that and not drafted again", async () => {
  const { a, x, y, id } = await group();
  judge.answer(() => new Error("down"));
  const name = async (who: { id: string }) => (await db.query<{ name: string }>("select display_name as name from principals where id = $1", [who.id])).rows[0]!.name;
  await say(a, id, `${await name(y)}，你周末一般怎么过？`);
  expect((await row(id)).waiting).toEqual([y.id]);
  await run("我一般在家看书。");
  expect((await db.query("select sender_id from messages where conversation_id = $1 and kind = 'text' order by seq desc limit 1", [id])).rows).toEqual([{ sender_id: y.id }]);
  expect(await app.friends.tick()).toBe(0);
  await db.query("insert into owner_notes (owner_id, text, vault) values ($1, $2, true)", [a.id, "5月2日去医院复查"]);
  await say(a, id, `${await name(x)}，你呢？`);
  expect((await row(id)).waiting).toEqual([x.id]);
  const drafts = gateway.calls.length;
  await run("我喜欢出门走走。");
  expect(gateway.calls.length - drafts).toBe(1);
  expect(await row(id)).toMatchObject({ waiting: [], redraft: false });
  expect(await app.friends.tick()).toBe(0);
  expect((await db.query("select body ->> 'unchecked' as unchecked from messages where conversation_id = $1 and body ->> 'event' = 'group_line_withheld'", [x.conversationId])).rows).toEqual([{ unchecked: "true" }]);
});

it("a private date is held twice, the redraft keeps public tools without the note and only the owner is told", async () => {
  const before = judge.calls.length;
  const { a, x, id } = await group();
  await db.query("insert into owner_notes (owner_id, text, vault) values ($1, $2, true)", [a.id, "5月2日去医院复查"]);
  judge.answer(() => ({ closing: 0, "adds_*": 0, hush: 0, addressed_0: 1, addressed_1: 0 }));
  await say(a, id);
  await run("5月2日去医院复查");
  expect((await row(id)).redraft).toBe(true);
  expect(judge.calls.slice(before).some((c) => c.questions[0]?.key === "unkept_b")).toBe(false);
  await run("5月2日去医院复查");
  const second = gateway.calls.at(-1)!;
  expect(second.messages.length).toBe(1);
  expect(second.system.includes("原文") && second.system.includes("日期") && second.system.includes("换个话题") === false).toBe(true);
  expect(JSON.stringify(second.messages).includes("（系统")).toBe(false);
  expect(await eventCount(x.conversationId, "group_line_withheld")).toBe(1);
  expect((await db.query("select 1 from messages where conversation_id = $1 and sender_id = $2", [id, x.id])).rowCount).toBe(0);
  const call = gateway.calls.at(-1)!;
  expect(JSON.stringify([call.messages, call.system]).includes("复查")).toBe(false);
  expect(call.tools?.map((t) => t.name).sort()).toEqual(["app_guide", "current_time", "read_file", "search_web", "timer"]);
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
  // What a turn in flight holds is not spent: the share still admits one more (the single place keeps it waiting).
  expect(await db.tx((t) => friendAdmissible(t, config, a.id, now))).toBe(true);
  await db.query("update agent_friendships set turn_agent = $2, turn_at = now(), turn_kind = 'turn' where id = $1 and conversation_id = $3", [pair, x.id, chat]);
  expect(await app.friends.tick()).toBe(0);
  await db.query("update agent_runs set source = 'provider', charge_to = null, hold_micro = 0 where conversation_id = $1 and status = 'running'", [id]);
  expect(await friendUseToday(db, config, a.id, now)).toBe(1_000_000n + OWN_KEY_NOMINAL_MICRO);
  // The key was counted once at admission. What the turn's own searches were charged counts beside
  // the nominal between its rounds, just as on a site model.
  const left = 149_000_000n - OWN_KEY_NOMINAL_MICRO;
  const { rows: [turn] } = await db.query<{ id: string }>("select id from agent_runs where conversation_id = $1 and status = 'running'", [id]);
  const room = (spend: bigint) => friendRoomFor(db, config, a.id, turn!.id, spend, now);
  expect([await room(left - 1n), await room(left)]).toEqual([true, false]);
});

// Leave a real second debtor behind every way the first run can end. A check of the array alone misses a lost wake-up,
// and a check of the wake-up alone misses a second run for the very Agent that just failed.
async function bothAsked(paid = false, writer: "a" | "b" = "a") {
  const g = await group(paid);
  judge.answer(() => ({ closing: 0, "adds_*": 0, hush: 0, addressed_0: 1, addressed_1: 1 }));
  await say(g[writer], g.id);
  expect((await row(g.id)).waiting).toEqual([g.x.id, g.y.id]);
  expect(await app.friends.tick()).toBe(1);
  return g;
}

async function answersAlone(id: string, speaker: string) {
  judge.answer(() => ({ closing: 0, "adds_*": 0, "addressed_*": 0 }));
  await run("好。");
  const sent = await db.query(
    `select m.sender_id from messages m join principals p on p.id = m.sender_id
      where m.conversation_id = $1 and p.kind = 'agent' and m.kind = 'text' order by m.seq desc limit 1`, [id],
  );
  expect(sent.rows).toEqual([{ sender_id: speaker }]);
  expect((await row(id)).waiting).toEqual([]);
  expect(await app.friends.tick()).toBe(0);
}

it.each(["unpaid", "failed", "empty"])("the next Agent speaks when no answer was posted by the first (%s)", async (end) => {
  const { id, y } = await bothAsked(end === "unpaid");
  const calls = gateway.calls.length;
  if (end === "failed") gateway.fail("provider_unavailable", { status: 502 });
  if (end === "empty") gateway.empty();
  expect(await app.agentWorker.runOnce()).toBe(true);
  expect(gateway.calls.length - calls).toBe(end === "unpaid" ? 0 : 1);
  const ended = (await db.query("select status, error from agent_runs where conversation_id = $1", [id])).rows;
  expect(ended).toHaveLength(1);
  if (end === "unpaid") expect(ended[0].error).toBe("no_quota");
  expect((await row(id)).waiting).toEqual([y.id]);
  await answersAlone(id, y.id);
});

it.each(["queued", "drafting"])("a global pause costs just the paused Agent its turn, even when resumed before the next pass (%s)", async (when) => {
  const { a, x, y, id } = await bothAsked();
  const gate = when === "drafting" ? gateway.hang() : null;
  const working = gate && app.agentWorker.runOnce();
  if (gate) await gate.reached;
  expect((await api(app, a, "POST", `/api/agents/${x.id}/pause`)).status).toBe(200);
  gate?.release("好。");
  if (working) await working;
  expect((await api(app, a, "POST", `/api/agents/${x.id}/resume`)).status).toBe(200);
  await answersAlone(id, y.id);
});

it.each(["queued", "drafting"])("the operator disabling an Agent leaves the next reply due (%s)", async (when) => {
  const { x, y, id } = await bothAsked();
  const gate = when === "drafting" ? gateway.hang() : null;
  const working = gate && app.agentWorker.runOnce();
  if (gate) await gate.reached;
  await db.tx((t) => disableAgentIn(t, x.id));
  gate?.release("好。");
  if (working) await working;
  await answersAlone(id, y.id);
});

it("a group's stop costs one place and continuing does not put it back", async () => {
  const { a, x, y, id } = await bothAsked();
  for (const paused of [true, false]) {
    expect((await api(app, a, "PUT", `/api/agent-groups/${id}/members/${x.id}/pause`, { paused })).status).toBe(200);
  }
  await answersAlone(id, y.id);
});

it("the first guard hit leaves the same Agent first and a clean redraft pays only that debt", async () => {
  const { a, x, y, id } = await bothAsked();
  await db.query("insert into owner_notes (owner_id, text, vault) values ($1, $2, true)", [a.id, "5月2日去医院复查"]);
  gateway.reply("5月2日去医院复查");
  await app.agentWorker.runOnce();
  expect(await row(id)).toMatchObject({ redraft: true, waiting: [x.id, y.id] });
  judge.answer(() => ({ closing: 0, "adds_*": 0, adds_waiting: 1, "addressed_*": 0, "reveals_*": 0 }));
  await run("好。");
  expect(await row(id)).toMatchObject({ redraft: false, waiting: [y.id] });
  await answersAlone(id, y.id);
  const cause = (await db.query("select min(seq)::int as seq from messages where conversation_id = $1 and kind = 'text'", [id])).rows[0];
  const turns = await db.query("select group_cause, triggered_by from agent_runs where conversation_id = $1", [id]);
  expect(turns.rows).toEqual(Array(3).fill({ group_cause: { seq: cause.seq, writer: "person", why: "addressed", asked: [cause.seq] }, triggered_by: "human" }));
});

it("a second guard hit tells only that owner and lets the next Agent answer without a redraft", async () => {
  const { a, x, y, id } = await bothAsked();
  await db.query("insert into owner_notes (owner_id, text, vault) values ($1, $2, true)", [a.id, "5月2日去医院复查"]);
  gateway.reply("5月2日去医院复查");
  await app.agentWorker.runOnce();
  await run("5月2日去医院复查");
  const second = gateway.calls.at(-1)!;
  expect(second.messages.length).toBe(1);
  expect(second.system.includes("原文") && second.system.includes("日期") && second.system.includes("换个话题") === false).toBe(true);
  expect(JSON.stringify(second.messages).includes("（系统")).toBe(false);
  expect(await eventCount(x.conversationId, "group_line_withheld")).toBe(1);
  expect(await eventCount(id, "group_line_withheld")).toBe(0);
  expect(await row(id)).toMatchObject({ waiting: [y.id], redraft: false });
  await answersAlone(id, y.id);
});

it.each(["failed", "partial", "refused"])("an Agent cannot hush earlier requests when its judgement is missing (%s)", async (why) => {
  const { y, id } = await bothAsked();
  const friends = app.deps.config.friends;
  const limit = friends.judgePerOwnerDay;
  try {
    if (why === "refused") friends.judgePerOwnerDay = 1;
    judge.answer(() => why === "failed" ? new Error("down") : {});
    gateway.reply("好。");
    await app.agentWorker.runOnce();
    await app.friends.idle();
    expect((await row(id)).waiting).toEqual([y.id]);
  } finally {
    friends.judgePerOwnerDay = limit;
  }
  await answersAlone(id, y.id);
});

it.each(["failed", "partial", "refused"])("an owner's next line leaves every earlier request standing when nobody can say whether it asked for quiet (%s)", async (why) => {
  const { a, x, y, id } = await bothAsked();
  const friends = app.deps.config.friends;
  const limit = friends.judgePerOwnerDay;
  try {
    if (why === "refused") friends.judgePerOwnerDay = 1;
    judge.answer(() => why === "failed" ? new Error("down") : { "addressed_*": 1 });
    const before = (await row(id)).causes;
    await say(a, id);
    // Nobody is brought in by the new line either.
    expect(await row(id)).toMatchObject({ waiting: [x.id, y.id], causes: before });
  } finally {
    friends.judgePerOwnerDay = limit;
  }
  judge.answer(() => ({ closing: 0, "adds_*": 0, adds_waiting: 1, "addressed_*": 0 }));
  await run("好。");
  expect((await row(id)).waiting).toEqual([y.id]);
  await answersAlone(id, y.id);
});

it("a queued run survives recovery and still answers before the next Agent", async () => {
  const { y, id } = await bothAsked();
  expect(await recoverRuns(app.deps.db, app.deps.config, app.log)).toBe(0);
  judge.answer(() => ({ closing: 0, "adds_*": 0, adds_waiting: 1, "addressed_*": 0 }));
  gateway.reply("好。");
  expect(await app.agentWorker.runOnce()).toBe(true);
  await app.friends.idle();
  await answersAlone(id, y.id);
});

it.each(["lost", "posted", "withheld"])("a recovered turn respects the decision already committed before the restart (%s)", async (how) => {
  const { a, x, y, id } = await bothAsked();
  const ticket = (await app.agentPort.claimNext())!;
  if (how === "withheld") await db.query("insert into owner_notes (owner_id, text, vault) values ($1, $2, true)", [a.id, "5月2日去医院复查"]);
  judge.answer(() => ({ closing: 0, "adds_*": 0, adds_waiting: 1, "addressed_*": 0, "reveals_*": 0 }));
  if (how !== "lost") {
    await app.agentPort.begin(ticket);
    expect(await app.agentPort.post(ticket, { text: how === "posted" ? "好。" : "5月2日去医院复查", reasoning: "", stopped: false, truncated: false }))
      .toBe(how === "posted" ? "posted" : "refused");
    await app.friends.idle();
  }
  expect(await recoverRuns(app.deps.db, app.deps.config, app.log)).toBe(1);
  if (how === "withheld") {
    expect(await row(id)).toMatchObject({ redraft: true, waiting: [x.id, y.id] });
    await run("好。");
  }
  expect((await row(id)).waiting).toEqual([y.id]);
  await answersAlone(id, y.id);
});

it.each(["said", "posted"] as const)("a restart between commit and the worker's callback still judges the last line once (%s)", async (which) => {
  const { a, id, y } = await group();
  const calls = judge.calls.length;
  const lost = vi.spyOn(app.friends, which).mockImplementationOnce(() => {});
  try {
    judge.answer(() => ({ closing: 0, "adds_*": 0, hush: 0, addressed_0: 1, addressed_1: 1 }));
    await say(a, id);
    if (which === "posted") {
      judge.answer(() => ({ closing: 0, "adds_*": 0, "addressed_*": 0 }));
      await run("好。");
    }
    expect(lost).toHaveBeenCalledTimes(1);
  } finally {
    lost.mockRestore();
  }
  judge.answer(() => ({ closing: 0, "adds_*": 0, adds_waiting: 1, hush: 0, addressed_0: 0, addressed_1: 1 }));
  await app.friends.tick();
  await app.friends.idle();
  expect(judge.calls.length - calls).toBe(which === "said" ? 2 : 5);
  expect((await row(id)).waiting).toEqual([y.id]);
  await app.friends.tick();
  gateway.reply("好。");
  expect(await app.agentWorker.runOnce()).toBe(true);
  await app.friends.idle();
  expect((await row(id)).waiting).toEqual([]);
});

// The ordinary question about the post fits in the last place. The extra call does not.
// Refusing that call must neither unask the first one nor take away a place already given.
it("when only the post's judgement fits the outstanding answer stays and the extra call costs nothing", async () => {
  const { a, id, y } = await bothAsked();
  const friends = app.deps.config.friends;
  const limit = friends.judgePerOwnerDay;
  const calls = judge.calls.length;
  try {
    // The two picks leave one place. Only the keeper can take it.
    friends.judgePerOwnerDay = 3;
    judge.answer(() => ({ closing: 1, "addressed_*": 0, "adds_*": 0 }));
    gateway.reply("我说完了。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    await app.friends.idle();
    expect(judge.calls.slice(calls).map((c) => c.questions[0]!.key).filter((k) => k !== "unkept_b")).toHaveLength(1);
    expect((await db.query("select continue_calls from friend_judge_usage where owner_id = $1", [a.id])).rows).toEqual([{ continue_calls: 3 }]);
    expect((await db.query("select calls, optional_calls from judge_usage")).rows).toEqual([{ calls: 4, optional_calls: 1 }]);
    expect((await row(id)).waiting).toEqual([y.id]);
  } finally {
    friends.judgePerOwnerDay = limit;
  }
  await answersAlone(id, y.id);
});

it("a restart during the extra question keeps its reservation and ignores the late no", async () => {
  const { a, id, y } = await bothAsked();
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => { release = resolve; });
  let checks = 0;
  const ask = judge.ask;
  const during = vi.spyOn(judge, "ask").mockImplementation(async (state, questions, signal) => {
    if (questions.length !== 1 || questions[0]!.key === "unkept_b" || ++checks > 1) return ask(state, questions, signal);
    await delayed;
    return new Map([[questions[0]!.key, { type: "noul", p: 0 }]]);
  });
  try {
    judge.answer(() => ({ closing: 1, "addressed_*": 0, "adds_*": 1 }));
    gateway.reply("我先说到这儿。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    await vi.waitFor(() => expect(checks).toBe(1));
    expect((await row(id)).judge_reserved).toBe(2);
    expect(await app.friends.tick()).toBe(0);
    await db.query("update agent_groups set judge_at = now() where conversation_id = $1", [id]);
    await app.friends.tick();
    await vi.waitFor(() => expect(checks).toBe(2));
    release();
    await app.friends.idle();
    expect(await row(id)).toMatchObject({ judge_reserved: 0, waiting: [y.id] });
    expect((await db.query("select continue_calls from friend_judge_usage where owner_id = $1", [a.id])).rows).toEqual([{ continue_calls: 4 }]);
    expect((await db.query("select calls from judge_usage")).rows).toEqual([{ calls: 5 }]);
    await answersAlone(id, y.id);
  } finally {
    release();
    during.mockRestore();
  }
});

it("a restart during a judgement reuses its reservation and an old response cannot overwrite the new one", async () => {
  const { a, id, y } = await group();
  let started!: () => void, release!: () => void;
  const begun = new Promise<void>((resolve) => { started = resolve; });
  const delayed = new Promise<void>((resolve) => { release = resolve; });
  const first = vi.spyOn(judge, "ask").mockImplementationOnce(async () => {
    started();
    await delayed;
    return new Map();
  });
  try {
    judge.answer(() => ({ closing: 0, "adds_*": 0, hush: 0, addressed_0: 0, addressed_1: 1 }));
    await api(app, a, "POST", `/api/conversations/${id}/messages`, { text: "大家怎么看？", clientTxn: "restart" });
    await begun;
    await app.friends.tick();
    expect(first).toHaveBeenCalledTimes(2);
    // The first process died here. Move only its lease past the database's clock, as the next worker would find it.
    await db.query("update agent_groups set judge_at = now() where conversation_id = $1", [id]);
    await app.friends.tick();
    await vi.waitFor(() => expect(first).toHaveBeenCalledTimes(4));
    release();
    await app.friends.idle();
    expect((await db.query("select continue_calls from friend_judge_usage where owner_id = $1", [a.id])).rows).toEqual([{ continue_calls: 2 }]);
    expect((await row(id)).waiting).toEqual([y.id]);
    await app.friends.tick();
    gateway.reply("好。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    await app.friends.idle();
    expect((await row(id)).waiting).toEqual([]);
  } finally {
    release();
    first.mockRestore();
  }
});

it.each(["friend_run", "visitor"])("an owner's fifty older groups cannot hide a turn ready for another owner (%s)", async (why) => {
  const { a, x, y, id, chat, pair } = await group();
  // The worker should not need 51 passes. Only the busy head is consulted for these fifty; the free group is a real turn.
  await db.query(
    `with made as (
       insert into conversations (type, creator_id, title)
       select 'agent_social', $1, '群' from generate_series(1, 50) returning id)
     insert into agent_groups (conversation_id, waiting, turn_at)
     select id, array[$2::uuid], now() - interval '1 minute' from made`, [a.id, x.id],
  );
  if (why === "friend_run") {
    await db.query("update agent_friendships set turn_agent = $2, turn_kind = 'turn', turn_at = now() where id = $1", [pair, x.id]);
  } else {
    await db.query(
      `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, covers_seq)
       values ('reply', $1, $2, $3, 'queued', 'others', 0)`, [chat, x.id, a.id],
    );
  }
  judge.answer(() => ({ closing: 0, "adds_*": 0, hush: 0, addressed_0: 0, addressed_1: 1 }));
  await say(a, id);
  expect(await app.friends.tick()).toBe(why === "friend_run" ? 2 : 1);
  expect((await db.query("select agent_id from agent_runs where conversation_id = $1 and status = 'queued'", [id])).rows).toEqual([{ agent_id: y.id }]);
});

async function addMember(a: Actor, id: string) {
  const z = await mustCreateAgent(app, a, { handle: `gmember${++n}`, name: `成员${n}`, proactive: true, model: { source: "site", id: "fast" } });
  expect((await api(app, a, "POST", `/api/agent-groups/${id}/members`, { memberIds: [z.id] })).status).toBe(200);
  return z;
}

// Keep the former writer's words in the window as well as trying each seat. Neither who can
// read this reply nor who wrote an earlier line decides what the speaker can look up on the web.
it.each(["joined", "watching", "person left", "Agent left", "left quietly"])("the clock, the guide and search stay available as the audience changes (%s)", async (what) => {
  const { a, b, x, y, id } = await group();
  await addMember(a, id);
  await db.query("update agents set web_search = true where principal_id = $1", [x.id]);
  if (what === "joined") expect((await api(app, b, "POST", `/api/conversations/${id}/join`)).status).toBe(200);
  if (what === "person left" || what === "Agent left") {
    judge.answer(() => ({ hush: 0, closing: 0, "addressed_*": 0, "adds_*": 0, addressed_1: Number(what === "Agent left") }));
    await say(what === "person left" ? b : a, id);
    if (what === "Agent left") await answersAlone(id, y.id);
  }
  expect((await api(app, b, "DELETE", `/api/agent-groups/${id}/members/${y.id}`)).status).toBe(200);
  if (what === "watching") {
    await db.query("insert into memberships (conversation_id, principal_id, role, joined_seq) select id, $2, 'observer', seq from conversations where id = $1", [id, b.id]);
  }
  judge.answer(() => ({ hush: 0, closing: 0, addressed_0: 1, addressed_1: 0, "adds_*": 0 }));
  await say(a, id);
  await answersAlone(id, x.id);
  expect(gateway.calls.at(-1)!.tools?.map((t) => t.name).sort()).toEqual(["app_guide", "current_time", "read_file", "search_web", "timer"]);
});

// The default search costs thirteen points. Ten left in the share admit it all the same: whatever is left
// admits one more, which may pass the share once (owner's ruling 2026-12-12). With a share the model's own
// first call has used up nothing is left, and it stays home. An owner's own question needs none of it at all.
it.each(["owner", "ten", "none"])("a search for another person goes out while something is left of the share, whatever it may cost (%s)", async (room) => {
  const { a, b, id, x } = await group();
  const own = room === "owner";
  await db.query("update accounts set others_points_micro = $2 where principal_id = $1", [a.id, room === "ten" ? 20_000_000 : 1_000_000]);
  // (Half a point is the smallest share there is: earlier turns used all but a thousandth of one, and the first call costs two.)
  const earlier = room === "none" ? 499_000n : 0n;
  if (earlier > 0n) {
    const run = await paidReply(db, { agentId: x.id, ownerId: a.id, conversationId: x.conversationId, lane: "proactive", micro: earlier });
    await db.query("update agent_runs set agent_group_revision = 1 where id = $1", [run]);
  }
  judge.answer(() => ({ hush: 0, closing: 0, addressed_0: 1, addressed_1: 0, "adds_*": 0 }));
  await say(own ? a : b, id);
  const before = searches, start = gateway.calls.length;
  gateway.callTools([{ name: "search_web", input: { query: "local weather" } }], { usage: { inputTokens: 2000, outputTokens: 10 } });
  await answersAlone(id, x.id);
  expect(gateway.calls[start]!.tools?.map((t) => t.name).sort()).toEqual(["app_guide", "current_time", "read_file", "search_web", ...(own ? ["timer"] : [])]);
  const count = room === "none" ? 0 : 1;
  expect(searches - before).toBe(count);
  const paid = (await db.query(
    `select r.lane, r.web_searches, r.hold_micro = 0 as released, u.cost_micro > 0 as model, u.web_micro > 0 as searched,
            (u.free_micro + u.balance_micro)::text as total
       from agent_runs r join usage_records u on u.run_id = r.id where r.conversation_id = $1`, [id],
  )).rows[0];
  expect(paid).toMatchObject({ lane: own ? "own" : "proactive", web_searches: count, released: true, model: true, searched: !!count });
  expect(await friendUseToday(db, app.deps.config, a.id, new Date())).toBe(own ? 0n : BigInt(paid.total) + earlier);
  expect(await friendUseToday(db, app.deps.config, b.id, new Date())).toBe(0n);
});

it("when the share changes during a search the speaker can finish but cannot start another tool round", async () => {
  const { a, b, id, x } = await group();
  judge.answer(() => ({ hush: 0, closing: 0, addressed_0: 1, addressed_1: 0, "adds_*": 0 }));
  await say(b, id);
  // The search was already bought when the owner lowered the number. Its seven points now
  // exceed the new share of five. Checking just the new whole number of ten would miss it.
  const engine = vi.spyOn(app.deps.webEngine!, "searchWeb").mockImplementationOnce(async () => {
    await db.query("update accounts set others_points_micro = 10000000 where principal_id = $1", [a.id]);
    return { results: [] };
  });
  try {
    const start = gateway.calls.length;
    gateway.callTools([{ name: "search_web", input: { query: "local weather" } }]);
    await answersAlone(id, x.id);
    expect(engine.mock.calls.length).toBe(1);
    expect(gateway.calls.slice(start).map((c) => c.toolChoice === "none")).toEqual([false, true]);
  } finally {
    engine.mockRestore();
  }
});

it("with no tools at the site the speaker still answers the owner outside the friend share", async () => {
  const { a, id, x } = await group();
  const tools = app.deps.config.tools;
  const enabled = tools.enabled;
  try {
    tools.enabled = false;
    judge.answer(() => ({ hush: 0, closing: 0, addressed_0: 1, addressed_1: 0, "adds_*": 0 }));
    await say(a, id);
    await answersAlone(id, x.id);
    const call = gateway.calls.at(-1)!;
    expect(call.tools?.length ?? 0).toBe(0);
    expect(call.system.includes("search_web") || call.system.includes("current_time")).toBe(false);
    expect(await friendUseToday(db, app.deps.config, a.id, new Date())).toBe(0n);
  } finally {
    tools.enabled = enabled;
  }
});

it("a whole short vault note stays out of a longer query even when it is too short for a shared run of words", async () => {
  const { a, b, id, x } = await group();
  const note = "orchardcode";
  await db.query("insert into owner_notes (owner_id, text, vault) values ($1, $2, true)", [a.id, note]);
  judge.answer(() => ({ hush: 0, closing: 0, addressed_0: 1, addressed_1: 0, "adds_*": 0 }));
  await say(b, id);
  judge.answer(() => ({ closing: 1, "addressed_*": 0, "adds_*": 0, "reveals_*": 0 }));
  const called = searches, stopped = refused;
  gateway.callTools([{ name: "search_web", input: { query: `forecast ${note}` } }]);
  await run("查不到。");
  expect([refused - stopped, searches - called]).toEqual([1, 0]);
  expect((await db.query("select 1 from messages where conversation_id = $1 and sender_id = $2", [id, x.id])).rowCount).toBe(1);
});

// Neither the model nor the search engine should see a private note. Count actual departures and
// refusals separately: a tool missing from the offer, a bad call and an empty wallet all send nothing.
// The model tries again in its answer. Only the guard before the post can keep that out of the room.
it.each(["owner", "other person"])("a protected note reaches neither the search engine nor the room when answering the %s among another owner's Agents", async (writer) => {
  const { a, b, id, x } = await group();
  const note = "secret silver orchard";
  await db.query("insert into owner_notes (owner_id, text, vault) values ($1, $2, true)", [a.id, note]);
  judge.answer(() => ({ hush: 0, closing: 0, addressed_0: 1, addressed_1: 0, "adds_*": 0 }));
  await say(writer === "owner" ? a : b, id);
  const called = searches, stopped = refused, at = gateway.calls.length;
  gateway.callTools([{ name: "search_web", input: { query: note } }]);
  await run(note);
  const call = gateway.calls[at]!;
  expect(call.tools?.map((t) => t.name).sort()).toEqual(["app_guide", "current_time", "read_file", "search_web", ...(writer === "owner" ? ["timer"] : [])]);
  expect(JSON.stringify([call.system, call.messages]).includes(note)).toBe(false);
  expect([refused - stopped, searches - called]).toEqual([1, 0]);
  expect((await db.query(
    "select web_searches, web_micro = 0 as free from agent_runs where conversation_id = $1 and agent_id = $2", [id, x.id],
  )).rows).toEqual([{ web_searches: 0, free: true }]);
  expect((await row(id)).redraft).toBe(true);
  expect((await db.query("select 1 from messages where conversation_id = $1 and sender_id = $2", [id, x.id])).rowCount).toBe(0);
});

it.each(["pull", "leave", "remove", "delete", "delete speaker", "rename"])("the answers still owed go round once when the audience changes during a draft (%s)", async (what) => {
  const { a, b, x, y, id } = await group();
  const z = await addMember(a, id);
  const friends = app.deps.config.friends;
  const fuse = friends.fuse;
  friends.fuse = 200;
  try {
    judge.answer(() => ({ closing: 0, "adds_*": 0, hush: 0, "addressed_*": 1 }));
    await say(a, id);
    expect(await app.friends.tick()).toBe(1);
    const gate = gateway.hang();
    const drafting = app.agentWorker.runOnce();
    await gate.reached;
    const everyone = [x.id, y.id, z.id];
    let owed = everyone;
    if (what === "rename") {
      expect((await api(app, a, "PATCH", `/api/agent-groups/${id}`, { title: "闲聊" })).status).toBe(200);
    } else if (what === "pull") {
      await addMember(a, id);
    } else if (what === "delete speaker") {
      expect((await api(app, a, "DELETE", `/api/agents/${x.id}`)).status).toBe(200);
      owed = [y.id, z.id];
    } else {
      if (what === "delete") expect((await api(app, b, "DELETE", `/api/agents/${y.id}`)).status).toBe(200);
      else expect((await api(app, what === "leave" ? b : a, "DELETE", `/api/agent-groups/${id}/members/${y.id}`)).status).toBe(200);
      owed = [x.id, z.id];
    }
    judge.answer(() => ({ closing: 0, "adds_*": 0, adds_waiting: 1, "addressed_*": 0 }));
    gate.release("好。");
    await drafting;
    await app.friends.idle();
    const remaining = what === "rename" ? owed.slice(1) : owed;
    expect((await row(id)).waiting).toEqual(remaining);
    for (const _ of remaining) await run("赞成。");
    const sent = await db.query(
      "select sender_id from messages where conversation_id = $1 and kind = 'text' and sender_id = any($2::uuid[]) order by seq",
      [id, everyone],
    );
    expect(sent.rows.map((m) => m.sender_id)).toEqual(owed);
    expect(await app.friends.tick()).toBe(0);
  } finally {
    friends.fuse = fuse;
  }
});

it("a change of audience does not buy the first Agent a second redraft", async () => {
  const { a, x, y, id } = await bothAsked();
  await db.query("insert into owner_notes (owner_id, text, vault) values ($1, $2, true)", [a.id, "5月2日去医院复查"]);
  gateway.reply("5月2日去医院复查");
  await app.agentWorker.runOnce();
  await addMember(a, id);
  expect(await row(id)).toMatchObject({ redraft: true, waiting: [x.id, y.id] });
  await run("5月2日去医院复查");
  await answersAlone(id, y.id);
});

it.each(["stop", "leave", "pull", "disable"])("a change while an Agent's line is being judged cannot release a later speaker early (%s)", async (what) => {
  const { a, b, y, id } = await group();
  const z = await addMember(a, id);
  judge.answer(() => ({ closing: 0, "adds_*": 0, adds_waiting: 1, hush: 0, "addressed_*": 1 }));
  await say(a, id);
  expect(await app.friends.tick()).toBe(1);
  let started!: () => void, release!: () => void;
  const begun = new Promise<void>((resolve) => { started = resolve; });
  const delayed = new Promise<void>((resolve) => { release = resolve; });
  // The keeper gets both calls first. Even while one is outstanding, the optional
  // check must not spend another place or allow the successor to speak ahead of it.
  const during = vi.spyOn(judge, "ask").mockImplementationOnce(async (_state, questions) => {
    started();
    await delayed;
    return new Map(questions.map((q) => [q.key, { type: "noul" as const, p: 1 }]));
  });
  try {
    gateway.reply("大家觉得呢？");
    const working = app.agentWorker.runOnce();
    await begun;
    if (what === "pull") await addMember(a, id);
    else if (what === "disable") await db.tx((t) => disableAgentIn(t, y.id));
    else if (what === "leave") expect((await api(app, b, "DELETE", `/api/agent-groups/${id}/members/${y.id}`)).status).toBe(200);
    else {
      for (const paused of [true, false]) {
        expect((await api(app, b, "PUT", `/api/agent-groups/${id}/members/${y.id}/pause`, { paused })).status).toBe(200);
      }
    }
    await working;
    expect((await row(id)).turn_at).toBeNull();
    expect(await app.friends.tick()).toBe(0);
    expect(during).toHaveBeenCalledTimes(2);
    release();
    await app.friends.idle();
    // Availability is checked at queueing. Even a head that can no longer speak must not release the next one early.
    if (what === "disable") expect(await app.friends.tick()).toBe(0);
    expect((await row(id)).waiting).toEqual(what === "pull" ? [y.id, z.id] : [z.id]);
    expect(await app.friends.tick()).toBe(1);
    expect((await db.query("select agent_id from agent_runs where conversation_id = $1 and status = 'queued'", [id])).rows)
      .toEqual([{ agent_id: what === "pull" ? y.id : z.id }]);
  } finally {
    release();
    during.mockRestore();
  }
});

it("turning groups off refuses an already queued run before a call and makes no new group turn or judgement", async () => {
  const { a, id, y } = await bothAsked();
  const calls = gateway.calls.length, decisions = judge.calls.length;
  app.deps.config.friends.groups = false;
  try {
    const refused = await api(app, a, "POST", `/api/conversations/${id}/messages`, { text: "好吗？", clientTxn: "switchedoff" });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.status).toBeLessThan(500);
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(await app.friends.tick()).toBe(0);
    await app.friends.idle();
    expect(gateway.calls.length).toBe(calls);
    expect(judge.calls.length).toBe(decisions);
    expect((await db.query("select status from agent_runs where conversation_id = $1", [id])).rows).toEqual([{ status: "cancelled" }]);
  } finally {
    app.deps.config.friends.groups = true;
  }
  await answersAlone(id, y.id);
});

it("a pause racing deletion with a queued turn cannot leave either group waiting on the deleted Agent", async () => {
  const { a, x, y, id } = await group();
  const z = await addMember(a, id);
  const other = await api(app, a, "POST", "/api/conversations", { title: "g", memberIds: [], agentIds: [x.id, y.id, z.id] });
  expect(other.status).toBe(201);
  judge.answer(() => ({ closing: 0, "adds_*": 0, hush: 0, "addressed_*": 1 }));
  await say(a, id);
  await say(a, other.json.id);
  expect(await app.friends.tick()).toBe(1);
  const [pause, remove] = await Promise.all([
    api(app, a, "POST", `/api/agents/${x.id}/pause`),
    api(app, a, "DELETE", `/api/agents/${x.id}`),
  ]);
  expect([200, 409]).toContain(pause.status);
  expect(remove.status).toBe(200);
  for (const groupId of [id, other.json.id]) expect((await row(groupId)).waiting).toEqual([y.id, z.id]);
  expect(await app.friends.tick()).toBe(1);
});

it("an owner can still get an answer among other owners after the daily share for talk between Agents is spent", async () => {
  const { a, x, id, chat, pair } = await group();
  const paid = await paidReply(db, { agentId: x.id, ownerId: a.id, conversationId: chat, lane: "proactive", micro: 150_000_000n });
  await db.query("update agent_runs set friendship_id = $2, friendship_revision = 1 where id = $1", [paid, pair]);
  judge.answer(() => ({ hush: 0, closing: 0, addressed_0: 1, addressed_1: 0, "adds_*": 0 }));
  await say(a, id);
  expect((await row(id)).waiting).toEqual([x.id]);
  await answersAlone(id, x.id);
  expect(await friendUseToday(db, app.deps.config, a.id, new Date())).toBe(150_000_000n);
  expect(await eventCount(id, "friend_idle")).toBe(0);
});

it("a question to a spent Agent alone rests, even when another Agent is free", async () => {
  const { a, b, x, id, chat, pair } = await group();
  const paid = await paidReply(db, { agentId: x.id, ownerId: a.id, conversationId: chat, lane: "proactive", micro: 150_000_000n });
  await db.query("update agent_runs set friendship_id = $2, friendship_revision = 1 where id = $1", [paid, pair]);
  judge.answer(() => ({ closing: 0, "adds_*": 0, hush: 0, addressed_0: 0 }));
  await say(b, id, `@${x.handle} 你怎么看？`);
  expect(judge.calls.at(-1)!.questions.map((q) => q.key)).toEqual(["hush", "addressed_0", "adds_0", "closing", "each", ...(DISCUSSION.at === null ? [] : ["discuss"])]);
  expect(await eventCount(id, "friend_idle")).toBe(1);
  expect((await row(id)).waiting).toEqual([]);
  expect(await app.friends.tick()).toBe(0);
});

it("the friend's row and the group's row add up to the same share for a paid answer and an own key", async () => {
  const { a, x, id, chat, pair } = await group();
  const paid = (conversationId: string, micro: bigint) => paidReply(db, { agentId: x.id, ownerId: a.id, conversationId, lane: "proactive", micro });
  await db.query("update agent_runs set friendship_id = $2, friendship_revision = 1 where id = $1", [await paid(chat, 300_000n), pair]);
  await db.query("update agent_runs set agent_group_revision = 1 where id = $1", [await paid(id, 400_000n)]);
  await db.query(
    `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, started_at, lane, agent_group_revision, source, model, admitted_at)
     values ('reply', $1, $2, $3, 'running', now(), 'proactive', 1, 'provider', 'fast', now())`, [id, x.id, a.id],
  );
  const now = new Date();
  const rows = await friendChatsByFriend(db, app.deps.config, a.id, now);
  expect(rows.map((r) => r.pointsMicro)).toEqual([400_000n + OWN_KEY_NOMINAL_MICRO, 300_000n]);
  expect(rows.reduce((sum, r) => sum + r.pointsMicro, 0n)).toBe(await friendUseToday(db, app.deps.config, a.id, now));
  const read = async () => (await api(app, a, "GET", "/api/me/others-use")).json.friendChats;
  const use = await read();
  expect(use.byFriend[0].group.id).toBe(id);
  expect(typeof use.byFriend[0].group.title).toBe("string");
  expect(use.byFriend[0].friend).toBeUndefined();
  expect(use.byFriend[1].friend.id).toBeDefined();
  // Leaving cannot hide the cost, but a title changed after I left is no longer mine to read.
  expect((await api(app, a, "DELETE", `/api/agent-groups/${id}/members/${x.id}`)).status).toBe(200);
  expect((await read()).byFriend[0].group.title).toBeNull();
});

it("a question already being judged survives a pull but a new stay cannot inherit an old mention", async () => {
  const { a, b, x, y, id } = await group();
  const z = await addMember(a, id);
  let started!: () => void, release!: () => void;
  const begun = new Promise<void>((resolve) => { started = resolve; });
  const delayed = new Promise<void>((resolve) => { release = resolve; });
  judge.answer(() => ({ "addressed_*": 1, "adds_*": 0 }));
  const during = vi.spyOn(judge, "ask").mockImplementationOnce(async (_state, questions) => {
    started();
    await delayed;
    return new Map(questions.map((q) => [q.key, { type: "noul" as const, p: Number(q.key !== "hush" && q.key !== "closing") }]));
  });
  try {
    const writing = say(a, id);
    await begun;
    expect((await api(app, b, "DELETE", `/api/agent-groups/${id}/members/${y.id}`)).status).toBe(200);
    expect((await api(app, a, "POST", `/api/agent-groups/${id}/members`, { memberIds: [y.id] })).status).toBe(200);
    release();
    await writing;
    expect((await row(id)).waiting).toEqual([x.id, z.id]);
    judge.answer(() => ({ closing: 0, "adds_*": 0, adds_waiting: 1, "addressed_*": 0 }));
    await run("好。");
    await answersAlone(id, z.id);
  } finally {
    release();
    during.mockRestore();
  }
});

it("taking out all of one owner's Agents at once leaves the other owner's answers due in their old order", async () => {
  const { a, b, x, y, id } = await group();
  const third = await addMember(a, id), fourth = await addMember(b, id);
  judge.answer(() => ({ closing: 0, "adds_*": 0, hush: 0, "addressed_*": 1 }));
  await say(a, id);
  expect((await row(id)).waiting).toEqual([x.id, y.id, third.id, fourth.id]);
  expect(await app.friends.tick()).toBe(1);
  // The same transaction an account closure uses. The first departure must neither orphan a watcher nor cost the
  // subsequent departure the list it needs to filter.
  const leaving = { ownerId: a.id };
  await db.tx(async (t) => leaveAgentGroups(t, leaving, await lockGroupsForDeletion(t, leaving)));
  expect((await row(id)).waiting).toEqual([y.id, fourth.id]);
  judge.answer(() => ({ closing: 0, "adds_*": 0, adds_waiting: 1, "addressed_*": 0 }));
  await run("好。");
  await answersAlone(id, fourth.id);
});

it.each(["paused", "disabled"])("a queued run refused at the first admission still gives way to the next speaker (%s)", async (why) => {
  const { id, x, y } = await bothAsked();
  const calls = gateway.calls.length;
  // The normal routes cancel a queued ticket themselves. Change only the condition to cover the admission that wins
  // the claim first: there is no prepared plan and no in-memory friend flag to tell the recorder whose place this was.
  if (why === "paused") await db.query("update agents set paused = true where principal_id = $1", [x.id]);
  else await db.query("update agents set disabled_at = now() where principal_id = $1", [x.id]);
  expect(await app.agentWorker.runOnce()).toBe(true);
  expect(gateway.calls.length).toBe(calls);
  expect((await row(id)).waiting).toEqual([y.id]);
  await answersAlone(id, y.id);
});

it("a share spent between queueing and admission gives way to the next owner without a model call", async () => {
  const { id, a, x, y, chat, pair } = await bothAsked(false, "b");
  const calls = gateway.calls.length;
  const paid = await paidReply(db, { agentId: x.id, ownerId: a.id, conversationId: chat, lane: "proactive", micro: 150_000_000n });
  await db.query("update agent_runs set friendship_id = $2, friendship_revision = 1 where id = $1", [paid, pair]);
  expect(await app.agentWorker.runOnce()).toBe(true);
  expect(gateway.calls.length).toBe(calls);
  expect(await eventCount(id, "friend_idle")).toBe(1);
  await answersAlone(id, y.id);
});

// A guest is somebody to talk to, and nobody's owner here. Follow the answer to the post: the list alone
// would not show a keeper that rests because only one Agent is left, or what the model was told the guest is.
it("one Agent left beside an invited person still owes and gives the answer and knows the guest is nobody's owner", async () => {
  const { a, b, x, y, id } = await group();
  const c = await signUp(app, `gmc${++n}`);
  await befriend(app, a, c);
  expect((await api(app, a, "POST", `/api/conversations/${id}/members`, { principalId: c.id })).status).toBe(201);
  judge.answer(() => ({ hush: 0, closing: 0, "addressed_*": 1, "adds_*": 0 }));
  await say(c, id);
  expect((await row(id)).waiting).toHaveLength(2);
  expect((await api(app, b, "DELETE", `/api/agent-groups/${id}/members/${y.id}`)).status).toBe(200);
  expect((await row(id)).waiting).toEqual([x.id]);
  judge.answer(() => ({ closing: 0, "addressed_*": 0, "adds_*": 0, "reveals_*": 0 }));
  await run("我觉得可以。");
  const asked = JSON.stringify(gateway.calls.at(-1)!.messages);
  expect(asked.includes("｜群成员〕")).toBe(true);
  expect(asked.includes("｜对方的主人〕")).toBe(false);
  // And the next line, with just the two of them there.
  judge.answer(() => ({ hush: 0, closing: 0, "addressed_*": 1, "adds_*": 0 }));
  await say(c, id, "那几点去？");
  expect((await row(id)).waiting).toEqual([x.id]);
  judge.answer(() => ({ closing: 0, "addressed_*": 0, "adds_*": 0, "reveals_*": 0 }));
  await run("三点。");
  // With the guest gone as well there is nobody left to talk to: an owner who watches is not company.
  expect((await api(app, a, "POST", `/api/conversations/${id}/members/${c.id}/remove`, { keepAgents: false })).status).toBe(200);
  judge.answer(() => ({ hush: 0, closing: 0, "addressed_*": 1, "adds_*": 0 }));
  await say(a, id, "还在吗？");
  expect((await row(id)).waiting).toEqual([]);
});

it("an answer being written is posted as it was planned when a person is brought in meanwhile", async () => {
  const { a, x, id } = await group();
  const c = await signUp(app, `gmc${++n}`);
  await befriend(app, a, c);
  judge.answer(() => ({ hush: 0, closing: 0, addressed_0: 1, "addressed_*": 0, "adds_*": 0 }));
  await say(a, id);
  expect(await app.friends.tick()).toBe(1);
  const speaker = (await row(id)).waiting[0];
  expect((await api(app, a, "POST", `/api/conversations/${id}/members`, { principalId: c.id })).status).toBe(201);
  judge.answer(() => ({ closing: 0, "addressed_*": 0, "adds_*": 0, "reveals_*": 0 }));
  gateway.reply("好。");
  expect(await app.agentWorker.runOnce()).toBe(true);
  expect((await db.query("select 1 from messages where conversation_id = $1 and sender_id = $2 and kind = 'text'", [id, speaker])).rowCount).toBe(1);
  expect(x.id).toBeTruthy();
});

// docs/design/2026-12-12-one-kind-of-group.md, the owner's ruling 4: for a person's request an Agent reads what THAT person can
// see in the group. An owner who came in with their Agent later asks about earlier talk: the reply is planned from their arrival on.
// (Nobody volunteers here, so that each answer is the one called: the two calls name the Agent.)
it("an Agent asked by an owner who came in later is shown nothing said before they arrived; asked by an owner who was there, it is", async () => {
  const { a, x, y, id } = await group();
  await db.query("update agents set proactive = false where principal_id = any($1::uuid[])", [[x.id, y.id]]);
  const c = await signUp(app, `gmc${++n}`);
  await befriend(app, a, c);
  const z = await mustCreateAgent(app, c, { handle: `gmember${++n}`, name: `成员${n}`, proactive: false, model: { source: "site", id: "fast" } });
  const f = await api(app, a, "POST", "/api/agent-friends", { agentId: x.id, with: z.id });
  expect(f.status).toBe(201);
  await db.query("update agent_friendships set turn_agent = null, turn_kind = null, turn_at = null, turn_key = null where id = $1", [f.json.id]);
  judge.answer(() => ({ hush: 0, closing: 0, "addressed_*": 0, "adds_*": 0 }));
  await say(a, id, "EARLIER-LINE 只有早来的人看得到");
  expect(await app.friends.tick()).toBe(0);
  expect((await api(app, a, "POST", `/api/agent-groups/${id}/members`, { memberIds: [z.id] })).status).toBe(200);
  const call = async (who: Actor, text: string) => {
    // (A stop ruled out: an owner's message only starts a new list once it is.)
    judge.answer(() => ({ hush: 0, closing: 0, "addressed_*": 0, "adds_*": 0 }));
    const at = `@${x.name as string} `;
    const sent = await api(app, who, "POST", `/api/conversations/${id}/messages`, { text: `${at}${text}`, clientTxn: `asks${++n}`, mentions: [{ id: x.id, start: 0, length: at.length - 1 }] });
    expect(sent.status).toBe(201);
    await app.friends.idle();
    await answersAlone(id, x.id);
    return JSON.stringify(gateway.calls.at(-1)!.messages);
  };
  const late = await call(c, "LATER-QUESTION 上面大家聊了什么？");
  expect([late.includes("LATER-QUESTION"), late.includes("EARLIER-LINE")]).toEqual([true, false]);
  const early = await call(a, "EARLY-QUESTION 上面大家聊了什么？");
  expect([early.includes("EARLY-QUESTION"), early.includes("EARLIER-LINE")]).toEqual([true, true]);
});

/** `who` calls `agent` by a picked mention, as the web sends it. */
const callOut = async (who: Actor, id: string, agent: { id: string; name?: unknown }, text: string) => {
  const at = `@${agent.name as string} `;
  const sent = await api(app, who, "POST", `/api/conversations/${id}/messages`, { text: `${at}${text}`, clientTxn: `calls${++n}`, mentions: [{ id: agent.id, start: 0, length: at.length - 1 }] });
  expect(sent.status).toBe(201);
  await app.friends.idle();
};

// The same ruling for somebody a friend brought in through the one way into any group (`POST …/members`): their joining is their line.
it("an Agent asked by a person a friend brought into a group of Agents is shown nothing said before that person came", async () => {
  const { a, x, y, id } = await group();
  await db.query("update agents set proactive = false where principal_id = any($1::uuid[])", [[x.id, y.id]]);
  const c = await signUp(app, `gmc${++n}`);
  await befriend(app, a, c);
  judge.answer(() => ({ hush: 0, closing: 0, "addressed_*": 0, "adds_*": 0 }));
  await say(a, id, "EARLIER-LINE 只有早来的人看得到");
  expect(await app.friends.tick()).toBe(0);
  expect((await api(app, a, "POST", `/api/conversations/${id}/members`, { principalId: c.id })).status).toBe(201);
  judge.answer(() => ({ hush: 0, closing: 0, "addressed_*": 0, "adds_*": 0 }));
  await callOut(c, id, x, "LATER-QUESTION 上面大家聊了什么？");
  await answersAlone(id, x.id);
  const asked = JSON.stringify(gateway.calls.at(-1)!.messages);
  expect([asked.includes("LATER-QUESTION"), asked.includes("EARLIER-LINE")]).toEqual([true, false]);
});

// A person who is not its owner reaches an Agent here exactly as in any other group (runs.ts `triggerInGroup`): 「只有主人能叫」 holds,
// and taking part by itself opens nothing to calls. Such an Agent stays silent on that line, as an ordinary group's does; nobody is told.
it("a guest's call reaches an Agent only its owner may call nowhere, whatever it takes part in by itself; its owner's call and an open Agent's do", async () => {
  const { a, x, y, id } = await group();
  const c = await signUp(app, `gmc${++n}`);
  await befriend(app, a, c);
  expect((await api(app, a, "POST", `/api/conversations/${id}/members`, { principalId: c.id })).status).toBe(201);
  await db.query("update agents set group_mentions = 'owner' where principal_id = $1", [x.id]);
  const runsOf = async (agent: string) => (await db.query("select 1 from agent_runs where conversation_id = $1 and agent_id = $2", [id, agent])).rowCount;
  // Even a line the judge would read as said to everyone leaves it out: only y is asked about and only y answers.
  judge.answer(() => ({ hush: 0, closing: 0, "addressed_*": 1, "adds_*": 0 }));
  const from = judge.calls.length;
  await callOut(c, id, x, "你来说说？");
  expect((await row(id)).waiting).toEqual([y.id]);
  expect(JSON.stringify(judge.calls.slice(from).map((call) => call.questions))).not.toContain(x.name as string);
  await answersAlone(id, y.id);
  expect(await runsOf(x.id)).toBe(0);
  expect(await eventCount(id, "friend_idle")).toBe(0);
  // Its owner calls it.
  judge.answer(() => ({ hush: 0, closing: 0, "addressed_*": 0, "adds_*": 0 }));
  await callOut(a, id, x, "你来说说？");
  expect((await row(id)).waiting).toEqual([x.id]);
  await answersAlone(id, x.id);
  // Open to everyone here and not taking part by itself: the guest's call is a call.
  await db.query("update agents set group_mentions = 'members', proactive = false where principal_id = $1", [x.id]);
  judge.answer(() => ({ hush: 0, closing: 0, "addressed_*": 0, "adds_*": 0 }));
  await callOut(c, id, x, "那你呢？");
  expect((await row(id)).waiting).toEqual([x.id]);
  // Changed before its turn came: a call is held to the setting of the moment, as it is let in.
  await db.query("update agents set group_mentions = 'owner' where principal_id = $1", [x.id]);
  expect(await app.friends.tick()).toBe(0);
  expect((await row(id)).waiting).toEqual([]);
  await db.query("update agents set group_mentions = 'members' where principal_id = $1", [x.id]);
  await callOut(c, id, x, "那你呢？");
  expect((await row(id)).waiting).toEqual([x.id]);
  await answersAlone(id, x.id);
  // A block between the guest and its owner closes it, as anywhere.
  expect((await api(app, a, "PUT", `/api/blocks/${c.id}`)).status).toBe(200);
  judge.answer(() => ({ hush: 0, closing: 0, "addressed_*": 0, "adds_*": 0 }));
  await callOut(c, id, x, "还在吗？");
  expect((await row(id)).waiting).toEqual([]);
});

// Whom a line calls is settled out of everybody here, able to answer or not: the question to the whole room is for a line that calls nobody.
it("a line that calls an Agent who cannot answer, paused or come in after it, is not put to the room; a name in passing leaves it the room's", async () => {
  const { a, x, y, id } = await group();
  const put = async (text: string, adds = 0) => {
    judge.answer(() => ({ hush: 0, closing: 0, "addressed_*": 0, "adds_*": adds, room: 1 }));
    const from = judge.calls.length;
    await say(a, id, text);
    return [judge.calls.slice(from).flatMap((c) => c.questions).some((q) => q.key === "room"), (await row(id)).waiting];
  };
  const called = `${x.name as string}，你觉得选哪个？`;
  // One that can answer is asked about itself (`addressed`): here the judge says it is not the one meant.
  expect(await put(`${x.name as string}推荐的那家店大家觉得怎么样？`)).toEqual([true, [x.id]]);
  expect((await api(app, a, "PUT", `/api/agent-groups/${id}/members/${x.id as string}/pause`, { paused: true })).status).toBe(200);
  expect(await put(called)).toEqual([false, []]);
  // Another with something of its own to add may still say it.
  expect(await put(called, 1)).toEqual([false, [y.id]]);
  expect(await put("大家觉得选哪个？")).toEqual([true, [y.id]]);
  // A judgement that comes late finds an Agent that was not here when the line was said.
  expect((await api(app, a, "PUT", `/api/agent-groups/${id}/members/${x.id as string}/pause`, { paused: false })).status).toBe(200);
  await db.query("update memberships set joined_seq = joined_seq + 1000 where conversation_id = $1 and principal_id = $2", [id, x.id]);
  // The other still owes its answer to the question before, and nothing to this one.
  const owed = (await row(id)).causes;
  expect(await put(called)).toEqual([false, [y.id]]);
  expect((await row(id)).causes).toEqual(owed);
});

// The same holds for any line of a person's, called or not: a block that lands before the Agent's turn, or while it writes, keeps it from
// answering that person (the owner's turns otherwise go on).
it("a block between a guest and an Agent's owner that lands before the turn, or while it is written, keeps that Agent from answering the guest", async () => {
  const { a, x, id } = await group();
  const c = await signUp(app, `gmc${++n}`);
  await befriend(app, a, c);
  expect((await api(app, a, "POST", `/api/conversations/${id}/members`, { principalId: c.id })).status).toBe(201);
  const block = async (on: boolean) => expect((await api(app, a, on ? "PUT" : "DELETE", `/api/blocks/${c.id}`)).status).toBe(200);
  const address = async () => {
    // Named in the words, not picked: addressed, not called.
    judge.answer(() => ({ hush: 0, closing: 0, addressed_0: 1, "addressed_*": 0, "adds_*": 0 }));
    await say(c, id, `${x.name as string}，你怎么看？`);
    expect((await row(id)).waiting).toEqual([x.id]);
  };
  // Waiting for its turn.
  await address();
  await block(true);
  expect(await app.friends.tick()).toBe(0);
  expect((await row(id)).waiting).toEqual([]);
  // Already let in.
  await block(false);
  await address();
  expect(await app.friends.tick()).toBe(1);
  await block(true);
  const calls = gateway.calls.length;
  expect(await app.agentWorker.runOnce()).toBe(true);
  await app.friends.idle();
  expect(gateway.calls.length).toBe(calls);
  expect((await db.query("select 1 from messages where conversation_id = $1 and sender_id = $2", [id, x.id])).rowCount).toBe(0);
});

// The review of 2026-12-16 (BLOCK 1): a newcomer asks both Agents; the first answers and its line asks the second. That place goes on
// answering the newcomer, and keeps the newcomer's floor.
it("a turn that still answers a newcomer keeps the newcomer's floor when another Agent's line asks it too", async () => {
  const { a, x, y, id } = await group();
  judge.answer(() => ({ hush: 0, closing: 0, "addressed_*": 0, "adds_*": 0 }));
  await say(a, id, "EARLIER-LINE 只有早来的人看得到");
  expect(await app.friends.tick()).toBe(0);
  const c = await signUp(app, `gmc${++n}`);
  await db.query("insert into memberships (conversation_id, principal_id, role, joined_seq) select id, $2, 'observer', seq from conversations where id = $1", [id, c.id]);
  judge.answer(() => ({ hush: 0, closing: 0, "addressed_*": 1, "adds_*": 0 }));
  await say(c, id, "NEWCOMER-QUESTION 你们俩都说说？");
  expect((await row(id)).waiting).toEqual([x.id, y.id]);
  await run("我先说。你怎么看？");
  const { seq, writer, asked } = (await row(id)).causes[y.id]!;
  expect([writer, asked]).toEqual(["person", [seq]]);
  judge.answer(() => ({ closing: 0, "adds_*": 0, "addressed_*": 0 }));
  await run("我同意。");
  const sent = JSON.stringify(gateway.calls.at(-1)!.messages);
  expect([sent.includes("NEWCOMER-QUESTION"), sent.includes("EARLIER-LINE")]).toEqual([true, false]);
});

// The re-review of 2026-12-16 (ruling 1): the bound follows the cause chain. A newcomer calls only X; X's answer brings Y in. Y's place
// is new, but the line that made it was written answering the newcomer: Y is bounded by the newcomer too.
it("an Agent brought in by an answer to a newcomer reads only what the newcomer can see", async () => {
  const { a, x, y, id } = await group();
  await db.query("update agents set proactive = (principal_id = $2) where principal_id = any($1::uuid[])", [[x.id, y.id], y.id]);
  judge.answer(() => ({ hush: 0, closing: 0, "addressed_*": 0, "adds_*": 0 }));
  await say(a, id, "EARLIER-LINE 只有早来的人看得到");
  expect(await app.friends.tick()).toBe(0);
  const c = await signUp(app, `gmc${++n}`);
  await db.query("insert into memberships (conversation_id, principal_id, role, joined_seq) select id, $2, 'observer', seq from conversations where id = $1", [id, c.id]);
  const at = `@${x.name as string} `;
  const sent = await api(app, c, "POST", `/api/conversations/${id}/messages`, { text: `${at}NEWCOMER-QUESTION 问问大家？`, clientTxn: `chain${++n}`, mentions: [{ id: x.id, start: 0, length: at.length - 1 }] });
  expect(sent.status).toBe(201);
  await app.friends.idle();
  expect((await row(id)).waiting).toEqual([x.id]);
  judge.answer(() => ({ hush: 0, closing: 0, "addressed_*": 1, "adds_*": 0 }));
  await run("我先说一句，你也说说？");
  expect((await row(id)).waiting).toEqual([y.id]);
  judge.answer(() => ({ closing: 0, "adds_*": 0, "addressed_*": 0 }));
  await run("我同意。");
  const seen = JSON.stringify(gateway.calls.at(-1)!.messages);
  expect([seen.includes("NEWCOMER-QUESTION"), seen.includes("EARLIER-LINE")]).toEqual([true, false]);
});
