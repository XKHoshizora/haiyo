import { join } from "node:path";
import { isId, isSeq } from "./chat-shape.ts";
import type { DeskOptions } from "./desk.ts";
import { isRecord } from "./protocol.ts";
import { readKept, writeWhole } from "./state.ts";
import { realClock, type Clock } from "./supervisor.ts";

/**
 * THE REMOTE DESK on the Host (docs/design/2026-12-12-dsh-remote-desk-simple.md, "Second review of the built slices — simplifications"):
 * the only path into sessionController.prompt. The worker owns the key and the socket; this file owns the switch, the native session
 * to use and the one attempt in flight, per binding. A wake is an agent id, never an input; a page call can only flip the switch.
 *
 *  - The switch: every change here gets the next number of this computer's own counter and is kept on disk before it is sent; the site
 *    keeps the greatest it has seen, so a late enable can never land after the off that followed it. An owed change is sent again on
 *    every beat until the site has it.
 *  - One lane per binding, owned: a new binding (paired again, or found by the 「在这里和 {name} 聊天」 button) tears the old lane down
 *    completely — its timers cleared, its native work stopped, nothing of it acting again — before the new one exists.
 *  - The session to use: the one last opened by the button or made here; a line taken goes there. A remembered session belongs to
 *    the topic it was first used or recorded in — or the newer one the site started with a turn typed in it (step 1's divider, which
 *    a window's first turn from the phone does not use up); a line of another topic gets a new session, made as the button makes it.
 *    A window not yet in a topic takes no line while its first turn is on its way to the site: that turn's topic decides. The site
 *    never chooses.
 *  - Stop is stop: our line still queued is removed by its queue item; our line begun cancels that session's current turn, whatever
 *    else is in it. Reported `stopped`.
 *  - After a restart an attempt on disk has three outcomes: still queued → carry on; our `user/message` in that session after the saved
 *    offset → begun, follow that turn to its end (unless the session runs nothing any more and its end is not there: it died with the
 *    app); neither → `uncertain`, cleared, and the next line is taken. Never a second submission, and `uncertain` only after the
 *    session's state was actually read. A prompt that throws is settled the same way.
 *  - A turn of the session begun after ours, with ours never heard to end, ends our claim: nothing of ours is cancelled after that.
 * No command text is ever kept on disk: after a crash there is nothing to send again, only an attempt to reconcile.
 */
export interface DeskBinding {
  agentId: string;
  connectionId: string;
  generation: number;
}
interface Attempt {
  requestId: string;
  sessionId: string;
  /** The session's last event seq when the attempt was made: our line can only appear after it. */
  after: number;
  /** The turn our line was claimed into ("" when the history did not say which). */
  turn?: string;
}
/** What is kept on disk per binding. */
interface Kept extends DeskBinding {
  /** What the owner last chose here, its number, whether the site has it, and the site's epoch as it confirmed it. */
  on: boolean;
  counter: number;
  told: boolean;
  epoch: number;
  /** The native session to use; the topic it belongs to (null: not used or recorded yet). */
  session?: { id: string; topic: number | null };
  attempt?: Attempt;
}
/** One binding's live lane. Once torn down (`dead`), no callback of it acts again. */
interface Lane {
  kept: Kept;
  dead: boolean;
  busy: boolean;
  again: boolean;
  lease?: { timer: unknown; until: number };
  submit?: AbortController;
  /** Being stopped; `halting` while the native half of the stop is under way. */
  stopping?: Attempt;
  halting?: Attempt;
  /** The attempt last cleared here: its line appearing late is still ours to link. */
  last?: { requestId: string; sessionId: string };
}
interface Exchange extends DeskBinding {
  enabled: boolean;
  epoch: number;
  counter: number;
  topic: number;
  renewed: boolean;
  leaseUntil: number | null;
  serverNow: number | null;
  deliver: { requestId: string; text: string } | null;
}
type Answer = Exchange | { refused: string } | null;
type Controller = {
  prompt(input: { requestId: string; sessionId: string; mode: "queue"; content: { type: "text"; text: string }[] }, signal: AbortSignal): Promise<{ accepted: boolean }>;
  state(input: { sessionId: string }, signal: AbortSignal): Promise<{ queue: { id: string; rpcId?: string }[]; running?: unknown; active?: unknown }>;
  updateQueue(input: { sessionId: string; itemId: string; action: { kind: "remove" } }, signal: AbortSignal): Promise<{ accepted: boolean }>;
  cancel(input: { sessionId: string }, signal?: AbortSignal): unknown;
};
/** What the desk lends the runner: a remembered session brought back (null: not this binding's, or not live), a session made as the
 * button makes one, and the recorder fed one event of a session's history. */
