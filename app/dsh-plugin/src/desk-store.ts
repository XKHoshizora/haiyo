import { isId, isSeq } from "./chat-shape.ts";
import { isRecord } from "./protocol.ts";
import { readWhole, writeWhole } from "./state.ts";

/**
 * THE DESK SESSIONS THIS COMPUTER STARTED (docs/design/2026-12-12-dsh-native-session.md §2), on the main thread: for each native session
 * the page's button made, who the Agent is in it — the four fields and the notes `/chat/self` gave at its start, and the binding they were
 * read through. The section of that session's prompt is made from this, again on every resume, without the network; the recorder records
 * only these sessions; every turn of one is sent under its binding.
 *
 * Kept in `<dataDir>/desk-sessions.json`, written whole, only at a start: the owner's own words about his Agent, on his computer, in the
 * plugin's own folder — never in a log. A write that fails is answered `false` and nothing changes in memory either: a session that could
 * not be remembered is not one of these (the start says so and opens nothing).
 */

/** One desk session, as its start found the Agent. */
export interface Snapshot {
  agentId: string;
  name: string;
  persona: string;
  appellation: string | null;
  ownerName: string;
  notes: string;
  connectionId: string;
  generation: number;
}

function snapshotOf(v: unknown): Snapshot | null {
  if (!isRecord(v) || !isId(v.agentId) || typeof v.name !== "string" || typeof v.persona !== "string" || typeof v.ownerName !== "string" || typeof v.notes !== "string") return null;
  if ((v.appellation !== null && typeof v.appellation !== "string") || !isId(v.connectionId) || !isSeq(v.generation)) return null;
  return { agentId: v.agentId, name: v.name, persona: v.persona, appellation: v.appellation, ownerName: v.ownerName, notes: v.notes, connectionId: v.connectionId, generation: v.generation };
}

export class SnapshotFile {
  private readonly path: string;
  private sessions: Map<string, Snapshot>;

  constructor(path: string) {
    this.path = path;
    this.sessions = new Map();
    const v = readWhole(path);
    if (isRecord(v) && isRecord(v.sessions)) {
      for (const [id, s] of Object.entries(v.sessions)) {
        const snap = snapshotOf(s);
        if (isId(id) && snap !== null) this.sessions.set(id, snap);
      }
    }
  }

  get(sessionId: string): Snapshot | undefined {
    return this.sessions.get(sessionId);
  }

  all(): Array<[string, Snapshot]> {
    return [...this.sessions.entries()];
  }

  /** Remembers `sessionId`: true once it is on disk; false — and not remembered — when it could not be written. */
  put(sessionId: string, snapshot: Snapshot): boolean {
    return this.save(new Map(this.sessions).set(sessionId, snapshot));
  }

  /** Forgets `sessionId` (a start undone at its last step): true once that is on disk. */
  remove(sessionId: string): boolean {
    const next = new Map(this.sessions);
    next.delete(sessionId);
    return this.save(next);
  }

  private save(next: Map<string, Snapshot>): boolean {
    if (!writeWhole(this.path, { sessions: Object.fromEntries(next) })) return false;
    this.sessions = next;
    return true;
  }
}
