import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readPlaced } from "../src/agents/summary/store.ts";
import { settled } from "../src/memory/stats.ts";
import { api, signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge, type ScriptedAnswers } from "./helpers/judge.ts";
import { FAST, flagHelpers, JUDGE, MIN, textOf } from "./helpers/memory-flags.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { closeAllSockets } from "./helpers/ws.ts";

/**
 * 每周小结 (越用越懂你 T0.4, the owner's answer 乙; src/memory/digest.ts): when an Agent really learned three things in a week, one memory
 * call writes its own few words about them; they are handed over as an inert notice right after the Agent's reply the next time its
 * owner talks to it — never on its own, never pushed. The words and the notes are fetched when the notice is read, so nothing of it
 * outlives a note taken back, the memory switch, or 以后不用说.
 */
const gateway = scriptedGateway();
const judge = scriptedJudge();
const { app, db, clock } = useApp({ env: SITE_ENV, models: gateway, judge, agentWorker: false, memory: true, config: { judge: JUDGE } });
const { memory, say } = flagHelpers({ app, db, clock, gateway });
const learn = () => app.deps.config.memory.learn;
const PERSONA = "你是一个说话简洁的助手，名叫小结测试。";
const WORDS = "这周我记住了你不吃香菜、住在杭州，还有周五要交稿。";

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

const digestCalls = () => gateway.calls.slice(first).filter((c) => c.system.includes("这一周"));
const replyCalls = () => gateway.calls.slice(first).filter((c) => !c.system.includes("这一周") && !c.system.includes("记忆整理员"));
async function stats(): Promise<Record<string, number>> {
  await memory().idle();
  await settled();
  const { rows } = await db.query<{ name: string; n: number }>("select name, sum(n)::int as n from memory_stats where name like 'digest_%' group by name order by name");
  return Object.fromEntries(rows.map((r) => [r.name, r.n]));
}
async function owned(name: string, tester = true) {
  const owner = await signUp(app, name);
  const agent = await mustCreateAgent(app, owner, { model: FAST, persona: PERSONA });
  if (tester) learn().digestTesters = [...learn().digestTesters, owner.id];
  return { owner, agent, conv: agent.conversationId as string };
}
type Owned = Awaited<ReturnType<typeof owned>>;
/** A note the owner typed (learned, by T0.1's count), `age` ago. */
const typed = async (w: Owned, text: string, over: { age?: string; vault?: boolean; origin?: string } = {}) =>
  (await db.query<{ id: string }>(
    "insert into owner_notes (owner_id, text, origin, vault, created_at, updated_at) values ($1, $2, $4, $5, now() - $3::interval, now() - $3::interval) returning id",
    [w.owner.id, text, over.age ?? "1 day", over.origin ?? "owner", over.vault ?? false],
  )).rows[0]!.id;
const three = async (w: Owned) => [await typed(w, "不吃香菜"), await typed(w, "住在杭州"), await typed(w, "周五要交稿")];
/** The owner says `text`, the Agent answers `answer`; then the review the quiet time brings changes nothing. */
async function exchange(w: Owned, text: string, answer: string): Promise<void> {
  await say(w.owner, w.conv, text);
  gateway.reply(answer);
  expect(await app.agentWorker.runOnce()).toBe(true);
  await memory().idle();
}
async function quiet(): Promise<void> {
  gateway.reply(JSON.stringify({ ops: [] }));
  clock.advance(10 * MIN);
  await memory().idle();
}
/** The sweep comes (every 15 minutes); a digest it asks for answers `words` (none expected: null). */
async function sweep(words: string | null = WORDS): Promise<void> {
  if (words !== null) gateway.reply(words);
  clock.advance(15 * MIN + 1);
  await memory().idle();
}
const digests = async (w: Owned) =>
  (await db.query<{ id: string; text: string | null; items_total: number; delivered: boolean; items: number }>(
    `select d.id, d.text, d.items_total, d.delivered_at is not null as delivered, (select count(*)::int from lesson_digest_items i where i.digest_id = d.id) as items
       from lesson_digests d where d.agent_id = $1 order by d.created_at`,
    [w.agent.id],
  )).rows;
const wire = async (w: Owned) => (await api(app, w.owner, "GET", `/api/conversations/${w.conv}/messages`)).json.messages as Array<Record<string, any>>;
const cards = async (w: Owned) => (await wire(w)).filter((m) => m.system?.event === "learned_week");
/** Written and handed over: three notes, a talk, the sweep, and the next talk. */
async function delivered(name: string) {
  const w = await owned(name);
  const ids = await three(w);
  await exchange(w, "早", "早。");
  await quiet();
  await sweep();
  await exchange(w, "在吗", "在。");
  return { w, ids };
}

