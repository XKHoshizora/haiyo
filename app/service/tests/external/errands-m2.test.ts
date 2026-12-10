import Fastify, { type FastifyInstance } from "fastify";
import type { FastifyBaseLogger } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setHubControl, type HubControl } from "../../src/agents/external/contracts.ts";
import { writeAsks } from "../../src/agents/external/authority.ts";
import { ExternalHub, type Session } from "../../src/agents/external/hub.ts";
import { standingSql } from "../../src/agents/external/kind.ts";
import { EXTERNAL_TAKES_ERRANDS } from "../../src/agents/external/profile.ts";
import { AGENT_ERROR, LOST } from "../../src/agents/external/sweep.ts";
import { issueRunToken } from "../../src/agents/external/tokens.ts";
import { createWaitingSeam } from "../../src/agents/external/waiting.ts";
import { createAgentPort, type DbAgentPort } from "../../src/agents/port-impl.ts";
import { OVER_CAP } from "../../src/agents/runtime/loop.ts";
import { retryRun } from "../../src/agents/runs.ts";
import { ASK_NOTES } from "../../src/agents/tools/ask.ts";
import type { Config } from "../../src/config.ts";
import { lockConversation } from "../../src/conversations/store.ts";
import { askFromRun, createAskTool } from "../../src/errands/ask.ts";
import type { Built, QueueClamp } from "../../src/errands/basis.ts";
import { errandAsks, runEnded } from "../../src/errands/engine.ts";
import { INTENT_QUESTION } from "../../src/errands/judge.ts";
import { errandsNotBuilt, type ErrandsDeps } from "../../src/errands/seams.ts";
import { queueTurn, readErrand } from "../../src/errands/store.ts";
import { sweep } from "../../src/errands/sweep.ts";
import { RUN_MCP_PATH, READ_MORE, registerRunMcp } from "../../src/mcp/server.ts";
import { insertMessage } from "../../src/messages/model.ts";
import { hermetic } from "../errands-b-config.ts";
import { api, signUp, type Actor } from "../helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { seedErrand, type SeededErrand } from "../helpers/errands.ts";
import { useApp } from "../helpers/harness.ts";
import { scriptedJudge } from "../helpers/judge.ts";

/**
 * External Agents, task E1 (wiring page §1 EI-11, §4 E1; design §2.3, §4.2, §4.4, S7): an external Agent as a party to a MILESTONE-2
 * errand — by the same loaders, offered by THE hub (agents/external/hub.ts) on a socket as the hub sees it. X is A's Claude Code on a
 * subscription, `full` (the one form v1 offers, profile.ts `FORMS`; `owner_only` before 2026-12-07 — X's own turns are its owner's act,
 * `owner_errand`, in either); Y is B's in-site Agent. What is asserted: frames, rows, states.
 */
const JUDGE = {
  model: "jev-1",
  channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }],
  timeoutMs: 500,
  dailyLimit: 20_000,
};
const judge = scriptedJudge();
const intentIs = (p: number): Record<string, number> =>
  Object.fromEntries(Object.keys(INTENT_QUESTION.options).map((o) => [o, o === "ask_contact" ? p : o === "mention" ? 1 - p : 0]));
const base = hermetic({ ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) }, { social: { enabled: true } });
const { app, db } = useApp({ ...base, config: { ...base.config, judge: JUDGE }, judge, agentWorker: false });

const LIFTED: Built = { steps: true, extensions: true };
const LIFT20: QueueClamp = { built: LIFTED, turnsPerSide: 20 };
const quiet = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

type World = { hub: ExternalHub; port: DbAgentPort; config: Config };
function world(): World {
  const seam = createWaitingSeam(standingSql, { push: { waitingLeft: () => {} }, log: quiet as never, db });
  const config = {
    ...app.deps.config,
    judge: JUDGE,
    errands: { ...app.deps.config.errands, enabled: true, crossOwner: true, intentAt: 0.5, turnsPerSide: 20 },
    social: { ...app.deps.config.social, enabled: true },
    external: seam,
  } as Config;
  const errands: ErrandsDeps = {
    ...errandsNotBuilt,
    runEnded,
    askerAdmissible: async () => "ok",
    afterCommit: () => {},
    routeChecks: async () => ({ outcome: "reply", consults: false }),
  };
  const { conversations, reads, blobs } = app.deps;
  const port = createAgentPort({ db, config, blobs, realtime: app.realtime, conversations, reads, log: quiet, errands, built: LIFTED });
  return { port, config, hub: new ExternalHub({ db, config, port, log: quiet }) };
}

