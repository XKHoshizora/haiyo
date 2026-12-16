import { describe, expect, it, vi } from "vitest";
import { decideGroupStart, GROUP_START, GROUP_START_KEY, GROUP_START_NOBODY, groupStartRequest, leaseQuietGroup, readOpener } from "../src/agents/friends/group-start.ts";
import { reserveFriendCalls } from "../src/agents/friends/judge.ts";
import { createFriendsWorker } from "../src/agents/friends/worker.ts";
import { siteDay } from "../src/accounts/store.ts";
import { JudgeError, type Answer } from "../src/judge/client.ts";
import { OPTIONAL_SHARE } from "../src/judge/day.ts";
import { settled } from "../src/memory/stats.ts";
import { hermetic } from "./errands-b-config.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { byName, scriptedJudge } from "./helpers/judge.ts";
import { paidReply } from "./helpers/metering.ts";
import { scriptedGateway } from "./helpers/models.ts";

/**
 * A quiet group (docs/design/2026-12-12-one-kind-of-group.md, Last slices §3): one of its Agents brings something up. Every opener is
 * followed to the post, through the keeper that makes every other turn of the group: the list alone would not show one that the Agent's
 * own checks refuse, or what the model was given to talk about. The friends' other judgements are closed here, so the calls counted are
 * this question's. The threshold is SET (0.6) to test the rule; as shipped there is none and the question only observes.
 */
const judge = scriptedJudge();
const gateway = scriptedGateway();
const observed: Array<Record<string, unknown>> = [];
let searches = 0, refused = 0;
const { app, db } = useApp({
  ...hermetic(SITE_ENV, {
    social: { enabled: true }, friends: { groups: true, turnDelayMs: 0, startAt: null, continues: false }, agentOthersRunsPerMinute: 100,
    judge: { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 500, dailyLimit: 1000 } as never,
  }),
  models: gateway, judge, agentWorker: false, tools: true,
  logStream: { write(line) {
    const e = JSON.parse(line);
    if (e.metric === "group_start_observed") observed.push(e);
    if (e.metric === "web_query_refused") refused++;
  } },
  webEngine: { name: "fake", async searchWeb() { searches++; return { results: [] }; } },
});
type Friends = typeof app.deps.config.friends;
async function with_(over: Partial<Friends>, work: () => Promise<void>) {
  const config = app.deps.config as { friends: Friends };
  const was = config.friends;
  config.friends = { ...was, ...over };
  try {
    await work();
  } finally {
    config.friends = was;
  }
}
const open = (work: () => Promise<void>) => with_({ groupStart: "on", groupStartAt: 0.6 }, work);
const deps = () => ({ db, judge, config: app.deps.config, log: app.log });

let n = 0;
async function makeGroup(size = 3, proactive = true) {
  const owner = await signUp(app, `quiet${++n}`);
  const members: Array<{ id: string; handle: string; name: string }> = [];
  for (let i = 0; i < size; i++) {
    const name = `成员${i}号`;
    const made = await mustCreateAgent(app, owner, { name, handle: `still${++n}z`, intro: `爱好${i}`, field: `专长${i}`, persona: `SECRET_PERSONA_${i}`, proactive, model: { source: "site", id: "fast" } });
    members.push({ id: made.id as string, handle: made.handle as string, name });
  }
  const made = await api(app, owner, "POST", "/api/conversations", { title: "下午茶", memberIds: [], agentIds: members.map((m) => m.id) });
  expect(made.status).toBe(201);
  return { owner, id: made.json.id as string, members };
}
const row = async (id: string) => (await db.query<Record<string, any>>("select * from agent_groups where conversation_id = $1", [id])).rows[0]!;
/** Words already judged, `hours` ago: the group has been quiet since. */
async function said(id: string, sender: string, text: string, hours: number) {
  await db.query(
    `with c as (update conversations set seq = seq + 1 where id = $1 returning seq)
     insert into messages (conversation_id, seq, sender_id, kind, body, created_at)
     select $1, c.seq, $2, 'text', jsonb_build_object('text', $3::text), now() - make_interval(hours => $4) from c`, [id, sender, text, hours],
  );
  await quiet(id, hours);
}
const quiet = (id: string, hours: number) => db.query("update agent_groups set start_due_at = now() - make_interval(hours => $2) where conversation_id = $1", [id, hours]);
const asked = (from: number) => judge.calls.slice(from).filter((c) => c.questions.some((q) => q.key === GROUP_START_KEY));
const posts = async (id: string) => (await db.query<{ sender_id: string; text: string }>(
  "select sender_id, body ->> 'text' as text from messages where conversation_id = $1 and kind = 'text' order by seq", [id],
)).rows;
/** Only this file's question says who opens. Everything else a line leads to hears nothing to answer. */
const says = (pick: Record<string, number>) => judge.answer((state, questions) =>
  questions.some((q) => q.key === GROUP_START_KEY) ? byName(pick)(state, questions) : { closing: 0, hush: 0, "addressed_*": 0, "adds_*": 0, "reveals_*": 0 });
