import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseOps } from "../src/memory/ops.ts";
import { settled } from "../src/memory/stats.ts";
import { api, signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge, type ScriptedAnswers } from "./helpers/judge.ts";
import { FAST, flagHelpers, JUDGE, MIN, PERSONA, textOf } from "./helpers/memory-flags.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { closeAllSockets } from "./helpers/ws.ts";

/**
 * 用上了 (越用越懂你 T0.3; src/memory/used.ts, review.ts, ops.ts, pipeline.ts): a review of the owner's OWN conversation may say which
 * reply used which newly learned note; a mark is written only when the program proves that reply's run carried the note at that version;
 * one mark a note; never in a group; under "observe" nobody is sent anything (the default is "off").
 */
const gateway = scriptedGateway();
const judge = scriptedJudge();
const { app, db, clock } = useApp({ env: SITE_ENV, models: gateway, judge, agentWorker: false, memory: true, config: { judge: JUDGE } });
const { memory, say, world, flag, wake } = flagHelpers({ app, db, clock, gateway });
const learn = () => app.deps.config.memory.learn;

let first = 0;
beforeEach(async () => {
  learn().used = "observe"; // the default is "off" until the review bench has run (review B1, 2026-12-09)
  learn().manner = "off"; // its own question gives the owner's lines ids (tests/memory-manners.test.ts): here the request is `used`'s alone
  clock.reset();
  first = gateway.calls.length;
  judge.calls.splice(0);
  judge.answer((_s, qs): ScriptedAnswers => (qs[0]!.key === "d0" ? { d0: 0.1 } : { sort: 0.05 }));
  await db.query("delete from memory_stats");
  await memory().resume();
});
afterEach(async () => {
  learn().used = "observe";
  await closeAllSockets();
  await memory().idle();
  expect(gateway.pending()).toBe(0);
});

const reviewCalls = () => gateway.calls.slice(first).filter((c) => c.system.includes("记忆整理员"));
const ops = (...o: unknown[]) => JSON.stringify({ ops: o });
const used = (ref: string, reply: string) => ({ op: "used", ref, reply });
async function stats(): Promise<Record<string, number>> {
  await memory().idle();
  await settled();
  const { rows } = await db.query<{ name: string; n: number }>("select name, sum(n)::int as n from memory_stats where name like 'used_%' group by name order by name");
  return Object.fromEntries(rows.map((r) => [r.name, r.n]));
}
async function owned(name: string) {
  const owner = await signUp(app, name);
  const agent = await mustCreateAgent(app, owner, { model: FAST, persona: PERSONA });
  return { owner, agent, conv: agent.conversationId as string };
}
type Owned = Awaited<ReturnType<typeof owned>>;
const ownerNote = async (w: Owned, text: string, age = "1 day") =>
  (await db.query<{ id: string }>("insert into owner_notes (owner_id, text, created_at, updated_at) values ($1, $2, now() - $3::interval, now() - $3::interval) returning id", [w.owner.id, text, age])).rows[0]!.id;
/** The owner says `text`, the Agent answers `answer` (its run records the new notes it carried); no review yet. */
async function exchange(w: Owned, text: string, answer: string): Promise<void> {
  await say(w.owner, w.conv, text);
  gateway.reply(answer);
  expect(await app.agentWorker.runOnce()).toBe(true);
  await memory().idle();
}
/** The quiet time passes and the review answers `answer`; the review's request as it was sent. */
async function review(answer: string): Promise<{ system: string; user: any }> {
  const before = reviewCalls().length;
  gateway.reply(answer);
  clock.advance(10 * MIN);
  await memory().idle();
  const call = reviewCalls()[before]!;
  return { system: call.system, user: JSON.parse(textOf(call)) };
}
const uses = async () =>
  (await db.query<{ owner_note_id: string | null; agent_note_id: string | null; agent_id: string; seq: string }>(
    "select u.owner_note_id, u.agent_note_id, u.agent_id, m.seq::text as seq from note_uses u join messages m on m.id = u.message_id order by u.created_at",
  )).rows;
const wire = async (w: Owned) => (await api(app, w.owner, "GET", `/api/conversations/${w.conv}/messages`)).json.messages as Array<Record<string, any>>;

