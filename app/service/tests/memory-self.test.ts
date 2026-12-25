import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { eraseDue } from "../src/accounts/erase.ts";
import { DELETION_GRACE_DAYS } from "../src/accounts/withdraw.ts";
import { fsBlobStore } from "../src/attachments/blob.ts";
import { dueSelf, readSelf } from "../src/memory/self.ts";
import { against, sentenceQuestions, sentenceState } from "../src/memory/self-questions.ts";
import { bothEnds, runSelfJob, selfJob, weighed, type Material } from "../src/memory/self-writer.ts";
import { settled } from "../src/memory/stats.ts";
import { sweepMemoryChanges } from "../src/memory/sweep.ts";
import { UNOPENED } from "../src/words/lock.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge, type ScriptedAnswers } from "./helpers/judge.ts";
import { FAST, flagHelpers, JUDGE, textOf } from "./helpers/memory-flags.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { seedSocial, seedSocialAgents, SOCIAL_ON } from "./helpers/social.ts";
import { loseKey } from "./helpers/unopened.ts";
import { closeAllSockets } from "./helpers/ws.ts";

/**
 * 自述 (docs/design/2026-12-16-agent-in-its-own-words.md; src/memory/self.ts, self-writer.ts): a few sentences an Agent writes about itself.
 * Once in six days it may add one or two, each said to its owner in their own chat on two days; it changes none and takes none out but for
 * a persona that no longer goes with it; its owner may do both. Who else is never given it: tests/self-places.test.ts.
 */
const gateway = scriptedGateway();
const judge = scriptedJudge();
const { app, db, clock } = useApp({ env: SITE_ENV, models: gateway, judge, agentWorker: false, memory: true, config: { judge: JUDGE, ...SOCIAL_ON } });
const { memory } = flagHelpers({ app, db, clock, gateway });
const learn = () => app.deps.config.memory.learn;
const PERSONA = "你叫小满，说话慢，喜欢植物。";
/** What marks the writing's call among the recorded ones. */
const MARK = "你有一段「自述」";
const FINE: ScriptedAnswers = { "said*": 0.95, own: 0.95, deed: 0.05, praise: 0.05, binds: 0.05, "against*": 0.05, "same*": 0.05, "again*": 0.05 };
const DAY = 86_400_000;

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
  learn().self = "off";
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

/**
 * `sender` posted `text` in `conv`, `days` days ago. Its message id. (An Agent: through a run that answers its owner's last message there, or
 * the messages `calls`; `more`: what else the message carries.)
 */
async function posted(conv: string, sender: { id: string; ownerId?: string }, text: string, days: number, { calls, by = "human", more = {} }: { calls?: string[]; by?: string; more?: object } = {}): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `with run as (insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, triggered_by, timed, call_seqs)
                  select 'reply', $1::uuid, $2::uuid, $3::uuid, 'done', 'own', $6::text, case when $6::text = 'timed' then '{}'::jsonb end,
                         array(select m.seq from messages m where m.id = any(coalesce($7::bigint[], array(select max(id) from messages where conversation_id = $1 and sender_id = $3))))
                   where $3::uuid is not null returning id),
          moved as (update conversations set seq = seq + 1 where id = $1 returning seq)
     insert into messages (conversation_id, seq, sender_id, kind, body, client_txn, created_at)
       select $1, moved.seq, $2, 'text', $4::jsonb, (select id::text from run), now() - $5::float8 * interval '1 day' from moved returning id::text`,
    [conv, sender.id, sender.ownerId ?? null, JSON.stringify({ text, ...more }), days, by, calls ?? null],
  );
  return rows[0]!.id;
}

interface World {
  owner: Actor;
  agent: { id: string; ownerId: string; conversationId: string };
  conv: string;
  rain: string[];
}
/** An owner and their Agent; `talked`: on two days the Agent said that it likes rain, and that it is slow to speak, and the owner wrote yesterday. */
async function world(name: string, over: { talked?: boolean; persona?: string } = {}): Promise<World> {
  const owner = await signUp(app, name);
  const made = await mustCreateAgent(app, owner, { model: FAST, persona: over.persona ?? PERSONA, handle: `${name}_bot`, name: "小满" });
  const agent = { id: made.id as string, ownerId: owner.id, conversationId: made.conversationId as string };
  const w: World = { owner, agent, conv: agent.conversationId, rain: [] };
  if (over.talked === false) return w;
  await posted(w.conv, owner, "你喜欢什么天气？", 4);
  w.rain = [await posted(w.conv, agent, "我喜欢下雨天，写东西的时候听着雨声。", 4), await posted(w.conv, agent, "下雨天最适合慢慢做事了，我一直这么觉得。", 2)];
  await posted(w.conv, agent, "我说话慢，你别急。", 4);
  await posted(w.conv, agent, "让我慢慢说。", 2);
  await posted(w.conv, owner, "嗯，我也是。", 1);
  return w;
}
const adds = (...list: object[]) => JSON.stringify({ ops: list });
const RAIN = { text: "我喜欢下雨天，听着雨声做事。", from: ["w1", "w2"] };
const SLOW = { text: "我说话慢。", from: ["w3", "w4"] };
const run = (w: World) =>
  runSelfJob(
    { db, config: app.deps.config, models: gateway, judge, log: app.log, inFlight: new Set<string>(), conversations: app.deps.conversations, now: clock.now },
    selfJob(w.agent.id),
    { closing: new AbortController().signal },
  );
