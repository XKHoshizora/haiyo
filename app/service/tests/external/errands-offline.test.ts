import { describe, expect, it } from "vitest";
import { ExternalHub, type Session } from "../../src/agents/external/hub.ts";
import { standingSql } from "../../src/agents/external/kind.ts";
import { DEADLINES, stampDeadlines } from "../../src/agents/external/sweep.ts";
import { createWaitingSeam } from "../../src/agents/external/waiting.ts";
import { createAgentPort } from "../../src/agents/port-impl.ts";
import type { Config } from "../../src/config.ts";
import { lockConversation } from "../../src/conversations/store.ts";
import type { Built, QueueClamp } from "../../src/errands/basis.ts";
import { errandAsks, runEnded } from "../../src/errands/engine.ts";
import { errandsNotBuilt, type ErrandsDeps, type RouteChecks } from "../../src/errands/seams.ts";
import { queueTurn } from "../../src/errands/store.ts";
import { insertMessage } from "../../src/messages/model.ts";
import { hermetic } from "../errands-b-config.ts";
import { signUp, type Actor } from "../helpers/actors.ts";
import { SITE_ENV } from "../helpers/agents.ts";
import { seedErrand } from "../helpers/errands.ts";
import { useApp } from "../helpers/harness.ts";

/**
 * Slice A, task A2 (docs/design/2026-12-08-external-errands-and-agent-talk.md D4; ruling R2): every external errand run has its own
 * deadline class — a turn 10 min, a report 12 h, both `agent_offline`, never the 10-minute `waiting` class — and no row of an errand run
 * ever becomes a 留言 (for B) or a receipt (to A): not at a deadline, not at a refused key, not at an offer whose standing changed. A turn
 * that lapses, or is lost, goes by the engine's ordinary rule: queued once more, then that side ended `unavailable (lost)`. X is A's in-site
 * Agent, Y B's Claude Code on a key.
 */
const base = hermetic({ ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) }, { social: { enabled: true } });
const { app, db } = useApp({ ...base, agentWorker: false });

const LIFTED: Built = { steps: true, extensions: true };
const LIFT20: QueueClamp = { built: LIFTED, turnsPerSide: 20 };
const quiet = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

