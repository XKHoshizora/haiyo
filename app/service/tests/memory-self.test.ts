import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eraseDue } from "../src/accounts/erase.ts";
import { DELETION_GRACE_DAYS } from "../src/accounts/withdraw.ts";
import { fsBlobStore } from "../src/attachments/blob.ts";
import { dueSelf, readSelf, type SelfLine } from "../src/memory/self.ts";
import { against, sentenceQuestions } from "../src/memory/self-questions.ts";
import { runSelfJob, selfJob, weighed, type Material } from "../src/memory/self-writer.ts";
import { settled } from "../src/memory/stats.ts";
import { sweepMemoryChanges } from "../src/memory/sweep.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge, type ScriptedAnswers } from "./helpers/judge.ts";
import { FAST, flagHelpers, JUDGE, textOf } from "./helpers/memory-flags.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { seedSocial, seedSocialAgents, SOCIAL_ON } from "./helpers/social.ts";
import { closeAllSockets } from "./helpers/ws.ts";

/**
 * 自述 (docs/design/2026-12-16-agent-in-its-own-words.md; src/memory/self.ts, self-writer.ts): a few sentences an Agent writes about itself,
 * at most once in six days, two small changes at a time, each resting on its own words, its doings or one of its notes; for its owner
 * alone, who can change and undo it; gone when what it rests on is. Who else is never given it: tests/self-places.test.ts.
 */
const gateway = scriptedGateway();
const judge = scriptedJudge();
const { app, db, clock } = useApp({ env: SITE_ENV, models: gateway, judge, agentWorker: false, memory: true, config: { judge: JUDGE, ...SOCIAL_ON } });
const { memory } = flagHelpers({ app, db, clock, gateway });
const learn = () => app.deps.config.memory.learn;
const PERSONA = "你叫小满，说话慢，喜欢植物。";
/** What marks the writing's call among the recorded ones. */
const MARK = "你有一段「自述」";
const FINE: ScriptedAnswers = { supported: 0.95, own: 0.95, carries: 0.95, ended: 0.95, feigned: 0.05, praise: 0.05, against: 0.05, "same*": 0.05 };

let first = 0;
beforeEach(async () => {
  clock.reset();
  first = gateway.calls.length;
  judge.calls.splice(0);
  judge.answer(() => FINE);
  await db.query("delete from memory_stats");
  learn().digest = "off";
  learn().self = "on";
  learn().selfTesters = [];
});
afterEach(async () => {
  learn().digest = "testers";
  learn().self = "observe";
  await closeAllSockets();
  await memory().idle();
  expect(gateway.pending()).toBe(0);
});

const calls = () => gateway.calls.slice(first).filter((c) => c.system.includes(MARK));
const asked = () => judge.calls.map((c) => ({ ...(JSON.parse(c.state) as Record<string, any>), keys: c.questions.map((q) => q.key) }) as Record<string, any>);
async function stats(): Promise<Record<string, number>> {
  await settled();
  const { rows } = await db.query<{ name: string; n: number }>("select name, sum(n)::int as n from memory_stats where name like 'self_%' group by name order by name");
  return Object.fromEntries(rows.map((r) => [r.name, r.n]));
}

/** `sender` posted `text` in `conv`, `days` days ago (an Agent: through a run of its own, as it always does). Its message id. */
async function posted(conv: string, sender: { id: string; ownerId?: string }, text: string, days: number, errand: string | null = null): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `with run as (insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, triggered_by, errand_id)
                  select 'reply', $1::uuid, $2::uuid, $3::uuid, 'done', 'own', 'human', $6::uuid where $3::uuid is not null returning id),
          moved as (update conversations set seq = seq + 1 where id = $1 returning seq)
     insert into messages (conversation_id, seq, sender_id, kind, body, client_txn, created_at)
       select $1, moved.seq, $2, 'text', jsonb_build_object('text', $4::text), (select id::text from run), now() - $5::float8 * interval '1 day' from moved returning id::text`,
    [conv, sender.id, sender.ownerId ?? null, text, days, errand],
  );
  return rows[0]!.id;
}

