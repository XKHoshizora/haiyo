import rateLimit from "@fastify/rate-limit";
import fastifyWebsocket from "@fastify/websocket";
import Fastify, { type FastifyInstance } from "fastify";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { ExternalHub } from "../../src/agents/external/hub.ts";
import { standingSql } from "../../src/agents/external/kind.ts";
import {
  authMessage,
  CONNECTOR_PROOF_VERSION,
  CONNECTOR_WS_PATH,
  MAX_CONNECTOR_FRAME,
  registerConnectorSocket,
  SUBPROTOCOL,
  UNSOLICITED_PER_WINDOW,
  UPGRADES_PER_ADDRESS_PER_MINUTE,
} from "../../src/agents/external/socket.ts";
import { createWaitingSeam } from "../../src/agents/external/waiting.ts";
import { createAgentPort } from "../../src/agents/port-impl.ts";
import type { Config } from "../../src/config.ts";
import { signUp } from "../helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { useApp } from "../helpers/harness.ts";
import { SOCIAL_ON } from "../helpers/social.ts";
import { TestSocket } from "../helpers/ws.ts";

/**
 * External Agents, task S2: THE SOCKET ROUTE (agents/external/socket.ts, §4.2) on a real WebSocket server — its own Fastify with
 * `@fastify/websocket` (frames ≤ 1 MiB): `hello`, an Ed25519-signed `auth`, `ready {socketSeq, agents}`; 4401 for anything not
 * authenticated, 4426 for a version below the site's or another subprotocol, 4409 for the first socket of a key a second one replaced.
 */
const { app, db } = useApp({ env: SITE_ENV, config: SOCIAL_ON, agentWorker: false });
const quiet = { info: () => {}, warn: () => {}, error: () => {} };
let server: FastifyInstance;
let hub: ExternalHub;
let url = "";

beforeAll(async () => {
  const seam = createWaitingSeam(standingSql, { push: { waitingLeft: () => {} }, log: quiet as never, db: app.deps.db });
  const config = { ...app.deps.config, external: seam } as Config & { external: typeof seam };
  const { conversations, reads } = app.deps;
  const port = createAgentPort({ db: app.deps.db, config, blobs: app.deps.blobs, realtime: app.realtime, conversations, reads, log: quiet });
  hub = new ExternalHub({ db: app.deps.db, config, port, log: quiet });
  server = Fastify();
  await server.register(fastifyWebsocket, { options: { maxPayload: MAX_CONNECTOR_FRAME } });
  registerConnectorSocket(server, { db: app.deps.db, hub, log: quiet, minVersion: "1.2.0" });
  await server.listen({ port: 0, host: "127.0.0.1" });
  url = `ws://127.0.0.1:${(server.server.address() as AddressInfo).port}${CONNECTOR_WS_PATH}`;
});
afterAll(async () => {
  await server?.close();
});

let n = 0;
/** An owner's paired computer (its Ed25519 key) and an external Agent on it. */
async function paired(): Promise<{ connectionId: string; agentId: string; key: KeyObject; ownerId: string }> {
  const owner = await signUp(app, `exsk${++n}x${Math.floor(Math.random() * 1e6)}`);
  const made = (await mustCreateAgent(app, owner)) as { id: string };
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const raw = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
  await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [made.id]);
  const c = await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key) values ($1, 'connector', 'laptop', $2) returning id", [owner.id, raw]);
  await db.query("insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form) values ($1, $2, 'claude_code', 'local', 'cli', 'key', 'key', 'full')", [
    made.id,
    c.rows[0]!.id,
  ]);
  return { connectionId: c.rows[0]!.id, agentId: made.id, key: privateKey, ownerId: owner.id };
}

