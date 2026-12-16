import { describe, expect, it } from "vitest";
import { ExternalHub, type Session } from "../../src/agents/external/hub.ts";
import { standingSql } from "../../src/agents/external/kind.ts";
import { DEADLINES, POST_MARGIN_SECONDS, postSecondsOf } from "../../src/agents/external/sweep.ts";
import { createWaitingSeam } from "../../src/agents/external/waiting.ts";
import { createAgentPort } from "../../src/agents/port-impl.ts";
import type { Config } from "../../src/config.ts";
import { lockConversation } from "../../src/conversations/store.ts";
import type { Built, QueueClamp } from "../../src/errands/basis.ts";
import { runEnded } from "../../src/errands/engine.ts";
import { errandsNotBuilt, type ErrandsDeps, type RouteChecks } from "../../src/errands/seams.ts";
import { queueTurn } from "../../src/errands/store.ts";
import { insertMessage } from "../../src/messages/model.ts";
import { hermetic } from "../errands-b-config.ts";
import { signUp, type Actor } from "../helpers/actors.ts";
import { SITE_ENV } from "../helpers/agents.ts";
import { seedErrand } from "../helpers/errands.ts";
import { useApp } from "../helpers/harness.ts";
import { scriptedJudge } from "../helpers/judge.ts";
import type { Judge } from "../../src/judge/client.ts";
import { deliver } from "../../src/errands/deliver.ts";
import { withoutLinksAndCalls } from "../../src/errands/text.ts";

/**
 * Slice A, task A1 (docs/design/2026-12-08-external-errands-and-agent-talk.md D2, D3; rulings R3, R4): an external Y's errand ANSWER is
 * posted as an in-site one is — routed before its post (`routeBeforePost`), so the thread goes on, settles or consults by judgement at the
 * post and never through the sweep's lost-turn path; the post's `ended` and `thread` acted on after commit; and its result's arrival moves
 * the stored reply deadline, so the route's judge call never outlives the fence. X is A's in-site Agent, Y B's Claude Code on a key.
 */
const base = hermetic({ ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) }, { social: { enabled: true } });
const { app, db } = useApp({ ...base, agentWorker: false });

const LIFTED: Built = { steps: true, extensions: true };
const LIFT20: QueueClamp = { built: LIFTED, turnsPerSide: 20 };

interface World {
  hub: ExternalHub;
  committed: Array<{ errandId: string; ended: unknown }>;
  logged: Array<Record<string, unknown>>;
}
/** A site judge, as an operator configures one (the tests' judges stand in for its calls). */
const JUDGE = { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 5_000, dailyLimit: 20_000 };
function world(route: RouteChecks, turnsPerSide = 20, judge?: Judge): World {
  const committed: World["committed"] = [];
  const logged: World["logged"] = [];
  const log = { info: (o: Record<string, unknown>) => void logged.push(o), warn: () => {}, error: () => {}, debug: () => {} };
  const seam = createWaitingSeam(standingSql, { push: { waitingLeft: () => {} }, log: log as never, db });
  const config = {
    ...app.deps.config,
    errands: { ...app.deps.config.errands, enabled: true, crossOwner: true, turnsPerSide },
    social: { ...app.deps.config.social, enabled: true },
    external: seam,
    ...(judge === undefined ? {} : { judge: JUDGE }),
  } as Config;
  const errands: ErrandsDeps = {
    ...errandsNotBuilt,
    runEnded,
    askerAdmissible: async () => "ok",
    afterCommit: (errandId: string, o?: { ended?: unknown }) => void committed.push({ errandId, ended: o?.ended ?? null }),
    routeChecks: route,
  };
  const { conversations, reads, blobs } = app.deps;
  const port = createAgentPort({ db, config, blobs, realtime: app.realtime, conversations, reads, log: log as never, errands, built: LIFTED, ...(judge === undefined ? {} : { judge }) });
  return { hub: new ExternalHub({ db, config, port, log: log as never }), committed, logged };
}

type Fake = Session & { frames: Array<Record<string, any>> };
async function socketOf(c: string): Promise<Fake> {
  const { rows } = await db.query<{ seq: string; owner_id: string; generation: string }>(
    "update external_connections set socket_seq = socket_seq + 1 where id = $1 returning socket_seq::text as seq, owner_id, generation::text as generation",
    [c],
  );
  const s: Fake = { connectionId: c, ownerId: rows[0]!.owner_id, generation: Number(rows[0]!.generation), socketSeq: Number(rows[0]!.seq), frames: [], send: (f) => void s.frames.push(f), close: () => {} };
  return s;
}

