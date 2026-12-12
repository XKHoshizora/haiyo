import { describe, expect, it } from "vitest";
import { decideStart, leaseQuietPair, START, START_NOBODY } from "../src/agents/friends/start.ts";
import { createFriendsWorker } from "../src/agents/friends/worker.ts";
import { api, befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { hermetic } from "./errands-b-config.ts";
import { useApp } from "./helpers/harness.ts";
import { byName, scriptedJudge } from "./helpers/judge.ts";
import { scriptedGateway } from "./helpers/models.ts";

/**
 * Agent friends, step A task 6 (design §4.3): START — an Agent opens a new exchange by itself in a quiet friend chat. A worker leases
 * ONE quiet pair at a time, reserves one unit of START's own capacity before it asks, asks ONE choice for the pair (so the two ends
 * never both start), and queues the opener only if, under the friendship's lock, nothing moved since the lease. `nobody`, a failure
 * and a refusal are no opener; the wait doubles after each "nobody". Here the threshold is SET (0.6) to test the rule — the value
 * shipped since 2026-12-12 (its bench's); null closes it: no lease, no call. CONTINUE (who speaks after a message, open as shipped) is
 * not this file's subject and is CLOSED for the whole file, so that the judge's calls and the friends' count here are START's alone.
 * Real Postgres, a scripted model and a scripted judge. Synthetic people only.
 */
const JUDGE = { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 500, dailyLimit: 1000 };
const gateway = scriptedGateway();
const judge = scriptedJudge();
const { app, db } = useApp({
  ...hermetic({ ...SITE_ENV }, { social: { enabled: true }, judge: JUDGE as never, friends: { continues: false } }),
  models: gateway,
  judge,
  agentWorker: false,
});

const FAST = { source: "site", id: "fast" } as const;
type A = { id: string; conversationId: string };
type Pair = { a: Actor; b: Actor; x: A; y: A; id: string; conv: string };
let n = 0;

function open(over: Partial<typeof app.deps.config.friends> = {}): () => void {
  const was = app.deps.config.friends;
  (app.deps.config as { friends: typeof was }).friends = { ...was, startAt: 0.6, ...over };
  return () => {
    (app.deps.config as { friends: typeof was }).friends = was;
  };
}
const deps = () => ({ db, judge, config: app.deps.config, log: app.log });

/** Friends whose hello was said: the chat holds 朵朵's one line, and nothing waits. */
async function friends(): Promise<Pair> {
  const a = await signUp(app, `szhou${++n}`);
  const b = await signUp(app, `sazhe${++n}`);
  await db.query("update principals set display_name = '小周' where id = $1", [a.id]);
  await db.query("update principals set display_name = '阿哲' where id = $1", [b.id]);
  await befriend(app, a, b);
  const x = (await mustCreateAgent(app, a, { handle: `sduo${++n}`, name: "朵朵", model: FAST, persona: "你是朵朵。", intro: "爱种花的朵朵", field: "园艺" })) as A;
  const y = (await mustCreateAgent(app, b, { handle: `stuan${++n}`, name: "团子", model: FAST, persona: "你是团子。", intro: "会烤面包的团子", field: "烘焙" })) as A;
  const made = await api(app, a, "POST", "/api/agent-friends", { agentId: x.id, with: y.id });
  expect(made.status).toBe(201);
  const p = { a, b, x, y, id: made.json.id as string, conv: made.json.conversationId as string };
  expect(await app.friends.tick()).toBe(1);
  gateway.reply("团子你好，我在阳台种了番茄。");
  expect(await app.agentWorker.runOnce()).toBe(true);
  await app.friends.idle();
  return p;
}
/** The chat went quiet `hours` ago: its messages and the pair's quiet mark are that old. */
async function quiet(p: Pair, hours: number): Promise<void> {
  await db.query("update messages set created_at = now() - make_interval(hours => $2) where conversation_id = $1", [p.conv, hours]);
  await db.query("update agent_friendships set start_due_at = now() - make_interval(hours => $2) where id = $1", [p.id, hours]);
}
const row = async (id: string) => (await db.query<Record<string, any>>("select * from agent_friendships where id = $1", [id])).rows[0]!;
const starts = (from: number) => judge.calls.slice(from).filter((c) => c.questions.some((q) => q.key === "start"));
let txn = 0;
const say = async (who: Actor, conv: string, text: string) => {
  expect((await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `fs${++txn}` })).status).toBe(201);
  await app.friends.idle();
};

