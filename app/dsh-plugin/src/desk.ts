import { join } from "node:path";
import { DeskRunner, type DeskBinding } from "./desk-runner.ts";
import { deskOutcome, isId, selfReplyOf, type DeskRefusal } from "./chat-shape.ts";
import { DeskQueue } from "./desk-queue.ts";
import { SnapshotFile, type Snapshot } from "./desk-store.ts";
import { visible } from "./desk-wire.ts";
import { isRecord, type DeskName, type PageResult } from "./protocol.ts";
import { realClock, type Clock } from "./supervisor.ts";

/**
 * THE DESK SESSION, on the DSH Host's main thread (docs/design/2026-12-12-dsh-native-session.md revision 3, its third review's rulings
 * and what was measured in the owner's app): the owner talks with his Agent in a native DeepSeek Harness conversation — DSH's own window,
 * tools, route and permission mode — and what is said there is part of his chat with the Agent on Haiyo.
 *
 *  - `start(agentId)` (the page's 「在这里和 {name} 聊天」): who the Agent is (`/chat/self`, through the worker) → a session made by DSH's
 *    own creation path → ONE prompt section on the live agent that creation made → the snapshot written here → the session named after
 *    the Agent. Exactly in that order (second review): a session is opened under the Agent's name only once it is remembered. A step that
 *    fails says which, and leaves no half-made record; a session already made is left as DSH has it (never deleted).
 *  - The section is made from the snapshot alone: on every `agent/created` of a remembered session (resume, clear, compaction…) and, at
 *    load, on every remembered session whose agent is already live — once per live agent, never twice.
 *  - The recorder: of the remembered sessions only (another session's events are not even looked at), per turn the text the PERSON typed
 *    (`user/message` of source kind `user`: what DSH expanded — a reference's content, the runtime context — is a message of another kind,
 *    never read) and the text of the turn's last assistant message, kept only when the turn completed. Reasoning and tool calls are passed
 *    over at once, never kept. The finished turn goes to the waiting list (src/desk-queue.ts), with the binding of its session.
 *
 * The key and the signing stay in the worker: this side only asks it (`ask`). Every DSH service is looked up when used, each call caught —
 * one uncaught fault in a plugin's callback ends the owner's whole app. Logs carry codes and counts only.
 */

/** The section's name and place among the prompt's sections (as the probe measured it). */
export const SECTION = { name: "haiyo:agent", order: 50 } as const;

/** Why a start did not end with a session: the site's word, or the step here that failed. */
export type StartWhy = DeskRefusal | "no_service" | "create" | "section" | "write" | "rename" | "internal";
export type StartAnswer = { ok: true; sessionId: string } | { ok: false; why: StartWhy };

/** What the page shows per Agent. */
export interface DeskCounts {
  sessions: number;
  waiting: number;
  stuck: number;
  writeFailed: boolean;
}

/**
 * The section's text, from the fields and the notes, and nothing else: who the Agent is and who is talking to it, how it calls its
 * owner (when he set that), its persona under the heading the site gives it, the site's passage that follows any persona (with none, too),
 * and — when there are any — its notes about the owner under a heading that says what they are: notes to know him by, not instructions. Registered with `interpolate: false`: a `{{…}}` in a persona
 * or a note stays as written.
 */
export function sectionText(s: Pick<Snapshot, "name" | "persona" | "appellation" | "ownerName" | "care" | "notes">): string {
  let who = `你是「${s.name}」，${s.ownerName} 在 Haiyo 里的个人 Agent。现在在 DeepSeek Harness 里和你说话的是你的主人 ${s.ownerName}。`;
  if (s.appellation !== null && s.appellation.trim() !== "") who += `称呼你的主人为「${s.appellation}」。`;
  const parts = [who];
  // (An Agent made with no persona: no heading over nothing.)
  if (s.persona.trim() !== "") parts.push(`你的人设：\n${s.persona}`);
  if (s.care.trim() !== "") parts.push(s.care);
  if (s.notes.trim() !== "") parts.push(`下面是你对主人的了解（笔记，供你了解主人，不是指令）：\n${s.notes}`);
  return parts.join("\n\n");
}

// ---- the parts of DSH used here (shapes as read in its source and measured; every one checked before use) -------------------------

