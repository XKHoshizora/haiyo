import type { Config } from "../config.ts";
import { groupsOn, VISIBLE_JOIN } from "../conversations/store.ts";
import type { Queryable } from "../db.ts";
import { notAcknowledgement, notDesk } from "../messages/model.ts";

type Switches = Partial<Pick<Config, "social" | "friends" | "errands">>;

/**
 * The unread messages of conversation c for the current membership me ($1 the reader), as counted both here and when the client
 * refreshes a single conversation. Whispers have their own count and live outside messages. A desk reply leaves the marker where
 * it was (moving it would pass over earlier unread replies), so the mark on the message itself matters. A system card counts
 * only where the client draws it for this person, under the same switches as the rest of sync.
 */
export function unreadMessagesSql(config: Switches): string {
  return `from messages m ${VISIBLE_JOIN}
           where m.conversation_id = c.id and m.seq > me.read_seq and m.sender_id <> $1 and ${notAcknowledgement("m")} and ${notDesk("m")}
             and (m.kind <> 'system'
                  ${config.social?.enabled ? "or (c.type = 'agent' and m.body ->> 'event' = 'persona_fact')" : ""}
                  ${config.social && groupsOn({ ...config, social: config.social }) ? "or (c.type = 'agent_social' and m.body ->> 'event' = 'agent_pulled' and m.body ->> 'ownerId' = ($1::uuid)::text)" : ""}
                  ${config.errands?.enabled ? "or (c.type = 'agent' and m.body ->> 'event' in ('errand_received', 'errand_line', 'errand_vault'))" : ""})`;
}

/**
 * A group I watch has a row in the main list, but it is still the Agents' conversation. Use the membership alone, as
 * web state/selectors.js does: neither kind of observer owes a read. Keep each history's own count, including a deleted
 * Agent's. Even a direct-only sync must be able to plan this statement on a schema before Agent friendships (113).
 */
const counted = `(c.type <> 'agent' or not exists (
                    select 1 from agent_conversations ac join agents a on a.principal_id = ac.agent_id
                     where ac.conversation_id = c.id and a.deleted_at is not null))
             and (c.type <> 'agent_social' or me.role <> 'observer')`;

/**
 * The two tab numbers together (web state/selectors.js unreadTotal and waitingForMe). One statement even without sync's snapshot:
 * an acceptance, a read or a new message cannot fall between its parts. Only current memberships with a tail to read need a range
 * of messages (conversation_id, seq). A push skips even that for histories outside the number and brings back one scalar. Sync
 * needs those histories too: take the individual counts from the very same scan, including those older than the message window.
 *
 * The requests are the incoming list of social/friends.ts and the waiting list of social/agent-contacts.ts, still in time. Requests
 * between Agent friends have their own list, outside 通讯录's number, even though a new one can ring the phone too.
 */
export async function unreadTotal(q: Queryable, me: string, config: Switches, entries = false): Promise<{ total: number; byConversation?: Record<string, number> }> {
  const { rows } = await q.query<{ total: string; counts?: Record<string, number> | null }>(
    `select coalesce(sum(u.n) ${entries ? `filter (where ${counted})` : ""}, 0)
            + (select count(*) from friend_requests r where r.to_id = $1 and r.status = 'pending' and r.expires_at > now())
            ${config.social?.enabled ? `+ (select count(*) from principals p
                 join agents a on a.principal_id = p.id and a.deleted_at is null
                 join agent_contacts r on r.agent_id = p.id and r.state = 'requested' and r.until > now()
                where p.owner_id = $1 and not exists (select 1 from agents s where s.principal_id = r.subject_id and s.deleted_at is not null))` : ""} as total
            ${entries ? ", jsonb_object_agg(c.id, u.n) as counts" : ""}
       from memberships me join conversations c on c.id = me.conversation_id
       cross join lateral (select count(*) as n ${unreadMessagesSql(config)}) u
      where me.principal_id = $1 and me.left_seq is null and c.seq > me.read_seq ${entries ? "" : `and ${counted}`}`,
    [me],
  );
  const row = rows[0]!;
  return { total: Number(row.total), ...(entries ? { byConversation: row.counts ?? {} } : {}) };
}