function world(route: RouteChecks = async () => ({ outcome: "reply", consults: false })): ExternalHub {
  const seam = createWaitingSeam(standingSql, { push: { waitingLeft: () => {} }, log: quiet as never, db });
  const config = {
    ...app.deps.config,
    errands: { ...app.deps.config.errands, enabled: true, crossOwner: true, turnsPerSide: 20 },
    social: { ...app.deps.config.social, enabled: true },
    external: seam,
  } as Config;
  const errands: ErrandsDeps = { ...errandsNotBuilt, runEnded, askerAdmissible: async () => "ok", afterCommit: () => {}, routeChecks: route };
  const { conversations, reads, blobs } = app.deps;
  const port = createAgentPort({ db, config, blobs, realtime: app.realtime, conversations, reads, log: quiet, errands, built: LIFTED });
  return new ExternalHub({ db, config, port, log: quiet });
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
const tag = () => `${++n}o${Math.floor(Math.random() * 1e6)}`;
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
/** A cross-owner open thread: X's opening said, Y — B's Claude Code on a key — owes its answer, queued as the engine queues it. */
async function answerDue(): Promise<Thread> {
  const k = tag();
  const a = await signUp(app, `eoa${k}`);
  const b = await signUp(app, `eob${k}`);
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
  await db.query("update errands set initiator_turns = 1, initiator_fuse = 1, thread_seq = 1, next_side = 'target' where id = $1", [e.errand.id]);
  const q = await db.tx(async (t) => {
    await lockConversation(t, s);
    return queueTurn(t, e.errand.id, "target", "answer", LIFT20);
  });
  if (q === "deferred") throw new Error("answer not queued");
  return { a, b, x: e.x, y: e.y, s, errandId: e.errand.id, connection: c.rows[0]!.id, run: q.run.id };
}

const deadlineOf = async (id: string) =>
  (await db.query<{ after_s: number; outcome: string | null; status: string; error: string | null }>(
    "select round(extract(epoch from deadline_at - created_at))::int as after_s, outcome_at_deadline as outcome, status, error from agent_runs where id = $1",
    [id],
  )).rows[0]!;
const waitingOf = async (agentId: string) => (await db.query("select 1 from external_waiting where agent_id = $1", [agentId])).rowCount ?? 0;
const answers = async (th: Thread) =>
  (await db.query<{ id: string; status: string; error: string | null }>(
    "select id, status, error from agent_runs where agent_id = $1 and conversation_id = $2 and errand_step = 'answer' order by created_at",
    [th.y, th.s],
  )).rows;
const errandOf = async (id: string) =>
  (await db.query<{ state: string; requeued: boolean; idle: boolean }>("select state, requeued, idle_since is not null as idle from errands where id = $1", [id])).rows[0]!;
const lapse = (id: string) => db.query("update agent_runs set deadline_at = now() - interval '1 second' where id = $1", [id]);

describe("the deadline classes of an external errand run (D4)", () => {
  it("a turn: 10 minutes, `agent_offline` — never the `waiting` class of a stranger's call; a report: 12 hours, `agent_offline`", async () => {
    const th = await answerDue();
    await stampDeadlines(db, th.run);
    expect(await deadlineOf(th.run)).toMatchObject({ after_s: DEADLINES.othersKeyMinutes * 60, outcome: "agent_offline" });
    // Y's final, owed once the thread settles: its run is a report's class.
    await db.query("update errands set state = 'done', next_side = null, end_seq = (select max(seq) from messages where conversation_id = $2) where id = $1", [th.errandId, th.s]);
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where id = $1", [th.run]);
    const final = (
      await db.query<{ id: string }>(
        `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, caller_id, call_seqs, covers_seq, triggered_by, errand_id, errand_step, errand_report)
         values ('reply', $1, $2, $3, 'queued', 'others', $4, array[1::bigint], 1, 'agent', $5, 'report', 'final') returning id`,
        [th.s, th.y, th.b.id, th.a.id, th.errandId],
      )
    ).rows[0]!.id;
    await db.query("update agent_runs set producer = 'external' where id = $1", [final]);
    await stampDeadlines(db, final);
    expect(await deadlineOf(final)).toMatchObject({ after_s: DEADLINES.ownHours * 3600, outcome: "agent_offline" });
  });
});

describe("a turn whose computer stays off: no 留言, the engine's rule, then the thread ends (D4, R2)", () => {
  it("not accepted in time: failed agent_offline, no 留言 for B; queued once more; the second lapse ends the thread on Y's side", async () => {
    const th = await answerDue();
    const hub = world();
    // Offered once (its rows written: a stranger's call on the key), never accepted: the window closed.
    const s = await socketOf(th.connection);
    hub.attach(s);
    await hub.ready(s);
    expect(s.frames.some((f) => f.type === "run.offer" && f.runId === th.run)).toBe(true);
    hub.detach(s);
    expect(await deadlineOf(th.run)).toMatchObject({ after_s: DEADLINES.othersKeyMinutes * 60, outcome: "agent_offline" });
    await lapse(th.run);
    await hub.sweep();
    expect(await deadlineOf(th.run)).toMatchObject({ status: "failed", error: "agent_offline" });
    expect(await waitingOf(th.y)).toBe(0);
    const again = await answers(th);
    expect(again).toHaveLength(2);
    expect(again[1]).toMatchObject({ status: "queued" });
    expect(await errandOf(th.errandId)).toMatchObject({ state: "open", requeued: true });
    await hub.sweep();
    await lapse(again[1]!.id);
    await hub.sweep();
    expect((await errandOf(th.errandId)).state).toBe("ended");
    expect(await waitingOf(th.y)).toBe(0);
  });

  it("lost after acceptance (agent_lost): queued once more by the engine — never idle waiting for its owner's 重试", async () => {
    const th = await answerDue();
    const hub = world();
    const s = await socketOf(th.connection);
    hub.attach(s);
    await hub.ready(s);
    const offer = s.frames.find((f) => f.type === "run.offer" && f.runId === th.run)!;
    await hub.accept(s, { offerId: offer.offerId });
    await db.query("update agent_runs set lease_until = now() - interval '1 second' where id = $1", [th.run]);
    hub.detach(s);
    await hub.sweep();
    expect(await deadlineOf(th.run)).toMatchObject({ status: "failed", error: "agent_lost" });
    expect(await errandOf(th.errandId)).toMatchObject({ state: "open", idle: false, requeued: true });
    expect((await answers(th)).map((r) => r.status)).toEqual(["failed", "queued"]);
  });

  it("fix wave W2: a lost key turn counts its CAPPED budget — it no longer fills B's number and A's share, so the turn queued again is admitted and offered, and a second loss ends the thread by D4's rule (lost), not by money", async () => {
    const th = await answerDue();
    const hub = world();
    const s = await socketOf(th.connection);
    hub.attach(s);
    await hub.ready(s);
    const first = s.frames.find((f) => f.type === "run.offer" && f.runId === th.run)!;
    await hub.accept(s, { offerId: first.offerId });
    await hub.heartbeat(s, [{ offerId: first.offerId }]);
    await db.query("update agent_runs set lease_until = now() - interval '1 second' where id = $1", [th.run]);
    await hub.sweep();
    const lost = (await db.query<{ cost: string; budget: string }>("select external_cost_micro::text as cost, external_budget_micro::text as budget from agent_runs where id = $1", [th.run])).rows[0]!;
    expect(lost.cost).toBe(lost.budget);
    // B's number is 300 points by default: a quarter of it, never what was left of it.
    expect(BigInt(lost.budget)).toBe(75_000_000n);
    const again = (await answers(th))[1]!;
    const second = s.frames.find((f) => f.type === "run.offer" && f.runId === again.id);
    expect(second, "the turn queued again is admitted and offered").toBeDefined();
    await hub.accept(s, { offerId: second!.offerId });
    await hub.heartbeat(s, [{ offerId: second!.offerId }]);
    await db.query("update agent_runs set lease_until = now() - interval '1 second' where id = $1", [again.id]);
    await hub.sweep();
    expect((await db.query<{ state: string; cause: string | null }>("select state, end_cause as cause from errands where id = $1", [th.errandId])).rows[0]).toEqual({ state: "ended", cause: "lost" });
  });

  it("a refused key on a turn: no 留言 for B — the run fails `key_refused` and the engine queues the turn once more", async () => {
    const th = await answerDue();
    const hub = world();
    const s = await socketOf(th.connection);
    hub.attach(s);
    await hub.ready(s);
    const offer = s.frames.find((f) => f.type === "run.offer" && f.runId === th.run)!;
    await hub.accept(s, { offerId: offer.offerId });
    await hub.failed(s, { offerId: offer.offerId }, "key_refused", { costUsd: 0 });
    expect(await deadlineOf(th.run)).toMatchObject({ status: "failed", error: "key_refused" });
    expect(await waitingOf(th.y)).toBe(0);
    expect((await answers(th)).map((r) => r.status)).toEqual(["failed", "queued"]);
  });

  it("an offer whose standing changed since its rows were written (the window lost its key): the run is not offered, and no 留言 for B", async () => {
    const th = await answerDue();
    // Its rows written under the key (B's standing then: a stranger's turn on the key); then the window says it holds no key.
    expect(await db.tx((t) => errandAsks(t, th.run, { hosted: false, billing: "key", billingSeen: "key", form: "full", bound: true }))).toBe(true);
    await db.query("update external_agents set billing_seen = 'subscription' where agent_id = $1", [th.y]);
    const hub = world();
    const s = await socketOf(th.connection);
    hub.attach(s);
    await hub.ready(s);
    expect(s.frames.some((f) => f.type === "run.offer" && f.runId === th.run)).toBe(false);
    expect(await waitingOf(th.y)).toBe(0);
    expect((await deadlineOf(th.run)).status).not.toBe("queued");
  });
});
