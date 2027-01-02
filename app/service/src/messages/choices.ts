import { z } from "zod";
import { VISIBLE_JOIN, visibleAfterSql } from "../conversations/store.ts";
import type { Queryable, Tx } from "../db.ts";
import { AppError } from "../errors.ts";
import type { ToolSpec } from "../models/gateway.ts";
import { principalDisabledSql } from "../principals/active.ts";
import { handleOf } from "../principals/store.ts";
import { choiceInput, OFFER_CHOICES } from "./card-label.ts";
import { pollStates, type PollState } from "./polls.ts";
import { insertMessage, type StoredMessage } from "./model.ts";

export { choiceInput, OFFER_CHOICES };
export const choiceSpec: ToolSpec = {
  name: OFFER_CHOICES,
  description: "给你正在回答的这一个人几个可点的选项，别人点不了。用在：接下来怎么做取决于对方从两到四个现成的答案里选哪个，而且所有合理的答案你都能列出来——刚有人提到了几个候选，或者这件事本来就只有这几种做法。不用在：对方自己说更自然的（地点、喜好、名字、数量、想做什么），答案可能不止这几个的，感受，已经决定的事，闲聊里随口一问；也不用来问群里好几个人（投票、报名、谁带什么）。只有调用才会在最后的回复下显示，一条回复一组。问题和选项只写单行纯文字，不带链接、账号或引用。",
  parameters: {
    type: "object", additionalProperties: false, required: ["question", "options"],
    properties: {
      question: { type: "string", minLength: 1, maxLength: 40 },
      options: { type: "array", minItems: 2, maxItems: 4, items: { type: "string", minLength: 1, maxLength: 12 } },
    },
  },
};

/**
 * `ask` and `who`: a choice the service made of whom an errand is for (docs/design/2026-12-24-errand-by-tap.md) — the stored instruction
 * whose question it answers, and the principal each option stands for. Kept with the card; the page is given what the one asked may see of
 * each (read.ts), never these.
 */
export type Choice = z.infer<typeof choiceInput> & {
  askedId: string; sourceSeq: number; mode?: "vote" | "signup"; closesAt?: string; closesOffsetMs?: number; ask?: string; who?: string[];
};

// Only the first reply to a single tap may use M for web search, drawing and a follow-up
// question. Any other call (including a relay) leaves just the actual human words in scope.
// Never substitute M into the assignment or pass it to a tool requiring a fresh instruction.
export async function choiceCalls(q: Queryable, runId: string) {
  const { rows } = await q.query<{ seq: string; callSeq: string; senderId: string; owner: boolean; text: string; redraw: boolean }>(
    `select m.seq::text as seq, a.seq::text as "callSeq", m.sender_id as "senderId",
            r.lane = 'own' and m.sender_id = r.owner_id as owner, coalesce(m.body->>'text','') as text,
            r.redraw_seq is not distinct from m.seq as redraw
       from agent_runs r
       join messages a on a.conversation_id = r.conversation_id and a.seq = any(coalesce(r.call_seqs,array[r.covers_seq]))
       join principals p on p.id = a.sender_id and p.kind = 'human'
       left join message_cards c on a.kind = 'tap' and c.answer_id = a.id
            and c.agent_id = r.agent_id and c.asked_id = a.sender_id and c.conversation_id = r.conversation_id
            and r.retry_of is null and r.follow_up_of is null and coalesce(cardinality(r.call_seqs), 1) = 1
       join messages m on m.conversation_id = a.conversation_id and m.sender_id = a.sender_id
            and m.seq = case when a.kind = 'tap' then c.source_seq else a.seq end
      where r.id = $1 and a.seq <= r.covers_seq and m.kind in ('text','file') and m.removed_at is null
        and (m.body->'fixed') is distinct from 'true'::jsonb
        and (a.kind <> 'tap' or (m.seq < a.seq and not exists (
              select 1 from messages newer where newer.conversation_id = m.conversation_id
                and newer.sender_id = m.sender_id and newer.kind in ('text','file') and newer.seq > m.seq)))
      order by a.seq desc`, [runId]);
  return rows.map(r => ({ ...r, seq: Number(r.seq), callSeq: Number(r.callSeq) }));
}