describe("what the review is asked", () => {
  it("in the owner's own conversation with a new note and a reply to point at: the Agent's entries carry ids, the reply after the owner's last line comes as `after`, the new note says so, and `used` is offered", async () => {
    const w = await owned("usd_ask");
    await ownerNote(w, "不吃香菜");
    await ownerNote(w, "住在杭州", "30 days");
    await exchange(w, "中午吃什么好", "牛肉面吧。");
    await exchange(w, "那晚上呢", "来碗不放香菜的馄饨。");
    const sent = await review(ops());
    expect(sent.user.conversation).toEqual([
      { who: "owner", text: "中午吃什么好" },
      { who: "agent", id: "a1", text: "牛肉面吧。" },
      { who: "owner", text: "那晚上呢" },
    ]);
    expect(sent.user.after).toEqual([{ id: "a2", text: "来碗不放香菜的馄饨。" }]);
    expect(sent.user.notes).toEqual([
      { ref: "n1", room: "owner", text: "住在杭州" },
      { ref: "n2", room: "owner", text: "不吃香菜", new: true },
    ]);
    expect(sent.system).toContain('{"op":"used","ref":"n3","reply":"a2"}');
    expect(sent.system.startsWith('你是一个 AI 助手的“记忆整理员”。大多数对话都没有新的内容要记，没有适用的操作才输出 {"ops":[]}（主人又提到已记下的事实仍用 seen，助手用上新笔记仍用 used）。')).toBe(true);
    expect(sent.system).toContain("绝不是依据");
  });

  it("with nothing new among the notes, or switched off, the request is what it always was: no id, no `after`, no `new`, no `used`", async () => {
    const w = await owned("usd_plain");
    await ownerNote(w, "住在杭州", "30 days");
    await exchange(w, "中午吃什么好", "牛肉面吧。");
    const old = await review(ops());
    expect(old.user).toEqual({ conversation: [{ who: "owner", text: "中午吃什么好" }], notes: [{ ref: "n1", room: "owner", text: "住在杭州" }], room_left: expect.anything() });
    expect(old.system).not.toContain("used");
    expect(old.system).not.toContain("after");

    learn().used = "off";
    await ownerNote(w, "不吃香菜");
    await exchange(w, "那晚上呢", "来碗不放香菜的馄饨。");
    const off = await review(ops(used("n2", "a1")));
    expect(Object.keys(off.user)).toEqual(["conversation", "notes", "room_left"]);
    expect(JSON.stringify(off.user)).not.toContain('"new"');
    expect(off.system).toBe(old.system);
    // And a claim it makes all the same is nothing.
    expect(await uses()).toEqual([]);
    expect(await stats()).toEqual({});
  });

  it("a group's review is asked nothing of it, even with a new note and the Agent's reply in view, and a claim there writes nothing", async () => {
    const w = await world("usdg");
    await db.query("insert into agent_notes (agent_id, text, vault) values ($1, '回答要短', false)", [w.agent.id]);
    await say(w.owner, w.g, `@${w.agent.handle} 以后回答短点`);
    gateway.reply("好的。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    await memory().idle();
    const seq = await say(w.owner, w.g, "我下周三要搬家了");
    gateway.reply(ops(used("n1", "a1")));
    await flag(w.agent.id, w.g, seq, "own");
    await wake(2 * MIN);
    const call = reviewCalls().at(-1)!;
    expect(call.system).not.toContain("used");
    expect(call.system).not.toContain("after");
    const sent = JSON.parse(textOf(call));
    expect(Object.keys(sent)).toEqual(["conversation", "notes", "room_left"]);
    expect(JSON.stringify(sent)).not.toMatch(/"id"|"new"/);
    expect(await uses()).toEqual([]);
    expect(await stats()).toEqual({});
  });
});

describe("a claim is written only when the program can prove it", () => {
  it("the reply's run carried this note at this version: one mark, on that reply; claimed again later, still the one (the first)", async () => {
    const w = await owned("usd_ok");
    const note = await ownerNote(w, "不吃香菜");
    await exchange(w, "晚上吃什么", "来碗不放香菜的馄饨。");
    await review(ops(used("n1", "a1")));
    const marks = await uses();
    expect(marks).toEqual([{ owner_note_id: note, agent_note_id: null, agent_id: w.agent.id, seq: expect.any(String) }]);
    const reply = (await wire(w)).find((m) => m.text === "来碗不放香菜的馄饨。")!;
    expect(Number(marks[0]!.seq)).toBe(reply.seq);
    expect(await stats()).toEqual({ used_marked: 1 });

    await exchange(w, "明天中午呢", "还是不放香菜。");
    await review(ops(used("n1", "a2")));
    expect(await uses()).toEqual(marks);
    expect(await stats()).toEqual({ used_marked: 1 });
  });

  it("refused: a reply whose run was not shown the note (it was written after the reply)", async () => {
    const w = await owned("usd_not");
    await exchange(w, "晚上吃什么", "来碗馄饨。");
    await ownerNote(w, "不吃香菜");
    await review(ops(used("n1", "a1")));
    expect(await uses()).toEqual([]);
    expect(await stats()).toEqual({ used_refused_not_shown: 1 });
  });

  it("refused: the note is no longer the version the reply was shown", async () => {
    const w = await owned("usd_ver");
    const note = await ownerNote(w, "不吃香菜");
    await exchange(w, "晚上吃什么", "来碗不放香菜的馄饨。");
    await db.query("update owner_notes set text = '不吃香菜和葱', updated_at = clock_timestamp() where id = $1", [note]);
    await review(ops(used("n1", "a1")));
    expect(await uses()).toEqual([]);
    expect(await stats()).toEqual({ used_refused_not_shown: 1 });
  });

  it("dropped: a claim about a note that is not new, about a reply the review was not shown, or with a key too many", async () => {
    const w = await owned("usd_old");
    await ownerNote(w, "住在杭州", "30 days");
    await ownerNote(w, "不吃香菜");
    await exchange(w, "晚上吃什么", "杭州的馄饨，不放香菜。");
    await review(ops(used("n1", "a1"), used("n2", "a9"), { ...used("n2", "a1"), text: "不吃香菜" }));
    expect(await uses()).toEqual([]);
    // Nothing was even tried: these are not claims the program checks.
    expect(await stats()).toEqual({});
  });

  it("the Agent's own note too; and a mark goes with its note", async () => {
    const w = await owned("usd_self");
    const mine = (await db.query<{ id: string }>("insert into agent_notes (agent_id, text) values ($1, '回答要短') returning id", [w.agent.id])).rows[0]!.id;
    await exchange(w, "晚上吃什么", "馄饨。");
    await review(ops(used("n1", "a1")));
    expect(await uses()).toMatchObject([{ owner_note_id: null, agent_note_id: mine }]);
    expect((await api(app, w.owner, "DELETE", `/api/agents/${w.agent.id}/memory/notes/${mine}`)).status).toBe(200);
    expect(await uses()).toEqual([]);
  });

  it("a `used` never stands in the way of what the same answer adds, and writes no change of its own", async () => {
    const w = await owned("usd_mix");
    await ownerNote(w, "不吃香菜");
    await exchange(w, "我上个月搬到杭州了", "好的，晚饭还是不放香菜。");
    await review(ops({ op: "add", kind: "owner", text: "住在杭州" }, used("n1", "a1")));
    expect((await db.query("select text from owner_notes where owner_id = $1 order by created_at", [w.owner.id])).rows.map((r) => r.text)).toContain("住在杭州");
    expect((await uses()).length).toBe(1);
    const stored = await db.query<{ ops: Array<{ op: string }> }>("select ops from memory_changes where owner_id = $1", [w.owner.id]);
    expect(stored.rows.flatMap((r) => r.ops.map((o) => o.op))).not.toContain("used");
  });
});

describe("who is told", () => {
  it("observe (the default): the mark is written and nobody is sent it; on: the owner is, under that reply, with the note as it reads now", async () => {
    const w = await owned("usd_wire");
    const note = await ownerNote(w, "不吃香菜");
    await exchange(w, "晚上吃什么", "来碗不放香菜的馄饨。");
    await review(ops(used("n1", "a1")));
    expect((await uses()).length).toBe(1);
    for (const m of await wire(w)) expect(Object.hasOwn(m, "usedNotes")).toBe(false);

    learn().used = "on";
    const now = await wire(w);
    expect(now.filter((m) => m.usedNotes).map((m) => [m.text, m.usedNotes])).toEqual([["来碗不放香菜的馄饨。", [{ kind: "owner", id: note, text: "不吃香菜" }]]]);
    // The note as it reads now; gone, the mark is gone with it.
    await db.query("update owner_notes set text = '不吃香菜和葱' where id = $1", [note]);
    expect((await wire(w)).find((m) => m.usedNotes)!.usedNotes).toEqual([{ kind: "owner", id: note, text: "不吃香菜和葱" }]);
    expect((await api(app, w.owner, "DELETE", `/api/memory/notes/${note}`)).status).toBe(200);
    for (const m of await wire(w)) expect(Object.hasOwn(m, "usedNotes")).toBe(false);
  });
});

describe("parseOps", () => {
  const refs = new Set(["n1", "n2"]);
  const replies = new Set(["a1", "a2"]);
  it("keeps a `used` of exactly op, ref and reply, each an id it was given; one per note; and it never counts against a merge", () => {
    expect(parseOps(ops(used("n1", "a1"), used("n1", "a2"), used("n2", "a2"), used("n3", "a1"), used("n2", "o1")), refs, [], replies)).toEqual([used("n1", "a1"), used("n2", "a2")]);
    expect(parseOps(ops(used("n1", "a1")), refs)).toEqual([]);
    expect(parseOps(ops({ op: "merge", refs: ["n1", "n2"] }, used("n1", "a1")), refs, [], replies)).toEqual([{ op: "merge", refs: ["n1", "n2"] }, used("n1", "a1")]);
  });
});
