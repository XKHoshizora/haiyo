import { deskOutcome, isId, isSeq, turnAnswerOf, type DeskRefusal } from "./chat-shape.ts";
import { partsOf, turnFields, type WireTurn } from "./desk-wire.ts";
import { isRecord, type PageResult } from "./protocol.ts";
import { readWhole, writeWhole } from "./state.ts";
import { realClock, type Clock } from "./supervisor.ts";

/**
 * THE DESK TURNS WAITING TO BE RECORDED ON HAIYO (docs/design/2026-12-12-dsh-native-session.md §4, third review ruling 6), on the main
 * thread. A finished turn is appended here first — to `<dataDir>/desk-waiting.json`, written whole at every change — and then sent: the
 * oldest first, one request at a time, each with exactly the connection and generation the turn was made under, through the worker (the
 * key and the signing are there). The waiting turns are the owner's own words on his own computer, in the plugin's own folder; nothing of
 * them is ever logged.
 *
 *  - Accepted: the next continuation, or the next turn, at once. The site keeps a receipt per turn and continuation, so one sent again
 *    (its acceptance lost, the app closed before it was written here) gets the same answer, never a second copy.
 *  - A passing failure (unreachable, too fast, the account, the Agent paused, the worker restarting): the same request again later — after
 *    5 s, doubling to 5 min, back to 5 s after one is accepted. Never a loop that spins; never dropped for age or number.
 *  - Lasting, for that turn only (`invalid`): that turn is left out. The binding gone (`not_allowed`, or no key here for it any more):
 *    every waiting turn of that binding is left out. Either way each is counted for the page — 「只留在了 DeepSeek Harness」 — and kept
 *    as that count only (the turn itself is in the native session).
 *  - A write that fails is said on the page (`writeFailed`): until one succeeds, what waits is in memory only.
 */

/** A turn as it waits: the wire's turn and how many of its continuations the site has taken. */
export interface WaitingTurn extends WireTurn {
  sent: number;
}

export const SENDING = { firstMs: 5_000, maxMs: 300_000 } as const;

function waitingOf(v: unknown): WaitingTurn | null {
  if (!isRecord(v) || !isId(v.agentId) || !isId(v.connectionId) || !isSeq(v.generation) || typeof v.turn !== "string" || v.turn === "") return null;
  if (typeof v.endedAt !== "string" || typeof v.said !== "string" || (v.answer !== null && typeof v.answer !== "string") || !isSeq(v.sent)) return null;
  return { agentId: v.agentId, connectionId: v.connectionId, generation: v.generation, turn: v.turn, endedAt: v.endedAt, said: v.said, answer: v.answer, sent: v.sent };
}

/** The binding a turn was made under: this Agent on this connection, of this generation. */
const bindingOf = (t: WireTurn): string => `${t.agentId}\n${t.connectionId}\n${t.generation}`;

export interface QueueOptions {
  path: string;
  /** One `turn` request through the worker: its answer as the worker hands it (`{seqs}` or `{refused}`), or the bridge's failure. */
  ask(payload: unknown): Promise<PageResult>;
  clock?: Clock;
  times?: { firstMs: number; maxMs: number };
  /** Codes and counts only. */
  log?(level: "info" | "warn", text: string): void;
}

type Outcome = { ok: true } | { ok: false; why: DeskRefusal };

export class DeskQueue {
  private readonly o: QueueOptions;
  private readonly clock: Clock;
  private readonly times: { firstMs: number; maxMs: number };
  private waiting: WaitingTurn[] = [];
  private stuck: Record<string, number> = {};
  private delayMs: number;
  private timer: unknown = null;
  private running = false;
  private stopped = true;
  /** The last write did not reach the disk. */
  writeFailed = false;

  constructor(o: QueueOptions) {
    this.o = o;
    this.clock = o.clock ?? realClock;
    this.times = o.times ?? SENDING;
    this.delayMs = this.times.firstMs;
    const v = readWhole(o.path);
    if (isRecord(v)) {
      for (const t of Array.isArray(v.waiting) ? v.waiting : []) {
        const w = waitingOf(t);
        if (w !== null) this.waiting.push(w);
      }
      if (isRecord(v.stuck)) for (const [agentId, n] of Object.entries(v.stuck)) if (isId(agentId) && isSeq(n) && n > 0) this.stuck[agentId] = n;
    }
  }

