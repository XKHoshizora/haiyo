import { deskOutcome, isId, isSeq, turnAnswerOf, type DeskRefusal } from "./chat-shape.ts";
import { partsOf, turnFields, visible, type WireTurn } from "./desk-wire.ts";
import { isRecord, type PageResult } from "./protocol.ts";
import { readKept, writeWhole } from "./state.ts";
import { realClock, type Clock } from "./supervisor.ts";

/**
 * THE DESK TURNS WAITING TO BE RECORDED ON HAIYO (docs/design/2026-12-12-dsh-native-session.md §4, third review ruling 6), on the main
 * thread. A finished turn is appended here first — to `<dataDir>/desk-waiting.json`, written whole at every change — and then sent through
 * the worker (the key and the signing are there), with exactly the connection and generation the turn was made under. The waiting turns
 * are the owner's own words on his own computer, in the plugin's own folder; nothing of them is ever logged.
 *
 * Each BINDING (one Agent on one connection, of one generation) is a lane of its own: its turns go oldest first, one request at a time,
 * and a lane that waits — its Agent paused, the site unreachable for it — holds up no other lane.
 *
 *  - Accepted: the next continuation, or the next turn, at once. The site keeps a receipt per turn and continuation, so one sent again
 *    (its acceptance lost, the app closed before it was written here) gets the same answer, never a second copy.
 *  - `order` (the site has not recorded the continuation before this one): the turn goes again from its first part — the receipts answer
 *    the repeats — once; `order` again for that turn is a passing failure, never a loop.
 *  - A passing failure (unreachable, too fast, the account, the Agent paused, the worker restarting): the same request again later — after
 *    5 s, doubling to 5 min, back to 5 s after one is accepted. `not_allowed` the same, only longer — 5 min doubling to 30 min: it may be
 *    this computer's clock, never a reason to give anything up. Never a loop that spins; never dropped for age or number.
 *  - Given up, and counted for the page (「只留在了 DeepSeek Harness」), kept as that count only (the turn itself is in the native
 *    session): a turn the site will never take (`invalid`); a turn whose first part shows nothing (the site refuses such a first part); and
 *    every waiting turn of a binding THIS computer knows is gone — its key list read, no key for that connection and generation (`gone`).
 *  - A write that fails is said on the page (`writeFailed`): until one succeeds, what waits is in memory only. Only a MISSING file is an
 *    empty list: one that is there and cannot be read or parsed is never written over, and nothing is sent until it is read (its turns are
 *    older) — it is read again before any write (`retry`, also each time the page asks how things stand), and `failed` says so meanwhile.
 */

/** A turn as it waits: the wire's turn and how many of its continuations the site has taken. */
export interface WaitingTurn extends WireTurn {
  sent: number;
}

export const SENDING = { firstMs: 5_000, maxMs: 300_000, longMs: 1_800_000 } as const;
export type SendingTimes = { firstMs: number; maxMs: number; longMs?: number };

function waitingOf(v: unknown): WaitingTurn | null {
  if (!isRecord(v) || !isId(v.agentId) || !isId(v.connectionId) || !isSeq(v.generation) || typeof v.turn !== "string" || v.turn === "") return null;
  if (typeof v.endedAt !== "string" || typeof v.said !== "string" || (v.answer !== null && typeof v.answer !== "string") || !isSeq(v.sent)) return null;
  const linked = typeof v.requestId === "string" && (v.end === "completed" || v.end === "failed" || v.end === "stopped")
    ? { requestId: v.requestId, end: v.end as WireTurn["end"] } : {};
  return { ...linked, agentId: v.agentId, connectionId: v.connectionId, generation: v.generation, turn: v.turn, endedAt: v.endedAt, said: v.said, answer: v.answer, sent: v.sent };
}

/** The binding a turn was made under: this Agent on this connection, of this generation. */
const bindingOf = (t: WireTurn): string => `${t.agentId}\n${t.connectionId}\n${t.generation}`;

export interface QueueOptions {
  path: string;
  /** One `turn` request through the worker: its answer as the worker hands it (`{seqs}` or `{refused}`), or the bridge's failure. */
  ask(payload: unknown): Promise<PageResult>;
  clock?: Clock;
  times?: SendingTimes;
  /** Codes and counts only. */
  log?(level: "info" | "warn", text: string): void;
  /** A part of `turn` taken by the site, which said the topic the turn landed in. */
  recorded?(turn: WireTurn, topic: number): void;
}

/** One binding's sending: under way, or waiting for its retry, and how long the next wait is. */
interface Lane {
  running: boolean;
  timer: unknown;
  delayMs: number;
  /** Turns sent again from their first part after an `order` (a second `order` then waits). */
  restarted: Set<string>;
}

