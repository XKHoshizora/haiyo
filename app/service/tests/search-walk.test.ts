import { describe, expect, it, vi } from "vitest";
import { createSearches, NEAR_MAX, walk, type Ask, type Looked, type Place, type Searches } from "../src/messages/walk.ts";

/** The way back through somebody's messages (src/messages/walk.ts), without a database: what order, how far, whose turn. */

/** Numbers that are the same in every run (mulberry32). */
function dice(seed: number): (below: number) => number {
  let a = seed;
  return (below) => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
}

const order = (a: Place, b: Place) =>
  a.createdAt !== b.createdAt ? (a.createdAt < b.createdAt ? 1 : -1) : a.conversationId !== b.conversationId ? (a.conversationId < b.conversationId ? 1 : -1) : b.seq - a.seq;
const same = (p: Place): string => `${p.conversationId}#${p.seq}`;

/** What the database does with a batch's asks: each chat's next few behind a place, newest first. In no order between them. */
function reader(all: readonly Looked[], bySeq = false) {
  const batches: Ask[][] = [];
  const read = async (asks: Ask[]): Promise<Looked[]> => {
    batches.push(asks);
    return asks
      .flatMap((ask) => {
        const before = (m: Looked) =>
          bySeq ? BigInt(m.seq) < BigInt(ask.seq) : ask.at === "infinity" || m.createdAt < ask.at || (m.createdAt === ask.at && BigInt(m.seq) < BigInt(ask.seq));
        return all.filter((m) => m.conversationId === ask.id && before(m)).sort(bySeq ? (a, b) => b.seq - a.seq : order).slice(0, ask.rows);
      })
      .reverse();
  };
  return { read, batches };
}

const chat = (n: number) => `${String(n).padStart(8, "0")}-0000-4000-8000-000000000000`;
/** So few different moments that many messages share one, in one chat and in several. */
const moment = (n: number) => `2026-01-01T00:00:${String(n % 60).padStart(2, "0")}.000000Z`;

