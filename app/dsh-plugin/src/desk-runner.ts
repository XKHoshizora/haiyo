import { join } from "node:path";
import { isId, isSeq } from "./chat-shape.ts";
import type { DeskOptions } from "./desk.ts";
import { isRecord } from "./protocol.ts";
import { readKept, writeWhole } from "./state.ts";
import { realClock, type Clock } from "./supervisor.ts";

/**
 * The only path into sessionController.prompt. The worker owns the key and the socket. The Host owns this file, the live session and
 * the sole submission. A wake is an agent id, never an input. A page call can only flip a boolean. A run doesn't even see this class.
 * Keep no command text in the attempt: after a crash there is deliberately nothing to send again, only a queue item to reconcile.
 */
export interface DeskBinding {
  agentId: string;
  connectionId: string;
  generation: number;
}
interface Attempt {
  requestId: string;
  sessionId: string;
  after: number;
  turn?: string;
  mixed?: boolean;
}
interface Lane extends DeskBinding {
  enabled: boolean;
  pendingOff?: boolean;
  epoch: number;
  topic: number;
  sessionId?: string;
  attempt?: Attempt;
}
interface Exchange extends DeskBinding {
  enabled: boolean;
  epoch: number;
  topic: number;
  renewed: boolean;
  leaseUntil: number | null;
  serverNow: number | null;
  deliver: { requestId: string; text: string; session: string | null } | null;
}
type Controller = {
  prompt(input: { requestId: string; sessionId: string; mode: "queue"; content: { type: "text"; text: string }[] }, signal: AbortSignal): Promise<{ accepted: boolean }>;
  state(input: { sessionId: string }, signal: AbortSignal): Promise<{ queue: { id: string; rpcId?: string }[] }>;
  updateQueue(input: { sessionId: string; itemId: string; action: { kind: "remove" } }, signal: AbortSignal): Promise<{ accepted: boolean }>;
  cancel(input: { sessionId: string }): unknown;
};
type Resolve = (binding: DeskBinding, sessionId: string | null) => Promise<string | null>;
const same = (a: DeskBinding, b: DeskBinding) => a.connectionId === b.connectionId && a.generation === b.generation && a.agentId === b.agentId;
const validRequest = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(v);
const BEAT = 15_000;
// Charge the whole round trip to the lease. The local and site clocks need never agree. A malformed answer grants no time.
const expiry = (r: Exchange, sent: number) => isSeq(r.leaseUntil) && isSeq(r.serverNow) ? sent + r.leaseUntil - r.serverNow : sent;

export class DeskRunner {
  private readonly o: DeskOptions;
  private readonly resolve: Resolve;
  private readonly replay: (session: string, event: unknown) => void;
  private readonly path: string;
  private readonly clock: Clock;
  private readonly lanes = new Map<string, Lane>();
  private readonly busy = new Set<string>();
  private readonly enabling = new Set<Lane>();
  private readonly again = new Set<string>();
  private readonly leases = new Map<Attempt, { timer: unknown; until: number }>();
  private readonly stopping = new Set<Attempt>();
  private readonly claimed = new Set<Attempt>();
  private readonly submitting = new Map<Attempt, AbortController>();
  private readonly removing = new Set<Attempt>();
  private readonly cancelling = new Set<Attempt>();
  private timer: unknown;
  private disposed = false;
  writeFailed = false;

  constructor(o: DeskOptions, resolve: Resolve, replay: (session: string, event: unknown) => void) {
    this.replay = replay;
    this.o = o;
    this.clock = o.clock ?? realClock;
    this.path = join(o.dataDir, "desk-remote.json");
    this.resolve = resolve;
  }

  load(): void {
    const kept = readKept(this.path);
    if (kept.state === "missing") return;
    if (kept.state !== "read" || !isRecord(kept.value)) {
      this.writeFailed = true;
      return;
    }
    for (const [id, v] of Object.entries(kept.value)) {
      if (!isRecord(v) || v.agentId !== id || !isId(id) || !isId(v.connectionId) || !isSeq(v.generation) || !isSeq(v.topic) ||
          !isSeq(v.epoch) || typeof v.enabled !== "boolean" || (v.sessionId !== undefined && !isId(v.sessionId)) ||
          (v.attempt !== undefined && (!isRecord(v.attempt) || !validRequest(v.attempt.requestId) || !isId(v.attempt.sessionId)))) {
        this.writeFailed = true;
        return;
      }
      this.lanes.set(id, v as unknown as Lane);
    }
    this.beat();
  }