/**
 * The open choices of `agentId` in the chat of `message` are over: with `runId` those of the people it answers (`message` is its answer),
 * without one every one of them (`message` begins a new topic, before which the Agent remembers nothing it asked). `message` tells the open pages.
 */
export async function closeChoices(t: Tx, message: StoredMessage, agentId: string, runId?: string): Promise<void> {
  const changed = await t.query<{ message_id: string }>(
    `update message_cards c set closed_at = now(), closed_why = 'moved_on'
      where c.conversation_id = $1 and c.agent_id = $2 and c.kind = 'choices' and c.closed_at is null and c.closes_at > now()
        and ($3::uuid is null or c.asked_id in (select m.sender_id from agent_runs r join messages m on m.conversation_id = r.conversation_id
                            and m.seq = any(coalesce(r.call_seqs,array[r.covers_seq]))
                          where r.id = $3 and m.kind in ('text','file','forward','tap'))) returning c.message_id`,
    [message.conversationId, agentId, runId ?? null]);
  if (changed.rows.length) message.changedChoices = changed.rows.map(r => r.message_id);
}

export async function postChoices(t: Tx, message: StoredMessage, runId: string, card?: Choice): Promise<void> {
  await closeChoices(t, message, message.senderId, runId);
  if (!card) return;
  // A reply that was under way as a new topic began asks of the topic before: its choices are over as those already asked were.
  const over = !card.mode && (await t.query(
    `select 1 from agent_runs r join messages n on n.conversation_id = r.conversation_id and n.seq > r.covers_seq
      where r.id = $1 and n.kind = 'system' and n.body->>'event' = 'topic_reset' limit 1`, [runId])).rowCount !== 0;
  await t.query(
    `insert into message_cards(message_id, conversation_id, agent_id, asked_id, source_seq, kind, closes_at, closed_at, closed_why)
     values ($1,$2,$3,$4,$5,$7,coalesce($8::timestamptz,$6::timestamptz + interval '24 hours'),case when $9::boolean then now() end,case when $9::boolean then 'moved_on' end)`,
    [message.id, message.conversationId, message.senderId, card.askedId, card.sourceSeq, message.createdAt, card.mode ?? "choices", card.closesAt ?? null, over]);
}

const closed = () => new AppError(409, "closed");
export interface TapInput { card: number; option: number; chosen?: boolean | undefined }

// The ordinary send holds the conversation lock, has checked the session, write permission
// and retry key, and will trigger and publish this message just like a mention.
// Whom an errand is for (`who`) is asked once and answered once: a line typed after the question is its answer, or another matter, and the
// buttons no longer count. The page shows it as the line is sent (web Messages.jsx).
// A paused Agent answers no tap: it is refused before it counts, so that the buttons are still there when the Agent is back.
export async function tapChoice(t: Tx, room: string, sender: string, tap: TapInput, txn: string, fingerprint: string): Promise<StoredMessage> {
  const { rows } = await t.query<{ id: string; agent_id: string; paused: boolean }>(
    `select c.message_id as id, c.agent_id, a.paused from messages m ${VISIBLE_JOIN}
       join message_cards c on c.message_id = m.id and c.agent_id = m.sender_id and c.conversation_id = m.conversation_id
       join agents a on a.principal_id = c.agent_id and a.deleted_at is null and a.model_source is not null
       join memberships am on am.conversation_id = m.conversation_id and am.principal_id = a.principal_id
                           and am.left_seq is null and am.joined_seq < m.seq
       join principals p on p.id = c.asked_id and p.kind = 'human' and not ${principalDisabledSql("p")}
      where m.conversation_id = $2 and m.seq = $3 and c.kind = 'choices' and c.asked_id = $1 and c.closed_at is null
        and c.closes_at > clock_timestamp() and m.removed_at is null
        and (m.body->'card'->'who' is null or not exists (select 1 from messages typed where typed.conversation_id = m.conversation_id
              and typed.sender_id = $1 and typed.seq > m.seq and typed.kind in ('text','file') and typed.removed_at is null))
        and m.body->'card'->'options'->($4::int) is not null for update of c`, [sender, room, tap.card, tap.option]);
  const found = rows[0];
  if (!found) throw closed();
  if (found.paused) throw new AppError(409, "agent_paused");
  const message = await insertMessage(t, room, sender, "tap", { card: tap.card, option: tap.option }, txn, { mentions: null, asksAgent: true }, fingerprint);
  await t.query("update message_cards set answer_id=$2, closed_at=now(), closed_why='answered' where message_id=$1", [found.id, message.id]);
  message.choiceAgent = found.agent_id;
  message.changedChoices = [found.id];
  return message;
}

