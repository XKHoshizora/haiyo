import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseOps, type Given } from "../src/memory/ops.ts";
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
 * reply used which newly learned note; it is offered only the replies that were given the note, and a mark is written only when the
 * program proves that reply's run carried the note at that version; one mark a note; never in a group; under "observe" nobody is sent
 * anything (the default is "on").
 */
const gateway = scriptedGateway();
const judge = scriptedJudge();
const { app, db, clock } = useApp({ env: SITE_ENV, models: gateway, judge, agentWorker: false, memory: true, config: { judge: JUDGE } });
const { memory, say, world, flag, wake } = flagHelpers({ app, db, clock, gateway });
const learn = () => app.deps.config.memory.learn;

let first = 0;
beforeEach(async () => {
  learn().used = "observe";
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
/** A claim as the review is asked for it: `said` is what the owner had said of the fact themselves before that reply. */
const used = (ref: string, reply: string, said: string | null = "") => ({ op: "used", ref, reply, said });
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
/**
 * The quiet time passes and the model names the newest reply saying `reply` as the one that used n1, when the request lets it be named (it
 * carries an id), with `said`; the request's user message.
 */
async function reviewNaming(reply: string, said = ""): Promise<any> {
  const hold = gateway.hang();
  clock.advance(10 * MIN);
  const user = JSON.parse(textOf(await hold.reached));
  const id = [...user.conversation, ...(user.after ?? [])].findLast((l: { id?: string; text: string }) => l.text === reply)?.id;
  hold.release(ops(...(id === undefined ? [] : [used("n1", id, said)])));
  await memory().idle();
  return user;
}
const uses = async () =>
  (await db.query<{ owner_note_id: string | null; agent_note_id: string | null; agent_id: string; seq: string }>(
    "select u.owner_note_id, u.agent_note_id, u.agent_id, m.seq::text as seq from note_uses u join messages m on m.id = u.message_id order by u.created_at",
  )).rows;
const wire = async (w: Owned) => (await api(app, w.owner, "GET", `/api/conversations/${w.conv}/messages`)).json.messages as Array<Record<string, any>>;
/** The review's request holds nothing of 用上了: it is what it always was. */
function expectPlain(sent: { system: string; user: any }): void {
  expect(Object.keys(sent.user)).toEqual(["conversation", "notes", "room_left"]);
  expect(JSON.stringify(sent.user)).not.toMatch(/"id"|"new"/);
  expect(sent.system).not.toContain("used");
  expect(sent.system).not.toContain("after");
}

describe("what the review is asked", () => {
  it("in the owner's own conversation with a new note some reply was given: the note lists those replies, they carry their ids, the one after the owner's last line comes as `after`, and `used` is offered", async () => {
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
      { ref: "n2", room: "owner", text: "不吃香菜", new: ["a1", "a2"] },
    ]);
    expect(sent.system).toContain('{"op":"used","ref":"n3","reply":"a2","said":"…"}');
    expect(sent.system.startsWith('你是一个 AI 助手的“记忆整理员”。大多数对话都没有新的内容要记，没有适用的操作才输出 {"ops":[]}（主人又提到已记下的事实仍用 seen，助手用上新笔记仍用 used）。')).toBe(true);
    expect(sent.system).toContain("绝不是依据");
  });

  it("a reply that acted on the owner's words before there was a note of them cannot be pointed at: the review is told only of the later reply that was given the note, and the mark goes there", async () => {
    const w = await owned("usd_before");
    // The commonest sequence of all: the fact is said, the very reply to it already keeps to it, the review writes it down …
    await exchange(w, "我不吃香菜，晚上吃什么", "来碗不放香菜的馄饨。");
    await review(ops({ op: "add", kind: "owner", text: "不吃香菜" }));
    // … and the next window opens with that reply.
    await exchange(w, "明天中午呢", "拌面，香菜我让他们别放。");
    // The model names the earliest reply that kept to the fact, as it is asked to, and the later one.
    const sent = await review(ops(used("n1", "a2"), used("n1", "a1")));
    expect(sent.user.conversation).toEqual([
      { who: "agent", text: "来碗不放香菜的馄饨。" },
      { who: "owner", text: "明天中午呢" },
    ]);
    expect(sent.user.after).toEqual([{ id: "a1", text: "拌面，香菜我让他们别放。" }]);
    expect(sent.user.notes).toEqual([{ ref: "n1", room: "owner", text: "不吃香菜", new: ["a1"] }]);
    const later = (await wire(w)).find((m) => m.text === "拌面，香菜我让他们别放。")!;
    expect((await uses()).map((u) => Number(u.seq))).toEqual([later.seq]);
    expect(await stats()).toEqual({ used_marked: 1 });
  });

  it("an old note that was only tidied, locked or put into another language is not new; one the owner corrected in the conversation is", async () => {
    const w = await owned("usd_touch");
    const tidied = await ownerNote(w, "住在杭州", "60 days");
    const corrected = await ownerNote(w, "周三有课", "60 days");
    // Any write moves `updated_at` (memory/write.ts `updateNote`): a dream's rewrite, a lock, a conversion.
    await db.query("update owner_notes set updated_at = now() - interval '1 hour' where id = $1", [tidied]);
    await exchange(w, "周末去哪走走", "杭州植物园不远，去那儿。");
    expectPlain(await review(ops()));

    await exchange(w, "课不是周三，是周四", "好的，是周四。");
    await review(ops({ op: "replace", ref: "n2", text: "周四有课" }));
    expect((await db.query("select text from owner_notes where id = $1", [corrected])).rows[0].text).toBe("周四有课");
    await exchange(w, "这周哪天约你好", "周四有课，约周五吧。");
    const sent = await review(ops(used("n2", "a1")));
    expect(sent.user.notes).toEqual([
      { ref: "n1", room: "owner", text: "住在杭州" },
      { ref: "n2", room: "owner", text: "周四有课", new: ["a1"] },
    ]);
    expect(await uses()).toMatchObject([{ owner_note_id: corrected }]);
  });

  it("with nothing new among the notes, or switched off, the request is what it always was: no id, no `after`, no `new`, no `used`", async () => {
    const w = await owned("usd_plain");
    await ownerNote(w, "住在杭州", "30 days");
    await exchange(w, "中午吃什么好", "牛肉面吧。");
    const old = await review(ops());
    expect(old.user).toEqual({ conversation: [{ who: "owner", text: "中午吃什么好" }], notes: [{ ref: "n1", room: "owner", text: "住在杭州" }], room_left: expect.anything() });
    expectPlain(old);

    learn().used = "off";
    await ownerNote(w, "不吃香菜");
    await exchange(w, "那晚上呢", "来碗不放香菜的馄饨。");
    const off = await review(ops(used("n2", "a1")));
    expectPlain(off);
    // The clock moves twenty minutes between the two: near midnight they are of two days.
    const undated = (system: string) => system.replace(/今天是[^。]*。/, "");
    expect(undated(off.system)).toBe(undated(old.system));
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
    expectPlain({ system: call.system, user: JSON.parse(textOf(call)) });
    expect(await uses()).toEqual([]);
    expect(await stats()).toEqual({});
  });
});

