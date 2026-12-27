import { friendUseToday } from "../src/metering/others.ts";
import { expect, it, vi } from "vitest";
import { GROUP_CONTEXT_MESSAGES } from "../src/agents/context.ts";
import { DISCUSSION } from "../src/agents/friends/group-decision.ts";
import { LINE_COLUMNS } from "../src/agents/friends/groups.ts";
import { hermetic } from "./errands-b-config.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";

const observed: Array<Record<string, unknown>> = [];
const judge = scriptedJudge();
const gateway = scriptedGateway();
const { app, db } = useApp({
  ...hermetic(SITE_ENV, {
    social: { enabled: true }, friends: { groups: true, turnDelayMs: 0, groupTalk: "observe" }, agentOthersRunsPerMinute: 100,
    judge: { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 500, dailyLimit: 1000 } as never,
  }),
  models: gateway, judge, agentWorker: false, tools: true,
  logStream: { write(line) {
    const e = JSON.parse(line);
    if (e.metric === "group_talk_observed") observed.push(e);
  } },
  webEngine: { name: "fake", async searchWeb() { return { results: [] }; } },
});

// Picking out the counts at the stream would hide a copy of the conversation or the judge's
// question alongside them. Check every key on the wire and the logger's one fixed line first.
function observation(at: number, dropsOnly = false) {
  expect(observed.length - at).toBe(1);
  const event = observed[at]!;
  const counts = dropsOnly ? ["dropped"] : ["candidates", "would_speak", "closing", "dropped"];
  expect(Object.keys(event).sort()).toEqual(["level", "time", "pid", "hostname", "msg", "metric", ...counts].sort());
  expect(event.msg === "possible replies to an Agent").toBe(true);
  return Object.fromEntries(counts.map((key) => [key, event[key]]));
}

/** Whether the service asks about a discussion is one constant, set by a measurement: nothing here but the test of it goes by that. */
const discuss = DISCUSSION.at === null ? [] : ["discuss"];

let n = 0;
async function makeGroup(size: number, twins = false) {
  const owner = await signUp(app, `talks${++n}`);
  const members = [];
  for (let i = 0; i < size; i++) {
    const name = twins && (i === 0 || i === size - 1) ? "同名" : `成员${i}号`;
    const made = await mustCreateAgent(app, owner, { name, handle: `talker${++n}z`, proactive: true, model: { source: "site", id: "fast" } });
    members.push({ id: made.id as string, handle: made.handle as string, name });
  }
  const ids = members.map((m) => m.id);
  const made = await api(app, owner, "POST", "/api/conversations", { title: "g", memberIds: [], agentIds: ids });
  expect(made.status).toBe(201);
  return { owner, id: made.json.id as string, members, ids };
}
const waiting = async (id: string) => (await db.query<{ waiting: string[] }>(
  "select waiting from agent_groups where conversation_id = $1", [id],
)).rows[0]!.waiting;

async function say(owner: Actor, id: string, text: string, mentions?: Array<{ id: string; start: number; length: number }>) {
  const sent = await api(app, owner, "POST", `/api/conversations/${id}/messages`, { text, clientTxn: `group${++n}`, ...(mentions ? { mentions } : {}) });
  expect(sent.status).toBe(201);
  await app.friends.idle();
}

// Check the message the run really posted. The last answer in a round could have been lost even with an empty waiting list.
async function answer(id: string, speaker: string, text = "赞成。") {
  const before = (await db.query("select seq from conversations where id = $1", [id])).rows[0].seq;
  expect(await app.friends.tick()).toBe(1);
  gateway.reply(text);
  expect(await app.agentWorker.runOnce()).toBe(true);
  await app.friends.idle();
  const posted = await db.query(
    "select sender_id from messages where conversation_id = $1 and seq > $2 and kind = 'text'", [id, before],
  );
  expect(posted.rows).toEqual([{ sender_id: speaker }]);
}

// Give the two judgements opposite answers. An opinion about adding to the reply cannot
// stand in for an opinion about answering the person now that the reply is in the room.
it.each([true, false])("the second Agent answers only if there is still something to add after the first reply (complete answer %s)", async (complete) => {
  const { id, owner, ids, members } = await makeGroup(2);
  const question = "明天要带伞吗？几点开始下雨？";
  const reply = complete ? "要带伞，下午三点开始下雨。" : "记得带伞。";
  const before = judge.calls.length;
  judge.answer(() => ({ hush: 0, closing: 0, "addressed_*": 1, "adds_*": 0 }));
  await say(owner, id, question);
  expect(await waiting(id)).toEqual(ids);
  expect(judge.calls.length - before).toBe(2);
  const initial = judge.calls[before + 1]!;
  const measured = initial.questions.find((q) => q.key.startsWith("adds_"))!;
  const at = observed.length;
  const addsAt = app.deps.config.friends.groupAddsAt;
  judge.answer(() => ({ closing: 1, "addressed_*": 0, "adds_*": Number(complete), adds_waiting: complete ? addsAt - 0.001 : addsAt }));
  await answer(id, ids[0]!, reply);
  expect((await waiting(id)).length).toBe(Number(!complete));
  // A reply with tools now checks its ending before it posts. The question here is the separate
  // one about the next speaker, asked only after the answer has reached the room.
  const checks = judge.calls.slice(before + 2).filter((r) => r.questions.length === 1 && r.questions[0]!.key !== "unkept_b");
  expect(checks.length).toBe(1);
  const check = checks[0]!;
  const state = JSON.parse(check.state);
  expect(JSON.stringify({ ...check.questions[0], key: measured.key }) === JSON.stringify(measured)).toBe(true);
  expect(JSON.stringify({ ...state, earlier: [] }) === initial.state).toBe(true);
  expect(state.earlier.length === 1 && state.earlier[0].kind === "Agent" && state.earlier[0].who === members[0]!.name && state.earlier[0].text === reply).toBe(true);
  expect(observation(at)).toEqual({ candidates: 1, would_speak: 0, closing: true, dropped: Number(complete) });
  if (!complete) await answer(id, ids[1]!);
  expect(await app.friends.tick()).toBe(0);
  const runs = await db.query(
    `select r.triggered_by, r.group_cause ->> 'writer' as writer, u.run_id is not null as paid
       from agent_runs r left join usage_records u on u.run_id = r.id where r.conversation_id = $1`, [id],
  );
  expect(runs.rows).toEqual(Array(complete ? 1 : 2).fill({ triggered_by: "human", writer: "person", paid: true }));
});

it("recalling the person's question stops the queued speaker and nobody else answers that question", async () => {
  const { owner, id, ids } = await makeGroup(2);
  judge.answer(() => ({ hush: 0, closing: 0, "addressed_*": 1, "adds_*": 0 }));
  await say(owner, id, "question");
  expect(await waiting(id)).toEqual(ids);
  const seq = (await db.query("select seq from conversations where id = $1", [id])).rows[0].seq;
  expect(await app.friends.tick()).toBe(1);
  expect((await api(app, owner, "POST", `/api/conversations/${id}/messages/${seq}/recall`, {})).status).toBe(200);
  expect((await db.query("select status from agent_runs where conversation_id = $1", [id])).rows).toEqual([{ status: "stopped" }]);
  expect(await app.friends.tick()).toBe(0);
  expect(await waiting(id)).toEqual([]);
  expect(await app.agentWorker.runOnce()).toBe(false);
});