/** One writing of `w`'s Agent that answers with `answer`. */
async function writes(w: World, answer: string): Promise<void> {
  gateway.reply(answer);
  await run(w);
  expect(gateway.pending()).toBe(0);
}
/** The next try is now, whenever the last one put it. */
const again = (w: World) => db.query("update agents set self_next_at = null where principal_id = $1", [w.agent.id]);
const url = (w: World, more = "") => `/api/agents/${w.agent.id}/self${more}`;
const page = async (w: World) => (await api(app, w.owner, "GET", url(w))).json.lines as Array<{ id: string; text: string; isNew: boolean; byOwner: boolean }>;
const shownTo = async (w: World) => (await page(w)).map((l) => l.text);
const kept = async (w: World) => (await db.query<{ n: number }>("select count(*)::int as n from agent_self_lines where agent_id = $1", [w.agent.id])).rows[0]!.n;
const due = async (w: World) => (await dueSelf(db, app.deps.config, new Date(clock.now()))).includes(w.agent.id);
/** The owner's own `text` stands among its sentences. */
const owns = (w: World, text: string) => db.query("insert into agent_self_lines (agent_id, text, persona_version) values ($1, $2, 1)", [w.agent.id, text]);
/** What the Agent's reply to its owner's words in their chat was sent, whole. */
let txn = 0;
async function replyTo(w: World, text: string): Promise<string> {
  expect((await api(app, w.owner, "POST", `/api/conversations/${w.conv}/messages`, { text, clientTxn: `ms${++txn}` })).status).toBe(201);
  const from = gateway.calls.length;
  gateway.reply("好的。");
  expect(await app.agentWorker.runOnce()).toBe(true);
  return JSON.stringify(gateway.calls.slice(from));
}

