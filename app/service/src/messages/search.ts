import { addDays, midnightAfter, siteDay } from "../accounts/store.ts";
import type { Config } from "../config.ts";
import { VISIBLE_IN_ORDER_JOIN, VISIBLE_JOIN, visibleAfterSql } from "../conversations/store.ts";
import type { Db, Queryable, Tx } from "../db.ts";
import { forwardedTextSql } from "./forwarded.ts";
import { firstAddress } from "./links.ts";
import { attachmentsSql, MESSAGE_COLUMNS, notDesk, notReport, toStored, type MessageRow, type WireMessage } from "./model.ts";
import { principalsOf, type SyncPrincipal } from "./principals.ts";
import { cardText } from "./choices.ts";
import { postingRun, toWireFor, type ReadConfig } from "./read.ts";
import { handleOf } from "../principals/store.ts";
import { walk, type Ask, type Near, type Part, type Place, type Searches, type Walked } from "./walk.ts";

/**
 * Runs `search` in a read-only transaction of its own whose statements Postgres cancels after `timeoutMs` (`statement_timeout`, local to
 * the transaction). The cancellation is answered 503 `busy` (errors.ts). One batch of a search (walk.ts), the reading of what it found,
 * and what the back office counts each run in one.
 */
export function inSearchBudget<T>(db: Db, timeoutMs: number, search: (t: Tx) => Promise<T>): Promise<T> {
  return db.tx(async (t) => {
    await t.query("set transaction read only");
    await t.query("select set_config('statement_timeout', $1, true)", [String(timeoutMs)]);
    return search(t);
  });
}

/** What a search needs. `signal`: nobody waits for the answer any more. */
export interface SearchDeps {
  db: Db;
  searches: Searches;
  config: Pick<Config, "searchStatementTimeoutMs">;
  signal?: AbortSignal;
}

// ───────── what is looked at, and what matches

/**
 * `text` in small letters as the database's `lower` has it, on which `ilike` stood: sign by sign, so that a Σ is a σ wherever in a word it
 * stands and an İ is a plain i. (tests/search-words.test.ts holds the two together for every sign there is.)
 */
export const lower = (text: string): string => text.replace(/[\u0130\u03A3]/g, (sign) => (sign === "\u0130" ? "i" : "\u03C3")).toLowerCase();

/** Whether a text holds `term`: as it is written, its spaces too, in any case. Every sign is only itself (`%`, `_` and `\` as well). */
export function holds(term: string): (text: string | null) => boolean {
  const looked = lower(term);
  return (text) => text !== null && lower(text).includes(looked);
}

/**
 * THE rule for where a word stands in a text in small letters (`lower`, which keeps every sign's place); -1 when it holds none. A word of
 * nothing but Latin letters and digits must begin where a word begins, and one of three signs or fewer must end where it ends too: "art" is
 * not in "departs", nor "ai" in "Train", but "robot" is in "robotics". Letters beside digits are two words ("8" is in "8pm"). Any other word
 * is there when its signs are: in Han and kana nothing says where a word begins.
 * `from`: looked for from there on.
 */
function finder(word: string): (small: string, from?: number) => number {
  const looked = lower(word);
  if (!/^[\p{Script=Latin}\p{Nd}]+$/u.test(looked)) return (small, from) => small.indexOf(looked, from);
  const [first, last] = [signKind(looked[0]!), Array.from(looked).length <= 3 ? signKind(looked.at(-1)!) : null];
  return (small, from) => {
    let at = small.indexOf(looked, from);
    while (at >= 0 && ((at > 0 && signKind(small[at - 1]!) === first) || (last !== null && at + looked.length < small.length && signKind(small[at + looked.length]!) === last))) at = small.indexOf(looked, at + 1);
    return at;
  };
}
/** A Latin letter, a digit, or neither. */
function signKind(sign: string): "letter" | "digit" | "other" {
  if (sign < "\u0080") return sign >= "a" && sign <= "z" ? "letter" : sign >= "0" && sign <= "9" ? "digit" : "other";
  return /\p{Script=Latin}/u.test(sign) ? "letter" : /\p{Nd}/u.test(sign) ? "digit" : "other";
}
/** A message's texts in small letters, as `finder` reads them. */
const smallOf = (texts: ReadonlyArray<string | null>): string[] => texts.flatMap((text) => (text === null ? [] : [lower(text)]));

/** Where `word` stands in `text` (`finder`); -1 when nowhere. */
export const placeOf = (text: string, word: string): number => finder(word)(lower(text));
/** Every place `word` stands at in `text` (`finder`). */
export function placesOf(text: string, word: string): number[] {
  const [at, small, places] = [finder(word), lower(text), [] as number[]];
  for (let place = at(small); place >= 0; place = at(small, place + 1)) places.push(place);
  return places;
}

/** The words of `term`, as white space parts them; one written twice, in any case, is one. */
export const wordsOf = (term: string): string[] => {
  const words = term.split(/\s+/u).filter((word) => word !== "");
  return words.filter((word, i) => words.findIndex((w) => lower(w) === lower(word)) === i);
};

/** Whether a message, by its texts, holds every word of `term` (`finder`), in any order and in whichever of them. Of a term without white space: whether one holds it as it is written (`holds`). */
export function holdsWords(term: string): (texts: ReadonlyArray<string | null>) => boolean {
  const every = everyIn(term);
  return (texts) => every(smallOf(texts));
}
function everyIn(term: string): (small: readonly string[]) => boolean {
  const as = lower(term);
  const words = /\s/u.test(term.trim()) ? wordsOf(term).map(finder) : [(small: string) => small.indexOf(as)];
  return (small) => words.every((at) => small.some((text) => at(text) >= 0));
}

/** At most this many parts of a query are looked for: a question of the length a search takes has its last words among them. */
const PARTS_MAX = 48;

/**
 * What to look for when no message holds `query` as it is written: its words (between white space and punctuation, full width too) of two
 * characters or more, then of every run of Han or kana of four or more its pairs of neighbours, since nothing there says where a word
 * ends. Each once, in any case, and never the query itself, which was looked for already; at most `PARTS_MAX`.
 */
export function partsOf(query: string): Part[] {
  const words = query.split(/[\s\p{P}~\uFF5E|\uFF5C]+/u).filter((word) => Array.from(word).length >= 2);
  const pairs = words
    .flatMap((word) => word.match(/[\p{scx=Han}\p{scx=Hira}\p{scx=Kana}]{4,}/gu) ?? [])
    .flatMap((run) => Array.from(run).flatMap((sign, i, signs) => (i === 0 ? [] : [signs[i - 1]! + sign])));
  const seen = new Set([lower(query.trim())]);
  return [...words.map((text) => ({ text, whole: true })), ...pairs.map((text) => ({ text, whole: false }))]
    .filter(({ text }) => !seen.has(lower(text)) && seen.add(lower(text)))
    .slice(0, PARTS_MAX);
}

