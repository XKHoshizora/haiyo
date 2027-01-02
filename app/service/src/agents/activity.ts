import { z } from "zod";
import type { Queryable } from "../db.ts";
import { clearedSeqSql } from "../conversations/attention.ts";
import { TELLS_END } from "../errands/deliver.ts";
import { staleSql } from "../memory/digest-read.ts";
import { LEFT_GROUP_TITLE } from "../memory/passage.ts";
import { weight } from "../metering/tokens.ts";
import { attachmentsSql } from "../messages/model.ts";
import { postingRun } from "../messages/read.ts";
import { unaskedSql } from "./origin.ts";
import { NO_GROUP_TITLE } from "./runtime/prompt.ts";
import type { AgentRow } from "./store.ts";

// One rule for every projection, including a file in a former room and the actor of a notice. A stay proves the
// event, never permission to see a later title: as in memory/passage.ts, look for the OWNER's current membership.
// A deleted Agent keeps the name its owner's friends met it by, as in the chats: what was asked with it, else its last.
const visible = {
  room: `case when c.id is null or c.id = s.own then null
              when exists (select 1 from memberships v where v.conversation_id = c.id and v.principal_id = s.owner and v.left_seq is null)
              then coalesce(nullif(c.title, ''), '${NO_GROUP_TITLE}') else '${LEFT_GROUP_TITLE}' end`,
  name: (saved = "null") => `coalesce(${saved}, p.display_name)`,
};

/**
 * One projection of each kind, for the page, a search and the end of an answer alike. Enumerate the fields here, on the
 * database side of the boundary: even a caller that forgets to format a row cannot get the words of a message, question,
 * opening or report. The two owners of a thread see different things, even when they are one person: a delivery belongs
 * to one Agent. Only a POST (opening.ts sets opened_at in that transaction) makes the visit a fact. The receiving card
 * alone would miss a visit between two Agents of the same owner, for which no second card is sent.
 *
 * An asks_you survives its answer. The live consulting side says who is waiting now; the outbox says whether this Agent
 * sought its owner and whether the notice got there. Date the entry by the latest of those facts, so a consultation on
 * an old thread and a report delivered after a reply each come back into view. The initiator has no asks_you
 * delivery: use the time of the question itself (144), only on that side. Settlement dates the end for both.
 * Who is waiting is read as each side's card reads it: the initiator by `consulting`; the target also while its question is open after
 * the other side consulted later and took `consulting` (errands/deliver.ts `receivedCardM2`: B's card still asks).
 */
const errands = `
  select greatest(e.opened_at, e.ended_at, asked.at, report.at, case when e.initiator_id = s.agent then e.initiator_asked_at end) as at,
         'e.' || e.id as key,
         jsonb_strip_nulls(jsonb_build_object(
           'kind', 'errand', 'direction', case when e.initiator_id = s.agent then 'outgoing' else 'incoming' end,
           'other', ${visible.name("case when e.initiator_id = s.agent then e.target_name else e.initiator_name end")},
           'otherKind', p.kind, 'threadId', e.conversation_id, 'errandId', e.id,
           'state', case when e.state in ('done', 'ended') then 'over'
                         when e.consulting = case when e.initiator_id = s.agent then 'initiator' else 'target' end then 'waiting'
                         when e.target_id = s.agent and e.target_consults > 0 then 'waiting'
                         else 'open' end,
           'reported', report.at is not null, 'askOwner', asked.delivery,
           'askedAt', case when e.initiator_id = s.agent then e.initiator_asked_at else asked.created_at end)) as fact, e.conversation_id as place
    from scope s join errands e on (e.initiator_id = s.agent and e.owner_id = s.owner)
                                or (e.target_id = s.agent and e.target_owner_id = s.owner)
    join principals p on p.id = case when e.initiator_id = s.agent then e.target_id else e.initiator_id end
    left join lateral (
      select d.created_at, greatest(d.created_at, m.created_at) as at,
             case when d.message_id is null then 'queued' else 'delivered' end as delivery
        from errand_deliveries d left join messages m on m.id = d.message_id
       where d.errand_id = e.id and d.agent_id = s.agent and d.owner_id = s.owner and d.kind = 'line' and d.code = 'asks_you'
       order by d.n desc limit 1
    ) asked on true
    left join lateral (
      select max(coalesce(m.created_at, d.created_at)) as at
        from errand_deliveries d join errand_reports r on r.id = d.report_id and r.errand_id = e.id
        left join messages m on m.id = d.message_id
       where d.errand_id = e.id and d.agent_id = s.agent and d.owner_id = s.owner and d.kind = 'report' and d.message_id is not null
         and r.side = case when e.initiator_id = s.agent then 'initiator' else 'target' end
    ) report on true
   where e.opened_at is not null and e.conversation_id is not null`;

