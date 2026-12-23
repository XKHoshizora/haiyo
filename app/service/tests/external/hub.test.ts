import pg from "pg";
import { describe, expect, it } from "vitest";
import { writeAsks, type Ask } from "../../src/agents/external/authority.ts";
import { ExternalHub, type Session } from "../../src/agents/external/hub.ts";
import { standingSql, type Product } from "../../src/agents/external/kind.ts";
import { profileOf } from "../../src/agents/external/profile.ts";
import { sweepExternal } from "../../src/agents/external/sweep.ts";
import { createWaitingSeam } from "../../src/agents/external/waiting.ts";
import { createAgentPort, type DbAgentPort } from "../../src/agents/port-impl.ts";
import type { RunTicket } from "../../src/agents/runtime/port.ts";
import type { Config } from "../../src/config.ts";
import type { Db } from "../../src/db.ts";
import { errandsNotBuilt, type ErrandsDeps } from "../../src/errands/seams.ts";
import { setExternalWire } from "../../src/messages/principals.ts";
import { hermetic } from "../errands-b-config.ts";
import { api, group, signUp, type Actor } from "../helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { testDatabaseUrl } from "../helpers/env.ts";
import { seedErrand } from "../helpers/errands.ts";
import { useApp } from "../helpers/harness.ts";
import { WordsClient } from "../../src/words/door.ts";

/**
 * External Agents, task S2: THE HUB (agents/external/hub.ts) on real rows — an external Agent's queued run offered on its connection's
 * socket (prepared and admitted by the port, the fence written in the admission's transaction), accepted, heartbeated, answered or failed;
 * every frame fenced by the run's offer, the connection's live generation and its CURRENT socket. Frames are what the socket is sent.
 */
const { app, db } = useApp({ ...hermetic(SITE_ENV, { social: { enabled: true } }), agentWorker: false });
const errands: ErrandsDeps = { ...errandsNotBuilt, acceptOpening: async () => "held", afterCommit: () => {} };
const quiet = { info: () => {}, warn: () => {}, error: () => {} };

function world(o: { db?: Db; changed?: (ownerId: string, agentId: string) => void } = {}): { hub: ExternalHub; port: DbAgentPort; seam: ReturnType<typeof createWaitingSeam> } {
  const pool = o.db ?? app.deps.db;
  const seam = createWaitingSeam(standingSql, { push: { waitingLeft: () => {} }, log: quiet as never, db: pool });
  const config = {
    ...app.deps.config,
    errands: { ...app.deps.config.errands, enabled: true },
    social: { ...app.deps.config.social, enabled: true },
    external: seam,
  } as Config & { external: typeof seam };
  const { conversations, reads } = app.deps;
  const port = createAgentPort({ db: pool, config, blobs: app.deps.blobs, realtime: app.realtime, conversations, reads, log: quiet, errands });
  return { port, seam, hub: new ExternalHub({ db: pool, config, port, log: quiet, ...(o.changed === undefined ? {} : { changed: o.changed }) }) };
}

let n = 0;
const person = (): Promise<Actor> => signUp(app, `exhb${++n}x${Math.floor(Math.random() * 1e6)}`);

/** A socket as the hub sees it: every frame it is sent, and how it was closed. */
interface Fake extends Session {
  frames: Array<Record<string, any>>;
  closed: { code: number; reason: string } | null;
}
/** A newly authenticated socket of connection `c` (its `socket_seq` raised, as socket.ts's auth does). */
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
    closed: null,
    send: (f) => void s.frames.push(f),
    close: (code, reason) => void (s.closed = { code, reason }),
  };
  return s;
}