  private save(): boolean {
    // An asynchronous queue removal can finish after unload. At that point the next Host may own this path already. Leave the
    // attempt for that Host to reconcile, even if we have just learned it never ran.
    if (this.disposed) return false;
    if (!this.writeFailed && !writeWhole(this.path, Object.fromEntries(this.lanes), true)) this.writeFailed = true;
    return !this.writeFailed;
  }

  private beat(): void {
    if (this.disposed) return;
    for (const [id, lane] of this.lanes) if (lane.enabled || lane.attempt || lane.pendingOff) this.wake(id);
    this.timer = this.clock.setTimeout(() => this.beat(), BEAT);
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
    return { enabled: [...this.lanes.values()].filter((l) => l.enabled).map((l) => l.agentId), mode: this.mode() };
  }

  private controller(): Controller {
    return this.o.get("sessionController") as Controller;
  }

  private async exchange(agentId: string, fields: Record<string, unknown>, lane?: Lane): Promise<Exchange | null> {
    if (this.disposed) return null;
    const answer = await this.o.ask("exchange", { agentId, mode: this.mode(), ...fields,
      ...(lane ? { connectionId: lane.connectionId, generation: lane.generation } : {}) });
    const v = answer.ok ? answer.value : null;
    if (!isRecord(v) || !isId(v.connectionId) || !isSeq(v.generation) || !isSeq(v.epoch) || !isSeq(v.topic) ||
        typeof v.enabled !== "boolean" || typeof v.renewed !== "boolean") {
      if (lane && isRecord(v) && ["gone","not_allowed","account","paused"].includes(String(v.refused))) {
        // A clock skew or a pause can pass. Stop any outstanding work, but only a confirmed missing key means there
        // is nobody left to poll. In particular a refusal must not swallow an off that is still owed to the site.
        if (v.refused === "gone") {
          delete lane.pendingOff;
          lane.enabled = false;
          this.save();
        }
        if (lane.attempt && !this.stopping.has(lane.attempt)) void this.stop(lane, lane.attempt);
      }
      return null;
    }
    const d = v.deliver;
    if (d !== null && (!isRecord(d) || !validRequest(d.requestId) || typeof d.text !== "string" || !d.text || (d.session !== null && !isId(d.session)))) return null;
    const result = { ...v, agentId } as unknown as Exchange;
    return lane && !same(result, lane) ? null : result;
  }

  /** The native button chooses a window before the first turn, including while the switch is off. Persist the same boundary
   * the site committed. A phone-created window joins the existing topic in the last check before submission instead. */
  async opened(binding: DeskBinding, sessionId: string): Promise<boolean> {
    const { agentId, generation, connectionId } = binding;
    const r = await this.exchange(agentId, { open: sessionId, generation, connectionId });
    if (!r || !same(r, binding) || this.disposed) return false;
    const old = this.lanes.get(agentId);
    const lane = old && same(old, r) ? old : { agentId, generation, connectionId, enabled: false, epoch: r.epoch, topic: r.topic };
    Object.assign(lane, { topic: r.topic, sessionId });
    this.lanes.set(agentId, lane);
    return this.save();
  }

  private boundary(lane: Lane, r: Exchange): void {
    if (r.topic <= lane.topic || this.disposed) return;
    lane.topic = r.topic;
    delete lane.sessionId;
    this.save();
  }

