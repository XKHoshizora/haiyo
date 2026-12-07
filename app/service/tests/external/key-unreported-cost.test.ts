import pg from "pg";
import { describe, expect, it } from "vitest";
import { writeAsks, type Ask } from "../../src/agents/external/authority.ts";
import { ExternalHub, type Session } from "../../src/agents/external/hub.ts";
import { standingSql } from "../../src/agents/external/kind.ts";
import { raiseSocket } from "../../src/agents/external/socket.ts";
import { createWaitingSeam } from "../../src/agents/external/waiting.ts";
import { createAgentPort, type DbAgentPort } from "../../src/agents/port-impl.ts";
import type { Config } from "../../src/config.ts";
import { OWN_KEY_NOMINAL_MICRO, othersUseToday, usdToMicro } from "../../src/metering/others.ts";
import { signUp, type Actor } from "../helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { testDatabaseUrl } from "../helpers/env.ts";
import { useApp } from "../helpers/harness.ts";
import { seedSocial, SOCIAL_ON } from "../helpers/social.ts";

/**
 * Key billing, the controller's ruling of 2026-12-08 (after the review of the errands page): a key launch given a budget — a stranger's
 * words on the owner's key — that ends with NO cost reported counts its BUDGET toward the owner's one number for others, never the 6-point
 * nominal: killed at its reply time, by an interjection, a 停止, a lost lease, or answered after its lease was lost. A reported cost is
 * kept (written before the frame's end, under the fence); a late frame answered `run.stale` writes nothing, so nothing counts twice; a
 * refused key spent nothing; a launch never started, or one with no budget, is unchanged.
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
const person = (): Promise<Actor> => signUp(app, `exuc${++n}x${Math.floor(Math.random() * 1e6)}`);

async function fresh<T extends Record<string, unknown>>(sql: string, params: unknown[]): Promise<T[]> {
  const c = new pg.Client({ connectionString: testDatabaseUrl() });
  await c.connect();
  try {
    return (await c.query<T>(sql, params)).rows;
  } finally {
    await c.end();
  }
}

interface Placed {
  owner: Actor;
  agentId: string;
  own: string;
  connection: string;
}
/** An external Claude Code Agent on its owner's key, its window holding the key. */
async function placed(): Promise<Placed> {
  const owner = await person();
  const made = (await mustCreateAgent(app, owner)) as { id: string; conversationId: string };
  await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [made.id]);
  const c = await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key, capabilities) values ($1, 'connector', 'laptop', 'pk', $2::jsonb) returning id", [
    owner.id,
    JSON.stringify({ slots: 2, key: true }),
  ]);
  await db.query("insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form) values ($1, $2, 'claude_code', 'local', 'cli', 'key', 'unknown', 'full')", [
    made.id,
    c.rows[0]!.id,
  ]);
  return { owner, agentId: made.id, own: made.conversationId, connection: c.rows[0]!.id };
}

async function said(c: string, sender: string, text: string): Promise<number> {
  const { rows } = await db.query<{ seq: string }>(
    `with c as (update conversations set seq = seq + 1 where id = $1 returning seq)
     insert into messages (conversation_id, seq, sender_id, kind, body) select $1, c.seq, $2, 'text', $3::jsonb from c returning seq::text as seq`,
    [c, sender, JSON.stringify({ text })],
  );
  return Number(rows[0]!.seq);
}

