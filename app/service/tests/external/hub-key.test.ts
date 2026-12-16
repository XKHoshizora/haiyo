import pg from "pg";
import { describe, expect, it } from "vitest";
import { parseStanding, writeAsks, type Ask } from "../../src/agents/external/authority.ts";
import { ExternalHub, type Session } from "../../src/agents/external/hub.ts";
import { standingSql } from "../../src/agents/external/kind.ts";
import { createWaitingSeam, releaseWaiting } from "../../src/agents/external/waiting.ts";
import type { ReceiptTarget } from "../../src/messages/read.ts";
import { createAgentPort } from "../../src/agents/port-impl.ts";
import type { Config } from "../../src/config.ts";
import { raiseSocket } from "../../src/agents/external/socket.ts";
import { microToUsd, othersBudgetMicro, othersUseToday, usdToMicro } from "../../src/metering/others.ts";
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

/** The seam as the wiring installs it; `receipts`: where the changed receipts it pushes go (wiring EI-9, review BLOCK 5). */
const seamOf = (receipts: ReceiptTarget[] = []) => createWaitingSeam(standingSql, { push: { waitingLeft: () => {}, receipt: (r) => void receipts.push(r) }, log: quiet as never, db: app.deps.db });
function hubOf(receipts: ReceiptTarget[] = []): ExternalHub {
  const seam = seamOf(receipts);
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
/**
 * A newly authenticated socket of the connection, as socket.ts's auth makes it (`raiseSocket`: its fence raised and, in that transaction,
 * what pays the connection's key Agents) — its window saying `capabilities` (default: what the connection was made with).
 */
async function socketOf(c: string, capabilities?: Record<string, unknown>): Promise<Fake> {
  const { rows } = await db.query<{ generation: string; capabilities: Record<string, unknown> }>("select generation::text as generation, capabilities from external_connections where id = $1", [c]);
  const generation = Number(rows[0]!.generation);
  const raised = (await raiseSocket(db, { connectionId: c, generation, version: "1.3.0", capabilities: capabilities ?? rows[0]!.capabilities }))!;
  const s: Fake = {
    connectionId: c,
    ownerId: raised.ownerId,
    generation,
    socketSeq: raised.socketSeq,
    frames: [],
    send: (f) => void s.frames.push(f),
    close: () => {},
  };
  return s;
}
const seen = async (agentId: string) => (await fresh<{ s: string }>("select billing_seen as s from external_agents where agent_id = $1", [agentId]))[0]!.s;
const runOf = async (id: string) =>
  (
    await fresh<{ status: string; error: string | null; billing: string | null; cost: string | null; launch: string | null; budget: string | null }>(
      "select status, error, billing, external_cost_micro::text as cost, external_launch as launch, external_budget_micro::text as budget from agent_runs where id = $1",
      [id],
    )
  )[0]!;
const offers = (s: Fake) => s.frames.filter((f) => f.type === "run.offer");
const kept = async (c: string) => (await fresh<{ check_failed: string | null }>("select check_failed from external_connections where id = $1", [c]))[0]!.check_failed;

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
/** A further queued run offered and accepted on the same socket. */
async function runningAgain(hub: ExternalHub, s: Fake, p: Placed, id: string): Promise<Record<string, any>> {
  await hub.offerQueued(p.connection);
  const offer = offers(s).find((f) => f.runId === id)!;
  expect(offer).toBeDefined();
  await hub.accept(s, { offerId: offer.offerId });
  return offer;
}

describe("the window's word at auth decides what a key Agent's launches read (D4, F5)", () => {
  it("a key held → key; none, or a window from before key billing that says nothing → subscription; a subscription Agent untouched", async () => {
    const held = await placed("key", { slots: 2, key: true });
    const none = await placed("key", { slots: 2, key: false });
    const old = await placed("key", { slots: 2 });
    const sub = await placed("subscription", { slots: 2, key: true });
    for (const p of [held, none, old, sub]) await socketOf(p.connection);
    expect([await seen(held.agentId), await seen(none.agentId), await seen(old.agentId), await seen(sub.agentId)]).toEqual(["key", "subscription", "subscription", "unknown"]);
  });

  it("written with the socket's fence, before it is attached: a stale `key`, a window saying nothing (an old connector) — the stranger's queued call is a 留言, never an offer", async () => {
    const p = await placed("key", { key: true });
    await db.query("update external_agents set billing_seen = 'key' where agent_id = $1", [p.agentId]);
    const v = await visitorRun(p);
    const hub = hubOf();
    const s = await socketOf(p.connection, { slots: 2, sessions: false });
    expect(await seen(p.agentId)).toBe("subscription");
    hub.attach(s);
    await hub.ready(s);
    expect(offers(s)).toEqual([]);
    expect((await runOf(v.id)).status).toBe("cancelled");
    expect(await fresh("select 1 as one from external_waiting where agent_id = $1 and seq = $2", [p.agentId, v.seq])).toEqual([{ one: 1 }]);
  });

  it("a connection no longer live (revoked, another generation) writes nothing and raises nothing", async () => {
    const p = await placed("key", { key: true });
    await db.query("update external_connections set revoked_at = now() where id = $1", [p.connection]);
    expect(await raiseSocket(db, { connectionId: p.connection, generation: 1, version: "1.3.0", capabilities: { key: true } })).toBeNull();
    expect(await seen(p.agentId)).toBe("unknown");
  });
});

describe("the offer says who may pay, and the budget of a stranger's call (D2, D5, F6)", () => {
  it("a visitor's call → billing key, budget = what is left of the owner's number plus the run's nominal, in USD — kept on the run", async () => {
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
    expect(await runOf(v.id)).toMatchObject({ launch: "key", budget: usdToMicro(offer.budgetUsd).toString() });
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
      expect(await runOf(id)).toMatchObject({ launch: want, budget: null });
    }
  });

  it("a stranger's 留言 the owner releases while the window holds the key: the stranger's words go on the key (F6); without the key, the login first", async () => {
    for (const [capabilities, want] of [
      [{ key: true }, "key"],
      [{ key: false }, "owner"],
    ] as const) {
      // The call became a 留言: offered while the window held no key, it left its run.
      const p = await placed("key", { key: false });
      const v = await visitorRun(p);
      const hub = hubOf();
      const first = await socketOf(p.connection);
      hub.attach(first);
      await hub.ready(first);
      expect((await runOf(v.id)).status).toBe("cancelled");
      const waiting = (await fresh<{ id: string }>("select id from external_waiting where agent_id = $1 and seq = $2", [p.agentId, v.seq]))[0]!;
      // The window as it is now; the owner releases the 留言 (its row the owner's release, the stranger's identity kept).
      const s = await socketOf(p.connection, { slots: 2, ...capabilities });
      hub.attach(s);
      const standing = parseStanding((await fresh<{ s: unknown }>(`select ${standingSql("$1::uuid")} as s`, [p.agentId]))[0]!.s);
      const released = await db.tx((t) => releaseWaiting(t, p.owner.id, { id: p.agentId, external: standing }, seamOf(), [waiting.id], "release"));
      const runId = released.calls[0]!.runId!;
      expect(runId).toBeTruthy();
      await hub.ready(s);
      expect(offers(s).find((f) => f.runId === runId)).toMatchObject({ billing: want, budgetUsd: null });
    }
  });
});

