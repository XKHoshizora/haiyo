import { createHash } from "node:crypto";
import { dateWords, personZone } from "../accounts/zone.ts";
import { instantOf } from "../agents/timers/when.ts";
import { STAY_JOIN, VISIBLE_JOIN } from "../conversations/store.ts";
import type { Queryable, Tx } from "../db.ts";
import { AppError, clientTxnReused } from "../errors.ts";
import type { ToolSpec } from "../models/gateway.ts";
import { principalDisabledSql } from "../principals/active.ts";
import { pollInput, pollTime, START_POLL } from "./card-label.ts";
import type { Choice, TapInput } from "./choices.ts";
import { MESSAGE_COLUMNS, toStored, type MessageRow } from "./model.ts";

export { START_POLL };
export const pollSpec: ToolSpec = {
  name: START_POLL,
  description: "只在这次叫你的人亲自请你发起时用；对方点了你给出的选项来要投票或认领，也算亲自请你发起。让群里每个人点选，实名统计。vote 每人一票，signup 认领任意多项。下次在这里说话时能看到进展。已有投票或认领时，只有原提问人或你的主人才可请你换掉，其他人请指向原来的那条。问题和选项用单行纯文字，不带链接、账号或引用。closes_at 按提问人的当地时间填 YYYY-MM-DD HH:mm，10 分钟到 7 天，默认 24 小时。",
  parameters: {
    type: "object", additionalProperties: false, required: ["mode", "question", "options"],
    properties: {
      mode: { type: "string", enum: ["vote", "signup"] },
      question: { type: "string", minLength: 1, maxLength: 40 },
      options: { type: "array", minItems: 2, maxItems: 6, items: { type: "string", minLength: 1, maxLength: 16 } },
      closes_at: { type: "string" },
    },
  },
};

export function pollDeadline(value: string | undefined, zone: string, now: number): Date | null {
  if (value === undefined) return new Date(now + 86_400_000);
  const date = pollTime(value);
  if (!date) return null;
  const at = instantOf(date.y, date.m, date.d, date.time, zone);
  return at - now >= 600_000 && at - now <= 7 * 86_400_000 ? new Date(at) : null;
}

export async function groupCanPoll(q: Queryable, room: string): Promise<boolean> {
  return (await q.query(
    `select 1 from memberships v join principals p on p.id=v.principal_id
      where v.conversation_id=$1 and v.left_seq is null and p.kind='human' and not ${principalDisabledSql("p")}
      limit 1 offset 1`, [room])).rowCount === 1;
}

// The tool checks now so a refusal can inform the answer. Posting checks again under
// the room lock. Never tell a later joiner the old question, its answers or its position.
async function openPoll(q: Queryable, room: string, agent: string, asker: string, lock = false) {
  return (await q.query<{ id: string; allowed: boolean; seq: string | null; ended: "time" | "all_voted" | null }>(
    `select c.message_id as id, $3 in (c.asked_id,a.owner_id) as allowed,
            case when c.closes_at <= statement_timestamp() then 'time'
                 when c.kind='vote' and not ${waiting} then 'all_voted' end as ended,
            case when exists (select 1 from memberships v where v.principal_id=$3 and v.conversation_id=$1
                                and v.left_seq is null and v.joined_seq < m.seq) then m.seq end as seq
       from message_cards c join messages m on m.id=c.message_id join principals a on a.id=c.agent_id
      where c.conversation_id=$1 and c.agent_id=$2 and c.kind <> 'choices' and c.closed_at is null${lock ? " for update of c" : ""}`, [room,agent,asker])).rows[0];
}

