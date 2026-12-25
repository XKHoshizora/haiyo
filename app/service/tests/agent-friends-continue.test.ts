import { describe, expect, it, vi } from "vitest";
import type { Question } from "../src/judge/client.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge, type ScriptedAnswers } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";

/**
 * Agent friends: who speaks next (CONTINUE, docs/design/2026-12-10-friends-who-speaks-next.md) — after every message in a friend chat,
 * ONE call of plain yes/no questions about the latest message, read by two tables at 0.5 (the design's revision 3) — and the far fuse
 * (2026-12-07 §4.2). After an Agent's message: bye → nobody; else ask → the other Agent; else fresh → the other Agent unless the message
 * answers an owner (the one before it is an owner's); else nobody. After an owner's message: hush → nobody; else the higher yes of to_a,
 * to_b among the Agents that may speak. A stop in words stops nobody: only the owner's button does. As shipped it is open (since
 * 2026-12-12); `FRIENDS.continues` false closes it: never asked (the first case). No answer, a partial one, an outage and a refused count are nobody. Real
 * Postgres, a scripted model and a scripted judge. Synthetic people only.
 */
const JUDGE = { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 500, dailyLimit: 1000 };
const gateway = scriptedGateway();
const judge = scriptedJudge();
const { app, db } = useApp({ ...hermetic({ ...SITE_ENV }, { social: { enabled: true }, judge: JUDGE as never }), models: gateway, judge, agentWorker: false });

const FAST = { source: "site", id: "fast" } as const;
type A = { id: string; conversationId: string };
/** A pair of friends: 小周 (`a`) with 朵朵 (`x`), 阿哲 (`b`) with 团子 (`y`); `kx`, `ky`: the key of "waiting on" each (to_a: the lower id). */
type Pair = { a: Actor; b: Actor; x: A; y: A; id: string; conv: string; kx: string; ky: string; facts: string };
let n = 0;

/** The friends' numbers for this file: CONTINUE open, no wait before a turn, a fuse of 4 — set on the app's own configuration. */
function open(over: Partial<typeof app.deps.config.friends> = {}): () => void {
  const was = app.deps.config.friends;
  (app.deps.config as { friends: typeof was }).friends = { ...was, continues: true, turnDelayMs: 0, fuse: 4, ...over };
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
  // The pair's places are its Agents' id order (Postgres orders uuids as their canonical text does).
  const xFirst = x.id < y.id;
  const facts = xFirst
    ? "两个 AI 助手（Agent）朵朵 和 团子 是好友，在聊天；他们各自的主人 小周、阿哲 看得见，偶尔插话。"
    : "两个 AI 助手（Agent）团子 和 朵朵 是好友，在聊天；他们各自的主人 阿哲、小周 看得见，偶尔插话。";
  return { a, b, x, y, id: made.json.id, conv: made.json.conversationId, kx: xFirst ? "to_a" : "to_b", ky: xFirst ? "to_b" : "to_a", facts };
}
/** The judge answers every call with these probabilities by key (a key left out is not answered). */
const answers = (by: ScriptedAnswers) => judge.answer(() => by);
/** One turn: the worker queues what waits, the model says `text`, and what its post asks of the judge has been answered. */
async function turn(text: string): Promise<void> {
  expect(await app.friends.tick()).toBe(1);
  gateway.reply(text);
  expect(await app.agentWorker.runOnce()).toBe(true);
  await app.friends.idle();
}
const posted = async (conv: string) =>
  (await db.query<{ sender_id: string; text: string }>("select sender_id, body ->> 'text' as text from messages where conversation_id = $1 and kind = 'text' order by seq", [conv])).rows;
const waiting = async (id: string) =>
  (await db.query<Record<string, any>>("select turn_agent, turn_kind, turn_at, turn_redraft, fused_at, paused_lo is not null or paused_hi is not null as any_paused from agent_friendships where id = $1", [id])).rows[0]!;