export interface DeskHooks {
  resume(binding: DeskBinding, sessionId: string): Promise<string | null>;
  create(binding: DeskBinding): Promise<string | null>;
  replay(sessionId: string, event: unknown): void;
  /** Whether a finished turn of this session still waits for the site's answer (its topic). */
  waiting(sessionId: string): boolean;
}

const same = (a: DeskBinding, b: DeskBinding) => a.connectionId === b.connectionId && a.generation === b.generation && a.agentId === b.agentId;
const validRequest = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(v);
const turnKey = (turn: unknown): string => (typeof turn === "number" && Number.isFinite(turn)) || typeof turn === "string" ? String(turn) : "";
const BEAT = 15_000;
/** How many lines stopped before they began are remembered, to cancel on sight (in memory: a restart reconciles from the file). */
const HALTED = 32;
/** A local lease after a restart, before the site has renewed anything: silence ends the carried-on attempt. */
const LEASE_MS = 45_000;
/** Refusals that are the site's answer, not a passing failure. */
const ANSWERED = ["not_allowed", "account", "paused", "invalid"];
// Charge the whole round trip to the lease. The local and site clocks need never agree. A malformed answer grants no time.
const expiry = (r: Exchange, sent: number) => isSeq(r.leaseUntil) && isSeq(r.serverNow) ? sent + r.leaseUntil - r.serverNow : sent;
const isExchange = (a: Answer): a is Exchange => a !== null && !("refused" in a);
/** Whether the session's state says a turn is under way in it (as measured: `running`, `active`). */
const busy = (state: { running?: unknown; active?: unknown }): boolean => state.running === true || (state.active !== undefined && state.active !== null && state.active !== false);

function keptOf(id: string, v: unknown): Kept | null {
  if (!isRecord(v) || v.agentId !== id || !isId(id) || !isId(v.connectionId) || !isSeq(v.generation) || typeof v.on !== "boolean" ||
      !isSeq(v.counter) || typeof v.told !== "boolean" || !isSeq(v.epoch)) return null;
  const s = v.session;
  if (s !== undefined && (!isRecord(s) || !isId(s.id) || (s.topic !== null && !isSeq(s.topic)))) return null;
  const a = v.attempt;
  if (a !== undefined && (!isRecord(a) || !validRequest(a.requestId) || !isId(a.sessionId) || !isSeq(a.after) || (a.turn !== undefined && typeof a.turn !== "string"))) return null;
  return v as unknown as Kept;
}

export class DeskRunner {
  private readonly o: DeskOptions;
  private readonly hooks: DeskHooks;
  private readonly path: string;
  private readonly clock: Clock;
  private readonly lanes = new Map<string, Lane>();
  /** Per Agent, the number of the last switch call made here (in memory: it only orders calls of this process). */
  private readonly intents = new Map<string, number>();
  /** Lines stopped here before they began — a torn-down lane's too: should one still appear in its session, it is cancelled on sight. */
  private readonly halted: Array<{ sessionId: string; requestId: string }> = [];
  private timer: unknown;
  private disposed = false;
  writeFailed = false;

  constructor(o: DeskOptions, hooks: DeskHooks) {
    this.o = o;
    this.hooks = hooks;
    this.clock = o.clock ?? realClock;
    this.path = join(o.dataDir, "desk-remote.json");
  }

  load(): void {
    const kept = readKept(this.path);
    if (kept.state === "failed" || (kept.state === "read" && !isRecord(kept.value))) {
      this.writeFailed = true;
      return;
    }
    const lanes: Lane[] = [];
    for (const [id, v] of Object.entries(kept.state === "read" ? (kept.value as Record<string, unknown>) : {})) {
      const k = keptOf(id, v);
      // A file this version cannot read is never written over (nor half obeyed).
      if (k === null) {
        this.writeFailed = true;
        return;
      }
      lanes.push(this.lane(k));
    }
    for (const lane of lanes) this.lanes.set(lane.kept.agentId, lane);
    this.beat();
  }