export async function planPoll(q: Queryable, run: { conversationId: string; agentId: string },
  source: Pick<Choice, "askedId" | "sourceSeq">, input: unknown): Promise<{ output: unknown; card?: Choice; point?: number }> {
  const old = await openPoll(q, run.conversationId, run.agentId, source.askedId);
  if (old && !old.ended && !old.allowed) return old.seq === null
    ? { output: { state: "already_open", note: "还有一条进行中，这位提问人看不到。请等结束后再发起。" } }
    : { point: Number(old.seq), output: { state: "already_open", note: "已有一条进行中，回复会引用那条。请沿用原来的投票或认领。" } };
  const parsed = pollInput.safeParse(input);
  if (!parsed.success) return { output: { error: "问题限 1 到 40 字，选项 2 到 6 个且不重复，每个 1 到 16 字。只用单行纯文字，不带链接、账号或引用。" } };
  const { closes_at, ...fields } = parsed.data;
  const zone = await personZone(q, source.askedId);
  const now = Date.now();
  const at = pollDeadline(closes_at, zone, now);
  if (!at) return { output: { error: "截止时间请用当地时间 YYYY-MM-DD HH:mm，10 分钟到 7 天内。" } };
  // Keep the offset used for this deadline. A later reader can be in another zone.
  const card = { ...source, ...fields, ...(closes_at ? { closesAt: at.toISOString(), closesOffsetMs: pollTime(closes_at)!.wallMs - at.getTime() } : {}) };
  const minutes = Math.ceil((at.getTime() - now) / 60_000);
  const left = minutes % 60 ? minutes + " 分钟" : minutes / 60 + " 小时";
  return { card, output: { state: "offered", note: `会显示在回复下方。截止：${dateWords(at, zone)}，还有 ${left}。` } };
}

// Only people who can still read the question and act on it can hold a vote open.
// A sign-up never ends for turnout. A deadline wins even if a sweep ran late.
const waiting = `exists (
  select 1 from memberships v join principals p on p.id=v.principal_id
   where v.conversation_id=c.conversation_id and v.left_seq is null and v.joined_seq < m.seq
     and p.kind='human' and not ${principalDisabledSql("p")}
     and not exists (select 1 from card_answers x where x.message_id=c.message_id and x.person_id=p.id)
)`;

// The polls that show this person by name (in one room, or in all): whoever changed what they are called there
// sends them again (`Change.polls`). The version goes on so a slower read cannot put the old name back.
export async function pollsNaming(t: Tx, person: string, room?: string) {
  return (await t.query<{ room: string; id: string }>(
    `update message_cards c set version=version+1
      where c.kind <> 'choices' and (c.asked_id=$1 or c.message_id in
        (select message_id from card_answers where person_id=$1)) ${room ? "and c.conversation_id=$2" : ""}
      returning c.conversation_id as room, c.message_id as id`, room ? [person,room] : [person])).rows;
}

// One current poll and one recent result, independent of the history window
// and of any summary. A deadline counts even before the next sweep.
export async function recentPolls(q: Queryable, agent: string, room: string, after: number, through: number) {
  const { rows } = await q.query<{ seq: string }>(
    `select distinct on (ended is null) seq from (
       select m.seq, coalesce(c.closed_at, case when c.closes_at <= statement_timestamp() then c.closes_at end) as ended
         from messages m ${VISIBLE_JOIN} join message_cards c on c.message_id=m.id
        where c.conversation_id=$2 and c.agent_id=$1 and c.kind <> 'choices'
          and m.conversation_id=$2 and m.seq>$3 and m.seq<=$4 and m.removed_at is null
     ) polls where ended is null or ended >= statement_timestamp() - interval '7 days'
     order by (ended is null), ended desc, seq desc`, [agent, room, after, through]);
  return rows.map(r => Number(r.seq));
}

export async function closePolls(q: Queryable, room?: string, id?: string) {
  return (await q.query<{ room: string; id: string }>(
    `update message_cards c
        set closed_at=least(c.closes_at,statement_timestamp()),
            closed_why=case when c.closes_at <= statement_timestamp() then 'time' else 'all_voted' end,
            version=version+1
       from messages m where c.message_id=m.id and c.closed_at is null and c.kind <> 'choices'
         ${room ? "and c.conversation_id=$1" : ""}${id ? " and c.message_id=$2" : ""}
         and (c.closes_at <= statement_timestamp() or (c.kind='vote' and not ${waiting}))
       returning c.conversation_id as room, c.message_id as id`, room ? id ? [room,id] : [room] : [])).rows;
}