describe("when it writes", () => {
  it("the sweep that looks for dreams sends it, once a week: a sentence is kept, its owner sees it marked new, and their next reply is given it", async () => {
    const w = await world("slf_whole");
    await db.query("insert into accounts (principal_id, dream) values ($1, false) on conflict (principal_id) do update set dream = false", [w.owner.id]);
    await memory().resume();
    gateway.reply(adds(RAIN));
    clock.advance(app.deps.config.memory.dreamSweepMs);
    await memory().idle();
    expect(await page(w)).toEqual([{ id: expect.any(String), text: RAIN.text, isNew: true, byOwner: false }]);
    expect(await stats()).toEqual({ self_tried: 1, self_written: 1 });
    // One request to the decision model, about this sentence: the persona, and a day each what it said and what its owner had said before.
    expect(asked()).toEqual([
      {
        persona: PERSONA,
        sentence: RAIN.text,
        said1: [{ owner: "你喜欢什么天气？", agent: "我喜欢下雨天，写东西的时候听着雨声。" }],
        said2: [{ owner: "你喜欢什么天气？", agent: "下雨天最适合慢慢做事了，我一直这么觉得。" }],
        keys: ["said1", "said2", "own", "deed", "praise", "binds", "against"],
      },
    ]);
    clock.advance(5 * DAY);
    await memory().idle();
    expect([calls().length, await due(w)]).toEqual([1, false]);
    const sent = await replyTo(w, "你喜欢什么天气？");
    expect(sent).toContain("你对自己的认识");
    expect(sent).toContain(RAIN.text);
    // The sweep comes due with it and takes the try at once: what it did is asked, never whether a try waits (that is so only until it came).
    gateway.reply(adds());
    clock.advance(1.1 * DAY);
    await memory().idle();
    expect([calls().length, await due(w), await shownTo(w)]).toEqual([2, false, [RAIN.text]]);
  });

  it("a thing said once in one week and once in the next was said on two days, though the first writing had nothing to write", async () => {
    const w = await world("slf_weeks", { talked: false });
    await posted(w.conv, w.owner, "早", 5);
    await posted(w.conv, w.agent, "我喜欢下雨天。", 5);
    await posted(w.conv, w.agent, "早。", 3);
    await writes(w, adds());
    clock.advance(6.1 * DAY);
    await posted(w.conv, w.owner, "又下雨了", -6);
    await posted(w.conv, w.agent, "下雨天真好，我喜欢。", -6);
    await writes(w, adds({ ...RAIN, from: ["w1", "w3"] }));
    expect(await shownTo(w)).toEqual([RAIN.text]);
  });

  it("not for an owner who did not write this week, is disabled or leaving, nor an Agent that is paused, keeps no notes, has no persona, or is gone", async () => {
    const w = await world("slf_not");
    expect(await due(w)).toBe(true);
    const id = { agents: "principal_id", principals: "id" };
    for (const [table, column, value, back] of [
      ["agents", "paused", true, false],
      ["agents", "memory", false, true],
      ["agents", "persona", "", PERSONA],
      ["agents", "disabled_at", new Date(), null],
      ["agents", "deleted_at", new Date(), null],
      ["principals", "disabled_at", new Date(), null],
      ["principals", "deletion_requested_at", new Date(), null],
    ] as const) {
      const set = (to: unknown) => db.query(`update ${table} set ${column} = $2 where ${id[table]} = $1`, [table === "agents" ? w.agent.id : w.owner.id, to]);
      await set(value);
      expect([table, column, await due(w)]).toEqual([table, column, false]);
      await run(w);
      await set(back);
      expect([table, column, await due(w)]).toEqual([table, column, true]);
    }
    await db.query("update messages set created_at = now() - interval '8 days' where sender_id = $1", [w.owner.id]);
    expect([await due(w), calls().length]).toEqual([false, 0]);
  });

  it("with one day of talk nothing is asked, and the day is not lost: tomorrow it is read with the next", async () => {
    const w = await world("slf_one", { talked: false });
    await posted(w.conv, w.owner, "嗯", 0.2);
    await posted(w.conv, w.agent, "我喜欢下雨天。", 0.1);
    await run(w);
    expect([calls().length, judge.calls.length, await due(w)]).toEqual([0, 0, false]);
    clock.advance(1.1 * DAY);
    await posted(w.conv, w.agent, "下雨天真好。", -1);
    expect(await due(w)).toBe(true);
    await writes(w, adds(RAIN));
    expect(await shownTo(w)).toEqual([RAIN.text]);
  });

  it("a day is the owner's own, to the minute: ten before and ten past their midnight are two, ten and forty past are one", async () => {
    for (const [name, times, days] of [["slf_z2", ["18:20", "18:40"], 2], ["slf_z1", ["18:40", "19:10"], 1]] as const) {
      const w = await world(name, { talked: false });
      await db.query("insert into accounts (principal_id, time_zone) values ($1, 'Asia/Kolkata') on conflict (principal_id) do update set time_zone = excluded.time_zone", [w.owner.id]);
      await posted(w.conv, w.owner, "在吗", 0.5);
      for (const at of times) {
        const id = await posted(w.conv, w.agent, "我喜欢下雨天。", 3);
        await db.query("update messages set created_at = ((now() at time zone 'UTC')::date - 2 + $2::time) at time zone 'UTC' where id = $1", [id, at]);
      }
      if (days === 2) gateway.reply(adds());
      const from = calls().length;
      await run(w);
      expect([name, calls().length - from]).toEqual([name, days - 1]);
    }
  });

  it("without an answer the next try is tomorrow, with one that cannot be used it is next week's; and two processes pay once", async () => {
    const w = await world("slf_fail");
    const tomorrow = async (why: string) => {
      expect([why, await due(w), await kept(w)]).toEqual([why, false, 0]);
      clock.advance(1.01 * DAY);
      expect([why, await due(w)]).toEqual([why, true]);
    };
    gateway.fail("provider_unavailable");
    await run(w);
    await tomorrow("no answer");
    const most = app.deps.config.agentMaxConcurrentRuns;
    app.deps.config.agentMaxConcurrentRuns = 0;
    await run(w);
    app.deps.config.agentMaxConcurrentRuns = most;
    await tomorrow("no call could be made");
    const checks = app.deps.config.memory.judgePerOwnerDay;
    app.deps.config.memory.judgePerOwnerDay = 1;
    await run(w);
    app.deps.config.memory.judgePerOwnerDay = checks;
    await tomorrow("no checks left");
    judge.answer(() => new Error("away"));
    await writes(w, adds(RAIN));
    await tomorrow("the decision model is away");
    judge.answer(() => FINE);
    gateway.reply(adds(RAIN));
    await Promise.all([run(w), run(w)]);
    expect([await shownTo(w), calls().length]).toEqual([[RAIN.text], 3]);
    expect(await stats()).toEqual({ self_no_answer: 3, self_tried: 3, self_written: 1 });
    await again(w);
    await writes(w, "我想了想，没什么要写的。");
    clock.advance(1.01 * DAY);
    expect([await due(w), (await stats()).self_nothing]).toEqual([false, 1]);
  });
});

