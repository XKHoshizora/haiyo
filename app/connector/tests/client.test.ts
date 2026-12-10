// THE CLIENT'S PROTOCOL (design §4.2; wiring §3; review focus 2) against an in-memory site: authentication, the vendor never started
// before `run.accepted`, stale offers dropped, a reconnect that keeps a running run's lease, local cancel. (The same client against the
// REAL hub: app/service/tests/external-e11.test.ts.)
import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { describe, it } from "node:test";
import { authMessage, ConnectorClient, SUBPROTOCOL, type Clock } from "../src/protocol/client.ts";
import type { WsSocket } from "../src/protocol/ws.ts";
import type { Product, RunEnd, RunHandle, RunInput } from "../src/products/product.ts";
import { envelope, mcp } from "./helpers.ts";

function manualClock(): Clock & { advance(ms: number): void } {
  let now = Date.parse("2026-12-08T10:00:00Z");
  const timers = new Set<{ at: number; fn: () => void }>();
  return {
    now: () => now,
    setTimeout: (fn, ms) => {
      const t = { at: now + ms, fn };
      timers.add(t);
      return t;
    },
    clearTimeout: (h) => void timers.delete(h as { at: number; fn: () => void }),
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const due = [...timers].filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        timers.delete(due);
        now = Math.max(now, due.at);
        due.fn();
      }
      now = end;
    },
  };
}

/** One in-memory socket: what the client sent (parsed), and the site's side to send and close. */
class Link implements WsSocket {
  sent: Array<Record<string, any>> = [];
  writing = true;
  answerClose = true;
  closed = false;
  private onMsg: Array<(t: string) => void> = [];
  private onEnd: Array<(c: { code: number; clean: boolean }) => void> = [];
  send(text: string): boolean {
    if (!this.writing || this.closed) return false;
    this.sent.push(JSON.parse(text) as Record<string, any>);
    return true;
  }
  close(code = 1000): void {
    this.end(code, true);
  }
  drop(): void {
    this.end(1006, false);
  }
  stopReading(): void {}
  resumeReading(): void {}
  onMessage(fn: (t: string) => void): void {
    this.onMsg.push(fn);
  }
  onClose(fn: (c: { code: number; clean: boolean }) => void): void {
    this.onEnd.push(fn);
  }
  /** The site sends `frame`. */
  deliver(frame: Record<string, unknown>): void {
    for (const fn of this.onMsg) fn(JSON.stringify(frame));
  }
  end(code: number, clean: boolean): void {
    if (this.closed) return;
    this.closed = true;
    for (const fn of this.onEnd) fn({ code, clean });
  }
  types(): string[] {
    return this.sent.map((f) => f.type as string);
  }
}

/** A product that records starts and kills and finishes when told. */
class Fake implements Product {
  starts: RunInput[] = [];
  kills: Array<{ runId: string; why: string }> = [];
  /** The next kill's tree is not seen gone. */
  failKill = false;
  /** Whether this window holds a key (key billing: a `key` run is launchable only with one). */
  key = true;
  /** What the next killed run ends with (default: `cancelled`) — e.g. its answer, when its last event came just before the kill. */
  killEnd: RunEnd | null = null;
  canLaunch(billing: string): boolean {
    return billing !== "key" || this.key;
  }
  private ends = new Map<string, (e: RunEnd) => void>();
  start(run: RunInput): RunHandle {
    this.starts.push(run);
    let settle!: (e: RunEnd) => void;
    const done = new Promise<RunEnd>((r) => (settle = r));
    this.ends.set(run.runId, settle);
    return {
      done,
      kill: (why) => {
        this.kills.push({ runId: run.runId, why });
        settle(this.killEnd ?? { ok: false, code: this.failKill ? "kill_failed" : "cancelled" });
      },
    };
  }
  finish(runId: string, end: RunEnd): void {
    this.ends.get(runId)!(end);
  }
}

const tick = () => new Promise((r) => setImmediate(r));
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const CONN = "20000000-0000-4000-8000-000000000001";