  private lane(kept: Kept): Lane {
    return { kept, dead: false, busy: false, again: false };
  }

  /** Whether `lane` is still the one this runner owns: every callback, timer and await checks this before it acts. */
  private current(lane: Lane): boolean {
    return !lane.dead && !this.disposed && this.lanes.get(lane.kept.agentId) === lane;
  }

  private save(): boolean {
    // After unload the next Host may own this path already. Nothing of this instance is written any more.
    if (this.disposed) return false;
    if (!this.writeFailed && !writeWhole(this.path, Object.fromEntries([...this.lanes].map(([id, l]) => [id, l.kept])), true)) this.writeFailed = true;
    return !this.writeFailed;
  }

  /** Every lane with something to do is woken; the beat goes on only while one has (an owed change, the switch on, an attempt). */
  private beat(): void {
    this.timer = undefined;
    if (this.disposed) return;
    let any = false;
    for (const lane of this.lanes.values()) {
      if (!lane.kept.on && lane.kept.told && !lane.kept.attempt) continue;
      any = true;
      this.wake(lane.kept.agentId);
    }
    if (any) this.timer = this.clock.setTimeout(() => this.beat(), BEAT);
  }

  private ensureBeat(): void {
    if (this.timer === undefined && !this.disposed) this.timer = this.clock.setTimeout(() => this.beat(), BEAT);
  }

  /** The effective setting is DSH's. Leave an unknown reading unknown, particularly never promise the owner a question on a guess. */
  mode(): "ask" | "full" | null {
    try {
      const preset = this.o.get("permissionPreset");
      const mode = isRecord(preset) ? preset.mode ?? preset.id : preset;
      if (mode === "full-access" || mode === "full") return "full";
      if (mode === "ask" || mode === "workspace-write" || mode === "read-only") return "ask";
    } catch {
      // A Host without the service can still work. Never change the setting.
    }
    return null;
  }

  status() {
    return { enabled: [...this.lanes.values()].filter((l) => l.kept.on).map((l) => l.kept.agentId), mode: this.mode() };
  }

  private controller(): Controller {
    return this.o.get("sessionController") as Controller;
  }

  private events(id: string): Record<string, unknown>[] {
    try {
      const sessions = this.o.get("sessions") as { get?(id: string): unknown } | undefined;
      const s = sessions?.get?.(id);
      return isRecord(s) && s.id === id && Array.isArray(s.events) ? s.events.filter(isRecord) : [];
    } catch {
      return [];
    }
  }

  /** A new lane for `binding`, after the old one (if any) is torn down completely. */
  private replace(binding: DeskBinding): Lane {
    const old = this.lanes.get(binding.agentId);
    if (old) this.tearDown(old);
    const lane = this.lane({ agentId: binding.agentId, connectionId: binding.connectionId, generation: binding.generation, on: false, counter: 0, told: true, epoch: 0 });
    this.lanes.set(binding.agentId, lane);
    return lane;
  }

  /** Nothing of this lane acts again. Its line in a native session is stopped there: no one is left to answer for it. */
  private tearDown(lane: Lane): void {
    lane.dead = true;
    if (lane.lease) this.clock.clearTimeout(lane.lease.timer);
    delete lane.lease;
    const a = lane.kept.attempt;
    lane.submit?.abort();
    if (a) void this.halt(lane, a).catch(() => {});
  }

  /** The binding is gone from this computer (its key): there is nobody left to poll for. */
  private drop(lane: Lane): void {
    this.tearDown(lane);
    this.lanes.delete(lane.kept.agentId);
    this.save();
  }

