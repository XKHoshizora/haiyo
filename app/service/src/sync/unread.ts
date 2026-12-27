import type { Config } from "../config.ts";
import { hiddenSeqSql, markedUnreadSql, mutedSql, unreadAfterSql } from "../conversations/attention.ts";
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
function unreadMessagesSql(config: Switches): string {
  return `from messages m ${VISIBLE_JOIN}
           where m.conversation_id = c.id and not (m.body @> '{"removed":true}') and m.seq > ${unreadAfterSql("me")} and m.sender_id <> $1 and ${notAcknowledgement("m")} and ${notDesk("m")}
             and (m.kind <> 'system'
                  ${config.social?.enabled ? "or (c.type = 'agent' and m.body ->> 'event' = 'persona_fact')" : ""}
                  ${config.social && groupsOn({ ...config, social: config.social }) ? "or (m.body ->> 'event' = 'agent_pulled' and m.body ->> 'ownerId' = ($1::uuid)::text)" : ""}
                  ${config.errands?.enabled ? "or (c.type = 'agent' and m.body ->> 'event' in ('errand_received', 'errand_line', 'errand_vault'))" : ""})`;
}

/**
 * Only a speaker contributes to the number. The row itself is a separate question: an observed pair keeps
 * its inside count, a watched group shows just a mark. Sync already knows which is which. Give it the
 * latest qualifying seq in the same scan so a partial read can clear the mark even outside the window.
 */
export interface Reading { unread: number; latest: number | null; mentions: number }

// Use the ids resolved at posting. Reading the words again could call someone who only acquired the
// handle later. Keep the count even outside the latest message window, in the same scan as unread.
const mentions = `count(*) filter (where m.mentions is not null and ${mutedSql("me")} and m.mentions @> jsonb_build_array(jsonb_build_object('id', ($1::uuid)::text)))`;

export const readingSql = (config: Switches): string =>
  `select jsonb_build_object('unread', count(*), 'latest', max(m.seq), 'mentions', ${mentions}) as reading ${unreadMessagesSql(config)}`;

const counted = `(c.type <> 'agent' or not exists (
                    select 1 from agent_conversations ac join agents a on a.principal_id = ac.agent_id
                     where ac.conversation_id = c.id and a.deleted_at is not null))
             and me.role = 'speaker'`;

/**
 * What one chat adds to the number. One marked by hand (标为未读) is as a chat with one unread message, whatever my seat in it; so a muted one
 * adds nothing for the mark. One taken off the list (不显示该聊天) adds nothing while it is off it: until something is said after the seq it was
 * taken off at, or a notice comes that counts as unread. The web draws its list by the same rule (data/viewmodel.js `offList`).
 */
const adds = `greatest(case when not (${counted}) then 0 when ${mutedSql("me")} then u.mentions else u.n end,
                          case when ${markedUnreadSql("me")} and not ${mutedSql("me")} then 1 else 0 end)`;
const onList = `(${hiddenSeqSql("me")} is null or u.latest > ${hiddenSeqSql("me")}
                    or exists (select 1 from messages m where m.conversation_id = c.id and m.seq > ${hiddenSeqSql("me")} and m.kind <> 'system'))`;

/**
 * The two tab numbers together (web state/selectors.js unreadTotal and waitingForMe). One statement even without sync's snapshot:
 * an acceptance, a read or a new message cannot fall between its parts. Only current memberships with a tail to read need a range
 * of messages (conversation_id, seq). A push skips even that for histories outside the number and brings back one scalar. Sync
 * needs those histories too (`entries`): take the individual counts from the very same scan, including those older than the message
 * window. The sync asks this very text inside its own statement (sync/read.ts).
 *
 * The requests are the incoming list of social/friends.ts and the waiting list of social/agent-contacts.ts, still in time. Requests
 * between Agent friends have their own list, outside 通讯录's number, even though a new one can ring the phone too.
 */
export const unreadTotalSql = (config: Switches, entries: boolean): string =>
  `select coalesce(sum(${adds}) filter (where ${onList}), 0)
            + (select count(*) from friend_requests r where r.to_id = $1 and r.status = 'pending' and r.expires_at > now())
            ${config.social?.enabled ? `+ (select count(*) from principals p
                 join agents a on a.principal_id = p.id and a.deleted_at is null
                 join agent_contacts r on r.agent_id = p.id and r.state = 'requested' and r.until > now()
                where p.owner_id = $1 and not exists (select 1 from agents s where s.principal_id = r.subject_id and s.deleted_at is not null))` : ""} as total
            ${entries ? ", jsonb_object_agg(c.id, jsonb_build_object('unread', u.n, 'latest', u.latest, 'mentions', u.mentions)) as counts" : ""}
       from memberships me join conversations c on c.id = me.conversation_id
       cross join lateral (select count(*) as n, ${mentions} as mentions, max(m.seq) as latest ${unreadMessagesSql(config)}) u
      where me.principal_id = $1 and me.left_seq is null and (${markedUnreadSql("me")} or c.seq > ${unreadAfterSql("me")} ${entries ? "" : `and ${counted}`})`;

export async function unreadTotal(q: Queryable, me: string, config: Switches, entries = false): Promise<{ total: number; byConversation?: Record<string, Reading> }> {
  const { rows } = await q.query<{ total: string; counts?: Record<string, Reading> | null }>(unreadTotalSql(config, entries), [me]);
  const row = rows[0]!;
  return { total: Number(row.total), ...(entries ? { byConversation: row.counts ?? {} } : {}) };
}
