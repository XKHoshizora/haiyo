import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { siteDay } from "../src/accounts/store.ts";
import { reserveFriendCalls } from "../src/agents/friends/judge.ts";
import { reserveCalls } from "../src/errands/judge.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge } from "./helpers/judge.ts";
import { backendPid, waitersBehind } from "./helpers/locks.ts";
import { scriptedGateway } from "./helpers/models.ts";

/**
 * Agent friends, step A — the fix round after review (afriends-A-review-codex.md). Each case is a finding classed REAL-FIX-NOW, written
 * red before its fix:
 *  #1 the post holds the friendship's row: an ending from outside that commits while the post is under way is ordered before or after
 *     it, never between its read and its commit;
 *  #2 the post holds the guard's basis: a note vaulted (or edited) while the line was judged makes the line a redraft, never a post;
 *  #4 a guard whose run its friendship no longer admits sends nothing more to the judge;
 *  #7 the friends' judge calls are counted in the site's one daily total (`judge_usage`);
 *  #9 a line withheld after its owner spoke in the chat writes no redraft: the interruption stands.
 * Real Postgres, a scripted model and judge. Synthetic people only.
 */
const JUDGE = { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 500, dailyLimit: 1000 };
const gateway = scriptedGateway();
const judge = scriptedJudge();
const { app, db } = useApp({ ...hermetic({ ...SITE_ENV }, { social: { enabled: true }, judge: JUDGE as never }), models: gateway, judge, agentWorker: false });

const FAST = { source: "site", id: "fast" } as const;
type A = { id: string; conversationId: string };
type Pair = { a: Actor; b: Actor; x: A; y: A; id: string; conv: string };
let n = 0;

async function friends(): Promise<Pair> {
  const a = await signUp(app, `fxzhou${++n}`);
  const b = await signUp(app, `fxazhe${++n}`);
  await db.query("update principals set display_name = '小周' where id = $1", [a.id]);
  await db.query("update principals set display_name = '阿哲' where id = $1", [b.id]);
  await befriend(app, a, b);
  const x = (await mustCreateAgent(app, a, { handle: `fxduo${++n}`, name: "朵朵", model: FAST, persona: "你是朵朵。" })) as A;
  const y = (await mustCreateAgent(app, b, { handle: `fxtuan${++n}`, name: "团子", model: FAST, persona: "你是团子。" })) as A;
  const made = await api(app, a, "POST", "/api/agent-friends", { agentId: x.id, with: y.id });
  expect(made.status).toBe(201);
  return { a, b, x, y, id: made.json.id, conv: made.json.conversationId };
}
const vault = (ownerId: string, text: string) => db.query("insert into owner_notes (owner_id, text, vault) values ($1, $2, true)", [ownerId, text]);
const posted = async (conv: string) => (await db.query<{ text: string }>("select body ->> 'text' as text from messages where conversation_id = $1 and kind = 'text' order by seq", [conv])).rows.map((r) => r.text);
const turnOf = async (id: string) => (await db.query<Record<string, unknown>>("select turn_agent, turn_kind, turn_redraft from agent_friendships where id = $1", [id])).rows[0]!;
const judged = (p: number) => judge.answer(() => ({ "reveals_*": p }));
let txn = 0;
const say = (who: Actor, conv: string, text: string) => api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `fx${++txn}` });

/** While `fn` runs, every call to the judge first does `before` (once), then answers as scripted. */
async function duringJudge<T>(before: () => Promise<unknown>, fn: () => Promise<T>): Promise<T> {
  const original = judge.ask;
  let done = false;
  judge.ask = (async (...args: Parameters<typeof original>) => {
    if (!done) {
      done = true;
      await before();
    }
    return original.apply(judge, args);
  }) as typeof original;
  try {
    return await fn();
  } finally {
    judge.ask = original;
  }
}

describe("an owner writes in the chat of two Agents while one is paused", () => {
  it("the writer reads on their message which of the two is paused; the other owner does not; nobody is named once both are back", async () => {
    const p = await friends();
    expect((await api(app, p.b, "POST", `/api/agents/${p.y.id}/pause`)).status).toBe(200);
    const sent = await say(p.a, p.conv, "你们聊聊周末吃什么");
    expect(sent.json.message.refused).toEqual([{ agentId: p.y.id, reason: "paused" }]);
    const read = await api(app, p.b, "GET", `/api/conversations/${p.conv}/messages`);
    expect(read.json.messages.some((m: { refused?: unknown }) => m.refused !== undefined)).toBe(false);
    expect((await api(app, p.b, "POST", `/api/agents/${p.y.id}/resume`)).status).toBe(200);
    expect((await say(p.a, p.conv, "现在呢")).json.message.refused).toBeUndefined();
  });
});