/** An owner, their external Agent on a paired computer, and a queued run answering the owner's message in its own conversation. */
async function ownRun(product: Product = "claude_code"): Promise<{ owner: Actor; run: RunTicket; connection: string; own: string }> {
  const owner = await person();
  const made = (await mustCreateAgent(app, owner)) as { id: string; conversationId: string };
  await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [made.id]);
  const c = await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key) values ($1, 'connector', 'laptop', 'pk') returning id", [owner.id]);
  await db.query("insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form) values ($1, $2, $3, 'local', 'cli', 'key', 'key', 'full')", [
    made.id,
    c.rows[0]!.id,
    product,
  ]);
  const said = await db.query<{ seq: string }>(
    `with c as (update conversations set seq = seq + 1 where id = $1 returning seq)
     insert into messages (conversation_id, seq, sender_id, kind, body) select $1, c.seq, $2, 'text', '{"text":"OWNER-ASKS 帮我看看"}'::jsonb from c returning seq::text as seq`,
    [made.conversationId, owner.id],
  );
  const seq = Number(said.rows[0]!.seq);
  const { rows } = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, caller_id, call_seqs, covers_seq, triggered_by)
     values ('reply', $1, $2, $3, 'queued', 'own', $3, array[$4::bigint], $4, 'human') returning id`,
    [made.conversationId, made.id, owner.id, seq],
  );
  const id = rows[0]!.id;
  const asks: Ask[] = [{ seq, rev: null, kind: "owner_message", authorisedBy: owner.id, caller: { id: owner.id, lane: "own" }, via: "human", errand: null }];
  await db.tx((t) => writeAsks(t, id, asks, "new"));
  return { owner, run: { id, agentId: made.id, ownerId: owner.id, conversationId: made.conversationId }, connection: c.rows[0]!.id, own: made.conversationId };
}

async function fresh<T extends Record<string, unknown>>(sql: string, params: unknown[]): Promise<T[]> {
  const c = new WordsClient({ connectionString: testDatabaseUrl() });
  await c.connect();
  try {
    return (await c.query(sql, params) as pg.QueryResult<T>).rows;
  } finally {
    await c.end();
  }
}
type Row = {
  status: string;
  error: string | null;
  source: string | null;
  offer_id: string | null;
  attempt: number;
  offers: number;
  generation: string | null;
  socket_seq: string | null;
  outcome: string | null;
  deadline_after_s: number | null;
  lease_s: number | null;
};
const rowOf = async (id: string): Promise<Row> =>
  (
    await fresh<Row>(
      `select status, error, source, offer_id::text as offer_id, attempt, offers, generation::text as generation, socket_seq::text as socket_seq,
              outcome_at_deadline as outcome,
              round(extract(epoch from deadline_at - coalesce(accepted_at, created_at)))::int as deadline_after_s,
              round(extract(epoch from lease_until - clock_timestamp()))::int as lease_s
         from agent_runs where id = $1`,
      [id],
    )
  )[0]!;
const offerIn = (s: Fake) => s.frames.find((f) => f.type === "run.offer")!;

describe("the offer", () => {
  it("ready: the socket is told its fence and its Agent, and the queued run is offered ONCE — admitted, its deadline stamped (12 h, agent_offline), the fence written", async () => {
    const { hub } = world();
    const { run, connection } = await ownRun();
    const s = await socketOf(connection);
    hub.attach(s);
    await hub.ready(s);
    // (Connector-several-products §2) With the product its connection is bound to, which the connector checks against its own.
    expect(s.frames[0]).toEqual({ type: "ready", socketSeq: s.socketSeq, product: "claude_code", agents: [{ agentId: run.agentId, product: "claude_code" }] });
    const offer = offerIn(s);
    expect(offer).toMatchObject({ type: "run.offer", runId: run.id, attempt: 1, generation: 1 });
    expect(await rowOf(run.id)).toMatchObject({
      status: "queued",
      source: "external",
      offer_id: offer.offerId,
      attempt: 1,
      offers: 1,
      generation: "1",
      socket_seq: String(s.socketSeq),
      outcome: "agent_offline",
      deadline_after_s: 12 * 3600,
    });
    // Its offer holds (60 s): offered again by nothing.
    await hub.offerQueued(connection);
    expect(s.frames.filter((f) => f.type === "run.offer")).toHaveLength(1);
  });

  it("a socket no longer its connection's (a newer one authenticated since) is offered nothing, and nothing of the fence is written", async () => {
    const { hub } = world();
    const { run, connection } = await ownRun();
    const old = await socketOf(connection);
    await socketOf(connection);
    expect(await hub.offer(old, run, profileOf("claude_code"))).toBe(false);
    expect(old.frames).toEqual([]);
    expect(await rowOf(run.id)).toMatchObject({ status: "queued", offer_id: null, attempt: 0, offers: 0 });
  });

  it("a second socket of the same key replaces the first: closed 4409", async () => {
    const { hub } = world();
    const { connection } = await ownRun();
    const a = await socketOf(connection);
    const b = await socketOf(connection);
    hub.attach(a);
    hub.attach(b);
    expect(a.closed).toEqual({ code: 4409, reason: "replaced" });
    expect(b.closed).toBeNull();
    expect(hub.online(connection)).toBe(true);
    hub.detach(a);
    expect(hub.online(connection)).toBe(true);
    hub.detach(b);
    expect(hub.online(connection)).toBe(false);
  });
});

describe("one connection's failure stops nobody else's offers (security S4-2)", () => {
  /** Two owners' connections, each with a queued run, both attached — the first one's capabilities unreadable (a row written before the socket validated them). */
  async function twoOwners(hub: ExternalHub) {
    const bad = await ownRun();
    const good = await ownRun();
    await db.query(`update external_connections set capabilities = '{"slots": "x"}'::jsonb where id = $1`, [bad.connection]);
    const a = await socketOf(bad.connection);
    const b = await socketOf(good.connection);
    hub.attach(a);
    hub.attach(b);
    return { a, b, good };
  }

  it("a wake pass: the connection whose offer throws is passed over, the others are offered", async () => {
    const { hub } = world();
    const { b, good } = await twoOwners(hub);
    hub.wake();
    await hub.idle();
    expect(offerIn(b)).toMatchObject({ type: "run.offer", runId: good.run.id });
  });

  it("a sweep: the same, and the sweep itself still ends", async () => {
    const { hub } = world();
    const { b, good } = await twoOwners(hub);
    await expect(hub.sweep()).resolves.toBeTypeOf("number");
    expect(offerIn(b)).toMatchObject({ type: "run.offer", runId: good.run.id });
  });
});

describe("acceptance, heartbeats and the fences", () => {
  it("run.accept on the offer's socket: running, its lease (45 s) and reply time (300 s, agent_no_answer) stored, run.accepted sent; accepted again: stale", async () => {
    const { hub } = world();
    const { run, connection } = await ownRun();
    const s = await socketOf(connection);
    hub.attach(s);
    await hub.ready(s);
    const { offerId } = offerIn(s);
    await hub.accept(s, { offerId, runId: run.id, attempt: 1 });
    expect(s.frames.at(-1)).toMatchObject({ type: "run.accepted", offerId });
    const row = await rowOf(run.id);
    expect(row).toMatchObject({ status: "running", outcome: "agent_no_answer", deadline_after_s: 300 });
    expect(row.lease_s).toBeGreaterThan(40);
    expect(row.lease_s).toBeLessThanOrEqual(45);
    await hub.accept(s, { offerId });
    expect(s.frames.at(-1)).toEqual({ type: "run.stale", offerId });
  });

  it("the fences: another offer id, another attempt, an older socket of the key — each stale, the run left queued", async () => {
    const { hub } = world();
    const { run, connection } = await ownRun();
    const s = await socketOf(connection);
    hub.attach(s);
    await hub.ready(s);
    const { offerId } = offerIn(s);
    await hub.accept(s, { offerId: "00000000-0000-4000-8000-000000000000" });
    await hub.accept(s, { offerId, attempt: 2 });
    const newer = await socketOf(connection);
    await hub.accept(s, { offerId });
    expect(s.frames.filter((f) => f.type === "run.stale")).toHaveLength(3);
    expect(await rowOf(run.id)).toMatchObject({ status: "queued" });
    // The connection's current socket may accept it (the offer was made at its generation), and accept records the accepting socket.
    await hub.accept(newer, { offerId });
    expect(newer.frames.at(-1)).toMatchObject({ type: "run.accepted", offerId });
    expect((await rowOf(run.id)).socket_seq).toBe(String(newer.socketSeq));
  });

  it("a heartbeat renews the lease and MOVES the run to the socket that sent it (a reconnect); the older socket's heartbeat is then stale", async () => {
    const { hub } = world();
    const { run, connection } = await ownRun();
    const s = await socketOf(connection);
    hub.attach(s);
    await hub.ready(s);
    const { offerId } = offerIn(s);
    await hub.accept(s, { offerId });
    const again = await socketOf(connection);
    hub.attach(again);
    await hub.heartbeat(again, [{ offerId }]);
    expect(again.frames.at(-1)).toMatchObject({ type: "heartbeat.ack", stale: [] });
    expect(again.frames.at(-1)!.runs).toHaveLength(1);
    expect((await rowOf(run.id)).socket_seq).toBe(String(again.socketSeq));
    await hub.heartbeat(s, [{ offerId }]);
    expect(s.frames.at(-1)).toEqual({ type: "heartbeat.ack", runs: [], stale: [offerId] });
  });
});

describe("停用账号 (B34 review B1): an external Agent does no more work for a disabled owner", () => {
  const disable = (id: string) => db.query("update principals set disabled_at = now() where id = $1", [id]);

  it("a queued run is offered nothing: refused at its admission and ended as an ended access", async () => {
    const { hub } = world();
    const { owner, run, connection } = await ownRun();
    await disable(owner.id);
    const s = await socketOf(connection);
    hub.attach(s);
    await hub.ready(s);
    expect(s.frames.filter((f) => f.type === "run.offer")).toEqual([]);
    expect(await rowOf(run.id)).toMatchObject({ status: "cancelled", source: null });
  });

  it("an offer admitted before the disable, offered again once its offer ran out, is refused at its admission too", async () => {
    const { hub } = world();
    const { owner, run, connection } = await ownRun();
    const s = await socketOf(connection);
    hub.attach(s);
    await hub.ready(s);
    expect(offerIn(s)).toBeDefined();
    await disable(owner.id);
    await db.query("update agent_runs set offered_at = now() - interval '2 minutes' where id = $1", [run.id]);
    await hub.offerQueued(connection);
    expect(s.frames.filter((f) => f.type === "run.offer")).toHaveLength(1);
    expect((await rowOf(run.id)).status).toBe("cancelled");
  });

  it("an offer made before the disable cannot be accepted after it; a run accepted before it renews no lease", async () => {
    const { hub } = world();
    const offered = await ownRun();
    const s = await socketOf(offered.connection);
    hub.attach(s);
    await hub.ready(s);
    const { offerId } = offerIn(s);
    await disable(offered.owner.id);
    await hub.accept(s, { offerId });
    expect(s.frames.at(-1)).toEqual({ type: "run.stale", offerId });
    expect((await rowOf(offered.run.id)).status).toBe("queued");

    const accepted = await ownRun();
    const t = await socketOf(accepted.connection);
    hub.attach(t);
    await hub.ready(t);
    const second = offerIn(t).offerId;
    await hub.accept(t, { offerId: second });
    expect(t.frames.at(-1)).toMatchObject({ type: "run.accepted" });
    await disable(accepted.owner.id);
    await hub.heartbeat(t, [{ offerId: second }]);
    expect(t.frames.at(-1)).toEqual({ type: "heartbeat.ack", runs: [], stale: [second] });
  });

  it("disableOwner (after the disable commits): each running run's product told run.cancel {revoked} and the run ended; every socket of the owner's here closed 1013 — the client keeps its key", async () => {
    const { hub } = world();
    const { owner, run, connection } = await ownRun();
    const s = await socketOf(connection);
    hub.attach(s);
    await hub.ready(s);
    const { offerId } = offerIn(s);
    await hub.accept(s, { offerId });
    // Another owner's socket here is left alone.
    const other = await ownRun();
    const o = await socketOf(other.connection);
    hub.attach(o);
    await disable(owner.id);
    await db.query("update agent_runs set interrupted = 'access_ended' where id = $1", [run.id]);
    await hub.disableOwner(owner.id);
    await eventually(() => s.frames.some((f) => f.type === "run.cancel"));
    expect(s.frames.find((f) => f.type === "run.cancel")).toEqual({ type: "run.cancel", offerId, reason: "revoked" });
    // (An ended access in its owner's own conversation ends quietly, as in-site: port-impl.ts `interruptionEnd`.)
    expect(await rowOf(run.id)).toMatchObject({ status: "cancelled", error: null });
    expect(s.closed).toEqual({ code: 1013, reason: "account_disabled" });
    expect(hub.online(connection)).toBe(false);
    expect(o.closed).toBeNull();
    expect(hub.online(other.connection)).toBe(true);
  });
});

describe("the answer", () => {
  it("run.result: posted as the Agent's message, the run done, run.done sent; a second result is stale and posts nothing", async () => {
    const { hub } = world();
    const { run, connection, own } = await ownRun();
    const s = await socketOf(connection);
    hub.attach(s);
    await hub.ready(s);
    const { offerId } = offerIn(s);
    await hub.accept(s, { offerId });
    await hub.result(s, { offerId }, "AGENT-ANSWER 看过了");
    expect(s.frames.at(-1)).toEqual({ type: "run.done", offerId, outcome: "posted" });
    expect(await rowOf(run.id)).toMatchObject({ status: "done", error: null });
    const said = () => fresh<{ text: string }>("select body ->> 'text' as text from messages where conversation_id = $1 and sender_id = $2", [own, run.agentId]);
    expect(await said()).toEqual([{ text: "AGENT-ANSWER 看过了" }]);
    await hub.result(s, { offerId }, "AGENT-ANSWER-AGAIN");
    expect(s.frames.at(-1)).toEqual({ type: "run.stale", offerId });
    expect(await said()).toHaveLength(1);
  });

  it("run.result from a socket that is no longer the connection's: stale, nothing posted, the run still running", async () => {
    const { hub } = world();
    const { run, connection, own } = await ownRun();
    const s = await socketOf(connection);
    hub.attach(s);
    await hub.ready(s);
    const { offerId } = offerIn(s);
    await hub.accept(s, { offerId });
    await socketOf(connection);
    await hub.result(s, { offerId }, "FROM-AN-OLD-SOCKET");
    expect(s.frames.at(-1)).toEqual({ type: "run.stale", offerId });
    expect((await fresh("select 1 from messages where conversation_id = $1 and sender_id = $2", [own, run.agentId])).length).toBe(0);
    expect(await rowOf(run.id)).toMatchObject({ status: "running" });
  });

  it("run.failed: the run fails agent_error (its owner's 重试), run.done {failed}", async () => {
    const { hub } = world();
    const { run, connection } = await ownRun();
    const s = await socketOf(connection);
    hub.attach(s);
    await hub.ready(s);
    const { offerId } = offerIn(s);
    await hub.accept(s, { offerId });
    await hub.failed(s, { offerId });
    expect(s.frames.at(-1)).toEqual({ type: "run.done", offerId, outcome: "failed" });
    expect(await rowOf(run.id)).toMatchObject({ status: "failed", error: "agent_error" });
  });

  it("an empty run.result — no text, or white space alone — from any connector (one from before `empty_answer` included) is settled as the product's failure: failed agent_error, run.done {failed}, nothing posted, never read as a result; the owner who asked is shown the failure (found live 2026-12-11)", async () => {
    for (const text of ["", " \n\t　"]) {
      const { hub } = world();
      const { owner, run, connection, own } = await ownRun();
      await db.query("update external_connections set check_failed = 'self_check_failed' where id = $1", [connection]);
      const s = await socketOf(connection);
      hub.attach(s);
      await hub.ready(s);
      const { offerId } = offerIn(s);
      await hub.accept(s, { offerId });
      await hub.result(s, { offerId }, text, false, { seen: "subscription" });
      expect(s.frames.at(-1)).toEqual({ type: "run.done", offerId, outcome: "failed" });
      expect(await rowOf(run.id)).toMatchObject({ status: "failed", error: "agent_error" });
      expect(await fresh("select 1 from messages where conversation_id = $1 and sender_id = $2", [own, run.agentId])).toHaveLength(0);
      // Not a result: a failed check kept for the owner is not cleared by it (only an answer clears it).
      expect((await fresh<{ check_failed: string | null }>("select check_failed from external_connections where id = $1", [connection]))[0]!.check_failed).toBe("self_check_failed");
      // The owner, who asked, is shown the reply failed (the web words it as any external failure: agent_error).
      expect((await api(app, owner, "GET", `/api/conversations/${own}/run`)).json.run).toMatchObject({ id: run.id, status: "failed", error: "agent_error" });
    }
  });

  it("…and in a group: the run fails agent_error, nothing is posted there; the owner who asked sees the failure, the group's other members that it could not reply", async () => {
    const { hub } = world();
    const { owner, mia, run, connection, g } = await groupRun();
    const s = await socketOf(connection);
    hub.attach(s);
    await hub.ready(s);
    const { offerId } = offerIn(s);
    await hub.accept(s, { offerId });
    await hub.result(s, { offerId }, "   ", false, { costUsd: 0 });
    expect(s.frames.at(-1)).toEqual({ type: "run.done", offerId, outcome: "failed" });
    expect(await rowOf(run.id)).toMatchObject({ status: "failed", error: "agent_error" });
    expect(await fresh("select 1 from messages where conversation_id = $1 and sender_id = $2", [g, run.agentId])).toHaveLength(0);
    expect((await api(app, owner, "GET", `/api/conversations/${g}/runs`)).json.runs).toEqual([
      { agentId: run.agentId, state: "unavailable", run: expect.objectContaining({ id: run.id, status: "failed", error: "agent_error" }) },
    ]);
    expect((await api(app, mia, "GET", `/api/conversations/${g}/runs`)).json.runs).toEqual([{ agentId: run.agentId, state: "unavailable" }]);
  });
});

/** An owner's external Agent in a group of the owner's with mia and one more, and a queued run answering the owner's message to it there. */
async function groupRun(): Promise<{ owner: Actor; mia: Actor; run: RunTicket; connection: string; g: string }> {
  const owner = await person();
  const mia = await person();
  const g = await group(app, owner, "外接的群", [mia, await person()]);
  const made = (await mustCreateAgent(app, owner)) as { id: string };
  expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: made.id })).status).toBe(201);
  await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [made.id]);
  const c = await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key, product) values ($1, 'connector', 'laptop', 'pk', 'codex') returning id", [owner.id]);
  await db.query("insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form) values ($1, $2, 'codex', 'local', 'cli', 'subscription', 'subscription', 'full')", [
    made.id,
    c.rows[0]!.id,
  ]);
  const sent = await api(app, owner, "POST", `/api/conversations/${g}/messages`, { text: "OWNER-ASKS 帮我看看这段", clientTxn: `exhb-g-${++n}` });
  const seq = sent.json.message.seq as number;
  const { rows } = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, caller_id, call_seqs, covers_seq, triggered_by, producer)
     values ('reply', $1, $2, $3, 'queued', 'own', $3, array[$4::bigint], $4, 'human', 'external') returning id`,
    [g, made.id, owner.id, seq],
  );
  const asks: Ask[] = [{ seq, rev: null, kind: "owner_message", authorisedBy: owner.id, caller: { id: owner.id, lane: "own" }, via: "human", errand: null }];
  await db.tx((t) => writeAsks(t, rows[0]!.id, asks, "new"));
  return { owner, mia, run: { id: rows[0]!.id, agentId: made.id, ownerId: owner.id, conversationId: g }, connection: c.rows[0]!.id, g };
}