/** Which of `parts` a message holds, by its texts: none unless they are two or more, or one is a word of the query (a pair alone is in half of all messages). */
export function holdsSome(parts: readonly Part[]): (texts: ReadonlyArray<string | null>) => Part[] {
  const some = someIn(parts);
  return (texts) => some(smallOf(texts));
}
function someIn(parts: readonly Part[]): (small: readonly string[]) => Part[] {
  const held = partsIn(parts);
  return (small) => {
    const there = held(small);
    return there.length > 1 || there.some((part) => part.whole) ? there : [];
  };
}
/** Which of `parts` a message holds, by its texts, one pair alone too: for whoever weighs several messages together (passages.ts). */
export function holdsParts(parts: readonly Part[]): (texts: ReadonlyArray<string | null>) => Part[] {
  const held = partsIn(parts);
  return (texts) => held(smallOf(texts));
}
function partsIn(parts: readonly Part[]): (small: readonly string[]) => Part[] {
  const words = parts.map((part) => (part.whole ? finder(part.text) : null));
  // The pairs, by the sign they begin with: there are dozens of a long query, and one way through a text finds them all. (Of Han and kana, so there when its signs are: `finder`.)
  const pairs = new Map<number, Array<{ i: number; looked: string }>>();
  for (const [i, { text, whole }] of parts.entries()) {
    const looked = lower(text);
    if (!whole) pairs.set(looked.charCodeAt(0), [...(pairs.get(looked.charCodeAt(0)) ?? []), { i, looked }]);
  }
  return (small) => {
    const there = words.map((at) => at !== null && small.some((text) => at(text) >= 0));
    if (pairs.size > 0) {
      for (const text of small) {
        for (let k = 0; k < text.length; k++) {
          const begun = pairs.get(text.charCodeAt(k));
          if (begun !== undefined) for (const { i, looked } of begun) if (text.startsWith(looked, k)) there[i] = true;
        }
      }
    }
    return parts.filter((_, i) => there[i]);
  };
}

/** What a message that does not hold `term` as it is written holds of it, by its texts: every word (`holdsWords`, those of one sign too), or parts enough (`holdsSome`); null: neither. */
export function holdsNear(term: string): (texts: ReadonlyArray<string | null>) => Near | null {
  const [every, some] = [everyIn(term), someIn(partsOf(term))];
  return (texts) => {
    const small = smallOf(texts);
    const parts = some(small);
    return every(small) ? { parts, every: true } : parts.length > 0 ? { parts } : null;
  };
}

/** The words an excerpt of such a message is cut around (excerpt.ts `thickest`), the likeliest to be the matter first (`ranking` puts the rarest part first). */
export const wordsNear = (term: string, near: Near): string[] => [...new Set([...near.parts.map((part) => part.text), ...(near.every ? wordsOf(term) : [])])];

/** Largest first, equal ones left as they stand. */
const most = (a: number, b: number): number => (a === b ? 0 : a < b ? 1 : -1);

/**
 * The order of `found`, the likeliest first, for them and for what is left of them: before all one that holds every word; else a part counts
 * the more the fewer of `found` hold it, and nothing when all do (the words of the question itself), and a message is worth the sum over
 * the parts it holds. Of equal ones the first given stays first. Each with its parts the rarest first. `alike`: how many of them, from the
 * first on, are worth as much as the first.
 */
export function ranking(found: readonly Near[]): <T extends Near>(list: readonly T[]) => { ordered: T[]; alike: number } {
  const holding = new Map<string, number>();
  for (const { parts } of found) for (const { text } of parts) holding.set(text, (holding.get(text) ?? 0) + 1);
  const rare = ({ text }: Part): number => holding.get(text) ?? 1;
  // (Rounded: the same numbers added in another order are the same sum.)
  const worth = (m: Near): number => (m.every ? Infinity : Math.round(m.parts.reduce((sum, part) => sum + Math.log(found.length / rare(part)), 0) * 1e9));
  return (list) => {
    const by = list.map((m) => ({ m, worth: worth(m) })).sort((a, b) => most(a.worth, b.worth));
    return {
      ordered: by.map(({ m }) => ({ ...m, parts: [...m.parts].sort((a, b) => rare(a) - rare(b)) })),
      alike: by.filter((x) => x.worth === by[0]!.worth).length,
    };
  };
}
/** `found` (newest first) in its own order (`ranking`). */
export const bestFirst = <T extends Near>(found: readonly T[]): T[] => ranking(found)(found).ordered;

/**
 * The first `n` of `list`, whose first `alike` match equally well, the newest first: when those alone are more than `n`, the last place is
 * the oldest one's. Who said something first, and when, is asked as often as what was said last, and stands behind everything since.
 */
export const withOldest = <T>(list: readonly T[], n: number, alike: number): T[] => (alike <= n || n < 2 ? list.slice(0, n) : [...list.slice(0, n - 1), list[alike - 1]!]);

/** The ids of the files whose name holds `term` as it is written or any of `words`: the one that holds it first, then those that hold most of the words, equal ones in the sender's order. */
export function filesHolding(files: ReadonlyArray<{ id: string; name: string }>, term: string, words: readonly string[]): string[] {
  const [as, looked] = [holds(term), words.map(finder)];
  return files
    .map(({ id, name }) => ({ id, held: as(name) ? Infinity : looked.filter((at) => at(lower(name)) >= 0).length }))
    .filter(({ held }) => held > 0)
    .sort((a, b) => most(a.held, b.held))
    .map(({ id }) => id);
}

/** The names of message `m`'s files (`message_file_names`, migration 081: joined by U+001F, which no name and no term holds). */
const FILE_NAMES = "case when m.body ?| array['attachment', 'attachments'] then message_file_names(m.body) end";

/** What a message says: its text, or the words it forwards (messages/forwarded.ts), which are other people's. */
const SAID = `case when m.kind = 'forward' then ${forwardedTextSql("m")} else m.body ->> 'text' end`;

/** What is looked at of a message: what it says (`SAID`: captions included), its files' names, and what a question with buttons or a tap says (`cardJoin`). */
interface Words {
  said: string | null;
  files: string | null;
  card: string | null;
}
const textsOf = (w: Words): Array<string | null> => [w.said, w.files, w.card];
const anyOf = (matches: (text: string | null) => boolean) => (w: Words): boolean => textsOf(w).some(matches);

