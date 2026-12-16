import { z } from "zod";
import { VISIBLE_JOIN } from "../conversations/store.ts";
import type { Queryable, Tx } from "../db.ts";
import { AppError } from "../errors.ts";
import type { ToolSpec } from "../models/gateway.ts";
import { principalDisabledSql } from "../principals/active.ts";
import { hasVisibleText } from "../schemas.ts";
import { insertMessage, type StoredMessage } from "./model.ts";

export const OFFER_CHOICES = "offer_choices";
export const choiceSpec: ToolSpec = {
  name: OFFER_CHOICES,
  description: "刚问了一个有两到四个简短答案的问题时，给正在回答的那个人可点的选项。开放问题、感受、已经决定的事不用。只有调用才会在最后的回复下显示，一条回复一组。问题和选项只写单行纯文字，不带链接、账号或引用。",
  parameters: {
    type: "object", additionalProperties: false, required: ["question", "options"],
    properties: {
      question: { type: "string", minLength: 1, maxLength: 40 },
      options: { type: "array", minItems: 2, maxItems: 4, items: { type: "string", minLength: 1, maxLength: 12 } },
    },
  },
};

const label = (max: number) => z.string().refine(s => !/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(s))
  .transform(s => s.trim()).refine(s => hasVisibleText(s) && [...s].length <= max &&
    !/@|[〔〕]|:\/{2}|(?:https?|mailto|tel|data|javascript):|(?:[\p{L}\d-]+\.)+[\p{L}]{2,}|\b(?:\d{1,3}\.){3}\d{1,3}\b/iu.test(s.normalize("NFKC")));

export const choiceInput = z.strictObject({
  question: label(40),
  options: z.array(label(12)).min(2).max(4).refine(a => new Set(a.map(s => s.normalize("NFKC"))).size === a.length),
});
export type Choice = z.infer<typeof choiceInput> & { askedId: string; sourceSeq: number };

export interface TypedCall {
  seq: number;
  callSeq: number;
  senderId: string;
  owner: boolean;
  text: string;
  kind: "text" | "file";
  at: Date;
  redraw: boolean;
}

// Claim at planning, after refused calls are gone. Replanning the same run is harmless. No retry,
// relay, or later reply may spend the tap again. Never add M to the assignment or to history.
export async function claimChoices(t: Tx, runId: string): Promise<number | undefined> {
  const { rows } = await t.query<{ seq: string }>(
    `with calls as (
       select a.id, a.kind, a.sender_id, a.seq, r.agent_id, r.conversation_id
         from agent_runs r join messages a on a.conversation_id = r.conversation_id and a.seq = any(coalesce(r.call_seqs,array[r.covers_seq]))
        where r.id = $1 and a.seq <= r.covers_seq
     ), claimed as (
       update message_cards c set continuation_run_id = $1
         from calls a where a.kind = 'tap' and c.answer_id = a.id and c.agent_id = a.agent_id
           and c.asked_id = a.sender_id and c.conversation_id = a.conversation_id and c.continuation_run_id is null
     )
     select seq from calls where kind = 'tap' and seq = (select max(seq) from calls)`, [runId]);
  // Even a retry or a removed question is a tap. Never let an empty claim look like an ordinary paid request.
  return rows[0] ? Number(rows[0].seq) : undefined;
}

