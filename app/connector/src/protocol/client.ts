import { sign, type KeyObject } from "node:crypto";
import { PRODUCT_BEFORE_PRODUCTS } from "../products/ids.ts";
import { isEmptyAnswer, type Product, type RunEnd, type RunHandle, type KillWhy } from "../products/product.ts";
import { CLOSE, readOffer, type RunOffer } from "./frames.ts";
import { openSocket as realOpen, type OpenSocket, type WsSocket } from "./ws.ts";

/**
 * THE CONNECTOR'S SIDE of `wss://<site>/api/connector/ws` (design 2026-12-01 revision 4 §4.2; wiring 2026-12-08 §3; the server side is
 * app/service/src/agents/external/socket.ts and hub.ts):
 *
 *  - `hello {nonce}` → `auth {connectionId, generation, sig, version, capabilities}`, `sig` the paired key's Ed25519 signature of
 *    `authMessage` → `ready {socketSeq, product}` — the product the connection was bound to at pairing, which must be the one this computer
 *    stored before anything of the socket is accepted (connector-several-products §2) — then a heartbeat AT ONCE: it moves this process's
 *    running runs to the new socket before any answer is sent on it (a reconnect keeps a running run's lease).
 *  - `run.offer` → (its fences checked: this key's generation, a deadline not past, an attempt newer than any seen of the run, the run not
 *    running here, a payer this window can launch on — never a key run without a key) `run.accept {offerId, runId, attempt}` → **the
 *    product is started only on `run.accepted`** → `run.result {text, truncated, seen?, costUsd?}` or `run.failed {code, costUsd?}`, each
 *    with its offer, run and attempt. An answer of no text, or white space alone, from any product is never a result: `run.failed
 *    {empty_answer}` (products/product.ts `onceMoreIfEmpty`).
 *  - Heartbeat every 15 s, each acknowledged; `run.cancel`, `run.stale` (or an ack naming the offer stale) kill the product's process tree.
 *    THE LOCAL CANCEL: no acknowledgement for 30 s → every product killed (before the site's 45 s lease ends) and the socket, evidently
 *    dead, given up and replaced.
 *  - A finished answer is KEPT until the site answers it `run.done` or `run.stale` — sent at once on a ready socket, and (re)sent on a
 *    later socket once its heartbeat has moved the run there (a socket lost before the site's answer loses no paid reply); a stale run's
 *    answer is dropped.
 *  - Closed 4409 (another window of this key took over), 4401 (the connection is no longer one: 断开, re-paired elsewhere), 4426 (too old):
 *    every product killed, no reconnect. Otherwise reconnect 1 s doubling to 60 s, ±20 % jitter.
 *
 * Events (`onEvent`) carry frame types, ids, counts and close codes only — never a text, a name, a key or a token.
 */
export const SUBPROTOCOL = "haiyo-connector.1";

/** socket.ts `authMessage`: the subprotocol, the hello's nonce, the connection and its generation. */
export const authMessage = (nonce: string, connectionId: string, generation: number): Buffer => Buffer.from(`${SUBPROTOCOL}\n${nonce}\n${connectionId}\n${generation}`, "utf8");

/** §4.2's numbers as the client keeps them. */
export const CLIENT_TIMES = {
  /** A heartbeat every 15 s, each acknowledged. */
  heartbeatMs: 15_000,
  /** No acknowledgement for 30 s → the products are killed locally (before the site's 45 s lease ends). */
  localCancelMs: 30_000,
  /** How often the watchdog looks: the local cancel lands within a second past its 30 s (E11: 30–31 s). */
  watchdogMs: 1_000,
  /** Reconnect 1 s doubling to 60 s, ±20 % jitter. */
  reconnectFirstMs: 1_000,
  reconnectMaxMs: 60_000,
  reconnectJitter: 0.2,
  /** How long an offer's attempt is remembered for its fence: the longest a run may stay queued (sweep.ts `DEADLINES`, the 12 h of a queued run). */
  seenMs: 12 * 3_600_000,
};