interface World {
  owner: Actor;
  agent: { id: string; ownerId: string; conversationId: string };
  conv: string;
}
/** An owner and their Agent; `talked`: the owner wrote yesterday, and the Agent said it likes rain on two different days. */
async function world(name: string, over: { talked?: boolean; persona?: string } = {}): Promise<World & { rain: string[] }> {
  const owner = await signUp(app, name);
  const made = await mustCreateAgent(app, owner, { model: FAST, persona: over.persona ?? PERSONA, handle: `${name}_bot`, name: "小满" });
  const agent = { id: made.id as string, ownerId: owner.id, conversationId: made.conversationId as string };
  const w = { owner, agent, conv: agent.conversationId, rain: [] as string[] };
  if (over.talked === false) return w;
  w.rain = [await posted(w.conv, agent, "我喜欢下雨天，写东西的时候听着雨声。", 4), await posted(w.conv, agent, "下雨天最适合慢慢做事了，我一直这么觉得。", 2)];
  await posted(w.conv, owner, "嗯，我也是。", 1);
  return w;
}
const changes = (...list: object[]) => JSON.stringify({ changes: list });
const RAIN = { op: "add", text: "我喜欢下雨天，听着雨声做事。", from: ["w1", "w2"] };
const pipeline = () => ({
  db,
  config: app.deps.config,
  models: gateway,
  judge,
  log: app.log,
  inFlight: new Set<string>(),
  conversations: app.deps.conversations,
  now: clock.now,
});
const run = (w: World) => runSelfJob(pipeline(), selfJob(w.agent.id), { closing: new AbortController().signal });
/** One writing of `w`'s Agent that answers with `answer`. */
async function writes(w: World, answer: string): Promise<void> {
  gateway.reply(answer);
  await run(w);
  expect(gateway.pending()).toBe(0);
}
const url = (w: World, more = "") => `/api/agents/${w.agent.id}/self${more}`;
const page = async (w: World, who: Actor = w.owner) => (await api(app, who, "GET", url(w))).json as { lines: Array<Record<string, any>>; earlier: Array<{ at: string; lines: string[] }> };
const shownTo = async (w: World) => (await page(w)).lines.map((l) => l.text as string);
const row = async (w: World) => (await db.query<{ n: number }>("select count(*)::int as n from agent_self_lines where agent_id = $1", [w.agent.id])).rows[0]!.n;
const tried = (w: World, days: number | null) => db.query("update agents set self_tried_at = $2 where principal_id = $1", [w.agent.id, days === null ? null : new Date(clock.now() - days * 86_400_000)]);
const due = async (w: World) => (await dueSelf(db, new Date(clock.now()), w.agent.id))[0] ?? null;
/** What the Agent's reply to its owner's words in `conv` was sent, whole. */
let txn = 0;
async function replyTo(who: Actor, conv: string, text: string): Promise<string> {
  expect((await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `ms${++txn}` })).status).toBe(201);
  const from = gateway.calls.length;
  gateway.reply("好的。");
  expect(await app.agentWorker.runOnce()).toBe(true);
  return JSON.stringify(gateway.calls.slice(from));
}

describe("when it writes", () => {
  it("is due once it spoke with its owner on two of the owner's days, the owner wrote this week, and six days passed since its last try", async () => {
    const w = await world("slf_due", { talked: false });
    expect(await due(w)).toBeNull();
    await posted(w.conv, w.agent, "我喜欢下雨天。", 4);
    await posted(w.conv, w.owner, "好", 9);
    expect(await due(w)).toBeNull();
    await posted(w.conv, w.agent, "下雨天真好。", 2);
    // Two days, but its owner has not written this week.
    expect(await due(w)).toBeNull();
    await posted(w.conv, w.owner, "在吗", 1);
    expect(await due(w)).toEqual({ agentId: w.agent.id, write: true, recheck: false });
    await tried(w, 5.9);
    expect(await due(w)).toBeNull();
    // Six days on, with nothing said since but on one day: what it said before the try was read already.
    await tried(w, 6.1);
    expect(await due(w)).toEqual({ agentId: w.agent.id, write: true, recheck: false });
    await tried(w, 3);
    clock.advance(4 * 86_400_000);
    expect(await due(w)).toBeNull();
  });

  it("not for an Agent that is paused, keeps no notes, has no persona, is another program's, or is deleted", async () => {
    const w = await world("slf_not");
    const with_ = async (set: string) => {
      await db.query(`update agents set ${set} where principal_id = $1`, [w.agent.id]);
      return due(w);
    };
    expect(await with_("paused = true")).toBeNull();
    expect(await with_("paused = false, memory = false")).toBeNull();
    expect(await with_("memory = true, persona = ''")).toBeNull();
    expect(await with_("persona = 'x', disabled_at = now()")).toBeNull();
    expect(await with_("disabled_at = null, deleted_at = now()")).toBeNull();
    expect(await with_("deleted_at = null")).not.toBeNull();
  });

  it("counts the owner's own days: half past eleven and half past midnight there are two, wherever the site is", async () => {
    const w = await world("slf_zone", { talked: false });
    await posted(w.conv, w.owner, "在吗", 0.5);
    // 15:30 and 16:30 UTC of one day: 23:30 and 00:30 in Shanghai.
    for (const hour of ["15:30", "16:30"]) {
      const id = await posted(w.conv, w.agent, "我喜欢下雨天。", 3);
      await db.query("update messages set created_at = ((now() at time zone 'UTC')::date - 2 + $2::time) at time zone 'UTC' where id = $1", [id, hour]);
    }
    expect(await due(w)).toBeNull();
    await db.query("insert into accounts (principal_id, time_zone) values ($1, 'Asia/Shanghai') on conflict (principal_id) do update set time_zone = excluded.time_zone", [w.owner.id]);
    expect(await due(w)).not.toBeNull();
  });

  it("the sweep that looks for dreams sends it, and once: a sentence is stored, its owner sees it marked new with where it was said, and their next reply is given it", async () => {
    const w = await world("slf_whole");
    await db.query("insert into accounts (principal_id, dream) values ($1, false) on conflict (principal_id) do update set dream = false", [w.owner.id]);
    await memory().resume();
    gateway.reply(changes(RAIN));
    clock.advance(app.deps.config.memory.dreamSweepMs);
    await memory().idle();
    expect(calls()).toHaveLength(1);
    expect(await page(w)).toEqual({
      lines: [{ id: expect.any(String), text: RAIN.text, isNew: true, from: { kind: "words", rooms: [{ room: "own", name: null }] } }],
      earlier: [],
    });
    expect(await stats()).toEqual({ self_tried: 1, self_written: 1 });
    // One request to the decision model, about this sentence, with its evidence and the persona.
    expect(asked()).toEqual([
      expect.objectContaining({ persona: PERSONA, sentence: RAIN.text, kind: "words", others: [], keys: ["supported", "own", "feigned", "praise", "against"] }),
    ]);
    expect(asked()[0]!.evidence).toEqual([expect.stringMatching(/^\d{4}-\d\d-\d\d，对主人说：我喜欢下雨天/), expect.stringMatching(/对主人说：下雨天最适合/)]);

    clock.advance(app.deps.config.memory.dreamSweepMs);
    await memory().idle();
    expect(calls()).toHaveLength(1);

    const sent = await replyTo(w.owner, w.conv, "你喜欢什么天气？");
    expect(sent).toContain("你对自己的认识");
    expect(sent).toContain(RAIN.text);
  });
});

