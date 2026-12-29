import { VISIBLE_JOIN } from "../../conversations/store.ts";
import type { Queryable } from "../../db.ts";
import { cardsFor } from "../../messages/choices.ts";
import { forwardedNames, forwardForModel, forwardRead, stampIn } from "../../messages/forwarded.ts";
import { attachmentsSql, notAcknowledgement, notReport, type AttachmentRef, type Mention, type MessageBody } from "../../messages/model.ts";
import { postingRun } from "../../messages/read.ts";
import { handleOf } from "../../principals/store.ts";
import { DISPLAY_NAME_MAX } from "../../schemas.ts";
import { labelName, speakerRole } from "../runtime/prompt.ts";
import { didOpen } from "../../words/lock.ts";
import { fitted, hasItems, SECTIONS, shownForm, whoIn, type Item, type Passage, type Sections, type Speaker } from "./prompt.ts";

/**
 * The rolling summary's rows (migrations 052, 059; README "The rolling summary"): one per conversation and Agent. What
 * reads it is the reply's context (agents/context.ts `loadContext`, which decides whether a reply may be shown it) and the
 * job that updates it (job.ts); what deletes it, a new topic and the end of the Agent's membership of a group. Nothing
 * else reads it: no route, no search, no tool, no memory review.
 *
 * Also the one reader of the messages a summary is made of (`readPlaced`, `countPlaced`): by their *place* — a message's
 * seq, and for an Agent's reply posted by a run the seq that run covered (messages/read.ts `postingRun`), as the reply's
 * context orders them (agents/context.ts `loadPage`'s `answers`) — so that a reply always falls on the side of the question it
 * answered: a boundary of what is summarised never splits an exchange. A tool call and its result are never among them: they
 * live in one reply's rounds (agents/runtime/loop.ts) and are never stored as messages. And of how a summary names the
 * accounts its items name (`peopleNow`).
 */

/**
 * Whose messages are read for Agent `agentId`'s summary of `conversationId` (`group`: a group's), with the Agent as reader
 * (`VISIBLE_JOIN`: nothing from before it joined): in its own conversation its owner's (`ownerId`) and its own, in a group
 * everyone's; text and file messages, forwards and what somebody picked of an Agent's options, never a notice nor the fixed greeting, nor an errand's report (`notReport`: a report is
 * inert and in no summary, errands A10; a reply's context leaves it out alike — lane B's agents/context.ts — so the places agree).
 * `timeZone`: the clock a forwarded record's lines are timed by (UTC when not said).
 */
export interface PlacedReader {
  agentId: string;
  ownerId: string;
  conversationId: string;
  group: boolean;
  timeZone?: string;
}

/** `$1` the Agent, `$2` the conversation, `$3`/`$4` the places (after, up to and with), `$5` group, `$6` the owner. */
const PLACED_FROM = `from messages m ${VISIBLE_JOIN}
  left join agent_runs r on m.sender_id = $1 and ${postingRun("m", "r")}`;
const PLACED_WHERE = `where m.conversation_id = $2 and m.removed_at is null and m.kind in ('text', 'file', 'tap', 'forward') and (m.body -> 'fixed') is distinct from 'true'::jsonb
    and ${notAcknowledgement("m")} and ${notReport("m")}
    and m.seq > $3 and coalesce(r.covers_seq, m.seq) > $3 and coalesce(r.covers_seq, m.seq) <= $4
    and ($5::boolean or m.sender_id in ($1, $6))`;

const placedParams = (r: PlacedReader, after: number, upto: number) => [r.agentId, r.conversationId, after, upto, r.group, r.ownerId];

/**
 * How many messages `r` reads whose place is after `after` and at most `upto` — of them, with `maxSeq`, only those stored at
 * or before seq `maxSeq` (a read bounded on both sides; agents/context.ts counts the rest from what it loaded). With `most`
 * it stops there: that many or more, however long the conversation.
 */
export async function countPlaced(q: Queryable, r: PlacedReader, after: number, upto: number, maxSeq?: number, most?: number): Promise<number> {
  if (upto <= after) return 0;
  const { rows } = await q.query<{ n: number }>(`select count(*)::int as n from (select 1 ${PLACED_FROM} ${PLACED_WHERE} and ($7::bigint is null or m.seq <= $7::bigint) limit $8::bigint) x`, [
    ...placedParams(r, after, upto),
    maxSeq ?? null,
    most ?? null,
  ]);
  return rows[0]?.n ?? 0;
}