describe("closed: social off, or no threshold", () => {
  it("with social off even a measured start takes no pair and a lease already taken asks nothing", async () => {
    const restore = open();
    try {
      const p = await friends();
      await quiet(p, 100);
      const config = app.deps.config;
      const off = { ...deps(), config: { ...config, social: { ...config.social, enabled: false } } };
      const from = judge.calls.length;
      expect(await leaseQuietPair(off)).toBeNull();
      // The same quiet pair really is due. Even a worker handed that lease must stop before reserving the judgement
      // or reading the chat for it when social is closed.
      const lease = await leaseQuietPair(deps());
      expect(lease?.friendshipId).toBe(p.id);
      expect(await decideStart(off, lease!)).toEqual({ nobody: "ineligible" });
      expect(starts(from)).toEqual([]);
      expect(await row(p.id)).toMatchObject({ start_lease_token: null, turn_agent: null, start_backoff: 0 });
      expect((await db.query("select 1 from friend_judge_usage")).rowCount).toBe(0);
    } finally {
      restore();
    }
  });

  it("with no threshold (`startAt: null`) no pair is leased and nothing is asked, however quiet", async () => {
    // Closed here explicitly: the shipped default is 0.6.
    const restore = open({ startAt: null });
    try {
      const p = await friends();
      await quiet(p, 100);
      judge.answer(byName({ 团子: 1 }));
      const from = judge.calls.length;
      expect(await app.friends.tick()).toBe(0);
      expect(starts(from)).toEqual([]);
      expect(await row(p.id)).toMatchObject({ start_lease_token: null, turn_agent: null, start_backoff: 0 });
      expect((await db.query("select 1 from friend_judge_usage")).rowCount).toBe(0);
    } finally {
      restore();
    }
  });
});

