import fastifyWebsocket from "@fastify/websocket";
import Fastify, { type FastifyInstance } from "fastify";
import { generateKeyPairSync, type KeyObject } from "node:crypto";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StubClient, type StubClock, type StubEvent } from "../../connector-stub/stub.mjs";
import { E11Connector } from "../../connector/testing/e11.ts";
import { writeAsks, type Ask } from "../src/agents/external/authority.ts";
import { ExternalHub } from "../src/agents/external/hub.ts";
import { standingSql } from "../src/agents/external/kind.ts";
import { CONNECTOR_WS_PATH, MAX_CONNECTOR_FRAME, registerConnectorSocket } from "../src/agents/external/socket.ts";
import { createWaitingSeam } from "../src/agents/external/waiting.ts";
import { createAgentPort } from "../src/agents/port-impl.ts";
import { retryable } from "../src/agents/runs.ts";
import type { Config } from "../src/config.ts";
import { runEnded } from "../src/errands/engine.ts";
import { errandsNotBuilt, type ErrandsDeps } from "../src/errands/seams.ts";
import { hermetic } from "./errands-b-config.ts";
import { signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";

/**
 * External Agents, experiment E11 (design 2026-12-01 revision 4, §10.1; §2.2, §2.4, §4.2): THE STUB CLIENT (app/connector-stub) AGAINST
 * THE REAL HUB — the real socket route (agents/external/socket.ts) on a real WebSocket server of its own, the real hub (hub.ts) and sweep
 * (sweep.ts) on real rows; the stub speaks over a real TCP socket. Each scenario asserts what the DESIGN says: who holds the lease, which
 * fence wins, what the owner is told (the run's status and error; 重试 = `retryable`), that no run is executed twice (the stub's vendor
 * counts its starts) and none is lost silently (every run ends done, or failed with an error the owner sees, or stays queued under its
 * stored deadline).
 *
 * TIME, without sleeping:
 *  - the STUB runs on a manual clock (its 15 s heartbeat, 30 s local cancel, reconnect back-off, a closed lid's N seconds);
 *  - the SERVER's in-process timers (socket.ts's 45 s idle close, `ws`'s 30 s wait for a close frame) run on vitest's fake `setTimeout`
 *    in the scenarios that need them (`serverTimers`), advanced in step with the stub's clock;
 *  - POSTGRES's clock cannot be faked: the 60 s offer, the 45 s lease and the 12 h deadline are crossed by moving the stored times back
 *    (`offered_at`, `lease_until`, `created_at` / `deadline_at`), exactly as long as the scenario's elapsed time says.
 * The two scenarios once marked FINDING (`it.fails`) pass since wiring task H1: F1 (the 45 s silence terminates and detaches at once) and
 * F2 (an offer's fence refuses a run past its stored deadline).
 *
 * THE CLIENT IS A PARAMETER (wiring 2026-12-08 §4, row C1): every scenario runs against the stub AND against the real connector
 * (app/connector: its protocol client with E11's faults, testing/e11.ts; its product a vendor on the scenario's clock — the real product's
 * launch is tested against a fake `claude` in app/connector/tests).
 */
const { app, db } = useApp({ ...hermetic(SITE_ENV, { social: { enabled: true } }), agentWorker: false });
const errands: ErrandsDeps = { ...errandsNotBuilt, runEnded, acceptOpening: async () => "held", afterCommit: () => {} };
const quiet = { info: () => {}, warn: () => {}, error: () => {} };

/** One site process: its hub and its socket route on a port of its own. A restart is `close()` then a new `site()`. */
interface Site {
  hub: ExternalHub;
  url: string;
  close(): Promise<void>;
}
const sites = new Set<Site>();
/** A client the scenarios drive: the stub, or the real connector with the stub's surface. */
type Client = StubClient | E11Connector;
type ClientInit = { url: string; key: Paired["key"]; clock: StubClock; vendorMs: number; onEvent: (e: StubEvent) => void };
const CLIENTS: Array<[string, (o: ClientInit) => Client]> = [
  ["the stub (app/connector-stub)", (o) => new StubClient(o)],
  ["haiyo-connect (app/connector)", (o) => new E11Connector(o)],
];
const stubs = new Set<Client>();
/** The running scenario's clock: its client's manual clock once one is made (`stub`), real time before. */
let scenarioNow: () => number = Date.now;
afterEach(() => void (scenarioNow = Date.now));

async function site(): Promise<Site> {
  const seam = createWaitingSeam(standingSql, { push: { waitingLeft: () => {} }, log: quiet as never, db: app.deps.db });
  const config = {
    ...app.deps.config,
    errands: { ...app.deps.config.errands, enabled: true },
    social: { ...app.deps.config.social, enabled: true },
    external: seam,
  } as Config & { external: typeof seam };
  const { conversations, reads } = app.deps;
  const port = createAgentPort({ db: app.deps.db, config, blobs: app.deps.blobs, realtime: app.realtime, conversations, reads, log: quiet, errands });
  const hub = new ExternalHub({ db: app.deps.db, config, port, log: quiet });
  const server: FastifyInstance = Fastify();
  await server.register(fastifyWebsocket, { options: { maxPayload: MAX_CONNECTOR_FRAME } });
  // The frame budget's 15 s period on the scenario's clock (B4): the client's heartbeats come by that clock, many to a real second.
  registerConnectorSocket(server, { db: app.deps.db, hub, log: quiet, minVersion: "1.2.0", now: () => scenarioNow() });
  await server.listen({ port: 0, host: "127.0.0.1" });
  const s: Site = {
    hub,
    url: `ws://127.0.0.1:${(server.server.address() as AddressInfo).port}${CONNECTOR_WS_PATH}`,
    close: async () => {
      sites.delete(s);
      hub.stop();
      for (const c of server.websocketServer?.clients ?? []) c.terminate();
      await server.close();
    },
  };
  sites.add(s);
  return s;
}

afterEach(async () => {
  vi.useRealTimers();
  for (const c of stubs) c.stop();
  stubs.clear();
  for (const s of [...sites]) await s.close();
});

/** The stub's manual clock: `advance` fires its due timers in order. */
function manualClock(): StubClock & { advance(ms: number): void } {
  let now = Date.now();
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

/** What the stubs of the running scenario saw (event types and close codes only), for a timeout's message. */
const trace: string[] = [];
afterEach(() => void (trace.length = 0));

/** Real time for I/O to happen (setImmediate is never faked here). */
async function io(ms = 15): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) await new Promise((r) => setImmediate(r));
}
async function waitUntil(pred: () => boolean | Promise<boolean>, what: string, ms = 8_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await pred())) {
    if (Date.now() > end) throw new Error(`timed out: ${what}; the stubs saw ${trace.slice(-30).join(" ")}`);
    await io(10);
  }
}