const say = async (who: Actor, id: string, text: string) => {
  expect((await api(app, who, "POST", `/api/conversations/${id}/messages`, { text, clientTxn: `quiet${++n}` })).status).toBe(201);
  await app.friends.idle();
};

describe("the question", () => {
  it("shows the candidates' public cards, who is a person, and how long it has been quiet", () => {
    const { state, questions } = groupStartRequest(
      [{ key: "a1", name: "团子", card: "会烤面包；烘焙" }, { key: "a2", name: "朵朵", card: "爱种花；园艺" }],
      [{ name: "团子", agent: true, text: "新炉子到了。" }, { name: "小周", agent: false, text: "真好。" }], 7.2,
    );
    expect(state).toBe("群里 AI 助手的名片：\n团子：会烤面包；烘焙\n朵朵：爱种花；园艺\n群聊记录：\n团子（Agent）：新炉子到了。\n小周（真人）：真好。\n（最后一条消息之后已经安静了约 7 小时）");
    expect(questions).toEqual([{ key: GROUP_START_KEY, type: "choice", instructions: GROUP_START,
      options: { a1: "团子：由这位助手主动开口", a2: "朵朵：由这位助手主动开口", nobody: GROUP_START_NOBODY } }]);
    expect(groupStartRequest([], [], 80).state).toContain("（还没有人说过话）\n（最后一条消息之后已经安静了约 3 天）");
  });

  it("reads somebody against nobody, however many Agents share it, and only a whole answer", () => {
    const choice = (probabilities: Record<string, number>): Answer => ({ type: "choice", probabilities: new Map(Object.entries(probabilities)) }) as Answer;
    const three = [{ key: "a1" }, { key: "a2" }, { key: "a3" }];
    // Nobody is the single most likely option, and yet somebody is twice as likely as nobody.
    const read = readOpener(three, choice({ a1: 0.2, a2: 0.26, a3: 0.2, nobody: 0.34 }))!;
    expect(read.opener.key).toBe("a2");
    expect(read.p).toBeCloseTo(0.66);
    expect(readOpener(three, choice({ a1: 0.2, a2: 0.3, nobody: 0.5 }))).toBeNull();
    expect(readOpener(three, choice({ a1: 0.2, a2: 0.2, a3: 0.2, nobody: 0.1 }))).toBeNull();
    expect(readOpener(three, undefined)).toBeNull();
  });
});

