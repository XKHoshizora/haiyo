import { createPublicKey, randomBytes, verify } from "node:crypto";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import type { WebSocket } from "ws";
import { z } from "zod";
import type { Db, Queryable } from "../../db.ts";
import { disabledSql } from "../../principals/active.ts";
import { CLOSE_TRY_LATER, SEEN_BILLINGS } from "./contracts.ts";
import { SLOTS, type ExternalHub, type Session } from "./hub.ts";
import { PRODUCT_BEFORE_PRODUCTS } from "./kind.ts";

/**
 * External Agents (design 2026-12-01 revision 4, §4.2 The protocol; task S2): THE SOCKET ROUTE haiyo-connect and the native plugins speak —
 * `wss://<site>/api/connector/ws`, subprotocol `haiyo-connector.1`, JSON text frames ≤ 1 MiB.
 *
 * Auth: the site sends `hello {nonce, serverTime, minVersion}`; the client answers `auth {connectionId, generation, sig, version,
 * capabilities}` — `sig` its Ed25519 signature (the key pairing bound, `external_connections.public_key`: the raw 32 bytes, base64) over
 * `authMessage(nonce, connectionId, generation)`; then ONE statement raises the connection's `socket_seq` (this socket's fence, §4.2) and
 * records the client's version and capabilities, the hub takes the socket (a second socket of the same key closes the first, 4409) and
 * the site answers `ready {socketSeq, product, agents}` — `product` the one the connection was bound to at pairing, which the connector
 * checks against its own before it accepts anything (docs/design/2026-12-10-connector-several-products.md §2). Anything else closes the
 * socket: 4401 (not authenticated: no such live connection, an older generation, a bad signature, no `auth` in time), 4426 (the client's
 * version is below `minVersion`, or not this subprotocol — or (§3) the connection is bound to a product other than Claude Code and the
 * client does not declare it understands products: an old connector never runs Claude Code for another product's Agent).
 * After `ready`, the run frames go to the hub (`run.accept`, `heartbeat`, `run.result`, `run.failed`), each fenced there by one statement.
 * A socket that sends nothing for 45 s is terminated and detached at once (the Agent offline, §2.2; wiring F1). Nothing is logged but
 * codes and ids.
 */
export const CONNECTOR_WS_PATH = "/api/connector/ws";
export const SUBPROTOCOL = "haiyo-connector.1";
/** §4.2: frames ≤ 1 MiB. */
export const MAX_CONNECTOR_FRAME = 1024 * 1024;
export const CONNECTOR_CLOSE = { unauthenticated: 4401, replaced: 4409, upgradeRequired: 4426 } as const;
/** Time to send `auth` after `hello`. */
export const AUTH_WITHIN_MS = 10_000;
/** §2.2: no frame for 45 s → offline. */
export const IDLE_CLOSE_MS = 45_000;

/** What a client signs to authenticate a socket (§4.2 `sig(…)`): the subprotocol, the nonce of this socket's `hello`, its connection and generation. */
export const authMessage = (nonce: string, connectionId: string, generation: number): Buffer => Buffer.from(`${SUBPROTOCOL}\n${nonce}\n${connectionId}\n${generation}`, "utf8");

/** The DER prefix of an Ed25519 SubjectPublicKeyInfo: + the raw 32 bytes is the key. */
const ED25519_SPKI = Buffer.from("302a300506032b6570032100", "hex");

/** Whether `sig` (base64) is the connection's key's signature of `message`; false for anything malformed. */
export function signedBy(publicKey: string, message: Buffer, sig: string): boolean {
  try {
    const raw = Buffer.from(publicKey, "base64");
    if (raw.length !== 32) return false;
    const key = createPublicKey({ key: Buffer.concat([ED25519_SPKI, raw]), format: "der", type: "spki" });
    return verify(null, message, key, Buffer.from(sig, "base64"));
  } catch {
    return false;
  }
}