/**
 * A message as a summary reads it: its place, who sent it (their account; their name, handle as everyone is shown it —
 * `handleOf` — and kind, as a reply's context reads them to label it), its text and its files (an album's, or its one).
 * Of a tap on an Agent's option (messages/choices.ts), which has no text: what was asked and what was picked. Of a forward: its words
 * marked as other people's, as a reply is shown them (messages/forwarded.ts), and `forwarded`.
 */
export interface PlacedMessage {
  at: number;
  seq: number;
  senderId: string;
  name: string;
  handle: string;
  kind: "human" | "agent";
  text: string;
  /** Whom its text calls, as stored with it (messages/model.ts `Mention`). */
  mentions: Mention[] | null;
  /** Its files in the sender's order (messages/model.ts `attachmentsSql`); none for a text. */
  attachments: AttachmentRef[];
  forwarded?: true;
}

/** A tap as a summary reads it: nobody is named in it, for who tapped is the message's sender. */
export const pickedText = (question: string, option: string): string => `（点了选项「${option}」，问的是「${question}」）`;

/**
 * The first `limit` messages `r` reads whose place is after `after` and at most `upto`, by place and then seq. `from`: where the summary
 * they go on from begins (`Summary.fromSeq`); absent, it begins with the first of them. A tap whose question lies before that has no
 * text, as in a reply (agents/context.ts `loadPage`): the summary is shown to whoever joined before its beginning, not before the question.
 */
export async function readPlaced(q: Queryable, r: PlacedReader, after: number, upto: number, limit: number, from?: number): Promise<PlacedMessage[]> {
  if (upto <= after) return [];
  const { rows } = await q.query<{
    at: string;
    seq: string;
    sender_id: string;
    name: string;
    handle: string;
    kind: "human" | "agent";
    text: string | null;
    tap: string | null;
    mentions: Mention[] | null;
    attachments: AttachmentRef[];
    /** What a forward's reader needs of its body, by name: `forwardForModel`. */
    forwarded: MessageBody | null;
  }>(
    `select coalesce(r.covers_seq, m.seq)::text as at, m.seq::text as seq, m.sender_id, sp.display_name as name, ${handleOf("sp")} as handle, sp.kind,
            m.body ->> 'text' as text, case when m.kind = 'tap' then m.id::text end as tap, m.mentions, ${attachmentsSql("m")} as attachments,
            case when m.kind = 'forward' then jsonb_strip_nulls(jsonb_build_object('forwarded', m.body -> 'forwarded', 'attachments', m.body -> 'attachments', 'attachment', m.body -> 'attachment')) end as forwarded
       ${PLACED_FROM}
       join principals sp on sp.id = m.sender_id
      ${PLACED_WHERE}
      order by coalesce(r.covers_seq, m.seq), m.seq
      limit $7`,
    [...placedParams(r, after, upto), limit],
  );
  const cards = await cardsFor(q, [r.agentId], rows.flatMap((row) => row.tap ?? []));
  const begins = from ?? Number(rows[0]?.at);
  const picked = (id: string): string => {
    const c = cards.get(`${r.agentId}|${id}`);
    return c === undefined || c.selected === null || Number(c.seq) < begins ? "" : pickedText(c.card.question, c.card.options[c.selected]!);
  };
  const names = await forwardedNames(q, rows.flatMap((row) => (row.forwarded === null ? [] : [row.forwarded])));
  const passedOn = (row: { sender_id: string; forwarded: MessageBody | null }): string | null => {
    const read = row.forwarded === null ? null : forwardForModel(row.forwarded, { by: row.sender_id, reader: r.agentId, named: !r.group, names, stamp: stampIn(r.timeZone ?? "UTC") });
    return read === null ? null : forwardRead(read);
  };
  return rows.map((row) => ({
    at: Number(row.at),
    seq: Number(row.seq),
    senderId: row.sender_id,
    name: row.name,
    handle: row.handle,
    kind: row.kind,
    text: row.tap === null ? (row.text ?? passedOn(row) ?? "") : picked(row.tap),
    mentions: row.mentions,
    attachments: row.attachments,
    ...(row.forwarded === null ? {} : { forwarded: true as const }),
  }));
}

/**
 * Agent `agentId`'s current stay in `conversationId`, in one read: where its membership began (`joined`, the visibility rule's
 * `joined_seq`) and the latest new topic it can see there (`topic`, the seq of the latest `topic_reset` after it; 0 when none).
 * Null when it is not a member there now. What a reply's context starts after (agents/context.ts `loadContext`) and where
 * a summary may begin (`summaryBase`) are both read from it.
 */
