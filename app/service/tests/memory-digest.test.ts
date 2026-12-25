import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readPlaced } from "../src/agents/summary/store.ts";
import { applyOps, confirmChange, proposeUnlocks, undoChange, vaultKey } from "../src/memory/apply.ts";
import { runDigestJob } from "../src/memory/digest.ts";
import { settled } from "../src/memory/stats.ts";
import { sweepMemoryChanges } from "../src/memory/sweep.ts";
import { api, signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge, type ScriptedAnswers } from "./helpers/judge.ts";
import { FAST, flagHelpers, JUDGE, MIN, textOf } from "./helpers/memory-flags.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { closeAllSockets } from "./helpers/ws.ts";

/**
 * What an Agent learned, mentioned in passing (越用越懂你 T0.4; docs/design/2026-12-23-weekly-note-at-delivery.md; src/memory/digest.ts):
 * right after its reply to its owner one memory call sees the talk and what it learned on earlier days, and says a few words of its own or
 * nothing. Once in seven of the owner's days, one try a day, across restarts and processes; inert afterwards but for the Agent's next
 * reply, which is told that it said so; nothing of it outlives a note taken back, the memory switch, or 以后不用说.
 */
const gateway = scriptedGateway();
const judge = scriptedJudge();
const { app, db, clock } = useApp({ env: SITE_ENV, models: gateway, judge, agentWorker: false, memory: true, config: { judge: JUDGE } });
const { memory, say } = flagHelpers({ app, db, clock, gateway });
const learn = () => app.deps.config.memory.learn;
const PERSONA = "你是一个说话简洁的助手，名叫小结测试。";
const WORDS = "对了，我还记得你不吃香菜，周五要交稿。";
const NOT_NOW = JSON.stringify({ say: null });
/** What marks the one call among the recorded ones: a phrase of its instructions no other call has. */
const MARK = "顺口提一句";

let first = 0;
beforeEach(async () => {
  clock.reset();
  first = gateway.calls.length;
  judge.calls.splice(0);
  judge.answer((_s, qs): ScriptedAnswers => (qs[0]!.key === "d0" ? { d0: 0.1 } : { sort: 0.05 }));
  await db.query("delete from memory_stats");
  learn().digest = "testers";
  learn().digestTesters = [];
  await memory().resume();
});
afterEach(async () => {
  learn().digest = "testers";
  learn().digestTesters = [];
  await closeAllSockets();
  await memory().idle();
  expect(gateway.pending()).toBe(0);
});

