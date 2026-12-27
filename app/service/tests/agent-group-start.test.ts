import { describe, expect, it, vi } from "vitest";
import { decideGroupStart, leaseQuietGroup } from "../src/agents/friends/group-start.ts";
import { PERSON_ASKED, QUIET_ASKED, WAITS_FOR } from "../src/agents/friends/group-start-facts.ts";
import { reserveFriendCalls } from "../src/agents/friends/judge.ts";
import { createFriendsWorker } from "../src/agents/friends/worker.ts";
import { siteDay } from "../src/accounts/store.ts";
import { JudgeError } from "../src/judge/client.ts";
import { OPTIONAL_SHARE } from "../src/judge/day.ts";
import { settled } from "../src/memory/stats.ts";
import { hermetic } from "./errands-b-config.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { paidReply } from "./helpers/metering.ts";
import { scriptedGateway } from "./helpers/models.ts";

/**
 * A quiet group (docs/design/2026-12-12-one-kind-of-group.md, Last slices §3): one of its Agents brings something up. Every opener is
 * followed to the post, through the keeper that makes every other turn of the group: the list alone would not show one that the Agent's
 * own checks refuse, or what the model was given to talk about. The friends' other judgements are closed here, so the calls counted are
 * this question's. The table itself is tests/group-start-facts.test.ts's; the mode and the threshold are the shipped ones.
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
/** Words already judged, `hours` ago: the group has been quiet since. `calls`: the Agent picked with an @. */
async function said(id: string, sender: string, text: string, hours: number, calls?: string) {
  await db.query(
    `with c as (update conversations set seq = seq + 1 where id = $1 returning seq),
          g as (update agent_groups set judged_seq = c.seq from c where conversation_id = $1)
     insert into messages (conversation_id, seq, sender_id, kind, body, mentions)
     select $1, c.seq, $2, 'text', jsonb_build_object('text', $3::text), $4::jsonb from c`,
    [id, sender, text, calls ? JSON.stringify([{ id: calls, start: 0, length: 1 }]) : null],
  );
  await age(id, hours);
}
/** The group as it is `hours` after its latest words (its making, when there are none), and nobody has looked at it since. */
async function age(id: string, hours: number) {
  await db.query("update messages set created_at = now() - make_interval(hours => $2) where conversation_id = $1", [id, hours]);
  await db.query("update conversations set created_at = now() - make_interval(hours => $2) where id = $1", [id, hours]);
  await quiet(id, hours);
}
/** The last look, or the last words, that many hours ago. */
const quiet = (id: string, hours: number) => db.query("update agent_groups set start_due_at = now() - make_interval(hours => $2) where conversation_id = $1", [id, hours]);
const asked = (from: number) => judge.calls.slice(from).filter((c) => c.questions.some((q) => q.key === QUIET_ASKED.key));
const posts = async (id: string) => (await db.query<{ sender_id: string; text: string }>(
  "select sender_id, body ->> 'text' as text from messages where conversation_id = $1 and kind = 'text' order by seq", [id],
)).rows;
/** What the latest words say. Everything else a line leads to hears nothing to answer. */
const says = ({ quiet = 0, person = 0, agent = 0 } = {}) => judge.answer((_, questions) => questions.some((q) => q.key === QUIET_ASKED.key)
  ? { [QUIET_ASKED.key]: quiet, [PERSON_ASKED.key]: person, [WAITS_FOR.key]: { one_person: 0, one_agent: agent, everybody: 0, no_question: 1 - agent } }
  : { closing: 0, hush: 0, "addressed_*": 0, "adds_*": 0, "reveals_*": 0 });
const say = async (who: Actor, id: string, text: string) => {
  expect((await api(app, who, "POST", `/api/conversations/${id}/messages`, { text, clientTxn: `quiet${++n}` })).status).toBe(201);
  await app.friends.idle();
};