describe("as shipped it only observes", () => {
  it("asks once, counts what it would have done without a word of it, posts nothing and waits longer each time", async () => {
    const { id, members } = await makeGroup();
    await said(id, members[0]!.id, "新炉子到了。", 5);
    says({ [members[1]!.name]: 0.7 });
    const from = judge.calls.length, at = observed.length;
    expect(await app.friends.tick()).toBe(0);
    expect(asked(from)).toHaveLength(0);
    await quiet(id, 7);
    expect(await app.friends.tick()).toBe(0);
    expect(asked(from)).toHaveLength(1);
    expect(await row(id)).toMatchObject({ waiting: [], start_backoff: 1, start_lease_token: null });
    const line = observed[at]!;
    expect(Object.keys(line).sort()).toEqual(["level", "time", "pid", "hostname", "msg", "metric", "candidates", "step", "would_open"].sort());
    expect(line).toMatchObject({ candidates: 2, step: 70, would_open: true, msg: "an Agent might have brought something up" });
    await settled();
    expect((await db.query("select n::int from memory_stats where name = 'group_start_p70'")).rows).toEqual([{ n: 1 }]);
    // Seven hours after that look are not enough now: twelve are.
    await quiet(id, 7);
    await app.friends.tick();
    expect(asked(from)).toHaveLength(1);
    await quiet(id, 13);
    await app.friends.tick();
    expect(asked(from)).toHaveLength(2);
    expect((await db.query("select 1 from agent_runs where conversation_id = $1 and status <> 'cancelled'", [id])).rowCount).toBe(0);
  });

  // The optional question: nobody's line asks it. It takes nothing from what any owner's Agents need to answer, only a unit of the
  // site's optional share (judge/day.ts `reserveOptional`), and gives it back when its request never went out.
  it("spends nothing of an owner's own allowance, only the optional share of the site's day, and a unit never sent goes back", async () => {
    const { id, owner, members } = await makeGroup();
    await said(id, members[0]!.id, "新炉子到了。", 7);
    says({ [members[1]!.name]: 0.7 });
    const from = judge.calls.length;
    const day = siteDay(new Date(), app.deps.config.siteTimezone);
    const used = async () => (await db.query<{ calls: number; optional: number }>(
      "select coalesce(sum(calls), 0)::int as calls, coalesce(sum(optional_calls), 0)::int as optional from judge_usage where day = $1::date", [day])).rows[0]!;
    const before = await used();
    const again = () => db.query("update agent_groups set start_backoff = 0, start_due_at = now() - interval '7 hours' where conversation_id = $1", [id]);
    const spy = vi.spyOn(judge, "ask");
    await with_({ judgePerOwnerDay: 1 }, async () => {
      expect(await app.friends.tick()).toBe(0);
      expect(asked(from)).toHaveLength(1);
      // Nor a place among the judgement's calls in flight that a person's line may need (judge/client.ts `optional`).
      expect(spy.mock.calls.filter(([, questions]) => questions.some((q) => q.key === GROUP_START_KEY)).map((call) => call[4])).toEqual([true]);
      spy.mockRestore();
      expect((await db.query("select 1 from friend_judge_usage where owner_id = $1", [owner.id])).rowCount).toBe(0);
      expect(await used()).toEqual({ calls: before.calls + 1, optional: before.optional + 1 });
      // The one call the owner's day still has is there for a person's line.
      expect(await reserveFriendCalls(deps(), owner.id, 1, "continue")).toBeNull();
    });
    // Its share used up: not asked. A unit left: asked.
    const share = Math.floor(OPTIONAL_SHARE * app.deps.config.judge!.dailyLimit + 1e-9);
    await db.query("update judge_usage set optional_calls = $1 where day = $2::date", [share, day]);
    await again();
    expect(await app.friends.tick()).toBe(0);
    expect(asked(from)).toHaveLength(1);
    await db.query("update judge_usage set optional_calls = $1 where day = $2::date", [share - 1, day]);
    await again();
    expect(await app.friends.tick()).toBe(0);
    expect(asked(from)).toHaveLength(2);
    // No place among the calls in flight: nothing went out, so its unit goes back.
    await db.query("update judge_usage set optional_calls = 0 where day = $1::date", [day]);
    judge.answer(() => new JudgeError("busy"));
    await again();
    expect(await app.friends.tick()).toBe(0);
    expect((await used()).optional).toBe(0);
  });

  it("switched off, or with groups off, takes no lease and asks nothing", async () => {
    const { id, members } = await makeGroup();
    await said(id, members[0]!.id, "新炉子到了。", 100);
    says({ [members[1]!.name]: 1 });
    const from = judge.calls.length;
    await with_({ groupStart: "off" }, async () => { await app.friends.tick(); });
    await with_({ groups: false }, async () => {
      await app.friends.tick();
      expect(await leaseQuietGroup(deps())).toBeNull();
    });
    expect(asked(from)).toEqual([]);
    expect(await row(id)).toMatchObject({ start_backoff: 0, start_lease_token: null });
  });
});