const say = (s: string, who: string, text: string, txn: string | null = null) =>
  db.tx(async (t) => {
    await lockConversation(t, s);
    return Number((await insertMessage(t, s, who, "text", { text }, txn)).seq);
  });

let n = 0;
const tag = () => `${++n}r${Math.floor(Math.random() * 1e6)}`;

interface Thread {
  a: Actor;
  b: Actor;
  x: string;
  y: string;
  s: string;
  errandId: string;
  connection: string;
  run: string;
}
/** A cross-owner open thread: X's opening said (turn 1), Y — B's Claude Code on a key — owes its answer, queued as the engine queues it. */
async function answerDue(o: { turns?: number } = {}): Promise<Thread> {
  const k = tag();
  const a = await signUp(app, `era${k}`);
  const b = await signUp(app, `erb${k}`);
  const e = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
  const s = e.s!;
  await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [e.y]);
  const c = await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key, capabilities) values ($1, 'connector', 'laptop', 'pk', $2::jsonb) returning id", [
    b.id,
    JSON.stringify({ slots: 2, key: true }),
  ]);
  await db.query("insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form) values ($1, $2, 'claude_code', 'local', 'cli', 'key', 'key', 'full')", [
    e.y,
    c.rows[0]!.id,
  ]);
  await say(s, e.x, "你好，我主人想约你主人周末吃饭。", `errand:${e.errand.id}:opening`);
  const t0 = o.turns ?? 1;
  await db.query(
    "update errands set initiator_turns = 1, initiator_fuse = 1, target_turns = $2::int - 1, target_fuse = $2::int - 1, thread_seq = 1, next_side = 'target' where id = $1",
    [e.errand.id, t0],
  );
  const q = await db.tx(async (t) => {
    await lockConversation(t, s);
    return queueTurn(t, e.errand.id, "target", "answer", LIFT20);
  });
  if (q === "deferred") throw new Error("answer not queued");
  return { a, b, x: e.x, y: e.y, s, errandId: e.errand.id, connection: c.rows[0]!.id, run: q.run.id };
}

/** Y's answer offered and accepted on a fresh socket. */
async function accepted(w: World, th: Thread): Promise<{ s: Fake; offerId: string }> {
  const s = await socketOf(th.connection);
  w.hub.attach(s);
  await w.hub.ready(s);
  const offer = s.frames.find((f) => f.type === "run.offer" && f.runId === th.run);
  expect(offer, "Y's answer offered").toBeDefined();
  await w.hub.accept(s, { offerId: offer!.offerId });
  return { s, offerId: offer!.offerId };
}

const runOf = async (id: string) => (await db.query<{ status: string; error: string | null }>("select status, error from agent_runs where id = $1", [id])).rows[0]!;
const errandOf = async (id: string) =>
  (await db.query<{ state: string; next_side: string | null; requeued: boolean; target_turns: number }>("select state, next_side, requeued, target_turns from errands where id = $1", [id])).rows[0]!;
const live = async (agentId: string, s: string) =>
  (await db.query<{ step: string | null; report: string | null }>(
    "select errand_step as step, errand_report as report from agent_runs where agent_id = $1 and conversation_id = $2 and status in ('queued', 'running') order by created_at",
    [agentId, s],
  )).rows;
const reply = (outcome: "reply" | "done" | "owner", consults = false): RouteChecks => async () => ({ outcome, consults });

