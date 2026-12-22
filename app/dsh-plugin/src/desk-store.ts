import { isId, isSeq } from "./chat-shape.ts";
import { isRecord } from "./protocol.ts";
import { readKept, writeWhole } from "./state.ts";

/**
 * THE DESK SESSIONS THIS COMPUTER STARTED (docs/design/2026-12-12-dsh-native-session.md §2), on the main thread: for each native session
 * the page's button made, who the Agent is in it — the four fields and the notes `/chat/self` gave at its start, and the binding they were
 * read through. The section of that session's prompt is made from this, again on every resume, without the network; the recorder records
 * only these sessions; every turn of one is sent under its binding.
 *
 * Kept in `<dataDir>/desk-sessions.json`, written whole, only at a start: the owner's own words about his Agent, on his computer, in the
 * plugin's own folder — never in a log. A write that fails is answered `false` and nothing changes in memory either: a session that could
 * not be remembered is not one of these (the start says so and opens nothing). Only a MISSING file is a fresh start: one that is there
 * and cannot be read or parsed is never written over — it is read again before any write (`retry`), and until then `failed` says so.
 */

/** One desk session, as its start found the Agent. */
export interface Snapshot {
  agentId: string;
  name: string;
  persona: string;
  appellation: string | null;
  ownerName: string;
  /** The site's passage that follows any persona; "" in a session remembered before there was one. */
  care: string;
  notes: string;
  connectionId: string;
  generation: number;
}

function snapshotOf(v: unknown): Snapshot | null {
  if (!isRecord(v) || !isId(v.agentId) || typeof v.name !== "string" || typeof v.persona !== "string" || typeof v.ownerName !== "string" || typeof v.notes !== "string") return null;
  if ((v.appellation !== null && typeof v.appellation !== "string") || !isId(v.connectionId) || !isSeq(v.generation)) return null;
  return { agentId: v.agentId, name: v.name, persona: v.persona, appellation: v.appellation, ownerName: v.ownerName, care: typeof v.care === "string" ? v.care : "", notes: v.notes, connectionId: v.connectionId, generation: v.generation };
}

export class SnapshotFile {
  private readonly path: string;
  private sessions = new Map<string, Snapshot>();
  private loaded = false;

  constructor(path: string) {
    this.path = path;
    this.retry();
  }

  /** The file is there and could not be read: what it holds is unknown here (and it is not written over). */
  get failed(): boolean {
    return !this.loaded;
  }

  /** Reads the file once more when it could not be read: true once what it holds is known. */
  retry(): boolean {
    if (this.loaded) return true;
    const r = readKept(this.path);
    if (r.state === "failed" || (r.state === "read" && !(isRecord(r.value) && isRecord(r.value.sessions)))) return false;
    const sessions = new Map<string, Snapshot>();
    if (r.state === "read") {
      for (const [id, s] of Object.entries((r.value as { sessions: Record<string, unknown> }).sessions)) {
        const snap = snapshotOf(s);
        if (isId(id) && snap !== null) sessions.set(id, snap);
      }
    }
    this.sessions = sessions;
    this.loaded = true;
    return true;
  }

  get(sessionId: string): Snapshot | undefined {
    return this.sessions.get(sessionId);
  }

  all(): Array<[string, Snapshot]> {
    return [...this.sessions.entries()];
  }

  /** Remembers `sessionId`: true once it is on disk; false — and not remembered — when it could not be written (or the file not read). */
  put(sessionId: string, snapshot: Snapshot): boolean {
    if (!this.retry()) return false;
    return this.save(new Map(this.sessions).set(sessionId, snapshot));
  }

  /** Forgets `sessionId` (a start undone at its last step): true once that is on disk. */
  remove(sessionId: string): boolean {
    if (!this.retry()) return false;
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
