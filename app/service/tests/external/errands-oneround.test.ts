import { describe, expect, it } from "vitest";
import { writeAsks } from "../../src/agents/external/authority.ts";
import { ExternalHub, type Session } from "../../src/agents/external/hub.ts";
import { standingSql } from "../../src/agents/external/kind.ts";
import { EXTERNAL_MAY_ASK } from "../../src/agents/external/profile.ts";
import { OUTCOME_END } from "../../src/agents/external/sweep.ts";
import { createWaitingSeam } from "../../src/agents/external/waiting.ts";
import { createAgentPort, type DbAgentPort } from "../../src/agents/port-impl.ts";
import { lockAgentsOf } from "../../src/agents/store.ts";
import type { Config } from "../../src/config.ts";
import { lockConversation } from "../../src/conversations/store.ts";
import type { Built, QueueClamp } from "../../src/errands/basis.ts";
import { ownerInThread, runEnded, settleAtPost } from "../../src/errands/engine.ts";
import { errandsNotBuilt, type ErrandsDeps, type RouteChecks } from "../../src/errands/seams.ts";
import { lockErrand, queueTurn } from "../../src/errands/store.ts";
import { insertMessage } from "../../src/messages/model.ts";
import { hermetic } from "../errands-b-config.ts";
import { signUp, type Actor } from "../helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { seedErrand } from "../helpers/errands.ts";
import { useApp } from "../helpers/harness.ts";

/**
 * Slice B, tasks B2 and B3 (docs/design/2026-12-08-external-errands-and-agent-talk.md D6, D5; ruling R5): an external Agent on a
 * subscription STARTS an Agent errand and takes exactly ONE round — its opening, then, after the other side's first answer (or the other
 * owner's words in the thread), the thread settles and its one final report is owed; no step of X's is ever owed, queued or offered. The
 * gate (`EXTERNAL_MAY_ASK`) stays false in the source: the port's `externalMayAsk` lifts it here. And D6's lost-final line: a final of
 * X's lost for good never tells A of a summary that was not written.
 * X is A's Claude Code on a subscription; Y is B's Agent (in-site, or — where its answer must be posted — B's Claude Code on a key).
 */
const base = hermetic({ ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) }, { social: { enabled: true } });
const { app, db } = useApp({ ...base, agentWorker: false });

const LIFTED: Built = { steps: true, extensions: true };
const LIFT20: QueueClamp = { built: LIFTED, turnsPerSide: 20 };
const quiet = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

interface World {
  hub: ExternalHub;
  port: DbAgentPort;
  config: Config;
}
function world(o: { route?: RouteChecks; mayAsk?: boolean } = {}): World {
  const seam = createWaitingSeam(standingSql, { push: { waitingLeft: () => {} }, log: quiet as never, db });
  const config = {
    ...app.deps.config,
    errands: { ...app.deps.config.errands, enabled: true, crossOwner: true, turnsPerSide: 20 },
    social: { ...app.deps.config.social, enabled: true },
    external: seam,
  } as Config;
  const errands: ErrandsDeps = {
    ...errandsNotBuilt,
    runEnded,
    askerAdmissible: async () => "ok",
    afterCommit: () => {},
    acceptOpening: async () => "held",
    routeChecks: o.route ?? (async () => ({ outcome: "reply", consults: false })),
  };
  const { conversations, reads, blobs } = app.deps;
  const port = createAgentPort({ db, config, blobs, realtime: app.realtime, conversations, reads, log: quiet, errands, built: LIFTED, ...(o.mayAsk === undefined ? {} : { externalMayAsk: o.mayAsk }) });
  return { hub: new ExternalHub({ db, config, port, log: quiet }), port, config };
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

/** Agent `agentId` of `owner`'s made external: Claude Code, `full`, billed `billing` (seen so). Its connection. */
async function makeExternal(owner: Actor, agentId: string, billing: "subscription" | "key"): Promise<string> {
  await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [agentId]);
  const c = await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key, capabilities) values ($1, 'connector', 'laptop', 'pk', $2::jsonb) returning id", [
    owner.id,
    JSON.stringify({ slots: 2, key: billing === "key" }),
  ]);
  await db.query("insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form) values ($1, $2, 'claude_code', 'local', 'cli', $3, $3, 'full')", [
    agentId,
    c.rows[0]!.id,
    billing,
  ]);
  return c.rows[0]!.id;
}