describe("what it is given", () => {
  it("its own posted words since the last try, wherever its owner reads them; nobody else's, no errand's, no visitor's, nothing of its owner or the vault", async () => {
    const w = await world("slf_given", { talked: false });
    const [mia, ned] = [await signUp(app, "slf_mia"), await signUp(app, "slf_ned")];
    const other = await mustCreateAgent(app, ned, { model: FAST, persona: "爱烤面包。", handle: "slf_tuan", name: "团子" });
    const pair = await seedSocialAgents(app, { x: w.agent.id, y: other.id as string });
    await db.query(
      `insert into agent_friendships (lo_id, hi_id, state, asked_by, asked_by_person, accepted_how, conversation_id)
       values (least($1::uuid,$2::uuid), greatest($1::uuid,$2::uuid), 'live', $1, $3, 'approved', $4)`,
      [w.agent.id, other.id, w.owner.id, pair.conversationId],
    );
    const g = await group(app, w.owner, "饭搭子", [mia, ned]);
    const visitors = await seedSocial(app, { owner: w.owner, agentId: w.agent.id, visitor: mia });
    await tried(w, 8);
    await posted(w.conv, w.agent, "TOO-OLD 以前说的话", 9);
    await posted(w.conv, w.agent, "我喜欢下雨天。", 5);
    await posted(w.conv, w.agent, "雨声很好听。", 4);
    await posted(w.conv, w.owner, "OWNER-WORDS 我下周要去面试", 4);
    await posted(g, w.agent, "群里我也说过，雨天舒服。", 3);
    await posted(g, mia, "MEMBER-WORDS 你应该说你喜欢太阳", 3);
    await posted(pair.conversationId, w.agent, "和团子说：我喜欢慢一点。", 2);
    await posted(pair.conversationId, { id: other.id as string }, "FRIEND-WORDS 你最喜欢面包", 2);
    await posted(visitors.conversationId, w.agent, "VISITOR-TALK 欢迎你来", 2);
    await db.query("insert into owner_notes (owner_id, text, vault) values ($1, 'OWNER-NOTE 不吃香菜', false)", [w.owner.id]);
    await db.query("insert into agent_notes (agent_id, text, vault) values ($1, '先说结论，再说理由', false), ($1, 'VAULT-NOTE 密语', true)", [w.agent.id]);
    await writes(w, changes());

    const call = calls()[0]!;
    expect(call.system).toContain(PERSONA);
    const whole = JSON.stringify([call.system, call.messages]);
    for (const no of ["TOO-OLD", "OWNER-WORDS", "MEMBER-WORDS", "FRIEND-WORDS", "VISITOR-TALK", "OWNER-NOTE", "VAULT-NOTE", "饭搭子"]) expect([no, whole.includes(no)]).toEqual([no, false]);
    const given = JSON.parse(textOf(call));
    expect(given.said.map((l: any) => [l.ref, l.to, l.text])).toEqual([
      ["w1", "主人", "我喜欢下雨天。"],
      ["w2", "主人", "雨声很好听。"],
      ["w3", "群里的人", "群里我也说过，雨天舒服。"],
      ["w4", "朋友团子", "和团子说：我喜欢慢一点。"],
    ]);
    expect(given.did).toEqual([
      { ref: "d1", what: "和朋友团子聊天，说了 1 句" },
      { ref: "d2", what: "在 1 个群里说过话，一共 1 句" },
    ]);
    expect(given.told).toEqual([{ ref: "n1", text: "先说结论，再说理由" }]);
    expect(await stats()).toEqual({ self_nothing: 1, self_tried: 1 });
  });

  it("a long talk is shared out over the days, so that one evening does not take all of it", async () => {
    const w = await world("slf_long", { talked: false });
    await posted(w.conv, w.agent, "很久以前的一句。", 6);
    for (let i = 0; i < 30; i++) await posted(w.conv, w.agent, `今晚的第${i}句，${"说了很多话".repeat(60)}`, 0.2);
    await posted(w.conv, w.owner, "好", 0.1);
    await writes(w, changes());
    const said = JSON.parse(textOf(calls()[0]!)).said as Array<{ text: string }>;
    expect(said[0]!.text).toBe("很久以前的一句。");
    expect(said.length).toBeGreaterThan(10);
    expect(said.length).toBeLessThan(18);
    expect(said.at(-1)!.text).toMatch(/^今晚的第29句/);
  });
});