describe("set to observe", () => {
  const observing = (work: () => Promise<void>) => with_({ groupStart: "observe" }, work);

  it("asks once a day has passed, counts what it would have done without a word of it, posts nothing and waits longer each time", () => observing(async () => {
    const { id, members } = await makeGroup();
    await said(id, members[0]!.id, "新炉子到了。", 5);
    says();
    const from = judge.calls.length, at = observed.length;
    expect(await app.friends.tick()).toBe(0);
    // Less than a day and no Agent named: a look that asks nothing, counts nothing and makes nobody wait longer.
    await age(id, 7);
    expect(await app.friends.tick()).toBe(0);
    expect(asked(from)).toHaveLength(0);
    expect(observed).toHaveLength(at);
    expect(await row(id)).toMatchObject({ start_backoff: 0, start_lease_token: null });
    await age(id, 25);
    expect(await app.friends.tick()).toBe(0);
    expect(asked(from)).toHaveLength(1);
    expect(await row(id)).toMatchObject({ waiting: [], start_backoff: 1, start_lease_token: null });
    const line = observed[at]!;
    expect(Object.keys(line).sort()).toEqual(["level", "time", "pid", "hostname", "msg", "metric", "candidates", "step", "would_open"].sort());
    expect(line).toMatchObject({ candidates: 2, step: 100, would_open: true, msg: "an Agent might have brought something up" });
    await settled();
    expect((await db.query("select n::int from memory_stats where name = 'group_start_p100'")).rows).toEqual([{ n: 1 }]);
    // Nothing was posted, so nothing waits for an answer: the next look finds the same, and only the looks come further apart.
    await quiet(id, 11);
    await app.friends.tick();
    expect(asked(from)).toHaveLength(1);
    await age(id, 38);
    await app.friends.tick();
    expect(asked(from)).toHaveLength(2);
    expect(observed.at(-1)).toMatchObject({ step: 100, would_open: true });
    expect(await row(id)).toMatchObject({ waiting: [], start_backoff: 2 });
    expect((await db.query("select 1 from agent_runs where conversation_id = $1 and status <> 'cancelled'", [id])).rowCount).toBe(0);
  }));

  // The optional question: nobody's line asks it. It takes nothing from what any owner's Agents need to answer, only a unit of the
  // site's optional share (judge/day.ts `reserveOptional`), and gives it back when its request never went out.
  it("spends nothing of an owner's own allowance, only the optional share of the site's day, and a unit never sent goes back", () => observing(async () => {
    const { id, owner, members } = await makeGroup();
    await said(id, members[0]!.id, "新炉子到了。", 30);
    says();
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
      expect(spy.mock.calls.filter(([, questions]) => questions.some((q) => q.key === QUIET_ASKED.key)).map((call) => call[4])).toEqual([true]);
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
  }));

  it("switched off, or with groups off, takes no lease and asks nothing", async () => {
    const { id, members } = await makeGroup();
    await said(id, members[0]!.id, "新炉子到了。", 100);
    says();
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

describe("as shipped", () => {
  it("after a day the longest silent opens, is told only its own life in this room, and an answer begins the waits afresh", async () => {
    const { id, owner, members } = await makeGroup();
    const [x, z, y] = members as [typeof members[0], typeof members[0], typeof members[0]];
    await said(id, z!.id, "我先去看看烤箱。", 31);
    await said(id, x!.id, "新炉子到了。", 30);
    // What may be said here, and everything that may not: the vault, notes about the owner, hearsay and another room.
    await db.query("insert into agent_notes (agent_id, text, vault, origin) values ($1, 'OPEN_OWN_NOTE', false, 'review'), ($1, 'VAULT_OWN_NOTE', true, 'review')", [y!.id]);
    await db.query("insert into owner_notes (owner_id, text, vault, origin) values ($1, 'ABOUT_OWNER_NOTE', false, 'review')", [owner.id]);
    const elsewhere = (await api(app, owner, "POST", "/api/conversations", { title: "ANOTHER_ROOM", memberIds: [], agentIds: [y!.id, z!.id] })).json.id as string;
    await db.query("update agent_groups set start_due_at = null where conversation_id = $1", [elsewhere]);
    says();
    const from = judge.calls.length;
    expect(await app.friends.tick()).toBe(1);
    expect(asked(from)).toHaveLength(1);
    // The judge is shown who is here and what was said: no card, no persona, no note, and not how long ago it was.
    const [call] = asked(from);
    const people = (await db.query<{ name: string }>("select display_name as name from principals where id = $1", [owner.id])).rows;
    expect(JSON.parse(call!.state)).toEqual({
      room: [...members.map((m) => ({ name: m.name, kind: "Agent" })), ...people.map((o) => ({ name: o.name, kind: "person" }))],
      earlier: [{ who: z!.name, kind: "Agent", text: "我先去看看烤箱。" }],
      latest: { who: x!.name, kind: "Agent", text: "新炉子到了。" },
    });
    expect(call!.questions.map((q) => q.key)).toEqual([QUIET_ASKED.key, PERSON_ASKED.key]);
    const run = (await db.query("select id, agent_id, triggered_by, lane, group_cause from agent_runs where conversation_id = $1 and status = 'queued'", [id])).rows[0]!;
    expect(run).toMatchObject({ agent_id: y!.id, triggered_by: "notice", lane: "proactive", group_cause: { writer: "notice", why: "start", p: 1 } });
    expect((await row(id)).start_backoff).toBe(1);
    // A running site's answers can be read afterwards as an observing one's can.
    await settled();
    expect((await db.query("select n::int from memory_stats where name = 'group_start_p100'")).rows).toEqual([{ n: 1 }]);
    gateway.reply("我昨天学会了揉面，你们呢？");
    expect(await app.agentWorker.runOnce()).toBe(true);
    await app.friends.idle();
    expect((await posts(id)).at(-1)).toEqual({ sender_id: y!.id, text: "我昨天学会了揉面，你们呢？" });
    const given = gateway.calls.at(-1)!;
    const system = JSON.stringify(given.system), chat = JSON.stringify(given.messages);
    expect(system.includes("OPEN_OWN_NOTE") && system.includes("安静了约 30 小时") && system.includes("下午茶")).toBe(true);
    expect(/VAULT_OWN_NOTE|ABOUT_OWNER_NOTE|ANOTHER_ROOM/.test(system + chat)).toBe(false);
    expect(chat.includes("新炉子到了。")).toBe(true);
    // It answers no line, so it is not told that what the others said has been read (friends/said-before.ts).
    expect(chat.includes("轮到你说了")).toBe(false);
    // The owner can see which note went out with it, as for any conversation with others.
    expect((await db.query("select jsonb_array_length(shown_notes)::int as n from agent_runs where id = $1", [run.id])).rows).toEqual([{ n: 1 }]);
    // Nobody took it up: the next look waits twice as long as this one did. Somebody answering ends that.
    expect(await row(id)).toMatchObject({ waiting: [], start_backoff: 1 });
    await say(owner, id, "我也想学。");
    expect((await row(id)).start_backoff).toBe(0);
  });

  // What a person in the group sees when nobody answers: another subject two days later, the next four days after that. Not one a day.
  it("openers nobody takes up come ever more seldom, each from somebody else, and words from anybody begin again at a day", async () => {
    const { id, owner, members } = await makeGroup();
    await said(id, members[0]!.id, "新炉子到了。", 25);
    says();
    const opened = async (text: string) => {
      const before = (await posts(id)).length;
      if (await app.friends.tick() === 0) return null;
      gateway.reply(text);
      expect(await app.agentWorker.runOnce()).toBe(true);
      await app.friends.idle();
      const now = await posts(id);
      expect(now).toHaveLength(before + 1);
      return members.findIndex((m) => m.id === now.at(-1)!.sender_id);
    };
    const from = judge.calls.length;
    expect(await opened("你们喜欢吃面包吗？")).toBe(1);
    // The days after, as the looks come: no opener, and not a question to the model either.
    for (const hours of [13, 25, 37, 47]) {
      await age(id, hours);
      expect(await opened(""), `${hours}`).toBeNull();
    }
    expect(asked(from)).toHaveLength(1);
    await age(id, 49);
    expect(await opened("最近有什么好看的？")).toBe(2);
    for (const hours of [25, 49, 73, 95]) {
      await age(id, hours);
      expect(await opened(""), `${hours}`).toBeNull();
    }
    await age(id, 97);
    expect(await opened("我学会了一道新菜。")).toBe(0);
    expect(asked(from)).toHaveLength(3);
    await say(owner, id, "这几天太忙了。");
    await age(id, 23);
    expect(await opened("")).toBeNull();
    await age(id, 25);
    expect(await opened("忙完了吗？")).toBe(1);
  }, 60_000);

  // Weeks of looks on an observing site left `start_backoff` at ten here, and not one word in the group.
  it("looks that never came to a post make no group wait: what was only observed is no opener nobody took up", async () => {
    const { id, members } = await makeGroup();
    await said(id, members[0]!.id, "新炉子到了。", 73);
    await db.query("update agent_groups set start_backoff = 10 where conversation_id = $1", [id]);
    says();
    expect(await app.friends.tick()).toBe(1);
    expect((await row(id)).waiting).toEqual([members[1]!.id]);
    // Nor is an opener with nothing to say one: nobody saw it.
    gateway.reply("NO_REPLY");
    expect(await app.agentWorker.runOnce()).toBe(true);
    await app.friends.idle();
    await quiet(id, 73);
    expect(await app.friends.tick()).toBe(1);
    // One in two halves is one: the next comes after two days, not four.
    gateway.reply("你们喜欢吃面包吗？");
    expect(await app.agentWorker.runOnce()).toBe(true);
    await app.friends.idle();
    const { rows: [run] } = await db.query<{ client_txn: string; sender_id: string }>("select client_txn, sender_id from messages where conversation_id = $1 order by seq desc limit 1", [id]);
    const { rows: [half] } = await db.query<{ id: string }>(
      `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, triggered_by, call_seqs, agent_group_revision, group_cause, follow_up_of)
       select purpose, conversation_id, agent_id, owner_id, status, lane, triggered_by, call_seqs, agent_group_revision, group_cause, id from agent_runs where id = $1 returning id`, [run!.client_txn]);
    await said(id, run!.sender_id, "我找到一家。", 73);
    await db.query("update messages set client_txn = $2 where conversation_id = $1 and seq = (select seq from conversations where id = $1)", [id, half!.id]);
    expect(await app.friends.tick()).toBe(1);
  });

  it("a group where nobody has written yet: after a day somebody begins, and nobody is asked whether to", async () => {
    const { id, members } = await makeGroup(2);
    await age(id, 23);
    says();
    const from = judge.calls.length;
    expect(await app.friends.tick()).toBe(0);
    await age(id, 25);
    expect(await app.friends.tick()).toBe(1);
    expect((await row(id)).waiting).toEqual([members[0]!.id]);
    expect(judge.calls).toHaveLength(from);
  });

  it("an Agent the last line asks something answers within the day, and once: when nothing comes of it the next words are somebody else's", async () => {
    const { id, owner, members } = await makeGroup();
    const [x, y] = members;
    await said(id, x!.id, "早。", 8);
    await said(id, owner.id, `${y!.name} 你上次说的那家店在哪？`, 7);
    const from = judge.calls.length;
    // An outage within the day is no try: the same look comes again after the same wait.
    judge.answer(() => new Error("down"));
    expect(await app.friends.tick()).toBe(0);
    expect((await row(id)).start_backoff).toBe(0);
    says({ agent: 0.95 });
    await quiet(id, 7);
    expect(await app.friends.tick()).toBe(1);
    expect(asked(from).at(-1)!.questions.map((q) => q.key)).toEqual([QUIET_ASKED.key, PERSON_ASKED.key, WAITS_FOR.key]);
    expect((await row(id)).waiting).toEqual([y!.id]);
    gateway.empty();
    expect(await app.agentWorker.runOnce()).toBe(true);
    await app.friends.idle();
    expect(await posts(id)).toHaveLength(2);
    expect(await row(id)).toMatchObject({ waiting: [], turn_at: null, start_backoff: 1 });
    await age(id, 23);
    expect(await app.friends.tick()).toBe(0);
    expect(asked(from)).toHaveLength(2);
    await age(id, 25);
    expect(await app.friends.tick()).toBe(1);
    expect((await row(id)).waiting).toEqual([members[2]!.id]);
    // An opener is given a way to say nothing, and then nothing is posted and nobody is told.
    gateway.reply("NO_REPLY");
    expect(await app.agentWorker.runOnce()).toBe(true);
    await app.friends.idle();
    expect(await posts(id)).toHaveLength(2);
    expect((await db.query("select 1 from messages where conversation_id = $1 and body ->> 'event' = 'group_line_withheld'", [id])).rowCount).toBe(0);
  });

  it("a request for quiet, a failure and half an answer open nothing; a person's unanswered question holds the room three days", async () => {
    const { id, members } = await makeGroup();
    await said(id, members[0]!.id, "小周，后来怎么样了？", 25);
    const from = judge.calls.length;
    // One step sure of too little is enough to leave the room alone.
    says({ quiet: 0.5 });
    expect(await app.friends.tick()).toBe(0);
    expect((await row(id)).start_backoff).toBe(1);
    await age(id, 49);
    judge.answer(() => new Error("down"));
    expect(await app.friends.tick()).toBe(0);
    await db.query("update agent_groups set start_backoff = 0 where conversation_id = $1", [id]);
    await age(id, 49);
    judge.answer(() => ({ [QUIET_ASKED.key]: 0 }));
    expect(await app.friends.tick()).toBe(0);
    await db.query("update agent_groups set start_backoff = 1 where conversation_id = $1", [id]);
    await age(id, 71);
    says({ person: 0.98 });
    expect(await app.friends.tick()).toBe(0);
    expect(asked(from)).toHaveLength(4);
    expect((await row(id)).waiting).toEqual([]);
    await age(id, 97);
    expect(await app.friends.tick()).toBe(1);
  });

  it("after somebody asked for quiet the group is not due at all until a person writes again", async () => {
    const { id, owner } = await makeGroup();
    judge.answer(() => ({ hush: 1, closing: 1, "addressed_*": 1, "adds_*": 1 }));
    await say(owner, id, "都先别说话了。");
    expect((await row(id)).start_due_at).toBeNull();
    says();
    const from = judge.calls.length;
    expect(await app.friends.tick()).toBe(0);
    expect(asked(from)).toEqual([]);
    await say(owner, id, "好了，我回来了。");
    expect((await row(id)).start_due_at).not.toBeNull();
  });

  it.each(["message", "pull", "halt"])("a %s after the lease leaves no opener, whatever the answer says", async (what) => {
    const { id, owner, members } = await makeGroup();
    await said(id, members[0]!.id, "新炉子到了。", 30);
    const lease = await leaseQuietGroup(deps());
    expect(lease).toMatchObject({ conversationId: id, line: { sender: members[0]!.id, human: false, text: "新炉子到了。", mentions: null, wrote: null }, tried: 0 });
    expect(await leaseQuietGroup(deps())).toBeNull();
    says();
    if (what === "message") await say(owner, id, "我回来了");
    else if (what === "halt") expect((await api(app, owner, "POST", `/api/conversations/${id}/agents/halt`)).status).toBe(200);
    else {
      const late = await mustCreateAgent(app, owner, { handle: `still${++n}z`, proactive: true, model: { source: "site", id: "fast" } });
      expect((await api(app, owner, "POST", `/api/agent-groups/${id}/members`, { memberIds: [late.id] })).status).toBe(200);
    }
    expect(await decideGroupStart(deps(), lease!)).toEqual({ nobody: "moved" });
    expect((await row(id)).waiting).toEqual([]);
    // (Halted, it is due for no other look until a person writes.)
    expect((await row(id)).start_due_at === null).toBe(what === "halt");
  });

  it("two workers take one group once", async () => {
    const { id, members } = await makeGroup();
    await said(id, members[0]!.id, "新炉子到了。", 30);
    says();
    const from = judge.calls.length;
    const other = createFriendsWorker({ db, config: app.deps.config, judge, log: app.log, conversations: app.deps.conversations, announce: () => {}, background: false });
    const queued = await Promise.all([app.friends.tick(), other.tick()]);
    expect(queued.reduce((a, b) => a + b, 0)).toBe(1);
    expect(asked(from)).toHaveLength(1);
  });

  it("who is not looked at or offered: a closed, fused or busy group, one Agent alone, a switch that is off, a stopped Agent and a spent owner", async () => {
    const from = judge.calls.length;
    says();
    const due = async (size = 3, proactive = true) => {
      const g = await makeGroup(size, proactive);
      await said(g.id, g.members[0]!.id, "1", 30);
      return g;
    };
    const closed = await due(), fused = await due(), busy = await due(), alone = await due(2), off = await due(3, false), stopped = await due(2), spent = await due();
    await db.query("update conversations set closed_at = now() where id = $1", [closed.id]);
    await db.query("update agent_groups set fused = true where conversation_id = $1", [fused.id]);
    await db.query("insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane) values ('reply', $1, $2, $3, 'running', 'proactive')", [busy.id, busy.members[0]!.id, busy.owner.id]);
    expect((await api(app, alone.owner, "DELETE", `/api/agent-groups/${alone.id}/members/${alone.members[1]!.id}`)).status).toBe(200);
    await quiet(alone.id, 30);
    expect((await api(app, stopped.owner, "PUT", `/api/agent-groups/${stopped.id}/members/${stopped.members[1]!.id}/pause`, { paused: true })).status).toBe(200);
    const paid = await paidReply(db, { agentId: spent.members[0]!.id, ownerId: spent.owner.id, conversationId: spent.id, lane: "proactive", micro: 150_000_000n });
    await db.query("update agent_runs set agent_group_revision = 1 where id = $1", [paid]);
    for (let i = 0; i < 8; i++) expect(await app.friends.tick()).toBe(0);
    expect(asked(from)).toEqual([]);
    expect(await row(off.id)).toMatchObject({ start_backoff: 0, start_lease_token: null });
  });

  // What was decided under one setting is not posted under another: an opener waiting for its turn, or already being written, is held to
  // the mode and threshold of the moment, as it is let in, before each check and at the post.
  it.each([["observe", { groupStart: "observe" }], ["off", { groupStart: "off" }], ["a higher threshold", { groupStartAt: 0.95 }]] as const)(
    "an opener saved before the setting became %s is never posted", async (_, now) => {
      const { id, members } = await makeGroup(2);
      await said(id, members[0]!.id, "新炉子到了。", 30);
      says({ quiet: 0.1 });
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
    });

  // Its own notes are what it may talk about here, never what it may send out: a search is held to them as any visitor's reply is.
  it("an opener's search never carries words of the notes it was given", async () => {
    const { id, members } = await makeGroup(2);
    await said(id, members[0]!.id, "新炉子到了。", 30);
    await db.query("insert into agent_notes (agent_id, text, vault, origin) values ($1, '我家楼下新开的面包店叫麦香坊', false, 'review')", [members[1]!.id]);
    says();
    expect(await app.friends.tick()).toBe(1);
    const called = searches, stopped = refused;
    gateway.callTools([{ name: "search_web", input: { query: "面包店叫麦香坊 营业时间" } }]).reply("你们喜欢吃面包吗？");
    expect(await app.agentWorker.runOnce()).toBe(true);
    await app.friends.idle();
    expect([refused - stopped, searches - called]).toEqual([1, 0]);
  });

  it("a friend brought into the group can be told something new as well, and their words stop it", async () => {
    const { id, owner } = await makeGroup(2);
    const guest = await signUp(app, `guest${++n}`);
    await befriend(app, owner, guest);
    expect((await api(app, owner, "POST", `/api/conversations/${id}/members`, { principalId: guest.id })).status).toBe(201);
    await said(id, guest.id, "改天再聊。", 30);
    says();
    const from = judge.calls.length;
    expect(await app.friends.tick()).toBe(1);
    expect(JSON.parse(asked(from)[0]!.state).latest).toMatchObject({ kind: "person", text: "改天再聊。" });
    await say(guest, id, "我在。");
    expect((await db.query("select 1 from agent_runs where conversation_id = $1 and status = 'queued'", [id])).rowCount).toBe(0);
    expect(await posts(id)).toHaveLength(2);
  });
});

/**
 * A question nobody answered, taken up hours later, is still that person's question: whoever could not have answered it then does not now,
 * the answer is written from what that person can see, and it is paid as an answer to them.
 */
describe("a question taken up hours later", () => {
  async function withGuest() {
    const g = await makeGroup();
    const guest = await signUp(app, `guest${++n}`);
    await befriend(app, g.owner, guest);
    await said(g.id, g.owner.id, "EARLIER-LINE 只有早来的人看得到", 40);
    expect((await api(app, g.owner, "POST", `/api/conversations/${g.id}/members`, { principalId: guest.id })).status).toBe(201);
    return { ...g, guest };
  }
  const run = async (id: string) => (await db.query<{ agent_id: string; lane: string; triggered_by: string; group_cause: Record<string, unknown> }>(
    "select agent_id, lane, triggered_by, group_cause from agent_runs where conversation_id = $1 order by created_at desc limit 1", [id])).rows[0]!;
  const answer = async () => {
    gateway.reply("我来说。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    await app.friends.idle();
    return JSON.stringify([gateway.calls.at(-1)!.system, gateway.calls.at(-1)!.messages]);
  };

  it("a newcomer's is answered from what the newcomer can see, and so is whatever is brought up on top of it", async () => {
    const { id, guest, members } = await withGuest();
    await said(id, guest.id, `${members[1]!.name}，LATER-QUESTION 之前定了什么？`, 7);
    says({ agent: 0.95 });
    expect(await app.friends.tick()).toBe(1);
    const seq = Number((await db.query("select max(seq) as seq from messages where conversation_id = $1 and kind = 'text'", [id])).rows[0]!.seq);
    expect(await run(id)).toMatchObject({ agent_id: members[1]!.id, triggered_by: "human", group_cause: { seq, writer: "person", why: "addressed", asked: [seq] } });
    let given = await answer();
    expect([given.includes("LATER-QUESTION"), given.includes("EARLIER-LINE")]).toEqual([true, false]);
    expect((await row(id)).start_backoff).toBe(0);
    // Nobody could tell whom it asked, and a day has passed: what an Agent brings up stands under the newcomer's question all the same.
    await said(id, guest.id, "LAST-QUESTION 那到底定了什么？", 25);
    says();
    expect(await app.friends.tick()).toBe(1);
    expect((await run(id)).group_cause).toMatchObject({ writer: "notice", why: "start" });
    given = await answer();
    expect([given.includes("LAST-QUESTION"), given.includes("EARLIER-LINE")]).toEqual([true, false]);
  });

  it("a guest's call of an Agent only its owner may call stays unanswered, and so does a line across a block", async () => {
    const { id, guest, owner, members } = await withGuest();
    const [x, y] = members;
    await db.query("update agents set group_mentions = 'owner' where principal_id = $1", [x!.id]);
    await said(id, guest.id, `@${x!.name} 你来说说？`, 7, x!.id);
    says({ agent: 1 });
    const from = judge.calls.length;
    expect(await app.friends.tick()).toBe(0);
    expect(asked(from)).toEqual([]);
    // Nor a day later as the one silent longest: under the guest's line its words would be the answer.
    await age(id, 25);
    expect(await app.friends.tick()).toBe(1);
    expect((await run(id)).agent_id).toBe(y!.id);
    await answer();
    // Its owner's call is taken up.
    await said(id, owner.id, `@${x!.name} 你来说说？`, 7, x!.id);
    await db.query("update agent_groups set start_backoff = 0 where conversation_id = $1", [id]);
    expect(await app.friends.tick()).toBe(1);
    expect(await run(id)).toMatchObject({ agent_id: x!.id, group_cause: { why: "called" } });
    await answer();
    await said(id, guest.id, `${y!.name}，你呢？`, 30);
    expect((await api(app, owner, "PUT", `/api/blocks/${guest.id}`)).status).toBe(200);
    const before = judge.calls.length;
    expect(await app.friends.tick()).toBe(0);
    expect(asked(before)).toEqual([]);
  });

  // Whom the line calls is settled first, out of everybody here. The other name in it is what it is about, not whom it asks.
  it("a question to an Agent that cannot answer it is answered by no other Agent its words name", async () => {
    const { id, guest, owner, members } = await withGuest();
    const [x, y] = members;
    const called = await mustCreateAgent(app, guest, { name: "来客", handle: `still${++n}z`, proactive: true, model: { source: "site", id: "fast" } });
    const pair = await api(app, owner, "POST", "/api/agent-friends", { agentId: x!.id, with: called.id });
    expect(pair.status).toBe(201);
    await db.query("update agent_friendships set turn_agent = null, turn_kind = null, turn_at = null, turn_key = null where id = $1", [pair.json.id]);
    const words = `${y!.name}上次推荐的那家店怎么样？`;
    const call = () => said(id, owner.id, `@来客 ${words}`, 7, called.id as string);
    const unanswered = async () => {
      const from = judge.calls.length;
      expect(await app.friends.tick()).toBe(0);
      expect(asked(from)).toEqual([]);
      expect(await row(id)).toMatchObject({ waiting: [], start_backoff: 0 });
    };
    says({ agent: 1 });
    // It came in after the line.
    await said(id, owner.id, `@${called.handle as string} ${words}`, 7);
    expect((await api(app, owner, "POST", `/api/agent-groups/${id}/members`, { memberIds: [called.id] })).status).toBe(200);
    await quiet(id, 7);
    await unanswered();
    // Its owner has paused it here.
    const pause = async (paused: boolean) => expect((await api(app, guest, "PUT", `/api/agent-groups/${id}/members/${called.id as string}/pause`, { paused })).status).toBe(200);
    await call();
    await pause(true);
    await unanswered();
    await pause(false);
    // Only its owner may call it.
    const callable = (by: string) => db.query("update agents set group_mentions = $2 where principal_id = $1", [called.id, by]);
    await callable("owner");
    await call();
    await unanswered();
    await callable("members");
    // It can answer now, and does.
    await quiet(id, 7);
    expect(await app.friends.tick()).toBe(1);
    expect(await run(id)).toMatchObject({ agent_id: called.id, group_cause: { why: "called" } });
    await answer();
    // Its owner's share of the day is spent.
    const paid = await paidReply(db, { agentId: called.id as string, ownerId: guest.id, conversationId: id, lane: "proactive", micro: 150_000_000n });
    await db.query("update agent_runs set agent_group_revision = 1 where id = $1", [paid]);
    await call();
    await unanswered();
  });

  const lastSeq = async (id: string) => Number((await db.query("select max(seq) as seq from messages where conversation_id = $1 and kind = 'text'", [id])).rows[0]!.seq);
  const recall = async (who: Actor, id: string) => expect((await api(app, who, "POST", `/api/conversations/${id}/messages/${await lastSeq(id)}/recall`, {})).status).toBe(200);

  it("a question taken back is answered by nobody, and the quiet goes on from the last line that still stands", async () => {
    const { id, owner, members } = await makeGroup();
    const [x, y] = members;
    await said(id, x!.id, "早。", 8);
    await said(id, owner.id, `${y!.name}，TAKEN-BACK 那家店在哪？`, 0);
    await recall(owner, id);
    await age(id, 7);
    // How long it has been quiet still counts from whoever last wrote, and that was not a day ago.
    await db.query("update messages set created_at = now() - interval '30 hours' where conversation_id = $1 and sender_id = $2", [id, x!.id]);
    says({ agent: 1 });
    const from = judge.calls.length;
    expect(await app.friends.tick()).toBe(0);
    expect(asked(from)).toEqual([]);
    // A day after, somebody brings something up, as after any other line: never whoever's words stand last.
    await age(id, 25);
    says();
    expect(await app.friends.tick()).toBe(1);
    expect(await run(id)).toMatchObject({ agent_id: y!.id, group_cause: { why: "start" } });
    expect(asked(from)).toHaveLength(1);
    expect(asked(from)[0]!.state).not.toContain("TAKEN-BACK");
    await answer();
    // What was taken back stands between nobody and the question before it.
    await said(id, owner.id, `${y!.name}，那家店在哪？`, 0);
    const seq = await lastSeq(id);
    await said(id, owner.id, "算了。", 0);
    await recall(owner, id);
    await age(id, 7);
    await db.query("update agent_groups set start_backoff = 0 where conversation_id = $1", [id]);
    says({ agent: 1 });
    expect(await app.friends.tick()).toBe(1);
    expect(await run(id)).toMatchObject({ agent_id: y!.id, group_cause: { seq, why: "addressed" } });
  });

  it("a question taken back while the group is looked at gives nobody a place", async () => {
    const { id, owner, members } = await makeGroup();
    await said(id, owner.id, `${members[1]!.name}，那家店在哪？`, 0);
    await quiet(id, 7);
    says({ agent: 1 });
    const lease = (await leaseQuietGroup(deps()))!;
    const original = judge.ask;
    judge.ask = async (...call) => {
      await recall(owner, id);
      return original.apply(judge, call);
    };
    try {
      expect(await decideGroupStart(deps(), lease)).toEqual({ nobody: "moved" });
    } finally {
      judge.ask = original;
    }
    expect(await row(id)).toMatchObject({ waiting: [], start_backoff: 0, start_lease_token: null });
  });

  it("the owner's own is paid as the owner's, whatever is left of the friends' share, and whether or not that Agent takes part by itself", async () => {
    const { id, guest, owner, members } = await withGuest();
    const y = members[1]!;
    const paid = await paidReply(db, { agentId: members[0]!.id, ownerId: owner.id, conversationId: id, lane: "proactive", micro: 150_000_000n });
    await db.query("update agent_runs set agent_group_revision = 1 where id = $1", [paid]);
    await db.query("update agents set proactive = false where principal_id = $1", [y.id]);
    await said(id, guest.id, `${y.name}，那家店在哪？`, 7);
    says({ agent: 0.95 });
    const from = judge.calls.length;
    expect(await app.friends.tick()).toBe(0);
    expect(asked(from)).toEqual([]);
    await said(id, owner.id, `${y.name}，那家店在哪？`, 7);
    expect(await app.friends.tick()).toBe(1);
    await answer();
    expect((await posts(id)).at(-1)).toEqual({ sender_id: y.id, text: "我来说。" });
    expect(await run(id)).toMatchObject({ agent_id: y.id, lane: "own" });
    // It answers, and brings nothing up by itself: with the share spent nobody here does.
    await said(id, owner.id, `${y.name}，晚安。`, 25);
    says({ agent: 0.05 });
    expect(await app.friends.tick()).toBe(0);
  });
});