let n = 0;
const tag = () => `${++n}o${Math.floor(Math.random() * 1e6)}`;
interface Thread {
  a: Actor;
  b: Actor;
  x: string;
  y: string;
  s: string;
  errandId: string;
  /** X's connection (null: X in-site); Y's (null: Y in-site). */
  cx: string | null;
  cy: string | null;
  /** Y's queued answer. */
  answer: string;
}

/**
 * A cross-owner open thread, X's opening said, Y's answer due and queued as the engine queues it. X is A's Claude Code on a subscription
 * unless `x` is `in-site`; Y is B's in-site Agent unless `y` is `key` (B's Claude Code on a key, whose answer the hub can post).
 */
async function answerDue(o: { x?: "subscription" | "in-site"; y?: "in-site" | "key" } = {}): Promise<Thread> {
  const k = tag();
  const a = await signUp(app, `eoa${k}`);
  const b = await signUp(app, `eob${k}`);
  const e = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
  const s = e.s!;
  await db.query("update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null where principal_id = any($1::uuid[])", [[e.x, e.y]]);
  const cx = o.x === "in-site" ? null : await makeExternal(a, e.x, "subscription");
  const cy = o.y === "key" ? await makeExternal(b, e.y, "key") : null;
  await say(s, e.x, "你好，我主人想约你主人周末吃饭。", `errand:${e.errand.id}:opening`);
  await db.query("update errands set initiator_turns = 1, initiator_fuse = 1, thread_seq = 1, next_side = 'target' where id = $1", [e.errand.id]);
  const q = await db.tx(async (t) => {
    await lockConversation(t, s);
    return queueTurn(t, e.errand.id, "target", "answer", LIFT20);
  });
  if (q === "deferred") throw new Error("answer not queued");
  return { a, b, x: e.x, y: e.y, s, errandId: e.errand.id, cx, cy, answer: q.run.id };
}

/** Y's (external, key) answer offered, accepted and answered `text` on a fresh socket of B's computer. */
async function yAnswers(w: World, th: Thread, text: string): Promise<void> {
  const sock = await socketOf(th.cy!);
  w.hub.attach(sock);
  await w.hub.ready(sock);
  const offer = sock.frames.find((f) => f.type === "run.offer" && f.runId === th.answer);
  expect(offer, "Y's answer offered").toBeDefined();
  await w.hub.accept(sock, { offerId: offer!.offerId });
  await w.hub.result(sock, { offerId: offer!.offerId }, text, false, { seen: "key", costUsd: 0.001 });
  expect(sock.frames.at(-1)).toMatchObject({ type: "run.done", outcome: "posted" });
}

const errandOf = async (id: string) =>
  (await db.query<{ state: string; provisional: boolean; next_side: string | null }>("select state, provisional, next_side from errands where id = $1", [id])).rows[0]!;
const liveOf = async (agentId: string, s: string) =>
  (await db.query<{ step: string | null; report: string | null }>(
    "select errand_step as step, errand_report as report from agent_runs where agent_id = $1 and conversation_id = $2 and status in ('queued', 'running') order by created_at",
    [agentId, s],
  )).rows;
const everOf = async (agentId: string, s: string) =>
  (await db.query<{ id: string; step: string | null; report: string | null; status: string }>(
    "select id, errand_step as step, errand_report as report, status from agent_runs where agent_id = $1 and conversation_id = $2 order by created_at, id",
    [agentId, s],
  )).rows;
const linesTo = async (errandId: string, ownerId: string) =>
  (await db.query<{ code: string }>("select code from errand_deliveries where errand_id = $1 and owner_id = $2 and kind = 'line' order by id", [errandId, ownerId])).rows.map((r) => r.code);
const route = (outcome: "reply" | "done" | "unsure_low" | "owner", consults = false): RouteChecks => async () => ({ outcome, consults });