  /** One signed exchange through the worker: its answer, the site's refusal, or null (no answer that can be read). */
  private async exchange(target: Lane | string, fields: Record<string, unknown>): Promise<Answer> {
    if (this.disposed) return null;
    const lane = typeof target === "string" ? null : target;
    const agentId = lane ? lane.kept.agentId : (target as string);
    let answer;
    try {
      answer = await this.o.ask("exchange", { agentId, mode: this.mode(), ...fields, ...(lane ? { connectionId: lane.kept.connectionId, generation: lane.kept.generation } : {}) });
    } catch {
      return null;
    }
    const v = answer.ok ? answer.value : null;
    if (isRecord(v) && typeof v.refused === "string") {
      // Only a read key list with no key for this exact binding says it is gone. Anything else may pass.
      if (v.refused === "gone" && lane && this.current(lane)) this.drop(lane);
      return ANSWERED.includes(v.refused) ? { refused: v.refused } : null;
    }
    if (!isRecord(v) || !isId(v.connectionId) || !isSeq(v.generation) || !isSeq(v.epoch) || !isSeq(v.counter) || !isSeq(v.topic) ||
        typeof v.enabled !== "boolean" || typeof v.renewed !== "boolean") return null;
    const d = v.deliver;
    if (d !== null && (!isRecord(d) || !validRequest(d.requestId) || typeof d.text !== "string" || !d.text)) return null;
    const result = { ...v, agentId } as unknown as Exchange;
    return lane && !same(result, lane.kept) ? null : result;
  }

  private async report(lane: Lane, requestId: string, report: "failed" | "stopped" | "uncertain"): Promise<void> {
    await this.exchange(lane, { requestId, report });
  }

  /** The owed switch change, sent. The site's answer when it has this computer's latest choice (or a newer one), else null. */
  private async tell(lane: Lane): Promise<Answer> {
    const k = lane.kept;
    for (let tries = 0; ; tries++) {
      const asked = { on: k.on, counter: k.counter };
      const r = await this.exchange(lane, { enabled: asked.on, counter: asked.counter });
      // A newer choice came meanwhile: that one is told next.
      if (!this.current(lane) || k.counter !== asked.counter || !isExchange(r)) return r;
      // An off the site ignored (another window, or a lost or stale file here, numbered as high or higher) is never followed back
      // on: numbered above the site's and sent again. Off is off.
      if (!asked.on && r.enabled) {
        k.counter = Math.max(k.counter, r.counter) + 1;
        this.save();
        if (tries < 2) continue;
        return null;
      }
      // The site holds a newer choice than this computer remembers (its file was lost): follow the site.
      if (r.counter > asked.counter) {
        k.counter = r.counter;
        k.on = r.enabled;
      }
      k.told = true;
      k.epoch = r.epoch;
      this.save();
      return r;
    }
  }

  /** An enable that was refused or not confirmed: off again, by a newer number, so a late arrival of it changes nothing. */
  private retract(lane: Lane): void {
    if (!this.current(lane) || !lane.kept.on) return;
    lane.kept.on = false;
    lane.kept.counter += 1;
    lane.kept.told = false;
    this.save();
    this.ensureBeat();
  }

  /** `desk-switch {agentId, enabled}`: true once the site has this choice. Off stops this computer at once, whatever the site says. */
  async toggle(payload: unknown): Promise<boolean> {
    if (!isRecord(payload) || !isId(payload.agentId) || typeof payload.enabled !== "boolean" || this.disposed) return false;
    const { agentId, enabled } = payload;
    // (An enable that cannot be kept here is no choice at all: it never outnumbers an off still asking the site.)
    if (enabled && this.writeFailed) return false;
    // Each call is numbered here, before anything is awaited: only the latest acts on what it learns after a wait (two windows of
    // the page, a delayed enable's first question), and only the latest may take an enable back.
    const mine = (this.intents.get(agentId) ?? 0) + 1;
    this.intents.set(agentId, mine);
    const latest = () => this.intents.get(agentId) === mine && !this.disposed;
    let lane = this.lanes.get(agentId);
    if (!enabled) {
      if (!lane) {
        // Nothing kept here (no file, or it was lost): the site may still hold this computer's enable. Asked, never assumed off.
        const info = await this.exchange(agentId, {});
        if (!isExchange(info) || !latest()) return false;
        if (!info.enabled) return true;
        lane = this.lanes.get(agentId);
        if (!lane || !this.current(lane) || !same(lane.kept, info)) lane = this.replace(info);
        lane.kept.counter = Math.max(lane.kept.counter, info.counter);
      }
      const k = lane.kept;
      k.on = false;
      k.counter += 1;
      k.told = false;
      this.save();
      this.ensureBeat();
      if (k.attempt) void this.stop(lane, k.attempt);
      return isExchange(await this.tell(lane)) && this.current(lane) && lane.kept.told && !lane.kept.on;
    }
    // Learn the binding the Agent comes through now, and the site's counter: a choice numbered below the site's would be ignored.
    const info = await this.exchange(agentId, {});
    // A newer choice came while this one was asking: this one is not numbered at all, so it can never land above it.
    if (!isExchange(info) || !latest()) return false;
    lane = this.lanes.get(agentId);
    if (!lane || !this.current(lane) || !same(lane.kept, info)) lane = this.replace(info);
    const k = lane.kept;
    k.on = true;
    k.counter = Math.max(k.counter, info.counter) + 1;
    k.told = false;
    if (!this.save()) return false;
    this.ensureBeat();
    const r = await this.tell(lane);
    if (isExchange(r) && this.current(lane) && k.told && k.on && r.enabled) {
      this.wake(agentId);
      return true;
    }
    if (latest()) this.retract(lane);
    return false;
  }

