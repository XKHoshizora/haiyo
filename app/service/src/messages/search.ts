import { VISIBLE_JOIN } from "../conversations/store.ts";
import type { Db, Queryable, Tx } from "../db.ts";
import { attachmentsSql, MESSAGE_COLUMNS, notDesk, notReport, toStored, type MessageRow, type WireMessage } from "./model.ts";
import { principalsOf, type SyncPrincipal } from "./principals.ts";
import { cardText } from "./choices.ts";
import { postingRun, toWireFor, type ReadConfig } from "./read.ts";
import { handleOf } from "../principals/store.ts";

/** Searches one principal may have running at once, both routes together; one more is 429 `rate_limited`. */
export const MAX_CONCURRENT_SEARCHES = 2;
/**
 * Searches everyone together may have running at once (each holds one of the pool's 10 connections for up to
 * the search timeout); one more is 503 `busy`, unless its caller is at their own cap (then 429).
 */
export const MAX_SEARCHES_IN_FLIGHT = 4;

/**
 * Runs one search in a read-only transaction of its own whose statements Postgres cancels after
 * `timeoutMs` (`statement_timeout`, local to the transaction): a 1–2 character or CJK term can make the
 * trigram index useless and scan a lot of history. The cancellation is answered 503 `busy` (errors.ts).
 */
export function inSearchBudget<T>(db: Db, timeoutMs: number, search: (t: Tx) => Promise<T>): Promise<T> {
  return db.tx(async (t) => {
    await t.query("set transaction read only");
    await t.query("select set_config('statement_timeout', $1, true)", [String(timeoutMs)]);
    return search(t);
  });
}

/**
 * What is searched: the message text (captions included) and the names of a message's files — an album's every file, a one-file
 * message's one (`message_file_names`, migration 081: the names joined by U+001F, which no sanitised name holds); system notices
 * never. These expressions are the ones indexed (the text by migrations/007_search.sql, the names by 081).
 */
export const matchOn = (param: number): string =>
  `(m.kind in ('text', 'file') and ((m.body ->> 'text') ilike $${param} escape '\\' or message_file_names(m.body) ilike $${param} escape '\\'))`;

// A card and a tap are searchable only here. A tap after a new member joined cannot
// reveal an earlier question, even when the tap itself is visible.
const cardJoin = (local: boolean, model = false) => !local ? "" : `
       left join lateral (
         select case when m.kind='tap' then '${cardText("")}' || (question.body->'card'->'options'->>(m.body->>'option')::int)
                     else mc.search_text end as words
           from message_cards mc join messages question on question.id=mc.message_id
          where question.conversation_id=m.conversation_id and question.seq > vis.joined_seq
            and (mc.message_id=m.id or mc.answer_id=m.id)
            ${model ? "and m.conversation_id=$8::uuid and question.seq > $9::bigint" : ""}
       ) choice on true`;

const matches = (n: number, local: boolean) => local ? `(${matchOn(n)} or choice.words ilike $${n} escape '\\')` : matchOn(n);

/** `%q%` for ILIKE with `%`, `_` and the escape character itself taken literally. */
export function containsPattern(q: string): string {
  return `%${q.replace(/[\\%_]/g, "\\$&")}%`;
}

export interface SearchOptions {
  q: string;
  limit: number;
}

export interface ConversationSearchPage {
  /** Newest first. */
  messages: WireMessage[];
  /** Pass as `before` for the next older page; null when no older hit exists. */
  nextBefore: number | null;
  /** Everyone the hits name (authors, visible quotes), by id. */
  principals: Record<string, SyncPrincipal>;
}

/**
 * Hits in one conversation, newest first. Null when the reader is not currently in it (never, left,
 * removed, no such conversation). Membership, VISIBLE_JOIN and the match are one statement; rendering
 * re-checks visibility per reader, so quotes of messages they cannot see stay hidden.
 */
export async function searchConversation(
  q: Queryable,
  readerId: string,
  conversationId: string,
  { q: term, before, limit }: SearchOptions & { before?: number },
  config: ReadConfig,
): Promise<ConversationSearchPage | null> {
  const { rows } = await q.query<MessageRow | { [K in keyof MessageRow]: null }>(
    `select ${MESSAGE_COLUMNS}
       from memberships me
       left join lateral (
         select m.* from messages m ${VISIBLE_JOIN}${cardJoin(config.chatChoices === "on")}
          where m.conversation_id = me.conversation_id
            and ($3::bigint is null or m.seq < $3::bigint)
            and ${matches(4, config.chatChoices === "on")}
          order by m.seq desc limit $5
       ) m on true
      where me.conversation_id = $2 and me.principal_id = $1 and me.left_seq is null
      order by m.seq desc`,
    [readerId, conversationId, before ?? null, containsPattern(term), limit + 1],
  );
  if (rows.length === 0) return null; // not a current member
  const found = rows.filter((r): r is MessageRow => r.id !== null);
  const page = found.slice(0, limit).map(toStored);
  const messages = await toWireFor(q, readerId, page, config);
  return {
    messages,
    nextBefore: found.length > limit ? page[page.length - 1]!.seq : null,
    principals: await principalsOf(q, messages, { id: readerId, config }),
  };
}