describe("an external Y's errand answer is routed at its post (D2)", () => {
  it("route `reply`: X's step is queued AT the post — the thread's one retry untouched, nothing left to the sweep", async () => {
    const th = await answerDue();
    const w = world(reply("reply"));
    const { s, offerId } = await accepted(w, th);
    await w.hub.result(s, { offerId }, "周六可以，几点合适？", false, { seen: "key", costUsd: 0.001 });
    expect(s.frames.at(-1)).toMatchObject({ type: "run.done", outcome: "posted" });
    expect(await runOf(th.run)).toMatchObject({ status: "done" });
    expect(await errandOf(th.errandId)).toMatchObject({ state: "open", next_side: "initiator", requeued: false, target_turns: 1 });
    expect(await live(th.x, th.s)).toEqual([{ step: "step", report: null }]);
  });

  it("route `done`: the thread settles at the post and both finals are owed", async () => {
    const th = await answerDue();
    const w = world(reply("done"));
    const { s, offerId } = await accepted(w, th);
    await w.hub.result(s, { offerId }, "好的，那就周六中午，到时见。", false, { seen: "key", costUsd: 0.001 });
    expect((await errandOf(th.errandId)).state).toBe("done");
    expect(await live(th.x, th.s)).toEqual([{ step: "report", report: "final" }]);
    const owedY = await db.query("select 1 from errand_owed where errand_id = $1 and side = 'target' and kind = 'final' union all select 1 from agent_runs where errand_id = $1 and agent_id = $2 and errand_report = 'final'", [
      th.errandId,
      th.y,
    ]);
    expect(owedY.rowCount).toBeGreaterThan(0);
  });

  it("`consults` (Y said it will ask B): B is told — the `asks_you` line — and X still gets its turn", async () => {
    const th = await answerDue();
    const w = world(reply("reply", true));
    const { s, offerId } = await accepted(w, th);
    await w.hub.result(s, { offerId }, "我先问问我主人，周六还是周日？", false, { seen: "key", costUsd: 0.001 });
    expect((await db.query("select 1 from errand_deliveries where errand_id = $1 and owner_id = $2 and kind = 'line' and code = 'asks_you'", [th.errandId, th.b.id])).rowCount).toBe(1);
    expect(await live(th.x, th.s)).toEqual([{ step: "step", report: null }]);
  });
});