export async function stayOf(q: Queryable, agentId: string, conversationId: string): Promise<{ joined: number; topic: number } | null> {
  const { rows } = await q.query<{ joined: string; topic: string }>(
    `select ms.joined_seq::text as joined,
            coalesce((select max(m.seq) from messages m
                       where m.conversation_id = ms.conversation_id and m.seq > ms.joined_seq
                         and m.kind = 'system' and m.body ->> 'event' = 'topic_reset'), 0)::text as topic
       from memberships ms
      where ms.conversation_id = $2 and ms.principal_id = $1 and ms.left_seq is null`,
    [agentId, conversationId],
  );
  return rows[0] ? { joined: Number(rows[0].joined), topic: Number(rows[0].topic) } : null;
}

/** Where a stay's summary may begin: after the later of its joining and its latest new topic (`stayOf`); null with no stay. */
export const baseOf = (stay: { joined: number; topic: number } | null): number | null => (stay === null ? null : Math.max(stay.joined, stay.topic));

/** `baseOf` the Agent's current stay, read now: a summary covers only what is after it. Null when the Agent is not a member there. */
export const summaryBase = async (q: Queryable, agentId: string, conversationId: string): Promise<number | null> => baseOf(await stayOf(q, agentId, conversationId));

/**
 * A pair's summary: `items` cover the messages its Agent could see whose place in the conversation (`position`: a message's
 * seq; an Agent's reply, the seq its run covered) is from `fromSeq` to `uptoSeq`, both included — each item's `said_by` the
 * account that said or settled it (null: nobody in particular). `items` is null for a row written before migration 059,
 * which holds text only: it is shown to no reply and no job builds on it (job.ts writes it anew from the messages).
 */
export interface Summary {
  fromSeq: number;
  uptoSeq: number;
  items: Sections | null;
  /** Its words did not open (words/lock.ts): nothing is shown of it, and no job builds on it or writes over it. */
  lost?: true;
  /**
   * A forward was among what it covers: other people's words are in it, whoever's conversation it is of (agents/given.ts). Kept beside its
   * items, and carried by every summary built on it.
   */
  foreign?: true;
}

/** An account id as `items` holds one (anything else is no account: such an item is not read). */
const ACCOUNT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A row's `items` as stored, in the sections' order; null when there are none (a row written before migration 059). */
function storedItems(raw: unknown): Sections | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const at = raw as Record<string, unknown>;
  const items = {} as Sections;
  for (const k of SECTIONS) {
    const list: unknown[] = Array.isArray(at[k]) ? at[k] : [];
    items[k] = list.flatMap((i): Item[] => {
      if (typeof i !== "object" || i === null) return [];
      const { said_by: who, text } = i as { said_by?: unknown; text?: unknown };
      if (typeof text !== "string" || !(who === null || (typeof who === "string" && ACCOUNT.test(who)))) return [];
      return [{ said_by: who, text }];
    });
  }
  return items;
}

/** The summary of Agent `agentId` in `conversationId`, or null. A plain read. */
export async function readSummary(q: Queryable, conversationId: string, agentId: string): Promise<Summary | null> {
  const { rows } = await q.query<{ from_seq: string; upto_seq: string; items: unknown }>(
    "select from_seq::text, upto_seq::text, items from conversation_summaries where conversation_id = $1 and agent_id = $2",
    [conversationId, agentId],
  );
  const row = rows[0];
  return row ? {
    fromSeq: Number(row.from_seq), uptoSeq: Number(row.upto_seq), items: storedItems(row.items), ...(didOpen(row.items) ? {} : { lost: true }),
    ...((row.items as { foreign?: unknown } | null)?.foreign === true ? { foreign: true } : {}),
  } : null;
}

/**
 * Who each of `ids` (accounts) is to the Agent of `r`'s pair now, in one read of those accounts — by account only, never
 * by a name (runtime/prompt.ts `speakerRole`): the Agent itself (`self`, no name, no account: its role says it); its
 * owner (`owner`); an Agent (`agent`), or one that was deleted (`deletedAgent`: its name, no account — a deleted Agent's
 * name part is free at once, so its full handle may be a new Agent's now); a person (`member`), whether or not they are in
 * the group now; an account that is no longer there (`gone`, no name, no account). The name is the roster's
 * (`labelName`: the name of now as a label shows it, at most `DISPLAY_NAME_MAX` characters), the account `@` and the
 * handle of now (`handleOf`).
 */