export const cardText = (label: string) => "[选项] " + label;

export interface CardRow {
  room: string;
  seq: string;
  agent: string;
  /** Who made it and who was asked: the names of now, and the handles (`handleOf`) a model's text may need beside them. */
  maker: string;
  makerHandle: string;
  asked: string;
  askedHandle: string;
  askedId: string;
  card: Choice;
  poll?: PollState;
  closes: Date;
  closedAt: Date | null;
  closed: "answered" | "moved_on" | "time" | "gone" | "all_voted" | "replaced" | null;
  selected: number | null;
  at: Date;
  answered: Date | null;
  answer: string | null;
}

// Resolve a tap from its original card even on a page that starts after the question.
// Visibility is checked against the question as well as against the message on the page.
export async function cardsFor(q: Queryable, readers: string[], ids: string[], upTo?: number): Promise<Map<string, CardRow>> {
  const result = new Map<string, CardRow>();
  if (!ids.length) return result;
  const { rows } = await q.query<CardRow & { reader: string; id: string; aid: string | null }>(
    `select vis.principal_id as reader, m.id, m.seq, m.conversation_id as room, c.agent_id as agent,
            maker.display_name as maker, ${handleOf("maker")} as "makerHandle", asked.display_name as asked, ${handleOf("asked")} as "askedHandle", c.asked_id as "askedId", m.body->'card' as card,
            c.closes_at as closes, coalesce(c.closed_at, case when c.closes_at <= now() then c.closes_at end, a.deleted_at) as "closedAt",
            coalesce(c.closed_why,case when c.closes_at <= now() then 'time'
              when a.deleted_at is not null or am.id is null then 'gone' end) as closed,
            (ans.body->>'option')::int as selected, m.created_at as at, ans.created_at as answered, ans.id as aid, ans.seq as answer
       from message_cards c join messages m on m.id=c.message_id
       join memberships vis on vis.conversation_id=m.conversation_id and vis.principal_id=any($1::uuid[]) and vis.left_seq is null and ${visibleAfterSql("vis")} < m.seq
       join agents a on a.principal_id=c.agent_id
       join principals maker on maker.id=c.agent_id join principals asked on asked.id=c.asked_id
       left join memberships am on am.conversation_id=m.conversation_id and am.principal_id=c.agent_id and am.left_seq is null and am.joined_seq < m.seq
       left join messages ans on ans.id=c.answer_id
      where c.message_id=any($2::bigint[]) or c.answer_id=any($2::bigint[])`, [readers, ids]);
  const polls = await pollStates(q, [...new Set(rows.filter(r => r.card.mode).map(r => r.id))]);
  for (const r of rows) {
    const poll = polls.get(r.id);
    if (r.card.mode) {
      // The maker leaving only ends choices. Use the same snapshot for poll closure,
      // revision and names. A concurrent removal leaves no card to send.
      if (!poll) continue;
      r.poll = poll;
      r.closed = poll.closed ?? (r.card.mode === "vote" && !poll.pending.length ? "all_voted" : null);
      r.closedAt = poll.closedAt;
    }
    // The question can be in the run's history while its answer belongs to a later turn.
    if (upTo !== undefined && r.answer !== null && Number(r.answer) > upTo) {
      result.set(r.reader + "|" + r.id, { ...r, answer: null, answered: null, selected: null, closed: null, closedAt: null });
      continue;
    }
    result.set(r.reader + "|" + r.id, r);
    if (r.aid) result.set(r.reader + "|" + r.aid, r);
  }
  return result;
}