describe("Y has to ask its own owner: the question it writes for B (er review, BLOCK 3)", () => {
  /** Y's post consulted B; its question to B — the interim report the engine owes it — offered and accepted (`judge`: the site's, if any). */
  async function questionDue(judge?: Judge) {
    const th = await answerDue();
    const w = world(reply("reply", true), 20, judge);
    const { s, offerId } = await accepted(w, th);
    await w.hub.result(s, { offerId }, "我先问问我主人，周六还是周日？", false, { seen: "key", costUsd: 0.001 });
    const due = await db.query<{ id: string }>("select id from agent_runs where errand_id = $1 and agent_id = $2 and errand_report = 'interim' and status = 'queued'", [th.errandId, th.y]);
    expect(due.rows).toHaveLength(1);
    const run = due.rows[0]!.id;
    await w.hub.offerQueued(th.connection);
    const offer = s.frames.find((f) => f.type === "run.offer" && f.runId === run);
    expect(offer, "Y's question offered").toBeDefined();
    await w.hub.accept(s, { offerId: offer!.offerId });
    return { th, w, s, run, offerId: offer!.offerId as string };
  }
  const written = async (errandId: string) =>
    (await db.query<{ kind: string; text: string }>("select kind, text from errand_reports where errand_id = $1 and side = 'target'", [errandId])).rows;

  it("is held to A's guard outside any transaction, as an in-site Agent's is, and reaches B", async () => {
    const { th, w, s, run, offerId } = await questionDue();
    await w.hub.result(s, { offerId }, "对方想约周末吃饭，你哪天方便？", false, { seen: "key", costUsd: 0.001 });
    expect(s.frames.at(-1)).toMatchObject({ type: "run.done", outcome: "posted" });
    expect(await runOf(run)).toMatchObject({ status: "done" });
    // (Written as B will read it: errands/text.ts `withoutLinksAndCalls` — review BLOCK 2.)
    expect(await written(th.errandId)).toEqual([{ kind: "interim", text: withoutLinksAndCalls("对方想约周末吃饭，你哪天方便？") }]);
  });

  /** A site judge that finds nothing revealed — so only what the guard itself reads decides. */
  const clean = () => scriptedJudge().answer(() => ({ "reveals_*": 0 }));
  /** What B is delivered of Y's question: the report's message in B's conversation with Y, as the outbox stores it. */
  async function delivered(errandId: string): Promise<string[]> {
    await deliver({ db, log: { info: () => {}, error: () => {} } }, errandId);
    const { rows } = await db.query<{ text: string }>("select body->>'text' as text from messages where body->>'report' = 'true' and body->'errand'->>'id' = $1", [errandId]);
    return rows.map((r) => r.text);
  }

  it("is guarded as it will be read (review BLOCK 2): an address that splits a private number of A's is taken out first, so the guard sees the number whole and refuses it", async () => {
    const { th, w, s, run, offerId } = await questionDue(clean());
    await db.query("insert into owner_notes (owner_id, text, vault) values ($1, '号码 607132', true)", [th.a.id]);
    await w.hub.result(s, { offerId }, "607 example.com 132 可以吗？", false, { seen: "key", costUsd: 0.001 });
    expect(s.frames.at(-1)).toMatchObject({ type: "run.done", outcome: "refused" });
    expect(await runOf(run)).toMatchObject({ status: "cancelled" });
    expect(await written(th.errandId)).toEqual([]);
  });

  it("what the guard and the judge are given is exactly what is written and what B is delivered — addresses and @ taken out before either looks (review BLOCK 2)", async () => {
    const judge = clean();
    const { th, w, s, offerId } = await questionDue(judge);
    // (An item to judge against, so that the judge is asked at all.)
    await db.query("insert into owner_notes (owner_id, text, vault) values ($1, '她周末常去爬山', true)", [th.a.id]);
    const said = "@alice 还是 @bob，周六 https://plan.example.com/x 你方便吗？";
    await w.hub.result(s, { offerId }, said, false, { seen: "key", costUsd: 0.001 });
    expect(s.frames.at(-1)).toMatchObject({ type: "run.done", outcome: "posted" });
    const shown = withoutLinksAndCalls(said);
    expect(shown).not.toContain("@");
    expect(shown).not.toContain("example.com");
    expect(await written(th.errandId)).toEqual([{ kind: "interim", text: shown }]);
    expect(judge.calls.map((c) => (JSON.parse(c.state) as { opening: string }).opening)).toEqual([shown]);
    expect(await delivered(th.errandId)).toEqual([shown]);
  });

  it("a result replayed on a new socket while its question is judged is judged ONCE: A's allowance reserved once, the question written once (review BLOCK 3)", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const asked: string[] = [];
    const slow: Judge = {
      ask: async (state, questions) => {
        asked.push(state);
        await gate;
        return new Map(questions.map((q) => [q.key, { type: "noul" as const, p: 0 }]));
      },
    };
    const { th, w, s, run, offerId } = await questionDue(slow);
    await db.query("insert into owner_notes (owner_id, text, vault) values ($1, '她周末常去爬山', true)", [th.a.id]);
    const used = async () => (await db.query<{ n: number }>("select coalesce(sum(calls), 0)::int as n from errand_judge_usage where owner_id = $1", [th.a.id])).rows[0]!.n;
    const before = await used();
    const text = "对方想约周末吃饭，你哪天方便？";
    const first = w.hub.result(s, { offerId }, text, false, { seen: "key", costUsd: 0.001 });
    for (let i = 0; i < 1200 && asked.length === 0; i++) await new Promise((r) => setTimeout(r, 25));
    expect(asked).toHaveLength(1);
    // The window lost its socket meanwhile: a new one, the run moved to it by its heartbeat, the kept result sent again there.
    const s2 = await socketOf(th.connection);
    w.hub.attach(s2);
    await w.hub.heartbeat(s2, [{ offerId, runId: run }]);
    const second = w.hub.result(s2, { offerId }, text, false, { seen: "key", costUsd: 0.001 });
    await new Promise((r) => setTimeout(r, 200));
    release();
    await Promise.all([first, second]);
    expect(asked).toHaveLength(1);
    expect((await used()) - before).toBe(1);
    expect(s.frames.at(-1)).toMatchObject({ type: "run.stale" });
    expect(s2.frames.at(-1)).toMatchObject({ type: "run.done", outcome: "posted" });
    expect(await written(th.errandId)).toEqual([{ kind: "interim", text: withoutLinksAndCalls(text) }]);
  }, 60_000);

  it("is refused when it carries a private note of A's: nothing written, the run ended", async () => {
    const { th, w, s, run, offerId } = await questionDue();
    await db.query("insert into owner_notes (owner_id, text, vault) values ($1, '号码 607132', true)", [th.a.id]);
    await w.hub.result(s, { offerId }, "607132 可以吗？", false, { seen: "key", costUsd: 0.001 });
    expect(s.frames.at(-1)).toMatchObject({ type: "run.done", outcome: "refused" });
    expect(await runOf(run)).toMatchObject({ status: "cancelled" });
    expect(await written(th.errandId)).toEqual([]);
  });
});

