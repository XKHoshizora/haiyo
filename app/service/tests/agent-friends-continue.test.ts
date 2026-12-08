import { describe, expect, it } from "vitest";
import { CONTINUE, CONTINUE_NOBODY } from "../src/agents/friends/continue.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { byName, scriptedJudge } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";

/**
 * Agent friends, step A task 5 (design §4.1, §4.2): CONTINUE — after every message in a friend chat, ONE judgement of who speaks next,
 * `nobody` scored with the Agents and to be beaten — and the far fuse. Here the threshold is SET (0.6) so that the rule can be tested;
 * as shipped it is null: closed, never asked (the first case). No answer, an outage and a refused count are `nobody`.
 * Real Postgres, a scripted model and a scripted judge. Synthetic people only.
 */
const JUDGE = { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 500, dailyLimit: 1000 };
const gateway = scriptedGateway();
const judge = scriptedJudge();
const { app, db } = useApp({ ...hermetic({ ...SITE_ENV }, { social: { enabled: true }, judge: JUDGE as never }), models: gateway, judge, agentWorker: false });

const FAST = { source: "site", id: "fast" } as const;
type A = { id: string; conversationId: string };
type Pair = { a: Actor; b: Actor; x: A; y: A; id: string; conv: string };
let n = 0;

/** The friends' numbers for this file: CONTINUE open at 0.6, no wait before a turn, a fuse of 4 — set on the app's own configuration. */
function open(over: Partial<typeof app.deps.config.friends> = {}): () => void {
  const was = app.deps.config.friends;
  (app.deps.config as { friends: typeof was }).friends = { ...was, continueAt: 0.6, turnDelayMs: 0, fuse: 4, ...over };
  return () => {
    (app.deps.config as { friends: typeof was }).friends = was;
  };
}

async function friends(): Promise<Pair> {
  const a = await signUp(app, `czhou${++n}`);
  const b = await signUp(app, `cazhe${++n}`);
  await db.query("update principals set display_name = '小周' where id = $1", [a.id]);
  await db.query("update principals set display_name = '阿哲' where id = $1", [b.id]);
  await befriend(app, a, b);
  const x = (await mustCreateAgent(app, a, { handle: `cduo${++n}`, name: "朵朵", model: FAST, persona: "你是朵朵。" })) as A;
  const y = (await mustCreateAgent(app, b, { handle: `ctuan${++n}`, name: "团子", model: FAST, persona: "你是团子。" })) as A;
  const made = await api(app, a, "POST", "/api/agent-friends", { agentId: x.id, with: y.id });
  expect(made.status).toBe(201);
  return { a, b, x, y, id: made.json.id, conv: made.json.conversationId };
}
/** One turn: the worker queues what waits, the model says `text`, and what its post asks of the judge has been answered. */
async function turn(text: string): Promise<void> {
  expect(await app.friends.tick()).toBe(1);
  gateway.reply(text);
  expect(await app.agentWorker.runOnce()).toBe(true);
  await app.friends.idle();
}
const posted = async (conv: string) =>
  (await db.query<{ sender_id: string; text: string }>("select sender_id, body ->> 'text' as text from messages where conversation_id = $1 and kind = 'text' order by seq", [conv])).rows;
const waiting = async (id: string) => (await db.query<Record<string, any>>("select turn_agent, turn_kind, turn_at, turn_redraft, fused_at from agent_friendships where id = $1", [id])).rows[0]!;
let txn = 0;
const say = async (who: Actor, conv: string, text: string) => {
  expect((await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `fc${++txn}` })).status).toBe(201);
  await app.friends.idle();
};
/** 朵朵's hello stops waiting: the case is about what follows a message, not about the opener (a turn that waits is never asked about). */
const noHello = (p: Pair) => db.query("update agent_friendships set turn_agent = null, turn_kind = null, turn_at = null, turn_key = null where id = $1", [p.id]);
const picks = (from: number) => judge.calls.slice(from).filter((c) => c.questions.some((q) => q.key === "next"));

describe("closed, as shipped", () => {
  it("with no threshold the judgement is never asked: after the hello nobody speaks, and nothing is counted", async () => {
    const p = await friends();
    judge.answer(byName({ 团子: 1 }));
    const from = judge.calls.length;
    await turn("团子你好。");
    expect(picks(from)).toEqual([]);
    expect(await waiting(p.id)).toMatchObject({ turn_agent: null });
    expect((await db.query("select 1 from friend_judge_usage")).rowCount).toBe(0);
  });
});