/** A socket as the hub sees it: every frame it is sent. */
interface Fake extends Session {
  frames: Array<Record<string, any>>;
}
async function socketOf(c: string): Promise<Fake> {
  const { rows } = await db.query<{ seq: string; owner_id: string; generation: string }>(
    "update external_connections set socket_seq = socket_seq + 1 where id = $1 returning socket_seq::text as seq, owner_id, generation::text as generation",
    [c],
  );
  const s: Fake = {
    connectionId: c,
    ownerId: rows[0]!.owner_id,
    generation: Number(rows[0]!.generation),
    socketSeq: Number(rows[0]!.seq),
    frames: [],
    send: (f) => void s.frames.push(f),
    close: () => {},
  };
  return s;
}

/**
 * Agent `agentId` of `owner`'s made external — as P1's creation makes Claude Code on a subscription, `full`, unless `form`/`billing` say
 * otherwise. Its connection.
 */
async function makeExternal(owner: Actor, agentId: string, o: { form?: "owner_only" | "full"; billing?: "subscription" | "key" } = {}): Promise<string> {
  const billing = o.billing ?? "subscription";
  await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [agentId]);
  const c = await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key) values ($1, 'connector', 'laptop', 'pk') returning id", [owner.id]);
  await db.query(
    "insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form) values ($1, $2, 'claude_code', 'local', 'cli', $3, $3, $4)",
    [agentId, c.rows[0]!.id, billing, o.form ?? "full"],
  );
  return c.rows[0]!.id;
}

const say = (s: string, who: string, text: string, txn: string | null = null) =>
  db.tx(async (t) => {
    await lockConversation(t, s);
    return Number((await insertMessage(t, s, who, "text", { text }, txn)).seq);
  });

let n = 0;
const tag = () => `${++n}x${Math.floor(Math.random() * 1e6)}`;
type Thread = SeededErrand & { s: string; a: Actor; b: Actor; connection: string; run: string; answered: number };

/**
 * A cross-owner open thread of A's EXTERNAL X with B's in-site Y: X's opening said, Y's answer said (turn 1 each), X's step due and queued
 * as the engine queues it (`queueTurn`, lifted).
 */
async function stepDue(): Promise<Thread> {
  const k = tag();
  const a = await signUp(app, `e1a${k}`);
  const b = await signUp(app, `e1b${k}`);
  const e = await seedErrand(app, { a, b, state: "open", nextSide: "initiator" });
  const s = e.s!;
  await db.query("update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null where principal_id = $1", [e.y]);
  const connection = await makeExternal(a, e.x);
  await say(s, e.x, "你好，我主人想约你主人周末吃饭。", `errand:${e.errand.id}:opening`);
  const answered = await say(s, e.y, "周六可以，几点合适？");
  await db.query("update errands set initiator_turns = 1, initiator_fuse = 1, target_turns = 1, target_fuse = 1, thread_seq = 2, next_side = 'initiator' where id = $1", [e.errand.id]);
  const q = await db.tx(async (t) => {
    await lockConversation(t, s);
    return queueTurn(t, e.errand.id, "initiator", "step", LIFT20);
  });
  if (q === "deferred") throw new Error("step not queued");
  return { ...e, s, a, b, connection, run: q.run.id, answered };
}

const runOf = async (id: string) =>
  (await db.query<{ status: string; error: string | null; interrupted: string | null; step: string | null }>(
    "select status, error, interrupted, errand_step as step from agent_runs where id = $1",
    [id],
  )).rows[0]!;
const asksOf = async (id: string) =>
  (await db.query<{ seq: number; kind: string; by: string | null; errand: string | null; step: string | null }>(
    "select seq::int, kind, authorised_by as by, errand_id as errand, errand_step as step from external_run_asks where run_id = $1 order by seq",
    [id],
  )).rows;
