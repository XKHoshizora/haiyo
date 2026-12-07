// TEST ONLY — the real connector client (src/protocol/client.ts) with the surface app/service/tests/external-e11.test.ts drives a client
// through (app/connector-stub's `StubClient`): the frames it received, its close codes, E11's faults, a closed lid, a half-open socket.
// Nothing here is part of the program: the faults override the client's own steps (an accept not written, a `run.accepted` lost, a frozen
// process) and its product is a vendor on the scenario's manual clock (`ClockVendor`), so E11's time is the scenario's. The real product's
// launch, init assertion and tree kill are tested against a fake `claude` (tests/claude-*.test.ts).
import { createPrivateKey, type KeyObject } from "node:crypto";
import { ConnectorClient, realClock, type ClientEvent, type Clock, CLIENT_TIMES } from "../src/protocol/client.ts";
import { readOffer, type RunOffer } from "../src/protocol/frames.ts";
import type { WsSocket } from "../src/protocol/ws.ts";
import type { KillWhy, Product, RunEnd, RunHandle, RunInput } from "../src/products/product.ts";

export type E11Frame = { type: string; [field: string]: any };

/** A pretend product on the scenario's clock: answers after `ms` (never when `Infinity`), counts its starts and kills per run. */
export class ClockVendor implements Product {
  readonly starts = new Map<string, number>();
  readonly kills = new Map<string, number>();
  private readonly clock: Clock;
  ms: number;
  constructor(clock: Clock, ms = 1_000) {
    this.clock = clock;
    this.ms = ms;
  }
  start(run: RunInput): RunHandle {
    this.starts.set(run.runId, (this.starts.get(run.runId) ?? 0) + 1);
    let settle!: (e: RunEnd) => void;
    const done = new Promise<RunEnd>((r) => (settle = r));
    const timer = this.ms === Infinity ? null : this.clock.setTimeout(() => settle({ ok: true, text: "E11 connector reply", truncated: false }), this.ms);
    let killed = false;
    return {
      done,
      kill: (_why: KillWhy) => {
        if (killed) return;
        killed = true;
        this.kills.set(run.runId, (this.kills.get(run.runId) ?? 0) + 1);
        if (timer !== null) this.clock.clearTimeout(timer);
        settle({ ok: false, code: "cancelled" });
      },
    };
  }
}

export interface E11Init {
  url: string;
  key: { connectionId: string; generation: number; privateKey: KeyObject | string };
  version?: string;
  capabilities?: Record<string, unknown>;
  clock?: Clock;
  vendorMs?: number;
  onEvent?: (e: ClientEvent) => void;
  times?: typeof CLIENT_TIMES;
}

export class E11Connector extends ConnectorClient {
  /** Everything received, parsed. */
  readonly frames: E11Frame[] = [];
  /** Every close, in order (the scenario's observer; the program itself keeps only the last — review #29). */
  readonly closes: Array<{ code: number; clean: boolean }> = [];
  readonly vendor: ClockVendor;
  /**
   * E11's switches: offers left unanswered; the next n accepts not written; the next n `run.accepted` lost with the socket; `reconnect`
   * false holds the reconnect (a sleeping machine runs no timer: the scenario's `lid` releases it at wake and connects itself).
   */
  readonly faults = { neverAccept: false, loseAccept: 0, loseAccepted: 0, reconnect: true };
  private frozenUntil: number | null = null;
  private freezeTimer: unknown = null;

  constructor(o: E11Init) {
    const clock = o.clock ?? realClock;
    const vendor = new ClockVendor(clock, o.vendorMs ?? 1_000);
    const privateKey = typeof o.key.privateKey === "string" ? createPrivateKey(o.key.privateKey) : o.key.privateKey;
    super({
      url: o.url,
      key: { connectionId: o.key.connectionId, generation: o.key.generation, privateKey },
      product: vendor,
      version: o.version ?? "1.2.0",
      ...(o.capabilities ? { capabilities: o.capabilities } : {}),
      clock,
      ...(o.times ? { times: o.times } : {}),
      ...(o.onEvent ? { onEvent: o.onEvent } : {}),
    });
    this.vendor = vendor;
  }