/**
 * What this client declares (§4.4 `slots`, default 2; ruling W1: no vendor sessions; key billing D4: `key` — whether this window holds the
 * owner's API key, presence only, never the key: the site reads a key-declared Agent's launches as paid by it, or by the login).
 */
export const CAPABILITIES = { slots: 2, sessions: false, key: false } as const;

/**
 * (connector-several-products §3) What a connector that understands products declares beside them: the site attaches a connection bound
 * to any product but Claude Code only for one that says so (an older connector gets the upgrade-required close, 4426) — so an old
 * connector can never run Claude Code for another product's Agent.
 */
export const UNDERSTANDS_PRODUCTS = { products: true } as const;

export interface Clock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(h: unknown): void;
}
export const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout),
};

export interface ConnectorKey {
  connectionId: string;
  generation: number;
  privateKey: KeyObject;
}
export type ClientEvent = { type: string; [field: string]: unknown };

export interface ClientOptions {
  url: string;
  key: ConnectorKey;
  product: Product;
  /**
   * The product this connection was bound to at pairing, as this computer stored it (connector-several-products §2): every `ready` must
   * name the same one (a site that names none: `PRODUCT_BEFORE_PRODUCTS`) BEFORE any offer of that socket is accepted — an offer that
   * comes before it waits for it — else the connection stops (`stopped`, `why: "product"`): nothing accepted, nothing launched. Absent:
   * no such check (a client of the tests that knows no products).
   */
  pairedProduct?: string;
  version: string;
  capabilities?: Record<string, unknown>;
  clock?: Clock;
  times?: typeof CLIENT_TIMES;
  open?: OpenSocket;
  onEvent?: (e: ClientEvent) => void;
}

/** A run this process executes: accepted by the site; `handle` null once the product ended (its answer sent or held). */
interface Running {
  runId: string;
  attempt: number;
  handle: RunHandle | null;
}
type Frame = Record<string, unknown> & { type?: unknown };

export class ConnectorClient {
  url: string;
  socket: WsSocket | null = null;
  socketSeq: number | null = null;
  ready = false;
  stopped = false;
  lastAck: number | null = null;
  /** The last close this client saw, and how many (never a history: a long-lived window reconnects without end — review #29). */
  lastClose: { code: number; clean: boolean } | null = null;
  closeCount = 0;

  protected readonly key: ConnectorKey;
  protected readonly product: Product;
  protected readonly pairedProduct: string | undefined;
  /** This socket's `ready` named the paired product (always true without `pairedProduct`): offers are accepted only then. */
  protected productHeld = false;
  /** Offers of this socket that came before its `ready` (with `pairedProduct`): handled in order once it named the product, else dropped. */
  protected early: Frame[] = [];
  protected readonly clock: Clock;
  protected readonly times: typeof CLIENT_TIMES;
  protected readonly open: OpenSocket;
  protected readonly version: string;
  protected readonly capabilities: Record<string, unknown>;
  protected readonly emit: (e: ClientEvent) => void;
  /** offerId → the run executed here (accepted by the site). */
  protected readonly running = new Map<string, Running>();
  /** offerId → accept sent, `run.accepted` not yet seen: the product is NOT started for these. */
  protected readonly pending = new Map<string, { runId: string; attempt: number; offer: RunOffer }>();
  /**
   * offerId → a finished run's answer (`run.result` / `run.failed`), KEPT until the site acknowledges it with `run.done` or a definitive
   * `run.stale` (review #23: a frame written to a socket that dies before the site's answer is not delivered). `sentOn`: the socket it was
   * last written to — resent only on another one, once that socket's heartbeat has moved the run to it.
   */
  protected readonly results = new Map<string, { frame: Frame; sentOn: WsSocket | null }>();
  /** runId → the newest attempt offered here, and when (the attempt fence). */
  protected readonly seen = new Map<string, { attempt: number; at: number }>();
  /** The site's clock minus ours, from the hello (an offer's deadline is the site's time). */
  protected skew = 0;
  protected reconnectMs: number;
  protected timers: { heartbeat: unknown; watchdog: unknown; reconnect: unknown } = { heartbeat: null, watchdog: null, reconnect: null };