/** The line at `seq` loses its words (a recall by its writer, or an operator's removal) and, when asked, is judged again as after a restart. */
async function removed(id: string, seq: number, unjudged = false, recalled = true) {
  await db.query("update messages set body = $3::jsonb, mentions = null, removed_at = now() where conversation_id = $1 and seq = $2",
    [id, seq, JSON.stringify({ removed: true, ...(recalled ? { recalled: true } : {}) })]);
  if (unjudged) await db.query("update agent_groups set judged_seq = $2::bigint - 1, judge_at = now() where conversation_id = $1", [id, seq]);
}
const newest = async (id: string) => Number((await db.query("select max(seq) as seq from messages where conversation_id = $1 and kind = 'text'", [id])).rows[0].seq);
const judgedAs = (from: number) => judge.calls.slice(from).filter((c) => c.state.startsWith('{"room"')).map((c) => JSON.parse(c.state) as { earlier: Array<{ text: string }>; latest: { text: string } });

it("a message taken back before it is judged is judged by nobody, and nobody later is shown a blank line in its place", async () => {
  const { id, owner, ids } = await makeGroup(2);
  judge.answer(() => ({ hush: 0, closing: 0, "addressed_*": 0, "adds_*": 0 }));
  await say(owner, id, "昨天去看海了。");
  await say(owner, id, "发错了");
  const seq = await newest(id);
  await removed(id, seq, true);
  judge.answer(() => ({ hush: 0, closing: 0, "addressed_*": 1, "adds_*": 0 }));
  const before = judge.calls.length;
  await app.friends.tick();
  await app.friends.idle();
  expect(judgedAs(before)).toEqual([]);
  // Settled, not left for every later pass to try again.
  expect((await db.query("select judged_seq::int as judged, judge_at, waiting from agent_groups where conversation_id = $1", [id])).rows).toEqual([{ judged: seq, judge_at: null, waiting: [] }]);
  await say(owner, id, "你们喜欢海边吗？");
  expect(judgedAs(before).map((s) => s.earlier.map((l) => l.text))).toEqual(Array(2).fill(["昨天去看海了。"]));
  judge.answer(() => ({ closing: 1, "addressed_*": 0, "adds_*": 0 }));
  await answer(id, ids[0]!, "喜欢。");
  const shown = gateway.calls.at(-1)!.messages.flatMap((m) => m.parts.map((p) => (p.type === "text" ? p.text : "")));
  expect(shown.map((text) => text.replace(/^〔[^〕]*〕/, ""))).toEqual(["昨天去看海了。", "你们喜欢海边吗？"]);
});

it("an Agent's line removed before it is judged leaves those still waiting for the person their places", async () => {
  const { id, owner, ids } = await makeGroup(2);
  judge.answer(() => ({ hush: 0, closing: 0, "addressed_*": 1, "adds_*": 0, adds_waiting: 1 }));
  await say(owner, id, "你们喜欢海边吗？");
  await answer(id, ids[0]!, "喜欢。");
  await removed(id, await newest(id), true, false);
  const before = judge.calls.length;
  await app.friends.tick();
  await app.friends.idle();
  expect(judgedAs(before)).toEqual([]);
  expect(await waiting(id)).toEqual([ids[1]]);
  await answer(id, ids[1]!, "更喜欢山。");
  expect(JSON.stringify(gateway.calls.at(-1)!.messages)).not.toContain("｜Agent〕");
});

it("nobody still waiting answers a question an operator has removed", async () => {
  const { id, owner, ids } = await makeGroup(2);
  judge.answer(() => ({ hush: 0, closing: 0, "addressed_*": 1, "adds_*": 0 }));
  await say(owner, id, "question");
  expect(await waiting(id)).toEqual(ids);
  await removed(id, await newest(id), false, false);
  for (const _ of ids) expect(await app.friends.tick()).toBe(0);
  expect(await waiting(id)).toEqual([]);
});

it("a second Agent called by the person answers even when the first answer leaves nothing to add", async () => {
  const { id, owner, ids, members } = await makeGroup(2);
  const first = `@${members[0]!.name}`, second = `@${members[1]!.name}`;
  judge.answer(() => ({ hush: 0, closing: 1, "addressed_*": 0, "adds_*": 0 }));
  await say(owner, id, `${first} ${second} 都来说说吧`, [
    { id: ids[0]!, start: 0, length: first.length }, { id: ids[1]!, start: first.length + 1, length: second.length },
  ]);
  expect(await waiting(id)).toEqual(ids);
  const before = judge.calls.length;
  for (const speaker of ids) await answer(id, speaker);
  expect(judge.calls.slice(before).filter((r) => r.questions.length === 1 && r.questions[0]!.key !== "unkept_b").length).toBe(0);
  expect((await db.query("select 1 from agent_runs where conversation_id = $1 and group_cause ->> 'why' = 'called'", [id])).rowCount).toBe(2);
});

it.each(["off", "on"] as const)("a waiting answer to another Agent can fall away with additions switched %s", async (talk) => {
  const { id, owner, ids } = await makeGroup(3);
  const friends = app.deps.config.friends;
  const { groupTalk, groupAddsAt } = friends;
  friends.groupTalk = talk;
  friends.groupAddsAt = 0.95;
  try {
    judge.answer(() => ({ hush: 0, closing: 0, addressed_0: 1, "addressed_*": 0, "adds_*": 0 }));
    await say(owner, id, "先问问大家吧。");
    judge.answer(() => ({ closing: 0, "addressed_*": 1, "adds_*": 0 }));
    const question = "大家想几点出发？";
    await answer(id, ids[0]!, question);
    expect(await waiting(id)).toEqual(ids.slice(1));
    const before = judge.calls.length;
    const at = observed.length;
    judge.answer(() => ({ closing: 1, "addressed_*": 0, "adds_*": 0.94 }));
    await answer(id, ids[1]!);
    expect(observation(at, true)).toEqual({ dropped: 1 });
    expect(await app.friends.tick()).toBe(0);
    const checks = judge.calls.slice(before).filter((r) => r.questions.length === 1 && r.questions[0]!.key.startsWith("adds_"));
    expect(checks.length).toBe(1);
    const state = JSON.parse(checks[0]!.state);
    expect(state.latest.kind === "Agent" && state.latest.text === question).toBe(true);
    expect(state.earlier.map((l: { kind: string }) => l.kind)).toEqual(["person", "Agent"]);
  } finally {
    friends.groupTalk = groupTalk;
    friends.groupAddsAt = groupAddsAt;
  }
});

// Seen on the live site: 「为什么剥洋葱会流眼泪？」 asked of four Agents, each about half addressed by it, and nobody answered. The Agents here
// take no part by themselves, as a new one starts.
it("an open question to the room is answered by the one Agent it suits best, and a remark by nobody", async () => {
  const { id, owner, ids, members } = await makeGroup(4);
  await db.query("update agents set proactive = false where principal_id = any($1::uuid[])", [ids]);
  const friends = app.deps.config.friends;
  const { groupAddressedAt } = friends;
  Object.assign(friends, { groupAddressedAt: 0.8, groupRoomAt: 0.5 });
  try {
    const half = (room: number) => ({ hush: 0.01, closing: 0.02, room, addressed_0: 0.58, addressed_1: 0.75, addressed_2: 0.7, addressed_3: 0.64, adds_0: 0.49, adds_1: 0.7, adds_2: 0.57, adds_3: 0.79 });
    judge.answer(() => half(0.1));
    const before = judge.calls.length;
    await say(owner, id, "今天剥了好多洋葱。");
    expect(judge.calls.slice(before).flatMap((c) => c.questions.map((q) => q.key)).filter((k) => k === "room")).toHaveLength(1);
    expect(await waiting(id)).toEqual([]);
    judge.answer(() => half(0.9));
    await say(owner, id, "为什么剥洋葱会流眼泪？");
    expect(await waiting(id)).toEqual([ids[1]]);
    judge.answer(() => ({ closing: 0, "addressed_*": 0, "adds_*": 0 }));
    await answer(id, ids[1]!, "切开时会散出刺激眼睛的气体。");
    expect(gateway.calls.at(-1)!.system.includes(members[1]!.handle)).toBe(true);
    expect(await app.friends.tick()).toBe(0);
  } finally {
    Object.assign(friends, { groupAddressedAt, groupRoomAt: null });
  }
});

