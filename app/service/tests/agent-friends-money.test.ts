import { describe, expect, it } from "vitest";
import { MICRO_PER_POINT } from "../src/accounts/store.ts";
import { friendAdmissible, friendShareOf, friendSpent, friendUseToday } from "../src/metering/others.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent } from "./helpers/agents.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { grant, METER_ENV, paidReply } from "./helpers/metering.ts";
import { scriptedGateway } from "./helpers/models.ts";

/**
 * Agent friends, step A task 4 (design §5; the controller's decisions of 2026-12-07): who pays, and the bound. Every turn is charged to
 * the speaking Agent's owner (lane `proactive`), inside that owner's one daily number N. Friend chats of all an owner's Agents may use
 * at most `FRIENDS.share` of N (half) — an internal split: no second number is ever shown — and a turn is admitted only while that share
 * covers what is settled today PLUS what is reserved (the holds of the owner's friend-chat runs in flight, and its own), under the
 * owner's account lock; the same against N for the whole. Spent: the turn ends before any call; the owner alone is told once a site day
 * (in their Agent's own conversation), the chat once a day that the Agent cannot go on for now — nothing of why.
 * Real Postgres, a scripted model (the metering models: 100 / 1 000 micro-points a token, at most 1 000 output tokens — one call holds
 * a little over 1 point). Synthetic people only.
 */
const gateway = scriptedGateway();
const { app, db } = useApp({ ...hermetic({ ...METER_ENV }, { social: { enabled: true } }), models: gateway, agentWorker: false });

const PAID = { source: "site", id: "meter_paid" } as const;
type A = { id: string; conversationId: string };
type Pair = { a: Actor; b: Actor; x: A; y: A; id: string; conv: string };
let n = 0;