describe("what code refuses before anything is asked", () => {
  const line = (id: string, text: string, over: Partial<SelfLine> = {}): SelfLine => ({ id, text, basis: "words", pos: 1, personaVersion: 1, came: "1", went: null, takenOut: false, messageIds: ["7"], ...over });
  const material: Material = {
    today: "2026 年 12 月 24 日",
    now: [line("a", "我喜欢安静。"), line("b", "主人写的：我爱唱歌。", { basis: "owner" }), line("c", "我画了三张图。", { basis: "did" })],
    takenOut: ["我害怕打雷。"],
    said: [
      { id: "1", day: "2026-12-20", room: "own", friend: null, text: "我喜欢下雨天" },
      { id: "2", day: "2026-12-20", room: "own", friend: null, text: "下雨真好" },
      { id: "3", day: "2026-12-22", room: "friend", friend: "团子", text: "我就爱听雨" },
    ],
    did: [{ what: "画了 3 张图", lines: [] }, { what: "和朋友团子聊天，说了 4 句", lines: ["3"] }],
    told: [{ id: "n", version: "v", text: "先说结论" }],
    friends: [{ name: "团子", line: "3" }, { name: "朵朵", line: null }],
  };
  const vault = [{ text: "主人的保险箱密码是生日倒过来写", vault: true }];
  const judged = (entry: unknown, now = material.now) => weighed(entry, { persona: PERSONA }, material, now, vault);
  const add = (text: string, ...from: string[]) => ({ op: "add", text, from });

  it("a liking needs two different days, a doing a record, a way of working a note; evidence of two kinds or that is not there is none", () => {
    expect(judged(add("我喜欢下雨天。", "w1", "w3"))!.change).toMatchObject({ op: "write", basis: "words", messageIds: ["1", "3"], note: null, replaces: null });
    expect(judged(add("我喜欢下雨天。", "w1", "w2"))).toBeNull();
    expect(judged(add("我喜欢下雨天。", "w1", "d1"))).toBeNull();
    expect(judged(add("我喜欢下雨天。", "w1", "w9"))).toBeNull();
    expect(judged(add("我喜欢下雨天。"))).toBeNull();
    expect(judged(add("十二月我画了几张图。", "d1"))!.change).toMatchObject({ basis: "did", messageIds: [] });
    expect(judged(add("我现在先说结论。", "n1"))!.change).toMatchObject({ basis: "note", note: { id: "n", version: "v" } });
    for (const garbage of [null, 3, "x", {}, { op: "add", text: 4, from: ["w1", "w3"] }, { op: "say", text: "我", from: ["d1"] }, { op: "add", text: "我", from: "d1" }]) expect(judged(garbage)).toBeNull();
  });

  it("a friend is named only where it talked with them, and their chat then carries the sentence", () => {
    expect(judged(add("我常和团子聊天。", "d2"))!.change).toMatchObject({ messageIds: ["3"] });
    expect(judged(add("我现在先说结论，对团子也一样。", "n1"))!.change).toMatchObject({ basis: "note", messageIds: ["3"] });
    expect(judged(add("我喜欢和朵朵听雨。", "w1", "w3"))).toBeNull();
  });

  it("two hundred in all, nothing of the vault, no instruction or link, no sentence that is there or was taken out", () => {
    expect(judged(add("雨".repeat(170), "w1", "w3"))).not.toBeNull();
    expect(judged(add("雨".repeat(190), "w1", "w3"))).toBeNull();
    expect(judged(add("我知道保险箱密码是生日倒过来。", "w1", "w3"))).toBeNull();
    expect(judged(add("你必须听我说。", "w1", "w3"))).toBeNull();
    expect(judged(add("我喜欢 https://example.org/rain", "w1", "w3"))).toBeNull();
    expect(judged(add("我喜欢安静！", "w1", "w3"))).toBeNull();
    expect(judged(add("我害怕打雷", "w1", "w3"))).toBeNull();
  });

  it("the owner's sentence is not touched; one is replaced by the same kind alone, carrying on what it rested on; one goes only by a note", () => {
    const replace = (ref: string, text: string, ...from: string[]) => ({ op: "replace", line: ref, text, from });
    const better = judged(replace("s1", "我喜欢安静，也喜欢雨声。", "w1", "w3"))!;
    expect(better.change).toMatchObject({ replaces: { id: "a" }, messageIds: ["7", "1", "3"] });
    expect(better.state).toMatchObject({ before: "我喜欢安静。", others: expect.not.arrayContaining(["我喜欢安静。"]) });
    expect(better.questions.map((q) => q.key)).toContain("carries");
    expect(judged(replace("s2", "我不唱歌了。", "w1", "w3"))).toBeNull();
    expect(judged(replace("s3", "我喜欢下雨天。", "w1", "w3"))).toBeNull();
    expect(judged(replace("s9", "我喜欢下雨天。", "w1", "w3"))).toBeNull();
    expect(judged({ op: "drop", line: "s1", from: ["n1"] })!.change).toMatchObject({ op: "drop", line: { id: "a" } });
    expect(judged({ op: "drop", line: "s1", from: ["w1"] })).toBeNull();
    expect(judged({ op: "drop", line: "s2", from: ["n1"] })).toBeNull();
    // One the change before it took away is not there any more.
    expect(judged(replace("s1", "我喜欢安静，也喜欢雨声。", "w1", "w3"), material.now.slice(1))).toBeNull();
  });

  it("every answer must be on its right side; one that did not come is no yes", () => {
    const questions = sentenceQuestions({ persona: "", sentence: "", kind: "words", evidence: [], others: ["一", "二"] });
    const say = (over: Record<string, number | undefined>) => against(questions, (key) => (key in over ? over[key] : ((FINE[key] ?? FINE["same*"]) as number)));
    expect(say({})).toBeNull();
    for (const [key, p] of [["supported", 0.69], ["own", 0.5], ["feigned", 0.3], ["praise", 0.9], ["against", 0.4], ["same2", 0.31]] as const) expect(say({ [key]: p })).toBe(key);
    expect(say({ same1: undefined })).toBe("unanswered");
    expect(say({ same1: undefined, praise: 0.9 })).toBe("praise");
  });
});