  async toggle(payload: unknown): Promise<boolean> {
    if (!isRecord(payload) || !isId(payload.agentId) || typeof payload.enabled !== "boolean" || this.disposed) return false;
    const { agentId, enabled } = payload;
    const old = this.lanes.get(agentId);
    if (!enabled && old) {
      // Invalidate locally before even asking the network. A delayed handout or resolution checks this same object before prompting.
      old.enabled = false;
      old.pendingOff = true;
      this.save();
      if (old.attempt) void this.stop(old, old.attempt);
      return this.disable(old);
    }
    if (this.writeFailed || old?.attempt || !enabled) return false;
    if (old?.pendingOff && !await this.disable(old)) return false;
    const info = await this.exchange(agentId, {});
    if (!info || this.disposed) return false;
    const lane: Lane = { agentId, connectionId: info.connectionId, generation: info.generation, enabled: false, epoch: info.epoch, topic: info.topic,
      ...(old && same(info, old) && old.topic === info.topic && old.sessionId ? { sessionId: old.sessionId } : {}) };
    // A crash between the site's commit and the reply has no catch block. Put the compensating off and the epoch
    // the enable would have committed on disk before sending it. Only this live call may turn that record into an on.
    lane.pendingOff = true;
    lane.epoch = info.enabled ? info.epoch : info.epoch + 1;
    this.lanes.set(agentId, lane);
    if (!this.save()) return false;
    this.enabling.add(lane);
    const answer = await this.exchange(agentId, { enabled: true, epoch: info.epoch }, lane).catch(() => null);
    this.enabling.delete(lane);
    if (!answer?.enabled || this.disposed || this.lanes.get(agentId) !== lane) {
      // An enable whose answer was lost might have committed. Reconcile toward OFF until the owner explicitly tries again.
      if (!this.disposed && this.timer === undefined) this.beat();
      return false;
    }
    delete lane.pendingOff;
    lane.enabled = true;
    lane.epoch = answer.epoch;
    if (!this.save()) {
      lane.enabled = false;
      await this.disable(lane);
      return false;
    }
    if (this.timer === undefined) this.beat();
    else this.wake(agentId);
    return true;
  }

  private async disable(lane: Lane): Promise<boolean> {
    const r = await this.exchange(lane.agentId, { enabled: false, epoch: lane.epoch }, lane);
    if (!r) return false;
    if (r.enabled) {
      lane.epoch = r.epoch;
      this.save();
      return false;
    }
    lane.epoch = r.epoch;
    delete lane.pendingOff;
    this.save();
    return true;
  }

  /** One exchange in flight per binding. A hint during one means one more pass, never a second submission. */
  wake(id?: string): void {
    if (id === undefined) {
      for (const key of this.lanes.keys()) this.wake(key);
      return;
    }
    const lane = this.lanes.get(id);
    if (!lane || this.disposed || this.writeFailed) return;
    if (this.busy.has(id)) return void this.again.add(id);
    this.busy.add(id);
    void this.poll(lane).catch(() => this.o.log("warn", "desk exchange failed")).finally(() => {
      this.busy.delete(id);
      if (this.again.delete(id)) this.wake(id);
    });
  }

  private renew(lane: Lane, a: Attempt, until: number): void {
    this.clearLease(a);
    const timer = this.clock.setTimeout(() => void this.stop(lane, a), Math.max(0, until - this.clock.now()));
    this.leases.set(a, { timer, until });
  }

  private clearLease(a: Attempt): void {
    const lease = this.leases.get(a);
    if (lease) this.clock.clearTimeout(lease.timer);
    this.leases.delete(a);
  }