  constructor(o: ClientOptions) {
    this.url = o.url;
    this.key = o.key;
    this.product = o.product;
    this.pairedProduct = o.pairedProduct;
    this.version = o.version;
    this.capabilities = o.capabilities ?? { ...CAPABILITIES };
    this.clock = o.clock ?? realClock;
    this.times = o.times ?? CLIENT_TIMES;
    this.open = o.open ?? realOpen;
    this.emit = o.onEvent ?? (() => {});
    this.reconnectMs = this.times.reconnectFirstMs;
  }

  async start(): Promise<void> {
    this.stopped = false;
    this.startWatchdog();
    await this.connect();
  }

  /** Stops for good: every product killed, the socket dropped, no timer left. */
  stop(): void {
    this.stopped = true;
    this.clearTimers();
    this.killAll("stop");
    this.socket?.drop();
  }

  protected clearTimers(): void {
    for (const k of Object.keys(this.timers) as Array<keyof typeof this.timers>) {
      if (this.timers[k] !== null) this.clock.clearTimeout(this.timers[k]);
      this.timers[k] = null;
    }
  }

  protected async connect(): Promise<void> {
    if (this.stopped) return;
    let s: WsSocket;
    try {
      s = await this.open(this.url, SUBPROTOCOL);
    } catch {
      this.emit({ type: "connect_failed" });
      return this.scheduleReconnect();
    }
    if (this.stopped) return void s.drop();
    this.socket = s;
    this.ready = false;
    this.productHeld = false;
    this.early = [];
    // (EXT-27) The silence the local cancel measures starts here when nothing was acknowledged before (a first socket, or one after a socket
    // given up): a socket that never says `hello` or `ready` is given up after the same 30 s and replaced, never waited on for good.
    if (this.lastAck === null) this.lastAck = this.clock.now();
    s.onMessage((text) => this.receive(s, text));
    s.onClose(({ code, clean }) => this.closed(s, code, clean));
    this.emit({ type: "socket_open" });
  }

  protected closed(s: WsSocket, code: number, clean: boolean): void {
    if (this.socket !== s) return;
    this.socket = null;
    this.ready = false;
    this.lastClose = { code, clean };
    this.closeCount += 1;
    this.stopHeartbeat();
    this.emit({ type: "socket_closed", code, clean });
    // Offers of this socket not yet accepted are forgotten: the site offers them again (60 s).
    this.pending.clear();
    this.early = [];
    this.productHeld = false;
    if (code === CLOSE.replaced || code === CLOSE.unauthenticated || code === CLOSE.upgradeRequired) {
      // 4409: another process of this key took over — reconnecting would close it in turn (two windows replacing each other forever).
      // 4401 / 4426: no retry can succeed. Every product is killed; the client stops.
      this.killAll("stop");
      this.stopped = true;
      this.clearTimers();
      this.emit({ type: "stopped", code });
      return;
    }
    this.scheduleReconnect();
  }

  protected scheduleReconnect(): void {
    if (this.stopped || this.timers.reconnect !== null) return;
    const t = this.times;
    const wait = Math.round(this.reconnectMs * (1 + (Math.random() * 2 - 1) * t.reconnectJitter));
    this.reconnectMs = Math.min(this.reconnectMs * 2, t.reconnectMaxMs);
    this.emit({ type: "reconnect_in", ms: wait });
    this.timers.reconnect = this.clock.setTimeout(() => {
      this.timers.reconnect = null;
      void this.connect();
    }, wait);
  }

  protected send(frame: Frame): boolean {
    return this.socket?.send(JSON.stringify(frame)) ?? false;
  }

  protected receive(s: WsSocket, text: string): void {
    if (this.socket !== s) return;
    let f: Frame;
    try {
      f = JSON.parse(text) as Frame;
    } catch {
      return;
    }
    if (typeof f !== "object" || f === null) return;
    this.onFrame(f);
  }

