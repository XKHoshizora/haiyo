import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { settled } from "../src/memory/stats.ts";
import { insertMessage } from "../src/messages/model.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { holding } from "./helpers/holding.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { flagHelpers, JUDGE, MIN, settle, textOf } from "./helpers/memory-flags.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { closeAllSockets, connect } from "./helpers/ws.ts";

/**
 * What the owner says about themselves in a group (src/memory/hearsay.ts `runFlags`, pipeline.ts `runReview` with `own`;
 * README "An Agent's memory", "Acting on flags"): the judgement flags it, and once the group has been quiet the owner's
 * reviewing Agent reviews that group for notes about the owner, even if the Agent never replied there: it adds, and changes or forgets a
 * note only when the owner's own line there asks for it (memory-asked.test.ts).
 * The app is built with the proactive scheduler too (a short real debounce), so a test can go from a person's message
 * through the judgement to the review.
 */

const gateway = scriptedGateway();
const judge = scriptedJudge();
const { app, db, clock } = useApp({ env: SITE_ENV, models: gateway, judge, agentWorker: false, memory: true, proactive: { delayMs: 30 }, config: { judge: JUDGE } });
const { memory, say, world, flag, wake, flagRows, messagesOf, chips } = flagHelpers({ app, db, clock, gateway });

let first = 0;
beforeEach(() => {
  clock.reset();
  first = gateway.calls.length;
  judge.calls.splice(0);
  judge.answer(() => ({ sort: 0.05 }));
});
afterEach(async () => {
  await closeAllSockets();
  await app.deps.proactive!.idle();
  await memory().idle();
  expect(gateway.pending()).toBe(0);
});

type World = Awaited<ReturnType<typeof world>>;

const ops = (...o: unknown[]) => JSON.stringify({ ops: o });
const add = (text: string, kind: "owner" | "self" = "owner") => ({ op: "add", kind, text });
const entries = (...e: Array<[string, string]>) => JSON.stringify({ entries: e.map(([from, text]) => ({ from, text })), drop: [] });
const reviewCalls = () => gateway.calls.slice(first).filter((c) => c.system.includes("记忆整理员"));
const hearsayCalls = () => gateway.calls.slice(first).filter((c) => c.system.includes("听说整理员"));
const notesOf = async (who: Actor) => (await api(app, who, "GET", "/api/memory/notes")).json.notes as Array<{ id: string; text: string; vault: boolean }>;
const reviewedSeq = async (agentId: string, conv: string): Promise<number | null> => {
  const r = await db.query<{ s: string }>("select reviewed_seq::text as s from memory_review_state where agent_id = $1 and conversation_id = $2", [agentId, conv]);
  return r.rows[0] ? Number(r.rows[0].s) : null;
};
/** Runs the Agent once in `conv` for the owner's `@` call; the system text it was given. */
async function runIn(w: World, conv: string): Promise<string> {
  await say(w.owner, conv, conv === w.agent.conversationId ? "你好" : `@${w.agent.handle} 你好`);
  gateway.reply("好的。");
  const ran = await app.agentWorker.runOnce();
  expect(ran).toBe(true);
  return gateway.calls.at(-1)!.system;
}