/** `a ≥ b` for dotted numeric versions (`1.2.10` ≥ `1.2.9`); a version that is not one is below everything. */
export function versionAtLeast(a: string, b: string): boolean {
  const parse = (v: string) => (/^\d+(\.\d+)*$/.test(v) ? v.split(".").map(Number) : null);
  const x = parse(a);
  const y = parse(b);
  if (x === null || y === null) return false;
  for (let i = 0; i < Math.max(x.length, y.length); i += 1) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d > 0;
  }
  return true;
}

const authFrame = z.strictObject({
  type: z.literal("auth"),
  connectionId: z.uuid(),
  generation: z.number().int().min(1),
  sig: z.string().min(1).max(256),
  version: z.string().min(1).max(64),
  // Read by `capabilitiesOf`: whatever a client sends here, only what the site reads of it is kept.
  capabilities: z.unknown().optional(),
});

/**
 * What a connector declares that the site reads (§4.4 `slots`; ruling W1 `sessions`; key billing D4 `key`; connector-several-products §3
 * `products`: it understands products — it checks the `ready`'s against the one it paired, and runs that product).
 */
export interface Capabilities {
  slots?: number;
  sessions?: boolean;
  key?: boolean;
  products?: boolean;
}
/**
 * SECURITY S4-2: the capabilities as they are STORED (`external_connections.capabilities`) — `slots` an integer within the hub's own
 * bounds (hub.ts `SLOTS`, 1–4), `sessions` and `key` booleans — each kept only when it is one; anything else a client sent (another type, a
 * number out of bounds, other keys, a megabyte of them) is not stored. A wrong value is no refusal: the field is absent and the hub reads
 * its default (2 slots; no key, so a key Agent's launches read as the login). Every offer pass casts what is stored; nothing a client
 * says can make that cast fail for everyone.
 */
export function capabilitiesOf(raw: unknown): Capabilities {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
  const c = raw as Record<string, unknown>;
  const out: Capabilities = {};
  if (typeof c.slots === "number" && Number.isInteger(c.slots) && c.slots >= SLOTS.min && c.slots <= SLOTS.max) out.slots = c.slots;
  if (typeof c.sessions === "boolean") out.sessions = c.sessions;
  if (typeof c.key === "boolean") out.key = c.key;
  if (typeof c.products === "boolean") out.products = c.products;
  return out;
}
const runRef = z.object({ offerId: z.uuid(), runId: z.uuid().optional(), attempt: z.number().int().min(1).optional() });
const inbound = z.discriminatedUnion("type", [
  runRef.extend({ type: z.literal("run.accept") }),
  z.object({ type: z.literal("heartbeat"), runs: z.array(runRef).max(16).default([]) }),
  // `seen`: which payer the launch used, read from its `init` (key billing D4); `costUsd`: the product's own `total_cost_usd` (D5).
  runRef.extend({
    type: z.literal("run.result"),
    text: z.string().max(MAX_CONNECTOR_FRAME),
    truncated: z.boolean().optional(),
    seen: z.enum(SEEN_BILLINGS).optional(),
    costUsd: z.unknown().optional(),
  }),
  // `code`: the connector's own word for why (haiyo-connect: `self_check_failed`, `key_refused`, `timeout`, `product_missing`…); a word,
  // never text. No `seen`: a key is never read from a failure (D4).
  runRef.extend({ type: z.literal("run.failed"), code: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/).optional(), costUsd: z.unknown().optional() }),
]);

/**
 * The most one run's reported cost is believed (key billing F3), in US dollars, where the run had no budget of its own (a key run's
 * budget is its ceiling, hub.ts): what one launch of the profile can cost at list price — 64 000 tokens in and 4 000 out (profile.ts), on
 * each of the key launch's 9 turns (the connector's `MAX_TURNS`), at the dearest Claude model's $15 / $75 a million — 9 × (0.96 + 0.30)
 * ≈ $11.34, rounded up. A connector is the owner's program: what it says is never more than this.
 */
export const REPORTED_COST_CEILING_USD = 12;

/**
 * A reported cost as the site counts it (F3): a finite number of 0 or more, at most `REPORTED_COST_CEILING_USD`; anything else — absent,
 * negative, not a number, a value JSON read as infinite — is a cost not known (the chain counts its nominal). Never a reason to drop the
 * frame or close the socket: the answer it carries is what matters.
 */