describe("the gate: an external Agent's own reply is offered ask_agent only when lifted (EXTERNAL_MAY_ASK stays false in the source)", () => {
  /** A's external X asked in A's own conversation, its run queued as the send queues it (an `owner_message` row). */
  async function ownMessage(): Promise<{ a: Actor; x: string; connection: string; run: string }> {
    const a = await signUp(app, `eog${tag()}`);
    const made = (await mustCreateAgent(app, a)) as { id: string; conversationId: string };
    const connection = await makeExternal(a, made.id, "subscription");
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
    return { a, x: made.id, connection, run };
  }
  const offered = async (w: World, connection: string, run: string) => {
    const sock = await socketOf(connection);
    w.hub.attach(sock);
    await w.hub.ready(sock);
    const offer = sock.frames.find((f) => f.type === "run.offer" && f.runId === run);
    expect(offer, "the run offered").toBeDefined();
    return offer as unknown as { mcp: { tools: string[] }; billing: string };
  };
  const mayAsk = async (run: string) => (await db.query<{ may_ask: boolean | null }>("select may_ask from agent_runs where id = $1", [run])).rows[0]!.may_ask;

  it("as shipped the gate is closed: no ask_agent, may_ask stored false", async () => {
    expect(EXTERNAL_MAY_ASK).toBe(false);
    const f = await ownMessage();
    const offer = await offered(world(), f.connection, f.run);
    expect(offer.mcp.tools).not.toContain("ask_agent");
    expect(await mayAsk(f.run)).toBe(false);
  });

  it("lifted: its owner's own message in its own conversation is offered ask_agent — under the in-site rule (`mayAsk`), stored on the run", async () => {
    const f = await ownMessage();
    const offer = await offered(world({ mayAsk: true }), f.connection, f.run);
    expect(offer.mcp.tools).toContain("ask_agent");
    expect(await mayAsk(f.run)).toBe(true);
  });

  it("lifted: a run that serves an errand (X's final, carrying the other side's words) is never offered ask_agent", async () => {
    const w = world({ mayAsk: true });
    const th = await answerDue();
    await say(th.s, th.y, "周六可以，几点合适？");
    await db.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [th.answer]);
    await db.query("update errands set target_turns = 1, target_fuse = 1, thread_seq = 2, next_side = 'initiator' where id = $1", [th.errandId]);
    const settled = await db.tx(async (t) => {
      await lockConversation(t, th.s);
      await lockAgentsOf(t, th.s);
      return settleAtPost(t, (await lockErrand(t, th.errandId))!, "provisional", w.config, LIFT20);
    });
    const final = settled!.queued!.run.id;
    const offer = await offered(w, th.cx!, final);
    expect(offer.mcp.tools).not.toContain("ask_agent");
    expect(await mayAsk(final)).toBe(false);
  });
});

describe("X's opening: the first of the two turns its owner's act covers", () => {
  /** A drafting errand of A's external X (billed `billing`) toward B's Y, its instruction recorded and its notes pass done: its opening queued. */
  async function openingDue(billing: "subscription" | "key"): Promise<{ a: Actor; x: string; connection: string; errandId: string; run: string }> {
    const k = tag();
    const a = await signUp(app, `eop${k}`);
    const b = await signUp(app, `eoq${k}`);
    const e = await seedErrand(app, { a, b });
    await db.query("update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null where principal_id = $1", [e.y]);
    await db.query("update errands set notes_revision = 0 where id = $1", [e.errand.id]);
    const connection = await makeExternal(a, e.x, billing);
    const seq = await say(e.own, a.id, "帮我问问他周六有没有空");
    const asked = await db.query<{ id: string }>(
      `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, finished_at)
       values ('reply', 'done', $1, $2, $3, $3, 'own', 'human', $4, array[$4::bigint], now()) returning id`,
      [e.own, e.x, a.id, seq],
    );
    await db.query("insert into errand_instructions (own_conversation_id, max_seq, call_seqs, ask_run_id, outcome, errand_id, revision) values ($1, $2, array[$2::bigint], $3, 'started', $4, 0)", [
      e.own,
      seq,
      asked.rows[0]!.id,
      e.errand.id,
    ]);
    const q = await db.tx((t) => queueTurn(t, e.errand.id, "initiator", "opening", LIFT20));
    if (q === "deferred") throw new Error("the opening stayed owed");
    return { a, x: e.x, connection, errandId: e.errand.id, run: q.run.id };
  }

  it("on a subscription: offered on the login by its owner's errand (`owner_errand`, signed by A), never with ask_agent; its answer is taken as the opening", async () => {
    const w = world({ mayAsk: true });
    const f = await openingDue("subscription");
    const sock = await socketOf(f.connection);
    w.hub.attach(sock);
    await w.hub.ready(sock);
    const offer = sock.frames.find((x) => x.type === "run.offer" && x.runId === f.run);
    expect(offer).toMatchObject({ billing: "subscription", budgetUsd: null });
    expect(offer!.mcp.tools).not.toContain("ask_agent");
    expect((await db.query<{ kind: string; by: string | null }>("select kind, authorised_by as by from external_run_asks where run_id = $1", [f.run])).rows).toEqual([{ kind: "owner_errand", by: f.a.id }]);
    await w.hub.accept(sock, { offerId: offer!.offerId });
    await w.hub.result(sock, { offerId: offer!.offerId }, "你好，我主人想问问你主人周六有没有空。");
    expect(sock.frames.at(-1)).toMatchObject({ type: "run.done", offerId: offer!.offerId });
    expect((await db.query<{ status: string }>("select status from agent_runs where id = $1", [f.run])).rows[0]!.status).toBe("done");
  });

  it("on a key: the opening carries its owner's instruction alone — `owner` (the login first, else the key), as its owner's own message is", async () => {
    const w = world();
    const f = await openingDue("key");
    const sock = await socketOf(f.connection);
    w.hub.attach(sock);
    await w.hub.ready(sock);
    expect(sock.frames.find((x) => x.type === "run.offer" && x.runId === f.run)).toMatchObject({ billing: "owner" });
  });
});