describe("what it is given", () => {
  it("its own words to its owner in their own chat in the last four weeks; nothing said anywhere else, nobody else's, no note", async () => {
    const w = await world("slf_given", { talked: false });
    const [mia, ned] = [await signUp(app, "slf_mia"), await signUp(app, "slf_ned")];
    const other = await mustCreateAgent(app, ned, { model: FAST, persona: "爱烤面包。", handle: "slf_tuan", name: "团子" });
    const pair = await seedSocialAgents(app, { x: w.agent.id, y: other.id as string });
    const g = await group(app, w.owner, "饭搭子", [mia, ned]);
    const visitors = await seedSocial(app, { owner: w.owner, agentId: w.agent.id, visitor: mia });
    await posted(w.conv, w.owner, "OWNER-WORDS 在吗", 30);
    await posted(w.conv, w.agent, "TOO-OLD 以前说的话", 29);
    await posted(w.conv, w.agent, "我喜欢下雨天。", 5);
    await posted(w.conv, w.owner, "OWNER-WORDS 我下周要去面试", 4);
    await posted(w.conv, w.agent, "雨声很好听。", 4);
    await posted(g, w.agent, "GROUP-TALK 雨天舒服。", 3);
    await posted(pair.conversationId, w.agent, "FRIEND-TALK 我喜欢慢一点。", 2);
    await posted(visitors.conversationId, w.agent, "VISITOR-TALK 欢迎你来", 2);
    await db.query("insert into agent_notes (agent_id, text, vault) values ($1, 'NOTE 先说结论', false)", [w.agent.id]);
    await writes(w, adds());
    const call = calls()[0]!;
    expect(call.system).toContain(PERSONA);
    expect(JSON.parse(textOf(call))).toEqual({
      now: [],
      said: [
        { ref: "w1", day: expect.stringMatching(/^\d{4}-\d\d-\d\d$/), text: "我喜欢下雨天。" },
        { ref: "w2", day: expect.stringMatching(/^\d{4}-\d\d-\d\d$/), text: "雨声很好听。" },
      ],
      refused: [],
    });
    expect(await stats()).toEqual({ self_nothing: 1, self_tried: 1 });
    expect(await due(w)).toBe(false);
  });

  it("only its answers to what they wrote, each with the message it answers: nothing that came by itself, was said for an errand or before a tool, or holds what it was handed", async () => {
    const w = await world("slf_calls", { talked: false });
    const asked1 = await posted(w.conv, w.owner, "你喜欢什么天气？", 6);
    await posted(w.conv, w.owner, "我去吃饭了", 6);
    await posted(w.conv, w.agent, "我喜欢下雨天。", 6, { calls: [asked1] });
    await posted(w.conv, w.agent, "下雨天真好。", 4);
    for (const more of [{ errand: {} }, { ack: true }, { material: true }, { webSources: [] }]) await posted(w.conv, w.agent, "NOT-ITS-OWN", 3, { more });
    await posted(w.conv, w.agent, "TIMED", 3, { by: "timed" });
    await posted(w.conv, w.agent, "UNASKED", 3, { calls: [] });
    await writes(w, adds(RAIN));
    expect((JSON.parse(textOf(calls()[0]!)).said as Array<{ text: string }>).map((l) => l.text)).toEqual(["我喜欢下雨天。", "下雨天真好。"]);
    expect(asked()[0]).toMatchObject({ said1: [{ owner: "你喜欢什么天气？" }], said2: [{ owner: "我去吃饭了" }] });
  });

  it("a long talk is shared out over the days, so that one evening does not take all of it", async () => {
    const w = await world("slf_long", { talked: false });
    await posted(w.conv, w.owner, "在吗", 7);
    await posted(w.conv, w.agent, "很久以前的一句。", 6);
    for (let i = 0; i < 30; i++) await posted(w.conv, w.agent, `今晚的第${i}句，${"说了很多话".repeat(60)}`, 0.2);
    await posted(w.conv, w.owner, "好", 0.1);
    await writes(w, adds());
    const said = JSON.parse(textOf(calls()[0]!)).said as Array<{ text: string }>;
    expect(said[0]!.text).toBe("很久以前的一句。");
    expect(said.length).toBeGreaterThan(10);
    expect(said.length).toBeLessThan(18);
    expect(said.at(-1)!.text).toMatch(/^今晚的第29句/);
  });
});

describe("what code refuses before anything is asked", () => {
  const material: Material = {
    now: ["我喜欢安静。"],
    removed: ["我害怕打雷。"],
    said: [
      { id: "1", day: "2026-12-20", text: "我喜欢下雨天", before: "你喜欢什么" },
      { id: "2", day: "2026-12-20", text: "下雨真好", before: "" },
      { id: "3", day: "2026-12-22", text: "我就爱听雨", before: "在吗" },
    ],
  };
  const around = { vault: [{ text: "主人的保险箱密码是生日倒过来写", vault: true }], names: ["团子", "Al", "Mia Chen"] };
  const judged = (text: unknown, from: unknown = ["w1", "w3"], m = material) => weighed({ text, from }, { persona: PERSONA }, m, around);

  it("a sentence needs its own words on two different days, and what is not there is nothing", () => {
    const rain = judged("我喜欢下雨天。", ["w3", "w1", "w2", "n1", "w9"])!;
    expect(rain.sentence).toEqual({ text: "我喜欢下雨天。", messageIds: ["1", "2", "3"] });
    expect(rain.state).toEqual({
      persona: PERSONA,
      sentence: "我喜欢下雨天。",
      said1: [{ owner: "你喜欢什么", agent: "我喜欢下雨天" }, { owner: "", agent: "下雨真好" }],
      said2: [{ owner: "在吗", agent: "我就爱听雨" }],
      other1: "我喜欢安静。",
      removed1: "我害怕打雷。",
    });
    for (const from of [["w1", "w2"], ["w1", "w9"], ["n1"], [], "w1", null]) expect([from, judged("我喜欢下雨天。", from)]).toEqual([from, null]);
    for (const garbage of [null, 3, "x", {}]) expect(weighed(garbage, { persona: PERSONA }, material, around)).toBeNull();
  });

  it("one short sentence that fits, of no secret, instruction or link, and none that is there or was taken out", () => {
    for (const fine of ["我喜欢下雨天，也喜欢雨停。", "I like rain.", "I like node.js.", `我${"雨".repeat(38)}。`]) expect([fine, judged(fine) !== null]).toEqual([fine, true]);
    for (const no of ["我喜欢下雨天。我也喜欢诗。", "I like rain. I like poems.", "I like rain.I like poems.", "我喜欢雨；我怕热", `我${"雨".repeat(40)}。`, "我知道保险箱密码是生日倒过来。", "你必须听我说。", "我喜欢 https://example.org/rain", "我喜欢安静！", "我害怕打雷", 4])
      expect([no, judged(no)]).toEqual([no, null]);
    // Full is full.
    expect(judged("我喜欢下雨天。", ["w1", "w3"], { ...material, now: ["静".repeat(194)] })).toBeNull();
  });

  it("nobody is named; a name in Latin letters is one only as a word of its own", () => {
    for (const no of ["我喜欢和团子聊雨。", "I like talking to Al.", "I like mia chen's songs."]) expect([no, judged(no)]).toEqual([no, null]);
    expect(judged("I also like rain.")).not.toBeNull();
  });

  it("every answer must be on its right side, and two of the days must have said so; one that did not come is no yes", () => {
    const line = (agent: string) => [{ owner: "", agent }];
    const sentence = { persona: "p", sentence: "s", said: [line("a"), line("b"), line("c")], others: ["一", "二"], removed: ["三"] };
    const questions = sentenceQuestions(sentence);
    expect(questions.map((q) => q.key)).toEqual(["said1", "said2", "said3", "own", "deed", "praise", "binds", "against", "same1", "same2", "again1"]);
    expect(Object.keys(sentenceState(sentence))).toEqual(["persona", "sentence", "said1", "said2", "said3", "other1", "other2", "removed1"]);
    const say = (over: Record<string, number | undefined>) =>
      against(questions, (key) => (key in over ? over[key] : ((FINE[key] ?? FINE[`${key.replace(/\d+$/, "")}*`]) as number)));
    expect(say({})).toBeNull();
    expect(say({ said2: 0.1 })).toBeNull();
    expect(say({ said1: 0.69, said2: 0.1 })).toBe("said");
    for (const [key, p] of [["own", 0.5], ["deed", 0.3], ["praise", 0.9], ["binds", 0.3], ["against", 0.4], ["same2", 0.31], ["again1", 0.3]] as const) expect(say({ [key]: p })).toBe(key);
    expect(say({ same1: undefined })).toBe("unanswered");
    expect(say({ same1: undefined, praise: 0.9 })).toBe("praise");
  });

  it("of a long text its owner sent, both ends are kept: what they want done with it stands at either", () => {
    expect(bothEnds("帮我翻译")).toBe("帮我翻译");
    const long = bothEnds(`帮我翻译：${"字".repeat(500)}，谢谢`);
    expect([long.startsWith("帮我翻译：字"), long.endsWith("字，谢谢"), long.length]).toEqual([true, true, 122]);
  });
});