function setup() {
  const clock = manualClock();
  const links: Link[] = [];
  const product = new Fake();
  const events: Array<Record<string, unknown>> = [];
  const client = new ConnectorClient({
    url: "ws://site.test/api/connector/ws",
    key: { connectionId: CONN, generation: 1, privateKey },
    product,
    version: "1.2.0",
    clock,
    open: async (_url, protocol) => {
      assert.equal(protocol, SUBPROTOCOL);
      const l = new Link();
      links.push(l);
      return l;
    },
    onEvent: (e) => events.push(e),
  });
  return { clock, links, product, events, client };
}

/** hello → auth → ready on link `l`; checks the auth frame's signature. */
async function handshake(l: Link, clock: Clock, socketSeq: number): Promise<void> {
  l.deliver({ type: "hello", nonce: `nonce-${socketSeq}`, serverTime: new Date(clock.now()).toISOString(), minVersion: "1.2.0" });
  const auth = l.sent.find((f) => f.type === "auth")!;
  assert.ok(auth, "auth sent");
  assert.equal(auth.connectionId, CONN);
  assert.equal(auth.generation, 1);
  assert.ok(verify(null, authMessage(`nonce-${socketSeq}`, CONN, 1), publicKey, Buffer.from(auth.sig as string, "base64")));
  assert.deepEqual(auth.capabilities, { slots: 2, sessions: false, key: false });
  l.deliver({ type: "ready", socketSeq, agents: [] });
  await tick();
}
const offer = (clock: Clock, n: number, o: { attempt?: number; generation?: number; deadlineMs?: number; billing?: string; budgetUsd?: number } = {}) => ({
  type: "run.offer",
  offerId: `30000000-0000-4000-8000-00000000000${n}`,
  runId: `40000000-0000-4000-8000-00000000000${n}`,
  attempt: o.attempt ?? 1,
  generation: o.generation ?? 1,
  deadline: new Date(clock.now() + (o.deadlineMs ?? 60_000)).toISOString(),
  envelope: envelope(),
  mcp: mcp(),
  ...(o.billing !== undefined ? { billing: o.billing } : {}),
  ...(o.budgetUsd !== undefined ? { budgetUsd: o.budgetUsd } : {}),
});