export function readCostUsd(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.min(v, REPORTED_COST_CEILING_USD) : undefined;
}

type Inbound = z.infer<typeof inbound>;
type RunRefIn = z.infer<typeof runRef>;
type Costed<T> = Omit<T, "costUsd"> & { costUsd?: number };
/** A run frame as the hub is handed it: a result's or a failure's cost read (`readCostUsd`). */
export type InboundFrame = Exclude<Inbound, { type: "run.result" | "run.failed" }> | Costed<Extract<Inbound, { type: "run.result" }>> | Costed<Extract<Inbound, { type: "run.failed" }>>;

/** The run frames after `ready`, as this route reads them (exported for its tests), a reported cost read by `readCostUsd`. */
export function parseInbound(raw: unknown): InboundFrame | null {
  const f = inbound.safeParse(raw);
  if (!f.success) return null;
  const d = f.data;
  if (d.type !== "run.result" && d.type !== "run.failed") return d;
  const { costUsd, ...rest } = d;
  const cost = readCostUsd(costUsd);
  return cost === undefined ? rest : { ...rest, costUsd: cost };
}

/**
 * THE socket fence (§4.2) raised for an authenticated socket — and, in the SAME transaction, what pays its key-declared Agents' launches
 * (key billing D4, F5): `key` when the window says it holds a key (`capabilities.key === true`), else `subscription` — absent included, an
 * old connector. Nothing is offered on the socket before this commits (the hub attaches it after), so no offer is ever decided on a stale
 * reading. The Agents' rows first, in id order, then the connection's (raised only while still live at this generation): the order a password
 * reset takes them in (detach.ts `endConnections`). Its owner and the new
 * `socket_seq`, or null: no such live connection.
 */
export async function raiseSocket(
  db: Pick<Db, "tx">,
  a: { connectionId: string; generation: number; version: string; capabilities: Capabilities },
): Promise<{ socketSeq: number; ownerId: string } | null> {
  return db.tx(async (t: Queryable) => {
    await t.query(
      `with held as (select agent_id from external_agents where connection_id = $1 and billing = 'key' order by agent_id for update)
       update external_agents xa set billing_seen = $3, updated_at = now()
         from held, external_connections xc
        where xa.agent_id = held.agent_id and xa.connection_id = $1 and xc.id = $1 and xc.generation = $2 and xc.revoked_at is null`, // no "is distinct from" filter: every authentication takes the rows' locks, so two windows of one connection are serialized and the one that raises the sequence last also wrote the reading last (review F5-b)
      [a.connectionId, a.generation, a.capabilities.key === true ? "key" : "subscription"],
    );
    const raised = await t.query<{ socket_seq: string; owner_id: string }>(
      `update external_connections set socket_seq = socket_seq + 1, client_version = $3, capabilities = $4::jsonb, updated_at = now()
        where id = $1 and generation = $2 and revoked_at is null returning socket_seq::text as socket_seq, owner_id`,
      [a.connectionId, a.generation, a.version, JSON.stringify(a.capabilities)],
    );
    const r = raised.rows[0];
    return r ? { socketSeq: Number(r.socket_seq), ownerId: r.owner_id } : null;
  });
}

export interface ConnectorSocketDeps {
  db: Db;
  hub: ExternalHub;
  log: Pick<FastifyBaseLogger, "info" | "warn" | "error">;
  /** The lowest client version served (§4.7: the plugins stop below it). */
  minVersion: string;
  /**
   * (Re-review of external Agents, BLOCK 3) The lowest version of the COMMAND-LINE connector (a connection of kind `connector`) served:
   * builds before `CONNECTOR_PROOF_VERSION` hand a run's words to Claude Code before its confinement is proven, so they are refused 4426
   * once authenticated — the window says to update the program. A plugin, which launches no Claude Code, is not held to it. Absent: none.
   */
  connectorMinVersion?: string;
  /**
   * Whether connector sockets are accepted now (the site's switch, `EXTERNAL.enabled`); absent: yes. Off: the socket is closed 1013
   * ("try again later") before `hello` — nothing of the key is read, and a client keeps its key and tries again by its back-off.
   */
  accepts?: () => boolean;
  /** Upgrades a minute per client address (security S4-4); absent: `UPGRADES_PER_ADDRESS_PER_MINUTE`, scaled. Tests set a small one. */
  upgradesPerMinute?: number;
  /** The clock of the frame budget's period (B4); absent: `Date.now`. A test whose connector runs on a manual clock passes that clock. */
  now?: () => number;
}

