import { z } from "zod";
import type { Queryable } from "../db.ts";
import type { AgentRow } from "./store.ts";

/**
 * One projection of each kind, for the page, a search and the end of an answer alike. Enumerate the fields here, on the
 * database side of the boundary: even a caller that forgets to format a row cannot get the words of a message, question,
 * opening or report. The two owners of a thread see different things, even when they are one person: a delivery belongs
 * to one Agent. Only a POST (opening.ts sets opened_at in that transaction) makes the visit a fact. The receiving card
 * alone would miss a visit between two Agents of the same owner, for which no second card is sent.
 *
 * An asks_you survives its answer. The live consulting side says who is waiting now; the outbox says whether this Agent
 * sought its owner and whether the notice got there. Date the entry by the latest of those facts, so a consultation on
 * an old thread and a report delivered after a reply each come back into view.
 */
const errands = `
  select greatest(e.opened_at, e.ended_at, asked.at, report.at) as at, 'e.' || e.id as key,
         jsonb_strip_nulls(jsonb_build_object(
           'kind', 'errand', 'direction', case when e.initiator_id = s.agent then 'outgoing' else 'incoming' end,
           'other', p.display_name, 'otherKind', p.kind, 'threadId', e.conversation_id, 'errandId', e.id,
           'state', case when e.state in ('done', 'ended') then 'over'
                         when e.consulting = case when e.initiator_id = s.agent then 'initiator' else 'target' end then 'waiting'
                         else 'open' end,
           'reported', report.at is not null, 'askOwner', asked.delivery, 'askedAt', asked.created_at)) as fact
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

const queries = { errand: errands };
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

export async function readActivity(
  q: Queryable,
  agent: Pick<AgentRow, "id" | "ownerId">,
  range: { limit: number; before?: string; kind?: ActivityKind; from?: string; until?: string },
) {
  const [at, key] = range.before?.split("~") ?? [];
  const { rows } = await q.query<ActivityRow>(
    `with scope as (select $1::uuid as agent, $2::uuid as owner, coalesce($3::timestamptz, '-infinity') as since,
                          coalesce($4::timestamptz, 'infinity') as until),
          events as (${events(range.kind)})
     select ${time} as at, key, fact from events, scope
      where at > since and at < until and ($5::timestamptz is null or (at, key) < ($5, $6))
      order by events.at desc, key desc limit $7`,
    [agent.id, agent.ownerId, range.from, range.until, at, key, range.limit + 1],
  );
  const last = rows[range.limit - 1];
  return {
    items: rows.slice(0, range.limit).map(({ at, fact }) => ({ at, ...fact })),
    next: rows.length > range.limit && last ? `${last.at}~${last.key}` : null,
  };
}