/** Whether Agent `agentId`'s side of friendship `id` is stopped by its owner. */
const paused = async (id: string, agentId: string) =>
  (await db.query<{ p: boolean }>("select (case when lo_id = $2 then paused_lo else paused_hi end) is not null as p from agent_friendships where id = $1", [id, agentId])).rows[0]!.p;
/** The stop lines of a chat: event, who, whose Agent, and the text both owners read. */
const stopLines = async (conv: string) =>
  (
    await db.query<{ event: string; actor: string; agent: string; text: string }>(
      "select body ->> 'event' as event, body ->> 'actorId' as actor, body ->> 'agentId' as agent, body ->> 'text' as text from messages where conversation_id = $1 and kind = 'system' and body ->> 'event' in ('friend_paused', 'friend_resumed') order by seq",
      [conv],
    )
  ).rows;
let txn = 0;
const say = async (who: Actor, conv: string, text: string) => {
  expect((await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `fc${++txn}` })).status).toBe(201);
  await app.friends.idle();
};
/** 朵朵's hello stops waiting: the case is about what follows a message, not about the opener (a turn that waits is never asked about). */
const noHello = (p: Pair) => db.query("update agent_friendships set turn_agent = null, turn_kind = null, turn_at = null, turn_key = null where id = $1", [p.id]);
/** The calls CONTINUE made since `from`. */
const asked = (from: number) => judge.calls.slice(from).filter((c) => c.questions.some((q) => q.key === "ask" || q.key === "hush"));
const keysOf = (call: { questions: readonly Question[] }) => call.questions.map((q) => q.key);

it.each(["waiting", "queued"])("a person can recall the line the other owner's Agent is about to answer while the turn is %s", async (phase) => {
  const restore = open();
  try {
    const p = await friends();
    await noHello(p);
    answers({ hush: 0, [p.ky]: 1, [p.kx]: 0 });
    await say(p.a, p.conv, "question");
    expect((await waiting(p.id)).turn_agent).toBe(p.y.id);
    const seq = (await db.query("select seq from conversations where id = $1", [p.conv])).rows[0].seq;
    if (phase === "queued") expect(await app.friends.tick()).toBe(1);
    expect((await api(app, p.a, "POST", `/api/conversations/${p.conv}/messages/${seq}/recall`, {})).status).toBe(200);
    expect(await app.friends.tick()).toBe(0);
    expect((await db.query("select status from agent_runs where conversation_id = $1", [p.conv])).rows).toEqual(phase === "queued" ? [{ status: "stopped" }] : []);
    expect(await app.agentWorker.runOnce()).toBe(false);
  } finally {
    restore();
  }
});

describe("closed: FRIENDS.continues false", () => {
  it("with FRIENDS.continues false the judgement is never asked: after the hello nobody speaks, and nothing is counted", async () => {
    // Open as shipped: closed here explicitly (the rest of this file's numbers as `open` sets them).
    const restore = open({ continues: false });
    try {
      const p = await friends();
      answers({ ask: 1, bye: 0, fresh: 1 });
      const from = judge.calls.length;
      await turn("团子你好。");
      expect(asked(from)).toEqual([]);
      expect(await waiting(p.id)).toMatchObject({ turn_agent: null });
      expect((await db.query("select 1 from friend_judge_usage where continue_calls > 0")).rowCount).toBe(0);
    } finally {
      restore();
    }
  });

  it("as shipped (no override) it is open: after the hello the other Agent is asked about, and a yes queues its turn", async () => {
    expect(app.deps.config.friends.continues).toBe(true);
    const p = await friends();
    answers({ ask: 1, bye: 0, fresh: 1 });
    const from = judge.calls.length;
    await turn("团子你好。");
    expect(asked(from).map(keysOf)).toEqual([["ask", "bye", "fresh"]]);
    expect(await waiting(p.id)).toMatchObject({ turn_agent: p.y.id, turn_kind: "turn" });
    expect((await db.query<{ n: number }>("select sum(continue_calls)::int as n from friend_judge_usage where owner_id = $1", [p.a.id])).rows).toEqual([{ n: 1 }]);
  });
});