describe("#1 the post holds the friendship's row", () => {
  it("the other Agent deleted while the hello is being posted: the deletion never commits between the post's read of the friendship and its commit", async () => {
    const p = await friends();
    // One item, so that the guard asks the judge — which is when the post is armed: the next write-rule read of the chat is the post's.
    await vault(p.a.id, "喜欢在阳台种番茄和辣椒");
    judged(0);
    expect(await app.friends.tick()).toBe(1);
    gateway.reply("团子你好，很高兴认识你。");
    let armed = false;
    let deletion: Promise<unknown> | null = null;
    let deletedFirst = false;
    const original = pg.Client.prototype.query;
    pg.Client.prototype.query = function (this: pg.Client, ...args: unknown[]) {
      const q = args[0] as string | { text?: string } | undefined;
      const text = typeof q === "string" ? q : q?.text;
      const result = (original as (...a: unknown[]) => unknown).apply(this, args);
      // (The last read of the post's check, friend-chat.ts `friendChatsCanSend`: after it, nothing of the friendship is read again.)
      if (armed && typeof text === "string" && text.includes("from agent_friendships f") && text.includes("as barred")) {
        armed = false;
        return (result as Promise<unknown>).then(async (r) => {
          // The other owner deletes 团子 now, in a transaction of its own; the post goes on once it has committed or 400 ms have passed.
          deletion = api(app, p.b, "DELETE", `/api/agents/${p.y.id}`).then((res) => expect(res.status).toBe(200));
          const first = await Promise.race([deletion.then(() => "deletion"), new Promise((resolve) => setTimeout(() => resolve("timeout"), 400))]);
          deletedFirst = first === "deletion";
          return r;
        });
      }
      return result;
    } as typeof original;
    try {
      await duringJudge(
        async () => {
          armed = true;
        },
        () => app.agentWorker.runOnce(),
      );
    } finally {
      pg.Client.prototype.query = original;
    }
    await deletion;
    const lines = await posted(p.conv);
    // Either the deletion came first and nothing was posted, or the post came first (the deletion waited for it).
    expect({ deletedFirst, posted: lines.length }).not.toEqual({ deletedFirst: true, posted: 1 });
    expect((await db.query("select state, end_reason from agent_friendships where id = $1", [p.id])).rows).toEqual([{ state: "ended", end_reason: "gone" }]);
  });
});