  /** The button opened `sessionId` for `binding`: the session to use from now on. Remembered here alone; it can never fail the start. */
  opened(binding: DeskBinding, sessionId: string): void {
    if (this.disposed || this.writeFailed) return;
    let lane = this.lanes.get(binding.agentId);
    if (!lane || !same(lane.kept, binding)) lane = this.replace(binding);
    lane.kept.session = { id: sessionId, topic: null };
    this.save();
  }

  /**
   * A turn of `turn`'s session was recorded on the site, in `topic`: a remembered session not yet in a topic is in that one now, and
   * one the site moved on to a newer topic (its first typed turn after turns from the phone starts one) is in the newer one. The
   * lane is woken: a line may have waited for this answer.
   */
  recorded(turn: DeskBinding & { turn: string }, topic: number): void {
    const lane = this.lanes.get(turn.agentId);
    const s = lane?.kept.session;
    if (!lane || !s || !this.current(lane) || !same(lane.kept, turn) || (s.topic !== null && topic <= s.topic) || turn.turn.slice(0, turn.turn.indexOf("/")) !== s.id) return;
    s.topic = topic;
    this.save();
    this.wake(lane.kept.agentId);
  }

  /** One exchange in flight per binding. A hint during one means one more pass, never a second submission. */
  wake(id?: string): void {
    if (id === undefined) {
      for (const key of this.lanes.keys()) this.wake(key);
      return;
    }
    const lane = this.lanes.get(id);
    if (!lane || !this.current(lane) || this.writeFailed) return;
    if (lane.busy) return void (lane.again = true);
    lane.busy = true;
    void this.poll(lane).catch(() => this.o.log("warn", "desk exchange failed")).finally(() => {
      lane.busy = false;
      if (lane.again) {
        lane.again = false;
        this.wake(id);
      }
    });
  }

  private async poll(lane: Lane): Promise<void> {
    if (!this.current(lane)) return;
    const k = lane.kept;
    if (!k.told) {
      const r = await this.tell(lane);
      // An enable the site will not make is given up. Anything else owed waits for the next beat.
      if (r !== null && !isExchange(r) && k.on) this.retract(lane);
      if (!this.current(lane) || !k.told) return;
    }
    const a = k.attempt;
    if (a) {
      if (lane.stopping === a) return this.stop(lane, a);
      if (!lane.lease) return this.recover(lane, a);
      return this.renew(lane, a);
    }
    if (k.on) return this.take(lane);
  }

  private lease(lane: Lane, a: Attempt, until: number): void {
    if (lane.lease) this.clock.clearTimeout(lane.lease.timer);
    const timer = this.clock.setTimeout(() => {
      if (this.current(lane) && lane.kept.attempt === a) void this.stop(lane, a);
    }, Math.max(0, until - this.clock.now()));
    lane.lease = { timer, until };
  }