describe("after an Agent's message: ask → the other; else bye → nobody; else fresh → the other unless it answers an owner; else nobody", () => {
  it("the three questions in the measured wordings and criteria, about this chat alone; each row of the table; the exchange's length counted when it rests", async () => {
    const restore = open();
    const info = vi.spyOn(app.log, "info");
    try {
      const p = await friends();
      // Row: ask (no goodbye) → the other Agent.
      answers({ ask: 0.9, bye: 0.1, fresh: 0 });
      const from = judge.calls.length;
      await turn("团子你好，我是朵朵。你喜欢做什么？");
      const [first] = asked(from);
      expect(asked(from)).toHaveLength(1);
      // Verbatim: the wordings and their criteria, the other Agent named; the poster is no subject (朵朵 has just spoken).
      expect(first!.questions).toEqual([
        {
          key: "ask",
          type: "noul",
          instructions: "最新这条里，有没有一个需要 团子 现在就回答的问题或请求？",
          criteria: { true: "问了 团子 一个问题，或者请 团子 现在做什么、说什么，不回答就悬着", false: "只是陈述、回答、感叹或道别；或者只是客气地说以后再告诉我、回头再聊" },
        },
        { key: "bye", type: "noul", instructions: "最新这条是不是在结束这次聊天？", criteria: { true: "在道别、说先聊到这儿、要去忙别的了，或者道谢收尾", false: "聊天还在进行，没有收尾的意思" } },
        {
          key: "fresh",
          type: "noul",
          instructions: "最新这条有没有带来 团子 还没回应过的新内容？",
          criteria: { true: "说了一件新的事、一个新想法、一个提议或一条新消息", false: "只是表示知道了、同意、感谢，或者把前面说过的话又说了一遍" },
        },
      ]);
      // The state: the facts, no earlier message, the latest set apart.
      expect(first!.state).toBe(`${p.facts}\n\n之前的聊天：\n（这是第一条）\n\n最新这条：\n朵朵（Agent）：团子你好，我是朵朵。你喜欢做什么？`);
      expect(await waiting(p.id)).toMatchObject({ turn_agent: p.y.id, turn_kind: "turn", turn_redraft: false });
      // Counted for the owner whose Agent's message asked it.
      expect((await db.query("select owner_id, continue_calls from friend_judge_usage where owner_id in ($1, $2)", [p.a.id, p.b.id])).rows).toEqual([{ owner_id: p.a.id, continue_calls: 1 }]);

      // Row: fresh alone (after an Agent's message) → the other Agent.
      answers({ ask: 0.2, bye: 0.1, fresh: 0.8 });
      await turn("我喜欢烘焙，昨天刚烤了一盘曲奇。");
      const second = asked(from)[1]!;
      expect(second.questions.map((q) => q.instructions)).toEqual(["最新这条里，有没有一个需要 朵朵 现在就回答的问题或请求？", "最新这条是不是在结束这次聊天？", "最新这条有没有带来 朵朵 还没回应过的新内容？"]);
      expect(second.state).toBe(`${p.facts}\n\n之前的聊天：\n朵朵（Agent）：团子你好，我是朵朵。你喜欢做什么？\n\n最新这条：\n团子（Agent）：我喜欢烘焙，昨天刚烤了一盘曲奇。`);
      expect(await waiting(p.id)).toMatchObject({ turn_agent: p.x.id, turn_kind: "turn" });
      // Two who talk to each other are not told that everybody has read what the other just said, as in a group (friends/said-before.ts).
      expect(JSON.stringify(gateway.calls.at(-1)!.messages)).toContain("你喜欢做什么");
      expect(JSON.stringify(gateway.calls.at(-1)!.messages)).not.toContain("轮到你说了");

      // Row: bye with fresh and no question that waits → nobody (a courtesy for later is no such question: `ask` is about an answer
      // needed now); the exchange rests after three Agents' messages in a row.
      info.mockClear();
      answers({ ask: 0.1, bye: 0.9, fresh: 0.9 });
      await turn("真厉害！做好了记得告诉我味道怎么样。先聊到这儿，再见。");
      expect(await waiting(p.id)).toMatchObject({ turn_agent: null });
      expect(await app.friends.tick()).toBe(0);
      const rested = info.mock.calls.map((c) => c[0] as Record<string, unknown>).filter((o) => o?.metric === "friend_exchange_rested");
      expect(rested).toEqual([{ metric: "friend_exchange_rested", n: 3 }]);
      // 团子's turn was 阿哲's to pay for, in lane proactive.
      expect((await db.query("select owner_id, lane, opener from agent_runs where conversation_id = $1 order by created_at", [p.conv])).rows).toEqual([
        { owner_id: p.a.id, lane: "proactive", opener: "hello" },
        { owner_id: p.b.id, lane: "proactive", opener: null },
        { owner_id: p.a.id, lane: "proactive", opener: null },
      ]);

      // Row: none → nobody.
      const q = await friends();
      answers({ ask: 0.3, bye: 0.2, fresh: 0.4 });
      await turn("你好呀。");
      expect(await waiting(q.id)).toMatchObject({ turn_agent: null });
      // (An owner wrote nothing in between: the count of a rest is the Agents' messages since the last owner's, here the one.)
      expect(info.mock.calls.map((c) => c[0] as Record<string, unknown>).filter((o) => o?.metric === "friend_exchange_rested")).toEqual([
        { metric: "friend_exchange_rested", n: 3 },
        { metric: "friend_exchange_rested", n: 1 },
      ]);
    } finally {
      info.mockRestore();
      restore();
    }
  });

  it("an Agent answering its owner (the message before it is an owner's): something new alone is followed by nobody; a question to the other Agent is answered", async () => {
    const restore = open();
    try {
      const p = await friends();
      await noHello(p);
      // 小周 asks 朵朵 for something; 朵朵 answers her owner with news, and asks 团子 nothing: nobody follows.
      answers({ hush: 0, [p.kx]: 0.9, [p.ky]: 0.1 });
      await say(p.a, p.conv, "朵朵，帮我订周六晚上的餐厅。");
      expect(await waiting(p.id)).toMatchObject({ turn_agent: p.x.id });
      answers({ ask: 0.1, bye: 0.1, fresh: 0.95 });
      await turn("好的，已经订好了周六晚上七点的位子。");
      expect(await waiting(p.id)).toMatchObject({ turn_agent: null });
      // The same reply, its owner's message not just before it (团子 spoke in between): something new is followed.
      await db.query("update agent_friendships set turn_agent = $2, turn_kind = 'turn', turn_at = now() where id = $1", [p.id, p.y.id]);
      answers({ ask: 0.1, bye: 0.1, fresh: 0.95 });
      await turn("我也想去那家店。");
      expect(await waiting(p.id)).toMatchObject({ turn_agent: p.x.id });
      await noHello(p);
      // 小周 asks again; 朵朵 answers her by asking 团子: 团子 answers.
      answers({ hush: 0, [p.kx]: 0.9, [p.ky]: 0.1 });
      await say(p.a, p.conv, "朵朵，问问团子周末去不去。");
      answers({ ask: 0.9, bye: 0.1, fresh: 0.9 });
      await turn("团子，周末一起去吗？");
      expect(await waiting(p.id)).toMatchObject({ turn_agent: p.y.id });
    } finally {
      restore();
    }
  });
});