/**
 * The connector's routes without a session, per client address a minute — the pairing claim and status (pairing.ts) and the socket's
 * upgrade: the sign-in's per-address number (auth/auth.ts `accountAndIpLimiter`, 60 a minute), as the signed avatar link, the other route
 * without a session, takes it. A connector asks its pairing's status every 3 s (20 a minute) and reconnects 1 s doubling: inside it.
 */
export const PER_ADDRESS_PER_MINUTE = 60;
export const UPGRADES_PER_ADDRESS_PER_MINUTE = PER_ADDRESS_PER_MINUTE;
/**
 * SECURITY S4-4, review B4 — a socket's frame budget, derived from what the SITE causes, so a connector answering the site's own offers is
 * never closed (app/connector/src/protocol/client.ts is what it sends):
 * - Per offer the site sends on this socket (`run.offer`), `FRAMES_PER_OFFER` = 2 credits, spent by run frames: its `run.accept`, and ONE
 *   answer — `run.result`, `run.failed`, or (a run the site stopped) the `run.failed cancelled` that reports its cost; `finished` sends one
 *   of these per launch, and an answer is resent only on ANOTHER socket (`sentOn !== this.socket`). Offers come only as fast as the site
 *   makes them, so a connector cannot raise its own credit: nine quick completions are 9 offers, 18 credits, 18 frames.
 * - Per heartbeat period (`FRAME_WINDOW_MS`, the connector's `heartbeatMs`, §4.2's 15 s), `UNSOLICITED_PER_WINDOW` frames no offer on this
 *   socket caused: its `auth` (1), its heartbeats — the one sent at once on `ready` and the period's own, each renewing every slot in one
 *   frame (2) — and the margin for resends: one frame for each run an earlier socket carried here, at most `SLOTS.max` (a run's answer
 *   resent once its heartbeat moved the run, or the cost of one killed meanwhile): 1 + 2 + 4 = 7. A run frame with no credit left, and
 *   anything else, is counted here.
 * More than that is no connector of ours: closed 1008 (policy violation) and detached at once.
 */
export const FRAME_WINDOW_MS = 15_000;
export const FRAMES_PER_OFFER = 2;
export const UNSOLICITED_PER_WINDOW = 1 + 2 + SLOTS.max;
export const CLOSE_POLICY = 1008;

/** The lowest connector version this site serves (`hello.minVersion`): the first one, haiyo-connect 1.2.0 (app/connector). */
export const CONNECTOR_MIN_VERSION = "1.2.0";
/** The first command-line connector that proves Claude Code's confinement before any run's words (`ConnectorSocketDeps.connectorMinVersion`). */
export const CONNECTOR_PROOF_VERSION = "1.4.0";
export { CLOSE_TRY_LATER };

/** The part of a socket this handler uses (`ws`'s `WebSocket`). */
type Socket = Pick<WebSocket, "send" | "close" | "terminate" | "on" | "protocol" | "readyState" | "OPEN">;

/**
 * One connector socket, from `hello` to its close: authentication, then its frames handed to the hub. Never throws out of a socket event
 * (an exception there would take the process down): a failure closes the socket.
 */