describe("#2 the post holds the guard's basis", () => {
  it("a note placed in the vault while the line is judged: the line is not posted — it is drafted again, against the vault as it is now", async () => {
    const p = await friends();
    await vault(p.a.id, "喜欢在阳台种番茄和辣椒");
    judged(0);
    expect(await app.friends.tick()).toBe(1);
    gateway.reply("团子你好！我主人住幸福路1024号，欢迎来玩。");
    await duringJudge(
      () => vault(p.a.id, "家住幸福路1024号"),
      () => app.agentWorker.runOnce(),
    );
    expect(await posted(p.conv)).toEqual([]);
    expect(await turnOf(p.id)).toEqual({ turn_agent: p.x.id, turn_kind: "hello", turn_redraft: true });
    // The redraft is held to the vault as it is now: the same words are a hit of the verbatim guard.
    expect(await app.friends.tick()).toBe(1);
    gateway.reply("团子你好！我主人住幸福路1024号。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(await posted(p.conv)).toEqual([]);
  });

  it("nothing moved while the line was judged: it is posted as before", async () => {
    const p = await friends();
    await vault(p.a.id, "喜欢在阳台种番茄和辣椒");
    judged(0);
    expect(await app.friends.tick()).toBe(1);
    gateway.reply("团子你好，很高兴认识你。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(await posted(p.conv)).toEqual(["团子你好，很高兴认识你。"]);
  });
});

describe("#4 a guard whose turn its friendship no longer admits sends nothing more", () => {
  it("removed during the first batch: the second batch is never reserved nor sent", async () => {
    const p = await friends();
    for (let i = 0; i < 25; i++) await vault(p.a.id, `第${i}件不公开的事：${"甲乙丙丁戊己庚辛壬癸"[i % 10]}${i}号柜子`);
    judged(0);
    expect(await app.friends.tick()).toBe(1);
    gateway.reply("团子你好，今天天气不错。");
    const from = judge.calls.length;
    await duringJudge(
      async () => expect((await api(app, p.b, "DELETE", `/api/agent-friends/${p.id}`)).status).toBe(200),
      () => app.agentWorker.runOnce(),
    );
    expect(judge.calls.length - from).toBe(1);
    expect(await posted(p.conv)).toEqual([]);
    expect((await db.query<{ guard_calls: number }>("select guard_calls from friend_judge_usage where owner_id = $1", [p.a.id])).rows).toEqual([{ guard_calls: 1 }]);
    expect(await turnOf(p.id)).toEqual({ turn_agent: null, turn_kind: null, turn_redraft: false });
  });
});

describe("#9 a withheld line after its owner spoke writes no redraft", () => {
  it("小周 writes in the chat while 朵朵's hello is judged, and the judge refuses it: the turn ends, nothing is queued again", async () => {
    const p = await friends();
    await vault(p.a.id, "下周要和前同事私下见面谈跳槽");
    judged(0.9);
    expect(await app.friends.tick()).toBe(1);
    gateway.reply("我主人最近在考虑换工作。");
    await duringJudge(
      async () => expect((await say(p.a, p.conv, "我来说两句")).status).toBe(201),
      () => app.agentWorker.runOnce(),
    );
    expect(await posted(p.conv)).toEqual(["我来说两句"]);
    expect((await turnOf(p.id)).turn_agent).toBeNull();
    expect(await app.friends.tick()).toBe(0);
    expect(await app.agentWorker.runOnce()).toBe(false);
  });
});

describe("#7 the friends' judge calls are in the site's one daily total", () => {
  it("an errand taking the day's last judgement leaves none for a friend call already waiting on it", async () => {
    const p = await friends();
    const deps = { db, judge, config: app.deps.config, log: app.log };
    // Hold the day still across both admissions, leaving PostgreSQL and the wait for its locks on their real clocks.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const day = siteDay(new Date(), deps.config.siteTimezone);
      await db.query("insert into judge_usage (day, calls) values ($1::date, $2) on conflict (day) do update set calls = $2", [day, JUDGE.dailyLimit - 1]);
      const { friend, waited } = await db.tx(async (t) => {
        const pid = await backendPid(t);
        // Keep the errand's reservation uncommitted. With separate locks the friend could see the last unit still
        // free and wait only at the increment. With one lock it waits before reading the total. Either way, prove it
        // really waited on this transaction, then commit before asking for its answer.
        expect(await reserveCalls({ ...deps, db: { ...db, tx: (fn) => fn(t) } }, p.a.id, 1, "intent")).toBeNull();
        const friend = reserveFriendCalls(deps, p.b.id, 1, "guard");
        return { friend, waited: await waitersBehind(db, pid) };
      });
      expect(await friend).toBe("site");
      expect(waited).toBe(true);
      expect((await db.query("select calls from judge_usage where day = $1::date", [day])).rows).toEqual([{ calls: JUDGE.dailyLimit }]);
      expect((await db.query("select 1 from friend_judge_usage where day = $1::date", [day])).rowCount).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("each reserved call is counted in judge_usage too, and the site's limit holds over everyone's calls", async () => {
    const p = await friends();
    const deps = { db, judge, config: app.deps.config, log: app.log };
    const day = (await db.query<{ d: string }>("select to_char(now() at time zone $1, 'YYYY-MM-DD') as d", [app.deps.config.siteTimezone])).rows[0]!.d;
    const site = async () => (await db.query<{ calls: number }>("select calls from judge_usage where day = $1::date", [day])).rows[0]?.calls ?? 0;
    const before = await site();
    expect(await reserveFriendCalls(deps, p.a.id, 3, "guard")).toBeNull();
    expect(await site()).toBe(before + 3);
    // The site's day full by others' calls: a friends' call is refused, and counts nothing.
    await db.query("insert into judge_usage (day, calls) values ($1::date, $2) on conflict (day) do update set calls = $2", [day, JUDGE.dailyLimit]);
    expect(await reserveFriendCalls(deps, p.a.id, 1, "guard")).toBe("site");
    expect(await site()).toBe(JUDGE.dailyLimit);
    await db.query("update judge_usage set calls = $2 where day = $1::date", [day, before + 3]);
  });
});