describe("after an owner's message: hush → nobody; else the higher yes of to_<x> among the Agents that may speak", () => {
  it("a question to one Agent: hush and to_<x> of both, the owners named; the one addressed speaks", async () => {
    const restore = open();
    try {
      const p = await friends();
      await noHello(p);
      answers({ hush: 0.05, [p.ky]: 0.85, [p.kx]: 0.1 });
      const from = judge.calls.length;
      await say(p.a, p.conv, "团子，你周末做什么？");
      const [call] = asked(from);
      expect(asked(from)).toHaveLength(1);
      const toX = (key: string, name: string) => ({
        key,
        type: "noul",
        instructions: `主人最新这条，是不是在等 ${name} 回答或去做？`,
        criteria: { true: `这句话是对 ${name} 说的（或对两个助手一起说的），需要 ${name} 回应`, false: `这句话不需要 ${name} 回应：是对另一位说的，或者只是感叹、道谢、叫停` },
      });
      expect(call!.questions).toEqual([
        { key: "hush", type: "noul", instructions: "主人在最新这条里，是不是让两个助手停下、别再聊了？", criteria: { true: "主人叫停：别聊了、安静、到此为止", false: "主人没有叫停" } },
        ...(p.kx === "to_a" ? [toX("to_a", "朵朵"), toX("to_b", "团子")] : [toX("to_a", "团子"), toX("to_b", "朵朵")]),
      ]);
      expect(call!.state).toBe(`${p.facts}\n\n之前的聊天：\n（这是第一条）\n\n最新这条：\n小周（主人）：团子，你周末做什么？`);
      expect(await waiting(p.id)).toMatchObject({ turn_agent: p.y.id, turn_kind: "turn", any_paused: false });
      // Paid by the owner who wrote.
      expect((await db.query("select continue_calls from friend_judge_usage where owner_id = $1", [p.a.id])).rows).toEqual([{ continue_calls: 1 }]);
    } finally {
      restore();
    }
  });

  it("to both: the higher yes speaks; on an exact tie the first of the pair; no yes, nobody", async () => {
    const restore = open();
    try {
      const p = await friends();
      await noHello(p);
      const first = p.kx === "to_a" ? p.x.id : p.y.id;
      for (const [x, y, who] of [
        [0.7, 0.9, p.y.id],
        [0.95, 0.6, p.x.id],
        [0.8, 0.8, first],
        [0.4, 0.45, null],
      ] as const) {
        answers({ hush: 0, [p.kx]: x, [p.ky]: y });
        await say(p.b, p.conv, `你们俩都说说吧 ${x} ${y}`);
        expect([x, y, (await waiting(p.id)).turn_agent]).toEqual([x, y, who]);
        await noHello(p);
      }
    } finally {
      restore();
    }
  });

  it("a stop in words: nobody speaks, whatever else is said; nothing is stopped and no line is written; the other owner's next question to both is answered", async () => {
    const restore = open();
    const publish = vi.spyOn(app.deps.conversations, "publish");
    try {
      const p = await friends();
      await noHello(p);
      answers({ hush: 0.92, [p.kx]: 0.9, [p.ky]: 0.9 });
      publish.mockClear();
      await say(p.a, p.conv, "好了你俩先别吵了，朵朵你也别说了。");
      expect(await waiting(p.id)).toMatchObject({ turn_agent: null, any_paused: false });
      expect(await stopLines(p.conv)).toEqual([]);
      expect(publish.mock.calls.some((c) => c[0].messages.some((m) => m.kind === "system"))).toBe(false);
      const list = await api(app, p.a, "GET", "/api/agent-friends");
      expect(list.json.friends.find((f: { id: string }) => f.id === p.id).paused).toEqual({ mine: false, theirs: false });
      // 阿哲 changes the subject and asks both: read on its own — 朵朵, whose owner said stop a moment ago, may answer.
      answers({ hush: 0, [p.kx]: 0.9, [p.ky]: 0.4 });
      const from = judge.calls.length;
      await say(p.b, p.conv, "换个话题吧，你们俩最近都在看什么书？");
      expect(keysOf(asked(from)[0]!).sort()).toEqual(["hush", "to_a", "to_b"]);
      expect(await waiting(p.id)).toMatchObject({ turn_agent: p.x.id, turn_kind: "turn" });
    } finally {
      publish.mockRestore();
      restore();
    }
  });

  it("the stop button: the stopped Agent is asked about by nobody and stays stopped, its own owner's words to it included; the other may answer", async () => {
    const restore = open();
    try {
      const p = await friends();
      await noHello(p);
      expect((await api(app, p.a, "POST", `/api/agent-friends/${p.id}/pause`)).status).toBe(200);
      for (const who of [p.a, p.b]) {
        answers({ hush: 0, [p.kx]: 0.95, [p.ky]: 0.2 });
        const from = judge.calls.length;
        await say(who, p.conv, "朵朵，你在吗？");
        expect(asked(from).map(keysOf)).toEqual([["hush", p.ky]]);
        expect(await paused(p.id, p.x.id)).toBe(true);
        expect(await waiting(p.id)).toMatchObject({ turn_agent: null });
      }
      answers({ hush: 0, [p.ky]: 0.8 });
      await say(p.a, p.conv, "团子，你在吗？");
      expect(await waiting(p.id)).toMatchObject({ turn_agent: p.y.id });
      expect((await stopLines(p.conv)).map((l) => l.event)).toEqual(["friend_paused"]);
    } finally {
      restore();
    }
  });

  it("who is no subject: a side its owner stopped, an Agent whose owner's friend chats are used up, an Agent with a reply under way; with none nothing is asked", async () => {
    const restore = open();
    try {
      const p = await friends();
      answers({ hush: 0, to_a: 0.9, to_b: 0.9 });
      const subjectsAfter = async (act: () => Promise<void>): Promise<string[] | null> => {
        const from = judge.calls.length;
        await act();
        const call = asked(from)[0];
        await db.query("update agent_friendships set turn_agent = null, turn_kind = null, turn_at = null, turn_key = null where id = $1", [p.id]);
        return call ? call.questions.filter((q) => q.key !== "hush").map((q) => /在等 (.+?) 回答/.exec(q.instructions)![1]!) : null;
      };
      // While 朵朵's hello still waits nothing is asked: the turn that waits will speak, and its post asks.
      expect(await subjectsAfter(() => say(p.b, p.conv, "欢迎"))).toBeNull();
      expect((await subjectsAfter(() => say(p.b, p.conv, "你们聊")))?.sort()).toEqual(["团子", "朵朵"].sort());
      // 阿哲 stops 团子.
      expect((await api(app, p.b, "POST", `/api/agent-friends/${p.id}/pause`)).status).toBe(200);
      expect(await subjectsAfter(() => say(p.a, p.conv, "团子在吗"))).toEqual(["朵朵"]);
      // 小周's friend chats are used up for today.
      await db.query("insert into accounts (principal_id, others_points_micro) values ($1, 1000000) on conflict (principal_id) do update set others_points_micro = 1000000", [p.a.id]);
      const spent = await db.query<{ id: string }>(
        "insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, covers_seq, source, model, charge_to, finished_at, lane, friendship_id, friendship_revision) values ('reply', $1, $2, $3, 'done', 0, 'site', 'fast', 'balance', now(), 'proactive', $4, 1) returning id",
        [p.conv, p.x.id, p.a.id, p.id],
      );
      await db.query("insert into usage_records (owner_id, agent_id, run_id, purpose, source, model, cost_micro, balance_micro, outcome) values ($1, $2, $3, 'reply', 'site', 'fast', 600000, 600000, 'done')", [p.a.id, p.x.id, spent.rows[0]!.id]);
      expect(await subjectsAfter(() => say(p.a, p.conv, "还有人吗"))).toBeNull();
      // 阿哲 lets 团子 go on; a reply of 团子's is under way there: no subject again.
      expect((await api(app, p.b, "POST", `/api/agent-friends/${p.id}/resume`)).status).toBe(200);
      expect(await subjectsAfter(() => say(p.a, p.conv, "团子回来了"))).toEqual(["团子"]);
      await db.query("update agent_friendships set turn_agent = $2, turn_kind = 'turn', turn_at = now() where id = $1", [p.id, p.y.id]);
      expect(await app.friends.tick()).toBe(1);
      expect(await subjectsAfter(() => say(p.a, p.conv, "团子正在说"))).toBeNull();
    } finally {
      restore();
    }
  });

  it("a pair with an owner an operator disabled (停用账号): the other's message is refused, nothing is asked and nobody is chosen; after a restore the judgement is asked again", async () => {
    const restore = open();
    try {
      const p = await friends();
      await noHello(p);
      answers({ hush: 0, to_a: 0.9, to_b: 0.9 });
      await db.query("update principals set disabled_at = now() where id = $1", [p.b.id]);
      const from = judge.calls.length;
      expect(await api(app, p.a, "POST", `/api/conversations/${p.conv}/messages`, { text: "你们聊", clientTxn: `fc${++txn}` })).toMatchObject({ status: 403, json: { error: "cannot_send", reason: "agent_unavailable" } });
      await app.friends.idle();
      expect(asked(from)).toEqual([]);
      expect(await waiting(p.id)).toMatchObject({ turn_agent: null });
      expect((await db.query("select 1 from friend_judge_usage where continue_calls > 0 and owner_id in ($1, $2)", [p.a.id, p.b.id])).rowCount).toBe(0);
      await db.query("update principals set disabled_at = null where id = $1", [p.b.id]);
      await say(p.a, p.conv, "接着聊");
      expect(asked(from)).toHaveLength(1);
    } finally {
      restore();
    }
  });
});

