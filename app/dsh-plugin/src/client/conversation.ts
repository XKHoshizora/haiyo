import type { ChatRow, Refusal } from "../chat-shape.ts";

/**
 * THE PAGE'S CHAT AS DATA (docs/design/2026-12-11-dsh-plugin-own-chat.md §5): what one Agent's conversation holds on the page — the rows
 * read so far (by `seq`, ascending, never twice), the cursor the next poll asks `after`, whether there is more before them, how reading
 * fares, and the owner's messages not yet seen back as rows. Pure functions, in memory only (a draft lives in the page's memory: nothing
 * of it is kept on the computer). No React here: the tests take it as it is.
 */

/** How often the page asks for what is new while it is open and in view. */
export const POLL_MS = 3_000;
/** Failed reads in a row before the page says it cannot reach Haiyo (one or two pass unsaid). */
export const FAILS_SAID = 3;

/** One of the owner's messages on its way: sending, sent (its `seq` known, not yet read back), or failed (and why). */
export interface Pending {
  clientTxn: string;
  text: string;
  seq: number | null;
  sending: boolean;
  failed: Refusal | null;
}

export interface Talk {
  rows: ChatRow[];
  /** The first read came back. */
  loaded: boolean;
  /** There are rows before the oldest shown. */
  older: boolean;
  /** What the next poll asks `after`; null: nothing read yet (the newest are asked). */
  cursor: number | null;
  /** Reads failed in a row, and the last one's why. */
  fails: number;
  lastWhy: Refusal | null;
  /** This computer may not read this conversation any more (`not_allowed`): no more polls. */
  closed: boolean;
  pending: Pending[];
}

export const EMPTY_TALK: Talk = { rows: [], loaded: false, older: false, cursor: null, fails: 0, lastWhy: null, closed: false, pending: [] };

export type TalkEvent =
  /** A read came back: the newest (no cursor) or what is after the cursor. */
  | { type: "read"; mode: "newest" | "after"; rows: ChatRow[]; older: boolean; latest: number | null }
  | { type: "read-failed"; why: Refusal }
  /** The rows before the oldest shown came back. */
  | { type: "older"; rows: ChatRow[]; older: boolean }
  | { type: "send"; clientTxn: string; text: string }
  | { type: "retry"; clientTxn: string }
  | { type: "sent"; clientTxn: string; seq: number }
  | { type: "send-failed"; clientTxn: string; why: Refusal }
  | { type: "remove"; clientTxn: string };