describe("the client", () => {
  it("EXT-27: a FIRST socket that never says hello or ready is given up after the local cancel's 30 s and replaced — never waited on for good", async () => {
    const { client, links, clock, events } = setup();
    await client.start();
    assert.equal(links.length, 1);
    clock.advance(29_000);
    assert.equal(links[0]!.closed, false);
    clock.advance(2_000);
    assert.equal(links[0]!.closed, true, "given up");
    assert.ok(events.some((e) => e.type === "socket_given_up"));
    clock.advance(2_000);
    await tick();
    assert.equal(links.length, 2, "replaced");
    client.stop();
  });

  it("authenticates by signing the hello's nonce, then heartbeats at once (no runs)", async () => {
    const { client, links, clock } = setup();
    await client.start();
    await handshake(links[0]!, clock, 7);
    assert.equal(client.socketSeq, 7);
    assert.ok(client.ready);
    assert.deepEqual(links[0]!.sent.at(-1), { type: "heartbeat", runs: [] });
    client.stop();
  });

  it("NEVER starts the product before run.accepted: an offer is accepted (with its offer, run and attempt), the product starts only on run.accepted", async () => {
    const { client, links, clock, product } = setup();
    await client.start();
    const l = links[0]!;
    await handshake(l, clock, 1);
    const o = offer(clock, 1);
    l.deliver(o);
    await tick();
    assert.deepEqual(l.sent.at(-1), { type: "run.accept", offerId: o.offerId, runId: o.runId, attempt: 1 });
    clock.advance(20_000);
    await tick();
    assert.equal(product.starts.length, 0, "not before run.accepted");
    // A run.accepted for an offer this client never accepted starts nothing.
    l.deliver({ type: "run.accepted", offerId: "30000000-0000-4000-8000-000000000099", leaseUntil: new Date(clock.now() + 45_000).toISOString() });
    await tick();
    assert.equal(product.starts.length, 0);
    l.deliver({ type: "run.accepted", offerId: o.offerId, leaseUntil: new Date(clock.now() + 45_000).toISOString() });
    await tick();
    assert.equal(product.starts.length, 1);
    assert.equal(product.starts[0]!.runId, o.runId);
    assert.deepEqual(product.starts[0]!.envelope, o.envelope);
    // Answered with its fences.
    product.finish(o.runId, { ok: true, text: "ANSWER", truncated: false });
    await tick();
    assert.deepEqual(l.sent.at(-1), { type: "run.result", offerId: o.offerId, runId: o.runId, attempt: 1, text: "ANSWER", truncated: false });
    // A second run.accepted of the same offer starts nothing again.
    l.deliver({ type: "run.accepted", offerId: o.offerId, leaseUntil: new Date(clock.now() + 45_000).toISOString() });
    await tick();
    assert.equal(product.starts.length, 1);
    client.stop();
  });

  it("key billing: who may pay goes to the product with the budget; a key run is never accepted by a window without a key; an unknown payer is no offer", async () => {
    const { client, links, clock, product, events } = setup();
    await client.start();
    const l = links[0]!;
    await handshake(l, clock, 1);
    product.key = false;
    l.deliver(offer(clock, 1, { billing: "key", budgetUsd: 0.2 }));
    l.deliver(offer(clock, 2, { billing: "card" }));
    await tick();
    assert.equal(l.sent.filter((f) => f.type === "run.accept").length, 0);
    assert.ok(events.some((e) => e.type === "offer_dropped" && e.why === "billing"));
    product.key = true;
    const o = offer(clock, 3, { billing: "key", budgetUsd: 0.2 });
    l.deliver(o);
    await tick();
    l.deliver({ type: "run.accepted", offerId: o.offerId, leaseUntil: new Date(clock.now() + 45_000).toISOString() });
    await tick();
    assert.deepEqual([product.starts[0]!.billing, product.starts[0]!.budgetUsd], ["key", 0.2]);
    // What the launch read goes with its end: the payer seen and the reported cost; a failure only the cost.
    product.finish(o.runId, { ok: true, text: "ANSWER", truncated: false, seen: "key", costUsd: 0.0123 });
    await tick();
    assert.deepEqual(l.sent.at(-1), { type: "run.result", offerId: o.offerId, runId: o.runId, attempt: 1, text: "ANSWER", truncated: false, seen: "key", costUsd: 0.0123 });
    const f = offer(clock, 4, { billing: "owner" });
    l.deliver(f);
    await tick();
    l.deliver({ type: "run.accepted", offerId: f.offerId, leaseUntil: new Date(clock.now() + 45_000).toISOString() });
    await tick();
    assert.equal(product.starts[1]!.billing, "owner");
    assert.equal(product.starts[1]!.budgetUsd, null);
    product.finish(f.runId, { ok: false, code: "key_refused", costUsd: 0 });
    await tick();
    assert.deepEqual(l.sent.at(-1), { type: "run.failed", offerId: f.offerId, runId: f.runId, attempt: 1, code: "key_refused", costUsd: 0 });
    client.stop();
  });

  it("an offer from a site before key billing (no billing) is today's launch: the login", async () => {
    const { client, links, clock, product } = setup();
    await client.start();
    const l = links[0]!;
    await handshake(l, clock, 1);
    const o = offer(clock, 1);
    l.deliver(o);
    await tick();
    l.deliver({ type: "run.accepted", offerId: o.offerId, leaseUntil: new Date(clock.now() + 45_000).toISOString() });
    await tick();
    assert.equal(product.starts[0]!.billing, "subscription");
    client.stop();
  });

  it("drops a stale offer: another generation, a past deadline, an attempt not newer than one seen, a run it is running — none accepted", async () => {
    const { client, links, clock, product } = setup();
    await client.start();
    const l = links[0]!;
    await handshake(l, clock, 1);
    const accepts = () => l.sent.filter((f) => f.type === "run.accept").length;
    l.deliver(offer(clock, 1, { generation: 2 }));
    l.deliver(offer(clock, 2, { deadlineMs: -1_000 }));
    l.deliver({ ...offer(clock, 3), offerId: "not an id" });
    await tick();
    assert.equal(accepts(), 0);
    const o = offer(clock, 4, { attempt: 3 });
    l.deliver(o);
    await tick();
    assert.equal(accepts(), 1);
    l.deliver({ ...offer(clock, 4, { attempt: 2 }), offerId: "30000000-0000-4000-8000-000000000044" });
    await tick();
    assert.equal(accepts(), 1, "an older attempt of a run seen");
    l.deliver({ type: "run.accepted", offerId: o.offerId, leaseUntil: "x" });
    await tick();
    assert.equal(product.starts.length, 1);
    l.deliver({ ...offer(clock, 4, { attempt: 4 }), offerId: "30000000-0000-4000-8000-000000000045" });
    await tick();
    assert.equal(accepts(), 1, "a run running here is never accepted twice");
    client.stop();
  });

  it("a reconnect keeps a running run's lease: the new socket's first frame after auth is a heartbeat naming the run; the product is not killed; an answer finished meanwhile is sent only once the ack moved it", async () => {
    const { client, links, clock, product, events } = setup();
    await client.start();
    const a = links[0]!;
    await handshake(a, clock, 1);
    const o = offer(clock, 1);
    a.deliver(o);
    await tick();
    a.deliver({ type: "run.accepted", offerId: o.offerId, leaseUntil: "x" });
    await tick();
    a.drop();
    await tick();
    product.finish(o.runId, { ok: true, text: "DONE-WHILE-AWAY", truncated: false });
    await tick();
    assert.ok(events.some((e) => e.type === "result_held"));
    clock.advance(1_300);
    await tick();
    const b = links[1]!;
    assert.ok(b, "reconnected (1 s ±20 %)");
    await handshake(b, clock, 2);
    const afterAuth = b.sent.slice(b.sent.findIndex((f) => f.type === "auth") + 1);
    assert.deepEqual(afterAuth[0], { type: "heartbeat", runs: [{ offerId: o.offerId, runId: o.runId, attempt: 1 }] });
    assert.equal(product.kills.length, 0);
    assert.ok(!b.types().includes("run.result"), "not before the ack moved it");
    b.deliver({ type: "heartbeat.ack", runs: [{ offerId: o.offerId, leaseUntil: "x" }], stale: [] });
    await tick();
    assert.deepEqual(b.sent.at(-1), { type: "run.result", offerId: o.offerId, runId: o.runId, attempt: 1, text: "DONE-WHILE-AWAY", truncated: false });
    client.stop();
  });

  it("a result SENT but not acknowledged is kept: lost with its socket, it is resent once the next socket's ack moved the run — once; run.done or run.stale forgets it (review #23)", async () => {
    const { client, links, clock, product } = setup();
    await client.start();
    const a = links[0]!;
    await handshake(a, clock, 1);
    const accepted = async (l: Link, n: number) => {
      const o = offer(clock, n);
      l.deliver(o);
      await tick();
      l.deliver({ type: "run.accepted", offerId: o.offerId, leaseUntil: "x" });
      await tick();
      return o;
    };
    const o1 = await accepted(a, 1);
    const o2 = await accepted(a, 2);
    product.finish(o1.runId, { ok: true, text: "PAID-1", truncated: false });
    product.finish(o2.runId, { ok: true, text: "PAID-2", truncated: false });
    await tick();
    const result = (o: typeof o1, text: string) => ({ type: "run.result", offerId: o.offerId, runId: o.runId, attempt: 1, text, truncated: false });
    assert.deepEqual(a.sent.filter((f) => f.type === "run.result"), [result(o1, "PAID-1"), result(o2, "PAID-2")]);
    // The same socket's next acks resend nothing (the site has it, or will answer it).
    a.deliver({ type: "heartbeat.ack", runs: [{ offerId: o1.offerId, leaseUntil: "x" }, { offerId: o2.offerId, leaseUntil: "x" }], stale: [] });
    await tick();
    assert.equal(a.sent.filter((f) => f.type === "run.result").length, 2);
    // The socket drops before either is acknowledged.
    a.drop();
    await tick();
    clock.advance(1_300);
    await tick();
    const b = links[1]!;
    await handshake(b, clock, 2);
    assert.deepEqual(b.sent.at(-1), { type: "heartbeat", runs: [o1, o2].map((o) => ({ offerId: o.offerId, runId: o.runId, attempt: 1 })) });
    assert.ok(!b.types().includes("run.result"), "not before the ack moved it");
    b.deliver({ type: "heartbeat.ack", runs: [{ offerId: o1.offerId, leaseUntil: "x" }], stale: [o2.offerId] });
    await tick();
    assert.deepEqual(b.sent.filter((f) => f.type === "run.result"), [result(o1, "PAID-1")], "resent once; the stale one forgotten");
    b.deliver({ type: "heartbeat.ack", runs: [{ offerId: o1.offerId, leaseUntil: "x" }], stale: [] });
    await tick();
    assert.equal(b.sent.filter((f) => f.type === "run.result").length, 1, "not again on the same socket");
    b.deliver({ type: "run.done", offerId: o1.offerId, outcome: "done" });
    await tick();
    assert.equal(client.runs, 0);
    client.heartbeat();
    assert.deepEqual(b.sent.at(-1), { type: "heartbeat", runs: [] });
    client.stop();
  });

  it("run.cancel and run.stale kill the product; an ack naming it stale kills it; no ack for 30 s kills it and replaces the socket", async () => {
    const { client, links, clock, product } = setup();
    await client.start();
    const l = links[0]!;
    await handshake(l, clock, 1);
    const run = async (n: number) => {
      const o = offer(clock, n);
      l.deliver(o);
      await tick();
      l.deliver({ type: "run.accepted", offerId: o.offerId, leaseUntil: "x" });
      await tick();
      return o;
    };
    const o1 = await run(1);
    l.deliver({ type: "run.cancel", offerId: o1.offerId, reason: "timeout" });
    await tick();
    assert.deepEqual(product.kills.at(-1), { runId: o1.runId, why: "cancel" });
    const o2 = await run(2);
    l.deliver({ type: "run.stale", offerId: o2.offerId });
    await tick();
    assert.deepEqual(product.kills.at(-1), { runId: o2.runId, why: "stale" });
    const o3 = await run(3);
    l.deliver({ type: "heartbeat.ack", runs: [], stale: [o3.offerId] });
    await tick();
    assert.deepEqual(product.kills.at(-1), { runId: o3.runId, why: "stale" });
    // Nothing is said for a killed run: no result, no failure.
    assert.ok(!l.types().includes("run.result") && !l.types().includes("run.failed"));
    const o4 = await run(4);
    l.deliver({ type: "heartbeat.ack", runs: [{ offerId: o4.offerId, leaseUntil: "x" }], stale: [] });
    clock.advance(30_500);
    await tick();
    assert.equal(product.kills.length, 3, "30 s is not yet over 30 s");
    clock.advance(1_000);
    await tick();
    assert.deepEqual(product.kills.at(-1), { runId: o4.runId, why: "lost" });
    assert.ok(l.closed, "the socket given up");
    client.stop();
  });

  it("a product failure is reported with its code and fences; a cancelled end says nothing", async () => {
    const { client, links, clock, product } = setup();
    await client.start();
    const l = links[0]!;
    await handshake(l, clock, 1);
    const o = offer(clock, 1);
    l.deliver(o);
    await tick();
    l.deliver({ type: "run.accepted", offerId: o.offerId, leaseUntil: "x" });
    await tick();
    product.finish(o.runId, { ok: false, code: "self_check_failed" });
    await tick();
    assert.deepEqual(l.sent.at(-1), { type: "run.failed", offerId: o.offerId, runId: o.runId, attempt: 1, code: "self_check_failed" });
    client.stop();
  });

  it("an answer of no text, or white space alone, from any product is never a result: run.failed {empty_answer}, its reported cost kept (found live 2026-12-11)", async () => {
    const { client, links, clock, product, events } = setup();
    await client.start();
    const l = links[0]!;
    await handshake(l, clock, 1);
    for (const [n, end, cost] of [
      [1, { ok: true, text: "", truncated: false, seen: "subscription" }, {}],
      [2, { ok: true, text: " \n\t　", truncated: false, seen: "key", costUsd: 0.25 }, { costUsd: 0.25 }],
    ] as const) {
      const o = offer(clock, n);
      l.deliver(o);
      await tick();
      l.deliver({ type: "run.accepted", offerId: o.offerId, leaseUntil: "x" });
      await tick();
      product.finish(o.runId, end);
      await tick();
      assert.deepEqual(l.sent.at(-1), { type: "run.failed", offerId: o.offerId, runId: o.runId, attempt: 1, code: "empty_answer", ...cost });
    }
    assert.ok(!l.sent.some((f) => f.type === "run.result"));
    // (Said on this computer as a failure, never an answer: no key is kept for it.)
    assert.ok(!events.some((e) => e.type === "answered"));
    client.stop();
  });

  it("a killed launch whose product had already said its cost reports that cost once, as `cancelled` — never its answer; without a cost, nothing (key billing, 2026-12-08)", async () => {
    const { client, links, clock, product } = setup();
    await client.start();
    const l = links[0]!;
    await handshake(l, clock, 1);
    const run = async (n: number) => {
      const o = offer(clock, n, { billing: "key", budgetUsd: 0.2 });
      l.deliver(o);
      await tick();
      l.deliver({ type: "run.accepted", offerId: o.offerId, leaseUntil: "x" });
      await tick();
      return o;
    };
    // Its last event (the answer with the cost) came just before the site's cancel: only the cost is said.
    const o1 = await run(1);
    product.killEnd = { ok: true, text: "已经写完的回答", truncated: false, seen: "key", costUsd: 0.0123 };
    l.deliver({ type: "run.cancel", offerId: o1.offerId, reason: "interjection" });
    await tick();
    await tick();
    assert.deepEqual(l.sent.filter((f) => f.type === "run.failed" || f.type === "run.result"), [
      { type: "run.failed", offerId: o1.offerId, runId: o1.runId, attempt: 1, code: "cancelled", costUsd: 0.0123 },
    ]);
    // Killed before the product said any cost (Claude Code's ordinary case): nothing is said — the site counts the budget.
    product.killEnd = null;
    const o2 = await run(2);
    l.deliver({ type: "run.stale", offerId: o2.offerId });
    await tick();
    await tick();
    assert.equal(l.sent.filter((f) => f.type === "run.failed" || f.type === "run.result").length, 1);
    client.stop();
  });

  it("4409 (another window took over): the product is killed and the client stops for good — no reconnect", async () => {
    const { client, links, clock, product, events } = setup();
    await client.start();
    const l = links[0]!;
    await handshake(l, clock, 1);
    const o = offer(clock, 1);
    l.deliver(o);
    await tick();
    l.deliver({ type: "run.accepted", offerId: o.offerId, leaseUntil: "x" });
    await tick();
    l.end(4409, true);
    await tick();
    assert.equal(product.kills.length, 1);
    clock.advance(120_000);
    await tick();
    assert.equal(links.length, 1);
    assert.ok(client.stopped);
    assert.ok(events.some((e) => e.type === "stopped" && e.code === 4409));
  });

  it("keeps only the last close and a count — a long-lived window does not grow a history per reconnect (review #29)", async () => {
    const { client, links, clock } = setup();
    await client.start();
    for (let i = 0; i < 5; i++) {
      await handshake(links[i]!, clock, i + 1);
      links[i]!.end(i === 4 ? 1011 : 1006, i === 4);
      await tick();
      clock.advance(120_000);
      await tick();
    }
    assert.equal(client.closeCount, 5);
    assert.deepEqual(client.lastClose, { code: 1011, clean: true });
    assert.ok(!("closes" in client), "no per-close array");
    client.stop();
  });

  it("a run whose processes could not be seen gone is said (kill_failed event) even when the site had cancelled it (review #13)", async () => {
    const { client, links, clock, product, events } = setup();
    await client.start();
    const l = links[0]!;
    await handshake(l, clock, 1);
    const o = offer(clock, 1);
    l.deliver(o);
    await tick();
    l.deliver({ type: "run.accepted", offerId: o.offerId, leaseUntil: "x" });
    await tick();
    product.failKill = true;
    l.deliver({ type: "run.cancel", offerId: o.offerId, reason: "timeout" });
    await tick();
    assert.ok(events.some((e) => e.type === "kill_failed" && e.offerId === o.offerId));
    assert.ok(!l.types().includes("run.failed"), "the site's own cancel: nothing reported to it");
    client.stop();
  });

  it("stop() kills every running product", async () => {
    const { client, links, clock, product } = setup();
    await client.start();
    const l = links[0]!;
    await handshake(l, clock, 1);
    const o = offer(clock, 1);
    l.deliver(o);
    await tick();
    l.deliver({ type: "run.accepted", offerId: o.offerId, leaseUntil: "x" });
    await tick();
    client.stop();
    assert.equal(product.kills.length, 1);
  });
});
