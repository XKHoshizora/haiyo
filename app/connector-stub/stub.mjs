// E11 stub client (design 2026-12-01 revision 4, §4.2 The protocol; §10.1 E11) — the connector side of
// `wss://<site>/api/connector/ws`, subprotocol `haiyo-connector.1`, as app/service/src/agents/external/socket.ts and hub.ts
// speak it today, with switches that reproduce E11's faults deterministically. Plain Node (>= 22), no dependency.
//
// What a real connector (task C1) must copy is marked "C1:" below; the faults are marked "FAULT:".
//
// Never logged or emitted: message text, names, keys. Events carry frame types, ids, counts and close codes only.

import { sign } from "node:crypto";
import { openSocket } from "./ws-client.mjs";

export const SUBPROTOCOL = "haiyo-connector.1";

/** §4.2's numbers as the client keeps them. */
export const CLIENT_TIMES = {
  /** C1: a heartbeat every 15 s, each acknowledged. */
  heartbeatMs: 15_000,
  /** C1: no acknowledgement for 30 s → the vendor process is killed locally (before the site's 45 s lease ends). */
  localCancelMs: 30_000,
  /** C1: how often the watchdog looks (a woken process's timers fire at once, so a freeze is seen on wake). */
  watchdogMs: 1_000,
  /** C1: reconnect 1 s doubling to 60 s, ±20 % jitter. */
  reconnectFirstMs: 1_000,
  reconnectMaxMs: 60_000,
  reconnectJitter: 0.2,
};

/** The message a socket's auth signs (socket.ts `authMessage`): subprotocol, the hello's nonce, connection, generation. */
export const authMessage = (nonce, connectionId, generation) => Buffer.from(`${SUBPROTOCOL}\n${nonce}\n${connectionId}\n${generation}`, "utf8");

/** The real clock. Tests pass a manual one: `{ now(), setTimeout(fn, ms), clearTimeout(h) }`. */
export const realClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h),
};

/**
 * A pretend vendor: started only on `run.accepted`; answers after `ms` with a fixed text; killed on any local cancel.
 * Counts what happened per run so a scenario can show that no run was executed twice.
 */
export class StubVendor {
  constructor(clock, ms = 1_000) {
    this.clock = clock;
    this.ms = ms;
    /** runId → number of times the vendor was started for it. */
    this.starts = new Map();
    /** runId → number of times it was killed locally. */
    this.kills = new Map();
    this.timers = new Map();
  }
  start(runId, done) {
    this.starts.set(runId, (this.starts.get(runId) ?? 0) + 1);
    if (this.ms === Infinity) return;
    this.timers.set(
      runId,
      this.clock.setTimeout(() => {
        this.timers.delete(runId);
        done("E11 stub reply");
      }, this.ms),
    );
  }
  kill(runId) {
    this.kills.set(runId, (this.kills.get(runId) ?? 0) + 1);
    const t = this.timers.get(runId);
    if (t !== undefined) this.clock.clearTimeout(t);
    this.timers.delete(runId);
  }
  running(runId) {
    return this.timers.has(runId) || (this.ms === Infinity && (this.starts.get(runId) ?? 0) > (this.kills.get(runId) ?? 0));
  }
}

/**
 * One connector process. `key` = `{ connectionId, generation, privateKey }` (a node KeyObject or PKCS#8 PEM of the
 * paired Ed25519 key). Call `start()`; it connects, authenticates and keeps itself connected until `stop()`.
 */
