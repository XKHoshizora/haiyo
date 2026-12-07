import pg from "pg";
import { describe, expect, it } from "vitest";
import { writeAsks, type Ask } from "../../src/agents/external/authority.ts";
import { ExternalHub, type Session } from "../../src/agents/external/hub.ts";
import { standingSql } from "../../src/agents/external/kind.ts";
import { createWaitingSeam } from "../../src/agents/external/waiting.ts";
import { createAgentPort } from "../../src/agents/port-impl.ts";
import type { Config } from "../../src/config.ts";
import { microToUsd, othersBudgetMicro, othersUseToday } from "../../src/metering/others.ts";
import { signUp, type Actor } from "../helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { testDatabaseUrl } from "../helpers/env.ts";
import { useApp } from "../helpers/harness.ts";
import { seedSocial, SOCIAL_ON } from "../helpers/social.ts";

/**
 * Key billing K3 (docs/design/2026-12-08-external-key-billing.md D2, D4, D5, D6): THE HUB on real rows — what a key Agent's window says at
 * `ready` decides what its launches read (`billing_seen`); each offer says who may pay and, for another person's words, the budget; a
 * result's reading and reported cost are kept; a refused key turns the run's strangers' calls into ONE 留言 and closes the standing.
 */
const { app, db } = useApp({ env: SITE_ENV, config: SOCIAL_ON, agentWorker: false });
const quiet = { info: () => {}, warn: () => {}, error: () => {} };

function hubOf(): ExternalHub {
  const seam = createWaitingSeam(standingSql, { push: { waitingLeft: () => {} }, log: quiet as never, db: app.deps.db });
  const config = { ...app.deps.config, external: seam } as Config & { external: typeof seam };
  const { conversations, reads } = app.deps;
  const port = createAgentPort({ db: app.deps.db, config, blobs: app.deps.blobs, realtime: app.realtime, conversations, reads, log: quiet });
  return new ExternalHub({ db: app.deps.db, config, port, log: quiet });
}