  protected onFrame(f: Frame): void {
    switch (f.type) {
      case "hello":
        return this.onHello(f);
      case "ready":
        return this.onReady(f);
      case "desk.wake":
        // A hint for the desktop plugin only. Neither an offer nor a heartbeat, it cannot enter the run loop.
        if (this.ready && f.socketSeq === this.socketSeq && typeof f.agentId === "string") this.emit({ type: "desk.wake", agentId: f.agentId });
        return;
      case "run.offer":
        // (§2) Not before this socket's `ready` named the paired product: an offer that comes first waits for it.
        if (this.pairedProduct !== undefined && !this.productHeld) return void this.early.push(f);
        return this.onOffer(f);
      case "run.accepted":
        return this.onAccepted(f);
      case "run.stale":
        return this.onStale(f.offerId, "stale");
      case "run.cancel":
        return this.onStale(f.offerId, "cancel", typeof f.reason === "string" ? f.reason : "other");
      case "heartbeat.ack":
        return this.onAck(f);
      case "run.done":
        if (typeof f.offerId === "string") {
          this.running.delete(f.offerId);
          this.results.delete(f.offerId);
          this.emit({ type: "run.done", offerId: f.offerId });
        }
        return;
      default:
        return;
    }
  }

  protected onHello(f: Frame): void {
    if (typeof f.nonce !== "string") return;
    const server = typeof f.serverTime === "string" ? Date.parse(f.serverTime) : Number.NaN;
    this.skew = Number.isNaN(server) ? 0 : server - this.clock.now();
    const { connectionId, generation, privateKey } = this.key;
    const sig = sign(null, authMessage(f.nonce, connectionId, generation), privateKey).toString("base64");
    this.send({ type: "auth", connectionId, generation, sig, version: this.version, capabilities: this.capabilities });
  }

  protected onReady(f: Frame): void {
    // (connector-several-products §2) THE PRODUCT CHECK, before anything of this socket is accepted: the site's authenticated `ready`
    // names the product it bound this connection to (a site from before products names none: Claude Code) — another, or anything that is
    // no name, stops this connection for good: no offer accepted, nothing launched, the key kept (the owner pairs again).
    if (this.pairedProduct !== undefined) {
      const named = f.product === undefined ? PRODUCT_BEFORE_PRODUCTS : f.product;
      if (named !== this.pairedProduct) return this.stopForProduct();
      this.productHeld = true;
    }
    this.ready = true;
    this.socketSeq = typeof f.socketSeq === "number" ? f.socketSeq : null;
    this.lastAck = this.clock.now();
    this.reconnectMs = this.times.reconnectFirstMs;
    this.emit({ type: "ready", socketSeq: this.socketSeq });
    this.heartbeat();
    this.startHeartbeat();
    // The offers that came before it, in their order (each through every fence, its deadline included).
    for (const offer of this.early.splice(0)) this.onOffer(offer);
  }

  /** `ready` named another product: every product killed, the socket dropped, no reconnect — said once (`stopped`, `why: "product"`). */
  protected stopForProduct(): void {
    this.early = [];
    this.killAll("stop");
    this.stopped = true;
    this.clearTimers();
    const s = this.socket;
    this.socket = null;
    this.ready = false;
    s?.drop();
    this.emit({ type: "stopped", why: "product" });
  }

  /** THE CLIENT'S FENCES on an offer; an offer that passes is accepted. */
  protected onOffer(f: Frame): void {
    const o = readOffer(f);
    if (o === null) return void this.emit({ type: "offer_dropped", why: "malformed" });
    this.emit({ type: "run.offer", offerId: o.offerId, runId: o.runId, attempt: o.attempt });
    const now = this.clock.now();
    for (const [runId, s] of this.seen) if (now - s.at > this.times.seenMs) this.seen.delete(runId);
    const why =
      o.generation !== this.key.generation
        ? "generation"
        : Date.parse(o.deadline) <= now + this.skew
          ? "deadline"
          : (this.seen.get(o.runId)?.attempt ?? 0) >= o.attempt
            ? "attempt"
            : [...this.running.values()].some((r) => r.runId === o.runId)
              ? "running"
              : this.product.canLaunch !== undefined && !this.product.canLaunch(o.billing, o.budgetUsd)
                ? "billing"
                : null;
    if (why !== null) return void this.emit({ type: "offer_dropped", offerId: o.offerId, why });
    this.seen.set(o.runId, { attempt: o.attempt, at: now });
    this.accept(o);
  }