export async function replacePoll(t: Tx, room: string, agent: string, card: Choice) {
  // Lock the unique open row even if its deadline passed between planning and posting.
  // Leaving an expired row unclosed would prevent this reply from being inserted.
  const changed: string[] = [];
  const old = await openPoll(t, room, agent, card.askedId, true);
  const current = (await t.query(
    `select 1 from messages m ${STAY_JOIN} join principals p on p.id=m.sender_id
      where m.conversation_id=$2 and m.seq=$3 and m.sender_id=$1 and p.kind='human'
        and not ${principalDisabledSql("p")} and m.kind in ('text','file') and m.removed_at is null
        and length(trim(m.body->>'text'))>0`, [card.askedId, room, card.sourceSeq])).rowCount;
  if (!current || !(await groupCanPoll(t, room)) || (card.closesAt && Date.parse(card.closesAt) <= Date.now()))
    return { allowed: false, point: null, changed };
  if (old && !old.ended && !old.allowed) return { allowed: false, point: old.seq ? Number(old.seq) : null, changed };
  if (old) {
    await t.query(
      `update message_cards set closed_at=least(closes_at,statement_timestamp()), version=version+1,
         closed_why=case when closes_at <= statement_timestamp() then 'time' else $2 end where message_id=$1`,
      [old.id, old.ended ?? "replaced"]);
    changed.push(old.id);
  }
  return { allowed: true, point: null, changed };
}

// The caller already holds the room lock. A poll answer stays here, entirely outside
// the message sequence, triggers, notifications, read markers and model budgets.
export async function answerPoll(t: Tx, room: string, sender: string, tap: TapInput, txn: string) {
  const { rows } = await t.query<MessageRow & { mode: string; closed: boolean; valid: boolean; options: number[] | null }>(
    `select ${MESSAGE_COLUMNS}, c.kind as mode, c.closed_at is not null or c.closes_at<=clock_timestamp()
            or (c.kind='vote' and not ${waiting}) as closed,
            m.body->'card'->'options'->($4::int) is not null as valid, a.options
       from messages m ${VISIBLE_JOIN}
       join message_cards c on c.message_id=m.id and c.kind <> 'choices'
       join principals p on p.id=$1 and p.kind='human' and not ${principalDisabledSql("p")}
       left join card_answers a on a.message_id=m.id and a.person_id=p.id
      where m.conversation_id=$2 and m.seq=$3 and m.removed_at is null for update of c`, [sender,room,tap.card,tap.option]);
  const row = rows[0];
  if (!row) return null;
  const key = createHash("sha256").update(sender + ":" + txn).digest("hex");
  // Keep both directions in the existing retry ledger. Check both under the same
  // lock so reusing a key for the opposite intent is still a conflict.
  const withdrawal = key + ":withdraw";
  const request = tap.chosen ? key : withdrawal;
  const prior = (await t.query<{ option: number; request_hash: string }>(
    "select option, request_hash from card_answer_retries where message_id=$1 and request_hash in ($2,$3)",
    [row.id,key,withdrawal])).rows[0];
  const message = toStored(row);
  if (prior) {
    if (prior.option !== tap.option || prior.request_hash !== request) throw clientTxnReused();
    return { message, duplicate: true };
  }
  if (row.closed || !row.valid) throw new AppError(409, "closed");
  const was = row.options ?? [];
  await t.query("insert into card_answer_retries(message_id,request_hash,option) values ($1,$2,$3)", [row.id,request,tap.option]);
  if (was.includes(tap.option) === tap.chosen) return { message, duplicate: true };
  const picks = !tap.chosen ? was.filter(o => o !== tap.option)
    : row.mode === "vote" ? [tap.option] : [...was, tap.option].sort((a,b) => a-b);
  if (picks.length) await t.query(
    `insert into card_answers(message_id,person_id,options) values ($1,$2,$3)
       on conflict (message_id,person_id) do update set options=excluded.options, at=excluded.at`, [row.id,sender,picks]);
  else await t.query("delete from card_answers where message_id=$1 and person_id=$2", [row.id,sender]);
  await t.query("update message_cards set version=version+1 where message_id=$1", [row.id]);
  if (row.mode === "vote") await closePolls(t, room, row.id);
  return { message, duplicate: false };
}