// --- an Agent's search (agents/tools/search.ts) ------------------------------------------------------

/** What `searchRows` looks through: the conversations, the words and the filters, and in a group reply its window. */
export interface SearchRowsOptions {
  /** The conversations searched, and no other: the reader must also see each message (VISIBLE_JOIN). */
  conversationIds: readonly string[];
  /** The words, matched as the routes match them (`matchOn`: a substring of the text or the file's name, any case). */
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
   * (a materialized CTE, whatever the number of candidates) in this same statement, so `limit` (and the paging flag made
   * of it) counts what is left. Absent or null: nothing is left out.
   */
  answering?: { runId: string; conversationId: string; shownFrom: number | null } | null;
  /** Errands: never a message that is a report (`body.report`, messages/model.ts `notReport`). Absent or false: reports are found as any message. */
  withoutReports?: boolean;
  /**
   * An errand to a person (the integrated fix round, G; P3 fix round 1, A's rule): never a message of a person thread (`errand_reply_of` set:
   * an open or closed card's opening, P's tagged replies, X's posts and supplements there, A's words there). Absent or false: the statement's
   * text is exactly what it was.
   */
  withoutThreads?: boolean;
  /** Errands: only messages this principal sent (`messages.sender_id`). Absent: any sender (as `from` says). */
  sentBy?: string;
  /**
   * Errands (`search_own_words`): never a message said at the desk (`body.desk`, messages/model.ts `notDesk`; docs/design/2026-12-12-dsh-
   * native-session.md, ruling 2). Absent or false: the statement's text is exactly what it was without it.
   */
  withoutDesk?: boolean;
  /**
   * Only text messages (`and m.kind = 'text'`, in the statement, so `limit` counts what is left): never a file message's caption or a
   * file's name (`search_own_words`, design 2026-12-01 §3). Absent or false: text and file messages, as `matchOn` says.
   */
  textOnly?: boolean;
  choices?: boolean;
  /**
   * Also say what of each row the statement matched (`SearchRow.text_matched`, `SearchRow.matched_files`), by the same `ilike` as
   * `matchOn` — so a caller never decides it again in JavaScript, whose case folding differs (agents/tools/elsewhere.ts `refOf`).
   * Absent or false: the statement's text is exactly what it is without it.
   */
  matched?: boolean;
  limit: number;
}

/** A message `searchRows` found: what a result is made of. Its text and its files' names only — never anything else of its body. */
export interface SearchRow {
  conversation_id: string;
  seq: string;
  created_at: Date;
  sender_id: string;
  /** `text` or `file` (`matchOn` finds no other). */
  kind: "text" | "file" | "tap";
  text: string | null;
  /**
   * A message's files, in the sender's order (`attachmentsSql`: an album's every file, a one-file message's one, only well-formed
   * ones) — the very files `matchOn` matched its names in: so also an Agent's reply that carries a picture (pictures in chat: a text
   * message's `attachment`, IMG-17a), never a result found by a file's name that shows neither text nor file; `[]` for a text message
   * with none.
   */
  attachments: Array<{ id: string; name: string }>;
  sender_name: string;
  /** As everyone is shown it (`handleOf`: an Agent's is `owner.name`). */
  sender_handle: string;
  sender_kind: "human" | "agent";
  /** The conversation's title (a group's; null when it has none). */
  title: string | null;
  conversation_type: string;
}