export class StubClient {
  constructor({ url, key, version = "1.2.0", capabilities = { slots: 2 }, clock = realClock, vendorMs = 1_000, onEvent = () => {}, times = CLIENT_TIMES }) {
    this.url = url;
    this.key = key;
    this.version = version;
    this.capabilities = capabilities;
    this.clock = clock;
    this.times = times;
    this.vendor = new StubVendor(clock, vendorMs);
    this.onEvent = onEvent;
    /** Everything received, as parsed frames (tests read it; the runner never prints it). */
    this.frames = [];
    /** Every close this client saw: `{ code, clean }`. */
    this.closes = [];
    this.socket = null;
    this.socketSeq = null;
    this.ready = false;
    /** offerId → { runId, attempt } accepted by the site (`run.accepted` seen): the runs this process executes. */
    this.running = new Map();
    /** offerId → { runId, attempt } accept sent, `run.accepted` not yet seen. The vendor is NOT started for these. */
    this.pending = new Map();
    /** Answers the vendor gave for runs whose socket was gone: posted after the next socket's heartbeat moved them. */
    this.unsent = new Map();
    this.lastAck = null;
    this.stopped = false;
    this.frozenUntil = null;
    this.reconnectMs = times.reconnectFirstMs;
    this.timers = { heartbeat: null, watchdog: null, reconnect: null, freeze: null };
    this.waiters = new Set();
    /**
     * FAULT switches. Each is read when the event it governs happens.
     *  - neverAccept: offers are left unanswered.
     *  - loseAccept: n — the next n `run.accept` frames are "sent" but lost before the site (not written).
     *  - loseAccepted: n — the next n `run.accepted` frames are lost: discarded, and the socket dropped (no close frame).
     *  - reconnect: false — do not reconnect after a close (a dead process).
     *  - noHeartbeat: true — heartbeats stop (the watchdog still runs).
     */
    this.faults = { neverAccept: false, loseAccept: 0, loseAccepted: 0, reconnect: true, noHeartbeat: false };
  }

  emit(e) {
    this.onEvent(e);
    for (const w of [...this.waiters]) w();
  }

  /** Resolves when `pred()` holds (checked on every event), or rejects after `ms` of the REAL clock. */
  until(pred, ms = 5_000, what = "condition") {
    return new Promise((resolve, reject) => {
      const check = () => {
        if (!pred()) return false;
        this.waiters.delete(check);
        clearTimeout(timer);
        resolve();
        return true;
      };
      const timer = setTimeout(() => {
        this.waiters.delete(check);
        reject(new Error(`stub: timed out waiting for ${what}`));
      }, ms);
      this.waiters.add(check);
      check();
    });
  }

  /** The n-th frame of `type` received (1-based), or undefined. */
  frame(type, n = 1) {
    return this.frames.filter((f) => f.type === type)[n - 1];
  }
  count(type) {
    return this.frames.filter((f) => f.type === type).length;
  }

  async start() {
    this.stopped = false;
    this.startWatchdog();
    await this.connect();
  }

  stop() {
    this.stopped = true;
    for (const k of Object.keys(this.timers)) {
      if (this.timers[k] !== null) this.clock.clearTimeout(this.timers[k]);
      this.timers[k] = null;
    }
    for (const { runId } of this.running.values()) this.vendor.kill(runId);
    this.running.clear();
    this.socket?.drop();
  }

  async connect() {
    if (this.stopped) return;
    let s;
    try {
      s = await openSocket(this.url, SUBPROTOCOL);
    } catch {
      this.emit({ type: "connect_failed" });
      return this.scheduleReconnect();
    }
    this.socket = s;
    this.ready = false;
    s.onMessage((text) => this.receive(s, text));
    s.onClose(({ code, clean }) => this.closed(s, code, clean));
    this.emit({ type: "socket_open" });
  }

  closed(s, code, clean) {
    if (this.socket !== s) return;
    this.socket = null;
    this.ready = false;
    this.closes.push({ code, clean });
    this.stopHeartbeat();
    this.emit({ type: "socket_closed", code, clean });
    // Every offer this socket was given and not accepted is forgotten: the site offers again (60 s) — or accepted on the
    // next socket under the offer it already holds.
    this.pending.clear();
    // C1: 4409 = another process of the same key replaced this one. Reconnecting would close that one in turn (two
    // copies would replace each other forever); this process stops and kills what it runs. 4401 / 4426: no retry.
    if (code === 4409 || code === 4401 || code === 4426) {
      for (const { runId } of this.running.values()) this.vendor.kill(runId);
      this.running.clear();
      this.stopped = true;
      return;
    }
    this.scheduleReconnect();
  }

  scheduleReconnect() {
    if (this.stopped || !this.faults.reconnect || this.timers.reconnect !== null) return;
    const t = this.times;
    const jitter = 1 + (Math.random() * 2 - 1) * t.reconnectJitter;
    const wait = Math.round(this.reconnectMs * jitter);
    this.reconnectMs = Math.min(this.reconnectMs * 2, t.reconnectMaxMs);
    this.emit({ type: "reconnect_in", ms: wait });
    this.timers.reconnect = this.clock.setTimeout(() => {
      this.timers.reconnect = null;
      void this.connect();
    }, wait);
  }