/** What any search may find: never a system notice, nor a message that was taken back or removed; a tap only where what it says is looked at. */
const findable = (cards: boolean): string => `m.removed_at is null and m.kind in ('text', 'file', 'forward'${cards ? ", 'tap'" : ""})`;

const PICKED = "question.body->'card'->'options'->>(m.body->>'option')::int";
const CARD_WORDS = `case when m.kind='tap' then '${cardText("")}' || (${PICKED})
                     else concat_ws(' ', question.body->'card'->>'question',
                                    (select string_agg(o, ' ' order by n) from jsonb_array_elements_text(question.body->'card'->'options') with ordinality as co (o, n))) end`;
/**
 * What a question with buttons and a tap on one say, read from the question. A tap after a new member joined cannot reveal an earlier
 * question, even when the tap itself is visible. `also`: a further condition. (Only the bodies of these two have the key `card`.) `words`:
 * what is read of them, when it is not what a search looks at.
 */
const cardJoin = (also = "", words = CARD_WORDS) => `
       left join lateral (
         select ${words} as words
           from message_cards mc join messages question on question.id=mc.message_id
          where m.body ? 'card' and question.conversation_id=m.conversation_id and question.seq > ${visibleAfterSql("vis")}
            and (mc.message_id=m.id or mc.answer_id=m.id)${also}
       ) choice on true`;