// Found by the simulation of whole conversations: with additions switched on, whatever the others could add to the first answer took
// over the places they owed the person. They were told they were answering that Agent, and two of six answered.
it("six Agents asked for one each all answer the person, although each has something to add to the answer before", async () => {
  const { id, owner, ids, members } = await makeGroup(6);
  const friends = app.deps.config.friends;
  const { groupTalk } = friends;
  friends.groupTalk = "on";
  try {
    const question = "每人推荐一本书，各说一本就好。";
    judge.answer(() => ({ hush: 0, closing: 0, "addressed_*": 1, "adds_*": 0 }));
    await say(owner, id, question);
    const before = judge.calls.length;
    judge.answer((state) => {
      const { x, earlier } = JSON.parse(state) as { x: string; earlier: Array<{ who: string }> };
      return { closing: 0, "addressed_*": 0, adds_waiting: 1, "adds_*": Number(!earlier.some((l) => l.who === x)) };
    });
    for (const [i, speaker] of ids.entries()) {
      expect(await waiting(id)).toEqual(ids.slice(i));
      await answer(id, speaker, `我推荐第${i + 1}本。`);
      // It answers the person, with everything said since in view.
      const call = gateway.calls.at(-1)!;
      expect(call.system.includes("（真人，就是你的主人）说的话。") && !call.system.includes("（Agent）说的话。")).toBe(true);
      if (i) expect(JSON.stringify(call.messages)).toContain(`我推荐第${i}本。`);
    }
    expect(await app.friends.tick()).toBe(0);
    const checks = judge.calls.slice(before).filter((c) => c.questions[0]!.key === "adds_waiting").map((c) => JSON.parse(c.state));
    expect(checks.map((s) => s.x)).toEqual(members.slice(1).map((m) => m.name));
    expect(checks.every((s) => s.latest.text === question)).toBe(true);
    const causes = await db.query("select distinct triggered_by, group_cause ->> 'writer' as writer, group_cause ->> 'why' as why from agent_runs where conversation_id = $1", [id]);
    expect(causes.rows).toEqual([{ triggered_by: "human", writer: "person", why: "addressed" }]);
  } finally {
    friends.groupTalk = groupTalk;
  }
});

it("a picked Agent that shares its name is shown to the judge with its handle, in every line that picks it and wherever the line is judged; a quoted name stays as it was said", async () => {
  const { id, owner, members, ids } = await makeGroup(3, true);
  const picked = members[2]!;
  const states = (key: string, before: number) => judge.calls.slice(before).filter((c) => c.questions.some((q) => q.key === key))
    .map((c) => JSON.parse(c.state) as { earlier: Array<{ text: string }>; latest: { text: string } });
  judge.answer(() => ({ hush: 0, closing: 0, "addressed_*": 0, "adds_*": 0 }));
  await say(owner, id, "@同名 在吗？", [{ id: ids[0]!, start: 0, length: 3 }]);
  const seq = (await db.query<{ seq: number }>("select max(seq)::int as seq from messages where conversation_id = $1", [id])).rows[0]!.seq;
  // No space after the name; and the line it quotes picked the other one.
  let before = judge.calls.length;
  judge.answer(() => ({ hush: 0, closing: 0, "addressed_*": 1, "adds_*": 0 }));
  const sent = await api(app, owner, "POST", `/api/conversations/${id}/messages`, {
    text: "@同名你想几点出门？", clientTxn: `group${++n}`, mentions: [{ id: picked.id, start: 0, length: 3 }], replyToSeq: seq,
  });
  expect(sent.status).toBe(201);
  await app.friends.idle();
  const first = states("hush", before)[0]!;
  expect(first.latest.text).toBe(`> @同名 在吗？\n@同名（@${picked.handle}）你想几点出门？`);
  expect(first.earlier.at(-1)!.text).toBe(`@同名（@${members[0]!.handle}） 在吗？`);
  // Asked again about its place, whoever still waits is shown the same line. The one the first line called still owes that an answer too:
  // it speaks without being asked.
  before = judge.calls.length;
  judge.answer(() => ({ closing: 0, "addressed_*": 0, "adds_*": 0, adds_waiting: 1 }));
  expect(await waiting(id)).toEqual([picked.id, ids[0], ids[1]]);
  await answer(id, picked.id);
  expect(states("adds_waiting", before)).toEqual([]);
  await answer(id, ids[0]!);
  expect(states("adds_waiting", before)[0]!.latest.text).toBe(first.latest.text);
  // A name of its own needs nothing.
  before = judge.calls.length;
  await say(owner, id, "@成员1号 你呢？", [{ id: ids[1]!, start: 0, length: 5 }]);
  expect(states("hush", before)[0]!.latest.text).toBe("@成员1号 你呢？");
});

it("eight Agents asked for one each all answer in turn, although whoever has spoken has something to add to every answer after", async () => {
  const { id, owner, ids } = await makeGroup(8);
  const friends = app.deps.config.friends;
  const { groupTalk } = friends;
  friends.groupTalk = "on";
  try {
    judge.answer(() => ({ hush: 0, closing: 0, each: 1, "addressed_*": 1, "adds_*": 0 }));
    await say(owner, id, "每人推荐一本书，各说一本就好。");
    let adds = 1;
    judge.answer(() => ({ closing: 0, "addressed_*": 0, adds_waiting: 1, "adds_*": adds }));
    for (const [i, speaker] of ids.entries()) {
      expect(await waiting(id)).toEqual(ids.slice(i));
      if (i === ids.length - 1) adds = 0;
      await answer(id, speaker, `我推荐第${i + 1}本。`);
    }
    expect(await app.friends.tick()).toBe(0);
  } finally {
    friends.groupTalk = groupTalk;
  }
});

// The bench of whole conversations, 2026-12-23: whether anything is left to add cannot tell 「每人说一个」 from a question one answer settles.
it.each([
  ["each of them is asked for one of their own", 0.5, 4],
  ["one answer will do", 0.49, 1],
] as const)("with nothing left to add to the first answer, the others still answer only where %s", async (_, each, speakers) => {
  const { id, owner, ids } = await makeGroup(4);
  const friends = app.deps.config.friends;
  const { groupEachAt } = friends;
  friends.groupEachAt = 0.5;
  try {
    const before = judge.calls.length;
    judge.answer(() => ({ hush: 0, closing: 0, room: 0, each, "addressed_*": 1, "adds_*": 0 }));
    await say(owner, id, "说说周末想去哪儿。");
    // One question more in a request that went out already, and no request more.
    const asked = judge.calls.slice(before).map((c) => c.questions.map((q) => q.key));
    expect([asked.length, asked.flat().filter((k) => k === "each").length, asked[0]!.includes("each")]).toEqual([4, 1, true]);
    expect(await waiting(id)).toEqual(ids);
    judge.answer(() => ({ closing: 0, "addressed_*": 0, "adds_*": 0 }));
    const later = judge.calls.length;
    for (const speaker of ids.slice(0, speakers)) await answer(id, speaker);
    expect(await waiting(id)).toEqual([]);
    expect(await app.friends.tick()).toBe(0);
    const again = judge.calls.slice(later).filter((c) => c.questions[0]!.key === "adds_waiting").length;
    expect(again).toBe(speakers === 1 ? 3 : 0);
    // Whom it answers and how it is paid are as for any question of a person's.
    const runs = await db.query("select triggered_by, group_cause -> 'each' as each, group_cause ->> 'why' as why from agent_runs where conversation_id = $1", [id]);
    expect(runs.rows).toEqual(Array(speakers).fill({ triggered_by: "human", each: speakers === 1 ? null : true, why: "addressed" }));
  } finally {
    friends.groupEachAt = groupEachAt;
  }
});