const digestCalls = () => gateway.calls.slice(first).filter((c) => c.system.includes(MARK));
const replyCalls = () => gateway.calls.slice(first).filter((c) => !c.system.includes(MARK) && !c.system.includes("记忆整理员"));
async function stats(): Promise<Record<string, number>> {
  await memory().idle();
  await settled();
  const { rows } = await db.query<{ name: string; n: number }>("select name, sum(n)::int as n from memory_stats where name like 'digest_%' group by name order by name");
  return Object.fromEntries(rows.map((r) => [r.name, r.n]));
}
async function owned(name: string, over: { tester?: boolean; persona?: string } = {}) {
  const owner = await signUp(app, name);
  const agent = await mustCreateAgent(app, owner, { model: FAST, persona: over.persona ?? PERSONA });
  if (over.tester !== false) learn().digestTesters = [...learn().digestTesters, owner.id];
  return { owner, agent, conv: agent.conversationId as string };
}
type Owned = Awaited<ReturnType<typeof owned>>;
/** A note a review of this Agent's wrote (or, `op` replace, corrected), `days` days ago: the note, and the record of the change. */
async function learnt(w: Owned, text: string, over: { days?: number; vault?: boolean; op?: "add" | "replace"; kind?: "owner" | "self"; written?: number } = {}): Promise<string> {
  const { days = 2, vault = false, op = "add", kind = "owner" } = over;
  const id = (await db.query<{ id: string }>(
    `insert into ${kind === "owner" ? "owner_notes (owner_id" : "agent_notes (agent_id"}, text, origin, vault, created_at, updated_at)
     values ($1, $2, 'review', $3, now() - $4::int * interval '1 day', now() - $5::int * interval '1 day') returning id`,
    [kind === "owner" ? w.owner.id : w.agent.id, text, vault, over.written ?? days, days],
  )).rows[0]!.id;
  await db.query(
    `insert into memory_changes (owner_id, agent_id, conversation_id, status, ops, phase, created_at)
     values ($1, $2, $3, 'applied', $4::jsonb, 'rest', now() - $5::int * interval '1 day')`,
    [w.owner.id, w.agent.id, w.conv, JSON.stringify([{ op, kind, noteId: id, before: null, after: text }]), days],
  );
  return id;
}
/** The owner says `text`, the Agent answers `answer`; `mention`: what the one call answers then (null: none may be made). */
async function exchange(w: Owned, text: string, answer: string, mention: string | null = null): Promise<void> {
  await say(w.owner, w.conv, text);
  gateway.reply(answer);
  if (mention !== null) gateway.reply(mention);
  expect(await app.agentWorker.runOnce()).toBe(true);
  await memory().idle();
}
/** As `exchange`, with `meanwhile` happening between the one call's start and its answer. */
async function exchangeWhile(w: Owned, text: string, answer: string, mention: string, meanwhile: () => Promise<unknown>): Promise<void> {
  await say(w.owner, w.conv, text);
  gateway.reply(answer);
  const held = gateway.hang();
  expect(await app.agentWorker.runOnce()).toBe(true);
  await held.reached;
  await meanwhile();
  held.release(mention);
  await memory().idle();
}
const mentions = (text: string) => JSON.stringify({ say: text });
const rowsOf = async (w: Owned) =>
  (await db.query<{ id: string; text: string | null; items_total: number; said: boolean; items: number }>(
    `select d.id, d.text, d.items_total, d.delivered_at is not null as said, (select count(*)::int from lesson_digest_items i where i.digest_id = d.id) as items
       from lesson_digests d where d.agent_id = $1 order by d.week`,
    [w.agent.id],
  )).rows;
/** `days` days pass: every mention, try and learned thing of this Agent's is that much older. */
async function age(w: Owned, days: number): Promise<void> {
  await db.query("update lesson_digests set week = week - $2::int, created_at = created_at - $2::int * interval '1 day', delivered_at = delivered_at - $2::int * interval '1 day' where agent_id = $1", [w.agent.id, days]);
  await db.query("update memory_changes set created_at = created_at - $2::int * interval '1 day' where agent_id = $1", [w.agent.id, days]);
}
const wire = async (w: Owned) => (await api(app, w.owner, "GET", `/api/conversations/${w.conv}/messages`)).json.messages as Array<Record<string, any>>;
const cards = async (w: Owned) => (await wire(w)).filter((m) => m.system?.event === "learned_week");
async function mentioned(name: string) {
  const w = await owned(name);
  const ids = [await learnt(w, "不吃香菜"), await learnt(w, "周五要交稿")];
  await exchange(w, "在吗", "在。", mentions(WORDS));
  return { w, ids };
}