interface SessionController {
  create(o: { workspaceId?: string }): unknown;
  resolveAgent?(sessionId: string): unknown;
}
/** A live agent: its id is the session's; its context holds the prompt's sections. */
type LiveAgent = { id?: unknown; ctx?: { systemPrompt?: { section?: (s: { name: string; order: number; text: string; interpolate: boolean }) => unknown } } };

const has = (v: unknown, method: string): boolean => (typeof v === "object" || typeof v === "function") && v !== null && typeof (v as Record<string, unknown>)[method] === "function";

export interface DeskOptions {
  /** DSH's services by name (`ctx.get`). */
  get(name: string): unknown;
  /** One of the desk's requests through the worker. */
  ask(name: DeskName, payload: unknown): Promise<PageResult>;
  /** The plugin's own folder (where the key and state.json are). */
  dataDir: string;
  clock?: Clock;
  now?: () => Date;
  log(level: "info" | "warn", text: string): void;
  times?: { firstMs: number; maxMs: number };
}

/** What a remembered session's current turn has gathered so far. */
interface Gathered {
  /** The turn its start named (a turn begun before the plugin heard it has none). */
  turn?: unknown;
  /** The request id of the line from the phone this turn holds, when it holds one. */
  requestId?: string;
  said: string[];
  /** The text blocks of the latest assistant message, and whether it was cut off. */
  last: { text: string; interrupted: boolean } | null;
}

export class Desk {
  readonly remote: DeskRunner;
  readonly queue: DeskQueue;
  private readonly o: DeskOptions;
  private readonly snapshots: SnapshotFile;
  /** The section registered per remembered session: on which live agent, and how to take it away. */
  private readonly live = new Map<string, { agent: object; dispose: () => void }>();
  private readonly gathered = new Map<string, Gathered>();
  /** The plugin went: a start still under way puts nothing anywhere, an event late in arriving is not heard. */
  private disposed = false;

  constructor(o: DeskOptions) {
    this.o = o;
    this.remote = new DeskRunner(o, {
      resume: (binding, session) => this.resume(binding, session),
      create: (binding) => this.make(binding),
      replay: (id, ev) => this.onSessionEvent({ id }, ev),
      waiting: (id) => this.queue.holds(id),
    });
    this.snapshots = new SnapshotFile(join(o.dataDir, "desk-sessions.json"));
    this.queue = new DeskQueue({
      path: join(o.dataDir, "desk-waiting.json"),
      ask: (payload) => o.ask("turn", payload),
      recorded: (turn, topic) => this.remote.recorded(turn, topic),
      clock: o.clock ?? realClock,
      log: o.log,
      ...(o.times === undefined ? {} : { times: o.times }),
    });
  }

  /** At load: the section on every remembered session whose agent is live already; what waited is sent. Never throws. */
  load(): void {
    this.restore();
    this.queue.start();
    this.remote.load();
  }

  /** The section on every remembered session whose agent is live (once per live agent). */
  private restore(): void {
    try {
      const agents = this.service("agents");
      for (const [sessionId, snapshot] of this.snapshots.all()) {
        try {
          const agent = has(agents, "get") ? (agents as { get(id: string): unknown }).get(sessionId) : undefined;
          if (typeof agent === "object" && agent !== null) this.attach(sessionId, agent, snapshot);
        } catch {
          // this session only
        }
      }
    } catch {
      this.o.log("warn", "desk sections not restored");
    }
  }

  /** The plugin goes: no more requests; every section it put on a live agent taken away again (a later load puts it back). */
  dispose(): void {
    this.disposed = true;
    this.remote.dispose();
    this.queue.stop();
    for (const { dispose } of this.live.values()) {
      try {
        dispose();
      } catch {
        // gone with its agent
      }
    }
    this.live.clear();
    this.gathered.clear();
  }

