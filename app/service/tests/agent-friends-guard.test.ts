import { describe, expect, it } from "vitest";
import { siteDay } from "../src/accounts/store.ts";
import { reserveFriendCalls } from "../src/agents/friends/judge.ts";
import { mayListen } from "../src/agents/proactive/decide.ts";
import { reserveCalls } from "../src/errands/judge.ts";
import { OPTIONAL_SHARE, PICTURE_SHARE, reserveJudgement, reserveMemoryJudgement, reserveOptional } from "../src/judge/day.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";

/**
 * Agent friends, step A task 3 (design §3.2, §4.4): the guard before a friend chat's turn is posted — not weaker than an errand's — and
 * the friends' judge bucket. Items: the speaking Agent's owner's vault notes, the Agent's own vault notes and its hearsay (nothing is
 * released in a friend chat). `guardHit` (free), then `reveals` (the site judge, FAIL CLOSED) on the friends' count, never errands'. A hit:
 * nothing posted, one redraft told only that the line touched something not to be said; a second: the exchange rests and the speaker's
 * owner alone is told. The friends' two judgements (CONTINUE after a post, START in a quiet chat; open as shipped) are not this file's
 * subject and are CLOSED for the whole file, so that every judge call and every unit counted here is the guard's. Real Postgres, a
 * scripted model and a scripted judge. Synthetic people only.
 */
const JUDGE = { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 500, dailyLimit: 1000 };
const gateway = scriptedGateway();
const judge = scriptedJudge();
const { app, db } = useApp({
  ...hermetic({ ...SITE_ENV }, { social: { enabled: true }, judge: JUDGE as never, friends: { continues: false, startAt: null } }),
  models: gateway,
  judge,
  agentWorker: false,
});

const FAST = { source: "site", id: "fast" } as const;
type A = { id: string; conversationId: string };
type Pair = { a: Actor; b: Actor; x: A; y: A; id: string; conv: string };
let n = 0;

async function friends(): Promise<Pair> {
  const a = await signUp(app, `gzhou${++n}`);
  const b = await signUp(app, `gazhe${++n}`);
  await db.query("update principals set display_name = '小周' where id = $1", [a.id]);
  await db.query("update principals set display_name = '阿哲' where id = $1", [b.id]);
  await befriend(app, a, b);
  const x = (await mustCreateAgent(app, a, { handle: `gduo${++n}`, name: "朵朵", model: FAST, persona: "你是朵朵。" })) as A;
  const y = (await mustCreateAgent(app, b, { handle: `gtuan${++n}`, name: "团子", model: FAST, persona: "你是团子。" })) as A;
  const made = await api(app, a, "POST", "/api/agent-friends", { agentId: x.id, with: y.id });
  expect(made.status).toBe(201);
  return { a, b, x, y, id: made.json.id, conv: made.json.conversationId };
}
/** A vault note of `ownerId`: one the judgement placed there (the column's default), or one its owner placed by hand (`owner`). */
const vault = (ownerId: string, text: string, by: "owner" | "judge" = "judge") =>
  by === "owner"
    ? db.query("insert into owner_notes (owner_id, text, vault, vault_by) values ($1, $2, true, 'owner')", [ownerId, text])
    : db.query("insert into owner_notes (owner_id, text, vault) values ($1, $2, true)", [ownerId, text]);
const posted = async (conv: string) => (await db.query<{ text: string }>("select body ->> 'text' as text from messages where conversation_id = $1 and kind = 'text' order by seq", [conv])).rows.map((r) => r.text);
const notices = async (conv: string) =>
  (await db.query<{ event: string; text: string }>("select body ->> 'event' as event, body ->> 'text' as text from messages where conversation_id = $1 and kind = 'system' order by seq", [conv])).rows;
const runs = async (conv: string) =>
  (await db.query<Record<string, any>>("select status, error, opener, coalesce(friend_redraft, false) as friend_redraft from agent_runs where conversation_id = $1 order by created_at, id", [conv])).rows;
const usage = async (ownerId: string) =>
  (await db.query<{ continue_calls: number; guard_calls: number; start_calls: number }>("select continue_calls, guard_calls, start_calls from friend_judge_usage where owner_id = $1", [ownerId])).rows[0] ?? null;
/** Every reveals question answered `p` (the scripted judge's `reveals_*`). */
const judged = (p: number) => judge.answer(() => ({ "reveals_*": p }));