describe("a result's reading and reported cost (D4, D5, F1, F3, F4)", () => {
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

  it("the owner chats on the login: the run counts as a subscription run, the key standing UNCHANGED — a stranger's next call still runs on the key by itself (F1)", async () => {
    const p = await placed("key", { key: true });
    const id = await ownRun(p);
    const hub = hubOf();
    const s = await socketOf(p.connection);
    const offer = await running(hub, s, id);
    expect((await runOf(id)).billing).toBe("key");
    await hub.result(s, { offerId: offer.offerId }, "好的", false, { seen: "subscription", costUsd: 0.002 });
    expect(await runOf(id)).toMatchObject({ status: "done", billing: "subscription", cost: "2000000" });
    expect(await seen(p.agentId)).toBe("key");
    const v = await visitorRun(p);
    await hub.offerQueued(p.connection);
    expect(offers(s).find((f) => f.runId === v.id)).toMatchObject({ billing: "key" });
  });

  it("a run offered on the key stays counted as key whatever its launch reports (F4)", async () => {
    const p = await placed("key", { key: true });
    const v = await visitorRun(p);
    const hub = hubOf();
    const s = await socketOf(p.connection);
    const offer = await running(hub, s, v.id);
    await hub.result(s, { offerId: offer.offerId }, "你好", false, { seen: "subscription" });
    expect(await runOf(v.id)).toMatchObject({ status: "done", billing: "key", launch: "key" });
    expect(await seen(p.agentId)).toBe("key");
  });

  it("a reported cost is never counted above the run's own budget (F3)", async () => {
    const p = await placed("key", { key: true });
    const v = await visitorRun(p);
    const hub = hubOf();
    const s = await socketOf(p.connection);
    const offer = await running(hub, s, v.id);
    await hub.result(s, { offerId: offer.offerId }, "你好", false, { seen: "key", costUsd: 11 });
    expect((await runOf(v.id)).cost).toBe(usdToMicro(offer.budgetUsd).toString());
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
    await hub.failed(s, { offerId: offer.offerId }, "product_error", { costUsd: 0.005 });
    expect(await runOf(v.id)).toMatchObject({ status: "failed", cost: "5000000" });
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

describe("a refused key (D6, F1)", () => {
  it("a visitor's run: its call becomes ONE 留言, the run cancelled; the standing closed (unknown), the refusal kept for the owner's card", async () => {
    const p = await placed("key", { key: true });
    const v = await visitorRun(p);
    const receipts: ReceiptTarget[] = [];
    const hub = hubOf(receipts);
    const s = await socketOf(p.connection);
    const offer = await running(hub, s, v.id);
    await hub.failed(s, { offerId: offer.offerId }, "key_refused", { costUsd: 0 });
    // (Review BLOCK 5) The visitor is told at that moment: their message, carrying the 留言's receipt now, pushed to them again.
    for (let i = 0; i < 100 && receipts.length === 0; i++) await new Promise((r) => setTimeout(r, 20));
    expect(receipts).toEqual([{ conversationId: v.conversation, readerId: v.visitor.id, seq: v.seq }]);
    expect(s.frames.at(-1)).toMatchObject({ type: "run.done", offerId: offer.offerId });
    expect(await runOf(v.id)).toMatchObject({ status: "cancelled", error: null });
    expect(await fresh("select 1 as one from external_waiting where agent_id = $1 and seq = $2", [p.agentId, v.seq])).toEqual([{ one: 1 }]);
    expect(await seen(p.agentId)).toBe("unknown");
    expect(await kept(p.connection)).toBe("key_refused");
    // The next visitor's call is a 留言 at once: no standing now.
    const next = await visitorRun(p);
    await hub.offerQueued(p.connection);
    expect((await runOf(next.id)).status).toBe("cancelled");
  });

  it("the owner's own run: failed key_refused, no 留言; the owner's chat answered on the login keeps the refusal — only a result on the key clears it", async () => {
    const p = await placed("key", { key: true });
    const id = await ownRun(p);
    const hub = hubOf();
    const s = await socketOf(p.connection);
    const offer = await running(hub, s, id);
    await hub.failed(s, { offerId: offer.offerId }, "key_refused");
    expect(await runOf(id)).toMatchObject({ status: "failed", error: "key_refused" });
    expect(await fresh("select 1 from external_waiting where agent_id = $1", [p.agentId])).toEqual([]);
    const onLogin = await ownRun(p);
    await hub.result(s, { offerId: (await runningAgain(hub, s, p, onLogin)).offerId }, "好的", false, { seen: "subscription" });
    expect(await kept(p.connection)).toBe("key_refused");
    const onKey = await ownRun(p);
    await hub.result(s, { offerId: (await runningAgain(hub, s, p, onKey)).offerId }, "好的", false, { seen: "key" });
    expect(await kept(p.connection)).toBeNull();
    expect(await seen(p.agentId)).toBe("key");
  });

  it("another kept failure (a failed self-check) is cleared by any result, as before", async () => {
    const p = await placed("key", { key: true });
    const id = await ownRun(p);
    const hub = hubOf();
    const s = await socketOf(p.connection);
    const offer = await running(hub, s, id);
    await db.query("update external_connections set check_failed = 'self_check_failed' where id = $1", [p.connection]);
    await hub.result(s, { offerId: offer.offerId }, "好的", false, { seen: "subscription" });
    expect(await kept(p.connection)).toBeNull();
  });
});