/** A second external Agent of `owner` on connection `connection`, with a queued run answering a message of the owner in its own conversation. */
async function secondAgent(owner: Actor, connection: string): Promise<RunTicket> {
  const made = (await mustCreateAgent(app, owner)) as { id: string; conversationId: string };
  await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [made.id]);
  await db.query("insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form) values ($1, $2, 'claude_code', 'local', 'cli', 'key', 'key', 'full')", [
    made.id,
    connection,
  ]);
  const said = await db.query<{ seq: string }>(
    `with c as (update conversations set seq = seq + 1 where id = $1 returning seq)
     insert into messages (conversation_id, seq, sender_id, kind, body) select $1, c.seq, $2, 'text', '{"text":"OWNER-ASKS-B"}'::jsonb from c returning seq::text as seq`,
    [made.conversationId, owner.id],
  );
  const seq = Number(said.rows[0]!.seq);
  const { rows } = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, caller_id, call_seqs, covers_seq, triggered_by)
     values ('reply', $1, $2, $3, 'queued', 'own', $3, array[$4::bigint], $4, 'human') returning id`,
    [made.conversationId, made.id, owner.id, seq],
  );
  const asks: Ask[] = [{ seq, rev: null, kind: "owner_message", authorisedBy: owner.id, caller: { id: owner.id, lane: "own" }, via: "human", errand: null }];
  await db.tx((t) => writeAsks(t, rows[0]!.id, asks, "new"));
  return { id: rows[0]!.id, agentId: made.id, ownerId: owner.id, conversationId: made.conversationId };
}

/** `pred` true within a few seconds (the hub's cancel reads the run outside the caller's await). */
async function eventually(pred: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !pred(); i++) await new Promise((r) => setTimeout(r, 10));
  expect(pred()).toBe(true);
}

describe("the hub's control (wiring H1): revoke, cancel's reasons, ready's Agents", () => {
  it("revoke(connection): the socket closed 4401, its running run told run.cancel {revoked}, the connection offline at once; nothing ends the run (its caller does)", async () => {
    const { hub } = world();
    const { run, connection } = await ownRun();
    const s = await socketOf(connection);
    hub.attach(s);
    await hub.ready(s);
    const { offerId } = offerIn(s);
    await hub.accept(s, { offerId });
    await hub.revoke(connection);
    expect(s.closed).toEqual({ code: 4401, reason: "revoked" });
    expect(s.frames).toContainEqual({ type: "run.cancel", offerId, reason: "revoked" });
    expect(hub.online(connection)).toBe(false);
    expect(hub.online(run.agentId)).toBe(false);
    expect(await rowOf(run.id)).toMatchObject({ status: "running" });
  });

  it("revoke(connection, {agentId}) on a connection serving another Agent: only that Agent's running run is cancelled and it is detached — not online, its runs offered no more; the socket stays", async () => {
    const { hub } = world();
    const { owner, run, connection } = await ownRun();
    const b = await secondAgent(owner, connection);
    await db.query("update external_connections set capabilities = '{\"slots\": 4}'::jsonb where id = $1", [connection]);
    const s = await socketOf(connection);
    hub.attach(s);
    await hub.ready(s);
    const offers = s.frames.filter((f) => f.type === "run.offer");
    expect(offers.map((f) => f.runId).sort()).toEqual([run.id, b.id].sort());
    const mine = offers.find((f) => f.runId === run.id)!;
    const theirs = offers.find((f) => f.runId === b.id)!;
    await hub.accept(s, { offerId: mine.offerId });
    await hub.accept(s, { offerId: theirs.offerId });
    await hub.revoke(connection, { agentId: run.agentId });
    expect(s.closed).toBeNull();
    expect(s.frames.filter((f) => f.type === "run.cancel")).toEqual([{ type: "run.cancel", offerId: mine.offerId, reason: "revoked" }]);
    expect(hub.online(connection)).toBe(true);
    expect(hub.online(run.agentId)).toBe(false);
    expect(hub.online(b.agentId)).toBe(true);
    // A new queued run of the detached Agent is not offered on this socket.
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where id = $1", [run.id]);
    const again = await secondRunOf(owner, run);
    await hub.offerQueued(connection);
    expect(s.frames.some((f) => f.type === "run.offer" && f.runId === again)).toBe(false);
  });

  it("revoke(connection, {agentId}) of the connection's only Agent revokes the connection: closed 4401", async () => {
    const { hub } = world();
    const { run, connection } = await ownRun();
    const s = await socketOf(connection);
    hub.attach(s);
    await hub.ready(s);
    await hub.revoke(connection, { agentId: run.agentId });
    expect(s.closed).toEqual({ code: 4401, reason: "revoked" });
    expect(hub.online(connection)).toBe(false);
  });

  it("cancel {interjection}: the product holding the run is told run.cancel with that reason", async () => {
    const { hub } = world();
    const { run, connection } = await ownRun();
    const s = await socketOf(connection);
    hub.attach(s);
    await hub.ready(s);
    const { offerId } = offerIn(s);
    await hub.accept(s, { offerId });
    hub.cancel(run.id, "interjection");
    await eventually(() => s.frames.some((f) => f.type === "run.cancel"));
    expect(s.frames.at(-1)).toEqual({ type: "run.cancel", offerId, reason: "interjection" });
  });

  it("ready lists only live, unpaused Agents: a paused one and a deleted one are not listed", async () => {
    const { hub } = world();
    const { owner, run, connection } = await ownRun();
    const paused = await secondAgent(owner, connection);
    const deleted = await secondAgent(owner, connection);
    await db.query("update agents set paused = true where principal_id = $1", [paused.agentId]);
    await db.query("update agents set deleted_at = now() where principal_id = $1", [deleted.agentId]);
    const s = await socketOf(connection);
    hub.attach(s);
    await hub.ready(s);
    expect(s.frames[0]).toEqual({ type: "ready", socketSeq: s.socketSeq, product: "claude_code", agents: [{ agentId: run.agentId, product: "claude_code" }] });
  });
});

/** Another queued run of `run`'s Agent, answering a new message of its owner. */
async function secondRunOf(owner: Actor, run: RunTicket): Promise<string> {
  const said = await db.query<{ seq: string }>(
    `with c as (update conversations set seq = seq + 1 where id = $1 returning seq)
     insert into messages (conversation_id, seq, sender_id, kind, body) select $1, c.seq, $2, 'text', '{"text":"OWNER-ASKS-AGAIN"}'::jsonb from c returning seq::text as seq`,
    [run.conversationId, owner.id],
  );
  const seq = Number(said.rows[0]!.seq);
  const { rows } = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, caller_id, call_seqs, covers_seq, triggered_by)
     values ('reply', $1, $2, $3, 'queued', 'own', $3, array[$4::bigint], $4, 'human') returning id`,
    [run.conversationId, run.agentId, owner.id, seq],
  );
  const asks: Ask[] = [{ seq, rev: null, kind: "owner_message", authorisedBy: owner.id, caller: { id: owner.id, lane: "own" }, via: "human", errand: null }];
  await db.tx((t) => writeAsks(t, rows[0]!.id, asks, "new"));
  return rows[0]!.id;
}