  private async poll(lane: Lane): Promise<void> {
    const id = lane.agentId;
    const a = lane.attempt;
    if (this.enabling.has(lane)) return;
    // A turn can take time to end after cancellation, or be mixed and finish naturally. The switch must still be
    // turned off at the site during that wait, or another phone send could enter the queue.
    if (lane.pendingOff) await this.disable(lane);
    const sent = this.clock.now();
    if (a) {
      const lease = this.leases.get(a);
      // Restart: there is a persisted attempt but no live lease. Bring back its exact agent and reconcile only. Never reconstruct
      // a prompt, infer a claim from a running session or cancel the turn a person may have started while this plugin was down.
      if (!lease) {
        if (await this.resolve(lane, a.sessionId) && !this.disposed && lane.attempt === a) {
          if (!this.claimed.has(a)) this.reconcile(a);
          await this.stop(lane, a);
        }
        return;
      }
      if (sent >= lease.until || !lane.enabled) return this.stop(lane, a);
      const r = await this.exchange(id, { requestId: a.requestId, ...(this.claimed.has(a) ? { report: "claimed" } : {}) }, lane);
      if (a !== lane.attempt || this.stopping.has(a) || this.disposed) return;
      if (this.clock.now() >= lease.until || (r && (!r.enabled || !r.renewed || r.epoch !== lane.epoch))) return this.stop(lane, a);
      if (r) {
        this.boundary(lane, r);
        this.renew(lane, a, expiry(r, sent));
      }
      return;
    }
    if (!lane.enabled) return;
    const r = await this.exchange(id, { take: true, epoch: lane.epoch }, lane);
    if (!r || !lane.enabled || this.disposed || this.lanes.get(id) !== lane) return;
    if (!r.enabled || r.epoch !== lane.epoch) {
      lane.enabled = false;
      this.save();
      return;
    }
    this.boundary(lane, r);
    const d = r.deliver;
    const until = expiry(r, sent);
    if (!d || this.clock.now() >= until) return;
    const target = d.session ?? (lane.topic === r.topic ? lane.sessionId : null) ?? null;
    const sessionId = await this.resolve(lane, target).catch(() => null);
    if (!sessionId) {
      await this.exchange(id, { requestId: d.requestId, report: "failed" }, lane);
      return;
    }
    if (!lane.enabled || this.disposed || this.clock.now() >= until || this.lanes.get(id) !== lane) {
      if (!this.disposed) await this.exchange(id, { requestId: d.requestId, report: "stopped" }, lane);
      return;
    }
    // Resolution may have taken a while. Ask again before submission, even if no stop hint reached us.
    const checked = this.clock.now();
    const check = await this.exchange(id, { requestId: d.requestId, open: sessionId }, lane);
    if (!check?.renewed || check.topic !== r.topic || !check.enabled || check.epoch !== lane.epoch || !lane.enabled || this.disposed ||
        this.clock.now() >= Math.min(until, expiry(check, checked)) || this.lanes.get(id) !== lane) {
      if (!this.disposed) await this.exchange(id, { requestId: d.requestId, report: "stopped" }, lane);
      return;
    }
    const last = this.events(sessionId).at(-1);
    const attempt = { requestId: d.requestId, sessionId, after: isSeq(last?.seq) ? last.seq : 0 };
    lane.topic = r.topic;
    lane.sessionId = sessionId;
    lane.attempt = attempt;
    if (!this.save()) {
      delete lane.attempt;
      await this.exchange(id, { requestId: d.requestId, report: "failed" }, lane);
      return;
    }
    this.renew(lane, attempt, expiry(check, checked));
    const submit = new AbortController();
    this.submitting.set(attempt, submit);
    try {
      const answer = await this.controller().prompt({ requestId: d.requestId, sessionId, mode: "queue", content: [{ type: "text", text: d.text }] }, AbortSignal.any([submit.signal, AbortSignal.timeout(30_000)]));
      if (answer?.accepted === false && !this.claimed.has(attempt) && lane.attempt === attempt) {
        this.finish(lane, attempt);
        await this.exchange(id, { requestId: d.requestId, report: "failed" }, lane);
      }
    } catch {
      // A thrown prompt may already be in the inbox. Resolve it as a stop, never as permission to submit again.
      if (lane.attempt === attempt) this.stopping.add(attempt);
    } finally {
      this.submitting.delete(attempt);
      if (this.stopping.has(attempt)) await this.stop(lane, attempt);
    }
  }

  private events(id: string): Record<string, unknown>[] {
    const sessions = this.o.get("sessions") as { get?(id: string): unknown } | undefined;
    const s = sessions?.get?.(id);
    return isRecord(s) && s.id === id && Array.isArray(s.events) ? s.events.filter(isRecord) : [];
  }

  /**
   * No live claim survives a crash. Replay just the matching turn of this remembered root through the same recorder. A running
   * flag or a turn number on disk is insufficient: the person may already be in a later turn. No text goes in the attempt file.
   * If the history isn't available yet, wait for it or the live event. Never infer removal from a gap in the inbox.
   */
  private reconcile(a: Attempt): void {
    const events = this.events(a.sessionId);
    const match = events.findIndex((e) => {
      if (!isSeq(e.seq) || e.seq <= (a.after ?? 0) || e.type !== "user/message" || !isRecord(e.data)) return false;
      const src = e.data.source;
      return isRecord(src) && src.kind === "user" && src.principal === undefined && src.rpcId === a.requestId;
    });
    if (match < 0) return;
    let start = match;
    while (start > 0 && events[start]?.type !== "turn/start") start--;
    const first = events[start];
    if (first?.type !== "turn/start" || !isRecord(first.data) || (a.turn !== undefined && a.turn !== String(first.data.turn))) return;
    // Inspect both boundaries BEFORE replaying any claim. A later start without our end is a hole in the history.
    // Replaying up to that start would give stop a live proof for a turn that has already been replaced.
    let end = events.length;
    for (let i = start + 1; i < events.length; i++) {
      const e = events[i]!;
      if (e.type === "turn/start") return;
      if (e.type === "turn/end") {
        if (i < match || !isRecord(e.data) || e.data.turn !== first.data.turn) return;
        end = i + 1;
        break;
      }
    }
    for (let i = start; i < end; i++) this.replay(a.sessionId, events[i]);
  }