/** `rows` with `incoming` in: one row per `seq` (the newer reading of it), ascending. */
export function mergeRows(rows: readonly ChatRow[], incoming: readonly ChatRow[]): ChatRow[] {
  if (incoming.length === 0) return [...rows];
  const bySeq = new Map<number, ChatRow>();
  for (const r of rows) bySeq.set(r.seq, r);
  for (const r of incoming) bySeq.set(r.seq, r);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

/**
 * The cursor after a read: the newest row it brought (the next poll goes on from there, so a read cut at 30 rows leaves nothing out);
 * with no row, the site's `latest` (past what is not a row of the page). Never back.
 */
export function nextCursor(prev: number | null, rows: readonly ChatRow[], latest: number | null): number | null {
  const top = rows.length > 0 ? Math.max(...rows.map((r) => r.seq)) : latest;
  if (top === null) return prev;
  return prev === null ? top : Math.max(prev, top);
}

/** What the next poll asks: the newest until something was read, then what is after the cursor. */
export function readOp(agentId: string, t: Talk): { agentId: string; after?: number } {
  return t.loaded && t.cursor !== null ? { agentId, after: t.cursor } : { agentId };
}

/** The owner's messages read back as rows are pending no more. */
function settle(t: Talk): Talk {
  if (!t.pending.some((p) => p.seq !== null)) return t;
  const seen = new Set(t.rows.map((r) => r.seq));
  const pending = t.pending.filter((p) => p.seq === null || !seen.has(p.seq));
  return pending.length === t.pending.length ? t : { ...t, pending };
}

const each = (t: Talk, clientTxn: string, change: (p: Pending) => Pending): Pending[] => t.pending.map((p) => (p.clientTxn === clientTxn ? change(p) : p));

export function talk(t: Talk, e: TalkEvent): Talk {
  switch (e.type) {
    case "read":
      return settle({
        ...t,
        rows: mergeRows(t.rows, e.rows),
        loaded: true,
        // Only a read of the newest says what is before them; a poll's `older` is of its own few rows.
        older: e.mode === "newest" ? e.older : t.older,
        cursor: nextCursor(t.cursor, e.rows, e.latest),
        fails: 0,
        lastWhy: null,
      });
    case "read-failed":
      return e.why === "not_allowed" ? { ...t, closed: true } : { ...t, fails: t.fails + 1, lastWhy: e.why };
    case "older":
      return settle({ ...t, rows: mergeRows(t.rows, e.rows), older: e.older });
    case "send":
      return { ...t, pending: [...t.pending, { clientTxn: e.clientTxn, text: e.text, seq: null, sending: true, failed: null }] };
    case "retry":
      return { ...t, pending: each(t, e.clientTxn, (p) => ({ ...p, sending: true, failed: null })) };
    case "sent":
      return settle({ ...t, pending: each(t, e.clientTxn, (p) => ({ ...p, seq: e.seq, sending: false, failed: null })) });
    case "send-failed":
      return { ...t, closed: t.closed || e.why === "not_allowed", pending: each(t, e.clientTxn, (p) => ({ ...p, sending: false, failed: e.why })) };
    case "remove":
      return { ...t, pending: t.pending.filter((p) => p.clientTxn !== e.clientTxn) };
  }
}

/** One of the owner's messages is on its way: the next waits (one at a time). */
export const sending = (t: Talk): boolean => t.pending.some((p) => p.sending);

/** The one line the page says about reading, if any: closed, the account, or not reachable for a while. */
export function readNote(t: Talk): "closed" | "account" | "away" | null {
  if (t.closed) return "closed";
  if (t.fails > 0 && t.lastWhy === "account") return "account";
  return t.fails >= FAILS_SAID ? "away" : null;
}

/** Whether a key press in the box sends: Enter without Shift, and never while an input method is composing. */
export function isSendKey(e: { key: string; shiftKey?: boolean; keyCode?: number; nativeEvent?: { isComposing?: boolean } }, composing: boolean): boolean {
  return e.key === "Enter" && e.shiftKey !== true && !composing && e.nativeEvent?.isComposing !== true && e.keyCode !== 229;
}

const two = (n: number): string => String(n).padStart(2, "0");

/** A row's time on this computer's clock: HH:mm today; with the day (and the year, when not this one) otherwise. */
export function when(at: string, now: Date = new Date()): string {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return "";
  const hm = `${two(d.getHours())}:${two(d.getMinutes())}`;
  if (d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()) return hm;
  const day = `${d.getMonth() + 1}月${d.getDate()}日`;
  return d.getFullYear() === now.getFullYear() ? `${day} ${hm}` : `${d.getFullYear()}年${day} ${hm}`;
}

interface CryptoLike {
  randomUUID?: () => string;
  getRandomValues?: (a: Uint8Array) => Uint8Array;
}

/** A fresh transaction id for one message (a UUID, v4): the browser's own, else made from its random bytes. */
export function newTxn(c: CryptoLike | undefined = (globalThis as { crypto?: CryptoLike }).crypto): string {
  if (typeof c?.randomUUID === "function") return c.randomUUID();
  const b = new Uint8Array(16);
  if (typeof c?.getRandomValues === "function") c.getRandomValues(b);
  else for (let i = 0; i < b.length; i++) b[i] = Math.floor(Math.random() * 256);
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const hex = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