describe("one round (D6): after the other side's first answer the thread settles and X's final is owed — never a step", () => {
  it("route `reply` (the in-site thread would go on to X's step): settled provisionally at Y's post; X's one live run is its final", async () => {
    const w = world({ route: route("reply") });
    const th = await answerDue({ y: "key" });
    await yAnswers(w, th, "周六可以，几点合适？");
    expect(await errandOf(th.errandId)).toMatchObject({ state: "done", provisional: true });
    expect(await liveOf(th.x, th.s)).toEqual([{ step: "report", report: "final" }]);
    expect((await everOf(th.x, th.s)).some((r) => r.step === "step")).toBe(false);
    expect((await db.query("select 1 from errand_owed where errand_id = $1 and side = 'initiator' and kind = 'step'", [th.errandId])).rowCount).toBe(0);
  });

  it("an unsure route, and one that consults Y's owner: settled provisionally too — nothing waits on a step X cannot take", async () => {
    for (const r of [route("unsure_low"), route("reply", true)]) {
      const w = world({ route: r });
      const th = await answerDue({ y: "key" });
      await yAnswers(w, th, "我先问问我主人，周六还是周日？");
      expect(await errandOf(th.errandId)).toMatchObject({ state: "done", provisional: true });
      expect(await liveOf(th.x, th.s)).toEqual([{ step: "report", report: "final" }]);
    }
  });

  it("route `done`: settled as done, not provisionally (the route's own outcome stands); X's final owed", async () => {
    const w = world({ route: route("done") });
    const th = await answerDue({ y: "key" });
    await yAnswers(w, th, "好的，那就周六中午，到时见。");
    expect(await errandOf(th.errandId)).toMatchObject({ state: "done", provisional: false });
    expect(await liveOf(th.x, th.s)).toEqual([{ step: "report", report: "final" }]);
  });

  it("an in-site X is unchanged: route `reply` queues its step, the thread open", async () => {
    const w = world({ route: route("reply") });
    const th = await answerDue({ x: "in-site", y: "key" });
    await yAnswers(w, th, "周六可以，几点合适？");
    expect(await errandOf(th.errandId)).toMatchObject({ state: "open", next_side: "initiator" });
    expect(await liveOf(th.x, th.s)).toEqual([{ step: "step", report: null }]);
  });

  it("X's final is the ONE run its computer is offered for the thread — on its login, by its owner's errand", async () => {
    const w = world({ route: route("reply") });
    const th = await answerDue({ y: "key" });
    await yAnswers(w, th, "周六可以，几点合适？");
    const sock = await socketOf(th.cx!);
    w.hub.attach(sock);
    await w.hub.ready(sock);
    await w.hub.offerQueued(th.cx!);
    const offers = sock.frames.filter((f) => f.type === "run.offer");
    const runs = await everOf(th.x, th.s);
    expect(offers.map((f) => runs.find((r) => r.id === f.runId)?.report)).toEqual(["final"]);
    expect(offers[0]).toMatchObject({ billing: "subscription" });
  });
});