  /** Only the actual user event in this remembered root establishes ownership. A new turn clears that proof synchronously. */
  event(sessionId: string, type: string, turn: unknown, rpcId?: unknown, other = false): string | undefined {
    for (const lane of this.lanes.values()) {
      const a = lane.attempt;
      if (!a || a.sessionId !== sessionId) continue;
      if (type === "turn/start") {
        this.claimed.delete(a);
        if (a.turn === undefined) delete a.mixed;
      }
      if (type === "user/message" && other && !a.mixed) {
        // A second occurrence is enough, even if the words look identical. The inbox id is still ours to remove,
        // but cancellation is session-wide and would take the person's native work with it.
        a.mixed = true;
        this.save();
      }
      if (type === "user/message" && rpcId === a.requestId && (typeof turn === "number" || typeof turn === "string")) {
        if (a.turn !== undefined && a.turn !== String(turn)) return undefined;
        a.turn = String(turn);
        this.save();
        this.claimed.add(a);
        if (this.stopping.has(a) || (this.leases.get(a)?.until ?? 0) <= this.clock.now()) void this.stop(lane, a);
        else this.wake(lane.agentId);
        return a.requestId;
      }
      if (type === "turn/end" && this.claimed.has(a) && a.turn === String(turn)) {
        this.finish(lane, a);
        this.wake(lane.agentId);
      }
    }
    return undefined;
  }

  private finish(lane: Lane, a: Attempt): void {
    if (lane.attempt !== a) return;
    this.clearLease(a);
    this.stopping.delete(a);
    this.cancelling.delete(a);
    this.claimed.delete(a);
    delete lane.attempt;
    this.save();
  }

  /** Both inbox APIs require a signal. If removal loses to claim, check the live proof again after the await. There is no await
   * between that check and cancel. Absence from the queue by itself proves nothing about whose turn is running. */
  private async stop(lane: Lane, a: Attempt): Promise<void> {
    if (lane.attempt !== a) return;
    this.stopping.add(a);
    this.clearLease(a);
    this.submitting.get(a)?.abort();
    if (this.removing.has(a) || this.cancelling.has(a)) return;
    this.removing.add(a);
    const { sessionId, requestId } = a;
    try {
      const ctl = this.controller();
      const signal = AbortSignal.timeout(10_000);
      const state = await ctl.state({ sessionId }, signal);
      if (lane.attempt !== a) return;
      const item = state.queue.find((i) => i.rpcId === requestId);
      if (item && !this.claimed.has(a)) {
        const removed = await ctl.updateQueue({ sessionId, itemId: item.id, action: { kind: "remove" } }, signal);
        if (lane.attempt !== a) return;
        if (removed?.accepted && !this.claimed.has(a)) {
          this.finish(lane, a);
          await this.exchange(lane.agentId, { requestId, report: "stopped" }, lane);
          return;
        }
      }
      if (this.disposed) return;
      if (this.claimed.has(a) && lane.attempt === a) {
        if (a.mixed) {
          await this.exchange(lane.agentId, { requestId, report: "mixed" }, lane);
          return;
        }
        this.cancelling.add(a);
        await ctl.cancel({ sessionId });
      }
      // No item and no proven turn is also exactly what we see between a claim and its user event. Keep listening,
      // including on the next load. A missing acknowledgement can become uncertain on the site without losing the target here.
    } catch {
      // The attempt remains on disk. Retry reconciliation on the next beat.
      this.cancelling.delete(a);
    } finally {
      this.removing.delete(a);
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer !== undefined) this.clock.clearTimeout(this.timer);
    for (const lane of this.lanes.values()) {
      const a = lane.attempt;
      if (!a) continue;
      // After unload no further turn/end can revoke our proof. Cancel a known claim synchronously now, never after an await.
      if (this.claimed.has(a)) {
        this.clearLease(a);
        try {
          if (!a.mixed && !this.cancelling.has(a)) void Promise.resolve(this.controller().cancel({ sessionId: a.sessionId })).catch(() => {});
        } catch {
          // The controller may have gone first. Leave the attempt in place.
        }
      } else void this.stop(lane, a);
    }
  }
}