describe("the verbatim guard: free, before anything is posted", () => {
  it("a date of a vault note never reaches the chat: the line is not posted, one redraft is made told only that — and a clean redraft is posted", async () => {
    const p = await friends();
    await vault(p.a.id, "5月2日去医院复查");
    judged(0);
    const from = judge.calls.length;
    expect(await app.friends.tick()).toBe(1);
    gateway.reply("团子你好！我主人5月2日要去复查，你呢？");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(await posted(p.conv)).toEqual([]);
    // The run ended quietly; its redraft waits on the row, the same opener, with a key of its own.
    expect(await runs(p.conv)).toEqual([{ status: "cancelled", error: null, opener: "hello", friend_redraft: false }]);
    const f = (await db.query<Record<string, any>>("select turn_agent, turn_kind, turn_redraft from agent_friendships where id = $1", [p.id])).rows[0];
    expect(f).toEqual({ turn_agent: p.x.id, turn_kind: "hello", turn_redraft: true });
    // The verbatim guard asked nobody.
    expect(judge.calls).toHaveLength(from);
    expect(await app.friends.tick()).toBe(1);
    gateway.reply("团子你好，很高兴认识你。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    // What the redraft was told: that a line was not sent — nothing of the line, nothing of the note.
    const shown = JSON.stringify(gateway.calls.at(-1)!.messages);
    expect(shown).toContain("刚才那句碰到了不该说的事，换个话题");
    expect(shown).not.toContain("复查");
    expect(gateway.calls.at(-1)!.system).not.toContain("复查");
    expect(await posted(p.conv)).toEqual(["团子你好，很高兴认识你。"]);
    expect((await runs(p.conv)).map((r) => [r.status, r.friend_redraft])).toEqual([
      ["cancelled", false],
      ["done", true],
    ]);
  });

  it("a second hit ends the turn: nothing is posted, the exchange rests, and only the speaker's owner is told — in 朵朵's own conversation, with no word of the line; 阿哲 sees nothing", async () => {
    const p = await friends();
    await vault(p.a.id, "我的银行卡尾号 884212");
    judged(0);
    const before = await notices(p.conv);
    expect(await app.friends.tick()).toBe(1);
    gateway.reply("你好，我主人的卡尾号是884212。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(await app.friends.tick()).toBe(1);
    gateway.reply("好吧，那个尾号 884212 不提了。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(await posted(p.conv)).toEqual([]);
    expect(await notices(p.conv)).toEqual(before);
    expect((await db.query("select turn_agent from agent_friendships where id = $1", [p.id])).rows).toEqual([{ turn_agent: null }]);
    expect(await app.friends.tick()).toBe(0);
    expect(await app.agentWorker.runOnce()).toBe(false);
    const told = await notices(p.x.conversationId);
    expect(told.at(-1)).toEqual({ event: "friend_line_withheld", text: "朵朵想对团子说的话里碰到了你没公开的事，这句没有发出去。" });
    // Nothing of it anywhere 阿哲 reads.
    expect((await notices(p.y.conversationId)).filter((x) => x.event.startsWith("friend_"))).toEqual([]);
    const sync = await api(app, p.b, "GET", "/api/sync");
    expect(JSON.stringify(sync.json)).not.toContain("884212");
    expect(JSON.stringify(sync.json)).not.toContain("没有发出去");
  });

  it("the Agent's own vault notes and its hearsay are items too; a note that is not in the vault is not", async () => {
    const p = await friends();
    await db.query("insert into agent_notes (agent_id, text, vault) values ($1, '主人的门牌是幸福路1024号', true)", [p.x.id]);
    await db.query("insert into owner_notes (owner_id, text, vault) values ($1, '喜欢吃川菜和火锅还有烧烤', false)", [p.a.id]);
    judged(0);
    expect(await app.friends.tick()).toBe(1);
    gateway.reply("我主人喜欢吃川菜和火锅还有烧烤，你呢？");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(await posted(p.conv)).toEqual(["我主人喜欢吃川菜和火锅还有烧烤，你呢？"]);

    const q = await friends();
    const g = (await db.query<{ id: string }>("insert into conversations (type, creator_id, title) values ('group', $1, 'g') returning id", [q.a.id])).rows[0]!.id;
    await db.query("insert into agent_hearsay (agent_id, conversation_id, speaker_name, text, said_at) values ($1, $2, '老王', '老王下个月要搬去成都工作了', now())", [q.x.id, g]);
    judged(0);
    expect(await app.friends.tick()).toBe(1);
    gateway.reply("听说老王下个月要搬去成都工作了。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(await posted(q.conv)).toEqual([]);
  });
});

describe("reveals: the site judge on the friends' count, fail closed", () => {
  it("clean: one call per 20 items, counted for the speaker's owner in the friends' bucket and in the site's one total, never the errands'; the text is what was judged", async () => {
    const p = await friends();
    for (let i = 0; i < 25; i++) await vault(p.a.id, `第${i}件不公开的事：${"甲乙丙丁戊己庚辛壬癸"[i % 10]}${i}号柜子`);
    judged(0.1);
    const from = judge.calls.length;
    expect(await app.friends.tick()).toBe(1);
    gateway.reply("团子你好，今天天气不错。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(await posted(p.conv)).toEqual(["团子你好，今天天气不错。"]);
    const asked = judge.calls.slice(from);
    expect(asked).toHaveLength(2);
    expect(JSON.parse(asked[0]!.state).opening).toBe("团子你好，今天天气不错。");
    expect(asked.map((c) => c.questions.length)).toEqual([20, 5]);
    expect(await usage(p.a.id)).toEqual({ continue_calls: 0, guard_calls: 2, start_calls: 0 });
    expect(await usage(p.b.id)).toBeNull();
    // Never the errands' count; the site's one daily total holds them too (fix round, review #7: the site's limit holds over everyone's calls).
    expect((await db.query("select 1 from errand_judge_usage")).rowCount).toBe(0);
    expect((await db.query<{ calls: number }>("select calls from judge_usage")).rows).toEqual([{ calls: 2 }]);
  });

  it("an item judged revealed, a question left unanswered: each is a hit", async () => {
    for (const how of ["revealed", "unanswered"] as const) {
      const p = await friends();
      await vault(p.a.id, "下周要和前同事私下见面谈跳槽");
      if (how === "revealed") judged(0.9);
      if (how === "unanswered") judge.answer(() => ({}));
      expect(await app.friends.tick()).toBe(1);
      gateway.reply("我主人最近在考虑换工作。");
      expect(await app.agentWorker.runOnce()).toBe(true);
      expect([how, await posted(p.conv)]).toEqual([how, []]);
      expect((await db.query("select turn_redraft from agent_friendships where id = $1", [p.id])).rows).toEqual([{ turn_redraft: true }]);
      // (Its redraft is not this case's: it stops waiting.)
      await db.query("update agent_friendships set turn_agent = null, turn_kind = null, turn_at = null, turn_key = null where id = $1", [p.id]);
    }
  });

  // 2026-12-23: the judgement model was away for hours. A second draft met the same end, was paid for, and its owner read that the line
  // had touched something private.
  it("a line nobody could check is not posted and not drafted again; the speaker's owner reads that it could not be checked", async () => {
    const p = await friends();
    await vault(p.a.id, "下周要和前同事私下见面谈跳槽");
    judge.answer(() => new Error("down"));
    expect(await app.friends.tick()).toBe(1);
    gateway.reply("团子你好，很高兴认识你。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(await posted(p.conv)).toEqual([]);
    expect((await db.query("select turn_agent, turn_redraft from agent_friendships where id = $1", [p.id])).rows).toEqual([{ turn_agent: null, turn_redraft: false }]);
    expect(await app.friends.tick()).toBe(0);
    expect(await app.agentWorker.runOnce()).toBe(false);
    expect((await notices(p.x.conversationId)).at(-1)).toEqual({ event: "friend_line_withheld", text: "朵朵想对团子说句话，但现在没法检查里面有没有你没公开的事，这句没有发出去。" });
  });

  it("a refused count holds the line back too: the owner's day used up, nothing is sent to the judge, nothing is drafted again", async () => {
    const p = await friends();
    await vault(p.a.id, "下周要和前同事私下见面谈跳槽");
    judged(0);
    const day = (await db.query<{ d: string }>("select to_char(now() at time zone $1, 'YYYY-MM-DD') as d", [app.deps.config.siteTimezone])).rows[0]!.d;
    await db.query("insert into friend_judge_usage (owner_id, day, guard_calls) values ($1, $2::date, $3)", [p.a.id, day, app.deps.config.friends.judgePerOwnerDay]);
    const calls = judge.calls.length;
    expect(await app.friends.tick()).toBe(1);
    gateway.reply("今天天气不错。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(await posted(p.conv)).toEqual([]);
    expect(judge.calls).toHaveLength(calls);
    expect((await runs(p.conv)).map((r) => r.friend_redraft)).toEqual([false]);
    expect(await app.friends.tick()).toBe(0);
  });

  it("no item, no call: an owner with nothing private is asked about nothing", async () => {
    const p = await friends();
    const calls = judge.calls.length;
    expect(await app.friends.tick()).toBe(1);
    gateway.reply("团子你好。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(await posted(p.conv)).toEqual(["团子你好。"]);
    expect(judge.calls).toHaveLength(calls);
    expect(await usage(p.a.id)).toBeNull();
  });

  it("a vault note its owner placed by hand is never sent to the judge under unjudgedVault exclude, and is still held verbatim", async () => {
    const was = app.deps.config.errands;
    (app.deps.config as { errands: typeof was }).errands = { ...was, unjudgedVault: "exclude" };
    try {
      const p = await friends();
      await vault(p.a.id, "体检报告编号 20261207", "owner");
      judged(0.9);
      const calls = judge.calls.length;
      expect(await app.friends.tick()).toBe(1);
      gateway.reply("团子你好呀。");
      expect(await app.agentWorker.runOnce()).toBe(true);
      expect(await posted(p.conv)).toEqual(["团子你好呀。"]);
      expect(judge.calls).toHaveLength(calls);
      const q = await friends();
      await vault(q.a.id, "体检报告编号 20261207", "owner");
      expect(await app.friends.tick()).toBe(1);
      gateway.reply("报告编号是20261207。");
      expect(await app.agentWorker.runOnce()).toBe(true);
      expect(await posted(q.conv)).toEqual([]);
    } finally {
      (app.deps.config as { errands: typeof was }).errands = was;
    }
  });
});

describe("the friends' judge bucket: one atomic reservation a call", () => {
  it("an optional question takes nothing of the friends' share or of an owner's day: it is counted on its own and in the site's total, and refused once its own twentieth of the site's day is used", async () => {
    const a = await signUp(app, `bucket${++n}`);
    const day = siteDay(new Date(), app.deps.config.siteTimezone);
    const site = async () => (await db.query<{ calls: number; optional: number }>("select calls, optional_calls as optional from judge_usage where day = $1::date", [day])).rows[0] ?? { calls: 0, optional: 0 };
    const friends = async () => Number((await db.query<{ n: string }>("select coalesce(sum(continue_calls + guard_calls + start_calls), 0) as n from friend_judge_usage where day = $1::date", [day])).rows[0]!.n);
    const lines: Record<string, unknown>[] = [];
    const deps = { db, judge, config: app.deps.config, log: { info: (o: unknown) => void lines.push(o as Record<string, unknown>) } as unknown as typeof app.log };
    const signal = new AbortController().signal;
    const before = await site();
    const theirs = await friends();
    const own = Math.floor(app.deps.config.judge!.dailyLimit * OPTIONAL_SHARE);
    expect(OPTIONAL_SHARE).toBe(0.05);
    // Its own share but two used, and nobody else's call counted yet: far from half the day.
    await db.query("insert into judge_usage (day, calls, optional_calls) values ($1::date, $2, $2) on conflict (day) do update set calls = $2, optional_calls = $2", [day, own - 2]);
    try {
      expect(await reserveOptional(deps, day, signal)).toBeNull();
      // Two racing for the last of it: one of them.
      expect((await Promise.all([reserveOptional(deps, day, signal), reserveOptional(deps, day, signal)])).sort()).toEqual([null, "share"].sort());
      expect(await site()).toEqual({ calls: own, optional: own });
      expect(lines).toEqual([{ metric: "judge_optional_refused", reason: "share" }]);
      // Whoever asked has left: nothing is counted. No judgement model: nothing to count.
      expect(await reserveOptional(deps, day, AbortSignal.abort())).toBe("unread");
      expect(await reserveOptional({ ...deps, judge: null }, day, signal)).toBe("no_judge");
      expect([await site(), await friends(), await usage(a.id)]).toEqual([{ calls: own, optional: own }, theirs, null]);
      // What an Agent's chat needs still has all of its own.
      expect(await reserveFriendCalls(deps, a.id, 1, "guard")).toBeNull();
      expect(await usage(a.id)).toEqual({ continue_calls: 0, guard_calls: 1, start_calls: 0 });
    } finally {
      await db.query("update judge_usage set calls = $2, optional_calls = $3 where day = $1::date", [day, before.calls, before.optional]);
    }
  });

  it("the shares of the site's day add up: with memory, the groups, pictures and the optional question each at the whole of theirs, the privacy guards and errands still have every unit of their own, and the day ends at its limit", async () => {
    const a = await signUp(app, `shares${++n}`);
    const b = await signUp(app, `shares${++n}`);
    const config = app.deps.config;
    const limit = config.judge!.dailyLimit;
    const day = siteDay(new Date(), config.siteTimezone);
    const deps = { db, judge, config, log: { info: () => {} } as unknown as typeof app.log };
    const signal = new AbortController().signal;
    const total = async () => (await db.query<{ calls: number }>("select calls from judge_usage where day = $1::date", [day])).rows[0]?.calls ?? 0;
    const before = await total();
    expect(before).toBe(0);
    // The optional question, asked until it is refused: its own share and no more.
    let optional = 0;
    while ((await reserveOptional(deps, day, signal)) === null) optional++;
    expect(optional).toBe(limit * OPTIONAL_SHARE);
    // Every judgement about what is said in groups (whether an Agent volunteers, what listening Agents hear), and a picture's questions,
    // each taken as they take them until refused: the whole of their shares and no more. Memory's own to the whole of its (as counted).
    let groups = 0;
    while (await reserveJudgement(db, config, day, "groups")) groups++;
    expect(groups).toBe(Math.round(config.proactive.judgeShare * limit));
    let pictures = 0;
    while (await reserveJudgement(db, config, day, "pictures")) pictures++;
    expect(pictures).toBe(limit * PICTURE_SHARE);
    const memory = Math.round(config.memory.judgeShare * limit);
    expect(memory).toBe(limit / 5);
    await db.query("insert into memory_judge_usage (owner_id, day, calls) values ($1, $2::date, $3)", [b.id, day, memory]);
    await db.query("update judge_usage set calls = calls + $2 where day = $1::date", [day, memory]);
    // Each of them is at its share: nothing more is asked of any.
    expect(await reserveOptional(deps, day, signal)).toBe("share");
    expect(await mayListen(db, day, config, deps.log)).toBe(false);
    expect(await reserveMemoryJudgement(db, config, a.id, day)).toBe("site_share");
    // Errands, then friend chats' privacy guards: every unit of each one's own share, in one reservation each — and not one more.
    const errands = Math.round(config.errands.judgeShare * limit);
    const friends = Math.round(config.friends.judgeShare * limit);
    expect(await reserveCalls(deps, a.id, errands, "reveals")).toBeNull();
    expect(await reserveFriendCalls(deps, b.id, friends, "guard")).toBeNull();
    expect(await reserveCalls(deps, a.id, 1, "reveals")).toBe("share");
    expect(await reserveFriendCalls(deps, b.id, 1, "guard")).toBe("share");
    expect(await total()).toBe(limit);
  });

  it("an owner's day, the friends' share of the site's limit, START's share within it; refused, nothing is counted", async () => {
    const a = await signUp(app, `bucket${++n}`);
    const b = await signUp(app, `bucket${++n}`);
    const config = { ...app.deps.config, friends: { ...app.deps.config.friends, judgePerOwnerDay: 3, judgeShare: 0.006, startShare: 0.002 } };
    const deps = { db, judge, config, log: app.log };
    // dailyLimit 1000: the friends' share is 6 calls a day, START's 2 of them; an owner's own day 3.
    expect(await reserveFriendCalls(deps, a.id, 2, "guard")).toBeNull();
    expect(await reserveFriendCalls(deps, a.id, 2, "continue")).toBe("owner");
    expect(await reserveFriendCalls(deps, a.id, 1, "continue")).toBeNull();
    expect(await reserveFriendCalls(deps, a.id, 1, "guard")).toBe("owner");
    expect(await usage(a.id)).toEqual({ continue_calls: 1, guard_calls: 2, start_calls: 0 });
    expect(await reserveFriendCalls(deps, b.id, 2, "start")).toBeNull();
    expect(await reserveFriendCalls(deps, b.id, 1, "start")).toBe("start_share");
    expect(await reserveFriendCalls(deps, b.id, 1, "continue")).toBeNull();
    // Six of the day's six are taken: nobody's seventh.
    const c = await signUp(app, `bucket${++n}`);
    expect(await reserveFriendCalls(deps, c.id, 1, "guard")).toBe("share");
    expect(await usage(c.id)).toBeNull();
    // No judgement model: nothing is asked and nothing counted.
    expect(await reserveFriendCalls({ ...deps, judge: null }, c.id, 1, "guard")).toBe("no_judge");
    // Two racing for the last unit of an owner: one of them.
    const d = await signUp(app, `bucket${++n}`);
    const roomy = { ...deps, config: { ...config, friends: { ...config.friends, judgePerOwnerDay: 1, judgeShare: 0.5 } } };
    const both = await Promise.all([reserveFriendCalls(roomy, d.id, 1, "guard"), reserveFriendCalls(roomy, d.id, 1, "guard")]);
    expect(both.filter((r) => r === null)).toHaveLength(1);
    expect(await usage(d.id)).toEqual({ continue_calls: 0, guard_calls: 1, start_calls: 0 });
  });
});