// A friend chat shares its storage type with visits. A group can also hold people. Identify both by the run
// that actually posted, and count inside the requested interval. Whether a line was said unasked is the very
// reading its owner sees on it as 「主动回复」 (origin.ts `unaskedSql`: by the cause, never by the lane alone).
// An ordinary group's line is listed only when it was said unasked; an answer to a call there is no talk of its own.
const volunteered = `(c.type = 'group' and r.agent_group_revision is null and ${unaskedSql("r")})`;
const talks = `
  select max(m.created_at) as at, 't.' || c.id as key,
         jsonb_build_object('kind', 'talk', 'room', case when f.id is null then 'group' else 'friend' end,
           'where', case when f.id is null then ${visible.room} else ${visible.name()} end, 'count', count(*),
           'unasked', count(*) filter (where ${unaskedSql("r")})) as fact, c.id as place
    from scope s join messages m on m.sender_id = s.agent and m.created_at > s.since and m.created_at < s.until
    join agent_runs r on ${postingRun("m", "r")} and m.client_txn = r.id::text
    join conversations c on c.id = m.conversation_id
    left join agent_friendships f on f.id = r.friendship_id and s.agent in (f.lo_id, f.hi_id)
    left join principals p on p.id = case when f.lo_id = s.agent then f.hi_id else f.lo_id end
   where m.kind = 'text' and r.errand_id is null and (f.id is not null or r.agent_group_revision is not null or ${volunteered})
   group by c.id, f.id, p.id, s.owner, s.own`;

// The joining line is the FIRST visible message of the stay; the leaving line is its last. The actor of the
// notice, not the creator of the room or the owner of the Agent, tells us who did it. A departed Agent still
// knows that it left. No reading of the rest of the room (including anything said since) is needed.
const groups = `
  select m.created_at as at, 'g.' || m.id as key,
         jsonb_build_object('kind', 'group', 'where', ${visible.room}, 'by', ${visible.name()},
           'action', case m.body ->> 'event' when 'member_joined' then 'joined' when 'agent_pulled' then 'pulled'
                         when 'member_left' then 'left' when 'member_removed' then 'removed' end) as fact, c.id as place
    from scope s join memberships ms on ms.principal_id = s.agent and ms.role = 'speaker'
    join conversations c on c.id = ms.conversation_id and (c.type = 'group' or exists (select 1 from agent_groups g where g.conversation_id = c.id))
    join messages m on m.conversation_id = c.id and m.seq in (ms.joined_seq + 1, ms.left_seq)
    join principals p on p.id = m.sender_id
   where m.kind = 'system' and m.created_at > s.since and m.created_at < s.until
     and m.body ->> 'event' in ('member_joined', 'agent_pulled', 'member_left', 'member_removed')
     and coalesce(m.body ->> 'principalId', m.body ->> 'agentId') = s.agent::text`;

