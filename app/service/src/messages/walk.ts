import { isBusy } from "../errors.ts";

/**
 * Looking for words in messages (docs/design/2026-12-23-sealed-at-rest.md, Search). They lie locked, so no statement can look into them:
 * the service reads somebody's messages newest first, a batch at a time, and looks at what it has opened. This is how it goes back through
 * them; what may be found and what matches is search.ts's.
 *
 * Every chat is read by itself, on the index of its messages by time (migration 178), and the chats are put together here. A search looks
 * for `lookMs` at most and then says how far back it came: whoever asks goes on from there.
 */

/** A message's place in the order everything is searched in: by when it was sent, then by its chat, then by its number there. */
export interface Place {
  /** At the database's own precision (a JS Date would lose it, and going on must begin exactly behind this message). */
  createdAt: string;
  conversationId: string;
  seq: number;
}

/** A part of the words looked for (search.ts `partsOf`). `whole`: one of the words themselves, not only two neighbouring signs of one. */
export interface Part {
  text: string;
  whole: boolean;
}

/** What a message that does not hold the words as they are written holds of them (search.ts `holdsNear`): the parts, and whether it has every word all the same. */
export interface Near {
  parts: readonly Part[];
  every?: true;
}

/** A message that was looked at, found or not. */
export interface Looked extends Place, Partial<Near> {
  /** Of one that is no hit, when that is asked for and enough to be shown: `parts` and `every`. */
  hit: boolean;
}

/** What a batch asks of one chat: its next `rows` messages before this place, newest first. */
export interface Ask {
  id: string;
  at: string;
  seq: string;
  rows: number;
}

// ───────── turns

/** How long searches may look, and whose batch is next. One for the process (`Deps.searches`). */
export interface Searches {
  /** How long one search looks before it says how far it came. */
  readonly lookMs: number;
  /** The same for a brief look (`Walk.brief`); never more than `lookMs`. */
  readonly firstLookMs: number;
  /** At most this many messages a batch. */
  readonly batch: number;
  /** Runs one batch for `who` when it is its turn. Nobody is refused: whoever has to wait waits. */
  turn<T>(who: string, work: () => Promise<T>): Promise<T>;
}

/**
 * The batches of all searches take turns, `atOnce` at a time (each holds one of the pool's ten connections while it runs). Whoever has none
 * running comes first, and of those whoever has waited longest since their last: somebody with fifty searches gets no more than somebody
 * with one.
 */
export function createSearches({ atOnce = 2, lookMs = 2_000, firstLookMs = 500, batch = 500 }: { atOnce?: number; lookMs?: number; firstLookMs?: number; batch?: number } = {}): Searches {
  const running = new Map<string, number>();
  const waiting = new Map<string, Array<() => void>>();
  let total = 0;
  const next = () => {
    while (total < atOnce && waiting.size > 0) {
      const names = [...waiting.keys()];
      const who = names.find((name) => !running.has(name)) ?? names[0]!;
      const [go, ...rest] = waiting.get(who)!;
      // (Taken out and put back: the last to have had a turn stands last.)
      waiting.delete(who);
      if (rest.length > 0) waiting.set(who, rest);
      running.set(who, (running.get(who) ?? 0) + 1);
      total++;
      go!();
    }
  };
  return {
    lookMs,
    firstLookMs: Math.min(firstLookMs, lookMs),
    batch,
    async turn(who, work) {
      await new Promise<void>((go) => {
        waiting.set(who, [...(waiting.get(who) ?? []), go]);
        next();
      });
      try {
        return await work();
      } finally {
        total--;
        const left = running.get(who)! - 1;
        if (left > 0) running.set(who, left);
        else running.delete(who);
        next();
      }
    },
  };
}

// ───────── the way back

export interface Walk {
  /** Whose turns the batches take. */
  who: string;
  /** The chats looked through, each once. */
  chats: readonly string[];
  /** Where to begin: behind this message, the last one an earlier search looked at. Null: at the newest. */
  from: Place | null;
  /** By number and not by time: the order a chat is shown in. For one chat alone. */
  bySeq?: boolean;
  /** At most this many are found. */
  limit: number;
  /** Also the oldest one there is behind those (`Walked.oldest`): so the way goes on to the beginning, or until the time is over. */
  oldest?: boolean;
  /** Somebody has just asked and sees nothing yet: say soon how far it came, and look longer when they go on. */
  brief?: boolean;
  /** Reads one batch, in a transaction of its own, and says of each message whether it is a hit. */
  read: (asks: Ask[]) => Promise<Looked[]>;
  /** Nobody waits for the answer any more: the search stops before its next batch. */
  signal?: AbortSignal;
}

/**
 * At most this many messages that hold only parts of the words are kept on one way back, the newest; and as many that hold every word, which
 * the others never push out. (Many: in English nearly every message holds a "you" or a "the".)
 */