describe("when a week's note is written", () => {
  it("three things learned this week, the owner talked to it: one memory call in the Agent's own voice, stored, not yet said", async () => {
    const w = await owned("dg_write");
    await three(w);
    await typed(w, "银行卡密码是一二三四", { vault: true });
    await exchange(w, "早", "早。");
    await quiet();
    await sweep();
    expect(digestCalls()).toHaveLength(1);
    const call = digestCalls()[0]!;
    expect(call.system).toContain("小结测试");
    const sent = JSON.parse(textOf(call));
    expect([...sent.learned].sort()).toEqual(["不吃香菜", "住在杭州", "周五要交稿"].sort());
    // What is in the vault is only counted.
    expect(sent.in_vault).toBe(1);
    expect(textOf(call)).not.toContain("银行卡");
    expect(await digests(w)).toEqual([{ id: expect.any(String), text: WORDS, items_total: 4, delivered: false, items: 4 }]);
    expect(await cards(w)).toEqual([]);
    expect(await stats()).toEqual({ digest_written: 1 });
    // And not again for six days, whatever else is learned.
    await typed(w, "喜欢爬山");
    await sweep(null);
    expect(digestCalls()).toHaveLength(1);
  });

  it("fewer than three is nothing; what a dream's tidying or a review's merge left is not learned and cannot make three", async () => {
    const w = await owned("dg_few");
    await typed(w, "不吃香菜");
    await typed(w, "住在杭州");
    // Parts a tidying wrote (no review added them, the owner did not type them), and something only heard.
    await typed(w, "周五要交稿", { origin: "review" });
    await typed(w, "听说要搬家", { origin: "hearsay" });
    // Typed long ago: learned, but not this week.
    await typed(w, "喜欢爬山", { age: "9 days" });
    await exchange(w, "早", "早。");
    await quiet();
    await sweep(null);
    expect(digestCalls()).toHaveLength(0);
    expect(await digests(w)).toEqual([]);
    expect(await stats()).toEqual({});
  });

  it("not for an owner who is no tester, not with it off, not when the owner said nothing this week, not for an Agent told 以后不用说", async () => {
    const outsider = await owned("dg_out", false);
    await three(outsider);
    await exchange(outsider, "早", "早。");
    await quiet();
    const silent = await owned("dg_silent");
    await three(silent);
    const muted = await owned("dg_muted");
    await three(muted);
    expect((await api(app, muted.owner, "PATCH", `/api/agents/${muted.agent.id}`, { learnedDigest: false })).status).toBe(200);
    await exchange(muted, "早", "早。");
    await quiet();
    await sweep(null);
    expect([(await digests(outsider)).length, (await digests(silent)).length, (await digests(muted)).length]).toEqual([0, 0, 0]);
    expect(digestCalls()).toHaveLength(0);
    expect(await stats()).toEqual({ digest_muted: 1 });
    // Saying it again counts nothing; someone else's Agent is not there to be told.
    expect((await api(app, muted.owner, "PATCH", `/api/agents/${muted.agent.id}`, { learnedDigest: false })).status).toBe(200);
    expect((await api(app, silent.owner, "PATCH", `/api/agents/${muted.agent.id}`, { learnedDigest: false })).status).toBe(404);
    expect(await stats()).toEqual({ digest_muted: 1 });

    learn().digest = "off";
    const w = await owned("dg_off");
    await three(w);
    await exchange(w, "早", "早。");
    await quiet();
    await sweep(null);
    expect(digestCalls()).toHaveLength(0);
    // Open to everyone: the outsider's is written.
    learn().digest = "on";
    learn().digestTesters = [];
    await db.query("update agents set learned_digest = false where principal_id = $1", [w.agent.id]);
    await sweep();
    expect(digestCalls()).toHaveLength(1);
    expect(await digests(outsider)).toHaveLength(1);
  });
});

