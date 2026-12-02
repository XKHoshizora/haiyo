import pg from "pg";
import { describe, expect, it } from "vitest";
import { writeAsks, type Ask } from "../../src/agents/external/authority.ts";
import { ExternalHub, type Session } from "../../src/agents/external/hub.ts";
import { standingSql } from "../../src/agents/external/kind.ts";
import { profileOf } from "../../src/agents/external/profile.ts";
import { createWaitingSeam } from "../../src/agents/external/waiting.ts";
import { createAgentPort, type DbAgentPort } from "../../src/agents/port-impl.ts";
import type { RunTicket } from "../../src/agents/runtime/port.ts";
import type { Config } from "../../src/config.ts";
import { signUp, type Actor } from "../helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { testDatabaseUrl } from "../helpers/env.ts";
import { useApp } from "../helpers/harness.ts";
import { SOCIAL_ON } from "../helpers/social.ts";

/**
 * External Agents, task S2: THE HUB (agents/external/hub.ts) on real rows — an external Agent's queued run offered on its connection's
 * socket (prepared and admitted by the port, the fence written in the admission's transaction), accepted, heartbeated, answered or failed;
 * every frame fenced by the run's offer, the connection's live generation and its CURRENT socket. Frames are what the socket is sent.
 */
const { app, db } = useApp({ env: SITE_ENV, config: SOCIAL_ON, agentWorker: false });
const quiet = { info: () => {}, warn: () => {}, error: () => {} };

function world(): { hub: ExternalHub; port: DbAgentPort } {
  const seam = createWaitingSeam(standingSql, { push: { waitingLeft: () => {} }, log: quiet as never, db: app.deps.db });
  const config = { ...app.deps.config, external: seam } as Config & { external: typeof seam };
  const { conversations, reads } = app.deps;
  const port = createAgentPort({ db: app.deps.db, config, blobs: app.deps.blobs, realtime: app.realtime, conversations, reads, log: quiet });
  return { port, hub: new ExternalHub({ db: app.deps.db, config, port, log: quiet }) };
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
async function ownRun(): Promise<{ owner: Actor; run: RunTicket; connection: string; own: string }> {
  const owner = await person();
  const made = (await mustCreateAgent(app, owner)) as { id: string; conversationId: string };
  await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [made.id]);
  const c = await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key) values ($1, 'connector', 'laptop', 'pk') returning id", [owner.id]);
  await db.query("insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form) values ($1, $2, 'claude_code', 'local', 'cli', 'key', 'key', 'full')", [
    made.id,
    c.rows[0]!.id,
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
  const c = new pg.Client({ connectionString: testDatabaseUrl() });
  await c.connect();
  try {
    return (await c.query<T>(sql, params)).rows;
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
    expect(s.frames[0]).toEqual({ type: "ready", socketSeq: s.socketSeq, agents: [{ agentId: run.agentId, product: "claude_code" }] });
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
    // The connection's current socket may accept it (the offer was made at its generation).
    await hub.accept(newer, { offerId });
    expect(newer.frames.at(-1)).toMatchObject({ type: "run.accepted", offerId });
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
});