export async function peopleNow(q: Queryable, r: PlacedReader, ids: readonly string[]): Promise<Map<string, Speaker>> {
  const asked = ids.filter((id) => id !== r.agentId);
  const { rows } =
    asked.length === 0
      ? { rows: [] }
      : await q.query<{ id: string; name: string; handle: string; kind: "human" | "agent"; deleted: boolean }>(
          `select p.id, p.display_name as name, ${handleOf("p")} as handle, p.kind,
                  exists (select 1 from agents a where a.principal_id = p.id and a.deleted_at is not null) as deleted
             from principals p where p.id = any($1::uuid[])`,
          [asked],
        );
  const found = new Map(rows.map((p) => [p.id, p]));
  return new Map(
    ids.map((id): [string, Speaker] => {
      if (id === r.agentId) return [id, { kind: "self", name: null, account: null }];
      const p = found.get(id);
      if (p === undefined) return [id, { kind: "gone", name: null, account: null }];
      // The roster's name, cut at the display-name limit (folding may lengthen one).
      const name = Array.from(labelName(p.name, p.handle)).slice(0, DISPLAY_NAME_MAX).join("");
      if (p.deleted) return [id, { kind: "deletedAgent", name, account: null }];
      const role = speakerRole(p.id, p.kind, r.ownerId);
      return [id, { kind: role === "你的主人" ? "owner" : role === "Agent" ? "agent" : "member", name, account: `@${p.handle}` }];
    }),
  );
}

/**
 * The pair's stored summary `s` as a reply is shown it (final review I-3; redesign B): its speakers once, each as who that
 * account is now (`peopleNow`, `shownForm`: the role by account, the name and account of now, under a key the system gives
 * it), each item's `said_by` that key — so a rename changes how an item is shown, never whose it is —, its text as stored
 * (no stored text holds a citation: tools/refs.ts), and the whole held again to `maxWeight` as it is shown (prompt.ts
 * `fitted`: names shortened first, down to nothing — role and account still say who it is —, and only then whole items
 * from the top section down), so that no rename since it was stored takes it past the cap, nor costs it an item (it was
 * stored held to the cap with every account at its longest: job.ts). One indexed read of the accounts it names (none when
 * it names nobody), nothing of the conversation's history. Null for a row written before migration 059 (text only) — no
 * reply is shown it until a job has written it anew — and when it holds no item (a window folded with nothing to add) or
 * nothing of it fits. Read only: the row is never written back.
 */
export async function shownSummary(q: Queryable, r: PlacedReader, s: Summary, maxWeight: number): Promise<Passage | null> {
  if (s.lost || s.items === null || !hasItems(s.items)) return null;
  const { items, people } = fitted(s.items, await peopleNow(q, r, whoIn(s.items)), maxWeight);
  return hasItems(items) ? shownForm(items, people) : null;
}

/**
 * Stores the pair's summary as `s` (inserted, or replacing the one there), in the caller's transaction: its items; a row
 * written before migration 059 that it replaces loses its text.
 */
export async function writeSummary(q: Queryable, conversationId: string, agentId: string, s: Summary & { items: Sections }): Promise<void> {
  await q.query(
    `insert into conversation_summaries (conversation_id, agent_id, from_seq, upto_seq, items, text, updated_at)
     values ($1, $2, $3, $4, $5::jsonb, null, now())
     on conflict (conversation_id, agent_id) do update
       set from_seq = excluded.from_seq, upto_seq = excluded.upto_seq, items = excluded.items, text = null, updated_at = now()`,
    [conversationId, agentId, s.fromSeq, s.uptoSeq, JSON.stringify(s.foreign ? { ...s.items, foreign: true } : s.items)],
  );
}

/**
 * Deletes the summaries of `conversationId` of whichever of `principalIds` are Agents, and their attempt states, in the
 * caller's transaction: a new topic (its Agent), and the end of memberships of a group (everyone who left: only an Agent
 * has one).
 */
export async function forgetSummaries(q: Queryable, conversationId: string, principalIds: readonly string[]): Promise<void> {
  if (principalIds.length === 0) return;
  const ids = [...new Set(principalIds)];
  await q.query("delete from conversation_summaries where conversation_id = $1 and agent_id = any($2::uuid[])", [conversationId, ids]);
  await q.query("delete from conversation_summary_attempts where conversation_id = $1 and agent_id = any($2::uuid[])", [conversationId, ids]);
}

/**
 * A pair's attempt state (migration 059; README "The rolling summary"): what decides when its summary job may call
 * (job.ts `shouldCall`) and what after a call that wrote nothing (job.ts `afterFailure`, `afterWrite`). `failedUpto`: how
 * far the window that failed reaches while its failure streak runs (null: none); `failures`: its calls in a row that wrote
 * nothing; `floorFailures`: those made at the smallest window; `emptyAnswer`: the last of them was a long window answered
 * with nothing; `notBefore`: when it may be asked again, in ms (null: at once) — the minimum interval after a write, the
 * backoff after a call that wrote nothing, a claim's lapse while a call is under way; `windowMessages`: the most messages
 * its next window takes (null: the most a job reads); `skippedMessages`: how many messages were ever set aside for the
 * pair; the window's run of transient failures (migration 060): when its last one came, in ms (`transientLast`, null:
 * no run), and how long it has been failing in a row (`transientMs`; job.ts `afterFailure`).
 * Forgotten with the summary (`forgetSummaries`).
 */