const errandRow = async (id: string) =>
  (await db.query<{ state: string; next_side: string | null; idle: boolean; requeued: boolean; initiator_turns: number }>(
    "select state, next_side, idle_since is not null as idle, requeued, initiator_turns from errands where id = $1",
    [id],
  )).rows[0]!;
const liveRuns = async (agentId: string, s: string) =>
  (await db.query<{ id: string; step: string | null }>("select id, errand_step as step from agent_runs where agent_id = $1 and conversation_id = $2 and status in ('queued', 'running')", [agentId, s])).rows;
const offersIn = (s: Fake) => s.frames.filter((f) => f.type === "run.offer");
const ticket = (th: Thread) => ({ id: th.run, agentId: th.x, ownerId: th.a.id, conversationId: th.s });
const standingOfX = { hosted: false, billing: "subscription", billingSeen: "subscription", form: "full", bound: true } as const;

/**
 * X's step as a run its product holds: running on `offerId`, leased — by rows. (Slice B, the errands page D6: an external X takes ONE
 * round, so no step of its is asked anything or offered — first case below; these cases keep the step as the TURN whose loss and whose
 * owner's interjection the engine's rules are about, which is what slice C's multi-round step will run under.)
 */
async function running(th: Thread, offerId: string | null = null): Promise<void> {
  await db.query(
    `update agent_runs set status = 'running', producer = 'external', started_at = now(), accepted_at = now(), lease_until = now() + interval '45 seconds',
            offer_id = coalesce($2::uuid, offer_id), attempt = 1, offers = 1, generation = 1, offered_at = now()
      where id = $1`,
    [th.run, offerId],
  );
}

describe("an external X is a party to a milestone-2 errand: its step offered by the hub and answered", () => {
  it("slice B (the errands page D5, D6): X's queued STEP is asked NOTHING when the offer decides it — it would answer Y's words by itself, which its owner's act of starting the errand does not cover; no row is written, on a subscription or on a key", async () => {
    const th = await stepDue();
    expect(await asksOf(th.run)).toEqual([]);
    // (Before slice B this wrote `owner_errand` at Y's answer's seq — a step launched on the owner's login by the other side's words.)
    expect(await db.tx((t) => errandAsks(t, th.run, standingOfX))).toBe(false);
    expect(await db.tx((t) => errandAsks(t, th.run, { ...standingOfX, billing: "key", billingSeen: "key" }))).toBe(false);
    expect(await asksOf(th.run)).toEqual([]);
    void th.answered;
  });

  it("X's FINAL report is asked as its owner's errand when the offer decides it: `owner_errand`, signed by A, on its errand turn — written once", async () => {
    const th = await stepDue();
    await db.query("update agent_runs set errand_step = 'report', errand_report = 'final', errand_turn = null where id = $1", [th.run]);
    expect(await db.tx((t) => errandAsks(t, th.run, standingOfX))).toBe(true);
    expect(await asksOf(th.run)).toEqual([{ seq: th.answered, kind: "owner_errand", by: th.a.id, errand: th.errand.id, step: "report" }]);
    // Decided once: the rows stand as written, never written again.
    expect(await db.tx((t) => errandAsks(t, th.run, standingOfX))).toBe(false);
    expect(await asksOf(th.run)).toHaveLength(1);
  });

  // NOT IN V1 (controller, 2026-12-07; review #17): an external X's STEP is not built — a lifted step is planned for an in-site run alone
  // (`planIn`'s `inSite`: the model's terms, the toolbox's `consult_owner`, the snapshot's basis, the post's guard and route), and its
  // external counterpart is a design of its own, not a wiring line. Until it is, an external run is never offered `ask_agent`
  // (profile.ts `EXTERNAL_MAY_ASK`), so no external Agent starts an errand whose next turn nobody could write. Kept as the acceptance test
  // of that work: un-skip it with the step path.
  it.skip("X's queued step is offered, accepted, answered: posted in S as X's turn, the turn passed to Y", async () => {
    const th = await stepDue();
    const { hub } = world();
    const sock = await socketOf(th.connection);
    hub.attach(sock);
    await hub.ready(sock);
    const [offer] = offersIn(sock);
    expect(offer).toMatchObject({ type: "run.offer", runId: th.run });
    await hub.accept(sock, { offerId: offer!.offerId });
    await hub.result(sock, { offerId: offer!.offerId }, "X-STEP 那就周六中午十二点？");
    expect(sock.frames.at(-1)).toEqual({ type: "run.done", offerId: offer!.offerId, outcome: "posted" });
    expect(await runOf(th.run)).toMatchObject({ status: "done", error: null });
    const e = (await readErrand(db, th.errand.id))!;
    expect([e.state, e.initiatorTurns, e.nextSide]).toEqual(["open", 2, "target"]);
  });

  it("v1: an external Agent's own reply is never offered ask_agent — may_ask is stored false where an in-site reply's would be true, and the offer names no such tool", async () => {
    const { hub, port } = world();
    const a = await signUp(app, `exma${tag()}`);
    const made = (await mustCreateAgent(app, a)) as { id: string; conversationId: string };
    const connection = await makeExternal(a, made.id);
    const seq = await say(made.conversationId, a.id, "帮我问问阿默周六有没有空");
    await db.query("delete from agent_runs where agent_id = $1", [made.id]);
    const run = (
      await db.query<{ id: string }>(
        `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, caller_id, call_seqs, covers_seq, triggered_by)
         values ('reply', $1, $2, $3, 'queued', 'own', $3, array[$4::bigint], $4, 'human') returning id`,
        [made.conversationId, made.id, a.id, seq],
      )
    ).rows[0]!.id;
    await db.tx((t) => writeAsks(t, run, [{ seq, rev: null, kind: "owner_message", authorisedBy: a.id, caller: { id: a.id, lane: "own" }, via: "human", errand: null }], "new"));
    void port;
    const sock = await socketOf(connection);
    hub.attach(sock);
    await hub.ready(sock);
    const [offer] = offersIn(sock);
    expect(offer).toMatchObject({ type: "run.offer", runId: run });
    expect((await db.query<{ may_ask: boolean | null }>("select may_ask from agent_runs where id = $1", [run])).rows[0]!.may_ask).toBe(false);
    expect((offer as unknown as { mcp: { tools: string[] } }).mcp.tools).not.toContain("ask_agent");
    expect(JSON.stringify((offer as unknown as { envelope: { system: string } }).envelope.system)).not.toContain("ask_agent");
  });
});