async function open(protocol = SUBPROTOCOL): Promise<TestSocket> {
  const ws = new WebSocket(url, protocol);
  const s = new TestSocket(ws);
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("unexpected-response", () => reject(new Error("refused")));
  });
  return s;
}
async function authed(
  p: { connectionId: string; key: KeyObject },
  o: { version?: string; generation?: number; sigBy?: KeyObject; capabilities?: Record<string, unknown> } = {},
): Promise<TestSocket> {
  const s = await open();
  const hello = await s.next((e) => e.type === "hello");
  const generation = o.generation ?? 1;
  const sig = sign(null, authMessage(hello.nonce, p.connectionId, generation), o.sigBy ?? p.key).toString("base64");
  s.send(JSON.stringify({ type: "auth", connectionId: p.connectionId, generation, sig, version: o.version ?? "1.2.0", capabilities: o.capabilities ?? { slots: 2 } }));
  return s;
}

describe("the connector socket", () => {
  it("hello, a signed auth, then ready: the socket's fence (socket_seq raised) and its Agents; version and capabilities recorded", async () => {
    const p = await paired();
    const s = await authed(p);
    const ready = await s.next((e) => e.type === "ready");
    const { rows } = await db.query<{ seq: string; version: string; caps: unknown }>(
      "select socket_seq::text as seq, client_version as version, capabilities as caps from external_connections where id = $1",
      [p.connectionId],
    );
    expect(ready).toEqual({ type: "ready", socketSeq: Number(rows[0]!.seq), product: "claude_code", agents: [{ agentId: p.agentId, product: "claude_code" }] });
    expect(rows[0]).toMatchObject({ seq: "1", version: "1.2.0", caps: { slots: 2 } });
    expect(s.events[0]).toMatchObject({ type: "hello", minVersion: "1.2.0" });
    s.close();
  });

  it("key billing F5: what pays a key Agent's launches is written with the fence, before `ready` — a window holding a key: key; an old connector saying nothing: subscription", async () => {
    const seenOf = async (agentId: string) => (await db.query<{ s: string }>("select billing_seen as s from external_agents where agent_id = $1", [agentId])).rows[0]!.s;
    const p = await paired();
    const old = await authed(p);
    await old.next((e) => e.type === "ready");
    expect(await seenOf(p.agentId)).toBe("subscription");
    old.close();
    const held = await authed(p, { version: "1.3.0", capabilities: { slots: 2, sessions: false, key: true } });
    await held.next((e) => e.type === "ready");
    expect(await seenOf(p.agentId)).toBe("key");
    held.close();
  });

  it("security S4-2: only what the site reads of the capabilities is kept — slots an integer 1–4, key and sessions booleans; anything else is not stored (the socket still authenticates)", async () => {
    const capsOf = async (c: string) => (await db.query<{ caps: unknown }>("select capabilities as caps from external_connections where id = $1", [c])).rows[0]!.caps;
    const p = await paired();
    for (const [sent, kept] of [
      [{ slots: "x", key: "yes", sessions: false, junk: "a".repeat(10_000) }, { sessions: false }],
      [{ slots: 1.5 }, {}],
      [{ slots: 1e10, key: true }, { key: true }],
      [{ slots: 0 }, {}],
      [{ slots: 3, sessions: false, key: true }, { slots: 3, sessions: false, key: true }],
      [[1, 2], {}],
    ] as const) {
      const s = await authed(p, { version: "1.3.0", capabilities: sent as unknown as Record<string, unknown> });
      await s.next((e) => e.type === "ready");
      expect(await capsOf(p.connectionId)).toEqual(kept);
      s.close();
      await s.closed;
    }
  });

  it("a signature by another key: closed 4401, nothing raised", async () => {
    const p = await paired();
    const s = await authed(p, { sigBy: generateKeyPairSync("ed25519").privateKey });
    expect((await s.closed).code).toBe(4401);
    expect((await db.query<{ seq: string }>("select socket_seq::text as seq from external_connections where id = $1", [p.connectionId])).rows[0]!.seq).toBe("0");
  });

  it("an older generation (断开 and paired again since): 4401; a revoked connection: 4401", async () => {
    const p = await paired();
    await db.query("update external_connections set generation = 2 where id = $1", [p.connectionId]);
    expect((await (await authed(p, { generation: 1 })).closed).code).toBe(4401);
    await db.query("update external_connections set revoked_at = now() where id = $1", [p.connectionId]);
    expect((await (await authed(p, { generation: 2 })).closed).code).toBe(4401);
  });

  it("停用账号 (B34 review B1): a disabled owner's computer is refused after its signature — closed 1013 (try later: the client keeps its key), nothing raised; restored, it connects again", async () => {
    const p = await paired();
    await db.query("update principals set disabled_at = now() where id = $1", [p.ownerId]);
    expect((await (await authed(p)).closed).code).toBe(1013);
    expect((await db.query<{ seq: string }>("select socket_seq::text as seq from external_connections where id = $1", [p.connectionId])).rows[0]!.seq).toBe("0");
    await db.query("update principals set disabled_at = null where id = $1", [p.ownerId]);
    const s = await authed(p);
    await s.next((e) => e.type === "ready");
    s.close();
  });

  it("a client below the site's version: 4426; another subprotocol: 4426", async () => {
    const p = await paired();
    expect((await (await authed(p, { version: "1.1.9" })).closed).code).toBe(4426);
    expect((await (await open("haiyo-connector.0")).closed).code).toBe(4426);
  });

  it("a second socket of the same key: the first is closed 4409, the second is the connection's (its fence the higher)", async () => {
    const p = await paired();
    const first = await authed(p);
    const a = await first.next((e) => e.type === "ready");
    const second = await authed(p);
    const b = await second.next((e) => e.type === "ready");
    expect((await first.closed).code).toBe(4409);
    expect(b.socketSeq).toBe(a.socketSeq + 1);
    second.close();
  });

  it("security S4-4: a socket's heartbeats are handled one at a time, and those that queue meanwhile are answered once, by the newest", async () => {
    const p = await paired();
    const s = await authed(p);
    await s.next((e) => e.type === "ready");
    let inFlight = 0;
    let most = 0;
    const seen: unknown[] = [];
    const spy = vi.spyOn(hub, "heartbeat").mockImplementation(async (_s, refs) => {
      most = Math.max(most, ++inFlight);
      await new Promise((r) => setTimeout(r, 100));
      inFlight -= 1;
      seen.push(refs);
    });
    try {
      const offer = (i: number) => `00000000-0000-4000-8000-00000000000${i}`;
      for (let i = 0; i < 5; i += 1) s.send(JSON.stringify({ type: "heartbeat", runs: [{ offerId: offer(i) }] }));
      await vi.waitFor(() => expect(seen.at(-1)).toEqual([{ offerId: offer(4) }]), { timeout: 5_000 });
      await new Promise((r) => setTimeout(r, 300));
      expect(most).toBe(1);
      // The first may already be under way when the rest arrive; every one queued behind it is answered by the newest alone.
      expect(seen.length).toBeLessThanOrEqual(2);
    } finally {
      spy.mockRestore();
      s.close();
    }
  });

  it("B1: a result held longer than the connector's patience never holds back a heartbeat or another run's frames; the same run's next frame waits for it", async () => {
    const p = await paired();
    const s = await authed(p);
    await s.next((e) => e.type === "ready");
    const A = "00000000-0000-4000-8000-0000000000a1";
    const B = "00000000-0000-4000-8000-0000000000b1";
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const calls: string[] = [];
    const result = vi.spyOn(hub, "result").mockImplementation(async (_s, ref) => {
      calls.push(`result ${ref.offerId}`);
      await held;
      calls.push(`result ${ref.offerId} done`);
    });
    const failed = vi.spyOn(hub, "failed").mockImplementation(async (_s, ref) => void calls.push(`failed ${ref.offerId}`));
    const accept = vi.spyOn(hub, "accept").mockImplementation(async (_s, ref) => void calls.push(`accept ${ref.offerId}`));
    try {
      s.send(JSON.stringify({ type: "run.result", offerId: A, text: "x" }));
      await vi.waitFor(() => expect(calls).toEqual([`result ${A}`]));
      const from = s.events.length;
      s.send(JSON.stringify({ type: "heartbeat", runs: [] }));
      s.send(JSON.stringify({ type: "run.failed", offerId: A, code: "cancelled" }));
      s.send(JSON.stringify({ type: "run.accept", offerId: B }));
      // The heartbeat is acknowledged and the other run's accept handled while A's result is still under way.
      await s.next((e) => e.type === "heartbeat.ack", { from, timeoutMs: 3_000 });
      await vi.waitFor(() => expect(calls).toContain(`accept ${B}`));
      expect(calls).not.toContain(`failed ${A}`);
      release();
      await vi.waitFor(() => expect(calls.slice(-2)).toEqual([`result ${A} done`, `failed ${A}`]));
    } finally {
      release();
      result.mockRestore();
      failed.mockRestore();
      accept.mockRestore();
      s.close();
    }
  });

  it(`security S4-4: more frames than the site's own offers can cause (${UNSOLICITED_PER_WINDOW} in a heartbeat's period with no offer, auth included) close the socket 1008; the hub forgets it`, async () => {
    const p = await paired();
    const s = await authed(p);
    await s.next((e) => e.type === "ready");
    for (let i = 0; i < UNSOLICITED_PER_WINDOW; i += 1) s.send(JSON.stringify({ type: "run.accept", offerId: "00000000-0000-4000-8000-0000000000d1" }));
    expect((await s.closed).code).toBe(1008);
    await vi.waitFor(() => expect(hub.online(p.connectionId)).toBe(false));
  });

  it("B4: a connector answering the site's own offers is never closed — nine quick completions on two slots plus heartbeats in one heartbeat's period", async () => {
    const p = await paired();
    const offers = Array.from({ length: 9 }, (_, i) => `00000000-0000-4000-8000-0000000000c${i}`);
    const ready = hub.ready.bind(hub);
    const readySpy = vi.spyOn(hub, "ready").mockImplementation(async (session) => {
      await ready(session);
      for (const offerId of offers) session.send({ type: "run.offer", offerId });
    });
    const accept = vi.spyOn(hub, "accept").mockImplementation(async (session, ref) => void session.send({ type: "run.accepted", offerId: ref.offerId }));
    const result = vi.spyOn(hub, "result").mockImplementation(async (session, ref) => void session.send({ type: "run.done", offerId: ref.offerId }));
    const s = await authed(p);
    try {
      await s.next((e) => e.type === "ready");
      await vi.waitFor(() => expect(s.events.filter((e) => e.type === "run.offer")).toHaveLength(9), { timeout: 5_000 });
      // The heartbeat sent at once on `ready`, then the period's one renewing both slots midway (the connector's 15 s).
      s.send(JSON.stringify({ type: "heartbeat", runs: [] }));
      offers.forEach((offerId, i) => {
        s.send(JSON.stringify({ type: "run.accept", offerId }));
        if (i === 4) s.send(JSON.stringify({ type: "heartbeat", runs: [{ offerId: offers[3] }, { offerId }] }));
        s.send(JSON.stringify({ type: "run.result", offerId, text: "x" }));
      });
      await vi.waitFor(() => expect(s.isClosed || s.events.filter((e) => e.type === "run.done").length === 9).toBe(true), { timeout: 5_000 });
      await new Promise((r) => setTimeout(r, 200));
      expect(s.isClosed).toBe(false);
      expect(s.events.filter((e) => e.type === "run.done")).toHaveLength(9);
      expect(hub.online(p.connectionId)).toBe(true);
    } finally {
      readySpy.mockRestore();
      accept.mockRestore();
      result.mockRestore();
      s.close();
    }
  });

  it("security S4-4: the upgrade itself is held to a number a minute per client address (the pairing routes' own)", async () => {
    const limited = Fastify();
    // (By the request's own address: this bare server has none of the app's deps that `clientIp` reads.)
    await limited.register(rateLimit, { global: false });
    await limited.register(fastifyWebsocket, { options: { maxPayload: MAX_CONNECTOR_FRAME } });
    registerConnectorSocket(limited, { db: app.deps.db, hub, log: quiet, minVersion: "1.2.0", upgradesPerMinute: 2 });
    await limited.listen({ port: 0, host: "127.0.0.1" });
    try {
      const at = `ws://127.0.0.1:${(limited.server.address() as AddressInfo).port}${CONNECTOR_WS_PATH}`;
      const tryOpen = () =>
        new Promise<number>((resolve) => {
          const ws = new WebSocket(at, SUBPROTOCOL);
          ws.once("open", () => (ws.close(), resolve(101)));
          ws.once("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
          ws.once("error", () => resolve(0));
        });
      expect([await tryOpen(), await tryOpen(), await tryOpen()]).toEqual([101, 101, 429]);
      expect(UPGRADES_PER_ADDRESS_PER_MINUTE).toBe(60);
    } finally {
      await limited.close();
    }
  });

  it("EXT-27: a socket closed while its auth is read is never raised nor attached — the hub never believes it live, and a newer socket's fence stays", async () => {
    const p = await paired();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const query = app.deps.db.query.bind(app.deps.db);
    const spy = vi.spyOn(app.deps.db, "query").mockImplementation((async (sql: string, params?: unknown[]) => {
      if (typeof sql === "string" && sql.startsWith("select public_key")) await held;
      return query(sql, params as never);
    }) as never);
    try {
      const s = await authed(p);
      await vi.waitFor(() => expect(spy).toHaveBeenCalled());
      s.close();
      await s.closed;
      await new Promise((r) => setTimeout(r, 100));
      release();
      await new Promise((r) => setTimeout(r, 300));
      expect(hub.online(p.connectionId)).toBe(false);
      expect((await db.query<{ seq: string }>("select socket_seq::text as seq from external_connections where id = $1", [p.connectionId])).rows[0]!.seq).toBe("0");
    } finally {
      spy.mockRestore();
    }
  });

  it("EXT-28: closing the server waits for the frames its sockets are handling before it ends (the database outlives them)", async () => {
    const own = Fastify();
    await own.register(fastifyWebsocket, { options: { maxPayload: MAX_CONNECTOR_FRAME } });
    registerConnectorSocket(own, { db: app.deps.db, hub, log: quiet, minVersion: "1.2.0" });
    await own.listen({ port: 0, host: "127.0.0.1" });
    const at = `ws://127.0.0.1:${(own.server.address() as AddressInfo).port}${CONNECTOR_WS_PATH}`;
    const p = await paired();
    const ws = new WebSocket(at, SUBPROTOCOL);
    const s = new TestSocket(ws);
    await new Promise<void>((r) => ws.once("open", () => r()));
    const hello = await s.next((e) => e.type === "hello");
    s.send(JSON.stringify({ type: "auth", connectionId: p.connectionId, generation: 1, sig: sign(null, authMessage(hello.nonce, p.connectionId, 1), p.key).toString("base64"), version: "1.2.0", capabilities: { slots: 2 } }));
    await s.next((e) => e.type === "ready");
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let ended = false;
    const spy = vi.spyOn(hub, "heartbeat").mockImplementation(async () => {
      await held;
      ended = true;
    });
    try {
      s.send(JSON.stringify({ type: "heartbeat", runs: [] }));
      await vi.waitFor(() => expect(spy).toHaveBeenCalled());
      let closed = false;
      const closing = own.close().then(() => (closed = true));
      await new Promise((r) => setTimeout(r, 200));
      expect(closed).toBe(false);
      release();
      await closing;
      expect(ended).toBe(true);
    } finally {
      spy.mockRestore();
      release();
    }
  });

  it("F1: once authenticated a socket may be silent 45 s, not the 10 s auth was given; at 45 s it is terminated (no close frame) and the hub forgets it in the same tick", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const p = await paired();
      const s = await authed(p);
      await s.next((e) => e.type === "ready");
      await vi.advanceTimersByTimeAsync(44_000);
      expect(s.isClosed).toBe(false);
      expect(hub.online(p.connectionId)).toBe(true);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(hub.online(p.connectionId)).toBe(false);
      expect((await s.closed).code).toBe(1006);
    } finally {
      vi.useRealTimers();
    }
  });
});


