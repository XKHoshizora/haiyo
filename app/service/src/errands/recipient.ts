import type { Config } from "../config.ts";
import type { Queryable } from "../db.ts";
import { handleOf } from "../principals/store.ts";
import { discoverableSql } from "../social/reach.ts";
import { fold, type Flags, type Row, type RowKeys } from "./resolve.ts";

/**
 * Errands (托办), lane A: the rows the recipient resolver (resolve.ts, v4) reads, in ONE statement whatever they are (a hidden Agent costs what
 * an unknown one does). Nothing here decides anything: the rules are resolve.ts's. Nothing is logged.
 */

/** The `owner.part` strings typed as `@owner.part` (in the fold: full-width forms and case folded), each looked up whole. */
export function typedHandles(text: string): string[] {
  const out = new Set<string>();
  for (const m of fold(text).joined.matchAll(/@([a-z0-9_]+)\.([a-z0-9_]+)/g)) out.add(`${m[1]}.${m[2]}`);
  return [...out];
}

interface CircleRow {
  id: string;
  handle: string;
  name: string;
  owner_id: string;
  owner_name: string;
  owner_handle: string;
  self: boolean;
  own: boolean;
  fresh: boolean;
  disc_x: boolean;
  friend: boolean;
  row_live: boolean;
  history: boolean;
  comember: boolean;
}

/**
 * The statement (A0 with ruling R-h): the circle C — A's own Agents (not deleted), the Agents with history (an errand A started with it that
 * reached `open`, or A having written in A's own social conversation with it: A's own doing only, R-h), A's friends' Agents, the Agents A
 * or X has a live row with, A's group co-members' Agents (an Agent that is a member of a group A is in, or an Agent of a person who is:
 * both read as co-members; such an Agent with nothing more is `comemberOnly`, handle only), and X itself — and the Agents of U whose
 * full handle was typed (`$3`), and the
 * ids of a stored ask-back (`$4`). Every row visible to A (A's own, or discoverable to A); `disc_x`: A's own, or discoverable to A and X.
 */
const CIRCLE = (socialOn: string): string => `
  with ids as (
    select p.id from principals p where p.kind = 'agent' and p.owner_id = $1
    union
    select p.id from principals o join principals p on p.owner_id = o.id and p.kind = 'agent'
     where o.kind = 'human' and lower(o.handle::text || '.' || p.handle::text) = any($3::text[])
    union
    select p.id from friendships f join principals p on p.kind = 'agent' and p.owner_id = (case when f.a_id = $1 then f.b_id else f.a_id end)
     where f.a_id = $1 or f.b_id = $1
    union
    select c.agent_id from agent_contacts c where c.subject_id in ($1::uuid, $2::uuid) and c.state = 'live'
    union
    select e.target_id from errands e where e.owner_id = $1 and e.opened_at is not null
    union
    select case when sp.a_id = $1 then sp.b_id else sp.a_id end from social_pairs sp
     where (sp.a_id = $1 or sp.b_id = $1) and exists (select 1 from messages m where m.conversation_id = sp.conversation_id and m.sender_id = $1)
    union
    select ma.principal_id from memberships mine join conversations g on g.id = mine.conversation_id and g.type = 'group'
      join memberships ma on ma.conversation_id = g.id and ma.left_seq is null
     where mine.principal_id = $1 and mine.left_seq is null
    union
    select p.id from memberships mine join conversations g on g.id = mine.conversation_id and g.type = 'group'
      join memberships ma on ma.conversation_id = g.id and ma.left_seq is null
      join principals p on p.owner_id = ma.principal_id and p.kind = 'agent'
     where mine.principal_id = $1 and mine.left_seq is null
    union
    select unnest($4::uuid[])
    union
    select $2::uuid
  )
  select p.id, lower(${handleOf("p")}) as handle, p.display_name as name, p.owner_id, o.display_name as owner_name, o.handle::text as owner_handle,
         p.id = $2 as self, p.owner_id = $1 as own,
         (p.name_changed_at > now() - make_interval(days => $5) or o.name_changed_at > now() - make_interval(days => $5)) as fresh,
         (p.owner_id = $1 or (${discoverableSql({ agent: "p.id", viewer: "$1::uuid", socialOn })} and ${discoverableSql({ agent: "p.id", viewer: "$2::uuid", socialOn })})) as disc_x,
         exists (select 1 from friendships f where f.a_id = least($1::uuid, p.owner_id) and f.b_id = greatest($1::uuid, p.owner_id)) as friend,
         exists (select 1 from agent_contacts c where c.agent_id = p.id and c.subject_id in ($1::uuid, $2::uuid) and c.state = 'live') as row_live,
         (exists (select 1 from errands e where e.owner_id = $1 and e.target_id = p.id and e.opened_at is not null)
          or exists (select 1 from social_pairs sp join messages m on m.conversation_id = sp.conversation_id and m.sender_id = $1
                      where sp.a_id = least($1::uuid, p.id) and sp.b_id = greatest($1::uuid, p.id))) as history,
         exists (select 1 from memberships mine join conversations g on g.id = mine.conversation_id and g.type = 'group'
                   join memberships ma on ma.conversation_id = g.id and ma.left_seq is null and ma.principal_id in (p.id, p.owner_id)
                  where mine.principal_id = $1 and mine.left_seq is null) as comember
    from ids
    join principals p on p.id = ids.id and p.kind = 'agent'
    join agents ag on ag.principal_id = p.id and ag.deleted_at is null
    join principals o on o.id = p.owner_id
   where p.owner_id = $1 or ${discoverableSql({ agent: "p.id", viewer: "$1::uuid", socialOn })}
   order by p.id`;