  private async take(lane: Lane): Promise<void> {
    const k = lane.kept;
    // A window not yet in a topic whose first turn is still on its way to the site: its topic is that turn's, not known yet, so no
    // line is taken (and none can adopt a newer topic for it). The site's answer wakes this lane.
    if (k.session && k.session.topic === null && this.hooks.waiting(k.session.id)) return;
    const sent = this.clock.now();
    const r = await this.exchange(lane, { take: true, epoch: k.epoch });
    if (!this.current(lane) || !isExchange(r) || k.attempt || !k.on || !k.told) return;
    if (!r.enabled || r.epoch !== k.epoch) {
      // The site's switch is not the one this computer confirmed: tell it again before taking anything.
      k.told = false;
      this.save();
      return;
    }
    const d = r.deliver;
    const until = expiry(r, sent);
    if (!d || this.clock.now() >= until) return;
    // The remembered session, unless it already belongs to another topic; else a new one, made as the button makes it.
    const s = k.session;
    let sessionId = s && (s.topic === null || s.topic === r.topic) ? await this.hooks.resume(k, s.id).catch(() => null) : null;
    if (sessionId === null && this.current(lane)) sessionId = await this.hooks.create(k).catch(() => null);
    // Torn down meanwhile: nothing was submitted, and the site's lease ends the handout.
    if (!this.current(lane)) return;
    if (sessionId === null) return this.report(lane, d.requestId, "failed");
    k.session = { id: sessionId, topic: r.topic };
    this.save();
    // Making a session takes a while. Ask again before submitting: a stop, the switch or the topic may have changed meanwhile.
    const checked = this.clock.now();
    const check = await this.exchange(lane, { requestId: d.requestId });
    if (!this.current(lane)) return;
    if (!isExchange(check) || !check.renewed || !check.enabled || check.epoch !== k.epoch || check.topic !== r.topic || !k.on ||
        this.clock.now() >= expiry(check, checked)) return this.report(lane, d.requestId, "stopped");
    const last = this.events(sessionId).at(-1);
    const a: Attempt = { requestId: d.requestId, sessionId, after: isSeq(last?.seq) ? last.seq : 0 };
    k.attempt = a;
    if (!this.save()) {
      delete k.attempt;
      return this.report(lane, d.requestId, "failed");
    }
    this.lease(lane, a, expiry(check, checked));
    const submit = new AbortController();
    lane.submit = submit;
    try {
      const answer = await this.controller().prompt({ requestId: a.requestId, sessionId, mode: "queue", content: [{ type: "text", text: d.text }] },
        AbortSignal.any([submit.signal, AbortSignal.timeout(30_000)]));
      if (answer?.accepted === false && this.current(lane) && k.attempt === a && a.turn === undefined) {
        this.clear(lane, a);
        await this.report(lane, a.requestId, "failed");
      }
    } catch {
      // A thrown prompt may or may not be in the inbox: settled as after a restart (still queued → carry on; neither queued nor
      // begun → uncertain), never by submitting again. A stop under way settles it itself.
      if (this.current(lane) && k.attempt === a && a.turn === undefined && lane.stopping !== a) {
        if (lane.lease) this.clock.clearTimeout(lane.lease.timer);
        delete lane.lease;
        this.wake(k.agentId);
      }
    } finally {
      if (lane.submit === submit) delete lane.submit;
    }
  }

  private async renew(lane: Lane, a: Attempt): Promise<void> {
    const sent = this.clock.now();
    if (!lane.lease || sent >= lane.lease.until || !lane.kept.on) return this.stop(lane, a);
    const r = await this.exchange(lane, { requestId: a.requestId, ...(a.turn !== undefined ? { report: "claimed" } : {}) });
    if (!this.current(lane) || lane.kept.attempt !== a || lane.stopping === a || !isExchange(r)) return;
    if (!r.renewed || !r.enabled || r.epoch !== lane.kept.epoch) return this.stop(lane, a);
    this.lease(lane, a, expiry(r, sent));
  }

  /**
   * A restart (or a prompt that threw) left this attempt with no live lease. Bring its session back, then: still queued → carry on; our
   * line in the session's events after the saved offset → begun, follow that turn (its events replayed through the recorder, so its end
   * records it); neither → uncertain, cleared, and the next line is taken. The session's state unreadable: nothing is declared, the
   * next beat looks again.
   */
  private async recover(lane: Lane, a: Attempt): Promise<void> {
    const sessionId = await this.hooks.resume(lane.kept, a.sessionId).catch(() => null);
    if (!this.current(lane) || lane.kept.attempt !== a) return;
    if (sessionId !== null) {
      let state;
      try {
        state = await this.controller().state({ sessionId }, AbortSignal.timeout(10_000));
      } catch {
        return;
      }
      if (!this.current(lane) || lane.kept.attempt !== a) return;
      if (!isRecord(state) || !Array.isArray(state.queue)) return;
      const queued = state.queue.some((i) => isRecord(i) && i.rpcId === a.requestId);
      const seen = queued ? "running" : this.follow(lane, a, busy(state));
      // Its end was already in the history: recorded by the replay, which finished it.
      if (seen === "recorded" || lane.kept.attempt !== a) return;
      if (seen === "running") {
        this.lease(lane, a, this.clock.now() + LEASE_MS);
        return this.renew(lane, a);
      }
    }
    // Neither queued nor in the session (or its turn is over with no end to record): uncertain, and on to the next line.
    this.clear(lane, a);
    return this.report(lane, a.requestId, "uncertain");
  }