describe("the owner's own remark, flagged", () => {
  it("after catch-up neither the review nor the write gate hears anything through the new hearing position, even with the review behind", async () => {
    const w = await world("wgh");
    // The first catch-up step can leave these positions apart. A line of the owner's before the cut must not be evidence,
    // and a line from somebody else right on the cut must not come back as the context of what the owner says next.
    const seq = await db.tx(async (t) => {
      const before = await insertMessage(t, w.g, w.owner.id, "text", { text: "a" }, null);
      await insertMessage(t, w.g, w.owner.id, "text", { text: "b" }, null);
      const through = await insertMessage(t, w.g, w.mia.id, "text", { text: "c" }, null);
      await t.query(
        `insert into memory_review_state (agent_id, conversation_id, reviewed_seq) values ($1, $2, $3)
         on conflict (agent_id, conversation_id) do update set reviewed_seq = excluded.reviewed_seq`,
        [w.agent.id, w.g, before.seq],
      );
      await t.query(
        `insert into agent_group_state (agent_id, conversation_id, heard_from_seq) values ($1, $2, $3)
         on conflict (agent_id, conversation_id) do update set heard_from_seq = excluded.heard_from_seq`,
        [w.agent.id, w.g, through.seq],
      );
      await insertMessage(t, w.g, w.third.id, "text", { text: "d" }, null);
      return (await insertMessage(t, w.g, w.owner.id, "text", { text: "e" }, null)).seq;
    });
    gateway.reply(ops(add("A")));
    await flag(w.agent.id, w.g, seq, "own");
    await wake();
    const checks = judge.calls.filter((c) => c.questions[0]?.key === "general");
    expect(checks).toHaveLength(1);
    const owner = { who: "owner", text: "e" };
    const turns = [{ who: "other", text: "d" }, owner];
    expect(checks[0]!.state === JSON.stringify({ turns, note: "A" })).toBe(true);
    expect(JSON.stringify(JSON.parse(textOf(reviewCalls()[0]!)).conversation) === JSON.stringify([owner])).toBe(true);
    expect(await reviewedSeq(w.agent.id, w.g)).toBe(seq);
  });

  it("counts all speakers together against the review window and gives the gate every turn in order when they just fit", async () => {
    for (const over of [0, 1]) {
      const w = await world(`wgfit${over}`);
      const turns = Array.from({ length: app.deps.config.memory.reviewMessages + over }, (_, i) => ({
        who: i === 0 || i === app.deps.config.memory.reviewMessages + over - 1 ? "owner" : "other",
        text: String(i),
      }));
      const seq = await db.tx(async (t) => {
        let last = 0;
        for (const turn of turns) last = (await insertMessage(t, w.g, turn.who === "owner" ? w.owner.id : w.third.id, "text", { text: turn.text }, null)).seq;
        return last;
      });
      const before = judge.calls.length;
      gateway.reply(ops(add("A")));
      await flag(w.agent.id, w.g, seq, "own");
      await wake();
      const checks = judge.calls.slice(before).filter((c) => c.questions[0]?.key === "general");
      expect(checks.length).toBe(over === 0 ? 1 : 0);
      if (over === 0) expect(checks[0]!.state === JSON.stringify({ turns, note: "A" })).toBe(true);
      expect(await reviewedSeq(w.agent.id, w.g)).toBe(seq);
    }
  });

  it("keeps each addition unjudged when the group exchange between the owner's lines cannot fit whole", async () => {
    const w = await world("wgb");
    // Either line can be the reason for either note. Even leaving just the first intervening turn out can make an answer
    // look as though it belonged to a different question. A judge ready to refuse both must never be given that exchange.
    const seq = await db.tx(async (t) => {
      await insertMessage(t, w.g, w.owner.id, "text", { text: "a" }, null);
      for (let i = 0; i <= app.deps.config.memory.reviewMessages; i++) {
        await insertMessage(t, w.g, w.mia.id, "text", { text: String(i) }, null);
      }
      return (await insertMessage(t, w.g, w.owner.id, "text", { text: "b" }, null)).seq;
    });
    judge.answer(() => ({ sort: 1, general: 0, fact: 0, taste: 0, save_asked: 0 }));
    gateway.reply(ops(add("A"), add("B")));
    await flag(w.agent.id, w.g, seq, "own");
    await wake();
    expect(JSON.parse(textOf(reviewCalls()[0]!)).conversation.length).toBe(2);
    expect(judge.calls.filter((c) => c.questions[0]?.key === "general").length).toBe(0);
    await settled();
    const counts = await db.query("select name, sum(n)::int as n from memory_stats where name like 'gate_%' group by name order by name");
    expect(counts.rows).toEqual([{ name: "gate_candidates", n: 2 }, { name: "gate_unjudged", n: 2 }]);
    expect((await notesOf(w.owner)).length).toBe(2);
    expect((await chips(w.owner, w.agent.conversationId))[0].system.lines.length).toBe(2);
    expect(await reviewedSeq(w.agent.id, w.g)).toBe(seq);
  });

  it("the write gate knows the reviewing Agent's owner in either room and only the gate sees other speakers", async () => {
    const w = await world("wg");
    await say(w.mia, w.g, "a");
    await say(w.owner, w.g, "b");
    await say(w.third, w.g, "c");
    const seq = await say(w.owner, w.g, "d");
    judge.answer(() => ({ sort: 1, general: 0, fact: 0, taste: 0, save_asked: 0 }));
    gateway.reply(ops(add("A"), add("B", "self")));
    await flag(w.agent.id, w.g, seq, "own");
    await wake();
    const owner = [{ who: "owner", text: "b" }, { who: "owner", text: "d" }];
    const turns = [{ who: "other", text: "a" }, owner[0], { who: "other", text: "c" }, owner[1]];
    expect(JSON.stringify(JSON.parse(textOf(reviewCalls()[0]!)).conversation) === JSON.stringify(owner)).toBe(true);
    const checks = judge.calls.filter((c) => c.questions[0]?.key === "general");
    expect(checks).toHaveLength(2);
    for (const [i, note] of ["A", "B"].entries()) expect(checks[i]!.state === JSON.stringify({ turns, note })).toBe(true);
    // Both candidates have four settled negatives. The owner hears nothing in the Agent's own conversation either.
    expect((await chips(w.owner, w.agent.conversationId)).length).toBe(0);
    expect(await reviewedSeq(w.agent.id, w.g)).toBe(seq);
  });

  it("two minutes of quiet: one review of the group, from the owner's lines after the Agent joined, though the Agent never replied there", async () => {
    const w = await world("a");
    await say(w.mia, w.g, "MIA-SAID 我喜欢香菜");
    const seq = await say(w.owner, w.g, "我下周三要搬家了");
    judge.answer(() => ({ sort: 0.95 }));
    gateway.reply(ops(add("下周三要搬家")));
    await flag(w.agent.id, w.g, seq, "own");
    await wake(MIN);
    expect(reviewCalls()).toHaveLength(0);
    await wake(MIN);
    expect(reviewCalls()).toHaveLength(1);
    const parsed = JSON.parse(textOf(reviewCalls()[0]!));
    expect(parsed.conversation).toEqual([{ who: "owner", text: "我下周三要搬家了" }]);
    expect(textOf(reviewCalls()[0]!)).not.toContain("MIA-SAID");
    const origin = await db.query("select origin_conversation_id from owner_notes where owner_id = $1", [w.owner.id]);
    expect(origin.rows).toEqual([{ origin_conversation_id: w.g }]);
    expect(await notesOf(w.owner)).toMatchObject([{ text: "下周三要搬家", vault: false }]);
    expect(await flagRows(w.agent.id, "own")).toEqual([]);
    expect(await reviewedSeq(w.agent.id, w.g)).toBe(seq);
    expect((await chips(w.owner, w.agent.conversationId))[0].system).toMatchObject({ lines: ["记住了：下周三要搬家"], pending: false });
    // The Agent itself never posted in the group.
    const posted = await db.query("select count(*)::int as n from messages where conversation_id = $1 and sender_id = $2", [w.g, w.agent.id]);
    expect(posted.rows[0].n).toBe(0);
  });

  it("is the normal group review: it adds, to the owner's room and the Agent's own, both shown; a remove nobody asked for and a lock are dropped, no card is made of them, and the prompt offers no lock and no merge", async () => {
    const w = await world("b");
    const seeded = (await api(app, w.owner, "POST", "/api/memory/notes", { text: "喜欢喝茶", vault: false })).json;
    await api(app, w.owner, "POST", `/api/agents/${w.agent.id}/memory/notes`, { text: "回答要简短", vault: false });
    const seq = await say(w.owner, w.g, "我也喝咖啡，喝茶那条锁起来");
    judge.answer(() => ({ sort: 0.95, explicit_forget: 0.05, "faithful*": 0.95 }));
    gateway.reply(ops({ op: "remove", ref: "n1" }, { op: "lock", ref: "n1" }, add("答案要带例子", "self"), add("喝咖啡")));
    await flag(w.agent.id, w.g, seq, "own");
    await wake();
    const [call] = reviewCalls();
    const sent = JSON.parse(textOf(call!));
    expect(sent.notes).toEqual([
      { ref: "n1", room: "owner", text: "喜欢喝茶" },
      { ref: "n2", room: "self", text: "回答要简短" },
    ]);
    expect(sent.room_left).toEqual({ owner: 2000 - 4, self: 3000 - 5 });
    expect(call!.system.includes("主人又提到已记下的事实仍用 seen")).toBe(true);
    for (const word of ["used", "lock", "merge", "合并", "锁"]) expect([word, call!.system.includes(word)]).toEqual([word, false]);
    for (const op of ["replace", "remove"]) expect([op, call!.system.includes(`{"op":"${op}"`)]).toEqual([op, true]);
    expect((await notesOf(w.owner)).map((n) => [n.id, n.text, n.vault])).toEqual([
      [seeded.id, "喜欢喝茶", false],
      [expect.any(String), "喝咖啡", false],
    ]);
    const own = await api(app, w.owner, "GET", `/api/agents/${w.agent.id}/memory`);
    expect(own.json.notes.map((n: any) => n.text)).toEqual(["回答要简短", "答案要带例子"]);
    expect(judge.calls.flatMap((c) => c.questions.map((q) => q.key)).filter((k) => k.startsWith("explicit_") || k.startsWith("faithful"))).toEqual(["explicit_forget"]);
    expect((await chips(w.owner, w.agent.conversationId)).map((c) => [c.system.pending, c.system.notKept])).toEqual([[false, undefined]]);
  });

  it("the owner's own words asking for it there, a replace and a remove are done; a merge op beside them is dropped", async () => {
    const w = await world("bm");
    await api(app, w.owner, "POST", "/api/memory/notes", { text: "路由器在客厅", vault: false });
    await api(app, w.owner, "POST", "/api/memory/notes", { text: "路由器是华硕的", vault: false });
    const seq = await say(w.owner, w.g, "路由器那两条合成一条吧，我还养了只猫");
    judge.answer(() => ({ sort: 0.95, "faithful*": 0.95, explicit_forget: 0.95 }));
    gateway.reply(ops({ op: "merge", refs: ["n1", "n2"] }, { op: "replace", ref: "n1", text: "路由器在客厅，是华硕的" }, { op: "remove", ref: "n2" }, add("养了一只猫")));
    await flag(w.agent.id, w.g, seq, "own");
    await wake();
    expect((await notesOf(w.owner)).map((n) => n.text)).toEqual(["路由器在客厅，是华硕的", "养了一只猫"]);
    expect(judge.calls.flatMap((c) => c.questions.map((q) => q.key)).filter((k) => k.startsWith("explicit_") || k.startsWith("faithful"))).toEqual(["explicit_forget"]);
    expect((await chips(w.owner, w.agent.conversationId)).map((c) => [c.system.pending, [...c.system.lines].sort()])).toEqual([
      [false, ["忘掉了：路由器是华硕的", "改成了：路由器在客厅，是华硕的", "记住了：养了一只猫"].sort()],
    ]);
  });

  it("a merge op alone in a group is dropped: the notes stay as they were, nothing is joined; the add applies", async () => {
    const w = await world("bj");
    await api(app, w.owner, "POST", "/api/memory/notes", { text: "路由器在客厅", vault: false });
    await api(app, w.owner, "POST", "/api/memory/notes", { text: "路由器是华硕的", vault: false });
    const seq = await say(w.owner, w.g, "路由器那两条合成一条吧，我还养了只猫");
    judge.answer(() => ({ sort: 0.95 }));
    gateway.reply(ops({ op: "merge", refs: ["n1", "n2"] }, add("养了一只猫")));
    await flag(w.agent.id, w.g, seq, "own");
    await wake();
    expect((await notesOf(w.owner)).map((n) => n.text)).toEqual(["路由器在客厅", "路由器是华硕的", "养了一只猫"]);
    expect(await holding(db, '"merge"', "select ops as words from memory_changes where owner_id = $1", [w.owner.id])).toBe(0);
  });

  it("a seen is allowed in a group: the note it names is one stronger, with no change row, no chip, no judge call", async () => {
    const w = await world("bs");
    const seeded = (await api(app, w.owner, "POST", "/api/memory/notes", { text: "喜欢喝茶", vault: false })).json;
    const seq = await say(w.owner, w.g, "我还是爱喝茶");
    gateway.reply(ops({ op: "seen", ref: "n1" }, { op: "seen", ref: "n7" }));
    await flag(w.agent.id, w.g, seq, "own");
    await wake();
    const [call] = reviewCalls();
    expect(call!.system).toContain('{"op":"seen","ref":"n3"}');
    expect(call!.system).toContain('主人又提到了已有的某一条、没有新内容：用 {"op":"seen","ref":"n1"} 记一下，不要重复新增。');
    const note = (await notesOf(w.owner)).find((n) => n.id === seeded.id);
    expect(note).toBeDefined();
    expect((await api(app, w.owner, "GET", "/api/memory/notes")).json.notes[0].strength).toBe(1);
    expect((await db.query("select count(*)::int as n from memory_changes")).rows[0].n).toBe(0);
    // The group's own listening is asked of the judge; the review asked it nothing (no duplicate test, no sorting).
    expect(judge.calls.flatMap((c) => c.questions.map((q) => q.key)).filter((k) => k === "sort" || /^d\d+$/.test(k))).toEqual([]);
    expect(await chips(w.owner, w.agent.conversationId)).toEqual([]);
  });

  it("whichever trigger comes first does the whole job: the flag's wake-up after the Agent replied adds both the owner's note and the Agent's own, and the later quiet timer makes no second call", async () => {
    const w = await world("bb");
    await say(w.owner, w.g, `@${w.agent.handle} 以后回答短点`);
    gateway.reply("好的。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    await memory().idle();
    const seq = await say(w.owner, w.g, "我下周三要搬家了");
    judge.answer(() => ({ sort: 0.95 }));
    gateway.reply(ops(add("下周三要搬家"), add("回答要短", "self")));
    await flag(w.agent.id, w.g, seq, "own");
    await wake(2 * MIN);
    expect(reviewCalls()).toHaveLength(1);
    const sent = JSON.parse(textOf(reviewCalls()[0]!));
    expect(sent.conversation.map((m: any) => [m.who, m.text])).toEqual([
      ["owner", `@${w.agent.handle} 以后回答短点`],
      ["agent", "好的。"],
      ["owner", "我下周三要搬家了"],
    ]);
    expect((await notesOf(w.owner)).map((n) => n.text)).toEqual(["下周三要搬家"]);
    expect((await api(app, w.owner, "GET", `/api/agents/${w.agent.id}/memory`)).json.notes.map((n: any) => n.text)).toEqual(["回答要短"]);
    expect(await flagRows(w.agent.id, "own")).toEqual([]);
    await wake(10 * MIN);
    expect(reviewCalls()).toHaveLength(1);
  });

  it("an own flag in the Agent's own conversation points at nothing: deleted at once, nothing is asked", async () => {
    const w = await world("bc");
    const seq = await say(w.owner, w.agent.conversationId, "我下周三要搬家了");
    await flag(w.agent.id, w.agent.conversationId, seq, "own");
    await wake();
    expect(reviewCalls()).toHaveLength(0);
    expect(await flagRows(w.agent.id, "own")).toEqual([]);
  });

  it("a note the sorting locked into the vault is still usable in that group, and in the owner's own conversation, and not in another group", async () => {
    const w = await world("c");
    const other = await group(app, w.mia, "别的群", [w.owner, await signUp(app, "thrx")]);
    expect((await api(app, w.owner, "POST", `/api/conversations/${other}/members`, { principalId: w.agent.id })).status).toBe(201);
    const seq = await say(w.owner, w.g, "我下周三要搬家了");
    judge.answer(() => ({ sort: 0.05 }));
    gateway.reply(ops(add("下周三要搬家")));
    await flag(w.agent.id, w.g, seq, "own");
    await wake();
    expect(await notesOf(w.owner)).toMatchObject([{ text: "下周三要搬家", vault: true }]);
    expect((await chips(w.owner, w.agent.conversationId))[0].system).toMatchObject({ vaultLines: [true] });
    expect(await runIn(w, w.g)).toContain("下周三要搬家");
    expect(await runIn(w, other)).not.toContain("下周三要搬家");
    expect(await runIn(w, w.agent.conversationId)).toContain("下周三要搬家");
  });

  it("a co-member connected to the group sees no notice, push or trace; the model is not shown another member's lines", async () => {
    const w = await world("d");
    const theirs = await connect(app, w.mia);
    const mine = await connect(app, w.owner);
    await say(w.mia, w.g, "MIA-SAID 我讨厌香菜");
    const seq = await say(w.owner, w.g, "我下周三要搬家了");
    gateway.reply(ops(add("下周三要搬家")));
    await flag(w.agent.id, w.g, seq, "own");
    await wake();
    await mine.next((e) => e.type === "message" && e.message.system?.event === "memory_changed");
    await settle();
    expect(textOf(reviewCalls()[0]!)).not.toContain("MIA-SAID");
    expect(JSON.stringify(theirs.events)).not.toMatch(/memory_changed|记忆已更新|记住了/);
    expect(JSON.stringify(await messagesOf(w.mia, w.g))).not.toMatch(/memory_changed|记忆已更新|记住了/);
    expect((await api(app, w.mia, "GET", `/api/conversations/${w.agent.conversationId}/messages`)).status).toBe(404);
  });
});

describe("what happens to the flags", () => {
  it("a flag whose message is not the owner's visible one is deleted at once: nothing is asked", async () => {
    const w = await world("e");
    const theirs = await say(w.mia, w.g, "我下周三要搬家了");
    await flag(w.agent.id, w.g, theirs, "own");
    await flag(w.agent.id, w.g, 9_999, "own");
    await wake();
    expect(reviewCalls()).toHaveLength(0);
    expect(await flagRows(w.agent.id, "own")).toEqual([]);
  });

  it("a review that moves reviewed_seq past them deletes them, whichever review it is (a reply-triggered one too)", async () => {
    const w = await world("f");
    const seq = await say(w.owner, w.g, `@${w.agent.handle} 记住我下周三要搬家`);
    await flag(w.agent.id, w.g, seq, "own", false);
    judge.answer(() => ({ sort: 0.95 }));
    gateway.reply("好的。").reply(ops(add("下周三要搬家")));
    expect(await app.agentWorker.runOnce()).toBe(true);
    await memory().idle();
    expect(reviewCalls()).toHaveLength(1);
    expect(await flagRows(w.agent.id, "own")).toEqual([]);
    expect(await reviewedSeq(w.agent.id, w.g)).toBeGreaterThanOrEqual(seq);
    // A later wake-up has nothing to do.
    memory().flagged(w.agent.id, w.g, "own");
    await wake();
    expect(reviewCalls()).toHaveLength(1);
  });

  it("a call that could not be made is tried once more after the quiet time, then the flags are gone; reviewed_seq does not move", async () => {
    const w = await world("g");
    const seq = await say(w.owner, w.g, "我下周三要搬家了");
    gateway.fail("provider_unavailable").fail("provider_unavailable");
    await flag(w.agent.id, w.g, seq, "own");
    await wake();
    expect(reviewCalls()).toHaveLength(1);
    expect(await flagRows(w.agent.id, "own")).toEqual([seq]);
    expect(await reviewedSeq(w.agent.id, w.g)).toBeNull();
    await wake();
    expect(reviewCalls()).toHaveLength(2);
    expect(await flagRows(w.agent.id, "own")).toEqual([]);
    await wake(30 * MIN);
    expect(reviewCalls()).toHaveLength(2);
  });

  it("a review the memory allowance refused loses no try: the flags are kept with no try counted, and the pair is woken at the next site midnight plus the quiet time", async () => {
    const w = await world("gq");
    const { nextSiteMidnight, siteDay } = await import("../src/accounts/store.ts");
    const seq = await say(w.owner, w.g, "我下周三要搬家了");
    await db.query("insert into memory_usage (owner_id, day, used_micro) select $1, d::date, 900000000000 from generate_series($2::date, $2::date + 1, interval '1 day') d on conflict (owner_id, day) do update set used_micro = 900000000000", [w.owner.id, siteDay(new Date(), app.deps.config.siteTimezone)]);
    await flag(w.agent.id, w.g, seq, "own");
    await wake();
    expect(reviewCalls()).toHaveLength(0);
    expect((await db.query("select tries from memory_flags where agent_id = $1 and kind = 'own'", [w.agent.id])).rows).toEqual([{ tries: 0 }]);
    // Not woken again after the quiet time (that would be a counted try's): at the next site midnight plus the quiet time.
    const due = nextSiteMidnight(new Date(clock.now()), app.deps.config.siteTimezone).getTime() - clock.now() + app.deps.config.memory.groupQuietMs;
    await wake(due - MIN);
    expect((await db.query("select tries from memory_flags where agent_id = $1 and kind = 'own'", [w.agent.id])).rows).toEqual([{ tries: 0 }]);
    await db.query("delete from memory_usage where owner_id = $1", [w.owner.id]);
    gateway.reply(ops(add("下周三要搬家")));
    await wake(MIN + 1000);
    expect(reviewCalls()).toHaveLength(1);
    expect(await flagRows(w.agent.id, "own")).toEqual([]);
  });

  it("a charged answer nothing of which can be used counts as reviewed: the flags go with reviewed_seq", async () => {
    const w = await world("h");
    const seq = await say(w.owner, w.g, "我下周三要搬家了");
    gateway.reply("好的，记下了。", { usage: { inputTokens: 100, outputTokens: 20 } });
    await flag(w.agent.id, w.g, seq, "own");
    await wake();
    expect(await flagRows(w.agent.id, "own")).toEqual([]);
    expect(await reviewedSeq(w.agent.id, w.g)).toBe(seq);
    expect(await notesOf(w.owner)).toEqual([]);
  });

  it("an Agent that is no longer the owner's reviewing one there (shared notes off): nothing is asked, the flags are deleted", async () => {
    const w = await world("i");
    const seq = await say(w.owner, w.g, "我下周三要搬家了");
    await flag(w.agent.id, w.g, seq, "own");
    await db.query("update agents set shared_notes = false where principal_id = $1", [w.agent.id]);
    await wake();
    expect(reviewCalls()).toHaveLength(0);
    expect(await flagRows(w.agent.id, "own")).toEqual([]);
  });
});

describe("both kinds in one wake-up", () => {
  it("the own review first, then the hearsay call; never overlapping", async () => {
    const w = await world("j");
    const mine = await say(w.owner, w.g, "我下周三要搬家了");
    const theirs = await say(w.mia, w.g, "小李下周要去北京出差");
    const hold = gateway.hang();
    gateway.reply(entries(["m1", "主人下周要去北京出差"]));
    await flag(w.agent.id, w.g, mine, "own");
    await flag(w.agent.id, w.g, theirs, "hearsay");
    clock.advance(2 * MIN);
    await hold.reached;
    await settle();
    expect(reviewCalls()).toHaveLength(1);
    expect(hearsayCalls()).toHaveLength(0);
    hold.release(ops());
    await memory().idle();
    expect(hearsayCalls()).toHaveLength(1);
    expect(gateway.calls.slice(first).map((c) => (c.system.includes("记忆整理员") ? "review" : "hearsay"))).toEqual(["review", "hearsay"]);
    expect(await flagRows(w.agent.id, "own")).toEqual([]);
    expect(await flagRows(w.agent.id, "hearsay")).toEqual([]);
    const rows = await db.query("select text from agent_hearsay where agent_id = $1", [w.agent.id]);
    expect(rows.rows).toEqual([{ text: "主人下周要去北京出差" }]);
  });
});

describe("from the judgement to the review (the proactive scheduler tells the reviewer)", () => {
  it("a person's message answered as the owner's own remark is flagged, and reviewed after the quiet", async () => {
    const w = await world("k", "读书会", { proactive: false });
    judge.answer(() => ({ h1o: 0.95, sort: 0.95 }));
    gateway.reply(ops(add("下周三要搬家")));
    const seq = await say(w.owner, w.g, "我下周三要搬家了");
    await vi.waitFor(() => expect(clock.timers()).toBeGreaterThan(0), { timeout: 5000 });
    expect(await flagRows(w.agent.id, "own")).toEqual([seq]);
    await wake();
    expect(reviewCalls()).toHaveLength(1);
    expect(await notesOf(w.owner)).toMatchObject([{ text: "下周三要搬家" }]);
    expect(await flagRows(w.agent.id, "own")).toEqual([]);
  });

  it("someone else's message answered as hearsay is flagged, and becomes an entry after the quiet", async () => {
    const w = await world("l", "读书会", { proactive: false });
    judge.answer(() => ({ h1: 0.95 }));
    gateway.reply(entries(["m1", "主人下周要去北京出差"]));
    const seq = await say(w.mia, w.g, "小李下周要去北京出差");
    await vi.waitFor(() => expect(clock.timers()).toBeGreaterThan(0), { timeout: 5000 });
    expect(await flagRows(w.agent.id, "hearsay")).toEqual([seq]);
    await wake();
    expect(hearsayCalls()).toHaveLength(1);
    const rows = await db.query("select text, speaker_id from agent_hearsay where agent_id = $1", [w.agent.id]);
    expect(rows.rows).toEqual([{ text: "主人下周要去北京出差", speaker_id: w.mia.id }]);
  });
});

describe("after a restart", () => {
  it("flags left over are armed again; flags older than a day are dropped", async () => {
    const w = await world("m");
    const seq = await say(w.owner, w.g, "我下周三要搬家了");
    await flag(w.agent.id, w.g, seq, "own", false);
    const old = await say(w.mia, w.g, "很早以前的话");
    await flag(w.agent.id, w.g, old, "hearsay", false);
    await db.query("update memory_flags set created_at = now() - interval '25 hours' where kind = 'hearsay'");
    expect(await memory().resume()).toBe(1);
    // The pair's flag wake-up (two timers) and the dream sweep's.
    expect(clock.timers()).toBe(3);
    expect(await flagRows(w.agent.id, "hearsay")).toEqual([]);
    gateway.reply(ops(add("下周三要搬家")));
    await wake();
    expect(reviewCalls()).toHaveLength(1);
    expect(await flagRows(w.agent.id, "own")).toEqual([]);
  });
});