describe("a connection's product at the socket (docs/design/2026-12-10-connector-several-products.md §2, §3)", () => {
  /** A paired computer whose connection (and its Agent) is bound to `product`. */
  async function pairedFor(product: string) {
    const p = await paired();
    await db.query("update external_agents set product = $2 where agent_id = $1", [p.agentId, product]);
    // (Its product never changes once bound — migration 125 — so the test binds it as pairing would: a new connection, the Agent moved onto it.)
    const c = await db.query<{ id: string }>(
      "insert into external_connections (owner_id, kind, machine, public_key, product) select owner_id, kind, machine, public_key, $2 from external_connections where id = $1 returning id",
      [p.connectionId, product],
    );
    await db.query("update external_agents set connection_id = $2 where agent_id = $1", [p.agentId, c.rows[0]!.id]);
    return { ...p, connectionId: c.rows[0]!.id };
  }
  const seqOf = async (c: string) => (await db.query<{ seq: string }>("select socket_seq::text as seq from external_connections where id = $1", [c])).rows[0]!.seq;

  it("an OLD connector (no `products`) against this site: a Claude Code connection attaches as before — its `ready` names claude_code, which an old connector passes by", async () => {
    const p = await paired();
    const s = await authed(p, { version: "1.3.0", capabilities: { slots: 2, sessions: false, key: false } });
    const ready = await s.next((e) => e.type === "ready");
    expect(ready).toMatchObject({ type: "ready", product: "claude_code", agents: [{ agentId: p.agentId, product: "claude_code" }] });
    s.close();
  });

  it("(Re-review, BLOCK 3) a command-line connector built before the proof before any message (below 1.4.0) is told 4426 — its window says to update — and nothing is raised; 1.4.0 is ready; the DSH plugin, which launches no Claude Code, is not held to it", async () => {
    const own = Fastify();
    await own.register(fastifyWebsocket, { options: { maxPayload: MAX_CONNECTOR_FRAME } });
    registerConnectorSocket(own, { db: app.deps.db, hub, log: quiet, minVersion: "1.2.0", connectorMinVersion: CONNECTOR_PROOF_VERSION });
    await own.listen({ port: 0, host: "127.0.0.1" });
    const at = `ws://127.0.0.1:${(own.server.address() as AddressInfo).port}${CONNECTOR_WS_PATH}`;
    const on = async (p: { connectionId: string; key: KeyObject }, version: string, capabilities: Record<string, unknown> = { slots: 2 }) => {
      const ws = new WebSocket(at, SUBPROTOCOL);
      const s = new TestSocket(ws);
      await new Promise<void>((r) => ws.once("open", () => r()));
      const hello = await s.next((e) => e.type === "hello");
      s.send(JSON.stringify({ type: "auth", connectionId: p.connectionId, generation: 1, sig: sign(null, authMessage(hello.nonce, p.connectionId, 1), p.key).toString("base64"), version, capabilities }));
      return s;
    };
    try {
      expect(CONNECTOR_PROOF_VERSION).toBe("1.4.0");
      const p = await paired();
      expect((await (await on(p, "1.3.0")).closed).code).toBe(4426);
      expect(await seqOf(p.connectionId)).toBe("0");
      const s = await on(p, "1.4.0");
      expect(await s.next((e) => e.type === "ready")).toMatchObject({ type: "ready", product: "claude_code" });
      s.close();
      const plugin = await pairedFor("deepseek_harness");
      await db.query("update external_connections set kind = 'plugin' where id = $1", [plugin.connectionId]);
      const d = await on(plugin, "1.3.0", { slots: 1, key: false, products: true });
      expect(await d.next((e) => e.type === "ready")).toMatchObject({ type: "ready", product: "deepseek_harness" });
      d.close();
    } finally {
      await own.close();
    }
  });

  it("a connection bound to another product: an old connector is told 4426 (too old) and nothing is raised; one that says it understands products is ready, the product named", async () => {
    const p = await pairedFor("codex");
    expect((await (await authed(p, { version: "1.3.0", capabilities: { slots: 2, key: true } })).closed).code).toBe(4426);
    expect(await seqOf(p.connectionId)).toBe("0");
    const s = await authed(p, { version: "1.3.0", capabilities: { slots: 2, key: false, products: true } });
    const ready = await s.next((e) => e.type === "ready");
    expect(ready).toMatchObject({ type: "ready", product: "codex", agents: [{ agentId: p.agentId, product: "codex" }] });
    expect((await db.query<{ caps: unknown }>("select capabilities as caps from external_connections where id = $1", [p.connectionId])).rows[0]!.caps).toEqual({ slots: 2, key: false, products: true });
    s.close();
  });
});