  /**
   * Replays the turn holding our line, from its start up to the next turn, through the recorder (and so through `event`):
   * `recorded` when its end was there, `running` when it is still going, `over` when a later turn began with no end of ours
   * in the history or when nothing runs in the session (`busy` false) and its end is not there, `none` when our line is not in the
   * session at all.
   */
  private follow(lane: Lane, a: Attempt, running: boolean): "none" | "running" | "recorded" | "over" {
    const events = this.events(a.sessionId);
    const at = events.findIndex((e) => isSeq(e.seq) && e.seq > a.after && e.type === "user/message" && isRecord(e.data) &&
      isRecord(e.data.source) && e.data.source.kind === "user" && e.data.source.principal === undefined && e.data.source.rpcId === a.requestId);
    if (at < 0) return "none";
    let start = at;
    while (start > 0 && events[start]?.type !== "turn/start") start--;
    if (events[start]?.type !== "turn/start") start = at;
    // Look before replaying anything: a later turn with no end of ours means a hole, and a half turn fed to the recorder would
    // swallow the turn now running.
    let end = events.length;
    let ended = false;
    for (let i = at + 1; i < events.length; i++) {
      if (events[i]!.type === "turn/start") return "over";
      if (events[i]!.type === "turn/end") {
        end = i + 1;
        ended = true;
        break;
      }
    }
    // Begun, its end not in the history, and nothing running in the session: the turn died with the app. Nothing of it is replayed.
    if (!ended && !running) return "over";
    // Our turn as the history names it (history without a start: still ours, in a turn the next end closes).
    if (a.turn === undefined || a.turn === "") {
      const begun = events[start];
      a.turn = begun?.type === "turn/start" && isRecord(begun.data) ? turnKey(begun.data.turn) : "";
      this.save();
    }
    for (let i = start; i < end; i++) this.hooks.replay(a.sessionId, events[i]);
    if (lane.kept.attempt !== a) return "recorded";
    return ended ? "over" : "running";
  }

  /** The attempt is over here: the lease and its proof go, and the next line can be taken. */
  private clear(lane: Lane, a: Attempt): void {
    if (lane.kept.attempt !== a) return;
    if (lane.lease) this.clock.clearTimeout(lane.lease.timer);
    delete lane.lease;
    if (lane.stopping === a) delete lane.stopping;
    delete lane.kept.attempt;
    lane.last = { requestId: a.requestId, sessionId: a.sessionId };
    this.save();
    this.wake(lane.kept.agentId);
  }

  /**
   * Stop is stop: removed while queued, else that session's current turn cancelled. Reported `stopped` either way, and cleared only once
   * the site has the report: a lost one is sent again on the next beat (the stop, repeated first, finds nothing left to stop; a repeat
   * of the report for a job already ended changes nothing on the site).
   */
  private async stop(lane: Lane, a: Attempt): Promise<void> {
    if (!this.current(lane) || lane.kept.attempt !== a || lane.halting === a) return;
    lane.stopping = a;
    lane.halting = a;
    if (lane.lease) this.clock.clearTimeout(lane.lease.timer);
    delete lane.lease;
    lane.submit?.abort();
    try {
      await this.halt(lane, a);
    } catch {
      // The attempt stays, marked: the next beat tries the stop again.
      if (lane.halting === a) delete lane.halting;
      return;
    }
    if (lane.halting === a) delete lane.halting;
    // Ended meanwhile (its end recorded, or a later turn began): the site has its word from there.
    if (!this.current(lane) || lane.kept.attempt !== a) return;
    if ((await this.exchange(lane, { requestId: a.requestId, report: "stopped" })) === null) return;
    this.clear(lane, a);
  }