let n = 0;
const person = (): Promise<Actor> => signUp(app, `exhk${++n}x${Math.floor(Math.random() * 1e6)}`);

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
/** An external Claude Code Agent of a new owner, declared `billing`, its window saying `capabilities` at its next authentication. */
async function placed(billing: "key" | "subscription", capabilities: Record<string, unknown>): Promise<Placed> {
  const owner = await person();
  const made = (await mustCreateAgent(app, owner)) as { id: string; conversationId: string };
  await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [made.id]);
  const c = await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key, capabilities) values ($1, 'connector', 'laptop', 'pk', $2::jsonb) returning id", [
    owner.id,
    JSON.stringify(capabilities),
  ]);
  await db.query("insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form) values ($1, $2, 'claude_code', 'local', 'cli', $3, 'unknown', 'full')", [
    made.id,
    c.rows[0]!.id,
    billing,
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

/** A queued run of the Agent answering `seq` for `caller` in `lane`, with its one ask as the writer writes it. */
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

/** The owner's own message to the Agent, queued. */
const ownRun = async (p: Placed): Promise<string> => queued(p, p.own, p.owner.id, await said(p.own, p.owner.id, "在吗"), "own");
/** A visitor's message in a social conversation with the Agent, queued under the key standing. Its conversation and seq. */
async function visitorRun(p: Placed): Promise<{ id: string; conversation: string; seq: number; visitor: Actor }> {
  const visitor = await person();
  const { conversationId } = await seedSocial(app, { owner: p.owner, agentId: p.agentId, visitor });
  const seq = await said(conversationId, visitor.id, "VISITOR 在吗？");
  return { id: await queued(p, conversationId, visitor.id, seq, "others"), conversation: conversationId, seq, visitor };
}

type Fake = Session & { frames: Array<Record<string, any>> };
/** A newly authenticated socket of the connection (its `socket_seq` raised, as socket.ts's auth does). */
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
const seen = async (agentId: string) => (await fresh<{ s: string }>("select billing_seen as s from external_agents where agent_id = $1", [agentId]))[0]!.s;
const runOf = async (id: string) =>
  (
    await fresh<{ status: string; error: string | null; billing: string | null; cost: string | null }>(
      "select status, error, billing, external_cost_micro::text as cost from agent_runs where id = $1",
      [id],
    )
  )[0]!;
const offers = (s: Fake) => s.frames.filter((f) => f.type === "run.offer");

/** Ready on a fresh socket; the offer of run `id` accepted. Its offer frame. */
async function running(hub: ExternalHub, s: Fake, id: string): Promise<Record<string, any>> {
  hub.attach(s);
  await hub.ready(s);
  const offer = offers(s).find((f) => f.runId === id)!;
  expect(offer).toBeDefined();
  await hub.accept(s, { offerId: offer.offerId });
  expect((await runOf(id)).status).toBe("running");
  return offer;
}

describe("ready: what a key Agent's window says decides what its launches read (D4)", () => {
  it("a key held → key; none, or a window from before key billing that says nothing → subscription; a subscription Agent untouched", async () => {
    const held = await placed("key", { slots: 2, key: true });
    const none = await placed("key", { slots: 2, key: false });
    const old = await placed("key", { slots: 2 });
    const sub = await placed("subscription", { slots: 2, key: true });
    const hub = hubOf();
    for (const p of [held, none, old, sub]) {
      const s = await socketOf(p.connection);
      hub.attach(s);
      await hub.ready(s);
    }
    expect([await seen(held.agentId), await seen(none.agentId), await seen(old.agentId), await seen(sub.agentId)]).toEqual(["key", "subscription", "subscription", "unknown"]);
  });

  it("a socket replaced since (a newer window authenticated) writes nothing", async () => {
    const p = await placed("key", { key: true });
    const hub = hubOf();
    const stale = await socketOf(p.connection);
    await socketOf(p.connection);
    await hub.ready(stale);
    expect(await seen(p.agentId)).toBe("unknown");
  });

  it("a window without a key: a visitor's call queued under the key standing leaves as ONE 留言 at its offer; nothing is offered for it", async () => {
    const p = await placed("key", { key: false });
    await db.query("update external_agents set billing_seen = 'key' where agent_id = $1", [p.agentId]);
    const v = await visitorRun(p);
    const hub = hubOf();
    const s = await socketOf(p.connection);
    hub.attach(s);
    await hub.ready(s);
    expect(offers(s)).toEqual([]);
    expect((await runOf(v.id)).status).toBe("cancelled");
    expect(await fresh("select 1 as one from external_waiting where agent_id = $1 and seq = $2", [p.agentId, v.seq])).toEqual([{ one: 1 }]);
  });
});

describe("the offer says who may pay, and the budget of another person's words (D2, D5)", () => {
  it("a visitor's call → billing key, budget = what is left of the owner's number plus the run's nominal, in USD", async () => {
    const p = await placed("key", { key: true });
    const v = await visitorRun(p);
    const hub = hubOf();
    const s = await socketOf(p.connection);
    hub.attach(s);
    await hub.ready(s);
    const offer = offers(s).find((f) => f.runId === v.id)!;
    expect(offer.billing).toBe("key");
    expect(offer.budgetUsd).toBe(microToUsd(await othersBudgetMicro(db, app.deps.config, p.owner.id, new Date())));
    expect(offer.budgetUsd).toBeGreaterThan(0);
  });

  it("the owner's own message to a key Agent → owner (the login first), no budget; to a subscription Agent → subscription", async () => {
    for (const [billing, want] of [
      ["key", "owner"],
      ["subscription", "subscription"],
    ] as const) {
      const p = await placed(billing, { key: true });
      const id = await ownRun(p);
      const hub = hubOf();
      const s = await socketOf(p.connection);
      hub.attach(s);
      await hub.ready(s);
      expect(offers(s).find((f) => f.runId === id)).toMatchObject({ billing: want, budgetUsd: null });
    }
  });
});

describe("a result's reading and reported cost (D4, D5)", () => {
  it("a key launch's result: billing_seen key, the run's reported cost kept (micro-points at $0.001 a point)", async () => {
    const p = await placed("key", { key: true });
    const v = await visitorRun(p);
    const hub = hubOf();
    const s = await socketOf(p.connection);
    const offer = await running(hub, s, v.id);
    await db.query("update external_agents set billing_seen = 'unknown' where agent_id = $1", [p.agentId]);
    await hub.result(s, { offerId: offer.offerId }, "你好", false, { seen: "key", costUsd: 0.0123 });
    expect(s.frames.at(-1)).toMatchObject({ type: "run.done" });
    expect(await runOf(v.id)).toMatchObject({ status: "done", billing: "key", cost: "12300000" });
    expect(await seen(p.agentId)).toBe("key");
  });

  it("an owner's run that went to the login: billing_seen subscription, and the run counts as a subscription run", async () => {
    const p = await placed("key", { key: true });
    const id = await ownRun(p);
    const hub = hubOf();
    const s = await socketOf(p.connection);
    const offer = await running(hub, s, id);
    expect((await runOf(id)).billing).toBe("key");
    await hub.result(s, { offerId: offer.offerId }, "好的", false, { seen: "subscription", costUsd: 0.002 });
    expect(await runOf(id)).toMatchObject({ status: "done", billing: "subscription", cost: "2000000" });
    expect(await seen(p.agentId)).toBe("subscription");
  });

  it("a key reading for an Agent declared on a subscription is not kept", async () => {
    const p = await placed("subscription", { key: true });
    const id = await ownRun(p);
    const hub = hubOf();
    const s = await socketOf(p.connection);
    const offer = await running(hub, s, id);
    await hub.result(s, { offerId: offer.offerId }, "好的", false, { seen: "key" });
    expect(await seen(p.agentId)).toBe("unknown");
    expect((await runOf(id)).billing).toBe("subscription");
  });

  it("a failure is never a key reading; its reported cost is kept", async () => {
    const p = await placed("key", { key: true });
    const v = await visitorRun(p);
    const hub = hubOf();
    const s = await socketOf(p.connection);
    const offer = await running(hub, s, v.id);
    await db.query("update external_agents set billing_seen = 'unknown' where agent_id = $1", [p.agentId]);
    await hub.failed(s, { offerId: offer.offerId }, "product_error", { costUsd: 0.5 });
    expect(await runOf(v.id)).toMatchObject({ status: "failed", cost: "500000000" });
    expect(await seen(p.agentId)).toBe("unknown");
  });
});

describe("a key launch stopped at a cap it was given (D5)", () => {
  it("fails with the cap's own code, and what the product reported it cost still counts", async () => {
    for (const code of ["max_turns", "budget_spent"] as const) {
      const p = await placed("key", { key: true });
      const v = await visitorRun(p);
      const hub = hubOf();
      const s = await socketOf(p.connection);
      const offer = await running(hub, s, v.id);
      await hub.failed(s, { offerId: offer.offerId }, code, { costUsd: 0.04 });
      expect(await runOf(v.id)).toMatchObject({ status: "failed", error: code, cost: "40000000" });
      // Others' use counts the larger of the nominal and the 40 points reported.
      expect(await othersUseToday(db, app.deps.config, p.owner.id, new Date())).toBe(40_000_000n);
    }
  });
});

describe("a refused key (D6)", () => {
  it("a visitor's run: its call becomes ONE 留言, the run cancelled; the standing closed (unknown), the refusal kept for the owner's card", async () => {
    const p = await placed("key", { key: true });
    const v = await visitorRun(p);
    const hub = hubOf();
    const s = await socketOf(p.connection);
    const offer = await running(hub, s, v.id);
    await hub.failed(s, { offerId: offer.offerId }, "key_refused", { costUsd: 0 });
    expect(s.frames.at(-1)).toMatchObject({ type: "run.done", offerId: offer.offerId });
    expect(await runOf(v.id)).toMatchObject({ status: "cancelled", error: null });
    expect(await fresh("select 1 as one from external_waiting where agent_id = $1 and seq = $2", [p.agentId, v.seq])).toEqual([{ one: 1 }]);
    expect(await seen(p.agentId)).toBe("unknown");
    expect(await fresh("select check_failed from external_connections where id = $1", [p.connection])).toEqual([{ check_failed: "key_refused" }]);
    // The next visitor's call is a 留言 at once: no standing now.
    const next = await visitorRun(p);
    await hub.offerQueued(p.connection);
    expect((await runOf(next.id)).status).toBe("cancelled");
  });

  it("the owner's own run: failed key_refused (what the card and 重试 read), no 留言; a later result clears the kept refusal", async () => {
    const p = await placed("key", { key: true });
    const id = await ownRun(p);
    const hub = hubOf();
    const s = await socketOf(p.connection);
    const offer = await running(hub, s, id);
    await hub.failed(s, { offerId: offer.offerId }, "key_refused");
    expect(await runOf(id)).toMatchObject({ status: "failed", error: "key_refused" });
    expect(await fresh("select 1 from external_waiting where agent_id = $1", [p.agentId])).toEqual([]);
    const again = await ownRun(p);
    await hub.offerQueued(p.connection);
    const second = offers(s).find((f) => f.runId === again)!;
    await hub.accept(s, { offerId: second.offerId });
    await hub.result(s, { offerId: second.offerId }, "好的", false, { seen: "subscription" });
    expect(await fresh("select check_failed from external_connections where id = $1", [p.connection])).toEqual([{ check_failed: null }]);
  });
});