/** A circle row's flags (A0): `comemberOnly` is a group co-member and nothing more; `only`: the owner within a non-empty `onlyOwners`. */
function flagsOf(r: CircleRow, onlyOwners: readonly string[]): Flags {
  const listed = onlyOwners.length === 0 || onlyOwners.some((id) => id.toLowerCase() === r.owner_id.toLowerCase());
  return {
    own: r.own,
    fresh: !r.own && r.fresh,
    friend: r.friend,
    rowLive: r.row_live,
    history: r.history,
    comemberOnly: !r.own && r.comember && !r.friend && !r.row_live && !r.history,
    discX: r.disc_x,
    only: listed,
  };
}

/**
 * The rows for A (`ownerId`) asking X (`agentId`) about `text` (A0): C and the handle-typed Agents of U; `stored`: the keys an ask-back stored
 * for its Agents (R-f), which they carry instead of their current ones. One statement.
 */
export async function circleOf(
  q: Queryable,
  config: Pick<Config, "errands" | "social">,
  o: { ownerId: string; agentId: string; text: string; stored?: ReadonlyMap<string, RowKeys> },
): Promise<Row[]> {
  const stored = o.stored ?? new Map<string, RowKeys>();
  const { rows } = await q.query<CircleRow>(CIRCLE(config.social.enabled ? "true" : "false"), [
    o.ownerId,
    o.agentId,
    typedHandles(o.text),
    [...stored.keys()],
    config.errands.nameQuarantineDays,
  ]);
  return rows.map((r) => {
    const f = flagsOf(r, config.errands.onlyOwners);
    const circle = r.self || f.own || f.history || f.friend || f.rowLive || r.comember;
    const keys = stored.get(r.id);
    return {
      id: r.id,
      name: r.name,
      handle: r.handle,
      ownerId: r.owner_id,
      ownerName: r.owner_name,
      ownerHandle: r.owner_handle,
      self: r.self,
      circle,
      ...f,
      ...(keys ? { stored: keys } : {}),
    };
  });
}

/** One Agent's flags now, for A asking X (R-k: relationship and STRONG eligibility re-read in the transaction that starts the errand). */
export async function flagsNow(
  q: Queryable,
  config: Pick<Config, "errands" | "social">,
  o: { ownerId: string; agentId: string; targetId: string },
): Promise<Flags | null> {
  const { rows } = await q.query<CircleRow>(`select * from (${CIRCLE(config.social.enabled ? "true" : "false")}) c where c.id = $6`, [
    o.ownerId,
    o.agentId,
    [],
    [o.targetId],
    config.errands.nameQuarantineDays,
    o.targetId,
  ]);
  const r = rows[0];
  return r === undefined ? null : flagsOf(r, config.errands.onlyOwners);
}