/** The server's in-process timers on fake `setTimeout` (installed before the stub connects, so socket.ts's idle timer is fake). */
let serverFake = false;
function serverTimers(): void {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  serverFake = true;
}
/** `ms` pass for the stub and (when faked) the server's timers, in 1 s steps with real I/O between. */
async function elapse(clock: ReturnType<typeof manualClock>, ms: number, step = 1_000): Promise<void> {
  for (let done = 0; done < ms; done += step) {
    const d = Math.min(step, ms - done);
    clock.advance(d);
    if (serverFake) await vi.advanceTimersByTimeAsync(d);
    await io();
  }
}
afterEach(() => {
  serverFake = false;
});

let n = 0;
interface Paired {
  owner: Actor;
  agentId: string;
  own: string;
  connectionId: string;
  key: { connectionId: string; generation: number; privateKey: KeyObject };
}
/** An owner, their external Agent on a paired computer (a real Ed25519 key, as pairing binds it). */
async function paired(): Promise<Paired> {
  const owner = await signUp(app, `exe11${++n}x${Math.floor(Math.random() * 1e6)}`);
  const made = (await mustCreateAgent(app, owner)) as { id: string; conversationId: string };
  await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [made.id]);
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
  const c = await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key) values ($1, 'connector', 'laptop', $2) returning id", [owner.id, raw]);
  const connectionId = c.rows[0]!.id;
  await db.query("insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form) values ($1, $2, 'claude_code', 'local', 'cli', 'key', 'key', 'full')", [
    made.id,
    connectionId,
  ]);
  return { owner, agentId: made.id, own: made.conversationId, connectionId, key: { connectionId, generation: 1, privateKey } };
}