async function queued(p: Placed, c: string, caller: string, seq: number, lane: "own" | "others"): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, caller_id, call_seqs, covers_seq, triggered_by)
     values ('reply', $1, $2, $3, 'queued', $4, $5, array[$6::bigint], $6, 'human') returning id`,
    [c, p.agentId, p.owner.id, lane, caller, seq],
  );
  const ask: Ask =
    lane === "own"
      ? { seq, rev: null, kind: "owner_message", authorisedBy: p.owner.id, caller: { id: caller, lane }, via: "human", errand: null }
      : { seq, rev: null, kind: "key", authorisedBy: null, caller: { id: caller, lane }, via: "human", errand: null };
  await db.tx((t) => writeAsks(t, rows[0]!.id, [ask], "new"));
  return rows[0]!.id;
}
/** A visitor's call under the key standing: offered with a budget. */
async function visitorRun(p: Placed): Promise<string> {
  const visitor = await person();
  const { conversationId } = await seedSocial(app, { owner: p.owner, agentId: p.agentId, visitor });
  return queued(p, conversationId, visitor.id, await said(conversationId, visitor.id, "VISITOR 在吗？"), "others");
}
const ownRun = async (p: Placed): Promise<string> => queued(p, p.own, p.owner.id, await said(p.own, p.owner.id, "在吗"), "own");

type Fake = Session & { frames: Array<Record<string, any>> };
async function socketOf(c: string): Promise<Fake> {
  const { rows } = await db.query<{ generation: string }>("select generation::text as generation from external_connections where id = $1", [c]);
  const generation = Number(rows[0]!.generation);
  const raised = (await raiseSocket(db, { connectionId: c, generation, version: "1.3.0", capabilities: { slots: 2, key: true } }))!;
  const s: Fake = { connectionId: c, ownerId: raised.ownerId, generation, socketSeq: raised.socketSeq, frames: [], send: (f) => void s.frames.push(f), close: () => {} };
  return s;
}
const runOf = async (id: string) =>
  (
    await fresh<{ status: string; error: string | null; cost: string | null; budget: string | null; launch: string | null }>(
      "select status, error, external_cost_micro::text as cost, external_budget_micro::text as budget, external_launch as launch from agent_runs where id = $1",
      [id],
    )
  )[0]!;
const used = (p: Placed) => othersUseToday(db, app.deps.config, p.owner.id, new Date());

/**
 * Run `id` offered on a fresh socket and accepted — and, unless `heartbeat` is false, named by the connector's first heartbeat after it (fix
 * wave W3: the evidence that its product was started). The hub, the socket, its offer frame.
 */
async function running(id: string, p: Placed, o: { heartbeat?: boolean } = {}) {
  const { hub, port } = world();
  const s = await socketOf(p.connection);
  hub.attach(s);
  await hub.ready(s);
  const offer = s.frames.find((f) => f.type === "run.offer" && f.runId === id)!;
  expect(offer).toBeDefined();
  await hub.accept(s, { offerId: offer.offerId });
  expect((await runOf(id)).status).toBe("running");
  if (o.heartbeat !== false) await hub.heartbeat(s, [{ offerId: offer.offerId }]);
  return { hub, port, s, offer };
}

describe("a key launch with a budget that ends with no cost reported counts its budget", () => {
  it("killed at its reply time (the sweep): counted at its budget; the answer that comes after is run.stale, its reported cost replacing the budget (W3: it can only go down)", async () => {
    const p = await placed();
    const id = await visitorRun(p);
    const { hub, s, offer } = await running(id, p);
    const budget = (await runOf(id)).budget!;
    expect(BigInt(budget)).toBeGreaterThan(OWN_KEY_NOMINAL_MICRO);
    // (Fix wave W2: capped at a quarter of the owner's number, 300 by default — 75 points, never the 306 left.)
    expect(BigInt(budget)).toBe(75_000_000n);
    await db.query("update agent_runs set deadline_at = now() - interval '1 second' where id = $1", [id]);
    await hub.sweep();
    expect(await runOf(id)).toMatchObject({ status: "failed", error: "agent_no_answer", cost: budget });
    expect(s.frames).toContainEqual({ type: "run.cancel", offerId: offer.offerId, reason: "timeout" });
    expect(await used(p)).toBe(BigInt(budget));
    await hub.result(s, { offerId: offer.offerId }, "迟到的回答", false, { seen: "key", costUsd: 0.01 });
    expect(s.frames.at(-1)).toEqual({ type: "run.stale", offerId: offer.offerId });
    expect((await runOf(id)).cost).toBe(usdToMicro(0.01).toString());
    expect(await used(p)).toBe(usdToMicro(0.01));
  });

  it("its lease lost, then its answer arrives: agent_lost at its budget; the late result is run.stale and its cost REPLACES the budget once — never budget + cost, never up again (W3)", async () => {
    const p = await placed();
    const id = await visitorRun(p);
    const { hub, s, offer } = await running(id, p);
    const budget = (await runOf(id)).budget!;
    await db.query("update agent_runs set lease_until = now() - interval '1 second' where id = $1", [id]);
    await hub.sweep();
    expect(await runOf(id)).toMatchObject({ status: "failed", error: "agent_lost", cost: budget });
    // A frame naming another attempt of the run changes nothing.
    await hub.result(s, { offerId: offer.offerId, attempt: 2 }, "别的一次", false, { seen: "key", costUsd: 0.001 });
    expect((await runOf(id)).cost).toBe(budget);
    await hub.result(s, { offerId: offer.offerId }, "迟到的回答", false, { seen: "key", costUsd: 0.05 });
    await hub.failed(s, { offerId: offer.offerId }, "cancelled", { costUsd: 0.01 });
    expect(s.frames.slice(-2)).toEqual([
      { type: "run.stale", offerId: offer.offerId },
      { type: "run.stale", offerId: offer.offerId },
    ]);
    expect((await runOf(id)).cost).toBe(usdToMicro(0.05).toString());
    expect(await used(p)).toBe(usdToMicro(0.05));
  });

  it("an interjection: the product's own last cost, when it said one before the kill, is kept; when it said none, the lease's end counts the budget", async () => {
    const p = await placed();
    // Said: the connector reports it as `cancelled` while the run is still fenced (interrupted, its lease held).
    const said = await visitorRun(p);
    const a = await running(said, p);
    await db.query("update agent_runs set interrupted = 'owner_spoke' where id = $1", [said]);
    await a.hub.failed(a.s, { offerId: a.offer.offerId }, "cancelled", { costUsd: 0.003 });
    // (Fix wave W4: the report writes the cost only — the canceller ends the run, here the lease's end.)
    expect(await runOf(said)).toMatchObject({ status: "running", cost: usdToMicro(0.003).toString() });
    await db.query("update agent_runs set lease_until = now() - interval '1 second' where id = $1", [said]);
    await a.hub.sweep();
    expect(await runOf(said)).toMatchObject({ status: "cancelled", error: "owner_spoke", cost: usdToMicro(0.003).toString() });
    // Not said: nothing comes; the lease lapses.
    const quiet2 = await placed();
    const none = await visitorRun(quiet2);
    const b = await running(none, quiet2);
    const budget = (await runOf(none)).budget!;
    await db.query("update agent_runs set interrupted = 'owner_spoke', lease_until = now() - interval '1 second' where id = $1", [none]);
    await b.hub.sweep();
    expect(await runOf(none)).toMatchObject({ status: "cancelled", error: "owner_spoke", cost: budget });
  });

  it("accepted, but the product never shown started (no heartbeat named it: the socket dropped as run.accepted went out): its lost lease counts the nominal, never the budget (W3)", async () => {
    const p = await placed();
    const id = await visitorRun(p);
    const { hub } = await running(id, p, { heartbeat: false });
    await db.query("update agent_runs set lease_until = now() - interval '1 second' where id = $1", [id]);
    await hub.sweep();
    expect(await runOf(id)).toMatchObject({ status: "failed", error: "agent_lost", cost: null });
    expect(await used(p)).toBe(OWN_KEY_NOMINAL_MICRO);
  });

  it("停止 racing the product's own kill report (fix wave W4): the `cancelled` report writes its cost only, and the run ends `stopped` — never agent_error with 重试", async () => {
    const p = await placed();
    const id = await visitorRun(p);
    const { hub, s, offer, port } = await running(id, p);
    await hub.failed(s, { offerId: offer.offerId }, "cancelled", { costUsd: 0.004 });
    expect(await runOf(id)).toMatchObject({ status: "running", cost: usdToMicro(0.004).toString() });
    expect(s.frames.at(-1)).not.toMatchObject({ type: "run.done" });
    expect(await port.stopExternalRun(id)).toBe(true);
    expect(await runOf(id)).toMatchObject({ status: "stopped", error: null, cost: usdToMicro(0.004).toString() });
  });

  it("停止 while it runs: counted at its budget", async () => {
    const p = await placed();
    const id = await visitorRun(p);
    const { port } = await running(id, p);
    const budget = (await runOf(id)).budget!;
    expect(await port.stopExternalRun(id)).toBe(true);
    expect(await runOf(id)).toMatchObject({ status: "stopped", cost: budget });
  });

  it("a normal result: its reported cost, as before — never the budget", async () => {
    const p = await placed();
    const id = await visitorRun(p);
    const { hub, s, offer } = await running(id, p);
    await hub.result(s, { offerId: offer.offerId }, "你好", false, { seen: "key", costUsd: 0.0123 });
    expect(await runOf(id)).toMatchObject({ status: "done", cost: "12300000" });
    expect(await used(p)).toBe(12_300_000n);
  });

  it("a result whose product said no cost: its budget (nothing reported is never taken as the nominal)", async () => {
    const p = await placed();
    const id = await visitorRun(p);
    const { hub, s, offer } = await running(id, p);
    const budget = (await runOf(id)).budget!;
    await hub.result(s, { offerId: offer.offerId }, "你好", false, { seen: "key" });
    expect(await runOf(id)).toMatchObject({ status: "done", cost: budget });
  });

  it("a refused key spent nothing: 0 stays 0, whether or not the frame said it", async () => {
    for (const report of [{ costUsd: 0 }, {}]) {
      const p = await placed();
      const id = await visitorRun(p);
      const { hub, s, offer } = await running(id, p);
      await hub.failed(s, { offerId: offer.offerId }, "key_refused", report);
      expect(await runOf(id)).toMatchObject({ status: "cancelled", cost: "0" });
      // The chain counts its nominal, as any key chain at least does.
      expect(await used(p)).toBe(OWN_KEY_NOMINAL_MICRO);
    }
  });

  it("a launch that never gave the message to the product costs NOTHING (fix wave W1): its failure counts the nominal, never the budget — the site says 0 for the codes that never launch, whatever the frame says, and keeps the 0 a connector reports for a self-check failed before the message", async () => {
    for (const [code, report] of [
      ["offer_incomplete", {}],
      ["key_missing", {}],
      ["run_root", {}],
      ["product_missing", {}],
      ["self_check_failed", { costUsd: 0 }],
    ] as const) {
      const p = await placed();
      const id = await visitorRun(p);
      const { hub, s, offer } = await running(id, p);
      await hub.failed(s, { offerId: offer.offerId }, code, report);
      expect(await runOf(id), code).toMatchObject({ status: "failed", cost: "0" });
      expect(await used(p), code).toBe(OWN_KEY_NOMINAL_MICRO);
    }
  });

  it("unchanged: a launch never started (its offer lapsed, the run queued past its deadline) and the owner's own run (no budget)", async () => {
    const p = await placed();
    const id = await visitorRun(p);
    const { hub } = world();
    const sock = await socketOf(p.connection);
    hub.attach(sock);
    await hub.ready(sock);
    expect((await runOf(id)).budget).not.toBeNull();
    await db.query("update agent_runs set deadline_at = now() - interval '1 second' where id = $1", [id]);
    await hub.sweep();
    expect(await runOf(id)).toMatchObject({ status: "cancelled", cost: null });
    const own = await ownRun(p);
    const r = await running(own, p);
    expect((await runOf(own)).budget).toBeNull();
    await db.query("update agent_runs set lease_until = now() - interval '1 second' where id = $1", [own]);
    await r.hub.sweep();
    expect(await runOf(own)).toMatchObject({ status: "failed", error: "agent_lost", cost: null });
  });
});