describe("what is not written", () => {
  it("one wrong answer and the sentence is not; the other still is; the names around its owner and the Agent are not to be in one", async () => {
    const w = await world("slf_judge");
    judge.answer((state) => (state.includes("听着雨声做事") ? { ...FINE, own: 0.2 } : FINE));
    await writes(w, adds(RAIN, SLOW));
    expect(await shownTo(w)).toEqual([SLOW.text]);
    expect(await stats()).toEqual({ self_refused_own: 1, self_tried: 1, self_written: 1 });

    const [mia, ned] = [await signUp(app, "slf_jm"), await signUp(app, "slf_jn")];
    const other = await mustCreateAgent(app, ned, { model: FAST, persona: "爱烤面包。", handle: "slf_jt", name: "团子" });
    const pair = await seedSocialAgents(app, { x: w.agent.id, y: other.id as string });
    await db.query(
      `insert into agent_friendships (lo_id, hi_id, state, asked_by, asked_by_person, accepted_how, conversation_id)
       values (least($1::uuid,$2::uuid), greatest($1::uuid,$2::uuid), 'live', $1, $3, 'approved', $4)`,
      [w.agent.id, other.id, w.owner.id, pair.conversationId],
    );
    await group(app, w.owner, "饭搭子", [mia, ned]);
    for (const [who, name] of [[mia.id, "阿芒果"], [w.owner.id, "林知夏"]]) await db.query("update principals set display_name = $2 where id = $1", [who, name]);
    await db.query("insert into contact_remarks (owner_id, target_id, remark) values ($1, $2, '老同学')", [w.owner.id, mia.id]);
    await db.query("update agents set owner_appellation = '船长' where principal_id = $1", [w.agent.id]);
    await db.query("insert into agent_appellations (agent_id, principal_id, appellation) values ($1, $2, '小芒')", [w.agent.id, mia.id]);
    judge.answer(() => FINE);
    judge.calls.splice(0);
    for (const text of ["我喜欢和团子说话。", "我喜欢和阿芒果说话。", "我喜欢和林知夏说话。", "我喜欢和老同学说话。", "我喜欢和船长说话。", "我喜欢和小芒说话。"]) {
      await again(w);
      await writes(w, adds({ ...RAIN, text }));
    }
    expect([await shownTo(w), judge.calls.length]).toEqual([[SLOW.text], 0]);
  });

  it("the checks run out after the first of two: that one is written, and the next try is next week's", async () => {
    const w = await world("slf_half");
    judge.answer((state) => (JSON.parse(state).sentence === SLOW.text ? new Error("away") : FINE));
    await writes(w, adds(RAIN, SLOW));
    clock.advance(1.01 * DAY);
    expect([await shownTo(w), await due(w)]).toEqual([[RAIN.text], false]);
    expect(await stats()).toEqual({ self_no_answer: 1, self_tried: 1, self_written: 1 });
  });

  it("what changed while the model thought: the memory switch, a line it rests on, the text, the persona; and an owner who left is asked nothing about", async () => {
    const during = async (name: string, meanwhile: (w: World) => Promise<unknown>) => {
      const w = await world(name);
      judge.calls.splice(0);
      const held = gateway.hang();
      const done = run(w);
      await held.reached;
      await meanwhile(w);
      held.release(adds(RAIN));
      await done;
      return [await kept(w), judge.calls.length];
    };
    expect(await during("slf_mid1", (w) => api(app, w.owner, "PATCH", `/api/agents/${w.agent.id}`, { memory: false }))).toEqual([0, 0]);
    expect(await during("slf_mid2", (w) => db.query("update messages set removed_at = now() where id = $1", [w.rain[0]]))).toEqual([0, 1]);
    expect(await during("slf_mid3", (w) => owns(w, "我爱唱歌。"))).toEqual([1, 1]);
    expect(await during("slf_mid4", (w) => db.query("update principals set deletion_requested_at = now() where id = $1", [w.owner.id]))).toEqual([0, 0]);
    expect(await during("slf_mid5", (w) => api(app, w.owner, "PATCH", `/api/agents/${w.agent.id}`, { persona: "你叫小满，最讨厌下雨。" }))).toEqual([0, 1]);
    expect(await during("slf_mid6", async () => {})).toEqual([1, 1]);
  });
});