async function people(): Promise<{ a: Actor; b: Actor }> {
  const a = await signUp(app, `mzhou${++n}`);
  const b = await signUp(app, `mazhe${++n}`);
  await db.query("update principals set display_name = '小周' where id = $1", [a.id]);
  await db.query("update principals set display_name = '阿哲' where id = $1", [b.id]);
  await befriend(app, a, b);
  // Points to spend: a paid model is paid from the balance.
  await grant(db, a.id, 1000n * MICRO_PER_POINT);
  await grant(db, b.id, 1000n * MICRO_PER_POINT);
  return { a, b };
}
async function friends(of?: { a: Actor; b: Actor }): Promise<Pair> {
  const { a, b } = of ?? (await people());
  const x = (await mustCreateAgent(app, a, { handle: `mduo${++n}`, name: "朵朵", model: PAID, persona: "你是朵朵。" })) as A;
  const y = (await mustCreateAgent(app, b, { handle: `mtuan${++n}`, name: "团子", model: PAID, persona: "你是团子。" })) as A;
  const made = await api(app, a, "POST", "/api/agent-friends", { agentId: x.id, with: y.id });
  expect(made.status).toBe(201);
  return { a, b, x, y, id: made.json.id, conv: made.json.conversationId };
}
/** The owner's one number N, in points (`PUT /api/me/others-limits`). */
const setN = async (who: Actor, points: string) => expect((await api(app, who, "PUT", "/api/me/others-limits", { points })).status).toBe(200);
const points = (p: number): bigint => BigInt(Math.round(p * 1_000_000));
/** A settled friend-chat turn of `agent` in friendship `friendshipId`, costing its owner `micro` today. */
async function spentTurn(p: Pair, who: "x" | "y", micro: bigint): Promise<string> {
  const id = await paidReply(db, { agentId: p[who].id, ownerId: who === "x" ? p.a.id : p.b.id, conversationId: p.conv, lane: "proactive", micro });
  await db.query("update agent_runs set friendship_id = $2, friendship_revision = 1 where id = $1", [id, p.id]);
  return id;
}
/** A friend-chat run of 朵朵 that is running and holds `micro` (admitted, not settled). */
async function runningTurn(p: Pair, micro: bigint): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, started_at, lane, friendship_id, friendship_revision, source, model, charge_to, hold_micro, admitted_at)
     values ('reply', $1, $2, $3, 'running', now(), 'proactive', $4, 1, 'site', 'meter_paid', 'balance', $5, now()) returning id`,
    [p.conv, p.x.id, p.a.id, p.id, micro.toString()],
  );
  return rows[0]!.id;
}
const notices = async (conv: string, event: string) =>
  (await db.query<{ text: string }>("select body ->> 'text' as text from messages where conversation_id = $1 and kind = 'system' and body ->> 'event' = $2 order by seq", [conv, event])).rows.map((r) => r.text);
const posted = async (conv: string) => (await db.query<{ text: string }>("select body ->> 'text' as text from messages where conversation_id = $1 and kind = 'text' order by seq", [conv])).rows.map((r) => r.text);

describe("the friend share: half of the one number, with what is in flight reserved", () => {
  it("the share is FRIENDS.share of N as it is now; friend chats' use is their settled charges alone; a visitor's use is no part of it", async () => {
    const p = await friends();
    const { config } = app.deps;
    expect(await friendShareOf(db, config, p.a.id, new Date())).toBe(150n * MICRO_PER_POINT);
    await setN(p.a, "40");
    expect(await friendShareOf(db, config, p.a.id, new Date())).toBe(20n * MICRO_PER_POINT);
    await spentTurn(p, "x", points(3.5));
    // A visitor's reply (lane others) and an unasked group reply (lane proactive, no friendship): in N, not in the friend share.
    await paidReply(db, { agentId: p.x.id, ownerId: p.a.id, conversationId: p.x.conversationId, lane: "others", micro: points(9) });
    await paidReply(db, { agentId: p.x.id, ownerId: p.a.id, conversationId: p.x.conversationId, lane: "proactive", micro: points(2) });
    expect(await friendUseToday(db, config, p.a.id, new Date())).toBe(points(3.5));
    expect(await friendUseToday(db, config, p.b.id, new Date())).toBe(0n);
    expect(await friendSpent(db, config, p.a.id, new Date())).toBe(false);
  });

  it("admitted only while the share covers settled + reserved + this turn's hold, and N covers everyone's settled use + what friend chats reserve", async () => {
    const p = await friends();
    const { config } = app.deps;
    await setN(p.a, "40");
    const ask = (runId: string, hold: bigint) => db.tx((t) => friendAdmissible(t, config, { ownerId: p.a.id, runId, holdMicro: hold }, new Date()));
    const mine = await runningTurn(p, 0n);
    // Share 20: 15 settled, a hold of 5 fits exactly; 5.000001 does not.
    await spentTurn(p, "x", points(15));
    expect(await ask(mine, points(5))).toBe(true);
    expect(await ask(mine, points(5) + 1n)).toBe(false);
    // Another friend-chat run of the owner in flight holds 2: its reservation counts (this one's own row never counts twice).
    const other = await friends({ a: p.a, b: p.b });
    await db.query("update agent_runs set hold_micro = $2 where id = $1", [await runningTurn(other, 0n), points(2).toString()]);
    expect(await ask(mine, points(3))).toBe(true);
    expect(await ask(mine, points(3) + 1n)).toBe(false);
    // The whole number: visitors used 22 of N 40 today; with 15 of friend chats settled and 2 reserved, 1 more fits, 1.000001 does not.
    await paidReply(db, { agentId: p.x.id, ownerId: p.a.id, conversationId: p.x.conversationId, lane: "others", micro: points(22) });
    expect(await ask(mine, points(1))).toBe(true);
    expect(await ask(mine, points(1) + 1n)).toBe(false);
    expect(await friendSpent(db, config, p.a.id, new Date())).toBe(false);
    await spentTurn(p, "x", points(5));
    expect(await friendSpent(db, config, p.a.id, new Date())).toBe(true);
  });

  it("N covers what every reply others caused holds in flight, not only friend chats' (review #8): a visitor's reply running with the last of N leaves no room for a hello", async () => {
    const p = await friends();
    const { config } = app.deps;
    await setN(p.a, "40");
    const mine = await runningTurn(p, 0n);
    // Visitors used 30 of N 40 today, and a visitor's reply running now holds 8 more: 2 are left, whatever the friend share says.
    await paidReply(db, { agentId: p.x.id, ownerId: p.a.id, conversationId: p.x.conversationId, lane: "others", micro: points(30) });
    await db.query(
      `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, started_at, lane, source, model, charge_to, hold_micro, admitted_at)
       values ('reply', $1, $2, $3, 'running', now(), 'others', 'site', 'meter_paid', 'balance', $4, now())`,
      [p.x.conversationId, p.x.id, p.a.id, points(8).toString()],
    );
    const ask = (hold: bigint) => db.tx((t) => friendAdmissible(t, config, { ownerId: p.a.id, runId: mine, holdMicro: hold }, new Date()));
    expect(await ask(points(2))).toBe(true);
    expect(await ask(points(2) + 1n)).toBe(false);
  });

  it("two pairs of one owner racing for the last of the share: exactly one is admitted", async () => {
    const who = await people();
    const first = await friends(who);
    const second = await friends(who);
    const { config } = app.deps;
    await setN(who.a, "40");
    await spentTurn(first, "x", points(14));
    const one = await runningTurn(first, 0n);
    const two = await runningTurn(second, 0n);
    // Share 20, 14 used: one hold of 4 fits, two do not. Each admission writes its hold under the owner's account lock, as `admitRun` does.
    const admit = (runId: string) =>
      db.tx(async (t) => {
        const ok = await friendAdmissible(t, config, { ownerId: who.a.id, runId, holdMicro: points(4) }, new Date());
        if (ok) await t.query("update agent_runs set hold_micro = $2 where id = $1", [runId, points(4).toString()]);
        return ok;
      });
    const both = await Promise.all([admit(one), admit(two)]);
    expect(both.filter(Boolean)).toHaveLength(1);
  });
});

describe("spent: the turn ends before any call; the owner is told privately, the chat neutrally, each once a day", () => {
  it("a hello the share cannot cover is not made: no call, nothing charged; 小周 reads in 朵朵's own conversation that today's friend chat allowance is used up — no number —, the chat reads that 朵朵 cannot go on for now; a second refusal the same day says neither again", async () => {
    const who = await people();
    const p = await friends(who);
    await setN(p.a, "2");
    // Share 1 point; one call of the metering model holds a little over 1 point.
    const calls = gateway.calls.length;
    expect(await app.friends.tick()).toBe(1);
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(gateway.calls).toHaveLength(calls);
    expect(await posted(p.conv)).toEqual([]);
    expect((await db.query("select status, error from agent_runs where conversation_id = $1", [p.conv])).rows).toEqual([{ status: "cancelled", error: null }]);
    expect((await db.query<{ n: string }>("select coalesce(sum(cost_micro), 0)::text as n from usage_records where owner_id = $1", [p.a.id])).rows[0]!.n).toBe("0");
    expect(await notices(p.x.conversationId, "friend_share_reached")).toEqual(["今天朵朵和好友聊天的额度已经用完，明天恢复。"]);
    expect(await notices(p.conv, "friend_idle")).toEqual(["朵朵暂时没法接着聊。"]);
    // Nothing private where 阿哲 reads, and no number anywhere.
    expect(await notices(p.y.conversationId, "friend_share_reached")).toEqual([]);
    const seen = JSON.stringify((await api(app, p.b, "GET", "/api/sync")).json);
    expect(seen).not.toContain("额度");
    // Another turn of 朵朵's the same day, in another friend chat: refused again, and nobody is told the same thing twice.
    const again = await friends(who);
    expect(await app.friends.tick()).toBe(1);
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(gateway.calls).toHaveLength(calls);
    const told = await Promise.all([notices(p.x.conversationId, "friend_share_reached"), notices(again.x.conversationId, "friend_share_reached")]);
    expect(told.flat()).toHaveLength(1);
    expect(await notices(again.conv, "friend_idle")).toEqual(["朵朵暂时没法接着聊。"]);
    expect(await notices(p.conv, "friend_idle")).toHaveLength(1);
  });

  it("a share already used up: the turn that waits is dropped before a run is made, with the same two lines", async () => {
    const p = await friends();
    await setN(p.a, "10");
    await spentTurn(p, "x", points(5));
    expect(await app.friends.tick()).toBe(0);
    expect((await db.query("select turn_agent from agent_friendships where id = $1", [p.id])).rows).toEqual([{ turn_agent: null }]);
    expect((await db.query("select 1 from agent_runs where conversation_id = $1 and status = 'queued'", [p.conv])).rowCount).toBe(0);
    expect(await notices(p.x.conversationId, "friend_share_reached")).toHaveLength(1);
    expect(await notices(p.conv, "friend_idle")).toEqual(["朵朵暂时没法接着聊。"]);
  });
});

describe("who pays, and where the owner reads it", () => {
  it("each Agent's words are its own owner's: the use page lists today's friend chats per friend (in the total, and in no person's row), and the friends list says what each friend cost today and whether today's share is used up", async () => {
    const p = await friends();
    expect(await app.friends.tick()).toBe(1);
    gateway.reply("团子你好。", { usage: { inputTokens: 1000, outputTokens: 200 } });
    expect(await app.agentWorker.runOnce()).toBe(true);
    // 1000 × 100 + 200 × 1000 micro-points = 0.3 points, 小周's.
    const use = (await api(app, p.a, "GET", "/api/me/others-use")).json;
    expect(use).toMatchObject({ used: "0.3", proactive: "0.3", byPerson: [] });
    expect(use.friendChats).toEqual({
      points: "0.3",
      byFriend: [{ agent: { id: p.x.id, displayName: "朵朵" }, friend: { id: p.y.id, displayName: "团子", ownerName: "阿哲" }, points: "0.3" }],
    });
    // 阿哲 has spent nothing: his page says nothing of friend chats.
    const theirs = (await api(app, p.b, "GET", "/api/me/others-use")).json;
    expect(theirs.used).toBe("0");
    expect(theirs.friendChats).toBeUndefined();
    const list = (await api(app, p.a, "GET", `/api/agents/${p.x.id}/friends`)).json;
    expect(list.friends[0].spentTodayMicro).toBe("300000");
    expect(list.spent).toBe(false);
    // N 1 point: the share is half a point; 0.3 + 0.2 settled reaches it.
    await setN(p.a, "1");
    await spentTurn(p, "x", points(0.2));
    const after = (await api(app, p.a, "GET", `/api/agents/${p.x.id}/friends`)).json;
    expect(after.spent).toBe(true);
    expect(after.friends[0].spentTodayMicro).toBe("500000");
    expect(after.resetsAt).toEqual(expect.any(String));
    // No number of the share is on any wire.
    expect(Object.keys(after).sort()).toEqual(["friends", "received", "resetsAt", "sent", "spent"]);
    expect((await api(app, p.b, "GET", `/api/agents/${p.y.id}/friends`)).json.spent).toBe(false);
  });
});