// Only names a person can see on a posted file. An inline picture is accounted for by the capture, never
// a second time as a file: neither its subject (part of the request) nor a tool's proposed filename is safe.
const made = `
  select i.closed_at as at, 'p.' || i.id as key,
         jsonb_build_object('kind', 'made', 'action', 'picture', 'room', case when c.id = s.own then 'own' else c.type end,
                            'where', ${visible.room}, 'for', ${visible.name()}) as fact, c.id as place
    from scope s join image_generations i on i.agent_id = s.agent and i.owner_id = s.owner
    join conversations c on c.id = i.conversation_id join principals p on p.id = i.requester_id
   where i.state = 'captured' and i.closed_at > s.since and i.closed_at < s.until
  union all
  select m.created_at as at, 'f.' || m.id || '.' || a.n as key,
         jsonb_build_object('kind', 'made', 'action', 'file', 'room', case when c.id = s.own then 'own' else c.type end,
                            'where', ${visible.room}, 'for', ${visible.name()}, 'file', a.file ->> 'name') as fact, c.id as place
    from scope s join messages m on m.sender_id = s.agent and m.created_at > s.since and m.created_at < s.until
    join agent_runs r on ${postingRun("m", "r")} and m.client_txn = r.id::text
    join conversations c on c.id = m.conversation_id
    left join principals p on p.id = coalesce(r.caller_id, case when c.id = s.own then s.owner end)
    cross join lateral jsonb_array_elements(${attachmentsSql("m")}) with ordinality as a(file, n)
   where m.kind = 'text' and (m.body ? 'attachment' or m.body ? 'attachments') and a.file -> 'inline' = 'false'::jsonb`;

// An applied change records its actor, unlike a note's creation date (which also sees the owner's own entries).
// The change carries old words for undo. Neither those nor the surviving note belong here: a lookup can see
// changes whose notes the normal passage (and therefore the web search guard) never saw. The book alone lets
// the owner open the right room, where the usual rules decide what can still be read. Hearsay records are not notes.
const memory = `
  select coalesce(h.resolved_at, h.created_at) as at, 'm.' || h.id || '.' || x.n as key,
         jsonb_strip_nulls(jsonb_build_object('kind', 'memory', 'operation', op ->> 'op', 'book', op ->> 'kind',
           'room', case when c.id = s.own then 'own' else c.type end, 'where', ${visible.room})) as fact, h.conversation_id as place
    from scope s join memory_changes h on h.agent_id = s.agent and h.owner_id = s.owner
    left join conversations c on c.id = h.conversation_id
    cross join lateral jsonb_array_elements(h.ops) with ordinality as x(op, n)
   where h.status = 'applied' and coalesce(h.resolved_at, h.created_at) > s.since and coalesce(h.resolved_at, h.created_at) < s.until
     and op ->> 'kind' in ('owner', 'self') and op ->> 'op' in ('add', 'replace', 'remove', 'lock', 'unlock', 'merge', 'split')`;

// What a timer made (agents/timers): its answers, counted per timer and room within the interval, by the run that posted each. What it was
// to do (`what`) at those moments names them, never the owner's sentence in the chat: a timer changed since to do something else did not do
// that then, so each of its wordings is a line of its own (`Timed.version`). Once the words were taken back, what the timer says in their place.
const timed = `
  select max(m.created_at) as at, 'd.' || tm.id || '.' || c.id || '.' || min(m.seq) as key,
         jsonb_build_object('kind', 'timed', 'what', (array_agg(coalesce(r.timed ->> 'what', tm.what) order by m.seq desc))[1],
                            'room', case when c.id = s.own then 'own' else c.type end,
                            'where', ${visible.room}, 'count', count(*)) as fact, c.id as place
    from scope s join messages m on m.sender_id = s.agent and m.created_at > s.since and m.created_at < s.until
    join agent_runs r on ${postingRun("m", "r")} and m.client_txn = r.id::text
    join agent_timers tm on tm.id = (r.timed ->> 'id')::uuid and tm.agent_id = s.agent
    join conversations c on c.id = m.conversation_id
   where m.kind = 'text' and r.triggered_by = 'timed'
   group by tm.id, r.timed ->> 'version', c.id, s.own, s.owner`;