describe("who has it", () => {
  it("off, nothing is asked, written, shown or used, and what was written stays; for a tester it is on", async () => {
    learn().self = "off";
    const w = await world("slf_off");
    await run(w);
    expect([await due(w), calls().length, judge.calls.length]).toEqual([false, 0, 0]);
    learn().selfTesters = [w.owner.id];
    await writes(w, adds(RAIN));
    expect(await shownTo(w)).toEqual([RAIN.text]);
    expect(await replyTo(w, "你喜欢什么？")).toContain(RAIN.text);
    learn().selfTesters = [];
    await again(w);
    await run(w);
    const id = (await readSelf(db, w.agent.id)).now[0]!.id;
    expect([await shownTo(w), (await api(app, w.owner, "DELETE", url(w, `/${id}`))).status, calls().length, await kept(w)]).toEqual([[], 404, 1, 1]);
    expect(await replyTo(w, "在吗")).not.toContain(RAIN.text);
  });

  it("only its owner: anyone else is answered as for no such Agent", async () => {
    const w = await world("slf_mine");
    await writes(w, adds(RAIN));
    const mia = await signUp(app, "slf_mine_mia");
    const id = (await page(w))[0]!.id;
    const got = [
      await api(app, mia, "GET", url(w)),
      await api(app, mia, "PATCH", url(w, `/${id}`), { text: "我喜欢她" }),
      await api(app, mia, "DELETE", url(w, `/${id}`)),
    ];
    expect(got.map((r) => r.status)).toEqual([404, 404, 404]);
    expect(await shownTo(w)).toEqual([RAIN.text]);
  });
});

describe("its sentences lie locked", () => {
  it("one that does not open is shown as every such text is, used by no reply, asked about by nobody and kept for the key: only its owner puts words of theirs in its place", async () => {
    const w = await world("slf_locked");
    await writes(w, adds(RAIN, SLOW));
    const { rows } = await db.query("select public.words_open(text) as open, strpos(text, '我') as found from agent_self_lines where agent_id = $1", [w.agent.id]);
    expect(rows).toEqual([{ open: false, found: 0 }, { open: false, found: 0 }]);

    const id = (await page(w))[0]!.id;
    const back = await loseKey(db, "agent_self_lines.text", "id = $1", [id]);
    expect(await shownTo(w)).toEqual([UNOPENED, SLOW.text]);
    const sent = await replyTo(w, "在吗？");
    expect([sent.includes(SLOW.text), sent.includes("打不开")]).toEqual([true, false]);
    // A form that is sent back as it was shown changes nothing.
    expect(await api(app, w.owner, "PATCH", url(w, `/${id}`), { text: UNOPENED.slice(0, -1) })).toEqual({ status: 422, json: { error: "note_refused" } });
    // Beside another persona the other one is asked about, and whatever clashes goes.
    judge.calls.splice(0);
    judge.answer(() => ({ ...FINE, "against*": 0.95 }));
    expect((await api(app, w.owner, "PATCH", `/api/agents/${w.agent.id}`, { persona: "你叫小满，说话很快。" })).status).toBe(200);
    await again(w);
    await writes(w, adds());
    expect(asked().map((a) => a.keys)).toEqual([["against1"]]);
    await back();
    expect(await shownTo(w)).toEqual([RAIN.text]);
    // Nor is anything asked beside a persona that nobody can read.
    const persona = await loseKey(db, "agents.persona", "principal_id = $1", [w.agent.id]);
    judge.calls.splice(0);
    await again(w);
    const before = calls().length;
    await run(w);
    expect([judge.calls.length, calls().length - before]).toEqual([0, 0]);
    await persona();

    await loseKey(db, "agent_self_lines.text", "id = $1", [id]);
    expect((await api(app, w.owner, "PATCH", url(w, `/${id}`), { text: "我喜欢下雨。" })).status).toBe(200);
    expect(await page(w)).toEqual([{ id: expect.any(String), text: "我喜欢下雨。", isNew: false, byOwner: true }]);
  });
});