  /** `run.accept` for offer `o`: recorded as pending; the product waits for `run.accepted`. */
  accept(o: RunOffer): void {
    this.pending.set(o.offerId, { runId: o.runId, attempt: o.attempt, offer: o });
    this.sendAccept(o);
  }

  protected sendAccept(o: RunOffer): void {
    this.send({ type: "run.accept", offerId: o.offerId, runId: o.runId, attempt: o.attempt });
  }

  protected onAccepted(f: Frame): void {
    if (typeof f.offerId !== "string") return;
    const p = this.pending.get(f.offerId);
    this.pending.delete(f.offerId);
    if (!p) return;
    // THE ONE PLACE A PRODUCT IS STARTED: after the site committed the acceptance.
    const entry: Running = { runId: p.runId, attempt: p.attempt, handle: null };
    this.running.set(f.offerId, entry);
    this.emit({ type: "vendor_start", offerId: f.offerId, runId: p.runId });
    const handle = this.product.start({
      offerId: f.offerId,
      runId: p.runId,
      attempt: p.attempt,
      envelope: p.offer.envelope,
      mcp: p.offer.mcp,
      billing: p.offer.billing,
      budgetUsd: p.offer.budgetUsd,
    });
    entry.handle = handle;
    const offerId = f.offerId;
    void handle.done.then((end) => this.finished(offerId, entry, handle, end));
  }

  protected finished(offerId: string, entry: Running, handle: RunHandle, ran: RunEnd): void {
    // (Every product's, found live 2026-12-11) An answer of no text, or white space alone, is no answer: a failure `empty_answer`, its
    // reported cost kept — never a result the site would take for one.
    const end: RunEnd = ran.ok && isEmptyAnswer(ran.text) ? { ok: false, code: "empty_answer", ...(ran.costUsd !== undefined ? { costUsd: ran.costUsd } : {}) } : ran;
    // Processes of the run that could not be seen gone are said on this computer whatever the run's fate (review #13).
    if (!end.ok && end.code === "kill_failed") this.emit({ type: "kill_failed", offerId });
    // Killed (cancelled, stale, lost): the run is not this process's any more — no answer is said to the site. Only what the product had
    // already said the launch cost (Claude Code says it in its last event alone, so only when that event came before the kill) is
    // reported, once, on the socket up now, as a failure `cancelled`: the site keeps it while the run is still fenced there (its owner's
    // interjection) and answers `run.stale` otherwise — then it counts the launch's budget (key billing; the ruling of 2026-12-08).
    if (this.running.get(offerId) !== entry || entry.handle !== handle) {
      if (end.costUsd !== undefined && this.socket && this.ready) {
        this.send({ type: "run.failed", offerId, runId: entry.runId, attempt: entry.attempt, code: "cancelled", costUsd: end.costUsd });
      }
      return;
    }
    entry.handle = null;
    if (!end.ok && end.code === "cancelled") return void this.running.delete(offerId);
    const ref = { offerId, runId: entry.runId, attempt: entry.attempt };
    // What the launch read (key billing D4, D5): which payer it used (an answer only) and what the product said it cost — said only when known.
    const cost = end.costUsd !== undefined ? { costUsd: end.costUsd } : {};
    const frame: Frame = end.ok
      ? { type: "run.result", ...ref, text: end.text, truncated: end.truncated, ...(end.seen !== undefined ? { seen: end.seen } : {}), ...cost }
      : { type: "run.failed", ...ref, code: end.code, ...cost };
    // (K7: which payer an answer's launch used — the window remembers a typed key once a launch on it was accepted. Never a key: a word.)
    // (A failure said to have cost nothing never reached the product with the run's words: `unsent`, which the window's words follow.)
    this.emit({
      type: end.ok ? "answered" : "run_failed",
      offerId,
      ...(end.ok ? (end.seen !== undefined ? { seen: end.seen } : {}) : { code: end.code, ...(end.costUsd === 0 || end.unsent === true ? { unsent: true } : {}) }),
    });
    const kept = { frame, sentOn: null as WsSocket | null };
    this.results.set(offerId, kept);
    if (this.socket && this.ready) this.sendResult(offerId, kept);
    else this.emit({ type: "result_held", offerId });
  }