describe("agent_lost (the errands page D4, slice A A2 — correcting design §4.2 / EI-11 for turns): a lost external turn goes by the engine's rule — never idle waiting for its owner", () => {
  it("X's step lost its lease: failed agent_lost, queued once more at its end (the thread's one retry spent), never idle; a second loss ends the thread on X's side", async () => {
    const th = await stepDue();
    const { port, config } = world();
    await running(th);
    expect(await port.endExternalRun(ticket(th), LOST, "running")).toBe(true);
    expect(await runOf(th.run)).toMatchObject({ status: "failed", error: "agent_lost" });
    const again = await liveRuns(th.x, th.s);
    expect(again.map((r) => r.step)).toEqual(["step"]);
    expect(await errandRow(th.errand.id)).toMatchObject({ state: "open", next_side: "initiator", idle: false, requeued: true, initiator_turns: 1 });
    // The owner's 重试 of the lost run adds nothing while its turn is queued again: busy.
    await expect(db.tx((t) => retryRun(t, th.a.id, th.s, th.run, config, { externalAgentId: th.x }))).rejects.toMatchObject({ status: 409 });
    // Lost again: the retry is spent — the thread ends on X's side, nothing left owed for a 重试.
    await db.query(
      `update agent_runs set status = 'running', producer = 'external', started_at = now(), accepted_at = now(), lease_until = now() + interval '45 seconds',
              attempt = 1, offers = 1, generation = 1, offered_at = now() where id = $1`,
      [again[0]!.id],
    );
    expect(await port.endExternalRun({ ...ticket(th), id: again[0]!.id }, LOST, "running")).toBe(true);
    expect((await errandRow(th.errand.id)).state).toBe("ended");
    await sweep({ db, config, log: quiet, post: async () => {}, notesPass: () => {}, built: LIFTED });
    expect((await liveRuns(th.x, th.s)).filter((r) => r.step === "step")).toEqual([]);
  });

  it("any other failure of the turn (its product's error) goes by the engine's rule as before: queued again once, never idle", async () => {
    const th = await stepDue();
    const { port } = world();
    await running(th);
    expect(await port.endExternalRun(ticket(th), AGENT_ERROR, "running")).toBe(true);
    expect((await liveRuns(th.x, th.s)).map((r) => r.step)).toEqual(["step"]);
    expect(await errandRow(th.errand.id)).toMatchObject({ idle: false, requeued: true });
  });
});