export const NEAR_MAX = 2_000;

export interface Walked {
  /** What was found, newest first. */
  hits: Place[];
  /** With `Walk.oldest`, when there are more than `limit`: the oldest that was looked at. */
  oldest?: Place;
  /** Only with no hit at all: the messages that hold parts of the words, newest first, at most `NEAR_MAX` of either kind. Absent when there are none. */
  near?: Array<Place & Near>;
  /** The last message looked at, when there may be more behind it; null when the beginning was reached. */
  next: Place | null;
}

const byTime = (a: Place, b: Place): number =>
  a.createdAt !== b.createdAt ? (a.createdAt < b.createdAt ? 1 : -1) : a.conversationId !== b.conversationId ? (a.conversationId < b.conversationId ? 1 : -1) : b.seq - a.seq;
const byNumber = (a: Place, b: Place): number => b.seq - a.seq;

/** Before everything: later than any time and any number. */
const NEWEST = { at: "infinity", seq: "9223372036854775807" } as const;

/** Where a chat's messages behind `from` begin: of two sent at the very same moment, the one in the chat with the greater id comes first. */
function behind(from: Place | null, id: string): { at: string; seq: string } {
  if (from === null) return NEWEST;
  return { at: from.createdAt, seq: id === from.conversationId ? String(from.seq) : id < from.conversationId ? NEWEST.seq : "0" };
}

/**
 * Goes back through the chats, batch by batch, until `limit` are found (with `oldest` on past them), the beginning is reached or the time is over. The first batch asks
 * every chat for a few; after it those whose read part ends soonest are asked again, each for twice as many as before. So a chat nobody
 * writes in costs a few messages, and one with everything in it is soon read in whole batches.
 */
export async function walk(searches: Searches, w: Walk): Promise<Walked> {
  const until = Date.now() + (w.brief ? searches.firstLookMs : searches.lookMs);
  const order = w.bySeq ? byNumber : byTime;
  const few = Math.max(1, Math.floor(searches.batch / Math.max(1, w.chats.length)));
  let open = w.chats.map((id) => ({ id, ...behind(w.from, id), rows: few, read: null as Place | null }));
  /** Read already, but a chat not read as far back may still have something newer. */
  let held: Looked[] = [];
  const hits: Place[] = [];
  const near: NonNullable<Walked["near"]> = [];
  const kept = { every: 0, some: 0 };
  let last: Place | null = null;
  let oldest: Place | null = null;

  while (open.length > 0) {
    let asked = open;
    if (open[0]!.read !== null) {
      asked = [];
      let rows = 0;
      for (const chat of open.sort((a, b) => order(a.read!, b.read!))) {
        if (asked.length > 0 && rows + chat.rows > searches.batch) break;
        asked.push(chat);
        rows += chat.rows;
      }
    }
    const got = new Map<string, Looked[]>(asked.map((chat) => [chat.id, []]));
    try {
      const rows = await searches.turn(w.who, () => {
        w.signal?.throwIfAborted();
        return w.read(asked.map(({ id, at, seq, rows: n }) => ({ id, at, seq, rows: n })));
      });
      for (const row of rows) got.get(row.conversationId)!.push(row);
    } catch (err) {
      // The database is too busy for one more batch: what was looked at so far is an answer all the same.
      if (last !== null && isBusy(err)) break;
      throw err;
    }
    for (const chat of asked) {
      const rows = got.get(chat.id)!.sort(order);
      held.push(...rows);
      if (rows.length < chat.rows) {
        open = open.filter((c) => c !== chat);
        continue;
      }
      chat.read = rows.at(-1)!;
      [chat.at, chat.seq] = [chat.read.createdAt, String(chat.read.seq)];
      chat.rows = Math.min(searches.batch, chat.rows * 2);
    }
    // Nothing newer can come any more than the oldest message read of the chat whose read part ends soonest.
    const edge = open.map((chat) => chat.read!).sort(order)[0];
    const known = edge === undefined ? held : held.filter((row) => order(row, edge) <= 0);
    held = edge === undefined ? [] : held.filter((row) => order(row, edge) > 0);
    for (const { hit, parts, every, ...place } of known.sort(order)) {
      if (hit && hits.length === w.limit) {
        if (!w.oldest) return { hits, next: last };
        oldest = place;
      } else if (hit) hits.push(place);
      else if (parts && hits.length === 0 && kept[every ? "every" : "some"]++ < NEAR_MAX) near.push({ ...place, parts, ...(every ? { every } : {}) });
      last = place;
    }
    if (open.length > 0 && ((hits.length === w.limit && !w.oldest) || Date.now() >= until)) break;
  }
  return { hits, ...(oldest ? { oldest } : {}), ...(hits.length === 0 && near.length > 0 ? { near } : {}), next: open.length > 0 ? last : null };
}