describe("F2: a never-stamped overdue run is not offered", () => {
  it("queued 13 h ago and never seen: the offer stamps its deadline in the past and offers nothing — no frame, no fence written; the sweep then ends it agent_offline", async () => {
    const { hub } = world();
    const { run, connection } = await ownRun();
    await db.query("update agent_runs set created_at = now() - interval '13 hours' where id = $1", [run.id]);
    const s = await socketOf(connection);
    hub.attach(s);
    expect(await hub.offer(s, run, profileOf("claude_code"))).toBe(false);
    expect(s.frames).toEqual([]);
    expect(await rowOf(run.id)).toMatchObject({ status: "queued", offer_id: null, attempt: 0, offers: 0 });
    await hub.sweep();
    expect(await rowOf(run.id)).toMatchObject({ status: "failed", error: "agent_offline" });
  });
});

describe("EI-5: a heartbeat moves a run only from the connection's current socket at its live generation", () => {
  it("a replacement in flight is waited for, and the replaced socket's heartbeat is then stale — the run stays on the socket it was on", async () => {
    const { hub } = world();
    const { run, connection } = await ownRun();
    const s1 = await socketOf(connection);
    hub.attach(s1);
    await hub.ready(s1);
    const { offerId } = offerIn(s1);
    await hub.accept(s1, { offerId });
    const other = new pg.Client({ connectionString: testDatabaseUrl() });
    await other.connect();
    try {
      await other.query("begin");
      await other.query("update external_connections set socket_seq = socket_seq + 1 where id = $1", [connection]);
      let done = false;
      const beating = hub.heartbeat(s1, [{ offerId }]).finally(() => {
        done = true;
      });
      await new Promise((r) => setTimeout(r, 300));
      expect(done).toBe(false);
      await other.query("commit");
      await beating;
    } finally {
      await other.end();
    }
    expect(s1.frames.at(-1)).toEqual({ type: "heartbeat.ack", runs: [], stale: [offerId] });
    expect(await rowOf(run.id)).toMatchObject({ status: "running", socket_seq: String(s1.socketSeq) });
  });

  it("after the connection's generation rose (paired again), even its current socket's heartbeat is stale and moves nothing", async () => {
    const { hub } = world();
    const { run, connection } = await ownRun();
    const s1 = await socketOf(connection);
    hub.attach(s1);
    await hub.ready(s1);
    const { offerId } = offerIn(s1);
    await hub.accept(s1, { offerId });
    await db.query("update external_connections set generation = generation + 1 where id = $1", [connection]);
    const s2 = await socketOf(connection);
    await hub.heartbeat(s2, [{ offerId }]);
    expect(s2.frames.at(-1)).toEqual({ type: "heartbeat.ack", runs: [], stale: [offerId] });
    expect(await rowOf(run.id)).toMatchObject({ status: "running", socket_seq: String(s1.socketSeq) });
  });
});