// What it mentioned to its owner of its own accord right after that reply (memory/digest.ts), in this very chat. It is stored as a notice,
// which the chat's history does not carry: without this line, "no, that is my brother" would reach an Agent that does not know what it had
// said. Its own words to the same person, so the one text among these facts; only while the notes they rest on still hold, and only for
// the next reply: not on the owner's page nor in a search of the record (`queries`).
const mentioned = `
  select d.delivered_at as at, 'l.' || d.id as key, jsonb_build_object('kind', 'mentioned', 'text', d.text) as fact, s.own as place
    from scope s join lesson_digests d on d.agent_id = s.agent
   where d.text is not null and d.delivered_at > s.since and not ${staleSql("d")}`;

// Every projection also names the conversation it happened in (`place`): the whole list is the owner's, one room's part is that room's
// (`activityHere`). It is a column beside the fact, never a field of one.
const queries = { errand: errands, talk: talks, group: groups, made, memory, timed };
export type ActivityKind = keyof typeof queries;
export interface ActivityRow {
  at: string;
  key: string;
  fact: Record<string, unknown>;
}

// Keep Postgres' six fractional digits all the way through a page turn. A JS Date would round them away and a timestamp
// alone loses siblings from the same transaction (joining a group together, or several changes applied at once).
const time = `to_char(at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const cursor = z.string().max(128).refine((value) => {
  const [at, key, extra] = value.split("~");
  return extra === undefined && !!key && /^[a-z0-9.-]+$/.test(key) && z.iso.datetime({ precision: 6 }).safeParse(at).success;
});
export const activityParams = z.strictObject({ before: cursor.optional(), limit: z.coerce.number().int().min(1).max(50).default(20) });
export const activityPage = z.object({ items: z.array(z.record(z.string(), z.unknown())), next: z.string().nullable() });

const events = (kind?: ActivityKind) => (kind ? queries[kind] : Object.values(queries).join("\n union all\n"));

/**
 * The owner's existing read carries the latest facts as one more column. It never reads the errand tables:
 * the home row says when a visit might need a look (143). A posted final starts the next interval even when
 * it answers a confirmation without a call. An ack shares its run but not its transaction key, and an interim
 * report can even be the latest text from this sender.
 * Use the same projections as the owner's page, narrowing the time window BEFORE counting posted turns.
 */
export const recentSql = (agent: string, own: string) => `, (
  with scope as (
    select ${agent}::uuid as agent, $1::uuid as owner, ${own}::uuid as own, 'infinity'::timestamptz as until,
           coalesce((select m.created_at from messages m join agent_runs r on ${postingRun("m", "r")}
                      where m.conversation_id = ${own} and m.sender_id = ${agent} and m.kind = 'text' and m.client_txn = r.id::text
                        and r.errand_id is null
                        and (m.body -> 'report') is distinct from 'true'::jsonb
                      order by m.seq desc limit 1), '-infinity') as since
  ), events as (${[talks, groups, made, memory, mentioned].join("\n union all\n")})
  select jsonb_build_object(
    'visitsSince', case when ac.last_visit_at > s.since then s.since end,
    'rows', (select jsonb_agg(fact || jsonb_build_object('at', ${time}) order by at desc, key desc)
               from (select at, key, fact from events where at > s.since order by at desc, key desc limit 5) recent))
    from scope s join agent_conversations ac on ac.conversation_id = s.own and ac.agent_id = s.agent and ac.owner_id = s.owner
) as recent`;

export interface RecentActivity {
  visitsSince: string | null;
  rows: Array<{ at: string }> | null;
}

/** What the Agent did since it last answered its owner, newest first, and what the note of it may weigh (`recentNote`). */
export interface RecentFacts {
  facts: Record<string, unknown>[];
  budget: number;
}

/**
 * Whether a fact is news beside a request that gives the reports of the errands `reported`. One whose report its owner has is there
 * already, with the report's words, where the Agent asked for it or passed it on: told again beside a 「好」 it was the one thing left to
 * answer, and was answered (seen on acceptance on 2026-12-23). One that waits for its owner's word is told: nothing else says so.
 */
export const untold = (fact: Record<string, unknown>, reported: ReadonlySet<unknown>): boolean =>
  fact.kind !== "errand" || fact.reported !== true || fact.state === "waiting" || !reported.has(fact.errandId);

/** Only a marked home with errands enabled needs the visit projection. A queued consultation has no notice
 * yet. The marker must therefore cover the outbox insert too, not just the later arrival of a message. */
export async function recentActivity(q: Queryable, agent: AgentRow, recent: RecentActivity, enabled: boolean): Promise<Record<string, unknown>[]> {
  const rows = recent.rows ?? [];
  if (enabled && recent.visitsSince) {
    const visits = await readActivity(q, agent, { kind: "errand", from: recent.visitsSince, limit: 5 });
    rows.push(...visits.items);
    rows.sort((a, b) => b.at.localeCompare(a.at));
  }
  return rows;
}

/**
 * The note of those facts for a request that is made: the newest five it does not hold already (`untold`). Asked once the request is
 * whole, never when it is planned: a report is given with the call that asked for it, which goes when the tools find no room, or for as
 * long as its errand still listens.
 */
export const recentNote = (recent: RecentFacts, reported: readonly string[]): string => {
  const given = new Set(reported);
  return recentLines(recent.facts.filter((f) => untold(f, given)).slice(0, 5), recent.budget);
};

/**
 * What stands before these facts, within the form that says whose words they are not (runtime/beside.ts: they stand in the owner's own
 * message, port/begin.ts). It says what they are and when they are of use: under 「最近做了什么」 a 「谢谢」 was answered with an account of
 * what the Agent had just done.
 */
export const RECENT_HEADING =
  "你上次回复主人之后自己做过的事。主人问起时用得上，没问就不用说起。mentioned 是你主动对主人说过的话。" +
  "时间为 UTC；askOwner 表示想请示主人，queued 待送达，delivered 已送达。";

/** Whole records only. JSON quoting keeps even a multiline name within its line and separate from the instructions. */
export function recentLines(rows: Record<string, unknown>[] | null, budget: number): string {
  if (!rows?.length) return "";
  let tail = RECENT_HEADING;
  let count = 0;
  for (const row of rows) {
    const line = JSON.stringify(row);
    if (weight(tail + "\n" + line) > budget) break;
    tail += "\n" + line;
    count++;
  }
  return count ? tail : "";
}

/**
 * What this Agent did in ONE room, for that room: it spoke, it came, it made something, all of it before everybody there. Nothing that
 * happened elsewhere, no errand and no note is told to a room (docs/design/2026-12-15-agent-knows-what-it-did.md, point 3 as revised).
 * `after`: only what came after that line of the room, for words that must not tell a newcomer what was there before them.
 */
export async function activityHere(q: Queryable, agent: Pick<AgentRow, "id" | "ownerId">, conversationId: string, after = 0): Promise<Record<string, unknown>[]> {
  const { rows } = await q.query<ActivityRow>(
    `with scope as (select $1::uuid as agent, $2::uuid as owner, ac.conversation_id as own,
                          coalesce((select m.created_at from messages m where m.conversation_id = $3 and m.seq = $4), '-infinity') as since,
                          'infinity'::timestamptz as until from agent_conversations ac where ac.agent_id = $1),
          events as (${[talks, groups, made].join("\n union all\n")})
     select ${time} as at, key, fact from events where place = $3 order by events.at desc, key desc limit 5`,
    [agent.id, agent.ownerId, conversationId, after],
  );
  return rows.map(({ at, fact }) => ({ at, ...fact }));
}

interface ActivityRange {
  limit: number;
  before?: string;
  kind?: ActivityKind;
  from?: string;
  until?: string;
}

type ActivityPage = { items: ({ at: string } & Record<string, unknown>)[]; next: string | null };

export async function readActivity(q: Queryable, agent: Pick<AgentRow, "id" | "ownerId">, range: ActivityRange): Promise<ActivityPage> {
  const { rows, next } = await activityRows(q, agent, range);
  return { items: rows.map(({ at, fact }) => ({ at, ...fact })), next };
}

async function activityRows(q: Queryable, agent: Pick<AgentRow, "id" | "ownerId">, range: ActivityRange): Promise<{ rows: ActivityRow[]; next: string | null }> {
  const [at, key] = range.before?.split("~") ?? [];
  const { rows } = await q.query<ActivityRow>(
    `with scope as (select $1::uuid as agent, $2::uuid as owner, ac.conversation_id as own, coalesce($3::timestamptz, '-infinity') as since,
                          coalesce($4::timestamptz, 'infinity') as until from agent_conversations ac where ac.agent_id = $1),
          events as (${events(range.kind)})
     select ${time} as at, key, fact from events, scope
      where at > since and at < until and ($5::timestamptz is null or (at, key) < ($5, $6))
      order by events.at desc, key desc limit $7`,
    [agent.id, agent.ownerId, range.from, range.until, at, key, range.limit + 1],
  );
  const last = rows[range.limit - 1];
  return {
    rows: rows.slice(0, range.limit),
    next: rows.length > range.limit && last ? `${last.at}~${last.key}` : null,
  };
}

/** Takes the names of the files in messages that `ownerId` cleared on their side out of `rows` (`made`: the message's id is in the key). */
async function unnameCleared(q: Queryable, ownerId: string, rows: readonly ActivityRow[]): Promise<void> {
  const files = rows.filter((r) => r.fact.action === "file").map((r) => ({ fact: r.fact, messageId: r.key.split(".")[1]! }));
  if (files.length === 0) return;
  const { rows: gone } = await q.query<{ id: string }>(
    `select m.id::text as id from messages m join memberships me on me.conversation_id = m.conversation_id and me.principal_id = $1 and me.left_seq is null
      where m.id = any($2::bigint[]) and m.seq <= ${clearedSeqSql("me")}`,
    [ownerId, files.map((f) => f.messageId)],
  );
  const cleared = new Set(gone.map((m) => m.id));
  for (const { fact, messageId } of files) if (cleared.has(messageId)) delete fact.file;
}

/**
 * The page for the owner: there an errand that is over is `reported` once something told them so — its last report, not one from the way there,
 * or the line of the site in their chat, where there is nothing a report could tell or no points were left to write it; between two Agents of
 * one owner whichever of the two told it. And a file in a message they cleared on their side (清空聊天记录) was made, without its name. What the
 * Agent itself reads (`my_activity`, the note beside a request) goes on naming its own reports, of either kind, and its files.
 */
export async function ownerActivity(q: Queryable, agent: Pick<AgentRow, "id" | "ownerId">, range: ActivityRange): Promise<ActivityPage> {
  const { rows: found, next } = await activityRows(q, agent, range);
  await unnameCleared(q, agent.ownerId, found);
  const page = { items: found.map(({ at, fact }) => ({ at, ...fact })) as ActivityPage["items"], next };
  const over = page.items.filter((i) => i.kind === "errand" && i.state === "over");
  if (over.length === 0) return page;
  const { rows } = await q.query<{ id: string }>(
    `select distinct d.errand_id as id from errand_deliveries d left join errand_reports r on r.id = d.report_id
      where d.errand_id = any($1::uuid[]) and d.owner_id = $2 and d.message_id is not null
        and (r.kind = 'final' or (d.kind = 'line' and d.code = any($3::text[])))`,
    [over.map((i) => i.errandId), agent.ownerId, [...TELLS_END]],
  );
  const told = new Set<unknown>(rows.map((r) => r.id));
  for (const item of over) item.reported = told.has(item.errandId);
  return page;
}