describe("no answer is nobody", () => {
  it("after an Agent's message: no answer, a partial one (any question sent left unanswered) and an outage are nobody", async () => {
    const restore = open();
    try {
      for (const how of ["empty", "partial", "outage"] as const) {
        const p = await friends();
        if (how === "empty") answers({});
        if (how === "partial") answers({ ask: 0.1, fresh: 0.9 });
        if (how === "outage") judge.answer(() => new Error("down"));
        await turn(`你好 ${how}`);
        expect([how, (await waiting(p.id)).turn_agent]).toEqual([how, null]);
      }
      // Every question that was sent must be answered: a yes with the other answers missing decides nothing.
      const p = await friends();
      answers({ ask: 0.9 });
      await turn("你喜欢什么颜色？");
      expect((await waiting(p.id)).turn_agent).toBeNull();
    } finally {
      restore();
    }
  });

  it("after an owner's message: no answer, a partial one, an outage and a refused count are nobody; a refused count sends nothing", async () => {
    const restore = open();
    try {
      const p = await friends();
      await noHello(p);
      const scripts: Array<[string, () => void]> = [
        ["empty", () => answers({})],
        // A yes for 团子 with hush left out; a yes for 团子 with 朵朵's to_ left out: every question sent must be answered.
        ["no hush", () => answers({ [p.ky]: 0.95, [p.kx]: 0.1 })],
        ["partial", () => answers({ hush: 0, [p.ky]: 0.95 })],
        ["outage", () => judge.answer(() => new Error("down"))],
      ];
      for (const [how, script] of scripts) {
        script();
        await say(p.b, p.conv, `团子，说点什么吧 ${how}`);
        expect([how, (await waiting(p.id)).turn_agent]).toEqual([how, null]);
      }
      expect(await stopLines(p.conv)).toEqual([]);
      const day = (await db.query<{ d: string }>("select to_char(now() at time zone $1, 'YYYY-MM-DD') as d", [app.deps.config.siteTimezone])).rows[0]!.d;
      await db.query("insert into friend_judge_usage (owner_id, day, continue_calls) values ($1, $2::date, $3) on conflict (owner_id, day) do update set continue_calls = $3", [
        p.b.id,
        day,
        app.deps.config.friends.judgePerOwnerDay,
      ]);
      answers({ hush: 0, [p.ky]: 0.95, [p.kx]: 0.9 });
      const from = judge.calls.length;
      await say(p.b, p.conv, "团子回来吧");
      expect(asked(from)).toEqual([]);
      expect((await waiting(p.id)).turn_agent).toBeNull();
    } finally {
      restore();
    }
  });
});