describe("the other owner's words in the open thread (D5): they owe X no step — the side that must act cannot, so the thread settles", () => {
  /** `who` writes in S as the send does: the message under S's row and both Agents', then `ownerInThread`. */
  const writes = (w: World, th: Thread, who: Actor, text: string) =>
    db.tx(async (t) => {
      await lockConversation(t, th.s);
      await lockAgentsOf(t, th.s);
      const seq = Number((await insertMessage(t, th.s, who.id, "text", { text }, null)).seq);
      return ownerInThread(t, th.s, who.id, seq, w.config, LIFT20);
    });

  it("B writes while Y's answer is due: the thread settles provisionally, Y's obsolete answer is cancelled, and what is queued for X is its final — no step", async () => {
    const w = world();
    const th = await answerDue();
    const spoke = await writes(w, th, th.b, "我自己来说吧：周六中午可以。");
    expect(await errandOf(th.errandId)).toMatchObject({ state: "done", provisional: true });
    expect(spoke?.queued?.errand).toMatchObject({ step: "final" });
    expect(spoke?.cancelled.map((c) => c.run.id)).toEqual([th.answer]);
    expect(await liveOf(th.x, th.s)).toEqual([{ step: "report", report: "final" }]);
    expect((await everOf(th.x, th.s)).some((r) => r.step === "step")).toBe(false);
  });

  it("an in-site X is unchanged: B's words pass the turn to X, whose step is queued", async () => {
    const w = world();
    const th = await answerDue({ x: "in-site" });
    // (As the send's interjection would have: B's own Agent's queued answer is stopped by B's words before the thread is read.)
    await db.query("update agent_runs set status = 'cancelled', error = 'owner_spoke', finished_at = now() where id = $1", [th.answer]);
    const spoke = await writes(w, th, th.b, "我自己来说吧：周六中午可以。");
    expect(await errandOf(th.errandId)).toMatchObject({ state: "open", next_side: "initiator" });
    expect(spoke?.queued?.errand).toMatchObject({ step: "step" });
  });

  it("A's own words in the thread pass the turn to Y as ever; the thread settles at Y's next post, not before", async () => {
    const w = world();
    const th = await answerDue();
    await writes(w, th, th.a, "补充一下：最好是中午。");
    expect(await errandOf(th.errandId)).toMatchObject({ state: "open", next_side: "target" });
    expect(await liveOf(th.x, th.s)).toEqual([]);
    expect((await liveOf(th.y, th.s)).map((r) => r.step)).toEqual(["answer"]);
  });
});

describe("D6's lost-final line: a final of an external X lost for good never tells A of a summary that was not written", () => {
  /** The thread settled provisionally with X's final queued (as Y's answer settles it); the final's run. */
  async function finalDue(w: World, o: { x?: "subscription" | "in-site" } = {}): Promise<Thread & { final: string }> {
    const th = await answerDue(o);
    await say(th.s, th.y, "周六可以，几点合适？");
    await db.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [th.answer]);
    await db.query("update errands set target_turns = 1, target_fuse = 1, thread_seq = 2, next_side = 'initiator' where id = $1", [th.errandId]);
    const settled = await db.tx(async (t) => {
      await lockConversation(t, th.s);
      await lockAgentsOf(t, th.s);
      return settleAtPost(t, (await lockErrand(t, th.errandId))!, "provisional", w.config, LIFT20);
    });
    return { ...th, final: settled!.queued!.run.id };
  }

  it("never accepted, queued once more, never accepted again (its computer stayed off): A reads `unavailable_self`, never `provisional`; nothing more is queued", async () => {
    const w = world();
    const th = await finalDue(w);
    const ticket = (id: string) => ({ id, agentId: th.x, ownerId: th.a.id, conversationId: th.s });
    expect(await w.port.endExternalRun(ticket(th.final), OUTCOME_END.agent_offline, "queued")).toBe(true);
    // The engine's report rule: once more.
    const again = (await everOf(th.x, th.s)).filter((r) => r.report === "final" && r.status === "queued");
    expect(again).toHaveLength(1);
    expect(await linesTo(th.errandId, th.a.id)).not.toContain("unavailable_self");
    expect(await w.port.endExternalRun(ticket(again[0]!.id), OUTCOME_END.agent_offline, "queued")).toBe(true);
    // Lost for good: told, with the line that is true.
    expect(await liveOf(th.x, th.s)).toEqual([]);
    const lines = await linesTo(th.errandId, th.a.id);
    expect(lines).toContain("unavailable_self");
    expect(lines).not.toContain("provisional");
    expect((await db.query("select 1 from errand_owed where errand_id = $1 and side = 'initiator' and kind = 'final' and refused_at is not null", [th.errandId])).rowCount).toBe(1);
  });
});