  /** Sending begins (what waited since the last run of the app included). */
  start(): void {
    this.stopped = false;
    this.kick();
  }

  /** No more requests, nothing more written: a later instance (the plugin loaded again) goes on from the file. */
  stop(): void {
    this.stopped = true;
    if (this.timer !== null) this.clock.clearTimeout(this.timer);
    this.timer = null;
  }

  /** A finished turn, appended and written, then sent in its order. */
  add(turn: WireTurn): void {
    this.waiting.push({ ...turn, sent: 0 });
    this.save();
    this.kick();
  }

  /** Per Agent: turns waiting, and turns that stayed only in DeepSeek Harness. */
  counts(): Map<string, { waiting: number; stuck: number }> {
    const out = new Map<string, { waiting: number; stuck: number }>();
    const entry = (agentId: string) => out.get(agentId) ?? out.set(agentId, { waiting: 0, stuck: 0 }).get(agentId)!;
    for (const t of this.waiting) entry(t.agentId).waiting += 1;
    for (const [agentId, n] of Object.entries(this.stuck)) entry(agentId).stuck += n;
    return out;
  }

  /** Sending, unless it is under way or a retry is due later. */
  private kick(): void {
    if (this.stopped || this.running || this.timer !== null) return;
    void this.drain().catch(() => {
      this.running = false;
    });
  }

  private async drain(): Promise<void> {
    this.running = true;
    try {
      while (!this.stopped && this.waiting.length > 0) {
        const settled = await this.sendHead();
        if (this.stopped) return;
        if (!settled) {
          this.retryLater();
          return;
        }
        this.delayMs = this.times.firstMs;
      }
    } finally {
      this.running = false;
    }
  }

  /** The oldest turn's next continuation sent: true when that settled something (taken, or left out), false for a passing failure. */
  private async sendHead(): Promise<boolean> {
    const head = this.waiting[0]!;
    let parts: ReturnType<typeof partsOf>;
    try {
      parts = partsOf(head);
    } catch {
      return this.leaveOut([head], "too big");
    }
    if (head.sent >= parts.length) {
      this.waiting.shift();
      this.save();
      return true;
    }
    const part = parts[head.sent]!;
    let r: PageResult;
    try {
      r = await this.o.ask({ connectionId: head.connectionId, generation: head.generation, ...turnFields(head, part) });
    } catch {
      r = { ok: false, error: { code: "haiyo/internal", message: "haiyo/internal", details: {} } };
    }
    // Stopped meanwhile: whatever came back is for the next instance to find out again (the site answers a repeat the same).
    if (this.stopped) return true;
    const outcome: Outcome = r.ok ? deskOutcome(r.value, turnAnswerOf) : { ok: false, why: "unavailable" };
    if (outcome.ok) {
      head.sent += 1;
      if (head.sent >= parts.length) this.waiting.shift();
      this.save();
      return true;
    }
    if (outcome.why === "invalid") return this.leaveOut([head], "invalid");
    if (outcome.why === "not_allowed" || outcome.why === "gone") {
      const binding = bindingOf(head);
      return this.leaveOut(
        this.waiting.filter((t) => bindingOf(t) === binding),
        outcome.why,
      );
    }
    return false;
  }

  /** `turns` left out for good, each counted for its Agent. */
  private leaveOut(turns: WaitingTurn[], why: string): true {
    const out = new Set(turns);
    this.waiting = this.waiting.filter((t) => !out.has(t));
    for (const t of turns) this.stuck[t.agentId] = (this.stuck[t.agentId] ?? 0) + 1;
    this.o.log?.("warn", `desk turns left out why=${why} count=${turns.length}`);
    this.save();
    return true;
  }

  private retryLater(): void {
    if (this.stopped || this.timer !== null) return;
    const wait = this.delayMs;
    this.delayMs = Math.min(this.delayMs * 2, this.times.maxMs);
    this.timer = this.clock.setTimeout(() => {
      this.timer = null;
      this.kick();
    }, wait);
  }

  private save(): void {
    const ok = writeWhole(this.o.path, { waiting: this.waiting, stuck: this.stuck });
    if (!ok && !this.writeFailed) this.o.log?.("warn", "desk waiting list not written");
    this.writeFailed = !ok;
  }
}