  /** The native half of a stop. Never touches the files or the site, so a torn-down lane can still finish it. */
  private async halt(lane: Lane, a: Attempt): Promise<void> {
    // Not begun: from now on, should it appear (claimed while this goes on, or after), `event` cancels it on sight — whatever
    // becomes of this lane.
    if (a.turn === undefined) this.remember(a);
    const ctl = this.controller();
    const signal = AbortSignal.timeout(10_000);
    if (a.turn === undefined) {
      const state = await ctl.state({ sessionId: a.sessionId }, signal);
      const item = state.queue.find((i) => i.rpcId === a.requestId);
      if (item) {
        const removed = await ctl.updateQueue({ sessionId: a.sessionId, itemId: item.id, action: { kind: "remove" } }, signal);
        if (removed?.accepted && a.turn === undefined) return;
      }
    }
    // Begun (now, or while the removal was on its way) and not over: the session's current turn, whatever else is in it. Checked
    // with no wait before the call, so a turn that already ended can never take the next turn with it. Neither queued nor begun:
    // nothing to stop now (remembered above: should the line still appear, `event` cancels it on sight).
    if (a.turn !== undefined && lane.kept.attempt === a) await ctl.cancel({ sessionId: a.sessionId }, signal);
  }

  private remember(a: Attempt): void {
    if (this.halted.some((h) => h.sessionId === a.sessionId && h.requestId === a.requestId)) return;
    this.halted.push({ sessionId: a.sessionId, requestId: a.requestId });
    if (this.halted.length > HALTED) this.halted.shift();
  }

  private cancel(sessionId: string): void {
    try {
      void Promise.resolve(this.controller().cancel({ sessionId }, AbortSignal.timeout(10_000))).catch(() => {});
    } catch {
      // The controller may have gone first.
    }
  }

  /**
   * The recorder's events of a remembered session. A `user/message` carrying our line's rpcId claims the attempt into that turn (and
   * returns its request id for the receipt); the turn's end finishes it. A line that was stopped before it began is cancelled on sight,
   * once, even when the lane that sent it is gone.
   */
  event(sessionId: string, type: string, turn: unknown, rpcId?: unknown): string | undefined {
    if (type === "user/message") {
      if (!validRequest(rpcId)) return undefined;
      const h = this.halted.findIndex((x) => x.sessionId === sessionId && x.requestId === rpcId);
      if (h >= 0) this.halted.splice(h, 1);
      for (const lane of [...this.lanes.values()]) {
        const a = lane.kept.attempt;
        if (!this.current(lane) || !a || a.sessionId !== sessionId || a.requestId !== rpcId) continue;
        if (a.turn === undefined) {
          a.turn = turnKey(turn);
          this.save();
        }
        if (lane.stopping === a && lane.halting !== a) this.cancel(sessionId);
        else this.wake(lane.kept.agentId);
        return a.requestId;
      }
      if (h >= 0) {
        this.cancel(sessionId);
        return rpcId;
      }
      for (const lane of this.lanes.values()) {
        const l = lane.last;
        if (this.current(lane) && l && l.sessionId === sessionId && l.requestId === rpcId) return l.requestId;
      }
      return undefined;
    }
    for (const lane of [...this.lanes.values()]) {
      if (!this.current(lane)) continue;
      const a = lane.kept.attempt;
      if (type === "turn/end" && a && a.sessionId === sessionId && a.turn !== undefined && (a.turn === "" || a.turn === turnKey(turn))) {
        this.clear(lane, a);
      }
      // A later turn began and ours was never heard to end: it is over, how is not known. Nothing of ours is cancelled after this.
      if (type === "turn/start" && a && a.sessionId === sessionId && a.turn !== undefined && a.turn !== turnKey(turn)) {
        this.clear(lane, a);
        void this.report(lane, a.requestId, "uncertain");
      }
    }
    return undefined;
  }

  /** The plugin goes: every lane's timers cleared and nothing acts again. An attempt stays on disk for the next load to reconcile. */
  dispose(): void {
    this.disposed = true;
    if (this.timer !== undefined) this.clock.clearTimeout(this.timer);
    for (const lane of this.lanes.values()) {
      lane.dead = true;
      if (lane.lease) this.clock.clearTimeout(lane.lease.timer);
      delete lane.lease;
    }
  }
}