describe("the owner's interjection (EI-11): the hub tells X's product `run.cancel {interjection}`, and the thread goes on", () => {
  const installed: HubControl[] = [];
  afterEach(() => {
    for (const c of installed.splice(0)) setHubControl(null, c);
  });

  it("A writes in S while X's step runs: run.cancel with reason interjection on X's socket; the step ends owner_spoke, free; the turn passes to Y", async () => {
    const th = await stepDue();
    const { hub, port } = world();
    const sock = await socketOf(th.connection);
    hub.attach(sock);
    const offerId = (await db.query<{ id: string }>("select gen_random_uuid()::text as id")).rows[0]!.id;
    await running(th, offerId);
    const cancels: Array<[string, string]> = [];
    const control: HubControl = { online: () => true, cancel: (id, why) => (cancels.push([id, why]), hub.cancel(id, why)), revoke: async () => {}, wake: () => {} };
    setHubControl(control);
    installed.push(control);
    expect((await api(app, th.a, "POST", `/api/conversations/${th.s}/messages`, { text: "改到周日吧", clientTxn: `e1-${tag()}` })).status).toBe(201);
    expect(cancels).toEqual([[th.run, "interjection"]]);
    await vi.waitFor(() => expect(sock.frames).toContainEqual({ type: "run.cancel", offerId, reason: "interjection" }));
    expect(await runOf(th.run)).toMatchObject({ status: "running", interrupted: "owner_spoke" });
    // The product stops (its local cancel); the lease lapses and the run is ended: the owner's words, never a lost turn.
    expect(await port.endExternalRun(ticket(th), LOST, "running")).toBe(true);
    expect(await runOf(th.run)).toMatchObject({ status: "cancelled", error: "owner_spoke" });
    // A's message was A's side's turn (milestone 2, D10): Y answers next; X's step is planned again after it, its retry untouched.
    expect(await errandRow(th.errand.id)).toMatchObject({ state: "open", next_side: "target", idle: false, requeued: false });
    expect((await liveRuns(th.y, th.s)).map((r) => r.step)).toEqual(["answer"]);
    expect(await liveRuns(th.x, th.s)).toEqual([]);
  });

  it("with no hub (nothing external wired) the interjection is as before: nothing told, nothing thrown", async () => {
    const th = await stepDue();
    await running(th);
    expect((await api(app, th.a, "POST", `/api/conversations/${th.s}/messages`, { text: "改到周日吧", clientTxn: `e1-${tag()}` })).status).toBe(201);
    expect(await runOf(th.run)).toMatchObject({ status: "running", interrupted: "owner_spoke" });
  });
});