describe("a claim is written only when the program can prove it", () => {
  it("the reply's run carried this note at this version: one mark, on that reply, the first; a marked note is not asked about again", async () => {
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
    expectPlain(await review(ops(used("n1", "a2"))));
    expect(await uses()).toEqual(marks);
    expect(await stats()).toEqual({ used_marked: 1 });
  });

  it("not offered: a reply whose run was not shown the note (written after the reply), or was shown another version of it", async () => {
    const w = await owned("usd_not");
    await exchange(w, "晚上吃什么", "来碗馄饨。");
    await ownerNote(w, "不吃香菜");
    expectPlain(await review(ops(used("n1", "a1"))));
    expect(await uses()).toEqual([]);

    const v = await owned("usd_ver");
    const note = await ownerNote(v, "不吃香菜");
    await exchange(v, "晚上吃什么", "来碗不放香菜的馄饨。");
    await db.query("update owner_notes set text = '不吃香菜和葱', updated_at = clock_timestamp() where id = $1", [note]);
    expectPlain(await review(ops(used("n1", "a1"))));
    expect(await uses()).toEqual([]);
    expect(await stats()).toEqual({});
  });

  it("refused: the owner changes the note while the review is being answered", async () => {
    const w = await owned("usd_race");
    const note = await ownerNote(w, "不吃香菜");
    await exchange(w, "晚上吃什么", "来碗不放香菜的馄饨。");
    const hold = gateway.hang();
    clock.advance(10 * MIN);
    expect((await hold.reached).system).toContain("used");
    expect((await api(app, w.owner, "PATCH", `/api/memory/notes/${note}`, { text: "不吃香菜和葱" })).status).toBe(200);
    hold.release(ops(used("n1", "a1")));
    await memory().idle();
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

  it("the owner says the fact again and the reply keeps to it: the answer copies their words, and there is no mark — not on a later reply either; what they had not said is marked", async () => {
    const w = await owned("usd_said");
    const coriander = await ownerNote(w, "不吃香菜");
    const soup = await ownerNote(w, "晚饭爱喝汤");
    await exchange(w, "我不吃香菜你记得吧？晚上吃什么", "来碗馄饨，汤里不放香菜。");
    await exchange(w, "明天呢", "面片汤，也不放香菜。");
    await review(ops(used("n1", "a1", "我不吃香菜你记得吧？"), used("n1", "a2"), used("n2", "a1")));
    expect((await uses()).map((u) => u.owner_note_id)).toEqual([soup]);
    expect(await stats()).toEqual({ used_marked: 1 });
    expect(coriander).not.toBe(soup);
  });

  it("a reply is looked at once, with the lines it answers: the next review, which no longer has them, is not offered it — not even by a truthful answer that nothing in sight says the fact", async () => {
    const w = await owned("usd_once");
    await ownerNote(w, "不吃香菜");
    const reply = "来碗馄饨，不放香菜。";
    await exchange(w, "我不吃香菜，晚上吃什么", reply);
    // The window ends at the owner's line; the reply after it is judged with that line in view, and rightly gets nothing.
    expect(await reviewNaming(reply, "我不吃香菜")).toMatchObject({ after: [{ id: "a1", text: reply }] });
    expect(await uses()).toEqual([]);

    await exchange(w, "谢谢", "不客气。");
    const sent = await reviewNaming(reply);
    expect(sent.conversation).toEqual([{ who: "agent", text: reply }, { who: "owner", text: "谢谢" }]);
    expect(sent.after).toEqual([{ id: "a1", text: "不客气。" }]);
    expect(sent.notes).toEqual([{ ref: "n1", room: "owner", text: "不吃香菜", new: ["a1"] }]);
    expect(await uses()).toEqual([]);
    expect(await stats()).toEqual({});
  });

  it("nor is a reply offered that answers two of the owner's lines when the window begins between them, one whose line was taken back, or a message that answers none", async () => {
    const w = await owned("usd_split");
    await ownerNote(w, "不吃香菜");
    await exchange(w, "在吗", "在的。");
    // The review falls between two lines of the owner's that one reply will answer.
    await say(w.owner, w.conv, "我不吃香菜");
    expect((await review(ops())).user.conversation.at(-1)).toEqual({ who: "owner", text: "我不吃香菜" });
    const reply = "来碗馄饨，不放香菜。";
    await exchange(w, "晚上吃什么", reply);
    const run = "(select r.id from agent_runs r join messages m on m.client_txn = r.id::text where m.conversation_id = $1 order by m.seq desc limit 1)";
    expect((await db.query(`select cardinality(call_seqs) as calls from agent_runs where id = ${run}`, [w.conv])).rows).toEqual([{ calls: 2 }]);
    const split = await reviewNaming(reply);
    expect(split.conversation).toEqual([{ who: "owner", text: "晚上吃什么" }]);
    expect(split).not.toHaveProperty("after");

    // The line is in the window and says the fact, but its owner took it back: the review is not shown it.
    const said = await say(w.owner, w.conv, "我不吃香菜啊");
    await exchange(w, "那明天呢", reply);
    expect((await api(app, w.owner, "POST", `/api/conversations/${w.conv}/messages/${said}/recall`, {})).status).toBe(200);
    const recalled = await reviewNaming(reply);
    expect(recalled.conversation.map((l: { text: string }) => l.text)).toEqual([reply, "那明天呢"]);
    expect(recalled).not.toHaveProperty("after");

    // The line is too long to be shown whole, and what it says at its end is the fact: the review cannot know.
    await exchange(w, `${"今天跟你说说我这一周。".repeat(80)}对了我不吃香菜`, reply);
    const cut = await reviewNaming(reply);
    expect(cut.conversation.at(-1).text).not.toContain("香菜");
    expect(cut).not.toHaveProperty("after");

    // Something the Agent says of its own accord answers no line (lane `proactive`): there is no window that holds what it answers.
    await exchange(w, "后天呢", reply);
    await db.query(`update agent_runs set call_seqs = '{}' where id = ${run}`, [w.conv]);
    expect(await reviewNaming(reply)).not.toHaveProperty("after");
    expect(await uses()).toEqual([]);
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
  it("observe: the mark is written and nobody is sent it; on: the owner is, under that reply, in the words the reply was given — never once the note was changed, while memory is off, or when the note is gone", async () => {
    const w = await owned("usd_wire");
    const note = await ownerNote(w, "不吃香菜");
    const kept = await ownerNote(w, "晚饭爱喝汤");
    await exchange(w, "晚上吃什么", "来碗不放香菜的馄饨。");
    await review(ops(used("n1", "a1"), used("n2", "a1")));
    expect((await uses()).length).toBe(2);
    for (const m of await wire(w)) expect(Object.hasOwn(m, "usedNotes")).toBe(false);

    learn().used = "on";
    const marked = async () => (await wire(w)).filter((m) => m.usedNotes).map((m) => [m.text, m.usedNotes]);
    const soup = { kind: "owner", id: kept, text: "晚饭爱喝汤", updatedAt: expect.any(String) };
    expect(await marked()).toEqual([["来碗不放香菜的馄饨。", expect.arrayContaining([{ kind: "owner", id: note, text: "不吃香菜", updatedAt: expect.any(String) }, soup])]]);
    // It comes with the version a write from there is held to.
    const shown = (await wire(w)).flatMap((m) => m.usedNotes ?? []).find((n) => n.id === note)!;
    const patch = (text: string) => api(app, w.owner, "PATCH", `/api/memory/notes/${note}`, { text, updatedAt: shown.updatedAt });
    expect((await patch("不吃香菜和葱")).status).toBe(200);
    expect(await patch("不吃葱")).toMatchObject({ status: 409, json: { error: "note_changed" } });
    // The reply never saw the new words: it is not said to have used them. The other mark stands.
    expect(await marked()).toEqual([["来碗不放香菜的馄饨。", [soup]]]);
    // An Agent whose memory is off shows nothing of it, as its list of what it learned shows nothing.
    expect((await api(app, w.owner, "PATCH", `/api/agents/${w.agent.id}`, { memory: false })).status).toBe(200);
    expect(await marked()).toEqual([]);
    expect((await api(app, w.owner, "PATCH", `/api/agents/${w.agent.id}`, { memory: true })).status).toBe(200);
    expect((await marked()).length).toBe(1);
    expect((await api(app, w.owner, "DELETE", `/api/memory/notes/${kept}`)).status).toBe(200);
    expect(await marked()).toEqual([]);
  });
});

describe("parseOps", () => {
  const refs = new Set(["n1", "n2"]);
  const given: Given = new Map([["n1", new Set(["a1", "a2"])], ["n2", new Set(["a2"])]]);
  const kept = (ref: string, reply: string) => ({ op: "used", ref, reply });
  it("keeps a `used` of exactly op, ref, reply and said, of a reply that was given that note; one per note, the first that can be true; and it never counts against a merge", () => {
    expect(parseOps(ops(used("n1", "a1"), used("n1", "a2"), used("n2", "a1"), used("n2", "a2"), used("n3", "a1"), used("n2", "o1")), refs, [], given)).toEqual([kept("n1", "a1"), kept("n2", "a2")]);
    expect(parseOps(ops(used("n1", "a1")), refs)).toEqual([]);
    expect(parseOps(ops({ op: "merge", refs: ["n1", "n2"] }, used("n1", "a1")), refs, [], given)).toEqual([{ op: "merge", refs: ["n1", "n2"] }, kept("n1", "a1")]);
  });

  it("a `used` has to say what the owner had said themselves: nothing (\"\" or null) keeps it, any words drop it and every later claim on that note, and leaving it out is no claim", () => {
    expect(parseOps(ops(used("n1", "a1", " "), used("n2", "a2", null)), refs, [], given)).toEqual([kept("n1", "a1"), kept("n2", "a2")]);
    expect(parseOps(ops(used("n1", "a1", "我不吃香菜"), used("n1", "a2")), refs, [], given)).toEqual([]);
    expect(parseOps(ops(kept("n1", "a1"), { ...kept("n1", "a1"), said: true }), refs, [], given)).toEqual([]);
  });
});