export interface PollState {
  version: number;
  closed: "time" | "replaced" | "all_voted" | null;
  closedAt: Date | null;
  voters: { id: string; name: string; options: number[] }[];
  pending: string[];
  counts: number[];
  faces: PollState["voters"];
  picks: Map<string, number[]>;
  /** The same people as their accounts are, `options` null for one still to answer: what a model's text calls them by (agents/context.ts
   * `cardFactOf`). `voters`, `faces` and `pending` hold the names the screen shows. */
  people: Array<{ id: string; name: string; handle: string; erased: boolean; left: boolean; options: number[] | null }>;
}
/** What stands for an account that was erased, and after the name of somebody who has left, on the screen and in a model's text. */
export const ERASED = "已注销用户", LEFT = "（已退群）";

export async function pollStates(q: Queryable, ids: string[]) {
  const states = new Map<string, PollState>();
  if (!ids.length) return states;
  // Read each roster once for the batch, even when hundreds of sockets see the same
  // question. Only retained answers survive departure. No name is copied into storage.
  // Awaited is who was there before the card (`people`); 已退群 is who is not there now, so
  // one who left and came back is neither.
  const { rows } = await q.query<Pick<PollState, "version" | "closed" | "closedAt"> & {
    id: string; person: string | null; name: string; own: string; handle: string; erased: boolean; left: boolean; options: number[] | null; size: number;
  }>(
    `with people as (
       select m.id, v.principal_id as person from messages m join memberships v
         on v.conversation_id=m.conversation_id and v.joined_seq<m.seq and v.left_seq is null
         join principals p on p.id=v.principal_id and p.kind='human' and not ${principalDisabledSql("p")}
        where m.id=any($1::bigint[])
       union select message_id, person_id from card_answers where message_id=any($1::bigint[])
     )
     select c.message_id as id, c.version, v.person, a.options, jsonb_array_length(m.body->'card'->'options') as size,
       coalesce(c.closed_why, case when c.closes_at <= statement_timestamp() then 'time' end) as closed,
       coalesce(c.closed_at, case when c.closes_at <= statement_timestamp() then c.closes_at end) as "closedAt",
       p.display_name as own, p.handle::text as handle, p.erased_at is not null as erased, ms.id is null as "left",
       case when p.erased_at is not null then '${ERASED}' else p.display_name ||
         case when count(*) over (partition by v.id,p.display_name)>1 then ' @'||p.handle::text else '' end ||
         case when ms.id is null then '${LEFT}' else '' end end as name
       from message_cards c join messages m on m.id=c.message_id
       left join people v on v.id=m.id left join principals p on p.id=v.person
       left join memberships ms on ms.conversation_id=m.conversation_id and ms.principal_id=v.person and ms.left_seq is null
       left join card_answers a on a.message_id=v.id and a.person_id=v.person
      where c.message_id=any($1::bigint[])
      order by c.message_id,a.at,v.person`, [ids]);
  for (const r of rows) {
    let state = states.get(r.id);
    if (!state) {
      state = { version: r.version, closed: r.closed, closedAt: r.closedAt, voters: [], pending: [],
        counts: Array(r.size).fill(0), faces: [], picks: new Map(), people: [] };
      states.set(r.id, state);
    }
    if (!r.person) continue;
    state.people.push({ id: r.person, name: r.own, handle: r.handle, erased: r.erased, left: r.left, options: r.options });
    if (!r.options) {
      state.pending.push(r.name);
      continue;
    }
    const voter = { id: r.person, name: r.name, options: r.options };
    state.voters.push(voter);
    state.picks.set(r.person, r.options);
    // Compute the first faces once per card. A person may be among the first
    // five for one item but further down the list for another.
    const { counts } = state;
    const options = r.options.filter(i => ++counts[i]! <= 5);
    if (options.length) state.faces.push({ ...voter, options });
  }
  return states;
}

export const pollPreview = (card: Choice) => (card.mode === "signup" ? "[认领] " : "[投票] ") + card.question;