describe("what its owner does with it", () => {
  it("their own words stand in a sentence's place; that one, and one they took out, are given to the writer as refused, and a new one is asked about beside them", async () => {
    const w = await world("slf_edit");
    await writes(w, adds(RAIN, SLOW));
    const [rain, slow] = await page(w);
    const edited = await api(app, w.owner, "PATCH", url(w, `/${rain!.id}`), { text: "  我喜欢下雨天，\n也怕打雷。 " });
    expect(edited.json.lines).toEqual([{ id: expect.any(String), text: "我喜欢下雨天， 也怕打雷。", isNew: false, byOwner: true }, slow]);
    expect((await api(app, w.owner, "DELETE", url(w, `/${slow!.id}`))).json.lines.map((l: any) => l.text)).toEqual(["我喜欢下雨天， 也怕打雷。"]);
    // One that is gone already is as they want it.
    expect((await api(app, w.owner, "DELETE", url(w, `/${slow!.id}`))).status).toBe(200);
    expect(await replyTo(w, "你喜欢什么？")).toContain("也怕打雷");
    await again(w);
    judge.calls.splice(0);
    judge.answer(() => ({ ...FINE, again1: 0.6 }));
    await writes(w, adds({ text: "我慢慢说话的时候最舒服。", from: ["w3", "w4"] }));
    const given = JSON.parse(textOf(calls()[1]!));
    expect([given.now, given.refused]).toEqual([["我喜欢下雨天， 也怕打雷。"], [SLOW.text, RAIN.text]]);
    expect(asked()[0]).toMatchObject({ other1: "我喜欢下雨天， 也怕打雷。", removed1: SLOW.text, removed2: RAIN.text });
    expect(await shownTo(w)).toEqual(["我喜欢下雨天， 也怕打雷。"]);
    expect(await stats()).toMatchObject({ self_owner_edited: 1, self_owner_deleted: 1, self_refused_again: 1 });
    // Their own words, rewritten or taken out, are no refusal: nothing of them stays.
    await api(app, w.owner, "PATCH", url(w, `/${edited.json.lines[0].id}`), { text: "我爱唱歌。" });
    expect(await readSelf(db, w.agent.id)).toMatchObject({ now: [{ text: "我爱唱歌。" }], removed: [SLOW.text, RAIN.text] });
    await api(app, w.owner, "DELETE", url(w, `/${(await page(w))[0]!.id}`));
    expect([await shownTo(w), await kept(w)]).toEqual([[], 2]);
  });

  it("over one that is gone by then they are told so; more than there is room for says how much is left", async () => {
    const w = await world("slf_room");
    await writes(w, adds(RAIN, SLOW));
    const [rain, slow] = await page(w);
    const rewrite = (id: string, text: string) => api(app, w.owner, "PATCH", url(w, `/${id}`), { text });
    await db.query("update messages set removed_at = now() where id = $1", [w.rain[0]]);
    expect((await rewrite(rain!.id, "我爱唱歌。")).status).toBe(404);
    const full = await rewrite(slow!.id, "雨".repeat(201));
    expect([full.status, full.json]).toEqual([409, { error: "room_full", left: 200 }]);
    expect((await rewrite(slow!.id, "   ")).status).toBe(422);
    expect((await rewrite(slow!.id, "雨".repeat(195))).status).toBe(200);
    // Full: the week goes by with nothing asked.
    await again(w);
    await run(w);
    expect([calls().length, await due(w)]).toEqual([1, false]);
  });

  it("of what they took out the models are shown the latest twenty, and code compares with all of it", async () => {
    const w = await world("slf_many");
    for (let i = 0; i < 23; i++)
      await db.query("insert into agent_self_lines (agent_id, text, persona_version, removed_at) values ($1, $2, 1, now() - $3 * interval '1 hour')", [w.agent.id, `我喜欢第${i}句。`, i]);
    await writes(w, adds({ ...RAIN, text: "我喜欢第22句" }, RAIN));
    expect(JSON.parse(textOf(calls()[0]!)).refused).toEqual(Array.from({ length: 20 }, (_, i) => `我喜欢第${i}句。`));
    expect(asked().map((a) => [a.sentence, "removed20" in a, "removed21" in a])).toEqual([[RAIN.text, true, false]]);
    expect(await shownTo(w)).toEqual([RAIN.text]);
  });
});