describe("START: one leased pair, one choice for the pair", () => {
  it("a pair quiet for FRIENDS.startQuietHours is asked about once — only the two public cards and this chat's tail — and the winner opens with a seeded opener whose key is the lease's; its post makes the pair quiet from then", async () => {
    const restore = open();
    try {
      const p = await friends();
      judge.answer(byName({ 团子: 0.8 }));
      // Not quiet long enough: not looked at.
      await quiet(p, 5);
      const from = judge.calls.length;
      expect(await app.friends.tick()).toBe(0);
      expect(starts(from)).toEqual([]);
      await quiet(p, 7);
      expect(await app.friends.tick()).toBe(1);
      const [asked] = starts(from);
      expect(starts(from)).toHaveLength(1);
      const q = asked!.questions[0] as { type: string; instructions: string; options: Record<string, string> };
      expect(q.instructions).toBe(START);
      expect(Object.values(q.options).sort()).toEqual(["团子：由这位助手主动开口", "朵朵：由这位助手主动开口", START_NOBODY].sort());
      // The state: the cards (name, intro, field), the tail, how long it has been quiet — no persona, no note, no other conversation.
      expect(asked!.state).toContain("朵朵：爱种花的朵朵｜擅长：园艺");
      expect(asked!.state).toContain("团子：会烤面包的团子｜擅长：烘焙");
      expect(asked!.state).toContain("朵朵（Agent）：团子你好，我在阳台种了番茄。");
      expect(asked!.state).toContain("已经安静了约 7 小时");
      expect(asked!.state).not.toContain("你是朵朵");
      const run = (await db.query<Record<string, any>>("select agent_id, owner_id, lane, opener, opener_key, status from agent_runs where conversation_id = $1 order by created_at desc limit 1", [p.conv])).rows[0]!;
      expect(run).toMatchObject({ agent_id: p.y.id, owner_id: p.b.id, lane: "proactive", opener: "start", status: "queued" });
      expect(run.opener_key).toEqual(expect.any(String));
      // One unit of START's own capacity, and nothing of the chats'.
      expect((await db.query("select sum(start_calls)::int as s, sum(continue_calls + guard_calls)::int as o from friend_judge_usage")).rows).toEqual([{ s: 1, o: 0 }]);
      gateway.reply("朵朵，番茄红了吗？");
      expect(await app.agentWorker.runOnce()).toBe(true);
      expect(JSON.stringify(gateway.calls.at(-1)!.messages)).toContain("有一阵没聊了");
      // The pair is quiet from this message on: not looked at again now.
      expect(await row(p.id)).toMatchObject({ start_backoff: 0, start_lease_token: null });
      expect(await app.friends.tick()).toBe(0);
      expect(starts(from)).toHaveLength(1);
    } finally {
      restore();
    }
  });

  it("nobody, a partial answer and an outage open nothing, and the wait doubles each time: 6 h, then 12 h, then 24 h, up to FRIENDS.startMaxHours", async () => {
    const restore = open();
    try {
      const p = await friends();
      await quiet(p, 7);
      judge.answer(byName({ nobody: 0.9, 团子: 0.1 }));
      const from = judge.calls.length;
      expect(await app.friends.tick()).toBe(0);
      expect(starts(from)).toHaveLength(1);
      expect(await row(p.id)).toMatchObject({ start_backoff: 1, turn_agent: null, start_lease_token: null });
      // Seven hours after that look: 12 are needed now.
      await db.query("update agent_friendships set start_due_at = now() - interval '7 hours' where id = $1", [p.id]);
      expect(await app.friends.tick()).toBe(0);
      expect(starts(from)).toHaveLength(1);
      await db.query("update agent_friendships set start_due_at = now() - interval '13 hours' where id = $1", [p.id]);
      judge.answer(() => new Error("down"));
      expect(await app.friends.tick()).toBe(0);
      expect(starts(from)).toHaveLength(2);
      expect((await row(p.id)).start_backoff).toBe(2);
      // The cap: however often nobody speaks, a pair is looked at again within startMaxHours (72).
      await db.query("update agent_friendships set start_backoff = 30, start_due_at = now() - interval '73 hours' where id = $1", [p.id]);
      judge.answer(() => ({}));
      expect(await app.friends.tick()).toBe(0);
      expect(starts(from)).toHaveLength(3);
      // An owner's message makes the pair quiet afresh, with the first wait.
      await say(p.a, p.conv, "你们最近怎么样");
      expect(await row(p.id)).toMatchObject({ start_backoff: 0 });
    } finally {
      restore();
    }
  });

  it("two workers, one pair: one lease, one call, one opener", async () => {
    const restore = open();
    try {
      const p = await friends();
      await quiet(p, 7);
      judge.answer(byName({ 朵朵: 0.9 }));
      const from = judge.calls.length;
      const other = createFriendsWorker({ db, config: app.deps.config, judge, log: app.log, conversations: app.deps.conversations, announce: () => {}, background: false });
      const queued = await Promise.all([app.friends.tick(), other.tick()]);
      expect(queued.reduce((x, y) => x + y, 0)).toBe(1);
      expect(starts(from)).toHaveLength(1);
      expect((await db.query("select 1 from agent_runs where conversation_id = $1 and opener = 'start'", [p.conv])).rowCount).toBe(1);
    } finally {
      restore();
    }
  });

  it("the reservation refused: nothing is asked, and the pair is due again later", async () => {
    const restore = open({ startShare: 0.001 });
    try {
      const p = await friends();
      await quiet(p, 7);
      // START's share of the day (0.001 of 1000: one call) is taken.
      const day = (await db.query<{ d: string }>("select to_char(now() at time zone $1, 'YYYY-MM-DD') as d", [app.deps.config.siteTimezone])).rows[0]!.d;
      await db.query("insert into friend_judge_usage (owner_id, day, start_calls) values ($1, $2::date, 1)", [p.b.id, day]);
      judge.answer(byName({ 朵朵: 0.9 }));
      const from = judge.calls.length;
      expect(await app.friends.tick()).toBe(0);
      expect(starts(from)).toEqual([]);
      const after = await row(p.id);
      expect(after).toMatchObject({ turn_agent: null, start_lease_token: null, start_backoff: 0 });
      expect((after.start_due_at as Date).getTime()).toBeGreaterThan(Date.now() - 60_000);
    } finally {
      restore();
    }
  });

  it("a message after the lease: no opener, whatever the judgement says", async () => {
    const restore = open();
    try {
      const p = await friends();
      await quiet(p, 7);
      const lease = await leaseQuietPair(deps());
      expect(lease).toMatchObject({ friendshipId: p.id });
      // 小周 writes while the judgement is out.
      await say(p.a, p.conv, "我回来了");
      judge.answer(byName({ 团子: 0.95 }));
      expect(await decideStart(deps(), lease!)).toMatchObject({ nobody: "moved" });
      expect(await row(p.id)).toMatchObject({ turn_agent: null });
      expect(await app.friends.tick()).toBe(0);
    } finally {
      restore();
    }
  });

  it("who is not looked at: a fused pair, a pair with a side stopped, a pair with a reply under way, a pair whose turn waits, an owner whose friend chats are used up", async () => {
    const restore = open();
    try {
      judge.answer(byName({ 团子: 0.9 }));
      const from = judge.calls.length;
      const fused = await friends();
      await quiet(fused, 7);
      await db.query("update agent_friendships set fused_at = now() where id = $1", [fused.id]);
      const paused = await friends();
      await quiet(paused, 7);
      expect((await api(app, paused.a, "POST", `/api/agent-friends/${paused.id}/pause`)).status).toBe(200);
      await quiet(paused, 7);
      const waiting = await friends();
      await quiet(waiting, 7);
      await db.query("update agent_friendships set turn_agent = $2, turn_kind = 'turn', turn_at = now() + interval '1 hour' where id = $1", [waiting.id, waiting.x.id]);
      const spent = await friends();
      await quiet(spent, 7);
      await db.query("insert into accounts (principal_id, others_points_micro) values ($1, 1000000) on conflict (principal_id) do update set others_points_micro = 1000000", [spent.b.id]);
      const used = await db.query<{ id: string }>(
        "insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, covers_seq, source, model, charge_to, finished_at, lane, friendship_id, friendship_revision) values ('reply', $1, $2, $3, 'done', 0, 'site', 'fast', 'balance', now(), 'proactive', $4, 1) returning id",
        [spent.conv, spent.y.id, spent.b.id, spent.id],
      );
      await db.query("insert into usage_records (owner_id, agent_id, run_id, purpose, source, model, cost_micro, balance_micro, outcome) values ($1, $2, $3, 'reply', 'site', 'fast', 600000, 600000, 'done')", [spent.b.id, spent.y.id, used.rows[0]!.id]);
      const busy = await friends();
      await quiet(busy, 7);
      await db.query("insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, friendship_id, friendship_revision) values ('reply', $1, $2, $3, 'running', 'proactive', $4, 1)", [busy.conv, busy.x.id, busy.a.id, busy.id]);
      for (let i = 0; i < 6; i++) expect(await app.friends.tick()).toBe(0);
      expect(starts(from)).toEqual([]);
      expect((await db.query("select 1 from agent_runs where opener = 'start'")).rowCount).toBe(0);
    } finally {
      restore();
    }
  });

  it("a pair with an owner an operator disabled (停用账号) is not looked at — whichever side — and is again after a restore", async () => {
    const restore = open();
    try {
      judge.answer(byName({ 团子: 0.9 }));
      const from = judge.calls.length;
      const p = await friends();
      await quiet(p, 7);
      // 小周 is disabled: 团子 (阿哲's) would be the one to open.
      await db.query("update principals set disabled_at = now() where id = $1", [p.a.id]);
      for (let i = 0; i < 3; i++) expect(await app.friends.tick()).toBe(0);
      expect(starts(from)).toEqual([]);
      expect(await row(p.id)).toMatchObject({ start_lease_token: null, turn_agent: null, start_backoff: 0 });
      await db.query("update principals set disabled_at = null where id = $1", [p.a.id]);
      expect(await app.friends.tick()).toBe(1);
      expect(starts(from)).toHaveLength(1);
    } finally {
      restore();
    }
  });
});