// To the first answer the others have hardly anything new (0.9): that ends a question, and not a discussion. One voice is no discussion, so
// the second speaks unasked, and only from the third on is one with clearly nothing new passed over.
it.each([
  ["the question is not asked", null, 0.9, 1, 2],
  ["they are to talk it over", 0.5, 0.9, 3, 1],
  ["they are to talk it over and have clearly nothing new", 0.5, 0.1, 2, 1],
] as const)("asked to talk something over, three Agents where %s", async (_, at, left, speakers, checks) => {
  const { id, owner, ids, members } = await makeGroup(3);
  const was = DISCUSSION.at;
  DISCUSSION.at = at;
  try {
    const before = judge.calls.length;
    judge.answer(() => ({ hush: 0, closing: 0, room: 0, each: 0, discuss: 1, "addressed_*": 1, "adds_*": 0 }));
    await say(owner, id, "你们讨论一下，阳台种花还是种菜。");
    // One question more in a request that went out already, and no request more.
    const asked = judge.calls.slice(before).map((c) => c.questions.map((q) => q.key));
    expect([asked.length, asked.flat().filter((k) => k === "discuss").length]).toEqual([3, at === null ? 0 : 1]);
    expect(await waiting(id)).toEqual(ids);
    judge.answer(() => ({ closing: 0, "addressed_*": 0, "adds_*": 0, adds_waiting: left }));
    const later = judge.calls.length;
    for (const [i, speaker] of ids.slice(0, speakers).entries()) await answer(id, speaker, `第${i + 1}种看法。`);
    expect(await waiting(id)).toEqual([]);
    expect(await app.friends.tick()).toBe(0);
    // Whoever is next is asked with everything said before it in the room.
    const again = judge.calls.slice(later).filter((c) => c.questions[0]!.key === "adds_waiting").map((c) => JSON.parse(c.state) as { x: string; earlier: Array<{ text: string }> });
    expect(again).toHaveLength(checks);
    if (at !== null) expect(again.map((s) => [s.x, s.earlier.map((l) => l.text)])).toEqual([[members[2]!.name, ["第1种看法。", "第2种看法。"]]]);
    const runs = await db.query("select triggered_by, group_cause -> 'discuss' as discuss from agent_runs where conversation_id = $1", [id]);
    expect(runs.rows).toEqual(Array(speakers).fill({ triggered_by: "human", discuss: at === null ? null : true }));
  } finally {
    DISCUSSION.at = was;
  }
});

it("two of four asked for one each both answer, and a third who only had something to add gives its place up as before", async () => {
  const { id, owner, ids } = await makeGroup(4);
  const friends = app.deps.config.friends;
  const { groupEachAt } = friends;
  friends.groupEachAt = 0.5;
  try {
    judge.answer(() => ({ hush: 0, closing: 0, room: 0, each: 1, addressed_0: 1, addressed_1: 0.99, "addressed_*": 0.2, adds_2: 0.98, "adds_*": 0 }));
    await say(owner, id, "你们俩都说说吧。");
    expect(await waiting(id)).toEqual(ids.slice(0, 3));
    judge.answer(() => ({ closing: 0, "addressed_*": 0, "adds_*": 0 }));
    await answer(id, ids[0]!);
    expect(await waiting(id)).toEqual(ids.slice(1, 3));
    await answer(id, ids[1]!);
    expect(await waiting(id)).toEqual([]);
  } finally {
    friends.groupEachAt = groupEachAt;
  }
});

it.each(["on", "observe"] as const)("an Agent with nothing left for the person may still add to the line before it, when additions are switched %s", async (talk) => {
  const { id, owner, ids } = await makeGroup(3);
  const friends = app.deps.config.friends;
  const { groupTalk } = friends;
  friends.groupTalk = talk;
  try {
    judge.answer(() => ({ hush: 0, closing: 0, "addressed_*": 1, "adds_*": 0 }));
    await say(owner, id, "这附近有什么好吃的？");
    const at = observed.length;
    // The second Agent has nothing more to say to the question, only to the answer. Who comes after it is not asked before it has spoken.
    judge.answer(() => ({ closing: 0, "addressed_*": 0, adds_0: 1, adds_1: 0, adds_waiting: 0 }));
    await answer(id, ids[0]!, "街角有家面馆，老板以前是船员。");
    expect(await waiting(id)).toEqual(talk === "on" ? [ids[1], ids[2]] : []);
    if (talk === "observe") return expect(observation(at)).toMatchObject({ would_speak: 1, dropped: 2 });
    judge.answer(() => ({ closing: 0, "addressed_*": 0, "adds_*": 0, adds_waiting: 0 }));
    await answer(id, ids[1]!, "难怪店名叫靠岸。");
    expect((await db.query("select group_cause ->> 'writer' as writer, group_cause ->> 'why' as why from agent_runs where conversation_id = $1 and agent_id = $2", [id, ids[1]])).rows)
      .toEqual([{ writer: "agent", why: "adds" }]);
    expect(await app.friends.tick()).toBe(0);
  } finally {
    friends.groupTalk = groupTalk;
  }
});

// Only the second Agent knows the discount. Asking the third before that answer would get
// a perfectly good no, and lose the one answer that needs both of the others to work it out.
it("the third Agent gets to hear the discount before deciding whether to give the final price", async () => {
  const { id, owner, ids, members } = await makeGroup(3);
  const question = "大家算一下最后要付多少钱？";
  const base = "原价一百元。", discount = "打八折。";
  judge.answer(() => ({ hush: 0, closing: 0, "addressed_*": 1, "adds_*": 0 }));
  await say(owner, id, question);
  const before = judge.calls.length;
  judge.answer((state) => {
    const { x, earlier } = JSON.parse(state);
    return { closing: 0, "addressed_*": 0, "adds_*": 0, adds_waiting: Number(x === members[1]!.name || earlier.length === 2) };
  });
  const checks = () => judge.calls.slice(before).filter((r) => r.questions[0]!.key === "adds_waiting");
  await answer(id, ids[0]!, base);
  expect(checks().length).toBe(1);
  expect(JSON.parse(checks()[0]!.state).x === members[1]!.name).toBe(true);
  expect(await waiting(id)).toEqual(ids.slice(1));
  await answer(id, ids[1]!, discount);
  expect(checks().length).toBe(2);
  const state = JSON.parse(checks()[1]!.state);
  expect(state.x === members[2]!.name && state.latest.text === question).toBe(true);
  expect(state.earlier.length === 2 && state.earlier[0].text === base && state.earlier[1].text === discount).toBe(true);
  await answer(id, ids[2]!, "最后付八十元。");
  expect(await app.friends.tick()).toBe(0);
});