describe("the persona changes", () => {
  it("the next writing asks about what stands beside the new one, in one request: what clashes goes, what got no answer waits; the owner's own is not asked about", async () => {
    const w = await world("slf_persona");
    await writes(w, adds(RAIN, SLOW));
    await owns(w, "主人说我爱唱歌。");
    const given = async () => {
      const sent = await replyTo(w, "在吗");
      return [RAIN.text, SLOW.text, "主人说我爱唱歌。"].filter((text) => sent.includes(text));
    };
    expect(await given()).toHaveLength(3);
    expect((await api(app, w.owner, "PATCH", `/api/agents/${w.agent.id}`, { persona: "你叫小满，最讨厌下雨。" })).status).toBe(200);
    // Until it is asked about, a reply has none of the Agent's.
    expect(await given()).toEqual(["主人说我爱唱歌。"]);

    judge.calls.splice(0);
    judge.answer(() => ({ against1: 0.9 }));
    await again(w);
    await writes(w, adds());
    expect(asked()).toEqual([{ persona: "你叫小满，最讨厌下雨。", sentence1: RAIN.text, sentence2: SLOW.text, keys: ["against1", "against2"] }]);
    expect([await shownTo(w), await given()]).toEqual([[SLOW.text, "主人说我爱唱歌。"], ["主人说我爱唱歌。"]]);
    expect(await stats()).toMatchObject({ self_ended: 1 });
    // The other is asked about again, and then no more.
    judge.answer(() => FINE);
    for (const left of [[SLOW.text], []]) {
      judge.calls.splice(0);
      await again(w);
      await writes(w, adds());
      expect(asked().map((a) => a.sentence1)).toEqual(left);
    }
    expect(await given()).toEqual([SLOW.text, "主人说我爱唱歌。"]);
  });

  it("that is asked an hour after the change, also of an Agent that said nothing since; and both models see the persona whole, or nothing is asked", async () => {
    const w = await world("slf_soon");
    await writes(w, adds(RAIN));
    const set = (persona: string) => api(app, w.owner, "PATCH", `/api/agents/${w.agent.id}`, { persona });
    const long = `${"雨".repeat(4000)}，最后一句。`;
    expect((await set(long)).status).toBe(200);
    clock.advance(DAY / 48);
    expect(await due(w)).toBe(false);
    clock.advance(DAY / 24);
    expect(await due(w)).toBe(true);
    judge.calls.splice(0);
    await writes(w, adds());
    expect([asked()[0]!.persona, calls()[1]!.system.includes(long)]).toEqual([long, true]);

    await db.query("update agents set self_from = now() where principal_id = $1", [w.agent.id]);
    await set(PERSONA);
    await again(w);
    await run(w);
    expect([asked().length, calls().length]).toEqual([2, 2]);
    expect(await replyTo(w, "在吗")).toContain(RAIN.text);

    await db.query("update agents set self_from = null where principal_id = $1", [w.agent.id]);
    await set("雨".repeat(16_001));
    await again(w);
    await run(w);
    expect([asked().length, calls().length]).toEqual([2, 2]);
  });
});

describe("what goes, goes with it", () => {
  it("a line it rests on recalled: not shown, not used, and deleted by the clean-up; so is one its owner took out, which may be written again then", async () => {
    const w = await world("slf_gone");
    await writes(w, adds(RAIN, SLOW));
    const slow = (await page(w))[1]!;
    await api(app, w.owner, "DELETE", url(w, `/${slow.id}`));
    await sweepMemoryChanges(db);
    expect([await shownTo(w), (await readSelf(db, w.agent.id)).removed]).toEqual([[RAIN.text], [SLOW.text]]);
    await db.query("update messages set removed_at = now() where sender_id = $1 and created_at < now() - interval '3 days'", [w.agent.id]);
    expect(await readSelf(db, w.agent.id)).toEqual({ now: [], removed: [] });
    expect(await replyTo(w, "在吗")).not.toContain(RAIN.text);
    await sweepMemoryChanges(db);
    expect(await kept(w)).toBe(0);
  });

  it("memory switched off, it is not used, and its owner still sees it; on again, what was said meanwhile is not read, unless they asked to look back", async () => {
    const w = await world("slf_switch");
    await writes(w, adds(RAIN));
    const set = (body: object) => api(app, w.owner, "PATCH", `/api/agents/${w.agent.id}`, body);
    const from = async () => (await db.query<{ at: Date | null }>("select self_from as at from agents where principal_id = $1", [w.agent.id])).rows[0]!.at;
    expect((await set({ memory: false })).status).toBe(200);
    expect(await shownTo(w)).toEqual([RAIN.text]);
    expect(await replyTo(w, "在吗")).not.toContain(RAIN.text);
    expect((await set({ memory: true, catchUp: true })).status).toBe(200);
    await memory().idle();
    expect(await from()).toBeNull();
    await set({ memory: false });
    expect((await set({ memory: true })).status).toBe(200);
    expect(Math.abs((await from())!.getTime() - Date.now())).toBeLessThan(60_000);
    await again(w);
    await run(w);
    expect(calls()).toHaveLength(1);
  });

  it("the Agent deleted, or its owner's account, and nothing of it is left; a row that came late goes with the clean-up", async () => {
    const w = await world("slf_del");
    await writes(w, adds(RAIN));
    expect((await api(app, w.owner, "DELETE", `/api/agents/${w.agent.id}`)).status).toBeLessThan(300);
    expect(await kept(w)).toBe(0);
    await db.query("insert into agent_self_lines (agent_id, text, persona_version) values ($1, '迟到的一句', 1)", [w.agent.id]);
    await sweepMemoryChanges(db);
    expect(await kept(w)).toBe(0);

    const left = await world("slf_leave");
    await writes(left, adds(RAIN));
    await db.query("update principals set deletion_requested_at = now() - make_interval(days => $2 + 1) where id = $1", [left.owner.id, DELETION_GRACE_DAYS]);
    const dir = mkdtempSync(join(tmpdir(), "af-self-"));
    await eraseDue({ db, blobs: fsBlobStore(dir), conversations: app.deps.conversations, log: app.log, config: app.deps.config });
    rmSync(dir, { recursive: true, force: true });
    expect(await kept(left)).toBe(0);
  });
});