/** What one request settled: go on with the lane; wait (a passing failure; `long` for not_allowed); or stop (the queue was stopped). */
type Step = "next" | "wait" | "long" | "stop";

export class DeskQueue {
  private readonly o: QueueOptions;
  private readonly clock: Clock;
  private readonly times: Required<SendingTimes>;
  private waiting: WaitingTurn[] = [];
  private stuck: Record<string, number> = {};
  private readonly lanes = new Map<string, Lane>();
  private stopped = true;
  /** The file's content is known (it was read, or there is none). */
  private loaded = false;
  /** The last write did not reach the disk. */
  writeFailed = false;

  constructor(o: QueueOptions) {
    this.o = o;
    this.clock = o.clock ?? realClock;
    this.times = { longMs: SENDING.longMs, ...(o.times ?? SENDING) };
    this.load();
  }

  /** The file is there and could not be read: nothing is sent or written until it can be (`retry`). */
  get failed(): boolean {
    return !this.loaded;
  }

  /**
   * Reads the file once more when it could not be read — then what it held goes first, before what came meanwhile (newer), the result is
   * written and sending begins. True once the file's content is known. Never writes over a file it could not read.
   */
  retry(): boolean {
    if (this.loaded) return true;
    if (!this.load()) return false;
    this.save();
    this.kickAll();
    return true;
  }

  /**
   * The file into memory — only a missing file is an empty list; one there that cannot be read or parsed (or is not a list's shape) leaves
   * `loaded` false. Turns added before it could be read come after its own.
   */
  private load(): boolean {
    const r = readKept(this.o.path);
    if (r.state === "failed" || (r.state === "read" && !isRecord(r.value))) return false;
    const v = r.state === "read" ? (r.value as Record<string, unknown>) : {};
    const waiting: WaitingTurn[] = [];
    for (const t of Array.isArray(v.waiting) ? v.waiting : []) {
      const w = waitingOf(t);
      if (w !== null) waiting.push(w);
    }
    const stuck: Record<string, number> = { ...this.stuck };
    if (isRecord(v.stuck)) for (const [agentId, n] of Object.entries(v.stuck)) if (isId(agentId) && isSeq(n) && n > 0) stuck[agentId] = (stuck[agentId] ?? 0) + n;
    this.waiting = [...waiting, ...this.waiting];
    this.stuck = stuck;
    this.loaded = true;
    return true;
  }

  /** Sending begins (what waited since the last run of the app included), every binding in its own lane — once the file is known. */
  start(): void {
    this.stopped = false;
    this.kickAll();
  }

  private kickAll(): void {
    for (const binding of new Set(this.waiting.map(bindingOf))) this.kick(binding);
  }

  /** No more requests, nothing more written: a later instance (the plugin loaded again) goes on from the file. */
  stop(): void {
    this.stopped = true;
    for (const lane of this.lanes.values()) {
      if (lane.timer !== null) this.clock.clearTimeout(lane.timer);
      lane.timer = null;
    }
  }

  /** A finished turn, appended and written, then sent in its binding's order (the file read again first, when it could not be). */
  add(turn: WireTurn): void {
    this.waiting.push({ ...turn, sent: 0 });
    if (this.retry()) {
      this.save();
      this.kick(bindingOf(turn));
    }
  }

  /** Whether a turn of this native session waits here still (the site has not answered it yet). */
  holds(sessionId: string): boolean {
    return this.waiting.some((t) => t.turn.slice(0, t.turn.indexOf("/")) === sessionId);
  }

  /** Per Agent: turns waiting, and turns that stayed only in DeepSeek Harness. */
  counts(): Map<string, { waiting: number; stuck: number }> {
    const out = new Map<string, { waiting: number; stuck: number }>();
    const entry = (agentId: string) => out.get(agentId) ?? out.set(agentId, { waiting: 0, stuck: 0 }).get(agentId)!;
    for (const t of this.waiting) entry(t.agentId).waiting += 1;
    for (const [agentId, n] of Object.entries(this.stuck)) entry(agentId).stuck += n;
    return out;
  }

  private lane(binding: string): Lane {
    let lane = this.lanes.get(binding);
    if (lane === undefined) this.lanes.set(binding, (lane = { running: false, timer: null, delayMs: this.times.firstMs, restarted: new Set() }));
    return lane;
  }