/** created_at at microsecond precision (`Place.createdAt`). */
const CREATED_AT_TEXT = `to_char(m.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/**
 * Which messages a search looks at and which of them it may find: parts of its two statements, the one that reads a batch and the one that
 * reads what was found, so that both hold to the same limits. `m` is the message, `vis` the reader's membership (VISIBLE_JOIN: a current
 * member, and nothing from before their joining or that they cleared).
 */
interface Range {
  /** The reader first. */
  values: unknown[];
  /** `with …`, or nothing. */
  first: string;
  /** What `may` needs beside `m`. */
  joined: string;
  /** What the index tells by itself: a message outside is not looked at, and no search says that it came as far as that one. */
  within: string;
  /** Whether a message may be found. One that may not is passed over, and its words are not read. */
  may: string;
  /** Whether words are looked at. Where not, whatever may be found is found, and the words of a batch stay locked. */
  words: boolean;
  /** `cardJoin`, or nothing. */
  cards: string;
  /** An Agent's: the condition `cards` was made with; absent where no card is read. */
  cardsAlso?: string;
}

/**
 * One batch: the next few messages of each chat asked, newest first, with the words of those that may be found. (`may` stands behind the
 * table's name: a server that lists what it runs shows the first kilobyte of a statement.)
 */
async function readBatch(deps: SearchDeps, r: Range, bySeq: boolean, asks: Ask[]): Promise<Array<Place & Words & { may: boolean }>> {
  const n = r.values.length;
  const opened = r.words ? "m.may" : "false";
  const { rows } = await inSearchBudget(deps.db, deps.config.searchStatementTimeoutMs, (t) =>
    t.query<Omit<Place, "seq"> & Words & { seq: string; may: boolean }>(
      `${r.first}select m.conversation_id as "conversationId", m.seq::text as seq, ${CREATED_AT_TEXT} as "createdAt", m.may,
              case when ${opened} then ${SAID} end as said, case when ${opened} then ${FILE_NAMES} end as files, case when ${opened} then m.words end as card
         from unnest($${n + 1}::uuid[], $${n + 2}::timestamptz[], $${n + 3}::bigint[], $${n + 4}::int[]) as chat (id, at, seq, few)
         join memberships me on me.conversation_id = chat.id and me.principal_id = $1 and me.left_seq is null
        cross join lateral (
          select m.*, found.may, ${r.cards === "" ? "null::text" : "choice.words"} as words
            from messages m ${VISIBLE_IN_ORDER_JOIN}${r.joined}${r.cards}
           cross join lateral (select (${r.may}) as may) found
           where m.conversation_id = chat.id and ${bySeq ? "m.seq < chat.seq" : "(m.created_at, m.seq) < (chat.at, chat.seq)"}${r.within}
           order by ${bySeq ? "m.seq desc" : "m.created_at desc, m.seq desc"}
           limit chat.few
        ) m`,
      [...r.values, asks.map((a) => a.id), asks.map((a) => a.at), asks.map((a) => a.seq), asks.map((a) => a.rows)],
    ),
  );
  return rows.map((row) => ({ ...row, seq: Number(row.seq) }));
}

/** Goes back through `chats` as `r` says, for the messages that may be found and that `hit` knows by their words; `near`: and on the same way for those that hold parts of them. */
const look = (
  deps: SearchDeps,
  r: Range,
  hit: (w: Words) => boolean,
  { near, ...o }: { chats: readonly string[]; from: Place | null; bySeq?: boolean; limit: number; oldest?: boolean; brief?: boolean; near?: (w: Words) => Near | null },
): Promise<Walked> =>
  walk(deps.searches, {
    ...o,
    who: r.values[0] as string,
    read: async (asks) =>
      (await readBatch(deps, r, o.bySeq === true, asks)).map(({ conversationId, seq, createdAt, may, ...words }) => {
        const looked = { conversationId, seq, createdAt, hit: may && hit(words) };
        return near && may && !looked.hit ? { ...looked, ...near(words) } : looked;
      }),
    ...(deps.signal ? { signal: deps.signal } : {}),
  });

/** What was found, read again to be shown: a message that has changed since it was looked at has its words looked at once more. */
const FOUND_WORDS = (r: Range): string => `${SAID} as said, ${FILE_NAMES} as files, ${r.cards === "" ? "null::text" : "choice.words"} as card`;

// ───────── a person's search, in one chat and in all

export interface SearchOptions {
  q: string;
  limit: number;
}

/** How far a search came. */
interface Reached<Before> {
  /** Pass as `before` to go on behind the last message looked at; null when it was looked at to the beginning. */
  nextBefore: Before | null;
  /** When that message was sent (ISO): what is older has not been looked at. Null with `nextBefore`. */
  lookedTo: string | null;
}

export interface SearchPage<Before> extends Reached<Before> {
  /** Newest first. */
  messages: WireMessage[];
  /** Everyone the hits name (authors, visible quotes), by id. */
  principals: Record<string, SyncPrincipal>;
}

/** What a message can be looked for as in one chat. `file`: any that is not shown as a picture, a sound and a video too. */
export const FOUND_AS = ["picture", "file", "link"] as const;
/** What a message must be, besides holding the words. */
export interface Narrowed {
  /** `link`: a web address is written in it, which only its words tell (`searchConversation`). */
  kind?: (typeof FOUND_AS)[number];
  /** The id of whoever sent it: of a forward its forwarder, not whose words they are. */
  from?: string;
}

/** What a record holds (合并转发) does not lie in the chat: only its words are found. */
const NO_RECORD = "(m.body #> '{forwarded,record}') is distinct from 'true'::jsonb";
/** (By `attachmentsSql`'s rule, so none that an operator took out.) */
const holdsFile = (inline: boolean): string => `${attachmentsSql("m")} @> '[{"inline": ${inline}}]'::jsonb`;

/**
 * What a person may find, in one chat and in all alike: text and file messages and forwards, and where buttons are shown what those say;
 * each only as long as there is anything of it to see (an operator may have taken its one file out; a tap says nothing to whoever may not
 * read its question). Words that are locked are no white space, and white space is never locked (words/lock.ts).
 */
function personRange(readerId: string, config: ReadConfig, { kind, from }: Narrowed = {}): Range {
  const cards = config.chatChoices === "on";
  const values: unknown[] = [readerId];
  const may = [findable(cards)];
  if (from !== undefined) may.push(`m.sender_id = $${values.push(from)}::uuid`);
  if (kind !== undefined) may.push(NO_RECORD);
  if (kind === "picture" || kind === "file") may.push(holdsFile(kind === "picture"));
  else may.push(`(${SAID} ~ '[^ \\t\\r\\n]' or ${attachmentsSql("m")} <> '[]'::jsonb${cards ? " or choice.words is not null" : ""})`);
  return { values, first: "", joined: "", within: "", may: may.join(" and "), words: true, cards: cards ? cardJoin() : "" };
}

const reached = <Before>(next: Place | null, before: (place: Place) => Before): Reached<Before> => ({
  nextBefore: next && before(next),
  // (To the millisecond, as every time the client is given.)
  lookedTo: next && `${next.createdAt.slice(0, 23)}Z`,
});

/**
 * Hits in one conversation, newest first, behind number `before`: the messages that hold the words, where any are given, and are what
 * `kind` and `from` say. Null when the reader is not currently in it (never, left, removed, no such conversation). What was found is read
 * again under VISIBLE_JOIN, and rendering re-checks visibility per reader, so quotes of messages they cannot see stay hidden. `links`:
 * with `kind` `link`, the first address of each hit as it is written, by its number.
 */
export async function searchConversation(
  deps: SearchDeps,
  readerId: string,
  conversationId: string,
  { q: term, kind, from: sender, before, limit }: Partial<SearchOptions> & Narrowed & { before?: number; limit: number },
  config: ReadConfig,
): Promise<(SearchPage<number> & { links?: Record<string, string> }) | null> {
  const link = kind === "link" ? ({ said }: Words): string | null => (said === null ? null : firstAddress(said)) : null;
  const r = { ...personRange(readerId, config, { kind, from: sender }), words: term !== undefined || link !== null };
  const held = term === undefined ? () => true : anyOf(holds(term));
  const hit = (w: Words): boolean => held(w) && (link === null || link(w) !== null);
  const from = before === undefined ? null : { createdAt: "infinity", conversationId, seq: before };
  const { hits, next } = await look(deps, r, hit, { chats: [conversationId], from, bySeq: true, limit, brief: from === null });
  const n = r.values.length;
  return inSearchBudget(deps.db, deps.config.searchStatementTimeoutMs, async (t) => {
    const { rows } = await t.query<(MessageRow & Words) | { [K in keyof MessageRow]: null }>(
      `select ${MESSAGE_COLUMNS}, m.said, m.files, m.card
         from memberships me
         left join lateral (
           select m.*, ${FOUND_WORDS(r)} from messages m ${VISIBLE_JOIN}${r.cards}
            where m.conversation_id = me.conversation_id and m.seq = any($${n + 2}::bigint[]) and ${r.may}
         ) m on true
        where me.conversation_id = $${n + 1} and me.principal_id = $1 and me.left_seq is null
        order by m.seq desc`,
      [...r.values, conversationId, hits.map((h) => h.seq)],
    );
    if (rows.length === 0) return null; // not a current member
    const found = rows.filter((row): row is MessageRow & Words => row.id !== null && hit(row as MessageRow & Words));
    const messages = await toWireFor(t, readerId, found.map(toStored), config);
    return {
      messages, ...reached(next, (place) => place.seq), principals: await principalsOf(t, messages, { id: readerId, config }),
      ...(link === null ? {} : { links: Object.fromEntries(found.map((row) => [row.seq, link(row)!])) }),
    };
  });
}

/** A day of a chat, and the message its calendar opens it at. */
export interface ChatDay {
  day: string;
  seq: number;
}

/**
 * The days of `month` (`YYYY-MM`) in `zone` on which the reader could find a message (`personRange`), each with the first of them, and the
 * month of the first such message of the whole chat. Null when the reader is not currently in it. One look a day into `messages_by_time`:
 * a day's bounds are worked out here, for only its two midnights say how long it is.
 */
export async function chatDays(
  deps: Pick<SearchDeps, "db" | "config">,
  readerId: string,
  conversationId: string,
  { month, zone }: { month: string; zone: string },
  config: ReadConfig,
): Promise<{ days: ChatDay[]; first: string | null } | null> {
  const r = personRange(readerId, config);
  const n = r.values.length;
  const dates: string[] = [];
  for (let day = `${month}-01`; day.startsWith(month); day = addDays(day, 1)) dates.push(day);
  const midnights = [addDays(dates[0]!, -1), ...dates].map((day) => midnightAfter(day, zone));
  return inSearchBudget(deps.db, deps.config.searchStatementTimeoutMs, async (t) => {
    const member = await t.query<{ after: string; first: Date | null }>(
      `select ${visibleAfterSql("me")}::text as after, (select m.created_at from messages m ${VISIBLE_IN_ORDER_JOIN}${r.cards}
                where m.conversation_id = me.conversation_id and ${r.may}
                order by m.seq limit 1) as first
         from memberships me
        where me.conversation_id = $${n + 1} and me.principal_id = $1 and me.left_seq is null`,
      [...r.values, conversationId],
    );
    if (member.rows.length === 0) return null;
    const { rows } = await t.query<{ n: string; seq: string }>(
      `select day.n::text as n, m.seq::text as seq
         from unnest($${n + 2}::timestamptz[], $${n + 3}::timestamptz[]) with ordinality as day (starts, ends, n)
        cross join lateral (
          select m.seq from messages m ${VISIBLE_JOIN}${r.cards}
           where m.conversation_id = $${n + 1} and m.seq > $${n + 4} and m.created_at >= day.starts and m.created_at < day.ends and ${r.may}
           order by m.created_at, m.seq
           limit 1
        ) m
        order by day.n`,
      [...r.values, conversationId, midnights.slice(0, -1), midnights.slice(1), member.rows[0]!.after],
    );
    const first = member.rows[0]!.first;
    return { days: rows.map((row) => ({ day: dates[Number(row.n) - 1]!, seq: Number(row.seq) })), first: first && siteDay(first, zone).slice(0, 7) };
  });
}

/**
 * Hits across every conversation the reader is currently in, newest first (by when they were sent; ties: conversation id, then number, both
 * descending). A cursor can only ever narrow what a reader sees, never widen it: VISIBLE_JOIN is in every statement.
 */
export async function searchAll(
  deps: SearchDeps,
  readerId: string,
  { q: term, before, limit }: SearchOptions & { before?: Place },
  config: ReadConfig,
): Promise<SearchPage<string>> {
  const r = personRange(readerId, config);
  const hit = anyOf(holds(term));
  const chats = await deps.db.query<{ id: string }>("select conversation_id as id from memberships where principal_id = $1 and left_seq is null", [readerId]);
  const { hits, next } = await look(deps, r, hit, { chats: chats.rows.map((c) => c.id), from: before ?? null, limit, brief: before === undefined });
  return inSearchBudget(deps.db, deps.config.searchStatementTimeoutMs, async (t) => {
    const { rows } = await t.query<MessageRow & Words>(
      `select ${MESSAGE_COLUMNS}, ${FOUND_WORDS(r)}
         from unnest($2::uuid[], $3::bigint[]) as hit (id, seq) join messages m on m.conversation_id = hit.id and m.seq = hit.seq ${VISIBLE_JOIN}${r.cards}
        where ${r.may}
        order by m.created_at desc, m.conversation_id desc, m.seq desc`,
      [readerId, hits.map((h) => h.conversationId), hits.map((h) => h.seq)],
    );
    const messages = await toWireFor(t, readerId, rows.filter(hit).map(toStored), config);
    return { messages, ...reached(next, encodeSearchCursor), principals: await principalsOf(t, messages, { id: readerId, config }) };
  });
}

const CURSOR_SHAPE =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z)\|([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\|([1-9][0-9]{0,15})$/;
const CURSOR_TEXT = /^[A-Za-z0-9_-]{1,200}$/;

/** Opaque to clients: base64url of `createdAt|conversationId|seq`. Names a place, not a counter. */
export function encodeSearchCursor(c: Place): string {
  return Buffer.from(`${c.createdAt}|${c.conversationId}|${c.seq}`, "utf8").toString("base64url");
}

/** Strict: null for anything this module could not have minted (including non-canonical spellings). */
export function decodeSearchCursor(text: string): Place | null {
  if (!CURSOR_TEXT.test(text)) return null;
  const m = CURSOR_SHAPE.exec(Buffer.from(text, "base64url").toString("utf8"));
  if (!m) return null;
  const c: Place = { createdAt: m[1]!, conversationId: m[2]!, seq: Number(m[3]) };
  if (!Number.isSafeInteger(c.seq) || encodeSearchCursor(c) !== text) return null;
  // A real calendar date Postgres can hold (a Date round trip of the millisecond part rejects 02-31 etc.).
  const ms = c.createdAt.slice(0, 23) + "Z";
  const d = new Date(ms);
  if (Number.isNaN(d.getTime()) || d.toISOString() !== ms || d.getUTCFullYear() < 1970) return null;
  return c;
}

// ───────── an Agent's search (agents/tools/search.ts)

/** What `searchRows` looks through: the conversations, the words and the filters, and in a group reply its window. */
export interface SearchRowsOptions {
  /** The conversations searched, and no other: the reader must also see each message (VISIBLE_JOIN). */
  conversationIds: readonly string[];
  /** The words, matched as the routes match them (`holds`: a part of the text or of a file's name, any case). */
  term: string;
  /** Only the sender this names (`senderNamed`); null: anyone. */
  from: string | null;
  /** `from` is a full handle, and only that account is meant, never anybody called so. Absent or false: as `senderNamed` says. */
  fromAccount?: boolean;
  /** Only messages sent before the start of this day (`YYYY-MM-DD`), or after its end, in `timeZone`; null: no bound. */
  before: string | null;
  after: string | null;
  timeZone: string;
  /**
   * In `conversationId` only what a group reply may be shown (agents/context.ts `askerLine`): messages after `after` and
   * at most `upTo` (what the reply had heard when it began). (The calls it answers, which it is shown whatever their seq,
   * are never found: `answering`.) Null: the whole of every conversation searched.
   */
  window: { conversationId: string; after: number; upTo: number } | null;
  /**
   * Besides the reader, only what this principal can read now too (a current member, the message after their joining:
   * the visibility rule with them as reader) — the owner shown what an Agent found elsewhere (agents/tools/elsewhere.ts).
   * Absent or null: the reader alone decides.
   */
  alsoVisibleTo?: string | null;
  /**
   * A reply's own search (agents/tools/search.ts): never the messages reply run `runId` answers in `conversationId`, which
   * its model is shown already (item E: a question would otherwise match itself, and nothing would ever be "not found"
   * there). In a group: the calls it answers (`call_seqs`; its `covers_seq` when not known) and the latest it covers
   * (`covers_seq`) — other people's messages between them stay findable. In its Agent's own conversation, by position:
   * the owner's messages its call shows — after what the Agent's last posted reply there covered (its posting run's
   * `covers_seq`) and from where its call's context begins (`shownFrom`, context.ts `BuiltContext.shownFrom`; null: no
   * such bound), up to what this run covers: a question re-asked after a failure nobody retried, what was written while
   * the Agent was paused or had no model or was not named, a later reply's turn. What its context does not show — past the
   * budget, folded into the rolling summary, before a new topic — stays findable. The bound is read once per statement
   * (a materialized CTE, whatever the number of messages) in this same statement, so `limit` (and the paging flag made
   * of it) counts what is left. Absent or null: nothing is left out.
   */
  answering?: { runId: string; conversationId: string; shownFrom: number | null } | null;
  /** Errands: never a message that is a report (`body.report`, messages/model.ts `notReport`). Absent or false: reports are found as any message. */
  withoutReports?: boolean;
  /**
   * An errand to a person (the integrated fix round, G; P3 fix round 1, A's rule): never a message of a person thread (`errand_reply_of` set:
   * an open or closed card's opening, P's tagged replies, X's posts and supplements there, A's words there). Absent or false: found as any.
   */
  withoutThreads?: boolean;
  /** Errands: only messages this principal sent (`messages.sender_id`). Absent: any sender (as `from` says). */
  sentBy?: string;
  /**
   * Errands (`search_own_words`): never a message said at the desk (`body.desk`, messages/model.ts `notDesk`; docs/design/2026-12-12-dsh-
   * native-session.md, ruling 2). Absent or false: found as any.
   */
  withoutDesk?: boolean;
  /**
   * Only text messages, so `limit` counts what is left: never a file message's caption or a file's name (`search_own_words`, design
   * 2026-12-01 §3) and never a forward's words, which are not its sender's. Absent or false: text and file messages and forwards.
   */
  textOnly?: boolean;
  /** Never a forward (`found_elsewhere`): what is found is told to others as its sender's words. Absent or false: found, and marked (`SearchRow.kind`). */
  withoutForwards?: boolean;
  /** Also what a question with buttons and a tap on one say, in the conversation of `window` and after its line. */
  choices?: boolean;
  /** A further look at the text of a message that holds the words: one it refuses is no hit (`search_own_words`: only quoted). */
  accepts?: (text: string) => boolean;
  /** When no message holds the words as they are written: those that hold every one of them apart, then those that hold parts (`holdsNear`), the likeliest first (`ranking`). */
  parts?: boolean;
  /** A message holds the words when it holds every one of them, in any order (`holdsWords`): a lookup elsewhere, which has nobody to say "perhaps" to. */
  everyWord?: boolean;
  limit: number;
  /** When more than `limit` match equally well, the last of them is the oldest (`withOldest`): it looks back to the beginning, as long as a search may. */
  oldest?: boolean;
}

/** A message `searchRows` found: what a result is made of. Its text and its files' names only — never anything else of its body. */
export interface SearchRow {
  conversation_id: string;
  seq: string;
  created_at: Date;
  sender_id: string;
  /** `text`, `file` or `forward`, and with `choices` also `tap` (`findable`). */
  kind: "text" | "file" | "forward" | "tap";
  /** What it says; with `choices` also what its buttons or its tap say. Of a `forward` these are NOT its sender's words. */
  text: string | null;
  /**
   * A message's files, in the sender's order (`attachmentsSql`: an album's every file, a one-file message's one, only well-formed
   * ones) — the very files whose names are searched: so also an Agent's reply that carries a picture (pictures in chat: a text
   * message's `attachment`, IMG-17a), never a result found by a file's name that shows neither text nor file; `[]` for a text message
   * with none.
   */
  attachments: Array<{ id: string; name: string }>;
  /**
   * What of it the search matched: whether its text did, and the ids of the files whose own name did, those that hold most of the words
   * first (`filesHolding`). Said here so that nobody decides it again by another rule (agents/tools/elsewhere.ts `refOf`).
   */
  text_matched: boolean;
  matched_files: string[];
  /** Only of a message that does not hold the words as they are written (`SearchRowsOptions.parts`): what it holds of them, the rarest part first (`wordsNear`). */
  around?: string[];
  /** What was said before it and after it, the nearest first, where that was asked for and may be read (`withBeside`). */
  before?: Beside[];
  after?: Beside[];
  sender_name: string;
  /** As everyone is shown it (`handleOf`: an Agent's is `owner.name`). */
  sender_handle: string;
  sender_kind: "human" | "agent";
  /** The conversation's title (a group's; null when it has none). */
  title: string | null;
  conversation_type: string;
}

/** What `searchRows` found, newest first (with `around`, the likeliest first), and how far it looked: `lookedTo` is when the last message it looked at was sent, null when it looked to the beginning (or, without `oldest`, when `limit` are here). */
export interface FoundRows {
  rows: SearchRow[];
  lookedTo: Date | null;
  /** How many of `rows`, from the first on, match as well as the first does. */
  alike: number;
  /** More messages hold parts of the words than are here (with `oldest`: or the words themselves), however many of those here were gone when they were read again. */
  omitted?: true;
}

/** A message near one that was found, in the same chat (`withBeside`). */
export interface Beside {
  /** How many places from the one found, system lines not counted: 1 is right beside it. */
  away: number;
  seq: string;
  sender_id: string;
  sender_name: string;
  sender_handle: string;
  sender_kind: "human" | "agent";
  /** As a found message's: of a `forward`, not its sender's words. */
  kind: SearchRow["kind"];
  text: string | null;
  /** Of a question with buttons, or a tap on one: what was asked, and what was picked (null: nothing yet, as far as may be read). */
  card: { question: string; picked: string | null } | null;
  /** Its files' names, in the sender's order. */
  files: string[];
}

/** SQL, inside `senderNamed`: whether principal `p` (an alias) is a current member of conversation `c` that is no deleted Agent. */
const memberNow = (p: string, c: string): string =>
  `exists (select 1 from memberships fm where fm.conversation_id = ${c} and fm.principal_id = ${p}.id and fm.left_seq is null)
   and not exists (select 1 from agents fd where fd.principal_id = ${p}.id and fd.deleted_at is not null)`;

/**
 * SQL: whether the sender `sp` (a `principals` alias) of message `m` (a `messages` alias) is whom `from` names (a parameter
 * position: the model's `from`, cleaned) — the one rule for an Agent's search and for the hook that looks elsewhere with
 * its filters (final review m-1): a handle as everyone is shown it, any case (`handleOf`: a person's own, an Agent's
 * `owner.name`); a display name, exactly; or an Agent's name part alone where a typed `@name` would call it in the
 * message's conversation (agents/mentions.ts `namedIn`): the Agent is a current member there, and no other current member
 * is named so first — no person by that handle or display name (trimmed, any case), no other Agent by that name part.
 */
export const senderNamed = (sp: string, m: string, from: string): string =>
  `(lower(${handleOf(sp)}) = lower(${from}) or ${sp}.display_name = ${from}
    or (${sp}.kind = 'agent' and lower(${sp}.handle::text) = lower(${from}) and ${memberNow(sp, `${m}.conversation_id`)}
        and not exists (select 1 from memberships fo join principals fp on fp.id = fo.principal_id
                         where fo.conversation_id = ${m}.conversation_id and fo.left_seq is null and fp.id <> ${sp}.id
                           and case when fp.kind = 'human' then lower(fp.handle::text) = lower(${from}) or lower(btrim(fp.display_name)) = lower(${from})
                                    else lower(fp.handle::text) = lower(${from}) and not exists (select 1 from agents fx where fx.principal_id = fp.id and fx.deleted_at is not null) end)))`;

/** Whether `handle` (any case) is the full handle of somebody who is or was in one of `conversationIds`. */
export async function isAccountIn(q: Queryable, conversationIds: readonly string[], handle: string): Promise<boolean> {
  const { rowCount } = await q.query(
    `select 1 from memberships m join principals p on p.id = m.principal_id
      where m.conversation_id = any($1::uuid[]) and lower(${handleOf("p")}) = lower($2) limit 1`, [conversationIds, handle],
  );
  return rowCount !== 0;
}

/**
 * SQL: what reply run `run` answers in its conversation, read once a statement: what it covers and the calls it answers, and in its Agent's
 * own conversation (`above`, else null) the place after which the owner's messages are shown to it — the later of what the Agent's latest
 * posted reply there covered (an acknowledgement is no reply; the latest by seq, so the walk stops at the first) and the place before where
 * its call's context begins (`shownFrom`).
 */
const answeringSql = (run: string, conversation: string, shownFrom: string): string => `with answering as materialized (
       select ar.agent_id, ar.covers_seq, coalesce(ar.call_seqs, array[ar.covers_seq]) as calls,
              case when exists (select 1 from agent_conversations ac where ac.conversation_id = ar.conversation_id and ac.agent_id = ar.agent_id)
                   then greatest(coalesce((select pr.covers_seq
                                             from messages pm
                                             join agent_runs pr on ${postingRun("pm", "pr")}
                                            where pm.conversation_id = ar.conversation_id and pm.sender_id = ar.agent_id
                                              and pm.client_txn not like 'ack:%' and pr.id <> ar.id
                                            order by pm.seq desc
                                            limit 1), 0),
                                 ${shownFrom}::bigint - 1)
              end as above
         from agent_runs ar
        where ar.id = ${run}::uuid and ar.conversation_id = ${conversation}::uuid
     )
     `;

/** What an Agent's search looks at and may find: the filters and the window of `o`, beside VISIBLE_JOIN. */
function agentRange(readerId: string, o: SearchRowsOptions): Range {
  const values: unknown[] = [readerId];
  const given = (value: unknown): string => `$${values.push(value)}`;
  let within = "";
  // The days' ends are worked out here: a zone's name is Node's (accounts/zone.ts), which may be an old one that Postgres does not know (Asia/Calcutta).
  if (o.before !== null) within += `\n        and m.created_at < ${given(midnightAfter(addDays(o.before, -1), o.timeZone))}::timestamptz`;
  if (o.after !== null) within += `\n        and m.created_at >= ${given(midnightAfter(o.after, o.timeZone))}::timestamptz`;
  const window = o.window && { id: `${given(o.window.conversationId)}::uuid`, after: `${given(o.window.after)}::bigint`, upTo: `${given(o.window.upTo)}::bigint` };
  if (window) within += `\n        and (m.conversation_id <> ${window.id} or (m.seq > ${window.after} and m.seq <= ${window.upTo}))`;

  const may = [findable(!!o.choices), "(m.body -> 'fixed') is distinct from 'true'::jsonb"];
  if (o.from !== null) may.push(o.fromAccount ? `lower(${handleOf("sp")}) = lower(${given(o.from)}::text)` : senderNamed("sp", "m", `${given(o.from)}::text`));
  if (o.alsoVisibleTo) {
    may.push(`exists (select 1 from memberships ms
                       where ms.conversation_id = m.conversation_id and ms.principal_id = ${given(o.alsoVisibleTo)}::uuid
                         and ms.left_seq is null and ${visibleAfterSql("ms")} < m.seq)`);
  }
  let first = "";
  if (o.answering) {
    const conversation = given(o.answering.conversationId);
    first = answeringSql(given(o.answering.runId), conversation, given(o.answering.shownFrom));
    may.push(`(m.conversation_id <> ${conversation}::uuid
             or not exists (select 1 from answering a
                             where m.seq = a.covers_seq
                                -- a group: the calls it answers; its own conversation: by position alone (a call there
                                -- that its context no longer shows stays findable)
                                or (a.above is null and m.seq = any(a.calls))
                                or (a.above is not null and m.sender_id <> a.agent_id and m.seq > a.above and m.seq <= a.covers_seq)))`);
  }
  if (o.withoutReports) may.push(notReport("m"));
  if (o.withoutThreads) may.push("m.errand_reply_of is null");
  if (o.sentBy !== undefined) may.push(`m.sender_id = ${given(o.sentBy)}::uuid`);
  if (o.textOnly) may.push("m.kind = 'text'");
  if (o.withoutForwards) may.push("m.kind <> 'forward'");
  if (o.withoutDesk) may.push(notDesk("m"));
  const cardsAlso = o.choices && window ? ` and m.conversation_id=${window.id} and question.seq > ${window.after}` : undefined;
  return {
    values,
    first,
    joined: " join principals sp on sp.id = m.sender_id",
    within,
    may: may.join("\n        and "),
    words: true,
    ...(cardsAlso === undefined ? { cards: "" } : { cards: cardJoin(cardsAlso), cardsAlso }),
  };
}

/**
 * The messages that match among `conversationIds` (and only those) as `readerId` sees them now (VISIBLE_JOIN: current members only,
 * nothing from before they joined), text and file messages and forwards but the fixed greeting, by the filters and the window, the newest first (by
 * when they were sent), at most `limit`; and how far it looked. With `parts`, when there are none, those that
 * hold parts of the words, found on the same way back, the likeliest first. With `oldest`, the last place is the oldest's of more than `limit` that match equally well. Rows, not wire messages: what an Agent's search tool turns into its results.
 */
export async function searchRows(deps: SearchDeps, readerId: string, o: SearchRowsOptions): Promise<FoundRows> {
  const r = agentRange(readerId, o);
  const matches = holds(o.term);
  const every = holdsWords(o.term);
  const accepted = (w: Words): boolean => o.accepts === undefined || o.accepts(w.said ?? "");
  const hit = (w: Words): boolean => (o.everyWord ? every(textsOf(w)) : anyOf(matches)(w)) && accepted(w);
  const some = holdsNear(o.term);
  const near = (w: Words): Near | null => (accepted(w) ? some(textsOf(w)) : null);
  // (With `oldest` one to spare: one of them may be gone when it is read again.)
  const take = o.limit + Number(o.oldest === true);
  const { hits, oldest, near: held = [], next } = await look(deps, r, hit, { chats: o.conversationIds, from: null, limit: take, ...(o.oldest ? { oldest: true } : {}), ...(o.parts ? { near } : {}) });
  const rank = ranking(held);
  const { ordered, alike } = rank(held);
  const best = ordered.slice(0, take);
  if (o.oldest && alike > take) best.push(ordered[alike - 1]!);
  const found: Place[] = best.length > 0 ? best : oldest ? [...hits, oldest] : hits;
  // (Asked of what is handed over: one that was found and is gone when it is read again leaves fewer than `limit`, and older ones unread.
  // Of parts there are never enough: the words themselves may lie further back.)
  const lookedTo = (n: number): Date | null => (next !== null && (o.oldest || best.length > 0 || n < o.limit) ? new Date(next.createdAt) : null);
  if (found.length === 0) return { rows: [], lookedTo: lookedTo(0), alike: 0 };
  const n = r.values.length;
  const { rows } = await inSearchBudget(deps.db, deps.config.searchStatementTimeoutMs, (t) =>
    t.query<Omit<SearchRow, "text" | "text_matched" | "matched_files"> & Words>(
      `${r.first}select m.conversation_id, m.seq::text as seq, m.created_at, m.sender_id, m.kind, ${FOUND_WORDS(r)},
            (select coalesce(jsonb_agg(jsonb_build_object('id', f ->> 'id', 'name', f ->> 'name') order by o), '[]'::jsonb)
               from jsonb_array_elements(${attachmentsSql("m")}) with ordinality as af (f, o)) as attachments,
            sp.display_name as sender_name, ${handleOf("sp")} as sender_handle, sp.kind as sender_kind,
            c.title, c.type as conversation_type
       from unnest($${n + 1}::uuid[], $${n + 2}::bigint[]) as hit (id, seq)
       join messages m on m.conversation_id = hit.id and m.seq = hit.seq ${VISIBLE_JOIN}${r.joined}
       join conversations c on c.id = m.conversation_id${r.cards}
      where ${r.may}${r.within}
      order by m.created_at desc, m.conversation_id desc, m.seq desc`,
      [...r.values, found.map((h) => h.conversationId), found.map((h) => h.seq)],
    ),
  );
  // (Of parts, what each holds of them now, and its place by that: a file may have been taken out of it since it was looked at.)
  const again = rank(best.length > 0 ? rows.flatMap((row) => { const now = near(row); return now ? [{ row, ...now }] : []; }) : []);
  const there: Array<{ row: (typeof rows)[number]; around?: string[] }> =
    best.length > 0 ? again.ordered.map(({ row, ...now }) => ({ row, around: wordsNear(o.term, now) })) : rows.filter(hit).map((row) => ({ row }));
  const equal = best.length > 0 ? again.alike : there.length;
  return {
    rows: (o.oldest ? withOldest(there, o.limit, equal) : there).map(({ row: { said, files: _files, card, ...row }, around }) => {
      const text = card === null ? said : [said, card].filter((part) => part !== null).join(" ");
      return {
        ...row,
        text,
        text_matched: around ? around.some((word) => placeOf(text ?? "", word) >= 0) : o.everyWord ? every([text]) : matches(text),
        matched_files: filesHolding(row.attachments, o.term, around ?? (o.everyWord ? wordsOf(o.term) : [])),
        ...(around ? { around } : {}),
      };
    }),
    lookedTo: lookedTo(there.length),
    alike: Math.min(equal, o.limit),
    ...(held.length > o.limit || (o.oldest && (oldest || there.length > o.limit)) ? { omitted: true as const } : {}),
  };
}

/**
 * `rows` (found by `searchRows` for `readerId` with `o`), each with the `most` messages before it (the oldest of them with `beforeOldest`)
 * and `most` after it in its chat, in ONE statement: the nearest by number that are no system lines. They are held in the statement to exactly what a hit is held to
 * (`agentRange`, VISIBLE_JOIN: membership, the window, what the run answers, reports, threads) but the filters that say what is looked for
 * (`from`, the days). Each is numbered (`away`) before it is known whether it may be read, so one that may not be, or that has no words left
 * (taken back, erased), leaves a gap in the numbers: nothing beyond a gap is given. The answer to a question with buttons (`picked`) is
 * held to the same.
 */
export async function withBeside(deps: SearchDeps, readerId: string, o: SearchRowsOptions, rows: readonly SearchRow[], most: number, beforeOldest = most): Promise<SearchRow[]> {
  if (rows.length === 0) return [];
  // (By when it was sent, as everything here is searched; of two at the very same moment the later in the list is the older.)
  const oldest = rows.reduce((a, b) => (b.created_at <= a.created_at ? b : a));
  const r = agentRange(readerId, { ...o, from: null, before: null, after: null });
  const n = r.values.length;
  const card = `jsonb_build_object('question', question.body->'card'->>'question', 'picked',
                  case when m.kind='tap' then ${PICKED}
                       else (select ${PICKED} from messages m where m.id = mc.answer_id and ${r.may}${r.within}) end)`;
  const { rows: beside } = await inSearchBudget(deps.db, deps.config.searchStatementTimeoutMs, (t) =>
    t.query<Beside & { chat: string; of: string }>(
      `${r.first}select hit.id as chat, hit.seq::text as of, next.away, m.seq::text as seq, m.sender_id, sp.display_name as sender_name, ${handleOf("sp")} as sender_handle,
            sp.kind as sender_kind, m.kind, ${SAID} as text, ${r.cardsAlso === undefined ? "null::jsonb" : "choice.words"} as card,
            (select coalesce(jsonb_agg(f ->> 'name' order by o), '[]'::jsonb) from jsonb_array_elements(${attachmentsSql("m")}) with ordinality as af (f, o)) as files
       from unnest($${n + 1}::uuid[], $${n + 2}::bigint[], $${n + 4}::int[]) as hit (id, seq, before)
      cross join lateral (
         (select b.id, (row_number() over (order by b.seq desc))::int as away from messages b
           where b.conversation_id = hit.id and b.seq < hit.seq and b.kind <> 'system' order by b.seq desc limit hit.before)
         union all
         (select b.id, (row_number() over (order by b.seq))::int as away from messages b
           where b.conversation_id = hit.id and b.seq > hit.seq and b.kind <> 'system' order by b.seq limit $${n + 3}::int)
       ) as next
       join messages m on m.id = next.id ${VISIBLE_JOIN}${r.joined}${r.cardsAlso === undefined ? "" : cardJoin(r.cardsAlso, card)}
      where ${r.may}${r.within}`,
      [...r.values, rows.map((row) => row.conversation_id), rows.map((row) => row.seq), most, rows.map((row) => (row === oldest ? beforeOldest : most))],
    ),
  );
  const said = beside.filter((b) => (b.text ?? "").trim() !== "" || b.card !== null || b.files.length > 0);
  return rows.map((row) => {
    const near = said.filter((b) => b.chat === row.conversation_id && b.of === row.seq).map(({ chat: _chat, of: _of, ...b }) => b).sort((a, b) => a.away - b.away);
    // (Up to the first gap: the k-th there is stands k places away.)
    const unbroken = (side: Beside[]): Beside[] => side.filter((b, k) => b.away === k + 1);
    const [before, after] = [unbroken(near.filter((b) => Number(b.seq) < Number(row.seq))), unbroken(near.filter((b) => Number(b.seq) > Number(row.seq)))];
    return { ...row, ...(before.length > 0 ? { before } : {}), ...(after.length > 0 ? { after } : {}) };
  });
}