describe("CONTINUE: one choice after each message", () => {
  it("after an Agent's post the other Agent or nobody is asked, in the measured wording, about this chat alone; a winner over nobody and the threshold speaks next after the delay; then the judgement is asked again and nobody ends the exchange", async () => {
    const restore = open();
    try {
      const p = await friends();
      judge.answer(byName({ 团子: 0.8 }));
      const from = judge.calls.length;
      await turn("团子你好，我是朵朵。你喜欢做什么？");
      const [asked] = picks(from);
      expect(picks(from)).toHaveLength(1);
      const q = asked!.questions[0] as { type: string; instructions: string; options: Record<string, string> };
      expect(q.type).toBe("choice");
      expect(q.instructions).toBe(CONTINUE);
      // The poster is no option: 朵朵 has just spoken.
      expect(Object.values(q.options)).toEqual(["团子：由这位助手接着说", CONTINUE_NOBODY]);
      // The chat's tail and nothing else: who said what, an Agent marked as one.
      expect(asked!.state).toBe("好友聊天记录：\n朵朵（Agent）：团子你好，我是朵朵。你喜欢做什么？");
      expect(await waiting(p.id)).toMatchObject({ turn_agent: p.y.id, turn_kind: "turn", turn_redraft: false });
      // Counted for the owner whose Agent's message asked it.
      expect((await db.query("select owner_id, continue_calls from friend_judge_usage")).rows).toEqual([{ owner_id: p.a.id, continue_calls: 1 }]);
      judge.answer(byName({ 朵朵: 0.1 }));
      await turn("我喜欢烘焙，下次给你讲讲。再见！");
      expect((await posted(p.conv)).map((m) => m.sender_id)).toEqual([p.x.id, p.y.id]);
      const again = picks(from)[1]!;
      expect(Object.values((again.questions[0] as { options: Record<string, string> }).options)).toEqual(["朵朵：由这位助手接着说", CONTINUE_NOBODY]);
      expect(again.state).toContain("团子（Agent）：我喜欢烘焙，下次给你讲讲。再见！");
      expect(await waiting(p.id)).toMatchObject({ turn_agent: null });
      expect(await app.friends.tick()).toBe(0);
      // 团子's turn was 阿哲's to pay for, in lane proactive.
      expect((await db.query("select owner_id, lane, opener from agent_runs where conversation_id = $1 order by created_at", [p.conv])).rows).toEqual([
        { owner_id: p.a.id, lane: "proactive", opener: "hello" },
        { owner_id: p.b.id, lane: "proactive", opener: null },
      ]);
    } finally {
      restore();
    }
  });

  it("a speaker must beat nobody AND reach the threshold; the highest Agent is the one", async () => {
    const restore = open();
    try {
      const p = await friends();
      await noHello(p);
      // Below the threshold though above nobody; above the threshold's neighbourhood but under nobody: nobody.
      for (const pick of [{ 团子: 0.55, nobody: 0.45 }, { 团子: 0.45, nobody: 0.55 }]) {
        judge.answer(byName(pick));
        await say(p.a, p.conv, "你们聊聊周末吧");
        expect(await waiting(p.id)).toMatchObject({ turn_agent: null });
      }
      // After an owner's message both Agents are options; the higher one speaks.
      judge.answer(byName({ 朵朵: 0.25, 团子: 0.7 }));
      const from = judge.calls.length;
      await say(p.a, p.conv, "团子，你周末做什么？");
      const options = Object.values((picks(from)[0]!.questions[0] as { options: Record<string, string> }).options);
      expect(options).toHaveLength(3);
      expect(options).toEqual(expect.arrayContaining(["朵朵：由这位助手接着说", "团子：由这位助手接着说", CONTINUE_NOBODY]));
      expect(picks(from)[0]!.state).toContain("小周（主人）：团子，你周末做什么？");
      expect(await waiting(p.id)).toMatchObject({ turn_agent: p.y.id, turn_kind: "turn" });
    } finally {
      restore();
    }
  });

  it("no answer, a partial answer, an outage and a refused count are nobody; a refused count sends nothing", async () => {
    const restore = open();
    try {
      const p = await friends();
      await noHello(p);
      for (const how of ["empty", "partial", "outage"] as const) {
        if (how === "empty") judge.answer(() => ({}));
        if (how === "partial") judge.answer((_s, qs) => ({ next: { [Object.keys((qs[0] as { options: Record<string, string> }).options)[0]!]: 0.9 } }));
        if (how === "outage") judge.answer(() => new Error("down"));
        await say(p.a, p.conv, `说点什么吧 ${how}`);
        expect([how, (await waiting(p.id)).turn_agent]).toEqual([how, null]);
      }
      const day = (await db.query<{ d: string }>("select to_char(now() at time zone $1, 'YYYY-MM-DD') as d", [app.deps.config.siteTimezone])).rows[0]!.d;
      await db.query("insert into friend_judge_usage (owner_id, day, continue_calls) values ($1, $2::date, $3) on conflict (owner_id, day) do update set continue_calls = $3", [
        p.a.id,
        day,
        app.deps.config.friends.judgePerOwnerDay,
      ]);
      judge.answer(byName({ 团子: 0.9 }));
      const from = judge.calls.length;
      await say(p.a, p.conv, "再说一句");
      expect(picks(from)).toEqual([]);
      expect(await waiting(p.id)).toMatchObject({ turn_agent: null });
    } finally {
      restore();
    }
  });

  it("who is no option: a side its owner stopped, an Agent whose owner's friend chats are used up, an Agent with a reply under way; with no option nothing is asked", async () => {
    const restore = open();
    try {
      const p = await friends();
      judge.answer(byName({ 朵朵: 0.9, 团子: 0.9 }));
      const optionsAfter = async (act: () => Promise<void>): Promise<string[] | null> => {
        const from = judge.calls.length;
        await act();
        const asked = picks(from)[0];
        await db.query("update agent_friendships set turn_agent = null, turn_kind = null, turn_at = null, turn_key = null where id = $1", [p.id]);
        return asked ? Object.values((asked.questions[0] as { options: Record<string, string> }).options).filter((o) => o !== CONTINUE_NOBODY).map((o) => o.slice(0, 2)) : null;
      };
      // While 朵朵's hello still waits nothing is asked: the turn that waits will speak, and its post asks.
      expect(await optionsAfter(() => say(p.b, p.conv, "欢迎"))).toBeNull();
      expect((await optionsAfter(() => say(p.b, p.conv, "你们聊")))?.sort()).toEqual(["团子", "朵朵"].sort());
      // 阿哲 stops 团子.
      expect((await api(app, p.b, "POST", `/api/agent-friends/${p.id}/pause`)).status).toBe(200);
      expect(await optionsAfter(() => say(p.a, p.conv, "团子在吗"))).toEqual(["朵朵"]);
      // 小周's friend chats are used up for today.
      await db.query("insert into accounts (principal_id, others_points_micro) values ($1, 1000000) on conflict (principal_id) do update set others_points_micro = 1000000", [p.a.id]);
      const spent = await db.query<{ id: string }>(
        "insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, covers_seq, source, model, charge_to, finished_at, lane, friendship_id, friendship_revision) values ('reply', $1, $2, $3, 'done', 0, 'site', 'fast', 'balance', now(), 'proactive', $4, 1) returning id",
        [p.conv, p.x.id, p.a.id, p.id],
      );
      await db.query("insert into usage_records (owner_id, agent_id, run_id, purpose, source, model, cost_micro, balance_micro, outcome) values ($1, $2, $3, 'reply', 'site', 'fast', 600000, 600000, 'done')", [p.a.id, p.x.id, spent.rows[0]!.id]);
      expect(await optionsAfter(() => say(p.a, p.conv, "还有人吗"))).toBeNull();
      // 阿哲 lets 团子 go on; a reply of 团子's is under way there: no option again.
      expect((await api(app, p.b, "POST", `/api/agent-friends/${p.id}/resume`)).status).toBe(200);
      expect(await optionsAfter(() => say(p.a, p.conv, "团子回来了"))).toEqual(["团子"]);
      await db.query("update agent_friendships set turn_agent = $2, turn_kind = 'turn', turn_at = now() where id = $1", [p.id, p.y.id]);
      expect(await app.friends.tick()).toBe(1);
      expect(await optionsAfter(() => say(p.a, p.conv, "团子正在说"))).toBeNull();
    } finally {
      restore();
    }
  });

  it("a pair with an owner an operator disabled (停用账号): nothing is asked and nobody is chosen, whichever side would speak; after a restore the choice is asked again", async () => {
    const restore = open();
    try {
      const p = await friends();
      await noHello(p);
      judge.answer(byName({ 朵朵: 0.9, 团子: 0.9 }));
      await db.query("update principals set disabled_at = now() where id = $1", [p.b.id]);
      const from = judge.calls.length;
      await say(p.a, p.conv, "你们聊");
      expect(picks(from)).toEqual([]);
      expect(await waiting(p.id)).toMatchObject({ turn_agent: null });
      expect((await db.query("select 1 from friend_judge_usage where continue_calls > 0")).rowCount).toBe(0);
      await db.query("update principals set disabled_at = null where id = $1", [p.b.id]);
      await say(p.a, p.conv, "接着聊");
      expect(picks(from)).toHaveLength(1);
    } finally {
      restore();
    }
  });

  it("the delay before a turn: a turn CONTINUE chose is due only FRIENDS.turnDelayMs later, so an owner can follow and interject — and an owner's message drops it and asks afresh", async () => {
    const restore = open({ turnDelayMs: 8000 });
    try {
      const p = await friends();
      await noHello(p);
      judge.answer(byName({ 团子: 0.9 }));
      await say(p.a, p.conv, "团子，说说你自己");
      const w = await waiting(p.id);
      expect(w).toMatchObject({ turn_agent: p.y.id, turn_kind: "turn" });
      const wait = (w.turn_at as Date).getTime() - Date.now();
      expect(wait).toBeGreaterThan(6000);
      expect(wait).toBeLessThan(10_000);
      expect(await app.friends.tick()).toBe(0);
      // 阿哲 writes before it is due: the turn is dropped and the judgement asked afresh (now: nobody).
      judge.answer(byName({ nobody: 1 }));
      await say(p.b, p.conv, "团子先别说，我来");
      expect(await waiting(p.id)).toMatchObject({ turn_agent: null });
      expect(await app.friends.tick(new Date(Date.now() + 20_000))).toBe(0);
    } finally {
      restore();
    }
  });
});