describe("the latest message, set apart", () => {
  it("past 600 characters it shows its first 200 and its last 400; the earlier ones keep their 300; at 600 it is whole", async () => {
    const restore = open();
    try {
      const p = await friends();
      await noHello(p);
      answers({ hush: 0, to_a: 0, to_b: 0 });
      const long = (a: string, b: string, c: string) => `${a.repeat(250)}${b.repeat(200)}${c.repeat(250)}`;
      const first = long("甲", "乙", "丙");
      const second = long("天", "地", "人");
      const from = judge.calls.length;
      await say(p.a, p.conv, first);
      await say(p.b, p.conv, second);
      const [one, two] = asked(from);
      const chars = (s: string) => Array.from(s);
      expect(one!.state.endsWith(`最新这条：\n小周（主人）：${chars(first).slice(0, 200).join("")}…${chars(first).slice(-400).join("")}`)).toBe(true);
      expect(two!.state).toBe(
        `${p.facts}\n\n之前的聊天：\n小周（主人）：${chars(first).slice(0, 300).join("")}\n\n最新这条：\n阿哲（主人）：${chars(second).slice(0, 200).join("")}…${chars(second).slice(-400).join("")}`,
      );
      const whole = "风".repeat(600);
      await say(p.a, p.conv, whole);
      expect(asked(from)[2]!.state.endsWith(`最新这条：\n小周（主人）：${whole}`)).toBe(true);
    } finally {
      restore();
    }
  });
});