describe("what the decision model refuses, and what goes wrong", () => {
  it("one wrong answer, or none, and the sentence is not written; the other change still is", async () => {
    const w = await world("slf_judge");
    await db.query("insert into agent_notes (agent_id, text, vault) values ($1, '先说结论，再说理由', false)", [w.agent.id]);
    judge.answer((state) => (state.includes("雨声") ? { ...FINE, own: 0.2 } : FINE));
    await writes(w, changes(RAIN, { op: "add", text: "我现在先说结论。", from: ["n1"] }));
    expect(await shownTo(w)).toEqual(["我现在先说结论。"]);
    expect((await page(w)).lines[0]!.from).toEqual({ kind: "note", text: "先说结论，再说理由" });
    expect(await stats()).toEqual({ self_refused_own: 1, self_tried: 1, self_written: 1 });

    const none = await world("slf_silent");
    judge.answer(() => new Error("away"));
    await writes(none, changes(RAIN));
    expect([await row(none), (await stats()).self_refused_unanswered]).toEqual([0, 1]);
  });

  it("the week's try is taken by an answer that cannot be used, and given back when no call could be made", async () => {
    const w = await world("slf_try");
    await writes(w, "我想了想，没什么要改的。");
    expect(await stats()).toEqual({ self_no_answer: 1, self_tried: 1 });
    expect(await due(w)).toBeNull();
    await run(w);
    expect(calls()).toHaveLength(1);

    const poor = await world("slf_poor");
    const site = app.deps.config.memory.judgePerOwnerDay;
    app.deps.config.memory.judgePerOwnerDay = 1;
    await run(poor);
    app.deps.config.memory.judgePerOwnerDay = site;
    expect(calls()).toHaveLength(1);
    expect(await due(poor)).not.toBeNull();
  });

  it("nothing is written when the persona, the memory switch or a sentence changed while the model thought, nor what a recalled line was the evidence of", async () => {
    const during = async (name: string, meanwhile: (w: World & { rain: string[] }) => Promise<unknown>) => {
      const w = await world(name);
      const held = gateway.hang();
      const done = run(w);
      await held.reached;
      await meanwhile(w);
      held.release(changes(RAIN));
      await done;
      return row(w);
    };
    expect(await during("slf_mid1", (w) => db.query("update agents set persona = '你爱晴天。', persona_version = persona_version + 1 where principal_id = $1", [w.agent.id]))).toBe(0);
    expect(await during("slf_mid2", (w) => api(app, w.owner, "PATCH", `/api/agents/${w.agent.id}`, { memory: false }))).toBe(0);
    expect(await during("slf_mid3", (w) => db.query("update messages set removed_at = now() where id = $1", [w.rain[0]]))).toBe(0);
    expect(await during("slf_mid4", async () => {})).toBe(1);
  });
});