  frame(type: string, n = 1): E11Frame | undefined {
    return this.frames.filter((f) => f.type === type)[n - 1];
  }
  count(type: string): number {
    return this.frames.filter((f) => f.type === type).length;
  }
  /** A frame as is (a scenario's late or foreign frame). */
  sendRaw(frame: Record<string, unknown>): boolean {
    return this.send(frame);
  }

  protected override closed(s: WsSocket, code: number, clean: boolean): void {
    if (this.socket === s) this.closes.push({ code, clean });
    super.closed(s, code, clean);
  }

  protected override onFrame(f: Record<string, unknown>): void {
    this.frames.push(f as E11Frame);
    super.onFrame(f);
  }
  protected override onOffer(f: Record<string, unknown>): void {
    if (this.faults.neverAccept) return void this.emit({ type: "run.offer", offerId: f.offerId, runId: f.runId, attempt: f.attempt });
    super.onOffer(f);
  }
  /** `run.accept` for an offer frame as received (the scenario accepts a held offer itself). */
  override accept(o: RunOffer | E11Frame): void {
    const offer = "envelope" in o && o.type === "run.offer" ? readOffer(o as Record<string, unknown>) : null;
    if (offer !== null) super.accept(offer);
  }
  protected override sendAccept(o: RunOffer): void {
    if (this.faults.loseAccept > 0) {
      this.faults.loseAccept -= 1;
      return void this.emit({ type: "accept_lost", offerId: o.offerId });
    }
    super.sendAccept(o);
  }
  protected override onAccepted(f: Record<string, unknown>): void {
    if (this.faults.loseAccepted > 0) {
      this.faults.loseAccepted -= 1;
      this.emit({ type: "accepted_lost", offerId: f.offerId });
      return void this.socket?.drop();
    }
    super.onAccepted(f);
  }

  protected override scheduleReconnect(): void {
    if (this.faults.reconnect) super.scheduleReconnect();
  }
  /** A new socket now (the scenario's wake after a socket lost while asleep). */
  override async connect(): Promise<void> {
    await super.connect();
  }

  private frozen(): boolean {
    return this.frozenUntil !== null && this.clock.now() < this.frozenUntil;
  }
  override heartbeat(): void {
    if (!this.frozen()) super.heartbeat();
  }
  protected override watch(): void {
    if (!this.frozen()) super.watch();
  }

  /** A closed lid for `ms`: nothing read, nothing written, no heartbeat, no watchdog; on wake the watchdog looks first, then it reads. */
  freeze(ms: number): void {
    this.frozenUntil = this.clock.now() + ms;
    this.socket?.stopReading();
    if (this.socket) this.socket.writing = false;
    this.emit({ type: "frozen", ms });
    this.freezeTimer = this.clock.setTimeout(() => this.wake(), ms);
  }
  private wake(): void {
    this.freezeTimer = null;
    this.frozenUntil = null;
    this.emit({ type: "woken" });
    this.watch();
    if (this.socket) {
      this.socket.writing = true;
      this.socket.resumeReading();
    }
    this.heartbeat();
  }

  /** A half-open socket: the process gone without a FIN — nothing more read or written, the site's close never answered. */
  halfOpen(): void {
    this.stopped = true;
    this.clearTimers();
    if (this.freezeTimer !== null) this.clock.clearTimeout(this.freezeTimer);
    const s = this.socket;
    if (!s) return;
    s.answerClose = false;
    s.writing = false;
    s.stopReading();
    this.emit({ type: "half_open" });
  }
  /** The receive path stops (bytes left unread); sending, heartbeats included, goes on. */
  stopReading(): void {
    this.socket?.stopReading();
    this.emit({ type: "stopped_reading" });
  }
  /** The TCP connection dropped with no close frame; the client reconnects by its schedule. */
  drop(): void {
    this.socket?.drop();
  }
  /** A new socket of the same key, now. */
  async reconnectNow(): Promise<void> {
    if (this.timers.reconnect !== null) this.clock.clearTimeout(this.timers.reconnect);
    this.timers.reconnect = null;
    const s = this.socket;
    this.socket = null;
    s?.drop();
    this.stopped = false;
    await this.connect();
  }
  override stop(): void {
    if (this.freezeTimer !== null) this.clock.clearTimeout(this.freezeTimer);
    super.stop();
  }
}