/** A row of `searchRows` asked with `matched`: also what of it the statement matched. */
export interface MatchedSearchRow extends SearchRow {
  /** Whether the text matched the words, as the statement matched it. */
  text_matched: boolean;
  /** The ids of the files whose own name matched the words, in the sender's order. */
  matched_files: string[];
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
 * The messages that match among `conversationIds` (and only those: the list is a parameter of the one statement) as
 * `readerId` sees them now (VISIBLE_JOIN: current members only, nothing from before they joined), text and file messages
 * but the fixed greeting, by the filters and the window, the newest first (by when they were sent), at most `limit`.
 * Rows, not wire messages: what an Agent's search tool turns into its results. Run it inside `inSearchBudget`.
 */
export async function searchRows(q: Queryable, readerId: string, o: SearchRowsOptions & { matched: true }): Promise<MatchedSearchRow[]>;
export async function searchRows(q: Queryable, readerId: string, o: SearchRowsOptions): Promise<SearchRow[]>;
export async function searchRows(q: Queryable, readerId: string, o: SearchRowsOptions): Promise<SearchRow[]> {
  const { rows } = await q.query<SearchRow>(
    // What reply run $13 answers in its conversation $14, read once (none without $13): what it covers and the calls it
    // answers, and in its Agent's own conversation (`above`, else null) the place after which the owner's messages are
    // shown to it — the later of what the Agent's latest posted reply there covered (an acknowledgement is no reply; the
    // latest by seq, so the walk stops at the first) and the place before where its call's context begins ($15).
    `with answering as materialized (
       select ar.agent_id, ar.covers_seq, coalesce(ar.call_seqs, array[ar.covers_seq]) as calls,
              case when exists (select 1 from agent_conversations ac where ac.conversation_id = ar.conversation_id and ac.agent_id = ar.agent_id)
                   then greatest(coalesce((select pr.covers_seq
                                             from messages pm
                                             join agent_runs pr on ${postingRun("pm", "pr")}
                                            where pm.conversation_id = ar.conversation_id and pm.sender_id = ar.agent_id
                                              and pm.client_txn not like 'ack:%' and pr.id <> ar.id
                                            order by pm.seq desc
                                            limit 1), 0),
                                 $15::bigint - 1)
              end as above
         from agent_runs ar
        where ar.id = $13::uuid and ar.conversation_id = $14::uuid
     )
     select m.conversation_id, m.seq::text as seq, m.created_at, m.sender_id, m.kind, ${o.choices ? "concat_ws(' ', m.body ->> 'text', choice.words)" : "m.body ->> 'text'"} as text,
            (select coalesce(jsonb_agg(jsonb_build_object('id', f ->> 'id', 'name', f ->> 'name') order by o), '[]'::jsonb)
               from jsonb_array_elements(${attachmentsSql("m")}) with ordinality as af (f, o)) as attachments,
            sp.display_name as sender_name, ${handleOf("sp")} as sender_handle, sp.kind as sender_kind,
            c.title, c.type as conversation_type${
      o.matched
        ? `,
            coalesce(${o.choices ? "concat_ws(' ', m.body ->> 'text', choice.words)" : "(m.body ->> 'text')"} ilike $3 escape '\\', false) as text_matched,
            (select coalesce(jsonb_agg(f ->> 'id' order by o), '[]'::jsonb)
               from jsonb_array_elements(${attachmentsSql("m")}) with ordinality as af (f, o)
              where (f ->> 'name') ilike $3 escape '\\') as matched_files`
        : ""
    }
       from messages m ${VISIBLE_JOIN}
       join principals sp on sp.id = m.sender_id
       join conversations c on c.id = m.conversation_id${cardJoin(!!o.choices, true)}
      where m.conversation_id = any($2::uuid[])
        and ${matches(3, !!o.choices)}
        and (m.body -> 'fixed') is distinct from 'true'::jsonb
        and ($4::text is null or ${o.fromAccount ? `lower(${handleOf("sp")}) = lower($4::text)` : senderNamed("sp", "m", "$4::text")})
        and ($5::date is null or m.created_at < ($5::date)::timestamp at time zone $7::text)
        and ($6::date is null or m.created_at >= ($6::date + 1)::timestamp at time zone $7::text)
        and ($8::uuid is null or m.conversation_id <> $8::uuid or (m.seq > $9::bigint and m.seq <= $10::bigint))
        and ($12::uuid is null or exists (select 1 from memberships ov
                                           where ov.conversation_id = m.conversation_id and ov.principal_id = $12::uuid
                                             and ov.left_seq is null and ov.joined_seq < m.seq))
        and ($13::uuid is null or m.conversation_id <> $14::uuid
             or not exists (select 1 from answering a
                             where m.seq = a.covers_seq
                                -- a group: the calls it answers; its own conversation: by position alone (a call there
                                -- that its context no longer shows stays findable)
                                or (a.above is null and m.seq = any(a.calls))
                                or (a.above is not null and m.sender_id <> a.agent_id and m.seq > a.above and m.seq <= a.covers_seq)))${
      // Errands' two options: absent, the statement's text is exactly what it was without them.
      o.withoutReports ? `\n        and ${notReport("m")}` : ""
    }${o.withoutThreads ? "\n        and m.errand_reply_of is null" : ""}${o.sentBy !== undefined ? "\n        and m.sender_id = $16::uuid" : ""}${o.textOnly ? "\n        and m.kind = 'text'" : ""}${
      o.withoutDesk ? `\n        and ${notDesk("m")}` : ""
    }
      order by m.created_at desc, m.conversation_id desc, m.seq desc
      limit $11`,
    [
      readerId,
      o.conversationIds,
      containsPattern(o.term),
      o.from,
      o.before,
      o.after,
      o.timeZone,
      o.window?.conversationId ?? null,
      o.window?.after ?? 0,
      o.window?.upTo ?? 0,
      o.limit,
      o.alsoVisibleTo ?? null,
      o.answering?.runId ?? null,
      o.answering?.conversationId ?? null,
      o.answering?.shownFrom ?? null,
      ...(o.sentBy !== undefined ? [o.sentBy] : []),
    ],
  );
  return rows;
}

// --- global search -----------------------------------------------------------------------------

/** created_at at microsecond precision (a JS Date would lose it, and the cursor must resume exactly). */
const CREATED_AT_TEXT = `to_char(m.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

const CURSOR_SHAPE =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z)\|([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\|([1-9][0-9]{0,15})$/;
const CURSOR_TEXT = /^[A-Za-z0-9_-]{1,200}$/;

export interface SearchCursor {
  createdAt: string;
  conversationId: string;
  seq: number;
}

/** Opaque to clients: base64url of `createdAt|conversationId|seq`. Names a position, not a counter. */
export function encodeSearchCursor(c: SearchCursor): string {
  return Buffer.from(`${c.createdAt}|${c.conversationId}|${c.seq}`, "utf8").toString("base64url");
}

/** Strict: null for anything this module could not have minted (including non-canonical spellings). */
export function decodeSearchCursor(text: string): SearchCursor | null {
  if (!CURSOR_TEXT.test(text)) return null;
  const m = CURSOR_SHAPE.exec(Buffer.from(text, "base64url").toString("utf8"));
  if (!m) return null;
  const c: SearchCursor = { createdAt: m[1]!, conversationId: m[2]!, seq: Number(m[3]) };
  if (!Number.isSafeInteger(c.seq) || encodeSearchCursor(c) !== text) return null;
  // A real calendar date Postgres can hold (a Date round trip of the millisecond part rejects 02-31 etc.).
  const ms = c.createdAt.slice(0, 23) + "Z";
  const d = new Date(ms);
  if (Number.isNaN(d.getTime()) || d.toISOString() !== ms || d.getUTCFullYear() < 1970) return null;
  return c;
}

export interface GlobalSearchPage {
  /** Newest first by created_at (ties: conversation id, then seq, both descending). */
  messages: WireMessage[];
  /** Opaque; pass as `before`. Null when no older hit exists. */
  nextBefore: string | null;
  /** Everyone the hits name (authors, visible quotes), by id. */
  principals: Record<string, SyncPrincipal>;
}

/**
 * Hits across every conversation the reader is currently in. VISIBLE_JOIN is applied in the same
 * statement as the match, so a cursor can only ever narrow what a reader sees, never widen it.
 */
export async function searchAll(
  q: Queryable,
  readerId: string,
  { q: term, before, limit }: SearchOptions & { before?: SearchCursor },
  config: ReadConfig,
): Promise<GlobalSearchPage> {
  const { rows } = await q.query<MessageRow & { created_at_text: string }>(
    `select ${MESSAGE_COLUMNS}, ${CREATED_AT_TEXT} as created_at_text
       from messages m ${VISIBLE_JOIN}
      where ${matchOn(2)}
        and ($3::timestamptz is null or (m.created_at, m.conversation_id, m.seq) < ($3::timestamptz, $4::uuid, $5::bigint))
      order by m.created_at desc, m.conversation_id desc, m.seq desc
      limit $6`,
    [readerId, containsPattern(term), before?.createdAt ?? null, before?.conversationId ?? null, before?.seq ?? null, limit + 1],
  );
  const pageRows = rows.slice(0, limit);
  const last = pageRows[pageRows.length - 1];
  const messages = await toWireFor(q, readerId, pageRows.map(toStored), { ...config, chatChoices: "off" });
  return {
    messages,
    nextBefore:
      rows.length > limit && last
        ? encodeSearchCursor({ createdAt: last.created_at_text, conversationId: last.conversation_id, seq: Number(last.seq) })
        : null,
    principals: await principalsOf(q, messages, { id: readerId, config }),
  };
}