describe("EI-10: the run says who processed it", () => {
  it("acceptance writes the Agent's processor on the run; a later change of the Agent's is not the run's — the owner's `via` reads the run's", async () => {
    const { hub } = world();
    const { owner, run, connection, own } = await ownRun("opencode");
    await db.query("update external_agents set processor = 'OpenAI' where agent_id = $1", [run.agentId]);
    const s = await socketOf(connection);
    hub.attach(s);
    await hub.ready(s);
    const { offerId } = offerIn(s);
    await hub.accept(s, { offerId });
    const processorOf = async () => (await fresh<{ processor: string | null }>("select processor from agent_runs where id = $1", [run.id]))[0]!.processor;
    expect(await processorOf()).toBe("OpenAI");
    await hub.result(s, { offerId }, "AGENT-ANSWER");
    await db.query("update external_agents set processor = 'SomebodyElse' where agent_id = $1", [run.agentId]);
    expect(await processorOf()).toBe("OpenAI");
    setExternalWire({ online: () => false });
    try {
      const listed = await api<{ messages: Array<{ sender: { id: string } | string; senderId?: string; via?: { processor?: string } }> }>(app, owner, "GET", `/api/conversations/${own}/messages`);
      const vias = listed.json.messages.map((m) => m.via).filter((v) => v !== undefined);
      expect(vias).toEqual([expect.objectContaining({ source: "external", processor: "OpenAI" })]);
    } finally {
      setExternalWire(null);
    }
  });

  it("a processor unknown at acceptance stays unknown for that run (the company line's fallback), whatever the Agent's later reads", async () => {
    const { hub } = world();
    const { owner, run, connection, own } = await ownRun("opencode");
    const s = await socketOf(connection);
    hub.attach(s);
    await hub.ready(s);
    const { offerId } = offerIn(s);
    await hub.accept(s, { offerId });
    await hub.result(s, { offerId }, "AGENT-ANSWER");
    await db.query("update external_agents set processor = 'OpenAI' where agent_id = $1", [run.agentId]);
    setExternalWire({ online: () => false });
    try {
      const listed = await api<{ messages: Array<{ via?: { processor?: string } }> }>(app, owner, "GET", `/api/conversations/${own}/messages`);
      const vias = listed.json.messages.map((m) => m.via).filter((v) => v !== undefined);
      expect(vias).toEqual([expect.objectContaining({ source: "external", processor: "OpenCode 背后的公司和模型服务商" })]);
    } finally {
      setExternalWire(null);
    }
  });

  it("for claude_code, even an unread processor at acceptance reports Anthropic (connector launch env fixes the vendor)", async () => {
    const { hub } = world();
    const { owner, connection, own } = await ownRun("claude_code");
    const s = await socketOf(connection);
    hub.attach(s);
    await hub.ready(s);
    const { offerId } = offerIn(s);
    await hub.accept(s, { offerId });
    await hub.result(s, { offerId }, "AGENT-ANSWER");
    setExternalWire({ online: () => false });
    try {
      const listed = await api<{ messages: Array<{ via?: { processor?: string } }> }>(app, owner, "GET", `/api/conversations/${own}/messages`);
      const vias = listed.json.messages.map((m) => m.via).filter((v) => v !== undefined);
      expect(vias).toEqual([expect.objectContaining({ source: "external", processor: "Anthropic" })]);
    } finally {
      setExternalWire(null);
    }
  });
});