  send(frame) {
    return this.socket?.send(JSON.stringify(frame)) ?? false;
  }

  /** Sends a frame as is (a scenario's late or foreign frame). */
  sendRaw(frame) {
    return this.send(frame);
  }

  receive(s, text) {
    if (this.socket !== s) return;
    let f;
    try {
      f = JSON.parse(text);
    } catch {
      return;
    }
    this.frames.push(f);
    if (f.type === "hello") return this.onHello(f);
    if (f.type === "ready") return this.onReady(f);
    if (f.type === "run.offer") return this.onOffer(f);
    if (f.type === "run.accepted") return this.onAccepted(f);
    if (f.type === "run.stale" || f.type === "run.cancel") return this.onStale(f);
    if (f.type === "heartbeat.ack") return this.onAck(f);
    if (f.type === "run.done") {
      this.running.delete(f.offerId);
      this.emit({ type: "run.done", offerId: f.offerId, outcome: f.outcome });
    }
  }

  onHello(f) {
    const { connectionId, generation, privateKey } = this.key;
    const sig = sign(null, authMessage(f.nonce, connectionId, generation), privateKey).toString("base64");
    this.send({ type: "auth", connectionId, generation, sig, version: this.version, capabilities: this.capabilities });
  }

  onReady(f) {
    this.ready = true;
    this.socketSeq = f.socketSeq;
    this.lastAck = this.clock.now();
    this.reconnectMs = this.times.reconnectFirstMs;
    this.emit({ type: "ready", socketSeq: f.socketSeq });
    // C1: the first heartbeat at once — it MOVES this process's running runs to the new socket (§4.2) before any
    // answer is posted on it.
    this.heartbeat();
    this.startHeartbeat();
  }

  onOffer(f) {
    this.emit({ type: "run.offer", offerId: f.offerId, runId: f.runId, attempt: f.attempt });
    if (this.faults.neverAccept) return;
    this.accept(f);
  }

  /** `run.accept` for offer `f`: recorded as pending; the vendor waits for `run.accepted`. */
  accept(f) {
    this.pending.set(f.offerId, { runId: f.runId, attempt: f.attempt });
    if (this.faults.loseAccept > 0) {
      this.faults.loseAccept -= 1;
      this.emit({ type: "accept_lost", offerId: f.offerId });
      return;
    }
    this.send({ type: "run.accept", offerId: f.offerId, runId: f.runId, attempt: f.attempt });
  }

  onAccepted(f) {
    const p = this.pending.get(f.offerId);
    if (this.faults.loseAccepted > 0) {
      this.faults.loseAccepted -= 1;
      this.emit({ type: "accepted_lost", offerId: f.offerId });
      this.socket?.drop();
      return;
    }
    this.pending.delete(f.offerId);
    if (!p) return;
    // C1: the vendor starts ONLY here, after the site committed the acceptance.
    this.running.set(f.offerId, p);
    this.emit({ type: "vendor_start", offerId: f.offerId, runId: p.runId });
    this.vendor.start(p.runId, (text) => this.answer(f.offerId, text));
  }

  answer(offerId, text) {
    const r = this.running.get(offerId);
    if (!r) return;
    const frame = { type: "run.result", offerId, runId: r.runId, attempt: r.attempt, text };
    if (this.socket && this.ready) {
      this.send(frame);
      this.emit({ type: "result_sent", offerId });
    } else {
      // C1: no socket now — kept until the next socket's heartbeat has moved the run (then posted, or dropped as stale).
      this.unsent.set(offerId, frame);
      this.emit({ type: "result_held", offerId });
    }
  }

  onStale(f) {
    this.pending.delete(f.offerId);
    const r = this.running.get(f.offerId);
    this.unsent.delete(f.offerId);
    if (!r) return;
    // C1: `run.cancel` or `run.stale` for a running run → kill the vendor locally.
    this.running.delete(f.offerId);
    this.vendor.kill(r.runId);
    this.emit({ type: "local_cancel", offerId: f.offerId, why: f.type === "run.cancel" ? `cancel:${f.reason}` : "stale" });
  }

  onAck(f) {
    this.lastAck = this.clock.now();
    for (const offerId of f.stale ?? []) this.onStale({ type: "run.stale", offerId });
    for (const { offerId } of f.runs ?? []) {
      const held = this.unsent.get(offerId);
      if (held) {
        this.unsent.delete(offerId);
        this.send(held);
        this.emit({ type: "result_sent", offerId });
      }
    }
    this.emit({ type: "ack", runs: (f.runs ?? []).length, stale: (f.stale ?? []).length });
  }