describe("the way back", () => {
  it("finds exactly what is there, newest first and each once, however the chats, the batches and the pages fall", async () => {
    for (let seed = 1; seed <= 300; seed++) {
      const roll = dice(seed);
      const chats = Array.from({ length: 1 + roll(9) }, (_, i) => chat(i + 1));
      const all: Looked[] = chats.flatMap((conversationId) => {
        // (In a chat a higher number is not always a later moment: two sends can commit out of order.)
        const [n, start, step] = [roll(60), roll(30), 1 + roll(3)];
        return Array.from({ length: n }, (_, i) => ({ conversationId, seq: i + 1, createdAt: moment(start + Math.floor((i * step) / 4) - (roll(12) === 0 ? 1 : 0)), hit: roll(4) === 0 }));
      });
      const bySeq = chats.length === 1 && roll(2) === 0;
      const expected = [...all].sort(bySeq ? (a, b) => b.seq - a.seq : order);
      const limit = 1 + roll(6);
      // `lookMs: 0`: every search stops after one batch.
      const searches = createSearches({ batch: 1 + roll(40), lookMs: roll(2) === 0 ? 0 : 60_000 });
      const { read, batches } = reader(all, bySeq);
      const found: string[] = [];
      let from: Place | null = null;
      for (let page = 0; ; page++) {
        expect(page).toBeLessThan(500);
        const { hits, next } = await walk(searches, { who: "a", chats, from, limit, read, bySeq });
        expect(hits.length).toBeLessThanOrEqual(limit);
        found.push(...hits.map(same));
        // Where it says it came to: everything found up to there, and nothing of what lies behind.
        const to = next === null ? expected.length : expected.findIndex((m) => same(m) === same(next)) + 1;
        expect([seed, found]).toEqual([seed, expected.slice(0, to).filter((m) => m.hit).map(same)]);
        if (next === null) break;
        // Always further back than before, or it would never end.
        if (from !== null) expect(to).toBeGreaterThan(expected.findIndex((m) => same(m) === same(from!)) + 1);
        from = next;
      }
      for (const asks of batches) {
        expect(new Set(asks.map((a) => a.id)).size).toBe(asks.length);
        expect(asks.reduce((n, a) => n + a.rows, 0)).toBeLessThanOrEqual(Math.max(searches.batch, chats.length));
      }
    }
  });

  it("a page that ends exactly with the last there is says so; one more behind it, and it can be gone on from", async () => {
    const all: Looked[] = Array.from({ length: 30 }, (_, i) => ({ conversationId: chat(1), seq: i + 1, createdAt: moment(i), hit: i < 5 }));
    const searches = createSearches();
    expect(await walk(searches, { who: "a", chats: [chat(1)], from: null, limit: 5, ...reader(all) })).toMatchObject({ hits: { length: 5 }, next: null });
    expect(await walk(searches, { who: "a", chats: [chat(1)], from: null, limit: 4, ...reader(all) })).toMatchObject({ hits: { length: 4 }, next: { seq: 2 } });
  });

  it("one chat with everything in it among a hundred: soon read in whole batches, and the ninety-nine cost a few of theirs each", async () => {
    const busy: Looked[] = Array.from({ length: 3000 }, (_, i) => ({ conversationId: chat(1), seq: i + 1, createdAt: `2026-02-01T00:00:00.${String(i).padStart(6, "0")}Z`, hit: i === 0 }));
    const quiet: Looked[] = Array.from({ length: 99 }, (_, c) => Array.from({ length: 50 }, (_, i) => ({ conversationId: chat(c + 2), seq: i + 1, createdAt: moment(i), hit: false }))).flat();
    const { read, batches } = reader([...busy, ...quiet]);
    const { hits } = await walk(createSearches({ batch: 500, lookMs: 60_000 }), { who: "a", chats: Array.from({ length: 100 }, (_, i) => chat(i + 1)), from: null, limit: 1, read });
    expect(hits.map(same)).toEqual([`${chat(1)}#1`]);
    const rows = batches.flat().reduce((n, ask) => ({ ...n, [ask.id]: (n[ask.id] ?? 0) + ask.rows }), {} as Record<string, number>);
    expect(batches.length).toBeLessThanOrEqual(12);
    expect(batches.slice(8).every((asks) => asks.length === 1 && asks[0]!.id === chat(1) && asks[0]!.rows === 500)).toBe(true);
    expect(Math.max(...Object.entries(rows).filter(([id]) => id !== chat(1)).map(([, n]) => n))).toBeLessThanOrEqual(35);
  });

  it("a brief look says soon how far it came, and going on from there finds the same", async () => {
    const all: Looked[] = Array.from({ length: 900 }, (_, i) => ({ conversationId: chat(1), seq: i + 1, createdAt: moment(0), hit: i === 0 }));
    const { read, batches } = reader(all);
    let now = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      // (Each batch takes 300 ms.)
      const slow = (asks: Ask[]) => ((now += 300), read(asks));
      const searches = createSearches({ batch: 100 });
      const o = { who: "a", chats: [chat(1)], limit: 5, read: slow };
      const first = await walk(searches, { ...o, from: null, brief: true });
      expect([first, batches.length]).toEqual([{ hits: [], next: { conversationId: chat(1), seq: 701, createdAt: moment(0) } }, 2]);
      expect(await walk(searches, { ...o, from: first.next })).toMatchObject({ hits: [{ seq: 1 }] });
      // Whoever does not ask for a brief one gets the whole time at once.
      expect(await walk(searches, { ...o, from: null })).toMatchObject({ next: { seq: 201 } });
    } finally {
      clock.mockRestore();
    }
  });

  it("messages that hold parts come back only when there is no hit at all, however far back one is; the newest so many; on the one way back", async () => {
    const parts = [{ text: "part", whole: true }];
    const many = 2 * NEAR_MAX + 100;
    // (The very first holds every word: it is kept however many newer ones hold some.)
    const all = (hitAt: number): Looked[] =>
      Array.from({ length: many }, (_, i) => ({ conversationId: chat(1), seq: i + 1, createdAt: moment(0), hit: i + 1 === hitAt, ...(i % 2 === 0 ? { parts } : {}), ...(i === 0 ? { every: true as const } : {}) }));
    const o = { who: "a", chats: [chat(1)], from: null, limit: 5 };
    const searches = createSearches({ batch: 500, lookMs: 60_000 });
    const none = reader(all(0));
    const { hits, near, next } = await walk(searches, { ...o, read: none.read });
    expect([hits, near!.length, near![0], next]).toEqual([[], NEAR_MAX + 1, { conversationId: chat(1), seq: many - 1, createdAt: moment(0), parts }, null]);
    expect(near!.at(-1)).toEqual({ conversationId: chat(1), seq: 1, createdAt: moment(0), parts, every: true });
    // The very first message is the one: what was kept until then is let go, and it took as many batches.
    const last = reader(all(1));
    expect(await walk(searches, { ...o, read: last.read })).toEqual({ hits: [{ conversationId: chat(1), seq: 1, createdAt: moment(0) }], next: null });
    expect(last.batches.length).toBe(none.batches.length);
  });

  it("asked for the oldest too, it goes on past the limit to the beginning; and says how far it came when the time is over first", async () => {
    const all: Looked[] = Array.from({ length: 900 }, (_, i) => ({ conversationId: chat(1), seq: i + 1, createdAt: moment(0), hit: i % 2 === 0 }));
    const o = { who: "a", chats: [chat(1)], from: null, limit: 3, oldest: true, read: reader(all).read };
    const place = (seq: number) => ({ conversationId: chat(1), seq, createdAt: moment(0) });
    const newest = [899, 897, 895].map(place);
    expect(await walk(createSearches({ batch: 100, lookMs: 60_000 }), o)).toEqual({ hits: newest, oldest: place(1), next: null });
    // One batch: the oldest of what was looked at.
    expect(await walk(createSearches({ batch: 100, lookMs: 0 }), o)).toEqual({ hits: newest, oldest: place(801), next: place(801) });
    // No more than the limit: there is no other. And whoever does not ask reads no further than before.
    expect(await walk(createSearches(), { ...o, limit: 450 })).toMatchObject({ hits: { length: 450 }, next: null });
    expect(await walk(createSearches(), { ...o, limit: 450 })).not.toHaveProperty("oldest");
    const brief = reader(all);
    expect(await walk(createSearches({ batch: 100, lookMs: 60_000 }), { ...o, oldest: false, read: brief.read })).toEqual({ hits: newest, next: place(894) });
    expect(brief.batches.length).toBe(1);
  });

  it("no chats at all: nothing, and that is everything", async () => {
    expect(await walk(createSearches(), { who: "a", chats: [], from: null, limit: 5, read: async () => [] })).toEqual({ hits: [], next: null });
  });

  it("a batch the database cuts off ends the search with what it has looked at; the first one is an error", async () => {
    const all: Looked[] = Array.from({ length: 90 }, (_, i) => ({ conversationId: chat(1), seq: i + 1, createdAt: moment(Math.floor(i / 2)), hit: i === 80 }));
    const cut = Object.assign(new Error("canceling statement due to statement timeout"), { code: "57014" });
    const { read } = reader(all);
    const only = (n: number) => {
      let batch = 0;
      return async (asks: Ask[]) => (++batch > n ? Promise.reject(cut) : read(asks));
    };
    const searches = createSearches({ batch: 20, lookMs: 60_000 });
    expect(await walk(searches, { who: "a", chats: [chat(1)], from: null, limit: 5, read: only(2) })).toMatchObject({ hits: [{ seq: 81 }], next: { seq: 51 } });
    await expect(walk(searches, { who: "a", chats: [chat(1)], from: null, limit: 5, read: only(0) })).rejects.toBe(cut);
    // Any other failure is none of its business.
    const broken = async (asks: Ask[]) => (asks[0]!.at === "infinity" ? read(asks) : Promise.reject(new Error("broken")));
    await expect(walk(searches, { who: "a", chats: [chat(1)], from: null, limit: 5, read: broken })).rejects.toThrow("broken");
  });

  it("nobody waits any more: no further batch, also of one still waiting for its turn", async () => {
    const all: Looked[] = Array.from({ length: 900 }, (_, i) => ({ conversationId: chat(1), seq: i + 1, createdAt: moment(0), hit: false }));
    const { read, batches } = reader(all);
    const gone = new AbortController();
    const left = new Error("left");
    const leaving = async (asks: Ask[]) => {
      const rows = await read(asks);
      if (batches.length === 2) gone.abort(left);
      return rows;
    };
    await expect(walk(createSearches({ batch: 100, lookMs: 60_000 }), { who: "a", chats: [chat(1)], from: null, limit: 5, read: leaving, signal: gone.signal })).rejects.toBe(left);
    expect(batches).toHaveLength(2);
  });
});