describe("fix round 1 (Critical): socket replacement races, heartbeat transfer, atomic report+end, and losing results", () => {
  it("a replacement socket CANNOT post or fail a running run BEFORE its heartbeat transfers the run to it; after heartbeat it can", async () => {
    const { hub } = world();
    const { run, connection, own } = await ownRun();
    const s1 = await socketOf(connection);
    hub.attach(s1);
    await hub.ready(s1);
    const { offerId } = offerIn(s1);
    await hub.accept(s1, { offerId });
    // s2 authenticates (raises xc.socket_seq) but has NOT sent a heartbeat yet.
    const s2 = await socketOf(connection);
    hub.attach(s2);
    await hub.result(s2, { offerId }, "BEFORE-HEARTBEAT");
    expect(s2.frames.at(-1)).toEqual({ type: "run.stale", offerId });
    await hub.failed(s2, { offerId });
    expect(s2.frames.at(-1)).toEqual({ type: "run.stale", offerId });
    expect((await fresh("select 1 from messages where conversation_id = $1 and sender_id = $2", [own, run.agentId])).length).toBe(0);
    expect(await rowOf(run.id)).toMatchObject({ status: "running", socket_seq: String(s1.socketSeq) });
    // Now s2 heartbeats -> transfers the run -> s2 can post its result.
    await hub.heartbeat(s2, [{ offerId }]);
    expect(s2.frames.at(-1)).toMatchObject({ type: "heartbeat.ack", stale: [] });
    expect((await rowOf(run.id)).socket_seq).toBe(String(s2.socketSeq));
    await hub.result(s2, { offerId }, "AFTER-HEARTBEAT");
    expect(s2.frames.at(-1)).toEqual({ type: "run.done", offerId, outcome: "posted" });
    expect(await rowOf(run.id)).toMatchObject({ status: "done" });
    expect(await fresh<{ text: string }>("select body ->> 'text' as text from messages where conversation_id = $1 and sender_id = $2", [own, run.agentId])).toEqual([
      { text: "AFTER-HEARTBEAT" },
    ]);
  });

  it("socket replacement in flight on a second connection blocks accept and turns the old socket's accept stale", async () => {
    const { hub } = world();
    const { run, connection } = await ownRun();
    const s1 = await socketOf(connection);
    hub.attach(s1);
    await hub.ready(s1);
    const { offerId } = offerIn(s1);
    const other = new pg.Client({ connectionString: testDatabaseUrl() });
    await other.connect();
    try {
      await other.query("begin");
      await other.query("update external_connections set socket_seq = socket_seq + 1 where id = $1", [connection]);
      let done = false;
      const accepting = hub.accept(s1, { offerId }).finally(() => {
        done = true;
      });
      await new Promise((r) => setTimeout(r, 300));
      expect(done).toBe(false);
      await other.query("commit");
      await accepting;
    } finally {
      await other.end();
    }
    expect(s1.frames.at(-1)).toEqual({ type: "run.stale", offerId });
    expect(await rowOf(run.id)).toMatchObject({ status: "queued" });
  });

  it("socket replacement in flight on a second connection blocks run.result and prevents stale posting", async () => {
    const { hub } = world();
    const { run, connection, own } = await ownRun();
    const s1 = await socketOf(connection);
    hub.attach(s1);
    await hub.ready(s1);
    const { offerId } = offerIn(s1);
    await hub.accept(s1, { offerId });
    const other = new pg.Client({ connectionString: testDatabaseUrl() });
    await other.connect();
    try {
      await other.query("begin");
      await other.query("update external_connections set socket_seq = socket_seq + 1 where id = $1", [connection]);
      let done = false;
      const posting = hub.result(s1, { offerId }, "STALE-DURING-REPLACEMENT").finally(() => {
        done = true;
      });
      await new Promise((r) => setTimeout(r, 300));
      expect(done).toBe(false);
      await other.query("commit");
      await posting;
    } finally {
      await other.end();
    }
    expect(s1.frames.at(-1)).toEqual({ type: "run.stale", offerId });
    expect((await fresh("select 1 from messages where conversation_id = $1 and sender_id = $2", [own, run.agentId])).length).toBe(0);
    expect(await rowOf(run.id)).toMatchObject({ status: "running" });
  });

  it("an external errand report commits its report row AND its run end atomically: a crash after the first transaction leaves it done, never agent_lost", async () => {
    const a = await person();
    const e = await seedErrand(app, { a, state: "open" });
    await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [e.x]);
    const c = await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key) values ($1, 'connector', 'laptop', 'pk') returning id", [a.id]);
    const connection = c.rows[0]!.id;
    await db.query("insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form) values ($1, $2, 'claude_code', 'local', 'cli', 'key', 'key', 'full')", [
      e.x,
      connection,
    ]);
    const s1 = await socketOf(connection);
    const offerId = "11111111-1111-4111-8111-111111111111";
    const { rows } = await db.query<{ id: string }>(
      `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, errand_id, errand_step, errand_report,
                               source, billing, admitted_at, offer_id, attempt, offers, generation, socket_seq, accepted_at, started_at, lease_until, deadline_at, outcome_at_deadline)
       values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', $4, 'report', 'final',
               'external', 'key', now(), $5, 1, 1, $6, $7, now(), now(), now() + interval '45 seconds', now() + interval '300 seconds', 'agent_no_answer')
       returning id`,
      [e.s, e.x, a.id, e.errand.id, offerId, s1.generation, s1.socketSeq],
    );
    const runId = rows[0]!.id;
    // Simulate a crash right after the FIRST transaction of hub.result commits: if report and end were separate txs, the end tx fails and the run stays running.
    const real = app.deps.db;
    let txs = 0;
    const crashing: Db = {
      pool: real.pool,
      query: real.query.bind(real) as Db["query"],
      close: () => real.close(),
      tx: (fn) => {
        txs += 1;
        if (txs > 1) return Promise.reject(new Error("process crashed after first tx"));
        return real.tx(fn);
      },
    };
    const { hub } = world({ db: crashing });
    await hub.result(s1, { offerId }, "REPORT-ATOMIC 周六下午可以").catch(() => null);
    expect((await fresh("select 1 from errand_reports where errand_id = $1", [e.errand.id])).length).toBe(1);
    expect(await rowOf(runId)).toMatchObject({ status: "done", error: null });
    // Even if the sweep runs after the lease window passes, the run is already done (never agent_lost).
    const { port, seam } = world();
    await sweepExternal(db, port, seam, { log: quiet });
    expect(await rowOf(runId)).toMatchObject({ status: "done", error: null });
  });

  it("a losing concurrent run.result gets run.stale — never two run.done frames", async () => {
    const { hub } = world();
    const { run, connection, own } = await ownRun();
    const s = await socketOf(connection);
    hub.attach(s);
    await hub.ready(s);
    const { offerId } = offerIn(s);
    await hub.accept(s, { offerId });
    await Promise.all([hub.result(s, { offerId }, "WINNER-TEXT"), hub.result(s, { offerId }, "LOSER-TEXT")]);
    const done = s.frames.filter((f) => f.type === "run.done");
    const stale = s.frames.filter((f) => f.type === "run.stale");
    expect(done).toHaveLength(1);
    expect(stale).toHaveLength(1);
    expect(await rowOf(run.id)).toMatchObject({ status: "done" });
    expect((await fresh("select 1 from messages where conversation_id = $1 and sender_id = $2", [own, run.agentId])).length).toBe(1);
  });

  it("a losing empty run.result racing with run.failed gets run.stale (never run.done)", async () => {
    const { hub } = world();
    const { run, connection } = await ownRun();
    const s = await socketOf(connection);
    hub.attach(s);
    await hub.ready(s);
    const { offerId } = offerIn(s);
    await hub.accept(s, { offerId });
    await Promise.all([hub.result(s, { offerId }, "   "), hub.failed(s, { offerId })]);
    const done = s.frames.filter((f) => f.type === "run.done");
    const stale = s.frames.filter((f) => f.type === "run.stale");
    expect(done).toHaveLength(1);
    expect(stale).toHaveLength(1);
    expect(await rowOf(run.id)).toMatchObject({ status: "failed", error: "agent_error" });
  });
});