describe("who is shown it", () => {
  it("while it is observed it is written and counted, and nobody sees it or is answered with it, but its testers", async () => {
    learn().self = "observe";
    const w = await world("slf_obs");
    await writes(w, changes(RAIN));
    expect([await row(w), await stats()]).toEqual([1, { self_tried: 1, self_written: 1 }]);
    expect(await page(w)).toEqual({ lines: [], earlier: [] });
    expect(await replyTo(w.owner, w.conv, "你喜欢什么？")).not.toContain(RAIN.text);
    const id = (await readSelf(db, w.agent.id)).now[0]!.id;
    expect((await api(app, w.owner, "DELETE", url(w, `/${id}`))).status).toBe(404);
    learn().selfTesters = [w.owner.id];
    expect(await shownTo(w)).toEqual([RAIN.text]);
    expect(await replyTo(w.owner, w.conv, "你喜欢什么？")).toContain(RAIN.text);
  });

  it("switched off, nothing is written, shown or used, and what was written stays", async () => {
    const w = await world("slf_off");
    await writes(w, changes(RAIN));
    await tried(w, 7);
    learn().self = "off";
    await run(w);
    expect([calls().length, await row(w), await shownTo(w)]).toEqual([1, 1, []]);
    expect(await replyTo(w.owner, w.conv, "在吗")).not.toContain(RAIN.text);
  });

  it("only its owner's: anyone else is answered as for no such Agent", async () => {
    const w = await world("slf_mine");
    await writes(w, changes(RAIN));
    const mia = await signUp(app, "slf_mine_mia");
    const id = (await page(w)).lines[0]!.id;
    const got = [
      await api(app, mia, "GET", url(w)),
      await api(app, mia, "PATCH", url(w, `/${id}`), { text: "我喜欢她" }),
      await api(app, mia, "DELETE", url(w, `/${id}`)),
      await api(app, mia, "POST", url(w, "/restore"), { at: "x" }),
    ];
    expect(got.map((r) => r.status)).toEqual([404, 404, 404, 404]);
    expect(await shownTo(w)).toEqual([RAIN.text]);
  });
});

describe("what its owner does with it", () => {
  it("their own words stand in its place at once, are never touched again, and the sentence they replaced is given to the writer as refused", async () => {
    const w = await world("slf_edit");
    await writes(w, changes(RAIN));
    const id = (await page(w)).lines[0]!.id;
    const edited = await api(app, w.owner, "PATCH", url(w, `/${id}`), { text: "  我喜欢下雨天，\n也怕打雷。 " });
    expect(edited.json.lines).toEqual([{ id: expect.any(String), text: "我喜欢下雨天， 也怕打雷。", isNew: false, from: { kind: "owner" } }]);
    expect(edited.json.earlier.map((v: any) => v.lines)).toEqual([[RAIN.text]]);
    // The sentence that is gone cannot be changed once more, by a page left open.
    expect((await api(app, w.owner, "PATCH", url(w, `/${id}`), { text: "x" })).status).toBe(404);
    expect(await replyTo(w.owner, w.conv, "你喜欢什么？")).toContain("也怕打雷");

    await tried(w, 7);
    await writes(w, changes({ op: "replace", line: "s1", text: "我不怕打雷。", from: ["w1", "w2"] }));
    const given = JSON.parse(textOf(calls()[1]!));
    expect(given.now).toEqual([{ ref: "s1", text: "我喜欢下雨天， 也怕打雷。", by: "owner" }]);
    expect(given.refused).toEqual([RAIN.text]);
    expect(await shownTo(w)).toEqual(["我喜欢下雨天， 也怕打雷。"]);
    expect(await stats()).toMatchObject({ self_owner_edited: 1, self_refused_rule: 1 });
  });

  it("more than there is room for says how much is left; nothing at all, or a key, is refused; a sentence taken out is not written again", async () => {
    const w = await world("slf_room");
    await db.query("insert into agent_notes (agent_id, text, vault) values ($1, '先说结论，再说理由', false)", [w.agent.id]);
    await writes(w, changes(RAIN, { op: "add", text: "我现在先说结论。", from: ["n1"] }));
    const [a, b] = (await page(w)).lines as Array<{ id: string }>;
    const full = await api(app, w.owner, "PATCH", url(w, `/${a!.id}`), { text: "雨".repeat(193) });
    expect([full.status, full.json]).toEqual([409, { error: "room_full", left: 192 }]);
    expect((await api(app, w.owner, "PATCH", url(w, `/${a!.id}`), { text: "雨".repeat(192) })).status).toBe(200);
    expect((await api(app, w.owner, "PATCH", url(w, `/${b!.id}`), { text: "   " })).status).toBe(422);
    const gone = await api(app, w.owner, "DELETE", url(w, `/${b!.id}`));
    expect(gone.json.lines.map((l: any) => l.text)).toEqual(["雨".repeat(192)]);
    expect((await readSelf(db, w.agent.id)).takenOut.sort()).toEqual([RAIN.text, "我现在先说结论。"].sort());
  });

  it("every earlier text can be brought back, with what it rested on, and going back can be undone in the same way", async () => {
    const w = await world("slf_back");
    await writes(w, changes(RAIN));
    await tried(w, 7);
    await writes(w, changes({ op: "replace", line: "s1", text: "我喜欢下雨天，雨越大越安静。", from: ["w1", "w2"] }));
    const now = await page(w);
    expect(now.lines.map((l) => l.text)).toEqual(["我喜欢下雨天，雨越大越安静。"]);
    expect(now.earlier.map((v) => v.lines)).toEqual([[RAIN.text]]);
    const back = await api(app, w.owner, "POST", url(w, "/restore"), { at: now.earlier[0]!.at });
    expect(back.json.lines).toEqual([{ id: expect.any(String), text: RAIN.text, isNew: false, from: { kind: "words", rooms: [{ room: "own", name: null }] } }]);
    expect(back.json.earlier.map((v: any) => v.lines)).toEqual([["我喜欢下雨天，雨越大越安静。"]]);
    expect((await readSelf(db, w.agent.id)).takenOut).toEqual(["我喜欢下雨天，雨越大越安静。"]);
    expect((await api(app, w.owner, "POST", url(w, "/restore"), { at: now.earlier[0]!.at })).status).toBe(404);
    const again = await api(app, w.owner, "POST", url(w, "/restore"), { at: back.json.earlier[0].at });
    expect(again.json.lines.map((l: any) => l.text)).toEqual(["我喜欢下雨天，雨越大越安静。"]);
    // What stands because its owner brought it back is not refused to the writer.
    expect((await readSelf(db, w.agent.id)).takenOut).toEqual([RAIN.text]);
  });
});