// A second call would succeed, but it would judge only the person's question. A no there
// tells us nothing about the question the first Agent may just have asked the second.
it.each(["failed", "partial"])("the next Agent still answers when the judgement about being addressed is missing (%s)", async (why) => {
  const { id, owner, ids, members } = await makeGroup(2);
  judge.answer(() => ({ hush: 0, closing: 0, "addressed_*": 1, "adds_*": 0 }));
  await say(owner, id, "大家算一下最后要付多少钱？");
  const before = judge.calls.length;
  judge.answer((_, questions) => {
    if (why === "failed" && questions[0]!.key !== "adds_waiting") return new Error("down");
    return { closing: 0, adds_0: 0, adds_waiting: 0 };
  });
  await answer(id, ids[0]!, `一百元。${members[1]!.name}，还能打折吗？`);
  expect(judge.calls.slice(before).filter((c) => c.questions[0]!.key !== "unkept_b").length).toBe(1);
  expect(await waiting(id)).toEqual([ids[1]]);
  judge.answer(() => ({ closing: 1, "addressed_*": 0, "adds_*": 0 }));
  await answer(id, ids[1]!);
  expect(await app.friends.tick()).toBe(0);
});

it("when the second Agent has nothing left to say the third can still answer the original question", async () => {
  const { id, owner, ids, members } = await makeGroup(3);
  judge.answer(() => ({ hush: 0, closing: 0, "addressed_*": 1, "adds_*": 0 }));
  await say(owner, id, "大家有什么想法？");
  const before = judge.calls.length;
  judge.answer((state) => ({ closing: 1, "addressed_*": 0, "adds_*": Number(JSON.parse(state).x === members[2]!.name) }));
  await answer(id, ids[0]!);
  const checks = judge.calls.slice(before).filter((r) => r.questions[0]!.key === "adds_waiting");
  expect(checks.length).toBe(2);
  expect(checks.every((r, i) => JSON.parse(r.state).x === members[i + 1]!.name)).toBe(true);
  expect(await waiting(id)).toEqual([ids[2]]);
  await answer(id, ids[2]!);
  expect(await app.friends.tick()).toBe(0);
});

// The first check fits and says no. Whether the third Agent's own judgement was lost or
// the day ran out just then, keep that place without undoing the no we already paid for.
it.each(["missing", "refused"])("only the second place falls away when the third cannot be checked (%s)", async (why) => {
  const { id, owner, ids } = await makeGroup(3);
  judge.answer(() => ({ hush: 0, closing: 0, "addressed_*": 1, "adds_*": 0 }));
  await say(owner, id, "大家算一下最后要付多少钱？");
  const friends = app.deps.config.friends;
  const limit = friends.judgePerOwnerDay;
  const before = judge.calls.length;
  try {
    // Leave three places for the keeper. The question whether the line kept its promise is no friends' call and takes none of them.
    if (why === "refused") friends.judgePerOwnerDay = 6;
    judge.answer((_, questions) => why === "missing" && questions[0]!.key === "addressed_1"
      ? new Error("down") : { closing: 0, "addressed_*": 0, "adds_*": 0 });
    await answer(id, ids[0]!);
    const asked = judge.calls.slice(before).filter((c) => c.questions[0]!.key !== "unkept_b");
    expect([asked.length, judge.calls.length - before]).toEqual([3, 4]);
    expect(await waiting(id)).toEqual([ids[2]]);
  } finally {
    friends.judgePerOwnerDay = limit;
  }
  await answer(id, ids[2]!);
  expect(await app.friends.tick()).toBe(0);
});

// Filling the window with later replies must not turn one of those replies into the question.
// The last Agent could add something after the first reply, but the second has now said it.
it("the original question stays apart when two later answers fill the judge's whole window", async () => {
  const { id, owner, ids } = await makeGroup(3);
  const limits = app.deps.config.proactive;
  const { transcriptMessages, transcriptChars } = limits;
  limits.transcriptMessages = 2;
  limits.transcriptChars = 4;
  try {
    const question = "去哪里，几点见？";
    judge.answer(() => ({ hush: 0, closing: 0, "addressed_*": 1, "adds_*": 0 }));
    await say(owner, id, question);
    judge.answer(() => ({ closing: 1, "addressed_*": 0, "adds_*": 0, adds_waiting: 1 }));
    await answer(id, ids[0]!, "公园门口见。");
    const before = judge.calls.length;
    judge.answer(() => ({ closing: 1, "addressed_*": 0, "adds_*": 0 }));
    await answer(id, ids[1]!, "下午三点见。");
    expect(await app.friends.tick()).toBe(0);
    const checks = judge.calls.slice(before).filter((r) => r.questions.length === 1 && r.questions[0]!.key !== "unkept_b");
    expect(checks.length).toBe(1);
    const state = JSON.parse(checks[0]!.state);
    expect(state.latest.text === question).toBe(true);
    expect(state.earlier.length === 2 && state.earlier[0].text === "公园门口" && state.earlier[1].text === "下午三点").toBe(true);
  } finally {
    limits.transcriptMessages = transcriptMessages;
    limits.transcriptChars = transcriptChars;
  }
});

