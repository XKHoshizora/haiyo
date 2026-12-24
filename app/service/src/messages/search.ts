import { addDays, midnightAfter } from "../accounts/store.ts";
import type { Config } from "../config.ts";
import { VISIBLE_JOIN } from "../conversations/store.ts";
import type { Db, Queryable, Tx } from "../db.ts";
import { attachmentsSql, MESSAGE_COLUMNS, notDesk, notReport, toStored, type MessageRow, type WireMessage } from "./model.ts";
import { principalsOf, type SyncPrincipal } from "./principals.ts";
import { cardText } from "./choices.ts";
import { postingRun, toWireFor, type ReadConfig } from "./read.ts";
import { handleOf } from "../principals/store.ts";
import { walk, type Ask, type Part, type Place, type Searches, type Walked } from "./walk.ts";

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

/** The words of `term`, as white space parts them. */
export const wordsOf = (term: string): string[] => term.split(/\s+/u).filter((word) => word !== "");

/** Whether a message, by its texts, holds every word of `term`, in any order and in whichever of them. Of a term without white space: whether one holds it. */
export function holdsWords(term: string): (texts: ReadonlyArray<string | null>) => boolean {
  const words = wordsOf(term).map(holds);
  return (texts) => words.every((has) => texts.some(has));
}

/** At most this many parts of a query are looked for. */
const PARTS_MAX = 12;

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
  const looked = parts.map((part) => lower(part.text));
  return (texts) => {
    const read = texts.map((text) => (text === null ? "" : lower(text)));
    const held = parts.filter((_, i) => read.some((text) => text.includes(looked[i]!)));
    return held.length > 1 || held.some((part) => part.whole) ? held : [];
  };
}

/**
 * `found` (newest first), the likeliest first: a part counts the more the fewer of them hold it, and a message is worth the sum over the
 * parts it holds; of equal ones the newest stays first. Each with its parts the rarest first.
 */
export function bestFirst<T extends { parts: readonly Part[] }>(found: readonly T[]): T[] {
  const holding = new Map<string, number>();
  for (const { parts } of found) for (const { text } of parts) holding.set(text, (holding.get(text) ?? 0) + 1);
  // (Rounded: the same numbers added in another order are the same sum.)
  const worth = (m: T): number => Math.round(m.parts.reduce((sum, { text }) => sum + Math.log(1 + found.length / holding.get(text)!), 0) * 1e9);
  return found
    .map((m) => ({ m, worth: worth(m) }))
    .sort((a, b) => b.worth - a.worth)
    .map(({ m }) => ({ ...m, parts: [...m.parts].sort((a, b) => holding.get(a.text)! - holding.get(b.text)!) }));
}

/** The names of message `m`'s files (`message_file_names`, migration 081: joined by U+001F, which no name and no term holds). */
const FILE_NAMES = "case when m.body ?| array['attachment', 'attachments'] then message_file_names(m.body) end";

/** What is looked at of a message: its text (captions included), its files' names, and what a question with buttons or a tap says (`cardJoin`). */
interface Words {
  said: string | null;
  files: string | null;
  card: string | null;
}
const textsOf = (w: Words): Array<string | null> => [w.said, w.files, w.card];
const anyOf = (matches: (text: string | null) => boolean) => (w: Words): boolean => textsOf(w).some(matches);

/** The kinds a search finds: never a system notice; a tap only where what it says is looked at. */
const kinds = (cards: boolean): string => (cards ? "m.kind in ('text', 'file', 'tap')" : "m.kind in ('text', 'file')");

/**
 * What a question with buttons and a tap on one say, read from the question. A tap after a new member joined cannot reveal an earlier
 * question, even when the tap itself is visible. `also`: a further condition. (Only the bodies of these two have the key `card`.)
 */
const cardJoin = (also = "") => `
       left join lateral (
         select case when m.kind='tap' then '${cardText("")}' || (question.body->'card'->'options'->>(m.body->>'option')::int)
                     else concat_ws(' ', question.body->'card'->>'question',
                                    (select string_agg(o, ' ' order by n) from jsonb_array_elements_text(question.body->'card'->'options') with ordinality as co (o, n))) end as words
           from message_cards mc join messages question on question.id=mc.message_id
          where m.body ? 'card' and question.conversation_id=m.conversation_id and question.seq > vis.joined_seq
            and (mc.message_id=m.id or mc.answer_id=m.id)${also}
       ) choice on true`;