describe("opened at a threshold", () => {
  it("the Agent with the most of somebody opens, is told only its own life in this room, and an answer begins the waits afresh", () => open(async () => {
    const { id, owner, members } = await makeGroup();
    const [x, y, z] = members as [typeof members[0], typeof members[0], typeof members[0]];
    await said(id, y!.id, "我先去看看烤箱。", 8);
    await said(id, x!.id, "新炉子到了。", 7);
    // What may be said here, and everything that may not: the vault, notes about the owner, hearsay and another room.
    await db.query("insert into agent_notes (agent_id, text, vault, origin) values ($1, 'OPEN_OWN_NOTE', false, 'review'), ($1, 'VAULT_OWN_NOTE', true, 'review')", [y!.id]);
    await db.query("insert into owner_notes (owner_id, text, vault, origin) values ($1, 'ABOUT_OWNER_NOTE', false, 'review')", [owner.id]);
    const elsewhere = (await api(app, owner, "POST", "/api/conversations", { title: "ANOTHER_ROOM", memberIds: [], agentIds: [y!.id, z!.id] })).json.id as string;
    await db.query("update agent_groups set start_due_at = null where conversation_id = $1", [elsewhere]);
    says({ [y!.name]: 0.4, [z!.name]: 0.3 });
    const from = judge.calls.length;
    expect(await app.friends.tick()).toBe(1);
    const [call] = asked(from);
    expect(asked(from)).toHaveLength(1);
    const options = Object.values((call!.questions[0] as { options: Record<string, string> }).options);
    // Never whoever spoke last. And the judge reads cards, not personas or notes.
    expect(options.some((o) => o.startsWith(x!.name))).toBe(false);
    expect(call!.state).toContain(`${y!.name}：爱好1；专长1`);
    expect(/SECRET_PERSONA|_NOTE|ANOTHER_ROOM/.test(call!.state)).toBe(false);
    const run = (await db.query("select id, agent_id, triggered_by, lane, group_cause from agent_runs where conversation_id = $1 and status = 'queued'", [id])).rows[0]!;
    expect(run).toMatchObject({ agent_id: y!.id, triggered_by: "notice", lane: "proactive", group_cause: { writer: "notice", why: "start" } });
    expect((await row(id)).start_backoff).toBe(1);
    gateway.reply("我昨天学会了揉面，你们呢？");
    expect(await app.agentWorker.runOnce()).toBe(true);
    await app.friends.idle();
    expect((await posts(id)).at(-1)).toEqual({ sender_id: y!.id, text: "我昨天学会了揉面，你们呢？" });
    const given = gateway.calls.at(-1)!;
    const system = JSON.stringify(given.system), chat = JSON.stringify(given.messages);
    expect(system.includes("OPEN_OWN_NOTE") && system.includes("安静了约 7 小时") && system.includes("下午茶")).toBe(true);
    expect(/VAULT_OWN_NOTE|ABOUT_OWNER_NOTE|ANOTHER_ROOM/.test(system + chat)).toBe(false);
    expect(chat.includes("新炉子到了。")).toBe(true);
    // The owner can see which note went out with it, as for any conversation with others.
    expect((await db.query("select jsonb_array_length(shown_notes)::int as n from agent_runs where id = $1", [run.id])).rows).toEqual([{ n: 1 }]);
    // Nobody took it up: the next look waits twice as long as this one did. Somebody answering ends that.
    expect(await row(id)).toMatchObject({ waiting: [], start_backoff: 1 });
    await quiet(id, 7);
    await app.friends.tick();
    expect(asked(from)).toHaveLength(1);
    await say(owner, id, "我也想学。");
    expect((await row(id)).start_backoff).toBe(0);
  }));

  it("an Agent with nothing to say posts nothing, and the group goes on being quiet", () => open(async () => {
    const { id, members } = await makeGroup(2);
    await said(id, members[0]!.id, "新炉子到了。", 7);
    says({ [members[1]!.name]: 0.9 });
    expect(await app.friends.tick()).toBe(1);
    gateway.reply("NO_REPLY");
    expect(await app.agentWorker.runOnce()).toBe(true);
    await app.friends.idle();
    expect(await posts(id)).toHaveLength(1);
    expect(await row(id)).toMatchObject({ waiting: [], turn_at: null, start_backoff: 1 });
    expect((await db.query("select 1 from messages where conversation_id = $1 and body ->> 'event' = 'group_line_withheld'", [id])).rowCount).toBe(0);
  }));

  it("nobody, a failure and too little of somebody open nothing", () => open(async () => {
    const { id, members } = await makeGroup();
    await said(id, members[0]!.id, "晚安，明天聊。", 7);
    const from = judge.calls.length;
    says({ [members[1]!.name]: 0.3, [members[2]!.name]: 0.25 });
    expect(await app.friends.tick()).toBe(0);
    await quiet(id, 13);
    judge.answer(() => new Error("down"));
    expect(await app.friends.tick()).toBe(0);
    await db.query("update agent_groups set start_backoff = 30, start_due_at = now() - interval '73 hours' where conversation_id = $1", [id]);
    judge.answer(() => ({}));
    expect(await app.friends.tick()).toBe(0);
    expect(asked(from)).toHaveLength(3);
    expect((await row(id)).waiting).toEqual([]);
  }));

  it("after somebody asked for quiet the group is not due at all until a person writes again", () => open(async () => {
    const { id, owner, members } = await makeGroup();
    judge.answer(() => ({ hush: 1, closing: 1, "addressed_*": 1, "adds_*": 1 }));
    await say(owner, id, "都先别说话了。");
    expect((await row(id)).start_due_at).toBeNull();
    says({ [members[1]!.name]: 1 });
    const from = judge.calls.length;
    expect(await app.friends.tick()).toBe(0);
    expect(asked(from)).toEqual([]);
    await say(owner, id, "好了，我回来了。");
    expect((await row(id)).start_due_at).not.toBeNull();
  }));

  it.each(["message", "pull"])("a %s after the lease leaves no opener, whatever the answer says", (what) => open(async () => {
    const { id, owner, members } = await makeGroup();
    await said(id, members[0]!.id, "新炉子到了。", 7);
    const lease = await leaseQuietGroup(deps());
    expect(lease).toMatchObject({ conversationId: id, lastSender: members[0]!.id });
    expect(await leaseQuietGroup(deps())).toBeNull();
    says({ [members[1]!.name]: 1 });
    if (what === "message") await say(owner, id, "我回来了");
    else {
      const late = await mustCreateAgent(app, owner, { handle: `still${++n}z`, proactive: true, model: { source: "site", id: "fast" } });
      expect((await api(app, owner, "POST", `/api/agent-groups/${id}/members`, { memberIds: [late.id] })).status).toBe(200);
    }
    expect(await decideGroupStart(deps(), lease!)).toEqual({ nobody: "moved" });
    expect((await row(id)).waiting).toEqual([]);
  }));

  it("two workers take one group once", () => open(async () => {
    const { id, members } = await makeGroup();
    await said(id, members[0]!.id, "新炉子到了。", 7);
    says({ [members[1]!.name]: 1 });
    const from = judge.calls.length;
    const other = createFriendsWorker({ db, config: app.deps.config, judge, log: app.log, conversations: app.deps.conversations, announce: () => {}, background: false });
    const queued = await Promise.all([app.friends.tick(), other.tick()]);
    expect(queued.reduce((a, b) => a + b, 0)).toBe(1);
    expect(asked(from)).toHaveLength(1);
  }));

  it("who is not looked at or offered: a closed, fused or busy group, one Agent alone, a switch that is off, a stopped Agent and a spent owner", () => open(async () => {
    const from = judge.calls.length;
    judge.answer((_, questions) => ({ [questions[0]!.key]: { a1: 1, nobody: 0 } }));
    const due = async (size = 3, proactive = true) => {
      const g = await makeGroup(size, proactive);
      await said(g.id, g.members[0]!.id, "1", 7);
      return g;
    };
    const closed = await due(), fused = await due(), busy = await due(), alone = await due(2), off = await due(3, false), stopped = await due(2), spent = await due();
    await db.query("update conversations set closed_at = now() where id = $1", [closed.id]);
    await db.query("update agent_groups set fused = true where conversation_id = $1", [fused.id]);
    await db.query("insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane) values ('reply', $1, $2, $3, 'running', 'proactive')", [busy.id, busy.members[0]!.id, busy.owner.id]);
    expect((await api(app, alone.owner, "DELETE", `/api/agent-groups/${alone.id}/members/${alone.members[1]!.id}`)).status).toBe(200);
    await quiet(alone.id, 7);
    expect((await api(app, stopped.owner, "PUT", `/api/agent-groups/${stopped.id}/members/${stopped.members[1]!.id}/pause`, { paused: true })).status).toBe(200);
    const paid = await paidReply(db, { agentId: spent.members[0]!.id, ownerId: spent.owner.id, conversationId: spent.id, lane: "proactive", micro: 150_000_000n });
    await db.query("update agent_runs set agent_group_revision = 1 where id = $1", [paid]);
    for (let i = 0; i < 8; i++) expect(await app.friends.tick()).toBe(0);
    expect(asked(from)).toEqual([]);
    expect(await row(off.id)).toMatchObject({ start_backoff: 0, start_lease_token: null });
  }));

  // What was decided under one setting is not posted under another: an opener waiting for its turn, or already being written, is held to
  // the mode and threshold of the moment, as it is let in, before each check and at the post.
  it.each([["observe", { groupStart: "observe" }], ["off", { groupStart: "off" }], ["a higher threshold", { groupStartAt: 0.95 }]] as const)(
    "an opener saved before the setting became %s is never posted", (_, now) => open(async () => {
      const { id, members } = await makeGroup(2);
      await said(id, members[0]!.id, "新炉子到了。", 7);
      says({ [members[1]!.name]: 0.9 });
      // Waiting for its turn (as a restart finds it).
      expect(await decideGroupStart(deps(), (await leaseQuietGroup(deps()))!)).toEqual({ opener: members[1]!.id });
      expect((await row(id)).waiting).toEqual([members[1]!.id]);
      await with_(now, async () => {
        expect(await app.friends.tick()).toBe(0);
      });
      expect((await row(id)).waiting).toEqual([]);
      // Already being written.
      await db.query("update agent_groups set start_backoff = 0, start_due_at = now() - interval '7 hours' where conversation_id = $1", [id]);
      expect(await app.friends.tick()).toBe(1);
      const calls = gateway.calls.length;
      // (No reply is scripted: none may be asked for.)
      await with_(now, async () => {
        expect(await app.agentWorker.runOnce()).toBe(true);
        await app.friends.idle();
      });
      expect(gateway.calls.length).toBe(calls);
      expect(await posts(id)).toHaveLength(1);
      expect((await row(id)).waiting).toEqual([]);
    }));

  // Its own notes are what it may talk about here, never what it may send out: a search is held to them as any visitor's reply is.
  it("an opener's search never carries words of the notes it was given", () => open(async () => {
    const { id, members } = await makeGroup(2);
    await said(id, members[0]!.id, "新炉子到了。", 7);
    await db.query("insert into agent_notes (agent_id, text, vault, origin) values ($1, '我家楼下新开的面包店叫麦香坊', false, 'review')", [members[1]!.id]);
    says({ [members[1]!.name]: 0.9 });
    expect(await app.friends.tick()).toBe(1);
    const called = searches, stopped = refused;
    gateway.callTools([{ name: "search_web", input: { query: "面包店叫麦香坊 营业时间" } }]).reply("你们喜欢吃面包吗？");
    expect(await app.agentWorker.runOnce()).toBe(true);
    await app.friends.idle();
    expect([refused - stopped, searches - called]).toEqual([1, 0]);
  }));

  it("a friend brought into the group can be told something new as well, and their words stop it", () => open(async () => {
    const { id, owner, members } = await makeGroup(2);
    const guest = await signUp(app, `guest${++n}`);
    await befriend(app, owner, guest);
    expect((await api(app, owner, "POST", `/api/conversations/${id}/members`, { principalId: guest.id })).status).toBe(201);
    await said(id, guest.id, "改天再聊。", 30);
    says({ [members[0]!.name]: 0.9 });
    const from = judge.calls.length;
    expect(await app.friends.tick()).toBe(1);
    expect(asked(from)[0]!.state).toContain("（真人）：改天再聊。");
    await say(guest, id, "我在。");
    expect((await db.query("select 1 from agent_runs where conversation_id = $1 and status = 'queued'", [id])).rowCount).toBe(0);
    expect(await posts(id)).toHaveLength(2);
  }));
});
