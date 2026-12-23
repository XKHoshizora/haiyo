import type { Queryable } from "../db.ts";
import { markRead, markReads, type ReadMark, type ReadResult } from "./read.ts";

/** People's markers that arrive within this long of the first are written together. */
export const READ_WINDOW_MS = 250;

type Answer = ReadResult | null;
interface Waiting extends ReadMark {
  answer: Promise<Answer>;
  resolve(answer: Answer | Promise<Answer>): void;
  reject(err: unknown): void;
}

/**
 * The read markers people's pages send, written together: each was a transaction of its own, whose commit waits for the disk with one of
 * ten connections in hand (docs/status/2026-12-23-load.md: 499 of 848 commits in two minutes with sixty people online). Several of one
 * person in one chat become one of the newest, and everybody's of the same moment one statement.
 *
 * Nobody is told that a marker is stored before it is: `mark` answers after the commit, so what is lost when the process dies here was
 * never confirmed, and the page that sent it says it again. A page that closes meanwhile has nothing to do with it any more.
 */
export class ReadMarkers {
  /** By reader and conversation. */
  private waiting = new Map<string, Waiting>();
  private timer: NodeJS.Timeout | null = null;
  private writing: Promise<void> | null = null;
  private closed = false;

  constructor(private readonly q: Queryable) {}

  /** `markRead`, a moment later. Of several merged into one, each is answered with what that one stored. */
  mark(mark: ReadMark): Promise<Answer> {
    const key = `${mark.readerId} ${mark.conversationId}`;
    let entry = this.waiting.get(key);
    if (entry) {
      entry.seq = Math.max(entry.seq, mark.seq);
    } else {
      let resolve!: Waiting["resolve"];
      let reject!: Waiting["reject"];
      const answer = new Promise<Answer>((yes, no) => {
        resolve = yes;
        reject = no;
      });
      entry = { ...mark, answer, resolve, reject };
      this.waiting.set(key, entry);
    }
    if (this.closed) this.write();
    else this.timer ??= setTimeout(() => this.write(), READ_WINDOW_MS);
    return entry.answer;
  }

  /** The service stops: what waits is written now, and whatever still comes at once. */
  async close(): Promise<void> {
    this.closed = true;
    this.write();
    await this.writing;
  }

  /** One statement at a time: what comes while one is on its way goes with the next. */
  private write(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.writing || this.waiting.size === 0) return;
    this.writing = (async () => {
      while (this.waiting.size > 0) {
        const batch = [...this.waiting.values()];
        this.waiting = new Map();
        await this.store(batch);
      }
      this.writing = null;
    })();
  }

  private async store(batch: Waiting[]): Promise<void> {
    try {
      const stored = await markReads(this.q, batch, { skipLocked: true });
      // No seat, or one that somebody holds locked just now: asked by itself, so that nobody else waits for it.
      for (const [i, w] of batch.entries()) w.resolve(stored[i] ?? markRead(this.q, w.readerId, w.conversationId, w.seq));
    } catch (err) {
      for (const w of batch) w.reject(err);
    }
  }
}