/** created_at at microsecond precision (`Place.createdAt`). */
const CREATED_AT_TEXT = `to_char(m.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/**
 * Which messages a search looks at and which of them it may find: parts of its two statements, the one that reads a batch and the one that
 * reads what was found, so that both hold to the same limits. `m` is the message, `vis` the reader's membership (VISIBLE_JOIN: a current
 * member, and nothing from before their joining).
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
  /** `cardJoin`, or nothing. */
  cards: string;
}

/** One batch: the next few messages of each chat asked, newest first, with the words of those that may be found. */
async function readBatch(deps: SearchDeps, r: Range, bySeq: boolean, asks: Ask[]): Promise<Array<Place & Words>> {
  const n = r.values.length;
  const { rows } = await inSearchBudget(deps.db, deps.config.searchStatementTimeoutMs, (t) =>
    t.query<Omit<Place, "seq"> & Words & { seq: string }>(
      `${r.first}select m.conversation_id as "conversationId", m.seq::text as seq, ${CREATED_AT_TEXT} as "createdAt",
              case when m.may then m.body ->> 'text' end as said, case when m.may then ${FILE_NAMES} end as files, case when m.may then m.words end as card
         from unnest($${n + 1}::uuid[], $${n + 2}::timestamptz[], $${n + 3}::bigint[], $${n + 4}::int[]) as chat (id, at, seq, few)
        cross join lateral (
          select m.*, (${r.may}) as may, ${r.cards === "" ? "null::text" : "choice.words"} as words
            from messages m ${VISIBLE_JOIN}${r.joined}${r.cards}
           where m.conversation_id = chat.id and ${bySeq ? "m.seq < chat.seq" : "(m.created_at, m.seq) < (chat.at, chat.seq)"}${r.within}
           order by ${bySeq ? "m.seq desc" : "m.created_at desc, m.seq desc"}
           limit chat.few
        ) m`,
      [...r.values, asks.map((a) => a.id), asks.map((a) => a.at), asks.map((a) => a.seq), asks.map((a) => a.rows)],
    ),
  );
  return rows.map((row) => ({ ...row, seq: Number(row.seq) }));
}

/** Goes back through `chats` as `r` says, for the messages that `hit` knows by their words; `near`: and on the same way for those that hold parts of them. */
const look = (
  deps: SearchDeps,
  r: Range,
  hit: (w: Words) => boolean,
  { near, ...o }: { chats: readonly string[]; from: Place | null; bySeq?: boolean; limit: number; brief?: boolean; near?: (w: Words) => Part[] },
): Promise<Walked> =>
  walk(deps.searches, {
    ...o,
    who: r.values[0] as string,
    read: async (asks) =>
      (await readBatch(deps, r, o.bySeq === true, asks)).map(({ conversationId, seq, createdAt, ...words }) => {
        const looked = { conversationId, seq, createdAt, hit: hit(words) };
        return near && !looked.hit ? { ...looked, parts: near(words) } : looked;
      }),
    ...(deps.signal ? { signal: deps.signal } : {}),
  });

/** What was found, read again to be shown: a message that has changed since it was looked at has its words looked at once more. */
const FOUND_WORDS = (r: Range): string => `m.body ->> 'text' as said, ${FILE_NAMES} as files, ${r.cards === "" ? "null::text" : "choice.words"} as card`;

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

/** What a person may find, in one chat and in all alike: text and file messages, and where buttons are shown what those say. */
function personRange(readerId: string, config: ReadConfig): Range {
  const cards = config.chatChoices === "on";
  return { values: [readerId], first: "", joined: "", within: "", may: kinds(cards), cards: cards ? cardJoin() : "" };
}

const reached = <Before>(next: Place | null, before: (place: Place) => Before): Reached<Before> => ({
  nextBefore: next && before(next),
  // (To the millisecond, as every time the client is given.)
  lookedTo: next && `${next.createdAt.slice(0, 23)}Z`,
});

/**
 * Hits in one conversation, newest first, behind number `before`. Null when the reader is not currently in it (never, left, removed, no
 * such conversation). What was found is read again under VISIBLE_JOIN, and rendering re-checks visibility per reader, so quotes of
 * messages they cannot see stay hidden.
 */
export async function searchConversation(
  deps: SearchDeps,
  readerId: string,
  conversationId: string,
  { q: term, before, limit }: SearchOptions & { before?: number },
  config: ReadConfig,
): Promise<SearchPage<number> | null> {
  const r = personRange(readerId, config);
  const hit = anyOf(holds(term));
  const from = before === undefined ? null : { createdAt: "infinity", conversationId, seq: before };
  const { hits, next } = await look(deps, r, hit, { chats: [conversationId], from, bySeq: true, limit, brief: from === null });
  return inSearchBudget(deps.db, deps.config.searchStatementTimeoutMs, async (t) => {
    const { rows } = await t.query<(MessageRow & Words) | { [K in keyof MessageRow]: null }>(
      `select ${MESSAGE_COLUMNS}, m.said, m.files, m.card
         from memberships me
         left join lateral (
           select m.*, ${FOUND_WORDS(r)} from messages m ${VISIBLE_JOIN}${r.cards}
            where m.conversation_id = me.conversation_id and m.seq = any($3::bigint[]) and ${r.may}
         ) m on true
        where me.conversation_id = $2 and me.principal_id = $1 and me.left_seq is null
        order by m.seq desc`,
      [readerId, conversationId, hits.map((h) => h.seq)],
    );
    if (rows.length === 0) return null; // not a current member
    const found = rows.filter((row): row is MessageRow & Words => row.id !== null && hit(row as MessageRow & Words));
    const messages = await toWireFor(t, readerId, found.map(toStored), config);
    return { messages, ...reached(next, (place) => place.seq), principals: await principalsOf(t, messages, { id: readerId, config }) };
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
   * 2026-12-01 §3). Absent or false: text and file messages.
   */
  textOnly?: boolean;
  /** Also what a question with buttons and a tap on one say, in the conversation of `window` and after its line. */
  choices?: boolean;
  /** A further look at the text of a message that holds the words: one it refuses is no hit (`search_own_words`: only quoted). */
  accepts?: (text: string) => boolean;
  /** When no message holds the words as they are written: those that hold parts of them (`partsOf`, `holdsSome`), the likeliest first (`bestFirst`). */
  parts?: boolean;
  /** A message holds the words when it holds every one of them, in any order (`holdsWords`): a lookup elsewhere, which has nobody to say "perhaps" to. */
  everyWord?: boolean;
  limit: number;
}

/** A message `searchRows` found: what a result is made of. Its text and its files' names only — never anything else of its body. */
export interface SearchRow {
  conversation_id: string;
  seq: string;
  created_at: Date;
  sender_id: string;
  /** `text` or `file`, and with `choices` also `tap` (`kinds`). */
  kind: "text" | "file" | "tap";
  /** What it says; with `choices` also what its buttons or its tap say. */
  text: string | null;
  /**
   * A message's files, in the sender's order (`attachmentsSql`: an album's every file, a one-file message's one, only well-formed
   * ones) — the very files whose names are searched: so also an Agent's reply that carries a picture (pictures in chat: a text
   * message's `attachment`, IMG-17a), never a result found by a file's name that shows neither text nor file; `[]` for a text message
   * with none.
   */
  attachments: Array<{ id: string; name: string }>;
  /**
   * What of it the search matched: whether its text did, and the ids of the files whose own name did, in the sender's order. Said here so
   * that nobody decides it again by another rule (agents/tools/elsewhere.ts `refOf`).
   */
  text_matched: boolean;
  matched_files: string[];
  /** Only of a message that holds parts of the words and not the words (`SearchRowsOptions.parts`): those parts, the rarest first. */
  around?: string[];
  sender_name: string;
  /** As everyone is shown it (`handleOf`: an Agent's is `owner.name`). */
  sender_handle: string;
  sender_kind: "human" | "agent";
  /** The conversation's title (a group's; null when it has none). */
  title: string | null;
  conversation_type: string;
}

/** What `searchRows` found, newest first (with `around`, the likeliest first), and how far it looked: `lookedTo` is when the last message it looked at was sent, null when it looked to the beginning (or `limit` are here). */
export interface FoundRows {
  rows: SearchRow[];
  lookedTo: Date | null;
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

  const may = [kinds(!!o.choices), "(m.body -> 'fixed') is distinct from 'true'::jsonb"];
  if (o.from !== null) may.push(o.fromAccount ? `lower(${handleOf("sp")}) = lower(${given(o.from)}::text)` : senderNamed("sp", "m", `${given(o.from)}::text`));
  if (o.alsoVisibleTo) {
    may.push(`exists (select 1 from memberships ov
                       where ov.conversation_id = m.conversation_id and ov.principal_id = ${given(o.alsoVisibleTo)}::uuid
                         and ov.left_seq is null and ov.joined_seq < m.seq)`);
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
  if (o.withoutDesk) may.push(notDesk("m"));
  return {
    values,
    first,
    joined: " join principals sp on sp.id = m.sender_id",
    within,
    may: may.join("\n        and "),
    cards: o.choices && window ? cardJoin(` and m.conversation_id=${window.id} and question.seq > ${window.after}`) : "",
  };
}

/**
 * The messages that match among `conversationIds` (and only those) as `readerId` sees them now (VISIBLE_JOIN: current members only,
 * nothing from before they joined), text and file messages but the fixed greeting, by the filters and the window, the newest first (by
 * when they were sent), at most `limit`; and how far it looked. With `parts`, when there are none, those that
 * hold parts of the words, found on the same way back, the likeliest first. Rows, not wire messages: what an Agent's search tool turns into its results.
 */
export async function searchRows(deps: SearchDeps, readerId: string, o: SearchRowsOptions): Promise<FoundRows> {
  const r = agentRange(readerId, o);
  const matches = holds(o.term);
  const every = holdsWords(o.term);
  const accepted = (w: Words): boolean => o.accepts === undefined || o.accepts(w.said ?? "");
  const hit = (w: Words): boolean => (o.everyWord ? every(textsOf(w)) : anyOf(matches)(w)) && accepted(w);
  const some = holdsSome(o.parts ? partsOf(o.term) : []);
  const near = (w: Words): Part[] => (accepted(w) ? some(textsOf(w)) : []);
  const { hits, near: held = [], next } = await look(deps, r, hit, { chats: o.conversationIds, from: null, limit: o.limit, ...(o.parts ? { near } : {}) });
  const best = bestFirst(held).slice(0, o.limit);
  const found: Place[] = best.length > 0 ? best : hits;
  // (Asked of what is handed over: one that was found and is gone when it is read again leaves fewer than `limit`, and older ones unread.
  // Of parts there are never enough: the words themselves may lie further back.)
  const lookedTo = (n: number): Date | null => (next !== null && (best.length > 0 || n < o.limit) ? new Date(next.createdAt) : null);
  if (found.length === 0) return { rows: [], lookedTo: lookedTo(0) };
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
  const rank = new Map(best.map((h, i) => [`${h.conversationId}#${h.seq}`, i]));
  const at = (row: { conversation_id: string; seq: string }): number => rank.get(`${row.conversation_id}#${row.seq}`)!;
  const there = best.length > 0 ? rows.filter((row) => near(row).length > 0).sort((a, b) => at(a) - at(b)) : rows.filter(hit);
  return {
    rows: there.map(({ said, files: _files, card, ...row }) => {
      const text = card === null ? said : [said, card].filter((part) => part !== null).join(" ");
      const around = best.length > 0 ? best[at(row)]!.parts.map((part) => part.text) : undefined;
      const named = (around ?? (o.everyWord ? wordsOf(o.term) : [o.term])).map(holds);
      return {
        ...row,
        text,
        text_matched: around ? named.some((has) => has(text)) : o.everyWord ? every([text]) : matches(text),
        matched_files: row.attachments.filter((f) => named.some((has) => has(f.name))).map((f) => f.id),
        ...(around ? { around } : {}),
      };
    }),
    lookedTo: lookedTo(there.length),
  };
}