// Hold only the extra question. A new line must take the conversation lock and replace the list
// while that call is still out. Use the very same second Agent so a stale removal by id would show.
it("a person writing during the second Agent's check gives that Agent a new place the old no cannot take away", async () => {
  const { id, owner, ids } = await makeGroup(2);
  judge.answer(() => ({ hush: 0, closing: 0, "addressed_*": 1, "adds_*": 0 }));
  await say(owner, id, "大家怎么看？");
  let release!: () => void;
  const delay = new Promise<void>((resolve) => { release = resolve; });
  let checking = false;
  const ask = judge.ask;
  const during = vi.spyOn(judge, "ask").mockImplementation(async (state, questions, signal) => {
    if (questions.length !== 1 || questions[0]!.key === "unkept_b") return ask(state, questions, signal);
    checking = true;
    await delay;
    return new Map([[questions[0]!.key, { type: "noul", p: 0 }]]);
  });
  const before = observed.length;
  try {
    judge.answer(() => ({ closing: 1, "addressed_*": 0, "adds_*": 0 }));
    expect(await app.friends.tick()).toBe(1);
    gateway.reply("说完了。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    await vi.waitFor(() => expect(checking).toBe(true));
    expect(await app.friends.tick()).toBe(0);
    // The second Agent is now the quietest and comes first among the new candidates.
    judge.answer(() => ({ hush: 0, closing: 0, addressed_0: 1, "addressed_*": 0, "adds_*": 0 }));
    const next = await api(app, owner, "POST", `/api/conversations/${id}/messages`, { text: "再问一件事。", clientTxn: `group${++n}` });
    expect(next.status).toBe(201);
    release();
    await app.friends.idle();
    expect(observed.length).toBe(before);
    expect(await waiting(id)).toEqual([ids[1]]);
    judge.answer(() => ({ closing: 1, "addressed_*": 0, "adds_*": 0 }));
    await answer(id, ids[1]!);
    expect((await db.query(
      `select 1 from agent_runs r join messages m on m.conversation_id = r.conversation_id and m.seq = (r.group_cause ->> 'seq')::bigint
        where r.conversation_id = $1 and r.agent_id = $2 and m.seq = (select max(seq) from messages where conversation_id = $1 and sender_id = $3)`,
      [id, ids[1], owner.id],
    )).rowCount).toBe(1);
  } finally {
    release();
    during.mockRestore();
  }
});

it.each([3, 9])("a question to everybody gives each candidate one answer, six of them at the most (%i members)", async (size) => {
  const { id, owner, ids, members } = await makeGroup(size);
  judge.answer(() => ({ closing: 0, "adds_*": 0, hush: 0, "addressed_*": 1 }));
  const before = judge.calls.length;
  await say(owner, id, "大家怎么看？");
  const requests = judge.calls.slice(before);
  expect(requests.length).toBe(size);
  expect(requests.every((r, i) => JSON.parse(r.state).x === members[i]!.name)).toBe(true);
  const keys = requests.flatMap((r) => r.questions.map((q) => q.key));
  expect(keys.filter((k) => !/^(addressed|adds)_/.test(k))).toEqual(["hush", "closing", "each", ...discuss]);
  expect(keys).toHaveLength(size * 2 + 3 + discuss.length);
  expect(await waiting(id)).toEqual(ids.slice(0, 6));
  judge.answer(() => ({ closing: 0, "adds_*": 0, adds_waiting: 1, "addressed_*": 0 }));
  for (const speaker of ids.slice(0, 6)) {
    await answer(id, speaker);
    const system = gateway.calls.at(-1)!.system;
    expect(members.filter((m) => system.includes(m.handle))).toHaveLength(size);
    expect(system.includes(members.find((m) => m.id === speaker)!.handle)).toBe(true);
  }
  expect(await waiting(id)).toEqual([]);
  expect(await app.friends.tick()).toBe(0);
});

it("an answer asking the third member puts that member next and a later question finds the quietest by actual message order", async () => {
  const { id, owner, ids, members } = await makeGroup(3);
  judge.answer(() => ({ closing: 0, "adds_*": 0, hush: 0, "addressed_*": 1 }));
  await say(owner, id, "大家怎么看？");
  judge.answer(() => ({ closing: 0, "adds_*": 0, adds_waiting: 1, addressed_0: 1, addressed_1: 0 }));
  const before = judge.calls.length;
  await answer(id, ids[0]!, `@${members[2]!.handle} 你觉得呢？`);
  expect(judge.calls.at(-1)!.questions[0]!.key).toBe("unkept_b");
  expect(judge.calls[before]!.questions[0]!.instructions.includes(members[2]!.name)).toBe(true);
  expect(judge.calls.slice(before).filter((r) => r.questions[0]!.key === "adds_waiting").length).toBe(0);
  expect(await waiting(id)).toEqual([ids[2], ids[1]]);
  judge.answer(() => ({ closing: 0, "adds_*": 0, adds_waiting: 1, "addressed_*": 0 }));
  await answer(id, ids[2]!);
  await answer(id, ids[1]!);
  const turns = await db.query("select triggered_by, group_cause ->> 'writer' as writer from agent_runs where conversation_id = $1 order by created_at", [id]);
  // Asked by the first Agent it goes next, and what it owes the person it still owes: its turn answers the person's line.
  expect(turns.rows).toEqual(Array(3).fill({ triggered_by: "human", writer: "person" }));
  judge.answer(() => ({ closing: 0, "adds_*": 0, hush: 0, "addressed_*": 1 }));
  await say(owner, id, "大家还有别的想法吗？");
  expect(await waiting(id)).toEqual([ids[0], ids[2], ids[1]]);
});

it("a picked mention distinguishes two identically named Agents and calls the ninth first", async () => {
  const { id, owner, members } = await makeGroup(9, true);
  const first = members[0]!, picked = members[8]!;
  judge.answer(() => ({ closing: 0, "adds_*": 0, hush: 0, addressed_0: 1, "addressed_*": 0 }));
  await db.query("update agents set proactive = false where principal_id = $1", [picked.id]);
  const address = `@${picked.name}`;
  await say(owner, id, `${address} 你怎么看？`, [{ id: picked.id, start: 0, length: address.length }]);
  const call = judge.calls.at(-8)!;
  expect(call.questions.some((q) => q.instructions.includes(picked.handle))).toBe(false);
  expect(call.questions.some((q) => q.instructions.includes(first.handle))).toBe(true);
  expect(call.state.includes(picked.handle)).toBe(true);
  expect(await waiting(id)).toEqual([picked.id]);
  judge.answer(() => ({ closing: 0, "adds_*": 0, "addressed_*": 0 }));
  await answer(id, picked.id);
  expect((await db.query("select group_cause ->> 'why' as why from agent_runs where conversation_id = $1", [id])).rows).toEqual([{ why: "called" }]);
  expect(await app.friends.tick()).toBe(0);
});

it("the old line of a departed Agent is still labelled as an Agent's", async () => {
  const { id, owner, members } = await makeGroup(3);
  const first = members[0]!;
  judge.answer(() => ({ closing: 0, "adds_*": 0, hush: 0, addressed_0: 1, "addressed_*": 0 }));
  await say(owner, id, "谁先来？");
  judge.answer(() => ({ closing: 0, "adds_*": 0, "addressed_*": 0 }));
  await answer(id, first.id);
  expect((await api(app, owner, "DELETE", `/api/agent-groups/${id}/members/${first.id}`)).status).toBe(200);
  judge.answer(() => ({ closing: 0, "adds_*": 0, hush: 0, addressed_0: 1, "addressed_*": 0 }));
  await say(owner, id, "还有呢？");
  judge.answer(() => ({ closing: 0, "adds_*": 0, "addressed_*": 0 }));
  await answer(id, members[1]!.id);
  const history = JSON.stringify(gateway.calls.at(-1)!.messages);
  expect(history.includes(`${first.name}｜Agent`)).toBe(true);
  expect(history.includes(`${first.name}｜对方的主人`)).toBe(false);
});

// Only the prefix is laid down at once. The boundary messages still go through admission, context construction, the
// guard, the post and its real judgement. A system notice has a seq too; it must consume neither history nor fuse space.
async function earlier(id: string, sender: string, count: number) {
  await db.query(
    `with tail as (update conversations set seq = seq + $3::integer where id = $1 returning seq)
     insert into messages (conversation_id, seq, sender_id, kind, body)
     select $1, tail.seq - $3::integer + i, $2, 'text', jsonb_build_object('text', 'history-' || i || '-end')
       from tail cross join generate_series(1, $3::integer) i`, [id, sender, count],
  );
}

it("a turn sees the newest eighty lines without a memory, a summary or a whisper", async () => {
  const { owner, id, ids } = await makeGroup(3);
  expect(GROUP_CONTEXT_MESSAGES).toBe(80);
  await earlier(id, ids[1]!, 80);
  await db.query("insert into agent_notes (agent_id, text, vault, origin) values ($1, 'GROUP_PRIVATE_NOTE', false, 'hearsay')", [ids[0]]);
  await db.query(
    "insert into conversation_summaries (conversation_id, agent_id, from_seq, upto_seq, text) values ($1, $2, 1, 1, 'GROUP_PRIVATE_SUMMARY')",
    [id, ids[0]],
  );
  await db.query(
    `insert into whispers (conversation_id, owner_id, agent_id, after_seq, kind, body, status)
     values ($1, $2, $3, 0, 'found_elsewhere', $4::jsonb, 'open')`,
    [id, owner.id, ids[0], JSON.stringify({ text: "GROUP_PRIVATE_WHISPER", actions: ["tell", "dismiss"], detail: { hits: [], askedSeq: 1 } })],
  );
  judge.answer(() => ({ closing: 0, "adds_*": 0, hush: 0, addressed_0: 1, "addressed_*": 0, "reveals_*": 0 }));
  await say(owner, id, "还有呢？");
  judge.answer(() => ({ closing: 0, "adds_*": 0, "addressed_*": 0, "reveals_*": 0 }));
  await answer(id, ids[0]!);
  const call = gateway.calls.at(-1)!;
  const context = JSON.stringify([call.messages, call.system]);
  expect(context.includes("history-1-end")).toBe(false);
  expect(context.includes("history-2-end")).toBe(true);
  expect(context.includes("history-80-end")).toBe(true);
  expect(context.includes("GROUP_PRIVATE_")).toBe(false);
  expect(call.tools?.some((t) => t.name === "current_time")).toBe(true);
  expect((await db.query("select 1 from agent_runs where conversation_id = $1 and (shown_notes is not null or whisper_id is not null)", [id])).rowCount).toBe(0);
});

// A speaker can still owe the first question after the others have filled the window. Exercise
// the two limits separately. Each question it owes keeps one place, in order, and is never repeated as
// a new message at the end. The late lines are from a different Agent of the same owner.
it.each(["messages", "tokens"])("the speaker still sees the questions it owes when later replies fill the room for %s", async (limit) => {
  const { owner, id, ids } = await makeGroup(3);
  const questions = ["GROUP_ORIGINAL_QUESTION", "GROUP_NEXT_QUESTION"];
  judge.answer(() => ({ hush: 0, closing: 0, addressed_0: 1, "addressed_*": 0, "adds_*": 0 }));
  for (const question of questions) await say(owner, id, question);
  const count = limit === "messages" ? GROUP_CONTEXT_MESSAGES : 6;
  await earlier(id, ids[1]!, count);
  if (limit === "tokens") {
    await db.query(
      `update messages set body = jsonb_build_object('text', repeat('问', 3000))
        where conversation_id = $1 and sender_id = $2 and kind = 'text'`, [id, ids[1]],
    );
  }
  await db.query(
    `update messages set body = jsonb_build_object('text', 'GROUP_LATER_' || seq)
      where conversation_id = $1 and seq = (select seq from conversations where id = $1)`, [id],
  );
  judge.answer(() => ({ closing: 1, "addressed_*": 0, "adds_*": 0 }));
  await answer(id, ids[0]!);
  const call = gateway.calls.at(-1)!;
  const history = JSON.stringify(call.messages);
  for (const question of questions) {
    expect(history.split(question).length - 1).toBe(1);
    expect(call.system.includes(question)).toBe(false);
  }
  expect(history.indexOf(questions[1]!)).toBeGreaterThan(history.indexOf(questions[0]!));
  expect(history.indexOf("GROUP_LATER_")).toBeGreaterThan(history.indexOf(questions[1]!));
  expect(call.tools?.some((t) => t.name === "current_time")).toBe(true);
  if (limit === "messages") {
    const lines = (await db.query<{ text: string }>(
      `select body ->> 'text' as text from messages where conversation_id = $1 and sender_id = $2 and kind = 'text' order by seq`,
      [id, ids[1]],
    )).rows;
    expect(history.includes(lines[0]!.text)).toBe(false);
    expect(lines.filter((l) => history.includes(l.text)).length).toBe(GROUP_CONTEXT_MESSAGES - questions.length);
  }
});

it("the far fuse lets the 199th Agent line through and stops at exactly 200 until an owner writes", async () => {
  const { owner, id, ids } = await makeGroup(3);
  expect(app.deps.config.friends.fuse).toBe(200);
  judge.answer(() => ({ closing: 0, "adds_*": 0, hush: 0, "addressed_*": 1 }));
  await say(owner, id, "大家怎么看？");
  await earlier(id, ids[2]!, 198);
  expect((await api(app, owner, "PATCH", `/api/agent-groups/${id}`, { title: "闲聊" })).status).toBe(200);
  judge.answer(() => ({ closing: 0, "adds_*": 0, adds_waiting: 1, "addressed_*": 0 }));
  await answer(id, ids[0]!);
  const fused = async () => (await db.query("select 1 from messages where conversation_id = $1 and body ->> 'event' = 'agent_group_fused'", [id])).rowCount;
  expect(await fused()).toBe(0);
  await answer(id, ids[1]!);
  expect(await fused()).toBe(1);
  expect(await waiting(id)).toEqual([]);
  expect(await app.friends.tick()).toBe(0);
  judge.answer(() => ({ closing: 0, "adds_*": 0, hush: 0, addressed_0: 1, "addressed_*": 0 }));
  await say(owner, id, "再问一个问题。");
  expect(await waiting(id)).toEqual([ids[2]]);
});


it("a greeting is answered one at a time and an Agent ending the exchange leaves the others quiet", async () => {
  const { id, owner, ids } = await makeGroup(3);
  await db.query("update agents set proactive = false where principal_id = $1", [ids[2]]);
  judge.answer(() => ({ hush: 0, closing: 0, "addressed_*": 1, "adds_*": 0 }));
  await say(owner, id, "大家好呀");
  // The third does not take part by itself, and a person's greeting to the room is still put to it.
  expect(await waiting(id)).toEqual(ids);
  judge.answer(() => ({ closing: 1, "addressed_*": 0, "adds_*": 1 }));
  for (const speaker of ids) await answer(id, speaker);
  expect(await app.friends.tick()).toBe(0);
  expect(await waiting(id)).toEqual([]);
});

// Each reply really is addressed to everyone, even the Agent who has just spoken. Keep the same judgement
// for every reply so the script cannot end the exchange by changing its mind on the last one.
it("when the Agents thank everyone in turn the first one is not asked to thank everyone again", async () => {
  const { id, owner, ids } = await makeGroup(2);
  // The owner's line is an open address. A person's own thanks would start nobody (group-decision.ts `decideLine`).
  judge.answer(() => ({ hush: 0, closing: 0, "addressed_*": 1, "adds_*": 0, adds_waiting: 1 }));
  await say(owner, id, "大家辛苦了，各说一句吧");
  expect(await waiting(id)).toEqual(ids);
  judge.answer(() => ({ hush: 0, closing: 1, "addressed_*": 1, "adds_*": 0, adds_waiting: 1 }));
  for (const speaker of ids) await answer(id, speaker, "谢谢大家");
  expect((await waiting(id)).length).toBe(0);
  expect(await app.friends.tick()).toBe(0);
});

it("the owner and the next Agent both get an answer with search and only the second answer spends the friend share", async () => {
  const { id, owner, ids, members } = await makeGroup(2);
  await db.query("update agents set web_search = true where principal_id = $1", [ids[0]]);
  judge.answer(() => ({ hush: 0, closing: 0, addressed_0: 0, addressed_1: 0, adds_0: 1, adds_1: 0 }));
  await say(owner, id, "明天的天气怎么样？");
  expect(await app.friends.tick()).toBe(1);
  judge.answer(() => ({ closing: 0, addressed_0: 1, adds_0: 0 }));
  gateway.callTools([{ name: "search_web", input: { query: "明天天气" } }]);
  gateway.reply("你觉得呢？");
  const at = gateway.calls.length;
  expect(await app.agentWorker.runOnce()).toBe(true);
  await app.friends.idle();
  const call = gateway.calls[at]!;
  expect(call.tools?.map((t) => t.name).sort()).toEqual(["app_guide", "current_time", "read_file", "search_web", "timer"]);
  expect(["search_web", "current_time", "旁观", "真人"].every((word) => call.system.includes(word))).toBe(true);
  const paid = await db.query(
    `select r.lane, r.group_cause ->> 'why' as why, r.web_searches, r.hold_micro = 0 as released, u.web_micro > 0 as settled
       from agent_runs r join usage_records u on u.run_id = r.id where r.conversation_id = $1`, [id],
  );
  expect(paid.rows).toEqual([{ lane: "own", why: "adds", web_searches: 1, released: true, settled: true }]);
  expect(await friendUseToday(db, app.deps.config, owner.id, new Date())).toBe(0n);
  judge.answer(() => ({ closing: 1, addressed_0: 0, adds_0: 1 }));
  // Both Agents belong to this owner. Even so, answering the first Agent spends the share.
  // Follow the second search all the way to the day's total so that a model-only debit cannot pass.
  const second = gateway.calls.length;
  gateway.callTools([{ name: "search_web", input: { query: "weekend forecast" } }]);
  await answer(id, ids[1]!);
  const reply = gateway.calls[second]!;
  // (It answers an Agent's line: no guide to the app, which only a person asks about, and no timer, which only its owner sets.)
  expect(reply.tools?.map((t) => t.name).sort()).toEqual(["current_time", "read_file", "search_web"]);
  expect(reply.system.includes("search_web") && reply.system.includes("current_time")).toBe(true);
  const other = await db.query(
    `select r.lane, r.web_searches, r.hold_micro = 0 as released, u.cost_micro > 0 as model, u.web_micro > 0 as searched,
            (u.free_micro + u.balance_micro)::text as total
       from agent_runs r join usage_records u on u.run_id = r.id
      where r.conversation_id = $1 and r.group_cause ->> 'writer' = 'agent'`, [id],
  );
  expect(other.rows).toMatchObject([{ lane: "proactive", web_searches: 1, released: true, model: true, searched: true }]);
  expect(await friendUseToday(db, app.deps.config, owner.id, new Date())).toBe(BigInt(other.rows[0].total));
  expect(reply.system.includes("回应") && reply.system.includes(members[0]!.name + "（Agent）")).toBe(true);
});

it("without web access a reply to the owner has just the clock, the files here, the app's guide and timers, and observation spends no second turn", async () => {
  const { id, owner, ids } = await makeGroup(2);
  await db.query("update agents set web_search = false where principal_id = $1", [ids[0]]);
  judge.answer(() => ({ hush: 0, closing: 0, addressed_0: 1, addressed_1: 0, "adds_*": 0 }));
  await say(owner, id, "大家好呀");
  const before = observed.length;
  judge.answer(() => ({ closing: 0, addressed_0: 0, adds_0: 1 }));
  await answer(id, ids[0]!);
  const reply = gateway.calls.at(-1)!;
  expect(reply.tools?.map((t) => t.name)).toEqual(["current_time", "read_file", "app_guide", "timer"]);
  expect(reply.system.includes("current_time") && !reply.system.includes("search_web")).toBe(true);
  expect(observation(before)).toEqual({ candidates: 1, would_speak: 1, closing: false, dropped: 0 });
  expect(await app.friends.tick()).toBe(0);
});

/** The owner takes up what `speaker` said last. */
async function quote(owner: Actor, id: string, speaker: string, text: string, mentions?: Array<{ id: string; start: number; length: number }>) {
  const seq = Number((await db.query("select max(seq) as seq from messages where conversation_id = $1 and sender_id = $2 and kind = 'text'", [id, speaker])).rows[0].seq);
  const sent = await api(app, owner, "POST", `/api/conversations/${id}/messages`, { text, clientTxn: `group${++n}`, replyToSeq: seq, ...(mentions ? { mentions } : {}) });
  expect(sent.status).toBe(201);
  await app.friends.idle();
}

it("a person who quotes an Agent's line says it to that Agent: agreement, which starts nobody in a room, is answered by the one it is for", async () => {
  const { id, owner, members } = await makeGroup(3);
  const [other, asked] = [members[0]!, members[1]!];
  const quiet = { closing: 0, "adds_*": 0, "addressed_*": 0 };
  judge.answer(() => ({ ...quiet, hush: 0, addressed_1: 1 }));
  await say(owner, id, "谁陪我过平安夜？");
  judge.answer(() => quiet);
  await answer(id, asked.id, "我陪你，好不好呀？");
  // The same words with nobody quoted end the talk.
  const closing = { hush: 0, closing: 1, "addressed_*": 0, "adds_*": 0 };
  judge.answer(() => closing);
  await say(owner, id, "好啊！");
  expect(await waiting(id)).toEqual([]);
  await quote(owner, id, asked.id, "好啊！");
  expect(await waiting(id)).toEqual([asked.id]);
  judge.answer(() => quiet);
  await answer(id, asked.id, "那就说定了。");
  expect((await db.query("select group_cause ->> 'why' as why from agent_runs where conversation_id = $1 order by created_at desc limit 1", [id])).rows).toEqual([{ why: "called" }]);
  // Picking somebody else, or naming them, goes before the quote; a request for quiet quiets the quoted one as well.
  judge.answer(() => closing);
  await quote(owner, id, asked.id, `@${other.name} 好啊！`, [{ id: other.id, start: 0, length: other.name.length + 1 }]);
  expect(await waiting(id)).toEqual([other.id]);
  judge.answer(() => quiet);
  await answer(id, other.id);
  judge.answer(() => closing);
  await quote(owner, id, asked.id, `好啊，${other.name}上次也这么说`);
  expect(await waiting(id)).toEqual([]);
  judge.answer(() => ({ ...closing, hush: 1 }));
  await quote(owner, id, asked.id, "别说了");
  expect(await waiting(id)).toEqual([]);
});

it("quoting an Agent that only its owner may call puts nothing to it for anybody else", async () => {
  const { id, owner, members } = await makeGroup(2);
  const friend = await signUp(app, `talks${++n}`);
  const asked = members[0]!;
  judge.answer(() => ({ closing: 0, "adds_*": 0, hush: 0, addressed_0: 1, "addressed_*": 0 }));
  await say(owner, id, "谁先来？");
  judge.answer(() => ({ closing: 0, "adds_*": 0, "addressed_*": 0 }));
  await answer(id, asked.id);
  await db.query("update agents set group_mentions = 'owner' where principal_id = $1", [asked.id]);
  const seq = Number((await db.query("select max(seq) as seq from messages where conversation_id = $1 and sender_id = $2", [id, asked.id])).rows[0].seq);
  const quoted = async (sender: string) => (await db.query(
    `select ${LINE_COLUMNS} from (select $1::uuid as conversation_id, $2::uuid as sender_id, null::text as client_txn, null::jsonb as mentions, jsonb_build_object('replyToSeq', $3::int) as body) m
       join principals p on p.id = m.sender_id`, [id, sender, seq])).rows[0].quoted;
  expect(await quoted(owner.id)).toBe(asked.id);
  expect(await quoted(friend.id)).toBeNull();
  expect(await quoted(members[1]!.id)).toBeNull();
});

it("a person's thanks to everyone starts nobody", async () => {
  const { id, owner } = await makeGroup(2);
  judge.answer(() => ({ hush: 0, closing: 1, "addressed_*": 1, "adds_*": 0, adds_waiting: 1 }));
  await say(owner, id, "谢谢大家");
  expect(await waiting(id)).toEqual([]);
  expect(await app.friends.tick()).toBe(0);
});