describe("incoming errands as the form and the standing let them (§4.5, §2.3; the gate EXTERNAL_TAKES_ERRANDS open since 2026-12-10): owner_only none; on a subscription (v1's Claude Code, full since 2026-12-07) only its owner's own; on a key any owner's; another owner's to a subscription is told as for any Agent that cannot be asked", () => {
  const log = quiet as unknown as FastifyBaseLogger;
  let k = "";
  const installed: HubControl[] = [];
  afterEach(() => {
    for (const c of installed.splice(0)) setHubControl(null, c);
  });

  /**
   * An in-site X asked, in its owner's own conversation, to have A's Agent 阿默 (`y`, made external as `o` says, its computer online) ask:
   * what the ask tool answers, under the gate as shipped. X is A's own (`across` false: A's own errand), or B's (`across`: another owner's
   * errand, X reaching 阿默 by a live row).
   */
  async function ask(o: { form: "owner_only" | "full"; billing: "subscription" | "key"; across?: boolean }) {
    k = tag();
    const a = await signUp(app, `e1o${k}`);
    const asker = o.across === true ? await signUp(app, `e1p${k}`) : a;
    const made = await mustCreateAgent(app, asker, { handle: "xa", name: "小助", model: { source: "site", id: "fast" } });
    const x = { id: made.id as string, own: made.conversationId as string };
    const y = (await mustCreateAgent(app, a, { handle: "amo", name: "阿默", model: { source: "site", id: "fast" } })).id as string;
    const c = await makeExternal(a, y, o);
    if (o.across === true) await db.query("insert into agent_contacts (agent_id, subject_id, person_id, state, basis) values ($1, $2, $3, 'live', 'approved')", [y, x.id, asker.id]);
    await db.query("update principals set name_changed_at = now() - interval '30 days'");
    const seq = await say(x.own, asker.id, o.across === true ? `让 @${a.handle}.amo 去问问周末的安排` : "让阿默去问问周末的安排");
    const { rows } = await db.query<{ id: string }>(
      `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, started_at)
       values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', $4, array[$4::bigint], now()) returning id`,
      [x.own, x.id, asker.id, seq],
    );
    // 阿默's computer online at the ask (slice A, A3: offline is `unavailable` whatever the form and the standing).
    const online: HubControl = { online: (id) => id === y, cancel: () => {}, revoke: async () => {}, wake: () => {} };
    setHubControl(online);
    installed.push(online);
    judge.answer(() => ({ intent: intentIs(0.9) }));
    const { config } = world();
    const out = await createAskTool({ db, judge, config, log })({ runId: rows[0]!.id, agentId: x.id, ownerId: asker.id, conversationId: x.own });
    const errands = (await db.query<{ n: number }>("select count(*)::int as n from errands where target_id = $1", [y])).rows[0]!.n;
    return { out, errands, connection: c };
  }

  it("Claude Code on a subscription, owner_only: unavailable — the line of an Agent that cannot be asked — and no errand", async () => {
    const r = await ask({ form: "owner_only", billing: "subscription" });
    expect(r.out).toEqual({ state: "unavailable" });
    expect(r.errands).toBe(0);
    // What the asking Agent is handed for it: the one line every Agent that cannot be asked gets.
    expect(ASK_NOTES.unavailable).toBeTruthy();
  });

  it("an external Agent on a key the window holds, full, bound: its owner's own Agent's errand is taken (EXTERNAL_TAKES_ERRANDS open, key billing D9) — started, one errand", async () => {
    expect(EXTERNAL_TAKES_ERRANDS).toBe(true);
    const r = await ask({ form: "full", billing: "key" });
    expect(r.out).toMatchObject({ state: "started" });
    expect(r.errands).toBe(1);
  });

  it("v1's Claude Code (a subscription, full): its owner's own Agent's errand is taken (every turn its owner's act) — started, one errand", async () => {
    const r = await ask({ form: "full", billing: "subscription" });
    expect(r.out).toMatchObject({ state: "started" });
    expect(r.errands).toBe(1);
  });

  it("v1's Claude Code (a subscription, full): another owner's errand finds it unavailable — no standing of its own runs others' turns — and no errand", async () => {
    const r = await ask({ form: "full", billing: "subscription", across: true });
    expect(r.out).toEqual({ state: "unavailable" });
    expect(r.errands).toBe(0);
    // The same ask of a key the window holds: a standing of its own (`key`) — another owner's errand is taken.
    const keyed = await ask({ form: "full", billing: "key", across: true });
    expect(keyed.out).toMatchObject({ state: "started" });
    expect(keyed.errands).toBe(1);
  });
});