export interface AttemptState {
  failedUpto: number | null;
  failures: number;
  floorFailures: number;
  emptyAnswer: boolean;
  notBefore: number | null;
  windowMessages: number | null;
  skippedMessages: number;
  transientLast: number | null;
  transientMs: number;
}

/** The pair's attempt state, or null (never asked, or forgotten since). A plain read of one row. */
export async function readAttempt(q: Queryable, conversationId: string, agentId: string): Promise<AttemptState | null> {
  const { rows } = await q.query<{
    upto: string | null;
    failures: number;
    floor_failures: number;
    empty_answer: boolean;
    not_before: Date | null;
    window_messages: number | null;
    skipped_messages: number;
    transient_last: Date | null;
    transient_ms: number;
  }>(
    `select failed_upto::text as upto, failures, floor_failures, empty_answer, not_before, window_messages, skipped_messages, transient_last,
            transient_ms
       from conversation_summary_attempts where conversation_id = $1 and agent_id = $2`,
    [conversationId, agentId],
  );
  const r = rows[0];
  return r
    ? {
        failedUpto: r.upto === null ? null : Number(r.upto),
        failures: r.failures,
        floorFailures: r.floor_failures,
        emptyAnswer: r.empty_answer,
        notBefore: r.not_before === null ? null : r.not_before.getTime(),
        windowMessages: r.window_messages,
        skippedMessages: r.skipped_messages,
        transientLast: r.transient_last === null ? null : r.transient_last.getTime(),
        transientMs: r.transient_ms,
      }
    : null;
}

/** A moment in ms as the database is given it (to the millisecond, as it is read back). */
const instant = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

/** Stores the pair's attempt state as `s` (inserted, or replacing the one there), in the caller's transaction (job.ts: under the pair's lock). */
export async function writeAttempt(q: Queryable, conversationId: string, agentId: string, s: AttemptState): Promise<void> {
  await q.query(
    `insert into conversation_summary_attempts
            (conversation_id, agent_id, failed_upto, failures, floor_failures, empty_answer, not_before, window_messages, skipped_messages, transient_last, transient_ms)
     values ($1, $2, $3, $4, $5, $6, $7::timestamptz, $8, $9, $10::timestamptz, $11)
     on conflict (conversation_id, agent_id) do update
       set failed_upto = excluded.failed_upto, failures = excluded.failures, floor_failures = excluded.floor_failures,
           empty_answer = excluded.empty_answer, not_before = excluded.not_before, window_messages = excluded.window_messages,
           skipped_messages = excluded.skipped_messages, transient_last = excluded.transient_last,
           transient_ms = excluded.transient_ms`,
    [conversationId, agentId, s.failedUpto, s.failures, s.floorFailures, s.emptyAnswer, instant(s.notBefore), s.windowMessages, s.skippedMessages, instant(s.transientLast), s.transientMs],
  );
}

/**
 * Ends the claim `lease` (as job.ts wrote it): the pair's state becomes `next` (null: none) — only while the row is still
 * that claim, so that one that lapsed and was claimed again, or that was forgotten meanwhile (a new topic, the end of a
 * stay), is left as it is. One statement.
 */
export async function settleAttempt(q: Queryable, conversationId: string, agentId: string, lease: AttemptState, next: AttemptState | null): Promise<void> {
  if (next === null) {
    await q.query("delete from conversation_summary_attempts where conversation_id = $1 and agent_id = $2 and not_before = $3::timestamptz", [
      conversationId,
      agentId,
      instant(lease.notBefore),
    ]);
    return;
  }
  await q.query(
    `update conversation_summary_attempts
        set failed_upto = $4, failures = $5, floor_failures = $6, empty_answer = $7, not_before = $8::timestamptz, window_messages = $9,
            skipped_messages = $10, transient_last = $11::timestamptz, transient_ms = $12
      where conversation_id = $1 and agent_id = $2 and not_before = $3::timestamptz`,
    [
      conversationId,
      agentId,
      instant(lease.notBefore),
      next.failedUpto,
      next.failures,
      next.floorFailures,
      next.emptyAnswer,
      instant(next.notBefore),
      next.windowMessages,
      next.skippedMessages,
      instant(next.transientLast),
      next.transientMs,
    ],
  );
}