describe("what an Agent learned, mentioned after its reply", () => {
  it("one thing learned on an earlier day is enough: one call that sees the talk and the notes, and its words follow the reply it was made after", async () => {
    const w = await owned("dg_say");
    const id = await learnt(w, "周五要交稿");
    await exchange(w, "在吗", "在。", mentions(WORDS));
    expect(digestCalls()).toHaveLength(1);
    const call = digestCalls()[0]!;
    expect(call.system).toContain("小结测试");
    const sent = JSON.parse(textOf(call));
    expect(sent.talk).toEqual([{ who: "owner", text: "在吗" }, { who: "you", text: "在。" }]);
    expect(sent.learned).toEqual([{ text: "周五要交稿", on: expect.stringMatching(/^\d{4} 年 \d+ 月 \d+ 日$/) }]);

    const all = await wire(w);
    const at = all.findIndex((m) => m.system?.event === "learned_week");
    expect(all[at - 1]!.text).toBe("在。");
    expect(all[at]!.system.card).toEqual({ text: WORDS, items: [{ kind: "owner", id, text: "周五要交稿" }], vault: 0, muted: false });
    // Stored in the chat: the id and a fixed title alone, never the words or a note.
    const [row] = await rowsOf(w);
    const stored = (await db.query<{ body: Record<string, unknown> }>("select body from messages where conversation_id = $1 and body ->> 'event' = 'learned_week'", [w.conv])).rows;
    expect(stored).toEqual([{ body: { event: "learned_week", actorId: w.agent.id, digestId: row!.id, text: "最近记下的" } }]);
    expect(row).toEqual({ id: row!.id, text: WORDS, items_total: 1, said: true, items: 1 });
    expect(await stats()).toEqual({ digest_said: 1 });
  });

  it("a correction of an old note counts, whenever the note was first written; the newest three are given, in the order they were learned", async () => {
    const w = await owned("dg_three");
    await learnt(w, "住在杭州", { days: 9 });
    await learnt(w, "养了一只猫", { days: 5 });
    await learnt(w, "回答要短", { days: 4, kind: "self" });
    await learnt(w, "改成每周四开会", { days: 3, op: "replace", written: 90 });
    await exchange(w, "在吗", "在。", mentions(WORDS));
    expect(JSON.parse(textOf(digestCalls()[0]!)).learned.map((l: { text: string }) => l.text)).toEqual(["养了一只猫", "回答要短", "改成每周四开会"]);
    expect((await rowsOf(w))[0]).toMatchObject({ items_total: 3, items: 3 });
  });

  it("nothing is asked for what was learned today, what the owner typed in or rewrote by hand, a note in the vault, or a dream's tidying: with only those there is no call", async () => {
    const w = await owned("dg_none");
    await learnt(w, "刚刚说的", { days: 0 });
    await learnt(w, "银行卡密码是一二三四", { vault: true });
    await db.query("insert into owner_notes (owner_id, text, origin, created_at, updated_at) values ($1, '主人自己写的', 'owner', now() - interval '2 days', now() - interval '2 days')", [w.owner.id]);
    const rewritten = await learnt(w, "周五要交稿");
    expect((await api(app, w.owner, "PATCH", `/api/memory/notes/${rewritten}`, { text: "周六要交稿", vault: false })).status).toBe(200);
    const tidied = await learnt(w, "梦里改写的");
    await db.query("update memory_changes set phase = 'dream' where agent_id = $1 and ops -> 0 ->> 'noteId' = $2", [w.agent.id, tidied]);
    await exchange(w, "在吗", "在。");
    expect(digestCalls()).toHaveLength(0);
    expect(await rowsOf(w)).toEqual([]);

    // Beside something it may mention, a note in the vault is not even counted.
    await learnt(w, "住在杭州");
    await exchange(w, "今天呢", "也在。", mentions(WORDS));
    expect(textOf(digestCalls()[0]!)).not.toMatch(/银行卡|vault|保险箱|刚刚说的|主人自己写的|梦里改写的|交稿/);
  });

  it("how its owner wants it to speak goes with the call: its own notes, never one in the vault", async () => {
    const w = await owned("dg_wishes");
    await learnt(w, "以后都用敬语", { kind: "self", days: 40 });
    await learnt(w, "密语是芝麻开门", { kind: "self", days: 40, vault: true });
    await learnt(w, "住在杭州");
    await exchange(w, "在吗", "在。", mentions(WORDS));
    const sent = JSON.parse(textOf(digestCalls()[0]!));
    expect(sent.wishes).toEqual(["以后都用敬语"]);
    expect(textOf(digestCalls()[0]!)).not.toContain("芝麻开门");
  });
});