/** The owner's message in their Agent's own conversation and the run answering it (queued, as runs.ts queues it, with its ask). */
async function ownRun(p: Paired, o: { agoHours?: number } = {}): Promise<string> {
  const said = await db.query<{ seq: string }>(
    `with c as (update conversations set seq = seq + 1 where id = $1 returning seq)
     insert into messages (conversation_id, seq, sender_id, kind, body) select $1, c.seq, $2, 'text', '{"text":"E11-OWNER-ASKS"}'::jsonb from c returning seq::text as seq`,
    [p.own, p.owner.id],
  );
  const seq = Number(said.rows[0]!.seq);
  const { rows } = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, caller_id, call_seqs, covers_seq, triggered_by, created_at)
     values ('reply', $1, $2, $3, 'queued', 'own', $3, array[$4::bigint], $4, 'human', now() - make_interval(hours => $5)) returning id`,
    [p.own, p.agentId, p.owner.id, seq, o.agoHours ?? 0],
  );
  const id = rows[0]!.id;
  const asks: Ask[] = [{ seq, rev: null, kind: "owner_message", authorisedBy: p.owner.id, caller: { id: p.owner.id, lane: "own" }, via: "human", errand: null }];
  await db.tx((t) => writeAsks(t, id, asks, "new"));
  return id;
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
type Row = { status: string; error: string | null; offer_id: string | null; attempt: number; offers: number; socket_seq: string | null; holds_lease: boolean };
const rowOf = async (id: string): Promise<Row> =>
  (
    await fresh<Row>(
      `select status, error, offer_id::text as offer_id, attempt, offers, socket_seq::text as socket_seq,
              coalesce(status = 'running' and lease_until > clock_timestamp(), false) as holds_lease
         from agent_runs where id = $1`,
      [id],
    )
  )[0]!;
const posted = async (p: Paired): Promise<number> => (await fresh("select 1 from messages where conversation_id = $1 and sender_id = $2", [p.own, p.agentId])).length;

/** Time travel for Postgres: the run's stored times moved back by `secs` (the offer, the lease, the queueing and its deadline). */
const offerAged = (id: string, secs: number) => db.query("update agent_runs set offered_at = offered_at - make_interval(secs => $2) where id = $1", [id, secs]);
const leaseLapsed = (id: string) =>
  db.query("update agent_runs set lease_until = clock_timestamp() - interval '1 second', accepted_at = accepted_at - interval '46 seconds' where id = $1", [id]);

describe.each(CLIENTS)("E11 against %s", (_client, make) => {
  function stub(p: Paired, url: string, o: { vendorMs?: number } = {}): { c: Client; clock: ReturnType<typeof manualClock>; events: StubEvent[] } {
    const clock = manualClock();
    scenarioNow = clock.now;
    const events: StubEvent[] = [];
    const c = make({
      url,
      key: p.key,
      clock,
      vendorMs: o.vendorMs ?? 1_000,
      onEvent: (e) => {
        events.push(e);
        trace.push(e.type === "socket_closed" ? `closed:${String(e.code)}` : e.type);
      },
    });
    stubs.add(c);
    return { c, clock, events };
  }
  /**
   * A closed lid for `ms`: the client frozen AND its reconnect held (a sleeping machine runs no timer at all; the freeze stops its
   * reading, writing, heartbeat and watchdog, not its reconnect — and since F1 the site terminates the silent socket at 45 s, which the
   * frozen client would otherwise answer with a new socket while "asleep"). `woken()`, called once the freeze is over: the reconnect is
   * released, and a socket lost while asleep is replaced at once, as the client's first back-off step would.
   */
  function lid(c: Client, ms: number): { woken(): Promise<void> } {
    c.faults.reconnect = false;
    c.freeze(ms);
    return {
      async woken() {
        c.faults.reconnect = true;
        if (c.ready) return;
        // The lost socket's last ack belongs to it: the watchdog (which ran at wake) must not give up the new socket before its `ready`.
        c.lastAck = null;
        await c.connect();
      },
    };
  }
  const offersOf = (c: Client, runId: string) => (c.frames as Array<{ type: string; [field: string]: any }>).filter((f) => f.type === "run.offer" && f.runId === runId);
  const startsOf = (c: Client, runId: string) => c.vendor.starts.get(runId) ?? 0;
  const killsOf = (c: Client, runId: string) => c.vendor.kills.get(runId) ?? 0;

  describe("E11 — a closed lid mid-offer", () => {
    it("lid shut for 20 s right as the offer came: on wake the offer still holds (60 s) — accepted, executed once, posted once", async () => {
      const s = await site();
      const p = await paired();
      const run = await ownRun(p);
      const { c, clock } = stub(p, s.url);
      c.faults.neverAccept = true;
      await c.start();
      await waitUntil(() => offersOf(c, run).length === 1, "the offer");
      const offer = offersOf(c, run)[0]!;
      c.freeze(20_000);
      await elapse(clock, 20_000);
      c.faults.neverAccept = false;
      c.accept(offer);
      await waitUntil(() => startsOf(c, run) === 1, "the vendor started");
      expect(await rowOf(run)).toMatchObject({ status: "running", attempt: 1, holds_lease: true, socket_seq: String(c.socketSeq) });
      await elapse(clock, 1_000);
      await waitUntil(async () => (await rowOf(run)).status === "done", "done");
      expect(await posted(p)).toBe(1);
      expect(startsOf(c, run)).toBe(1);
    });

    it("lid shut for 90 s: the site terminates the silent socket (45 s, F1), the offer expires (60 s); on wake the client reconnects, the run is offered again (new offerId, attempt 2) and executed once; the old offer's accept is stale", async () => {
      serverTimers();
      const s = await site();
      const p = await paired();
      const run = await ownRun(p);
      const { c, clock } = stub(p, s.url);
      c.faults.neverAccept = true;
      await c.start();
      await waitUntil(() => offersOf(c, run).length === 1, "the offer");
      const first = offersOf(c, run)[0]!;
      const shut = lid(c, 90_000);
      await elapse(clock, 80_000);
      await waitUntil(() => !s.hub.online(p.connectionId), "the site took it offline");
      await offerAged(run, 90);
      // Nobody holds it meanwhile: queued, no lease.
      expect(await rowOf(run)).toMatchObject({ status: "queued", attempt: 1, holds_lease: false });
      c.faults.neverAccept = false;
      await elapse(clock, 10_000);
      await shut.woken();
      await elapse(clock, 2_000);
      await waitUntil(() => offersOf(c, run).length === 2, "the second offer");
      const second = offersOf(c, run)[1]!;
      expect(second.offerId).not.toBe(first.offerId);
      expect(second.attempt).toBe(2);
      await waitUntil(() => startsOf(c, run) === 1, "the vendor started");
      c.sendRaw({ type: "run.accept", offerId: first.offerId, runId: run, attempt: 1 });
      await waitUntil(() => c.frames.some((f) => f.type === "run.stale" && f.offerId === first.offerId), "the old offer stale");
      await elapse(clock, 1_000);
      await waitUntil(async () => (await rowOf(run)).status === "done", "done");
      expect(await posted(p)).toBe(1);
      expect(startsOf(c, run)).toBe(1);
    }, 60_000);
  });

  describe("E11 — a closed lid mid-run", () => {
    it("lid shut for 20 s while the vendor runs: on wake the last ack is < 30 s old, the heartbeat renews the lease (45 s) — posted once", async ({ signal }) => {
      // The scenario has three instants at which the client must hear from the site. Keep its clock still until
      // each one is observed. A slow socket or a busy database takes none of the vendor's minute, and the test
      // runner alone bounds a missing event. In particular do not race a second, eight-second clock or open a new
      // database connection on every poll for completion: run.done is sent after both commits (hub.ts).
      const until = async (seen: () => boolean) => {
        while (!seen()) {
          signal.throwIfAborted();
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      };
      const s = await site();
      const p = await paired();
      const run = await ownRun(p);
      const { c, clock } = stub(p, s.url, { vendorMs: 60_000 });
      await c.start();
      await until(() => startsOf(c, run) === 1 && c.count("heartbeat.ack") >= 1);
      clock.advance(15_000);
      await until(() => c.count("heartbeat.ack") >= 2);
      c.freeze(20_000);
      clock.advance(20_000);
      await until(() => c.count("heartbeat.ack") >= 3);
      expect(killsOf(c, run)).toBe(0);
      expect(await rowOf(run)).toMatchObject({ status: "running", holds_lease: true });
      clock.advance(26_000);
      await until(() => c.count("run.done") === 1);
      expect((await rowOf(run)).status).toBe("done");
      expect(await posted(p)).toBe(1);
      expect(startsOf(c, run)).toBe(1);
    });

    it("lid shut for 100 s while the vendor runs: the lease lapses (45 s) → the sweep fails it agent_lost (重试 for the owner), never re-offered; on wake the client kills the vendor (no ack for > 30 s) and posts nothing", async () => {
      serverTimers();
      const s = await site();
      const p = await paired();
      const run = await ownRun(p);
      const { c, clock, events } = stub(p, s.url, { vendorMs: 300_000 });
      await c.start();
      await waitUntil(() => startsOf(c, run) === 1, "accepted");
      const shut = lid(c, 100_000);
      await elapse(clock, 80_000);
      await waitUntil(() => !s.hub.online(p.connectionId), "the site took it offline");
      await leaseLapsed(run);
      expect(await s.hub.sweep()).toBe(1);
      const ended = await rowOf(run);
      expect(ended).toMatchObject({ status: "failed", error: "agent_lost", holds_lease: false });
      expect(retryable({ status: ended.status as never, error: ended.error })).toBe(true);
      await elapse(clock, 25_000);
      expect(events.some((e) => e.type === "local_cancel" && e.why === "no_ack")).toBe(true);
      expect(killsOf(c, run)).toBe(1);
      await shut.woken();
      await waitUntil(() => c.ready && c.count("ready") === 2, "reconnected");
      await s.hub.sweep();
      await io(100);
      expect(offersOf(c, run)).toHaveLength(1);
      expect(await posted(p)).toBe(0);
      expect(startsOf(c, run)).toBe(1);
    }, 60_000);
  });

  describe("E11 — a half-open socket", () => {
    it("the client vanished without a FIN (TCP still up): socket.ts closes it after 45 s silent; the hub forgets it once ws's close wait (30 s) destroys it", async () => {
      serverTimers();
      const s = await site();
      const p = await paired();
      const { c, clock } = stub(p, s.url);
      await c.start();
      await waitUntil(() => c.ready, "ready");
      c.halfOpen();
      await elapse(clock, 44_000);
      expect(s.hub.online(p.connectionId)).toBe(true);
      await elapse(clock, 32_000);
      await waitUntil(() => !s.hub.online(p.connectionId), "offline after the close wait");
    }, 60_000);

    it("F1 (§2.2 'none for 45 s → offline'): a half-open socket is offline 1 s after its 45 s of silence — terminated and detached in the same tick, no wait for a close frame", async () => {
      serverTimers();
      const s = await site();
      const p = await paired();
      const { c, clock } = stub(p, s.url);
      await c.start();
      await waitUntil(() => c.ready, "ready");
      c.halfOpen();
      await elapse(clock, 46_000);
      await io(200);
      expect(s.hub.online(p.connectionId)).toBe(false);
    }, 60_000);

    it("a running run on a half-open socket: its lease lapses (45 s) → agent_lost; run.cancel goes to a socket nobody reads; a reconnect of the same key does not revive it", async () => {
      serverTimers();
      const s = await site();
      const p = await paired();
      const run = await ownRun(p);
      const { c, clock } = stub(p, s.url, { vendorMs: Infinity });
      await c.start();
      await waitUntil(() => startsOf(c, run) === 1, "accepted");
      const offerId = c.frame("run.accepted")!.offerId as string;
      c.halfOpen();
      await elapse(clock, 46_000);
      await leaseLapsed(run);
      await s.hub.sweep();
      expect(await rowOf(run)).toMatchObject({ status: "failed", error: "agent_lost" });
      vi.useRealTimers();
      serverFake = false;
      // The same key comes back (a restarted process): its heartbeat of the old offer is stale; nothing is offered.
      const again = stub(p, s.url);
      await again.c.start();
      await waitUntil(() => again.c.ready, "ready");
      again.c.sendRaw({ type: "heartbeat", runs: [{ offerId }] });
      await waitUntil(() => again.c.frames.some((f) => f.type === "heartbeat.ack" && (f.stale as string[]).includes(offerId)), "stale");
      expect(offersOf(again.c, run)).toHaveLength(0);
      expect(await posted(p)).toBe(0);
    }, 60_000);

    it("half-open seen by the client (it stops reading; the site's acks pile up unread): no ack for 30 s → the vendor is killed locally at 30–31 s — before the 45 s lease — and the socket replaced; the run then ends agent_lost, executed once", async () => {
      const s = await site();
      const p = await paired();
      const run = await ownRun(p);
      const { c, clock, events } = stub(p, s.url, { vendorMs: Infinity });
      await c.start();
      await waitUntil(() => startsOf(c, run) === 1, "accepted");
      await waitUntil(() => c.count("heartbeat.ack") >= 1, "the first ack");
      c.stopReading();
      await elapse(clock, 32_000);
      const cancel = events.find((e) => e.type === "local_cancel" && e.why === "no_ack") as { silentMs: number } | undefined;
      expect(cancel).toBeDefined();
      expect(cancel!.silentMs).toBeGreaterThan(30_000);
      expect(cancel!.silentMs).toBeLessThanOrEqual(31_000);
      expect(cancel!.silentMs).toBeLessThan(45_000);
      expect(killsOf(c, run)).toBe(1);
      // The site still holds the lease (the heartbeats it did receive renewed it) — but no one executes the run.
      expect(await rowOf(run)).toMatchObject({ status: "running", holds_lease: true });
      await elapse(clock, 2_000);
      await waitUntil(() => c.ready && c.count("ready") === 2, "a new socket");
      await leaseLapsed(run);
      await s.hub.sweep();
      expect(await rowOf(run)).toMatchObject({ status: "failed", error: "agent_lost" });
      expect(offersOf(c, run)).toHaveLength(1);
      expect(startsOf(c, run)).toBe(1);
    }, 30_000);
  });

  describe("E11 — two sockets on one key", () => {
    it("a second process with the same key: the first is closed 4409, kills its vendor and does NOT reconnect (no fight); the second is not offered the running run; its lease lapses → agent_lost; executed once", async () => {
      const s = await site();
      const p = await paired();
      const run = await ownRun(p);
      const a = stub(p, s.url, { vendorMs: Infinity });
      await a.c.start();
      await waitUntil(() => startsOf(a.c, run) === 1, "A accepted");
      const b = stub(p, s.url);
      await b.c.start();
      await waitUntil(() => b.c.ready, "B ready");
      expect(b.c.socketSeq).toBe(a.c.socketSeq! + 1);
      await waitUntil(() => a.c.closes.some((x) => x.code === 4409), "A closed 4409");
      expect(killsOf(a.c, run)).toBe(1);
      await elapse(a.clock, 70_000);
      await elapse(b.clock, 1_000);
      expect(a.c.count("ready")).toBe(1);
      expect(b.c.closes).toEqual([]);
      expect(s.hub.online(p.connectionId)).toBe(true);
      expect(offersOf(b.c, run)).toHaveLength(0);
      expect(await rowOf(run)).toMatchObject({ status: "running", socket_seq: String(a.c.socketSeq) });
      await leaseLapsed(run);
      await s.hub.sweep();
      expect(await rowOf(run)).toMatchObject({ status: "failed", error: "agent_lost" });
      expect(await posted(p)).toBe(0);
    });

    it("the replaced socket's late answer (sent before it read its 4409): stale under the fence — nothing posted, the run still running", async () => {
      const s = await site();
      const p = await paired();
      const run = await ownRun(p);
      const a = stub(p, s.url, { vendorMs: Infinity });
      await a.c.start();
      await waitUntil(() => startsOf(a.c, run) === 1, "A accepted");
      const offerId = a.c.frame("run.accepted")!.offerId as string;
      a.c.stopReading();
      const b = stub(p, s.url);
      await b.c.start();
      await waitUntil(() => b.c.ready, "B ready");
      a.c.sendRaw({ type: "run.result", offerId, runId: run, attempt: 1, text: "E11-LATE" });
      await io(300);
      expect(await posted(p)).toBe(0);
      expect(await rowOf(run)).toMatchObject({ status: "running", socket_seq: String(a.c.socketSeq) });
    });

    it("the same process reconnects mid-run (the socket dropped, no close frame): the answer finished meanwhile is held, the new socket's first heartbeat MOVES the run, then it is posted once", async () => {
      const s = await site();
      const p = await paired();
      const run = await ownRun(p);
      const { c, clock, events } = stub(p, s.url, { vendorMs: 500 });
      await c.start();
      await waitUntil(() => startsOf(c, run) === 1, "accepted");
      const firstSeq = c.socketSeq!;
      c.drop();
      await waitUntil(() => c.closes.length === 1, "dropped");
      await elapse(clock, 600, 100);
      expect(events.some((e) => e.type === "result_held")).toBe(true);
      await elapse(clock, 1_500, 100);
      await waitUntil(async () => (await rowOf(run)).status === "done", "done");
      expect(c.socketSeq).toBe(firstSeq + 1);
      expect(await rowOf(run)).toMatchObject({ socket_seq: String(c.socketSeq) });
      expect(await posted(p)).toBe(1);
      expect(startsOf(c, run)).toBe(1);
    });
  });

  describe("E11 — a lost accept, a lost accepted", () => {
    it("a lost run.accept: nobody holds a lease, the run stays queued; the offer holds at 59 s, expires at 61 s and is offered again (new offerId, attempt 2); executed once; the old offer's accept is stale", async () => {
      const s = await site();
      const p = await paired();
      const run = await ownRun(p);
      const { c, clock } = stub(p, s.url);
      c.faults.loseAccept = 1;
      await c.start();
      await waitUntil(() => offersOf(c, run).length === 1, "the offer");
      await io(100);
      expect(await rowOf(run)).toMatchObject({ status: "queued", attempt: 1, holds_lease: false });
      expect(startsOf(c, run)).toBe(0);
      await offerAged(run, 59);
      await s.hub.offerQueued(p.connectionId);
      expect(offersOf(c, run)).toHaveLength(1);
      await offerAged(run, 2);
      await s.hub.offerQueued(p.connectionId);
      await waitUntil(() => offersOf(c, run).length === 2, "offered again");
      const [first, second] = offersOf(c, run);
      expect(second!.offerId).not.toBe(first!.offerId);
      expect(second!.attempt).toBe(2);
      await waitUntil(() => startsOf(c, run) === 1, "accepted");
      c.sendRaw({ type: "run.accept", offerId: first!.offerId, runId: run, attempt: 1 });
      await waitUntil(() => c.frames.some((f) => f.type === "run.stale" && f.offerId === first!.offerId), "stale");
      await elapse(clock, 1_000);
      await waitUntil(async () => (await rowOf(run)).status === "done", "done");
      expect(await rowOf(run)).toMatchObject({ attempt: 2 });
      expect(await posted(p)).toBe(1);
      expect(startsOf(c, run)).toBe(1);
    });

    it("every accept lost: three offers while online, then none until the next ready; the ready offers it again and it is executed once", async () => {
      const s = await site();
      const p = await paired();
      const run = await ownRun(p);
      const { c, clock } = stub(p, s.url);
      c.faults.loseAccept = 3;
      await c.start();
      await waitUntil(() => offersOf(c, run).length === 1, "offer 1");
      for (const k of [2, 3]) {
        await offerAged(run, 61);
        await s.hub.offerQueued(p.connectionId);
        await waitUntil(() => offersOf(c, run).length === k, `offer ${k}`);
      }
      await offerAged(run, 61);
      await s.hub.offerQueued(p.connectionId);
      await io(200);
      expect(offersOf(c, run)).toHaveLength(3);
      expect(await rowOf(run)).toMatchObject({ status: "queued", offers: 3 });
      await c.reconnectNow();
      await waitUntil(() => offersOf(c, run).length === 4, "offered at the next ready");
      await waitUntil(() => startsOf(c, run) === 1, "accepted");
      await elapse(clock, 1_000);
      await waitUntil(async () => (await rowOf(run)).status === "done", "done");
      expect(await rowOf(run)).toMatchObject({ attempt: 4 });
      expect(startsOf(c, run)).toBe(1);
    });

    it("a lost run.accepted (the socket died right after the site committed): the client never starts the vendor; the run is held on the old socket, nobody heartbeats it, its lease lapses → agent_lost (重试 for the owner) — never re-offered, never executed", async () => {
      const s = await site();
      const p = await paired();
      const run = await ownRun(p);
      const { c, clock, events } = stub(p, s.url);
      c.faults.loseAccepted = 1;
      await c.start();
      await waitUntil(() => events.some((e) => e.type === "accepted_lost"), "accepted lost");
      const held = await rowOf(run);
      expect(held).toMatchObject({ status: "running", holds_lease: true });
      await elapse(clock, 1_500, 100);
      await waitUntil(() => c.count("ready") === 2, "reconnected");
      await elapse(clock, 15_000);
      expect(startsOf(c, run)).toBe(0);
      await leaseLapsed(run);
      await s.hub.sweep();
      const ended = await rowOf(run);
      expect(ended).toMatchObject({ status: "failed", error: "agent_lost" });
      expect(retryable({ status: ended.status as never, error: ended.error })).toBe(true);
      await s.hub.sweep();
      expect(offersOf(c, run)).toHaveLength(1);
      expect(await posted(p)).toBe(0);
    });
  });

  describe("E11 — the 45 s / 60 s / 30 s", () => {
    it("45 s: past its lease a heartbeat and an answer are stale even before the sweep (the client kills its vendor on the stale ack); the sweep then fails it agent_lost", async () => {
      const s = await site();
      const p = await paired();
      const run = await ownRun(p);
      const { c } = stub(p, s.url, { vendorMs: Infinity });
      await c.start();
      await waitUntil(() => startsOf(c, run) === 1, "accepted");
      const offerId = c.frame("run.accepted")!.offerId as string;
      await leaseLapsed(run);
      c.heartbeat();
      await waitUntil(() => killsOf(c, run) === 1, "killed on the stale ack");
      c.sendRaw({ type: "run.result", offerId, runId: run, attempt: 1, text: "E11-AFTER-LEASE" });
      await waitUntil(() => c.frames.some((f) => f.type === "run.stale" && f.offerId === offerId), "stale answer");
      expect(await posted(p)).toBe(0);
      expect(await rowOf(run)).toMatchObject({ status: "running", holds_lease: false });
      await s.hub.sweep();
      expect(await rowOf(run)).toMatchObject({ status: "failed", error: "agent_lost" });
    });

    it("the reply time (300 s after acceptance): the sweep fails it agent_no_answer and sends run.cancel {timeout}; the client kills the vendor at once", async () => {
      const s = await site();
      const p = await paired();
      const run = await ownRun(p);
      const { c, events } = stub(p, s.url, { vendorMs: Infinity });
      await c.start();
      await waitUntil(() => startsOf(c, run) === 1, "accepted");
      await db.query("update agent_runs set deadline_at = clock_timestamp() - interval '1 second' where id = $1", [run]);
      await s.hub.sweep();
      await waitUntil(() => killsOf(c, run) === 1, "killed on run.cancel");
      expect(events.some((e) => e.type === "local_cancel" && e.why === "cancel:timeout")).toBe(true);
      expect(await rowOf(run)).toMatchObject({ status: "failed", error: "agent_no_answer" });
    });
  });

  describe("E11 — deadlines across a site restart", () => {
    it("the owner's run queued (and offered) before a 13 h outage: the new process's boot sweep fails it agent_offline BEFORE any offer; the reconnecting client is offered nothing", async () => {
      const s1 = await site();
      const p = await paired();
      const run = await ownRun(p);
      const { c, clock } = stub(p, s1.url);
      c.faults.neverAccept = true;
      await c.start();
      await waitUntil(() => offersOf(c, run).length === 1, "offered");
      await s1.close();
      await waitUntil(() => c.closes.length === 1, "the site went away");
      await db.query("update agent_runs set created_at = created_at - interval '13 hours', deadline_at = deadline_at - interval '13 hours', offered_at = offered_at - interval '13 hours' where id = $1", [
        run,
      ]);
      const s2 = await site();
      await s2.hub.start();
      expect(await rowOf(run)).toMatchObject({ status: "failed", error: "agent_offline" });
      c.url = s2.url;
      c.faults.neverAccept = false;
      await elapse(clock, 70_000);
      await waitUntil(() => c.count("ready") === 2, "reconnected to the new process");
      await io(200);
      expect(offersOf(c, run)).toHaveLength(1);
      expect(startsOf(c, run)).toBe(0);
    });

    it("a restart mid-run, back within 30 s: the client's first heartbeat on the new process moves the run; posted once", async () => {
      const s1 = await site();
      const p = await paired();
      const run = await ownRun(p);
      const { c, clock } = stub(p, s1.url, { vendorMs: 10_000 });
      await c.start();
      await waitUntil(() => startsOf(c, run) === 1, "accepted");
      await s1.close();
      await waitUntil(() => c.closes.length === 1, "the site went away");
      const s2 = await site();
      await s2.hub.start();
      expect(await rowOf(run)).toMatchObject({ status: "running", holds_lease: true });
      c.url = s2.url;
      await elapse(clock, 3_000, 100);
      await waitUntil(() => c.count("ready") === 2, "reconnected");
      await waitUntil(async () => (await rowOf(run)).socket_seq === String(c.socketSeq), "the run moved");
      await elapse(clock, 8_000);
      await waitUntil(async () => (await rowOf(run)).status === "done", "done");
      expect(await posted(p)).toBe(1);
      expect(startsOf(c, run)).toBe(1);
    });

    it("a restart mid-run, down past 45 s: the client killed its vendor at 30 s (no ack); the new process's boot sweep fails it agent_lost before any offer; the client's heartbeat finds nothing to move", async () => {
      const s1 = await site();
      const p = await paired();
      const run = await ownRun(p);
      const { c, clock } = stub(p, s1.url, { vendorMs: Infinity });
      await c.start();
      await waitUntil(() => startsOf(c, run) === 1, "accepted");
      await s1.close();
      await waitUntil(() => c.closes.length === 1, "the site went away");
      await elapse(clock, 31_000);
      expect(killsOf(c, run)).toBe(1);
      await leaseLapsed(run);
      const s2 = await site();
      await s2.hub.start();
      expect(await rowOf(run)).toMatchObject({ status: "failed", error: "agent_lost" });
      c.url = s2.url;
      await elapse(clock, 70_000);
      await waitUntil(() => c.ready && c.count("ready") === 2, "reconnected");
      await io(200);
      expect(offersOf(c, run)).toHaveLength(1);
      expect(await posted(p)).toBe(0);
      expect(startsOf(c, run)).toBe(1);
    });

    it("F2 (§2.4 'first at boot, before any offer, so a restart changes no outcome'): a run queued in the last 30 s before a 13 h outage (never stamped) is NOT offered to a socket whose ready comes before the boot sweep — the offer stamps its past deadline and its fence refuses it", async () => {
      const p = await paired();
      const run = await ownRun(p, { agoHours: 13 });
      const s2 = await site();
      const { c } = stub(p, s2.url);
      c.faults.neverAccept = true;
      await c.start();
      await waitUntil(() => c.ready, "ready");
      await io(500);
      expect(offersOf(c, run)).toHaveLength(0);
    });
  });
});