describe("the connector's slots hold across passes offering at once (review #25)", () => {
  it("ready, a wake and the sweep each offering on one connection of 1 slot, two runs queued: ONE offer is made", async () => {
    const { hub } = world();
    const { owner, run, connection } = await ownRun();
    const b = await secondAgent(owner, connection);
    await db.query("update external_connections set capabilities = '{\"slots\": 1}'::jsonb where id = $1", [connection]);
    const s = await socketOf(connection);
    hub.attach(s);
    await Promise.all([hub.offerQueued(connection), hub.offerQueued(connection), hub.offerQueued(connection)]);
    expect(s.frames.filter((f) => f.type === "run.offer")).toHaveLength(1);
    const offered = await fresh<{ id: string }>("select id from agent_runs where id = any($1::uuid[]) and offer_id is not null", [[run.id, b.id]]);
    expect(offered).toHaveLength(1);
  });
});

describe("a failed self-check of the computer is kept for its owner until a check passes (review #31)", () => {
  const checkOf = async (c: string) => (await fresh<{ check_failed: string | null }>("select check_failed from external_connections where id = $1", [c]))[0]!.check_failed;
  /** A new run of `run`'s Agent offered and accepted on `s`: its offer. */
  async function acceptedOn(hub: ExternalHub, s: Fake, owner: Actor, run: RunTicket): Promise<string> {
    await db.query("update agent_runs set status = 'cancelled', finished_at = now() where agent_id = $1 and status in ('queued', 'running')", [run.agentId]);
    const id = await secondRunOf(owner, run);
    await hub.offerQueued(s.connectionId);
    const offer = s.frames.filter((f) => f.type === "run.offer" && f.runId === id).at(-1)!;
    await hub.accept(s, { offerId: offer.offerId });
    return offer.offerId;
  }

  it("run.failed {self_check_failed} keeps it on the connection with the run's end; another code (not on the allowlist) keeps nothing; a stale frame nothing", async () => {
    const { hub } = world();
    const { owner, run, connection } = await ownRun();
    const s = await socketOf(connection);
    hub.attach(s);
    await hub.ready(s);
    const first = offerIn(s).offerId;
    await hub.accept(s, { offerId: first });
    await hub.failed(s, { offerId: first }, "timeout");
    expect(await checkOf(connection)).toBeNull();
    const second = await acceptedOn(hub, s, owner, run);
    await hub.failed(s, { offerId: second }, "self_check_failed");
    expect(s.frames.at(-1)).toEqual({ type: "run.done", offerId: second, outcome: "failed" });
    expect(await checkOf(connection)).toBe("self_check_failed");
    // The run itself ends as any failure of the product does (重试 for the owner).
    expect(await fresh("select status, error from agent_runs where offer_id = $1", [second])).toEqual([{ status: "failed", error: "agent_error" }]);
    await db.query("update external_connections set check_failed = null where id = $1", [connection]);
    await hub.failed(s, { offerId: second }, "self_check_failed");
    expect(s.frames.at(-1)).toEqual({ type: "run.stale", offerId: second });
    expect(await checkOf(connection)).toBeNull();
  });

  it("cleared only by a check that passed — a result from the product (it answered after its check); never by a run.failed of another code", async () => {
    const { hub } = world();
    const { owner, run, connection } = await ownRun();
    const s = await socketOf(connection);
    hub.attach(s);
    await hub.ready(s);
    const first = offerIn(s).offerId;
    await hub.accept(s, { offerId: first });
    await hub.failed(s, { offerId: first }, "self_check_failed");
    const second = await acceptedOn(hub, s, owner, run);
    await hub.failed(s, { offerId: second }, "product_error");
    expect(await checkOf(connection)).toBe("self_check_failed");
    const third = await acceptedOn(hub, s, owner, run);
    await hub.result(s, { offerId: third }, "AGENT-ANSWER 好了");
    expect(s.frames.at(-1)).toEqual({ type: "run.done", offerId: third, outcome: "posted" });
    expect(await checkOf(connection)).toBeNull();
  });
});