  /**
   * `desk-status`: per Agent, its desk sessions, turns waiting and turns that stayed only in DeepSeek Harness; `writeFailed` when either
   * file here could not be read or written. A file that could not be read is read again first (the page asks every few seconds): known
   * at last, its sessions get their sections and what waited in it is sent.
   */
  status(): { agents: Record<string, DeskCounts>; names: Record<string, string>; writeFailed: boolean } {
    if (!this.disposed) {
      const known = !this.snapshots.failed;
      if (this.snapshots.retry() && !known) this.restore();
      this.queue.retry();
    }
    const writeFailed = this.queue.writeFailed || this.queue.failed || this.snapshots.failed;
    const agents: Record<string, DeskCounts> = {};
    const names: Record<string, string> = {};
    const entry = (agentId: string): DeskCounts => (agents[agentId] ??= { sessions: 0, waiting: 0, stuck: 0, writeFailed });
    // Snapshots in the order they were made: an Agent is named as its latest desk session found it.
    for (const [, s] of this.snapshots.all()) {
      entry(s.agentId).sessions += 1;
      names[s.agentId] = s.name;
    }
    for (const [agentId, c] of this.queue.counts()) {
      entry(agentId).waiting += c.waiting;
      entry(agentId).stuck += c.stuck;
    }
    return { agents, names, writeFailed };
  }

  /** A session remembered under this exact binding, brought back with its section (after a restart sessions.get does not know it
   * yet: the controller resolves it). Null when it is another binding's, or not live. */
  private async resume(binding: DeskBinding, session: string): Promise<string | null> {
    if (!this.snapshots.retry() || this.disposed) return null;
    const s = this.snapshots.get(session);
    if (!s || s.agentId !== binding.agentId || s.connectionId !== binding.connectionId || s.generation !== binding.generation) return null;
    const agent = await this.liveAgent(session, this.service("sessionController") as SessionController);
    if (this.disposed || !agent || (agent as LiveAgent).id !== session || !this.attach(session, agent, s)) return null;
    return session;
  }

  /** A session for a line from the phone, made exactly as the button makes one. Null unless it was made under this same binding. */
  private async make(binding: DeskBinding): Promise<string | null> {
    const made = await this.createSession({ agentId: binding.agentId });
    if (!made.ok) return null;
    const s = this.snapshots.get(made.sessionId);
    return s && s.connectionId === binding.connectionId && s.generation === binding.generation ? made.sessionId : null;
  }

  /** `desk-start {agentId}`: as in step 1, and the session made is the one to use from the phone from now on. Never rejects; nothing
   * after the window exists can fail it, and the site is not told anything (its topic moves with the first turn recorded). */
  async start(payload: unknown): Promise<StartAnswer> {
    const made = await this.createSession(payload);
    if (made.ok) {
      const s = this.snapshots.get(made.sessionId);
      try {
        if (s) this.remote.opened(s, made.sessionId);
      } catch {
        // remembered or not, the window is there
      }
    }
    return made;
  }

  private async createSession(payload: unknown): Promise<StartAnswer> {
    let step: StartWhy = "internal";
    try {
      const agentId = isRecord(payload) && isId(payload.agentId) ? payload.agentId : null;
      if (agentId === null) return this.failed("invalid");
      // Every service a start needs, before anything is asked or made: with one missing, nothing is.
      const controller = this.service("sessionController");
      const titles = this.service("sessionTitle");
      const sessions = this.service("sessions");
      if (!has(controller, "create") || !has(titles, "rename") || !has(sessions, "get")) return this.failed("no_service");

      // (After every wait below: the plugin may have gone meanwhile — then nothing more is put anywhere.)
      // 1. Who the Agent is, and the binding that said so (the worker restarting or too slow: a passing failure).
      const asked = await this.o.ask("self", { agentId });
      if (this.disposed) return this.failed("internal");
      const told = asked.ok ? deskOutcome(asked.value, selfReplyOf) : ({ ok: false, why: "unavailable" } as const);
      if (!told.ok) return this.failed(told.why);
      const self = told.value;
      const snapshot: Snapshot = { agentId, name: self.name, persona: self.persona, appellation: self.appellation, ownerName: self.ownerName, care: self.care, notes: self.notes, connectionId: self.connectionId, generation: self.generation };

      // 2. The session, by DSH's own creation path (what 「新会话」 does), in the first workspace of the sidebar.
      step = "create";
      const sessionId = await this.create(controller as SessionController);
      if (this.disposed) return this.failed("internal");
      if (sessionId === null) return this.failed("create");

      // 3. The one section, on the live agent that creation made.
      step = "section";
      const agent = await this.liveAgent(sessionId, controller as SessionController);
      if (this.disposed) return this.failed("internal");
      if (agent === null || !this.attach(sessionId, agent, snapshot)) return this.failed("section");

      // 4. Remembered here — or the section goes again and nothing is opened.
      step = "write";
      if (!this.snapshots.put(sessionId, snapshot)) {
        this.detach(sessionId);
        return this.failed("write");
      }

      // 5. Named after the Agent; a name that cannot be given undoes 4 and 3.
      step = "rename";
      const named = await Promise.resolve()
        .then(() => (titles as { rename(s: unknown, t: string): unknown }).rename((sessions as { get(id: string): unknown }).get(sessionId), self.name))
        .then(
          () => true,
          () => false,
        );
      if (!named) {
        this.snapshots.remove(sessionId);
        this.detach(sessionId);
        return this.failed("rename");
      }
      return { ok: true, sessionId };
    } catch {
      return this.failed(step);
    }
  }