describe("turns", () => {
  /** Work that ends when told, and who has any. */
  function works(searches: Searches) {
    const running: Array<{ who: string; end: () => void }> = [];
    const began: string[] = [];
    const begin = (who: string) =>
      searches.turn(who, () => {
        began.push(who);
        return new Promise<void>((end) => running.push({ who, end }));
      });
    return { running, began, begin, end: async (who: string) => (running.splice(running.findIndex((r) => r.who === who), 1)[0]!.end(), await new Promise((r) => setImmediate(r))) };
  }
  const rest = () => new Promise((r) => setImmediate(r));

  it("so many at a time and no more; the others wait, and nobody is refused", async () => {
    const w = works(createSearches({ atOnce: 2 }));
    const all = Array.from({ length: 6 }, (_, i) => w.begin(`p${i}`));
    await rest();
    expect(w.began).toEqual(["p0", "p1"]);
    await w.end("p1");
    expect(w.began).toEqual(["p0", "p1", "p2"]);
    for (const who of ["p0", "p2", "p3", "p4", "p5"]) await w.end(who);
    await Promise.all(all);
    expect(w.began).toHaveLength(6);
  });

  it("whoever has nothing running comes first, and then whoever has waited longest: many searches of one person are one person's", async () => {
    const w = works(createSearches({ atOnce: 2 }));
    const all = [...Array.from({ length: 5 }, () => w.begin("many")), w.begin("one"), w.begin("two")];
    await rest();
    // (Nobody else was there yet.)
    expect(w.began).toEqual(["many", "many"]);
    await w.end("many");
    expect(w.began).toEqual(["many", "many", "one"]);
    await w.end("one");
    expect(w.began).toEqual(["many", "many", "one", "two"]);
    await w.end("two");
    // Alone again: what is left of theirs.
    expect(w.began.slice(4)).toEqual(["many"]);
    for (let i = 0; i < 4; i++) await w.end("many");
    await Promise.all(all);
    expect(w.began.filter((who) => who === "many")).toHaveLength(5);
  });

  it("work that fails gives its turn back", async () => {
    const searches = createSearches({ atOnce: 1 });
    await expect(searches.turn("a", async () => Promise.reject(new Error("no")))).rejects.toThrow("no");
    const work = vi.fn(async () => "yes");
    expect(await searches.turn("b", work)).toBe("yes");
  });
});