export function handleConnectorSocket(socket: Socket, deps: ConnectorSocketDeps, shared: SocketsShared = ALONE): void {
  const { db, hub, log } = deps;
  /** (B4) Run frames the site's own offers on this socket still allow (`FRAMES_PER_OFFER` each). */
  let credit = 0;
  const send = (frame: Record<string, unknown>): void => {
    if (socket.readyState !== socket.OPEN) return;
    if (frame.type === "run.offer") credit += FRAMES_PER_OFFER;
    socket.send(JSON.stringify(frame));
  };
  if (socket.protocol !== SUBPROTOCOL) return void socket.close(CONNECTOR_CLOSE.upgradeRequired, "subprotocol");
  const nonce = randomBytes(32).toString("base64url");
  let session: Session | null = null;
  /** (EXT-27) The socket's close was seen: nothing more of it is raised, attached or handled. */
  let closed = false;
  let idle: NodeJS.Timeout | undefined;
  const alive = (): void => {
    clearTimeout(idle);
    idle = setTimeout(silent, session === null ? AUTH_WITHIN_MS : IDLE_CLOSE_MS);
    idle.unref?.();
  };
  /**
   * Silent too long. Before `auth`: closed. After it (F1, §2.2 "no frame for 45 s → offline"): `terminate()`d — a half-open socket would
   * never answer a close frame, and `ws` would wait 30 s more for one — and detached from the hub in the same tick, so the Agent is offline
   * at 45 s and nothing more is offered on it.
   */
  function silent(): void {
    if (session === null) return void socket.close(1000, "idle");
    hub.detach(session);
    socket.terminate();
  }
  alive();
  send({ type: "hello", nonce, serverTime: new Date().toISOString(), minVersion: deps.minVersion });

  async function authenticate(raw: unknown): Promise<void> {
    const auth = authFrame.safeParse(raw);
    if (!auth.success) return void socket.close(CONNECTOR_CLOSE.unauthenticated, "auth");
    const a = auth.data;
    if (!versionAtLeast(a.version, deps.minVersion)) return void socket.close(CONNECTOR_CLOSE.upgradeRequired, "version");
    const found = await db.query<{ public_key: string | null; generation: string; owner_disabled: boolean; product: string; kind: string }>(
      `select public_key, generation::text as generation, ${disabledSql("external_connections.owner_id")} as owner_disabled, product, kind
         from external_connections where id = $1 and kind in ('connector', 'plugin') and revoked_at is null`,
      [a.connectionId],
    );
    const c = found.rows[0];
    if (!c || c.public_key === null || Number(c.generation) !== a.generation || !signedBy(c.public_key, authMessage(nonce, a.connectionId, a.generation), a.sig)) {
      log.info({ metric: "connector_auth_refused" }, "connector socket: not authenticated");
      return void socket.close(CONNECTOR_CLOSE.unauthenticated, "auth");
    }
    // (EXT-27) Closed while its key was read: nothing raised — a newer socket of the same key, made since, keeps its fence.
    if (closed) return;
    // (Re-review, BLOCK 3) A command-line connector from before the proof before any message: refused as too old (told to its key's holder
    // alone, after its signature), nothing raised.
    if (c.kind === "connector" && deps.connectorMinVersion !== undefined && !versionAtLeast(a.version, deps.connectorMinVersion)) {
      log.info({ metric: "connector_auth_refused", why: "version" }, "connector socket: a connector from before the proof before any message");
      return void socket.close(CONNECTOR_CLOSE.upgradeRequired, "version");
    }
    // Its owner is disabled (停用账号, B34 review B1): not now — told only to the key's holder (after its signature), as "try again later",
    // so the client keeps its key and connects again once the person is restored.
    if (c.owner_disabled) {
      log.info({ metric: "connector_auth_refused", why: "account_disabled" }, "connector socket: its owner is disabled");
      return void socket.close(CLOSE_TRY_LATER, "account_disabled");
    }
    const capabilities = capabilitiesOf(a.capabilities);
    // (Connector-several-products §3) A connection bound to any product but Claude Code is attached only for a connector that says it
    // understands products: an older one would run Claude Code for it. Told as too old (it says so and stops); nothing raised.
    if (c.product !== PRODUCT_BEFORE_PRODUCTS && capabilities.products !== true) {
      log.info({ metric: "connector_auth_refused", why: "products" }, "connector socket: its connection is of a product this connector does not know");
      return void socket.close(CONNECTOR_CLOSE.upgradeRequired, "product");
    }
    // THE socket fence (§4.2): raised for this socket, proving the connection still live at this generation — with what pays its key Agents.
    const r = await raiseSocket(db, { ...a, capabilities });
    if (!r) return void socket.close(CONNECTOR_CLOSE.unauthenticated, "auth");
    // (EXT-27) Closed while its fence was raised: never attached — the hub would believe a dead socket live until its 45 s.
    if (closed) return;
    session = {
      connectionId: a.connectionId,
      ownerId: r.ownerId,
      generation: a.generation,
      socketSeq: r.socketSeq,
      send,
      close: (code, reason) => socket.close(code, reason),
    };
    hub.attach(session);
    // From here the socket is silent too long at 45 s (F1), not at the 10 s `auth` was given.
    alive();
    await hub.ready(session);
  }

  /** One step of the socket's work, run to its end (never throws: a failure closes the socket). Nothing is handled once the socket closed. */
  async function guarded(step: () => Promise<void>): Promise<void> {
    try {
      if (closed || shared.closing()) return;
      await step();
    } catch {
      log.error({ code: "connector_frame" }, "connector socket: a frame could not be handled; the socket is closed");
      socket.close(1011, "internal");
    }
  }

  /** A run frame, handed to the hub once the socket is authenticated (any frame before that, or none it reads, is dropped: §4.2). */
  async function runFrame(f: Exclude<InboundFrame, { type: "heartbeat" }>): Promise<void> {
    if (session === null) return;
    if (f.type === "run.accept") await hub.accept(session, f);
    else if (f.type === "run.result") await hub.result(session, f, f.text, f.truncated === true, { seen: f.seen, costUsd: f.costUsd });
    else await hub.failed(session, f, f.code, { costUsd: f.costUsd });
  }

  /**
   * SECURITY S4-4 with B1 — the socket's work, in LANES that all start after its authentication (`gate`):
   * - each run's frames (by `offerId`) in order, one at a time — an accept is handled before its result, a result before a later failure
   *   of the same run;
   * - heartbeats in a lane of their own, never behind a run: a result's post may take tens of seconds (an errand's judge, hub.ts
   *   `arrived`), and a heartbeat waiting behind it would go unacknowledged past the connector's 30 s (`localCancelMs`) — which then kills
   *   its other runs and drops the socket. One heartbeat is handled at a time; those that arrive meanwhile are answered once, by the newest
   *   (it names every run the connector holds now);
   * - at most `SLOTS.max` run lanes at once (an honest connector has no more runs than slots); a frame of any further run waits in one
   *   shared lane — so a socket holds at most `SLOTS.max + 1` of the pool's connections, whatever offer ids it makes up.
   */
  let gate: Promise<void> = Promise.resolve();
  let authStarted = false;
  const lanes = new Map<string, Promise<void>>();
  const laneOf = new Map<string, string>();
  const OVERFLOW = "\u0000overflow";
  const BEATS = "\u0000heartbeat";
  let nextBeat: readonly RunRefIn[] | null = null;
  function track(p: Promise<void>): void {
    // (EXT-28) What this socket is handling is what a closing server waits for before the database goes.
    shared.handling(p);
  }
  function enqueue(key: string, step: () => Promise<void>): void {
    let lane = laneOf.get(key) ?? key;
    if (!lanes.has(lane) && lane !== BEATS && [...lanes.keys()].filter((k) => k !== BEATS && k !== OVERFLOW).length >= SLOTS.max) lane = OVERFLOW;
    laneOf.set(key, lane);
    const tail = (lanes.get(lane) ?? gate).then(() => guarded(step));
    lanes.set(lane, tail);
    void tail.then(() => {
      if (lanes.get(lane) !== tail) return;
      lanes.delete(lane);
      for (const [k, l] of laneOf) if (l === lane) laneOf.delete(k);
    });
    track(tail);
  }
  function heartbeat(runs: readonly RunRefIn[]): void {
    const queued = nextBeat !== null;
    nextBeat = runs;
    if (queued) return;
    enqueue(BEATS, async () => {
      const refs = nextBeat ?? [];
      nextBeat = null;
      if (session !== null) await hub.heartbeat(session, refs);
    });
  }

  // SECURITY S4-4 / B4: the frame budget (`FRAMES_PER_OFFER`, `UNSOLICITED_PER_WINDOW`) — past it, closed 1008.
  let windowFrom = 0;
  let inWindow = 0;
  let refused = false;
  /** Whether one more frame is within the budget: a run frame spends a credit of the site's offers first, anything else the window's. */
  function within(runFrame: boolean): boolean {
    if (runFrame && credit > 0) {
      credit -= 1;
      return true;
    }
    const now = (deps.now ?? Date.now)();
    if (now - windowFrom >= FRAME_WINDOW_MS) {
      windowFrom = now;
      inWindow = 0;
    }
    inWindow += 1;
    return inWindow <= UNSOLICITED_PER_WINDOW;
  }

  /** One frame as received: counted, then authentication first (everything after it waits for it), then its lane. */
  function receive(data: Buffer, isBinary: boolean): void {
    if (refused || closed || shared.closing()) return;
    if (isBinary || data.length > MAX_CONNECTOR_FRAME) return void socket.close(1003, "frame");
    let raw: unknown;
    try {
      raw = JSON.parse(data.toString("utf8"));
    } catch {
      return void socket.close(1007, "json");
    }
    const f = authStarted ? parseInbound(raw) : null;
    if (!within(f !== null && f.type !== "heartbeat")) {
      refused = true;
      log.warn({ metric: "connector_frame_budget" }, "connector socket: more frames than the site's offers cause; closed 1008");
      if (session !== null) hub.detach(session);
      return void socket.close(CLOSE_POLICY, "frames");
    }
    alive();
    if (!authStarted) {
      authStarted = true;
      gate = guarded(() => authenticate(raw));
      return track(gate);
    }
    // Any other frame is dropped (§4.2: anything a fence does not match is dropped).
    if (f === null) return;
    if (f.type === "heartbeat") heartbeat(f.runs);
    else enqueue(f.offerId, () => runFrame(f));
  }

  socket.on("message", (data: Buffer, isBinary: boolean) => receive(data, isBinary));
  socket.on("close", () => {
    closed = true;
    clearTimeout(idle);
    if (session !== null) hub.detach(session);
  });
}