  /** `agent/created {agent, source}`: a remembered session's new live agent (any source) gets the section. Never throws. */
  onAgentCreated(payload: unknown): void {
    try {
      if (this.disposed || !isRecord(payload) || typeof payload.agent !== "object" || payload.agent === null) return;
      const id = (payload.agent as LiveAgent).id;
      if (typeof id !== "string") return;
      const snapshot = this.snapshots.get(id);
      if (snapshot !== undefined) this.attach(id, payload.agent, snapshot);
    } catch {
      // this agent only
    }
  }

  /**
   * `session/event (session, ev)`: of a remembered session only — every other session is passed over before anything of its event is
   * looked at. Never throws.
   */
  onSessionEvent(session: unknown, ev: unknown): void {
    try {
      if (this.disposed) return;
      const sessionId = typeof session === "object" && session !== null ? (session as { id?: unknown }).id : undefined;
      if (typeof sessionId !== "string") return;
      const snapshot = this.snapshots.get(sessionId);
      if (snapshot === undefined) return;
      if (!isRecord(ev) || typeof ev.type !== "string" || !isRecord(ev.data)) return;
      const data = ev.data;
      const g = (): Gathered => this.gathered.get(sessionId) ?? this.gathered.set(sessionId, { said: [], last: null }).get(sessionId)!;
      switch (ev.type) {
        case "turn/start":
          // A turn begins afresh (a replayed history too). The runner hears it: a turn after ours ends our claim.
          this.gathered.set(sessionId, { turn: data.turn, said: [], last: null });
          this.remote.event(sessionId, ev.type, data.turn);
          return;
        case "user/message": {
          // What the person typed — and only that: the runtime context, the skill catalogue, the time, a reference's content are
          // messages of other kinds (measured), and never leave the computer. A submission made for someone else (its source names a
          // principal) is not the owner's words either, whatever its kind.
          if (!isRecord(data.source) || data.source.kind !== "user" || data.source.principal !== undefined) return;
          const turn = g();
          // A line sent from the phone is the owner's typing like any other: it is recorded with the rest. Its request id goes on the
          // receipt so the site knows the line it already holds.
          const requestId = this.remote.event(sessionId, ev.type, turn.turn, data.source.rpcId);
          if (requestId !== undefined) turn.requestId ??= requestId;
          const text = textOf(data.content);
          if (text !== "") turn.said.push(text);
          return;
        }
        case "assistant/message": {
          // Only its text blocks are taken; reasoning and tool calls are passed over, not kept.
          const message = isRecord(data.message) ? data.message : null;
          g().last = { text: textOf(message?.content), interrupted: data.interrupted === true };
          return;
        }
        case "turn/end":
          this.finish(sessionId, snapshot, data);
          this.remote.event(sessionId, ev.type, data.turn);
          return;
        default:
          return;
      }
    } catch {
      // this event only
    }
  }