  heartbeat() {
    if (!this.socket || !this.ready || this.faults.noHeartbeat || this.frozen()) return;
    const runs = [...this.running.entries()].map(([offerId, r]) => ({ offerId, runId: r.runId, attempt: r.attempt }));
    this.send({ type: "heartbeat", runs });
  }

  startHeartbeat() {
    this.stopHeartbeat();
    const tick = () => {
      this.timers.heartbeat = this.clock.setTimeout(() => {
        this.heartbeat();
        tick();
      }, this.times.heartbeatMs);
    };
    tick();
  }

  stopHeartbeat() {
    if (this.timers.heartbeat !== null) this.clock.clearTimeout(this.timers.heartbeat);
    this.timers.heartbeat = null;
  }

  startWatchdog() {
    const tick = () => {
      this.timers.watchdog = this.clock.setTimeout(() => {
        this.watch();
        tick();
      }, this.times.watchdogMs);
    };
    if (this.timers.watchdog === null) tick();
  }

  /**
   * C1: THE LOCAL CANCEL. With runs executing and no acknowledgement for 30 s, every vendor process is killed, and the
   * socket — evidently dead — is dropped and replaced (the next socket's heartbeat finds those runs stale or moves
   * them). The site's lease (45 s) has not ended yet, so the vendor is never running for a run the site gave up.
   */
  watch() {
    if (this.frozen() || this.lastAck === null) return;
    const silent = this.clock.now() - this.lastAck;
    if (silent <= this.times.localCancelMs) return;
    if (this.running.size > 0) {
      for (const [offerId, r] of this.running) {
        this.vendor.kill(r.runId);
        this.emit({ type: "local_cancel", offerId, why: "no_ack", silentMs: silent });
      }
      this.running.clear();
    }
    if (this.socket) {
      this.emit({ type: "socket_given_up", silentMs: silent });
      const s = this.socket;
      this.lastAck = null;
      s.drop();
    }
  }

  frozen() {
    return this.frozenUntil !== null && this.clock.now() < this.frozenUntil;
  }

  /**
   * FAULT: a closed lid for `ms` — the process does nothing at all: no reading, no writing, no timers. On wake its
   * timers fire at once (the watchdog first: it sees how long the last acknowledgement is ago), then it reads what
   * waited in the kernel.
   */
  freeze(ms) {
    this.frozenUntil = this.clock.now() + ms;
    this.socket?.stopReading();
    if (this.socket) this.socket.writing = false;
    this.emit({ type: "frozen", ms });
    this.timers.freeze = this.clock.setTimeout(() => this.wake(), ms);
  }

  wake() {
    this.timers.freeze = null;
    this.frozenUntil = null;
    this.emit({ type: "woken" });
    this.watch();
    if (this.socket) {
      this.socket.writing = true;
      this.socket.resumeReading();
    }
    this.heartbeat();
  }

  /**
   * FAULT: a half-open socket — the process is gone without a FIN: nothing read, nothing written, the site's close
   * frame never answered; the TCP connection stays up until the site destroys it. This client does nothing more.
   */
  halfOpen() {
    this.stopped = true;
    for (const k of Object.keys(this.timers)) {
      if (this.timers[k] !== null) this.clock.clearTimeout(this.timers[k]);
      this.timers[k] = null;
    }
    const s = this.socket;
    if (!s) return;
    s.answerClose = false;
    s.writing = false;
    s.stopReading();
    this.emit({ type: "half_open" });
  }

  /** FAULT: the receive path stops (bytes left unread) while the send path, heartbeats included, goes on. */
  stopReading() {
    this.socket?.stopReading();
    this.emit({ type: "stopped_reading" });
  }

  /** FAULT: the TCP connection dropped with no close frame (network gone); the client reconnects by its schedule. */
  drop() {
    this.socket?.drop();
  }

  /** Reconnect now (a new socket of the same key, this process). */
  async reconnectNow() {
    if (this.timers.reconnect !== null) this.clock.clearTimeout(this.timers.reconnect);
    this.timers.reconnect = null;
    const s = this.socket;
    this.socket = null;
    s?.drop();
    this.stopped = false;
    await this.connect();
  }
}