  /** Writes a kept answer on the current socket (it stays kept until `run.done` / `run.stale`). */
  protected sendResult(offerId: string, kept: { frame: Frame; sentOn: WsSocket | null }): void {
    const s = this.socket;
    if (s === null || !this.send(kept.frame)) return void this.emit({ type: "result_held", offerId });
    kept.sentOn = s;
    this.emit({ type: "result_sent", offerId });
  }

  /** `run.cancel` / `run.stale` for an offer: forgotten if held before `ready` or pending (never accepted afterwards), killed if running. */
  protected onStale(offerId: unknown, why: "stale" | "cancel", reason?: string): void {
    if (typeof offerId !== "string") return;
    this.early = this.early.filter((f) => f.offerId !== offerId);
    this.pending.delete(offerId);
    this.results.delete(offerId);
    const r = this.running.get(offerId);
    if (!r) return;
    this.running.delete(offerId);
    r.handle?.kill(why);
    this.emit({ type: "local_cancel", offerId, why: why === "cancel" ? `cancel:${reason ?? "other"}` : "stale" });
  }

  protected onAck(f: Frame): void {
    this.lastAck = this.clock.now();
    const stale = Array.isArray(f.stale) ? f.stale : [];
    const runs = Array.isArray(f.runs) ? (f.runs as Array<{ offerId?: unknown }>) : [];
    for (const offerId of stale) this.onStale(offerId, "stale");
    for (const { offerId } of runs) {
      if (typeof offerId !== "string") continue;
      // The run is on THIS socket now: its answer, unless already written here, is (re)sent — the site's fence takes it on this socket only.
      const kept = this.results.get(offerId);
      if (kept && kept.sentOn !== this.socket) this.sendResult(offerId, kept);
    }
    this.emit({ type: "ack", runs: runs.length, stale: stale.length });
  }

  heartbeat(): void {
    if (!this.socket || !this.ready) return;
    const runs = [...this.running.entries()].map(([offerId, r]) => ({ offerId, runId: r.runId, attempt: r.attempt }));
    this.send({ type: "heartbeat", runs });
  }

  protected startHeartbeat(): void {
    this.stopHeartbeat();
    const tick = (): void => {
      this.timers.heartbeat = this.clock.setTimeout(() => {
        this.heartbeat();
        tick();
      }, this.times.heartbeatMs);
    };
    tick();
  }

  protected stopHeartbeat(): void {
    if (this.timers.heartbeat !== null) this.clock.clearTimeout(this.timers.heartbeat);
    this.timers.heartbeat = null;
  }

  protected startWatchdog(): void {
    const tick = (): void => {
      this.timers.watchdog = this.clock.setTimeout(() => {
        this.watch();
        tick();
      }, this.times.watchdogMs);
    };
    if (this.timers.watchdog === null) tick();
  }

  /** THE LOCAL CANCEL: no acknowledgement for over 30 s → every product killed, the socket given up (and replaced by the reconnect). */
  protected watch(): void {
    if (this.lastAck === null) return;
    const silent = this.clock.now() - this.lastAck;
    if (silent <= this.times.localCancelMs) return;
    for (const [offerId, r] of this.running) {
      // A finished answer is no process: it stays held, and the next socket's heartbeat moves its run (then it is sent) or finds it stale.
      if (r.handle === null) continue;
      r.handle.kill("lost");
      this.running.delete(offerId);
      this.emit({ type: "local_cancel", offerId, why: "no_ack", silentMs: silent });
    }
    if (this.socket) {
      this.emit({ type: "socket_given_up", silentMs: silent });
      this.lastAck = null;
      this.socket.drop();
    }
  }

  protected killAll(why: KillWhy): void {
    for (const r of this.running.values()) r.handle?.kill(why);
    this.running.clear();
    this.results.clear();
    this.pending.clear();
  }

  /** How many runs this process executes now. */
  get runs(): number {
    return this.running.size;
  }
}