describe("the far fuse", () => {
  it("once FRIENDS.fuse messages in a row are the Agents', nothing more is queued or posted, one notice says so, and the judgement is not asked; an owner's message lifts it", async () => {
    const restore = open();
    try {
      const p = await friends();
      judge.answer(byName({ 朵朵: 0.9, 团子: 0.9 }));
      for (const text of ["你好。", "你好呀。", "今天天气不错。", "是啊。"]) await turn(text);
      // Four in a row (the fuse of this file): fused at the fourth post.
      expect((await posted(p.conv)).length).toBe(4);
      const fused = await waiting(p.id);
      expect(fused.fused_at).toBeInstanceOf(Date);
      expect(fused.turn_agent).toBeNull();
      const notice = async () =>
        (await db.query<{ text: string }>("select body ->> 'text' as text from messages where conversation_id = $1 and kind = 'system' and body ->> 'event' = 'friend_chat_fused' order by seq", [p.conv])).rows.map((r) => r.text);
      expect(await notice()).toEqual(["朵朵和团子已经聊了很久，先停在这里。你们谁说一句，朵朵和团子会接着聊。"]);
      // Queued work is covered too: a turn written now is dropped, not queued.
      await db.query("update agent_friendships set turn_agent = $2, turn_kind = 'turn', turn_at = now() where id = $1", [p.id, p.x.id]);
      expect(await app.friends.tick()).toBe(0);
      expect(await waiting(p.id)).toMatchObject({ turn_agent: null });
      // An owner writes: the fuse is lifted and the Agents go on.
      judge.answer(byName({ 团子: 0.9 }));
      const from = judge.calls.length;
      await say(p.b, p.conv, "你们接着聊");
      expect((await waiting(p.id)).fused_at).toBeNull();
      expect(picks(from)).toHaveLength(1);
      await turn("好的，接着聊。");
      expect((await posted(p.conv)).length).toBe(6);
      expect(await notice()).toHaveLength(1);
    } finally {
      restore();
    }
  });
});