describe("when it is said", () => {
  it("right after the Agent's reply the next time the owner talks to it — one inert notice that carries only the digest's id; the words and notes come when it is read", async () => {
    const w = await owned("dg_say");
    const ids = await three(w);
    await exchange(w, "早", "早。");
    await quiet();
    await sweep();
    expect(await cards(w)).toEqual([]);
    await exchange(w, "在吗", "在。");
    const all = await wire(w);
    const at = all.findIndex((m) => m.system?.event === "learned_week");
    expect(all[at - 1]!.text).toBe("在。");
    const [digest] = await digests(w);
    expect(digest!.delivered).toBe(true);
    expect(all[at]!.system.card).toEqual({
      text: WORDS,
      items: expect.arrayContaining(ids.map((id) => ({ kind: "owner", id, text: expect.any(String) }))),
      vault: 0,
      muted: false,
    });
    expect(all[at]!.system.card.items).toHaveLength(3);
    // Stored: the id alone, and a fixed title — never the words or a note.
    const stored = (await db.query<{ body: Record<string, unknown> }>("select body from messages where conversation_id = $1 and kind = 'system' and body ->> 'event' = 'learned_week'", [w.conv])).rows;
    expect(stored).toEqual([{ body: { event: "learned_week", actorId: w.agent.id, digestId: digest!.id, text: "这周记下的" } }]);
    // Once only.
    await exchange(w, "好", "好的。");
    expect(await cards(w)).toHaveLength(1);
  });

  it("is in nothing a model reads afterwards: not the next reply's context, not the review's input, not the summary's", async () => {
    const { w } = await delivered("dg_inert");
    const before = replyCalls().length;
    await say(w.owner, w.conv, "今天吃什么");
    gateway.reply("面。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    await memory().idle();
    const reply = replyCalls()[before]!;
    expect(JSON.stringify(reply.messages) + reply.system).not.toContain("这周我记住了");
    expect(JSON.stringify(reply.messages) + reply.system).not.toContain("这周记下的");
    const reviewsBefore = gateway.calls.length;
    await quiet();
    const review = gateway.calls.slice(reviewsBefore).find((c) => c.system.includes("记忆整理员"))!;
    expect(textOf(review)).not.toContain("这周我记住了");
    expect(textOf(review)).not.toContain("这周记下的");
    const placed = await readPlaced(db, { agentId: w.agent.id, ownerId: w.owner.id, conversationId: w.conv, group: false }, 0, 1_000_000, 100);
    expect(placed.length).toBeGreaterThan(0);
    expect(JSON.stringify(placed)).not.toContain("这周");
  });

  it("a note of it taken back before it was said: it is never said", async () => {
    const w = await owned("dg_gone");
    const ids = await three(w);
    await exchange(w, "早", "早。");
    await quiet();
    await sweep();
    expect((await api(app, w.owner, "DELETE", `/api/memory/notes/${ids[0]}`)).status).toBeLessThan(300);
    await exchange(w, "在吗", "在。");
    expect(await cards(w)).toEqual([]);
    expect(await digests(w)).toEqual([{ id: expect.any(String), text: null, items_total: 3, delivered: false, items: 2 }]);
  });

  it("a note of it taken back or changed afterwards: the words are no longer sent (and are cleared by the next sweep); the card keeps the notes still there", async () => {
    const { w, ids } = await delivered("dg_after");
    expect((await cards(w))[0]!.system.card.text).toBe(WORDS);
    expect((await api(app, w.owner, "PATCH", `/api/memory/notes/${ids[1]}`, { text: "住在上海" })).status).toBe(200);
    let card = (await cards(w))[0]!.system.card;
    expect(card.text).toBeNull();
    // (The corrected note is sorted again: listed as it reads now, or counted in the vault — never as it read.)
    expect(card.items.length + card.vault).toBe(3);
    expect(JSON.stringify(card)).not.toContain("住在杭州");
    expect((await api(app, w.owner, "DELETE", `/api/memory/notes/${ids[0]}`)).status).toBeLessThan(300);
    card = (await cards(w))[0]!.system.card;
    expect(card.text).toBeNull();
    expect(card.items.length + card.vault).toBe(2);
    expect(card.items.map((i: { id: string }) => i.id)).not.toContain(ids[0]);
    expect((await digests(w))[0]!.text).toBe(WORDS);
    await quiet();
    await sweep(null);
    expect((await digests(w))[0]!.text).toBeNull();
    // Every note gone: nothing of the notice is sent.
    for (const id of [ids[1], ids[2]]) expect((await api(app, w.owner, "DELETE", `/api/memory/notes/${id}`)).status).toBeLessThan(300);
    expect(await cards(w)).toEqual([]);
  });

  it("memory switched off: the Agent's digests are deleted in the switch, and the notice is sent to nobody", async () => {
    const { w } = await delivered("dg_switch");
    expect(await cards(w)).toHaveLength(1);
    expect((await api(app, w.owner, "PATCH", `/api/agents/${w.agent.id}`, { memory: false })).status).toBe(200);
    expect(await digests(w)).toEqual([]);
    expect(await cards(w)).toEqual([]);
    expect((await api(app, w.owner, "PATCH", `/api/agents/${w.agent.id}`, { memory: true })).status).toBe(200);
    expect(await cards(w)).toEqual([]);
  });

  it("以后不用说: one not yet said is never said, the card says it is muted, and saying it again is one PATCH back", async () => {
    const { w } = await delivered("dg_mute");
    expect((await api(app, w.owner, "PATCH", `/api/agents/${w.agent.id}`, { learnedDigest: false })).status).toBe(200);
    expect((await cards(w))[0]!.system.card.muted).toBe(true);
    expect((await api(app, w.owner, "PATCH", `/api/agents/${w.agent.id}`, { learnedDigest: true })).status).toBe(200);
    expect((await cards(w))[0]!.system.card.muted).toBe(false);
    expect(await stats()).toEqual({ digest_muted: 1, digest_written: 1 });

    const late = await owned("dg_mute2");
    await three(late);
    await exchange(late, "早", "早。");
    await quiet();
    await sweep();
    expect(await digests(late)).toHaveLength(1);
    expect((await api(app, late.owner, "PATCH", `/api/agents/${late.agent.id}`, { learnedDigest: false })).status).toBe(200);
    await exchange(late, "在吗", "在。");
    expect(await cards(late)).toEqual([]);
  });

  it("a digest call that answers nothing usable, or too long for its column, writes nothing", async () => {
    const w = await owned("dg_long");
    await three(w);
    await exchange(w, "早", "早。");
    await quiet();
    await sweep("字".repeat(3001));
    expect(digestCalls()).toHaveLength(1);
    expect(await digests(w)).toEqual([]);
    expect(await stats()).toEqual({});
  });
});