describe("after commit, as the in-site post (R3)", () => {
  it("a post that reaches the far fuse: its thread's counts are logged and the ending handed on to the errands", async () => {
    const th = await answerDue({ turns: 2 });
    const w = world(reply("reply"), 2);
    const { s, offerId } = await accepted(w, th);
    await w.hub.result(s, { offerId }, "那就这么定。", false, { seen: "key", costUsd: 0.001 });
    expect((await errandOf(th.errandId)).state).not.toBe("open");
    expect(w.logged.some((o) => o.metric === "errand_thread_turns")).toBe(true);
    expect(w.committed.some((c) => c.errandId === th.errandId)).toBe(true);
  });
});

describe("the arrival's extension is bounded (fix wave W5, W6)", () => {
  it("W6: the time a judged post is given after its result arrives follows the judge's configured worst case — its timeout times its channels — plus a margin", () => {
    expect(postSecondsOf({ timeoutMs: 4_000, channels: [{ url: "https://a.example/v1", apiKeyEnv: "A" }] })).toBe(4 + POST_MARGIN_SECONDS);
    expect(postSecondsOf({ timeoutMs: 30_000, channels: [{ url: "https://a.example/v1", apiKeyEnv: "A" }, { url: "https://b.example/v1", apiKeyEnv: "B" }] })).toBe(60 + POST_MARGIN_SECONDS);
    // The site's own configuration: never less than one channel's timeout and the margin.
    const judge = app.deps.config.judge;
    expect(postSecondsOf(judge)).toBeGreaterThanOrEqual((judge === null ? 0 : Math.ceil(judge.timeoutMs / 1000)) + POST_MARGIN_SECONDS);
    expect(postSecondsOf(null)).toBe(POST_MARGIN_SECONDS);
  });

  it("W5: a result arriving late in its run's life moves the deadline no further than its acceptance + the reply time + that allowance — re-sent on each new socket, never again", async () => {
    const th = await answerDue();
    let seen: { deadline: Date; cap: Date } | null = null;
    const looking: RouteChecks = async () => {
      seen = (
        await db.query<{ deadline: Date; cap: Date }>(
          "select deadline_at as deadline, accepted_at + make_interval(secs => $2) as cap from agent_runs where id = $1",
          [th.run, DEADLINES.replySeconds + postSecondsOf(app.deps.config.judge)],
        )
      ).rows[0]!;
      return { outcome: "reply", consults: false };
    };
    const w = world(looking);
    const { s, offerId } = await accepted(w, th);
    // Accepted long ago (its reply time nearly over): the arrival may not carry it past the cap.
    const before = (
      await db.query<{ deadline: Date }>(
        "update agent_runs set accepted_at = clock_timestamp() - interval '350 seconds', deadline_at = clock_timestamp() + interval '5 seconds' where id = $1 returning deadline_at as deadline",
        [th.run],
      )
    ).rows[0]!.deadline;
    await w.hub.result(s, { offerId }, "周六可以。", false, { seen: "key", costUsd: 0.001 });
    expect(seen).not.toBeNull();
    // Never moved past the later of where it stood and the cap (here the cap lies before it: not moved at all).
    expect(seen!.deadline.getTime()).toBeLessThanOrEqual(Math.max(before.getTime(), seen!.cap.getTime()));
    expect(seen!.deadline.getTime()).toBe(before.getTime());
  });
});

describe("the judge never outlives the fence (D3, R4)", () => {
  it("a result that arrives a moment before its reply time is posted after the route's judge call — not lost as stale", async () => {
    const th = await answerDue();
    const slow: RouteChecks = async () => {
      await new Promise((r) => setTimeout(r, 2_500));
      return { outcome: "reply", consults: false };
    };
    const w = world(slow);
    const { s, offerId } = await accepted(w, th);
    await db.query("update agent_runs set deadline_at = clock_timestamp() + interval '1 second' where id = $1", [th.run]);
    await w.hub.result(s, { offerId }, "周六可以。", false, { seen: "key", costUsd: 0.001 });
    expect(s.frames.at(-1)).toMatchObject({ type: "run.done", outcome: "posted" });
    expect(await runOf(th.run)).toMatchObject({ status: "done" });
  });
});