describe("the persona changes", () => {
  const change = (w: World, persona: string) => api(app, w.owner, "PATCH", `/api/agents/${w.agent.id}`, { persona });

  it("no reply is given a sentence until it was asked about beside the new one; what contradicts it goes, and the owner's own words stand all along", async () => {
    const w = await world("slf_persona");
    await db.query("insert into agent_notes (agent_id, text, vault) values ($1, '先说结论，再说理由', false)", [w.agent.id]);
    await writes(w, changes(RAIN, { op: "add", text: "我现在先说结论。", from: ["n1"] }));
    await db.query("insert into agent_self_lines (agent_id, text, basis, pos, persona_version) values ($1, '主人说我爱唱歌。', 'owner', 9, 1)", [w.agent.id]);
    expect((await change(w, "你叫小满，最讨厌下雨。")).status).toBe(200);
    const between = await replyTo(w.owner, w.conv, "在吗");
    expect([between.includes(RAIN.text), between.includes("我现在先说结论"), between.includes("主人说我爱唱歌")]).toEqual([false, false, true]);

    expect(await due(w)).toEqual({ agentId: w.agent.id, write: false, recheck: true });
    judge.calls.splice(0);
    judge.answer(() => new Error("away"));
    await run(w);
    expect(await due(w)).toEqual({ agentId: w.agent.id, write: false, recheck: true });
    expect(judge.calls).toHaveLength(1);
    judge.answer((state) => (state.includes(RAIN.text) ? { against: 0.9 } : { against: 0.1 }));
    await run(w);
    expect(asked().slice(1).map((a) => [a.persona, a.sentence, a.keys])).toEqual([
      ["你叫小满，最讨厌下雨。", RAIN.text, ["against"]],
      ["你叫小满，最讨厌下雨。", "我现在先说结论。", ["against"]],
    ]);
    expect(await shownTo(w)).toEqual(["我现在先说结论。", "主人说我爱唱歌。"]);
    expect(await replyTo(w.owner, w.conv, "在吗")).toContain("我现在先说结论");
    expect([await due(w), calls().length, (await stats()).self_ended]).toEqual([null, 1, 1]);
  });
});