/** What the sockets of one registration share (EXT-28): whether the server is closing, and the frames under way. */
export interface SocketsShared {
  closing(): boolean;
  handling(p: Promise<void>): void;
}
const ALONE: SocketsShared = { closing: () => false, handling: () => {} };

/**
 * Registers `CONNECTOR_WS_PATH` (app.ts, with the hub: wire.ts). `@fastify/websocket` must be registered first; with `@fastify/rate-limit`
 * registered (app.ts), the upgrade itself is held to `upgradesPerMinute` a minute per client address (security S4-4): default the
 * connector routes' own number (`PER_ADDRESS_PER_MINUTE`, scaled by the site's rate-limit scale) — over it, 429 and no socket.
 */
export function registerConnectorSocket(app: FastifyInstance, deps: ConnectorSocketDeps): void {
  const scale = (app as { deps?: { config?: { rateLimitScale?: number } } }).deps?.config?.rateLimitScale ?? 1;
  const max = deps.upgradesPerMinute ?? Math.max(1, Math.round(UPGRADES_PER_ADDRESS_PER_MINUTE * scale));
  // (EXT-28) The frames under way on every socket of this registration: a closing server stops taking new ones, then waits for these —
  // this hook is added after the hub's and the database's own, so it runs before them (Fastify runs `onClose` last-added first).
  const under = new Set<Promise<void>>();
  let closing = false;
  const shared: SocketsShared = {
    closing: () => closing,
    handling: (p) => {
      under.add(p);
      void p.then(() => under.delete(p));
    },
  };
  app.addHook("onClose", async () => {
    closing = true;
    while (under.size > 0) await Promise.allSettled([...under]);
  });
  app.get(CONNECTOR_WS_PATH, { websocket: true, config: { rateLimit: { max, timeWindow: "1 minute" } } }, (socket) => {
    if (deps.accepts !== undefined && !deps.accepts()) return void socket.close(CLOSE_TRY_LATER, "off");
    handleConnectorSocket(socket, deps, shared);
  });
}