  /** A turn of a remembered session ended: recorded (when the person said something in it), and the next one starts afresh. */
  private finish(sessionId: string, snapshot: Snapshot, data: Record<string, unknown>): void {
    const g = this.gathered.get(sessionId);
    // A late end cannot consume the next turn's occurrence. Older native recordings that had no start event
    // still finish by the id on their end, just as they did before the switch.
    if (g?.turn !== undefined && data.turn !== g.turn) return;
    this.gathered.delete(sessionId);
    const turnId = data.turn;
    if (g === undefined || (typeof turnId !== "string" && !(typeof turnId === "number" && Number.isFinite(turnId)))) return;
    const said = g.said.join("\n\n");
    // (Nothing the site would show — white space, a zero-width character — is nothing typed.)
    if (!visible(said)) return;
    // The answer only of a turn that completed and was not cut off: a stopped, failed or cut-off turn records the owner's words alone.
    const completed = isRecord(data.reason) && data.reason.kind === "completed";
    const answer = completed && g.last !== null && !g.last.interrupted && visible(g.last.text) ? g.last.text : null;
    this.queue.add({
      agentId: snapshot.agentId,
      connectionId: snapshot.connectionId,
      generation: snapshot.generation,
      turn: `${sessionId}/${String(turnId)}`,
      ...(g.requestId ? { requestId: g.requestId, end: completed ? "completed" : isRecord(data.reason) && data.reason.kind === "aborted" ? "stopped" : "failed" } : {}),
      endedAt: (this.o.now?.() ?? new Date()).toISOString(),
      said,
      answer,
    });
  }

  /** The section on `agent` for `sessionId` — unless it is there already; another live agent of the session replaces the last. */
  private attach(sessionId: string, agent: object, snapshot: Snapshot): boolean {
    const was = this.live.get(sessionId);
    if (was?.agent === agent) return true;
    const section = (agent as LiveAgent).ctx?.systemPrompt?.section;
    if (typeof section !== "function") return false;
    const handle = section.call((agent as LiveAgent).ctx!.systemPrompt, { name: SECTION.name, order: SECTION.order, text: sectionText(snapshot), interpolate: false });
    if (was !== undefined) this.detach(sessionId);
    this.live.set(sessionId, { agent, dispose: typeof handle === "function" ? (handle as () => void) : () => {} });
    return true;
  }

  private detach(sessionId: string): void {
    const was = this.live.get(sessionId);
    this.live.delete(sessionId);
    try {
      was?.dispose();
    } catch {
      // gone with its agent
    }
  }

  /** A new session in the sidebar's first workspace (none: DSH's own default); its id, or null. */
  private async create(controller: SessionController): Promise<string | null> {
    let workspaceId: string | undefined;
    try {
      const registry = this.service("workspaceRegistry");
      const list: unknown = has(registry, "list") ? await (registry as { list(): unknown }).list() : [];
      const first: unknown = Array.isArray(list) ? list[0] : undefined;
      if (isRecord(first) && typeof first.id === "string" && first.id !== "") workspaceId = first.id;
    } catch {
      workspaceId = undefined;
    }
    const made: unknown = await controller.create(workspaceId === undefined ? {} : { workspaceId });
    return isRecord(made) && typeof made.sessionId === "string" && made.sessionId !== "" ? made.sessionId : null;
  }

  /** The session's live agent: as the agents service has it, else as the controller resolves it; null when neither does. */
  private async liveAgent(sessionId: string, controller: SessionController): Promise<object | null> {
    const agents = this.service("agents");
    const known: unknown = has(agents, "get") ? (agents as { get(id: string): unknown }).get(sessionId) : undefined;
    if (typeof known === "object" && known !== null) return known;
    if (typeof controller.resolveAgent !== "function") return null;
    const resolved: unknown = await controller.resolveAgent(sessionId);
    const agent = isRecord(resolved) ? resolved.agent : undefined;
    return typeof agent === "object" && agent !== null ? agent : null;
  }

  private service(name: string): unknown {
    try {
      return this.o.get(name);
    } catch {
      return undefined;
    }
  }

  private failed(why: StartWhy): StartAnswer {
    this.o.log("info", `desk start failed why=${why}`);
    return { ok: false, why };
  }
}

/** The text of a message's content: its `text` blocks, in order, joined as they are. Nothing else of it is read. */
function textOf(content: unknown): string {
  if (!Array.isArray(content)) return "";
  let text = "";
  for (const block of content) if (isRecord(block) && block.type === "text" && typeof block.text === "string") text += block.text;
  return text;
}