// All readers resolve the original row, including its author, again at the point of use.
// Supersession has NO covers_seq bound. Even a later unaddressed line ends a continuation.
export async function typedCalls(q: Queryable, runId: string): Promise<TypedCall[]> {
  const { rows } = await q.query<Omit<TypedCall, "seq" | "callSeq"> & { seq: string; callSeq: string }>(
    `select m.seq::text as seq, a.seq::text as "callSeq", m.sender_id as "senderId", m.kind,
            r.lane = 'own' and m.sender_id = r.owner_id as owner, coalesce(m.body->>'text','') as text,
            m.created_at as at, r.redraw_seq is not distinct from m.seq as redraw
       from agent_runs r
       join messages a on a.conversation_id = r.conversation_id and a.seq = any(coalesce(r.call_seqs,array[r.covers_seq]))
       join principals p on p.id = a.sender_id and p.kind = 'human'
       left join message_cards c on a.kind = 'tap' and c.answer_id = a.id and c.continuation_run_id = r.id
            and c.agent_id = r.agent_id and c.asked_id = a.sender_id and c.conversation_id = r.conversation_id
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

export async function postChoices(t: Tx, message: StoredMessage, runId: string, card?: Choice): Promise<void> {
  const changed = await t.query<{ message_id: string }>(
    `update message_cards c set closed_at = now(), closed_why = 'moved_on'
      where c.conversation_id = $1 and c.agent_id = $2 and c.closed_at is null and c.closes_at > now()
        and c.asked_id in (select m.sender_id from agent_runs r join messages m on m.conversation_id = r.conversation_id
                            and m.seq = any(coalesce(r.call_seqs,array[r.covers_seq]))
                          where r.id = $3 and m.kind in ('text','file','tap')) returning c.message_id`,
    [message.conversationId, message.senderId, runId]);
  if (changed.rows.length) message.changedChoices = changed.rows.map(r => r.message_id);
  if (!card) return;
  await t.query(
    `insert into message_cards(message_id, conversation_id, agent_id, asked_id, source_seq, kind, closes_at, search_text)
     values ($1,$2,$3,$4,$5,'choices',$6::timestamptz + interval '24 hours',$7)`,
    [message.id, message.conversationId, message.senderId, card.askedId, card.sourceSeq, message.createdAt, [card.question, ...card.options].join(" ")]);
}

const closed = () => new AppError(409, "closed");
export interface TapInput { card: number; option: number }

// The ordinary send holds the conversation lock, has checked the session, write permission
// and retry key, and will trigger and publish this message just like a mention.
export async function tapChoice(t: Tx, room: string, sender: string, tap: TapInput, txn: string, fingerprint: string): Promise<StoredMessage> {
  const { rows } = await t.query<{ id: string; agent_id: string }>(
    `select c.message_id as id, c.agent_id from messages m ${VISIBLE_JOIN}
       join message_cards c on c.message_id = m.id and c.agent_id = m.sender_id and c.conversation_id = m.conversation_id
       join agents a on a.principal_id = c.agent_id and a.deleted_at is null and a.model_source is not null
       join memberships am on am.conversation_id = m.conversation_id and am.principal_id = a.principal_id
                           and am.left_seq is null and am.joined_seq < m.seq
       join principals p on p.id = c.asked_id and p.kind = 'human' and not ${principalDisabledSql("p")}
      where m.conversation_id = $2 and m.seq = $3 and c.asked_id = $1 and c.closed_at is null
        and c.closes_at > clock_timestamp() and m.removed_at is null
        and m.body->'card'->'options'->($4::int) is not null for update of c`, [sender, room, tap.card, tap.option]);
  const found = rows[0];
  if (!found) throw closed();
  const message = await insertMessage(t, room, sender, "tap", { card: tap.card, option: tap.option }, txn, null, fingerprint);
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
  maker: string;
  asked: string;
  card: Choice;
  closes: Date;
  closedAt: Date | null;
  closed: "answered" | "moved_on" | "time" | "gone" | null;
  selected: number | null;
  at: Date;
  answered: Date | null;
  answer: string | null;
}

// Resolve a tap from its original card even on a page that starts after the question.
// Visibility is checked against the question as well as against the message on the page.
export async function cardsFor(q: Queryable, readers: string[], ids: string[]): Promise<Map<string, CardRow>> {
  const result = new Map<string, CardRow>();
  if (!ids.length) return result;
  const { rows } = await q.query<CardRow & { reader: string; id: string; aid: string | null }>(
    `select vis.principal_id as reader, m.id, m.seq, m.conversation_id as room, c.agent_id as agent,
            maker.display_name as maker, asked.display_name as asked, m.body->'card' as card,
            c.closes_at as closes, coalesce(c.closed_at, case when c.closes_at <= now() then c.closes_at end, a.deleted_at) as "closedAt",
            coalesce(c.closed_why,case when c.closes_at <= now() then 'time'
              when a.deleted_at is not null or am.id is null then 'gone' end) as closed,
            (ans.body->>'option')::int as selected, m.created_at as at, ans.created_at as answered, ans.id as aid, ans.seq as answer
       from message_cards c join messages m on m.id=c.message_id
       join memberships vis on vis.conversation_id=m.conversation_id and vis.principal_id=any($1::uuid[]) and vis.left_seq is null and vis.joined_seq < m.seq
       join agents a on a.principal_id=c.agent_id
       join principals maker on maker.id=c.agent_id join principals asked on asked.id=c.asked_id
       left join memberships am on am.conversation_id=m.conversation_id and am.principal_id=c.agent_id and am.left_seq is null and am.joined_seq < m.seq
       left join messages ans on ans.id=c.answer_id
      where c.message_id=any($2::bigint[]) or c.answer_id=any($2::bigint[])`, [readers, ids]);
  for (const r of rows) {
    result.set(r.reader + "|" + r.id, r);
    if (r.aid) result.set(r.reader + "|" + r.aid, r);
  }
  return result;
}