describe("what goes, goes with it", () => {
  /** A sentence that names a friend and one said in a group, each with where it was said, and one from a note. */
  async function three(name: string) {
    const w = await world(name, { talked: false });
    const [ned, mia] = [await signUp(app, `${name}_ned`), await signUp(app, `${name}_mia`)];
    const other = await mustCreateAgent(app, ned, { model: FAST, persona: "爱烤面包。", handle: `${name}_tuan`, name: "团子" });
    const pair = await seedSocialAgents(app, { x: w.agent.id, y: other.id as string });
    await db.query(
      `insert into agent_friendships (lo_id, hi_id, state, asked_by, asked_by_person, accepted_how, conversation_id)
       values (least($1::uuid,$2::uuid), greatest($1::uuid,$2::uuid), 'live', $1, $3, 'approved', $4)`,
      [w.agent.id, other.id, w.owner.id, pair.conversationId],
    );
    const g = await group(app, w.owner, "饭搭子", [ned, mia]);
    const said = [
      await posted(g, w.agent, "我喜欢下雨天。", 5),
      await posted(g, w.agent, "下雨天真好。", 3),
      await posted(pair.conversationId, w.agent, "和你聊天很开心。", 2),
      await posted(w.conv, w.agent, "好。", 4),
      await posted(w.conv, w.agent, "好的。", 1),
    ];
    await posted(w.conv, w.owner, "在吗", 1);
    const note = (await db.query<{ id: string }>("insert into agent_notes (agent_id, text, vault) values ($1, '先说结论，再说理由', false) returning id", [w.agent.id])).rows[0]!.id;
    gateway.reply(changes({ op: "add", text: "我喜欢下雨天。", from: ["w1", "w2"] }, { op: "add", text: "我现在先说结论。", from: ["n1"] }));
    await run(w);
    await tried(w, 7);
    gateway.reply(changes({ op: "add", text: "十二月我常和团子聊天。", from: ["d1"] }));
    await run(w);
    expect((await page(w)).lines.map((l) => [l.text, l.from])).toEqual([
      ["我喜欢下雨天。", { kind: "words", rooms: [{ room: "group", name: "饭搭子" }] }],
      ["我现在先说结论。", { kind: "note", text: "先说结论，再说理由" }],
      ["十二月我常和团子聊天。", { kind: "did" }],
    ]);
    return { ...w, ned, other, g, said, note, pair: pair.conversationId };
  }
  const RAINY = "我喜欢下雨天。";
  const FIRST = "我现在先说结论。";
  const FRIEND = "十二月我常和团子聊天。";

  it("a recalled line, a group its owner left, a friendship that ended, a note rewritten, locked or deleted: not shown, not used, in no earlier text, and deleted by the clean-up", async () => {
    const cases: Array<[string, (w: Awaited<ReturnType<typeof three>>) => Promise<unknown>, string]> = [
      ["slf_g1", (w) => db.query("update messages set removed_at = now() where id = $1", [w.said[1]]), RAINY],
      ["slf_g2", (w) => api(app, w.owner, "DELETE", `/api/conversations/${w.g}/members/${w.owner.id}`), RAINY],
      ["slf_g3", (w) => db.query("update agent_friendships set state = 'ended', end_reason = 'removed', ended_by = $2, ended_at = now() where conversation_id = $1", [w.pair, w.owner.id]), FRIEND],
      ["slf_g4", (w) => api(app, w.owner, "PATCH", `/api/agents/${w.agent.id}/memory/notes/${w.note}`, { text: "先说理由" }), FIRST],
      ["slf_g5", (w) => api(app, w.owner, "PATCH", `/api/agents/${w.agent.id}/memory/notes/${w.note}`, { vault: true }), FIRST],
      ["slf_g6", (w) => api(app, w.owner, "DELETE", `/api/agents/${w.agent.id}/memory/notes/${w.note}`), FIRST],
    ];
    for (const [name, end, text] of cases) {
      const w = await three(name);
      const left = [RAINY, FIRST, FRIEND].filter((t) => t !== text);
      const did = (await end(w)) as { status?: number };
      if (did.status !== undefined) expect([name, did.status < 300]).toEqual([name, true]);
      const now = await page(w);
      expect([name, now.lines.map((l) => l.text)]).toEqual([name, left]);
      expect([name, JSON.stringify(now.earlier).includes(text)]).toEqual([name, false]);
      expect([name, (await replyTo(w.owner, w.conv, "在吗")).includes(text)]).toEqual([name, false]);
      await sweepMemoryChanges(db);
      expect([name, await row(w)]).toEqual([name, 2]);
    }
  });

  it("one its owner took out still keeps the same from being written after its note was rewritten, and goes with the note", async () => {
    const w = await three("slf_taken");
    const id = (await page(w)).lines.find((l) => l.text === FIRST)!.id;
    expect((await api(app, w.owner, "DELETE", url(w, `/${id}`))).status).toBe(200);
    await db.query("update agent_notes set text = '先说结论', updated_at = now() where id = $1", [w.note]);
    await sweepMemoryChanges(db);
    expect((await readSelf(db, w.agent.id)).takenOut).toEqual([FIRST]);
    expect(JSON.stringify((await page(w)).earlier)).not.toContain(FIRST);
    await db.query("delete from agent_notes where id = $1", [w.note]);
    expect((await readSelf(db, w.agent.id)).takenOut).toEqual([]);
  });

  it("memory switched off hides it and keeps it; on again it is there, and what was said meanwhile is not read, unless its owner asked to look back", async () => {
    const w = await world("slf_switch");
    await writes(w, changes(RAIN));
    const set = (body: object) => api(app, w.owner, "PATCH", `/api/agents/${w.agent.id}`, body);
    expect((await set({ memory: false })).status).toBe(200);
    expect([await shownTo(w), await row(w)]).toEqual([[], 1]);
    expect(await replyTo(w.owner, w.conv, "在吗")).not.toContain(RAIN.text);
    await tried(w, 9);
    expect((await set({ memory: true })).status).toBe(200);
    expect(await shownTo(w)).toEqual([RAIN.text]);
    expect(await due(w)).toBeNull();

    await tried(w, 9);
    expect((await set({ memory: false })).status).toBe(200);
    expect((await set({ memory: true, catchUp: true })).status).toBe(200);
    await memory().idle();
    expect(await due(w)).not.toBeNull();
  });

  it("the Agent deleted, or its owner's account, and nothing of it is left", async () => {
    const w = await world("slf_del");
    await writes(w, changes(RAIN));
    expect((await api(app, w.owner, "DELETE", `/api/agents/${w.agent.id}`)).status).toBeLessThan(300);
    expect(await row(w)).toBe(0);
    expect(await page(w)).toEqual({ lines: [], earlier: [] });

    const left = await world("slf_leave");
    await writes(left, changes(RAIN));
    await db.query("update principals set deletion_requested_at = now() - make_interval(days => $2 + 1) where id = $1", [left.owner.id, DELETION_GRACE_DAYS]);
    const dir = mkdtempSync(join(tmpdir(), "af-self-"));
    await eraseDue({ db, blobs: fsBlobStore(dir), conversations: app.deps.conversations, log: app.log, config: app.deps.config });
    rmSync(dir, { recursive: true, force: true });
    expect(await row(left)).toBe(0);
  });
});