  /** The binding's sending, unless it is under way or its retry is due later. */
  private kick(binding: string): void {
    // (What waited in a file not read yet is older than anything here: nothing is sent before it is known.)
    if (!this.loaded) return;
    const lane = this.lane(binding);
    if (this.stopped || lane.running || lane.timer !== null) return;
    void this.drain(binding, lane).catch(() => {
      lane.running = false;
    });
  }

  private async drain(binding: string, lane: Lane): Promise<void> {
    lane.running = true;
    try {
      for (;;) {
        if (this.stopped) return;
        const head = this.waiting.find((t) => bindingOf(t) === binding);
        if (head === undefined) {
          this.lanes.delete(binding);
          return;
        }
        const step = await this.sendHead(head, lane);
        if (step === "stop") return;
        if (step !== "next") return this.retryLater(lane, binding, step === "long");
        lane.delayMs = this.times.firstMs;
      }
    } finally {
      lane.running = false;
    }
  }

  /** The binding's oldest turn's next continuation sent, and what that settled. */
  private async sendHead(head: WaitingTurn, lane: Lane): Promise<Step> {
    let parts: ReturnType<typeof partsOf>;
    try {
      parts = partsOf(head);
    } catch {
      return this.leaveOut([head], "too big");
    }
    // The site refuses a first part that shows nothing: such a turn can never be recorded.
    if (head.sent === 0 && (parts.length === 0 || !(visible(parts[0]!.said) || visible(parts[0]!.answer)))) return this.leaveOut([head], "blank");
    if (head.sent >= parts.length) return this.done(head, lane);
    const part = parts[head.sent]!;
    let r: PageResult;
    try {
      r = await this.o.ask({ connectionId: head.connectionId, generation: head.generation, ...turnFields(head, part) });
    } catch {
      r = { ok: false, error: { code: "haiyo/internal", message: "haiyo/internal", details: {} } };
    }
    // Stopped meanwhile: whatever came back is for the next instance to find out again (the site answers a repeat the same).
    if (this.stopped) return "stop";
    const outcome = r.ok ? deskOutcome(r.value, turnAnswerOf) : ({ ok: false, why: "unavailable" } as { ok: false; why: DeskRefusal });
    if (outcome.ok) {
      if (outcome.value.topic !== undefined) {
        try {
          this.o.recorded?.(head, outcome.value.topic);
        } catch {
          // the recording stands
        }
      }
      head.sent += 1;
      if (head.sent >= parts.length) return this.done(head, lane);
      this.save();
      return "next";
    }
    switch (outcome.why) {
      case "order":
        // The site lost the thread of this turn: once more from its first part; a second time, it waits.
        if (lane.restarted.has(head.turn)) return "wait";
        lane.restarted.add(head.turn);
        head.sent = 0;
        this.save();
        return "next";
      case "invalid":
        return this.leaveOut([head], "invalid");
      case "gone": {
        const binding = bindingOf(head);
        return this.leaveOut(
          this.waiting.filter((t) => bindingOf(t) === binding),
          "gone",
        );
      }
      case "not_allowed":
        return "long";
      default:
        return "wait";
    }
  }

  private done(head: WaitingTurn, lane: Lane): "next" {
    this.waiting = this.waiting.filter((t) => t !== head);
    lane.restarted.delete(head.turn);
    this.save();
    return "next";
  }

  /** `turns` given up for good, each counted for its Agent. */
  private leaveOut(turns: WaitingTurn[], why: string): "next" {
    const out = new Set(turns);
    this.waiting = this.waiting.filter((t) => !out.has(t));
    for (const t of turns) this.stuck[t.agentId] = (this.stuck[t.agentId] ?? 0) + 1;
    this.o.log?.("warn", `desk turns left out why=${why} count=${turns.length}`);
    this.save();
    return "next";
  }

  /** The lane tried again later: a passing failure's wait doubles to 5 min; `not_allowed`'s starts there and doubles to 30 min. */
  private retryLater(lane: Lane, binding: string, long: boolean): void {
    if (this.stopped || lane.timer !== null) return;
    const wait = long ? Math.max(lane.delayMs, this.times.maxMs) : Math.min(lane.delayMs, this.times.maxMs);
    lane.delayMs = Math.min(wait * 2, long ? this.times.longMs : this.times.maxMs);
    lane.timer = this.clock.setTimeout(() => {
      lane.timer = null;
      this.kick(binding);
    }, wait);
  }

  private save(): void {
    if (!this.loaded) return;
    const ok = writeWhole(this.o.path, { waiting: this.waiting, stuck: this.stuck });
    if (!ok && !this.writeFailed) this.o.log?.("warn", "desk waiting list not written");
    this.writeFailed = !ok;
  }
}