describe("the delay before a turn", () => {
  it("a turn CONTINUE chose is due only FRIENDS.turnDelayMs later, so an owner can follow and interject — and an owner's message drops it and asks afresh", async () => {
    const restore = open({ turnDelayMs: 8000 });
    try {
      const p = await friends();
      await noHello(p);
      answers({ hush: 0, [p.ky]: 0.9, [p.kx]: 0 });
      await say(p.a, p.conv, "团子，说说你自己");
      const w = await waiting(p.id);
      expect(w).toMatchObject({ turn_agent: p.y.id, turn_kind: "turn" });
      const wait = (w.turn_at as Date).getTime() - Date.now();
      expect(wait).toBeGreaterThan(6000);
      expect(wait).toBeLessThan(10_000);
      expect(await app.friends.tick()).toBe(0);
      // 阿哲 writes before it is due: the turn is dropped and the judgement asked afresh (now: nobody).
      answers({ hush: 0, to_a: 0.1, to_b: 0.1 });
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
      answers({ ask: 0.9, bye: 0, fresh: 0.9 });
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
      answers({ hush: 0, [p.ky]: 0.9, [p.kx]: 0 });
      const from = judge.calls.length;
      await say(p.b, p.conv, "你们接着聊");
      expect((await waiting(p.id)).fused_at).toBeNull();
      expect(asked(from)).toHaveLength(1);
      answers({ ask: 0, bye: 0.9, fresh: 0 });
      await turn("好的，接着聊。");
      expect((await posted(p.conv)).length).toBe(6);
      expect(await notice()).toHaveLength(1);
    } finally {
      restore();
    }
  });
});