describe("askFromRun (§4.4): the MCP `ask_agent` of an external run — once a reply, never after another tool's result", () => {
  /** A's external X (owner_only, subscription) running in A's own conversation on A's message naming A's in-site 阿默; its run token. */
  async function asking(): Promise<{ token: string; runId: string; xId: string; yId: string }> {
    const k = tag();
    const a = await signUp(app, `e1m${k}`);
    const made = await mustCreateAgent(app, a, { handle: "xa", name: "小助", model: { source: "site", id: "fast" } });
    const x = { id: made.id as string, own: made.conversationId as string };
    const y = (await mustCreateAgent(app, a, { handle: "amo", name: "阿默", model: { source: "site", id: "fast" } })).id as string;
    await makeExternal(a, x.id, { form: "owner_only" });
    await db.query("update principals set name_changed_at = now() - interval '30 days'");
    const seq = await say(x.own, a.id, "让阿默去问问周末的安排");
    const { rows } = await db.query<{ id: string; offer: string }>(
      `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, caller_id, call_seqs, covers_seq, triggered_by, producer,
                               offer_id, attempt, offers, generation, socket_seq, offered_at, external_mark, may_ask)
       values ('reply', $1, $2, $3, 'queued', 'own', $3, array[$4]::bigint[], $4, 'human', 'external', gen_random_uuid(), 1, 1, 1, 1, now(), 'qz7mk2', true)
       returning id, offer_id::text as offer`,
      [x.own, x.id, a.id, seq],
    );
    const run = rows[0]!;
    await db.query("update external_connections set socket_seq = 1 where id = (select connection_id from external_agents where agent_id = $1)", [x.id]);
    const token = await db.tx((t) =>
      issueRunToken(t, { runId: run.id, offerId: run.offer, attempt: 1 }, {
        expiresAt: new Date(Date.now() + 10 * 60_000),
        offered: {},
        historyAfter: 0,
        shownFrom: seq,
        spent: { images: 0, chars: 0, bytes: 0 },
      }),
    );
    await db.query("update agent_runs set status = 'running', started_at = now(), accepted_at = now(), lease_until = now() + interval '45 seconds' where id = $1", [run.id]);
    return { token, runId: run.id, xId: x.id, yId: y };
  }

  async function server(): Promise<FastifyInstance> {
    const { config } = world();
    const s = Fastify();
    registerRunMcp(s, { db, blobs: app.deps.blobs, log: quiet, ask: askFromRun({ db, judge, config, log: quiet as unknown as FastifyBaseLogger }) });
    await s.ready();
    return s;
  }

  let rpcId = 0;
  async function tool(s: FastifyInstance, token: string, name: string): Promise<any> {
    const res = await s.inject({
      method: "POST",
      url: RUN_MCP_PATH,
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${token}` },
      payload: { jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: {} } },
    });
    expect(res.statusCode).toBe(200);
    return JSON.parse(res.json().result.content[0].text);
  }
  const errandsOf = async (x: string) => (await db.query<{ n: number }>("select count(*)::int as n from errands where initiator_id = $1", [x])).rows[0]!.n;

  it("an owner_only X is still its owner's initiator: its one ask starts the errand; a second is over its cap", async () => {
    judge.answer(() => ({ intent: intentIs(0.9) }));
    const s = await server();
    const f = await asking();
    expect(await tool(s, f.token, "ask_agent")).toMatchObject({ state: "started", note: ASK_NOTES.started });
    expect(await errandsOf(f.xId)).toBe(1);
    expect(await tool(s, f.token, "ask_agent")).toEqual({ error: OVER_CAP });
    expect(await errandsOf(f.xId)).toBe(1);
  });

  it("after another tool's result: not_now, nothing asked", async () => {
    judge.answer(() => ({ intent: intentIs(0.9) }));
    judge.calls.splice(0);
    const s = await server();
    const f = await asking();
    await tool(s, f.token, READ_MORE);
    expect(await tool(s, f.token, "ask_agent")).toMatchObject({ state: "not_now" });
    expect(judge.calls).toHaveLength(0);
    expect(await errandsOf(f.xId)).toBe(0);
  });

  it("a run that is not running (ended, or never accepted) asks nothing: askFromRun refuses it (the MCP answers it as unusable)", async () => {
    const { config } = world();
    const f = await asking();
    await db.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [f.runId]);
    const run = (await db.query<{ conversation_id: string; owner_id: string }>("select conversation_id, owner_id from agent_runs where id = $1", [f.runId])).rows[0]!;
    await expect(askFromRun({ db, judge, config, log: quiet as unknown as FastifyBaseLogger })({ runId: f.runId, agentId: f.xId, ownerId: run.owner_id, conversationId: run.conversation_id })).rejects.toThrow();
  });
});