/** The run's stored deadline put just behind the clock (the sweep has not come yet). */
const overdue = (id: string) => db.query("update agent_runs set deadline_at = clock_timestamp() - interval '1 second' where id = $1", [id]);

describe("the stored deadline holds inside the locked operations (review #26), as the run token's fence does", () => {
  it("a queued run past its deadline, its offer still holding: run.accept is stale and the run stays queued for the sweep's stored outcome", async () => {
    const { hub } = world();
    const { run, connection } = await ownRun();
    const s = await socketOf(connection);
    hub.attach(s);
    await hub.ready(s);
    const { offerId } = offerIn(s);
    await overdue(run.id);
    await hub.accept(s, { offerId });
    expect(s.frames.at(-1)).toEqual({ type: "run.stale", offerId });
    expect(await rowOf(run.id)).toMatchObject({ status: "queued", outcome: "agent_offline" });
  });

  it("an accepted run past its reply time, its lease still held: the heartbeat renews nothing, and neither run.result nor run.failed ends it — nothing posted", async () => {
    const { hub } = world();
    const { run, connection, own } = await ownRun();
    const s = await socketOf(connection);
    hub.attach(s);
    await hub.ready(s);
    const { offerId } = offerIn(s);
    await hub.accept(s, { offerId });
    await overdue(run.id);
    await hub.heartbeat(s, [{ offerId }]);
    expect(s.frames.at(-1)).toEqual({ type: "heartbeat.ack", runs: [], stale: [offerId] });
    await hub.result(s, { offerId }, "TOO-LATE 答案");
    expect(s.frames.at(-1)).toEqual({ type: "run.stale", offerId });
    await hub.failed(s, { offerId });
    expect(s.frames.at(-1)).toEqual({ type: "run.stale", offerId });
    expect((await fresh("select 1 from messages where conversation_id = $1 and sender_id = $2", [own, run.agentId])).length).toBe(0);
    expect(await rowOf(run.id)).toMatchObject({ status: "running" });
    // The sweep applies the stored outcome.
    await hub.sweep();
    expect(await rowOf(run.id)).toMatchObject({ status: "failed", error: "agent_no_answer" });
  });
});

describe("why a reply could not be made, for its owner", () => {
  it("a failure with a next step of its own keeps it; any other word of a connector — one newer than this site — is the plain failure", async () => {
    for (const [code, error] of [
      ["not_logged_in", "agent_signed_out"],
      ["limit_reached", "agent_used_up"],
      ["product_missing", "agent_config"],
      ["product_error", "agent_error"],
      ["a_word_of_tomorrow", "agent_error"],
    ] as const) {
      const { hub } = world();
      const { owner, run, connection, own } = await ownRun();
      const s = await socketOf(connection);
      hub.attach(s);
      await hub.ready(s);
      const { offerId } = offerIn(s);
      await hub.accept(s, { offerId });
      await hub.failed(s, { offerId }, code);
      expect([code, await rowOf(run.id)]).toEqual([code, expect.objectContaining({ status: "failed", error })]);
      // Its owner may ask again once it is put right.
      expect((await api<{ run: unknown }>(app, owner, "GET", `/api/conversations/${own}/run`)).json.run).toMatchObject({ id: run.id, error });
    }
  });
});

describe("who is online, and who is told", () => {
  it("an Agent paused as its computer connects is not listed to the computer, and is online the moment it is asked about once resumed — no reconnect", async () => {
    const { hub } = world();
    const { run, connection } = await ownRun();
    await db.query("update agents set paused = true where principal_id = $1", [run.agentId]);
    const s = await socketOf(connection);
    hub.attach(s);
    await hub.ready(s);
    expect(s.frames.find((f) => f.type === "ready")!.agents).toEqual([]);
    await db.query("update agents set paused = false where principal_id = $1", [run.agentId]);
    expect(hub.online(run.agentId)).toBe(true);
    hub.detach(s);
    expect(hub.online(run.agentId)).toBe(false);
  });

  it("the owner is told once when the computer comes and once when it goes; a window that takes the connection over is no going", async () => {
    const told: string[][] = [];
    const { hub } = world({ changed: (...a) => void told.push(a) });
    const { owner, run, connection } = await ownRun();
    const first = await socketOf(connection);
    hub.attach(first);
    await hub.ready(first);
    expect(told).toEqual([[owner.id, run.agentId]]);
    const second = await socketOf(connection);
    hub.attach(second);
    // (The old socket's close arrives after the new one took over: nothing went.)
    hub.detach(first);
    expect(told).toHaveLength(1);
    await hub.ready(second);
    told.length = 0;
    hub.detach(second);
    expect(told).toEqual([[owner.id, run.agentId]]);
    hub.detach(second);
    expect(told).toHaveLength(1);
  });

  it("the owner is told when the product's check begins to fail and when an answer ends that; a listener that throws stops nothing", async () => {
    let told = 0;
    const { hub } = world({
      changed: () => {
        told += 1;
        throw new Error("a page that could not be told");
      },
    });
    const { run, connection } = await ownRun();
    const s = await socketOf(connection);
    hub.attach(s);
    await hub.ready(s);
    const offer = offerIn(s);
    await hub.accept(s, { offerId: offer.offerId });
    told = 0;
    await hub.failed(s, { offerId: offer.offerId }, "self_check_failed");
    expect(told).toBe(1);
    expect((await rowOf(run.id)).status).toBe("failed");
    expect((await db.query<{ f: string | null }>("select check_failed as f from external_connections where id = $1", [connection])).rows[0]!.f).toBe("self_check_failed");
  });
});