describe("when it does not fit, or goes wrong, nothing is said", () => {
  it("not now: nothing appears, and it is not asked again that day; the next day it is", async () => {
    const w = await owned("dg_later");
    await learnt(w, "不吃香菜");
    await exchange(w, "我今天被裁了", "先坐一会儿，我在。", NOT_NOW);
    expect(await cards(w)).toEqual([]);
    expect(await stats()).toEqual({ digest_not_now: 1 });
    await exchange(w, "嗯", "我在。");
    expect(digestCalls()).toHaveLength(1);
    await age(w, 1);
    await exchange(w, "今天好多了", "那就好。", mentions(WORDS));
    expect(await cards(w)).toHaveLength(1);
  });

  it("an answer that is no such object, empty words, words too long for a passing remark, and a failed call: nothing, and one call a day", async () => {
    for (const [name, answer] of [["dg_bad1", WORDS], ["dg_bad2", mentions("  ")], ["dg_bad3", mentions("字".repeat(3001))], ["dg_bad4", JSON.stringify({ words: WORDS })]] as const) {
      const w = await owned(name);
      await learnt(w, "不吃香菜");
      await exchange(w, "在吗", "在。", answer);
      await exchange(w, "再问一句", "你说。");
      expect(await cards(w)).toEqual([]);
      expect((await rowsOf(w)).map((r) => [r.text, r.said])).toEqual([[null, false]]);
    }
    const w = await owned("dg_fail");
    await learnt(w, "不吃香菜");
    await say(w.owner, w.conv, "在吗");
    gateway.reply("在。").fail("provider_unavailable");
    expect(await app.agentWorker.runOnce()).toBe(true);
    await memory().idle();
    await exchange(w, "再问一句", "你说。");
    expect(await cards(w)).toEqual([]);
    expect(digestCalls()).toHaveLength(5);
    expect(await stats()).toEqual({ digest_dropped: 5 });
  });

  it("a note of it taken back while the call was made: what it wrote is not said", async () => {
    const w = await owned("dg_gone");
    const id = await learnt(w, "不吃香菜");
    await learnt(w, "周五要交稿");
    await exchangeWhile(w, "在吗", "在。", mentions(WORDS), () => db.query("delete from owner_notes where id = $1", [id]));
    expect(await cards(w)).toEqual([]);
    expect(await stats()).toEqual({ digest_dropped: 1 });
  });

  it("a line it was given is recalled, or a new topic is begun, while the call was made: what it wrote is not said; nor is anything asked once a new topic has begun", async () => {
    const recalled = await owned("dg_recall");
    await learnt(recalled, "不吃香菜");
    learn().digestTesters = [];
    await exchange(recalled, "刚跟他吵了一架", "我在听。");
    const { seq } = (await db.query<{ seq: string }>("select max(seq)::text as seq from messages where conversation_id = $1 and sender_id = $2", [recalled.conv, recalled.owner.id])).rows[0]!;
    learn().digestTesters = [recalled.owner.id];
    await exchangeWhile(recalled, "没事了", "好。", mentions(WORDS), async () =>
      expect((await api(app, recalled.owner, "POST", `/api/conversations/${recalled.conv}/messages/${seq}/recall`, {})).status).toBe(200),
    );
    expect(textOf(digestCalls()[0]!)).toContain("吵了一架");
    expect(await cards(recalled)).toEqual([]);

    const moved = await owned("dg_topic");
    await learnt(moved, "不吃香菜");
    const begin = async () => expect((await api(app, moved.owner, "POST", `/api/conversations/${moved.conv}/topic`)).status).toBe(201);
    await exchangeWhile(moved, "在吗", "在。", mentions(WORDS), begin);
    expect(await cards(moved)).toEqual([]);
    expect(await stats()).toEqual({ digest_dropped: 2 });

    // The new topic is already there when the moment is looked at: no call, and the day's try is not used up.
    await age(moved, 1);
    memory().noted(moved.agent.id, moved.conv);
    await memory().idle();
    expect(digestCalls()).toHaveLength(2);
    expect(await rowsOf(moved)).toHaveLength(1);
  });

  it("the owner already said the next thing: it does not come between their words and the answer to them", async () => {
    const w = await owned("dg_on");
    await learnt(w, "不吃香菜");
    await exchangeWhile(w, "在吗", "在。", mentions(WORDS), () => say(w.owner, w.conv, "帮我看个东西"));
    expect(await cards(w)).toEqual([]);
    gateway.reply("好，发来。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    await memory().idle();
    expect(await cards(w)).toEqual([]);
    expect(digestCalls()).toHaveLength(1);
  });

  it("not after a reply its owner stopped, nor under one that waits for their choice", async () => {
    const w = await owned("dg_stop");
    await learnt(w, "不吃香菜");
    learn().digestTesters = [];
    await exchange(w, "在吗", "在。");
    learn().digestTesters = [w.owner.id];
    for (const mark of [{ stopped: true }, { card: { question: "要哪个？", options: ["甲", "乙"] } }]) {
      await db.query("update messages set body = body || $2::jsonb where conversation_id = $1 and sender_id = $3 and kind = 'text'", [w.conv, JSON.stringify(mark), w.agent.id]);
      memory().noted(w.agent.id, w.conv);
      await memory().idle();
      await db.query("update messages set body = body - $2::text where conversation_id = $1", [w.conv, Object.keys(mark)[0]]);
    }
    expect(digestCalls()).toHaveLength(0);
    // The same reply without either: the moment is there.
    gateway.reply(NOT_NOW);
    memory().noted(w.agent.id, w.conv);
    await memory().idle();
    expect(digestCalls()).toHaveLength(1);
  });

  it("not after words nobody asked for: only after a reply to its owner, in their own conversation", async () => {
    const w = await owned("dg_unasked");
    await learnt(w, "不吃香菜");
    await exchange(w, "在吗", "在。", NOT_NOW);
    await age(w, 1);
    // The same reply, had the Agent spoken by itself.
    await db.query("update agent_runs set lane = 'proactive' where agent_id = $1 and purpose = 'reply'", [w.agent.id]);
    memory().noted(w.agent.id, w.conv);
    await memory().idle();
    expect(digestCalls()).toHaveLength(1);
  });
});

describe("once, and to whom", () => {
  it("seven of the owner's days apart, each time only what was learned since", async () => {
    const { w } = await mentioned("dg_week");
    await exchange(w, "还有", "你说。");
    await age(w, 6);
    await learnt(w, "喜欢爬山", { days: 1 });
    await exchange(w, "今天呢", "也在。");
    expect(digestCalls()).toHaveLength(1);
    await age(w, 1);
    await exchange(w, "又来了", "在。", mentions("对了，你喜欢爬山，我记着呢。"));
    expect(digestCalls()).toHaveLength(2);
    expect(JSON.parse(textOf(digestCalls()[1]!)).learned.map((l: { text: string }) => l.text)).toEqual(["喜欢爬山"]);
    expect(await cards(w)).toHaveLength(2);
    // Nothing new since: nothing to say, whatever the day.
    await age(w, 7);
    await exchange(w, "在不在", "在。");
    expect(digestCalls()).toHaveLength(2);
  });

  it("the week runs from the day it was said, not from the day it was made; what was learned in between was not in it, and can be mentioned next", async () => {
    const w = await owned("dg_from");
    await learnt(w, "喜欢爬山", { days: 3 });
    // Made eight days ago, said yesterday (as a row of the form before this one may be, or one made just before midnight).
    await db.query(
      `insert into lesson_digests (agent_id, owner_id, week, items_total, created_at, delivered_at)
       values ($1, $2, (now() at time zone 'UTC')::date - 8, 0, now() - interval '8 days', now() - interval '1 day')`,
      [w.agent.id, w.owner.id],
    );
    await exchange(w, "在吗", "在。");
    await age(w, 5);
    await exchange(w, "今天呢", "也在。");
    expect(digestCalls()).toHaveLength(0);
    await age(w, 1);
    await exchange(w, "又来了", "在。", mentions(WORDS));
    expect(digestCalls()).toHaveLength(1);
    expect(JSON.parse(textOf(digestCalls()[0]!)).learned.map((l: { text: string }) => l.text)).toEqual(["喜欢爬山"]);
    expect(await cards(w)).toHaveLength(1);
  });

  it("two processes, or a restart in the middle of the call: the day's one try is taken in the database, so it is asked and said once", async () => {
    const w = await owned("dg_two");
    await learnt(w, "不吃香菜");
    // The reply is posted with the feature closed, so the two "processes" below both start from the same moment.
    learn().digestTesters = [];
    await exchange(w, "在吗", "在。");
    learn().digestTesters = [w.owner.id];
    const deps = { db, config: app.deps.config, models: gateway, judge, log: app.log, inFlight: new Set<string>(), conversations: app.deps.conversations, now: Date.now };
    const job = { kind: "digest", agentId: w.agent.id, conversationId: w.conv } as const;
    gateway.reply(mentions(WORDS));
    const ctx = { closing: new AbortController().signal };
    await Promise.all([runDigestJob(deps as never, job, ctx), runDigestJob(deps as never, job, ctx)]);
    expect(digestCalls()).toHaveLength(1);
    expect(await cards(w)).toHaveLength(1);
    expect(await stats()).toEqual({ digest_said: 1 });

    // Stopped after the try was taken and before anything was said: that day it stays quiet.
    const late = await owned("dg_two_b");
    await learnt(late, "住在杭州");
    await db.query("insert into lesson_digests (agent_id, owner_id, week, items_total) values ($1, $2, (now() at time zone 'UTC')::date, 0)", [late.agent.id, late.owner.id]);
    await exchange(late, "在吗", "在。");
    expect(digestCalls()).toHaveLength(1);
  });

  it("not for an owner who is no tester, not with it off, not for an Agent told 以后不用说, nor one without a persona, nor one another program speaks for; open to everyone, for anyone", async () => {
    const outsider = await owned("dg_out", { tester: false });
    const muted = await owned("dg_muted");
    const plain = await owned("dg_plain");
    const external = await owned("dg_ext");
    for (const w of [outsider, muted, plain, external]) await learnt(w, "不吃香菜");
    expect((await api(app, muted.owner, "PATCH", `/api/agents/${muted.agent.id}`, { learnedDigest: false })).status).toBe(200);
    await db.query("update agents set persona = '' where principal_id = $1", [plain.agent.id]);
    for (const w of [outsider, muted, plain]) await exchange(w, "在吗", "在。");
    await exchange(external, "在吗", "在。", NOT_NOW);
    await age(external, 1);
    await db.query("update agents set producer = 'external', model_source = null, site_model_id = null where principal_id = $1", [external.agent.id]);
    memory().noted(external.agent.id, external.conv);
    await memory().idle();
    expect(digestCalls()).toHaveLength(1);
    expect(await stats()).toEqual({ digest_muted: 1, digest_not_now: 1 });
    // Saying it again counts nothing; someone else's Agent is not there to be told.
    expect((await api(app, muted.owner, "PATCH", `/api/agents/${muted.agent.id}`, { learnedDigest: false })).status).toBe(200);
    expect((await api(app, outsider.owner, "PATCH", `/api/agents/${muted.agent.id}`, { learnedDigest: false })).status).toBe(404);
    expect(await stats()).toEqual({ digest_muted: 1, digest_not_now: 1 });

    learn().digest = "off";
    await exchange(outsider, "在吗", "在。");
    expect(digestCalls()).toHaveLength(1);
    learn().digest = "on";
    learn().digestTesters = [];
    await exchange(outsider, "还在吗", "在。", mentions(WORDS));
    expect(await cards(outsider)).toHaveLength(1);
  });
});

describe("what is left of it afterwards", () => {
  it("the Agent's next reply is told that it said so, and only that one; no review and no summary reads it", async () => {
    const { w } = await mentioned("dg_inert");
    const reviewsBefore = gateway.calls.length;
    await exchange(w, "不对，是周六", "记错了，是周六。");
    const next = JSON.stringify(replyCalls().at(-1));
    expect(next).toContain("mentioned");
    expect(next).toContain(WORDS);
    await exchange(w, "好", "好。");
    expect(JSON.stringify(replyCalls().at(-1))).not.toContain(WORDS);

    gateway.reply(JSON.stringify({ ops: [] }));
    clock.advance(10 * MIN);
    await memory().idle();
    const review = gateway.calls.slice(reviewsBefore).find((c) => c.system.includes("记忆整理员"))!;
    expect(textOf(review)).not.toContain(WORDS);
    expect(textOf(review)).not.toContain("最近记下的");
    const placed = await readPlaced(db, { agentId: w.agent.id, ownerId: w.owner.id, conversationId: w.conv, group: false }, 0, 1_000_000, 100);
    expect(placed.length).toBeGreaterThan(0);
    expect(JSON.stringify(placed)).not.toMatch(/最近记下的|我还记得/);
  });

  it("a note of it taken back or changed: the words are no longer sent, nor told the Agent, and the clean-up clears them even with it off; the notes still there stay", async () => {
    const { w, ids } = await mentioned("dg_after");
    expect((await cards(w))[0]!.system.card.text).toBe(WORDS);
    expect((await api(app, w.owner, "PATCH", `/api/memory/notes/${ids[1]}`, { text: "周六要交稿" })).status).toBe(200);
    let card = (await cards(w))[0]!.system.card;
    expect(card.text).toBeNull();
    // (The corrected note is sorted again: listed as it reads now, or counted in the vault — never as it read.)
    expect(card.items.length + card.vault).toBe(2);
    expect(JSON.stringify(card)).not.toContain("周五要交稿");
    await exchange(w, "嗯", "好。");
    expect(JSON.stringify(replyCalls().at(-1))).not.toContain(WORDS);
    expect((await api(app, w.owner, "DELETE", `/api/memory/notes/${ids[0]}`)).status).toBeLessThan(300);
    card = (await cards(w))[0]!.system.card;
    expect(card.items.map((i: { id: string }) => i.id)).not.toContain(ids[0]);
    expect((await rowsOf(w))[0]!.text).toBe(WORDS);
    learn().digest = "off";
    await sweepMemoryChanges(db);
    expect((await rowsOf(w))[0]).toMatchObject({ text: null, said: true });
    // Every note gone: nothing of the notice is sent.
    expect((await api(app, w.owner, "DELETE", `/api/memory/notes/${ids[1]}`)).status).toBeLessThan(300);
    expect(await cards(w)).toEqual([]);
  });

  it("an unlock or a correction that is undone after it was mentioned: the note is as it was before, its old time included, and the words made from what was undone are gone", async () => {
    const rooms = { owner: 2000, self: 3000, hearsay: 2000 };
    const who = (w: Owned) => ({ ownerId: w.owner.id as string, agentId: w.agent.id as string });
    const wordsGone = async (w: Owned) => {
      expect((await cards(w))[0]!.system.card.text).toBeNull();
      await exchange(w, "嗯", "好。");
      expect(JSON.stringify(replyCalls().at(-1))).not.toContain(WORDS);
      await sweepMemoryChanges(db);
      expect((await rowsOf(w))[0]).toMatchObject({ text: null, said: true });
    };

    const opened = await owned("dg_unlock");
    const secret = await learnt(opened, "年底想换工作", { vault: true });
    const unlock = (await db.tx((t) => proposeUnlocks(t, who(opened), opened.conv, [{ kind: "owner", id: secret }])))!;
    expect(await db.tx((t) => confirmChange(t, opened.owner.id, unlock, rooms))).toHaveLength(1);
    await exchange(opened, "在吗", "在。", mentions(WORDS));
    expect((await cards(opened))[0]!.system.card.text).toBe(WORDS);
    expect(await db.tx((t) => undoChange(t, opened.owner.id, unlock, rooms))).toBe("undone");
    expect((await cards(opened))[0]!.system.card).toMatchObject({ items: [], vault: 1 });
    await wordsGone(opened);

    const put = await owned("dg_uncorrect");
    const due = await learnt(put, "周五要交稿", { days: 5 });
    const corrected = (await db.tx((t) =>
      applyOps(t, { ...who(put), sharedNotes: true, kinds: new Set(["owner", "self"] as const) }, [{ op: "replace", ref: "n1", text: "周六要交稿" }], new Map([["n1", { kind: "owner" as const, id: due }]]), {
        conversationId: put.conv, originConversationId: put.conv, status: "applied", vaults: new Map([[vaultKey("owner", "周六要交稿"), { vault: false, unsure: false }]]), duplicates: new Set(), rooms,
      }),
    ))!.changeId!;
    await db.query("update memory_changes set created_at = created_at - interval '1 day' where id = $1", [corrected]);
    await exchange(put, "在吗", "在。", mentions(WORDS));
    expect(JSON.parse(textOf(digestCalls().at(-1)!)).learned.map((l: { text: string }) => l.text)).toEqual(["周六要交稿"]);
    expect((await cards(put))[0]!.system.card.text).toBe(WORDS);
    expect(await db.tx((t) => undoChange(t, put.owner.id, corrected, rooms))).toBe("undone");
    expect((await cards(put))[0]!.system.card.items).toEqual([{ kind: "owner", id: due, text: "周五要交稿" }]);
    await wordsGone(put);
  });

  it("memory switched off: the rows are deleted in the switch, and the notice is sent to nobody", async () => {
    const { w } = await mentioned("dg_switch");
    expect(await cards(w)).toHaveLength(1);
    expect((await api(app, w.owner, "PATCH", `/api/agents/${w.agent.id}`, { memory: false })).status).toBe(200);
    expect(await rowsOf(w)).toEqual([]);
    expect(await cards(w)).toEqual([]);
  });

  it("以后不用说: the card says it is muted, nothing more is asked, and it is one PATCH back", async () => {
    const { w } = await mentioned("dg_mute");
    // The Agent as its owner reads it says so too: how the owner's other devices, told that the Agent changed, learn of it.
    const said = async () => [(await api(app, w.owner, "GET", `/api/agents/${w.agent.id}`)).json.learnedDigest, (await api(app, w.owner, "GET", "/api/agents")).json.agents[0].learnedDigest];
    expect(await said()).toEqual([true, true]);
    expect(await api(app, w.owner, "PATCH", `/api/agents/${w.agent.id}`, { learnedDigest: false })).toMatchObject({ status: 200, json: { learnedDigest: false } });
    expect(await said()).toEqual([false, false]);
    expect((await cards(w))[0]!.system.card.muted).toBe(true);
    await age(w, 7);
    await learnt(w, "喜欢爬山", { days: 1 });
    await exchange(w, "在吗", "在。");
    expect(digestCalls()).toHaveLength(1);
    expect((await api(app, w.owner, "PATCH", `/api/agents/${w.agent.id}`, { learnedDigest: true })).status).toBe(200);
    expect((await cards(w))[0]!.system.card.muted).toBe(false);
  });

  it("rows of the form before this one: one written and never said is never said and goes with the clean-up; one that was said shows its notes without the words, which nothing proves still hold, and starts the week", async () => {
    const w = await owned("dg_old");
    const id = await learnt(w, "不吃香菜", { days: 3 });
    const old = async (daysAgo: number, said: boolean) => {
      const row = (await db.query<{ id: string }>(
        `insert into lesson_digests (agent_id, owner_id, week, text, items_total, created_at, delivered_at)
         values ($1, $2, (now() at time zone 'UTC')::date - $3::int, '这周我记住了你不吃香菜。', 1, now() - $3::int * interval '1 day', case when $4 then now() - $3::int * interval '1 day' end) returning id`,
        [w.agent.id, w.owner.id, daysAgo, said],
      )).rows[0]!.id;
      await db.query("insert into lesson_digest_items (digest_id, owner_note_id) values ($1, $2)", [row, id]);
      return row;
    };
    const unsaid = await old(3, false);
    await exchange(w, "在吗", "在。", NOT_NOW);
    expect(await cards(w)).toEqual([]);
    await sweepMemoryChanges(db);
    expect((await rowsOf(w)).map((r) => r.id)).not.toContain(unsaid);
    // (The clean-up leaves the day's try: it is what keeps the day to one.)
    expect(await rowsOf(w)).toHaveLength(1);
    await age(w, 1);
    const said = await old(2, true);
    await db.query(
      "insert into messages (conversation_id, seq, sender_id, kind, body) select $1, max(seq) + 1, $2, 'system', $3::jsonb from messages where conversation_id = $1",
      [w.conv, w.agent.id, JSON.stringify({ event: "learned_week", actorId: w.agent.id, digestId: said, text: "这周记下的" })],
    );
    await db.query("update conversations set seq = seq + 1 where id = $1", [w.conv]);
    expect((await cards(w))[0]!.system.card).toMatchObject({ text: null, items: [{ kind: "owner", id, text: "不吃香菜" }] });
    await exchange(w, "还在吗", "在。");
    expect(digestCalls()).toHaveLength(1);
  });
});
