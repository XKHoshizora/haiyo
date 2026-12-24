import type { Queryable } from "../db.ts";

/**
 * A group somebody else took me out of, until I say 知道了 (`seenTakenOut`): the one quiet line over the chat list. Nothing is kept for it —
 * the stay that ended is the record: the notice of the removal ended it (`left_seq` is that notice's seq) and is past what I had read,
 * as push/notify.ts reads it for a phone.
 */
export interface TakenOut {
  conversationId: string;
  /** The group's name as I knew it; null once it was renamed after I was taken out. */
  title: string | null;
}

/** The title of group `c` for somebody whose last line there is `seq`: they cannot see a later rename, so after one there is no name to give. */
export const titleKnownSql = (c: string, seq: string): string =>
  `case when not exists (select 1 from messages m where m.conversation_id = ${c}.id and m.seq > ${seq}
                  and m.kind = 'system' and m.body ->> 'event' = 'group_renamed') then ${c}.title end`;

/**
 * SQL (jsonb): the groups `me` was taken out of and has not said 知道了 to, newest first, or null. Leaving by oneself writes another notice
 * (`member_left`); an owner taking out their own last Agent is that too. Whoever came back since is told nothing.
 */
export const takenOutSql = (me: string, only = ""): string =>
  `(select jsonb_agg(jsonb_build_object('conversationId', c.id, 'title', ${titleKnownSql("c", "gone.left_seq")}) order by n.created_at desc, c.id)
      from memberships gone
      join messages n on n.conversation_id = gone.conversation_id and n.seq = gone.left_seq and n.kind = 'system'
           and n.body ->> 'event' = 'member_removed' and n.sender_id is distinct from gone.principal_id
      join conversations c on c.id = gone.conversation_id
     where gone.principal_id = ${me} and gone.left_seq is not null and gone.read_seq < gone.left_seq ${only}
       and not exists (select 1 from memberships later where later.conversation_id = gone.conversation_id
                        and later.principal_id = gone.principal_id and (later.left_seq is null or later.left_seq > gone.left_seq)))`;

/** Whether `me` still has to be told of their removal from this group: what a `gone` push carries. */
export async function takenOutOf(q: Queryable, me: string, conversationId: string): Promise<TakenOut | null> {
  const { rows } = await q.query<{ found: TakenOut[] | null }>(`select ${takenOutSql("$1::uuid", "and gone.conversation_id = $2::uuid")} as found`, [me, conversationId]);
  return rows[0]?.found?.[0] ?? null;
}

/** 知道了: my ended stays there are read to their end. False when nothing waited (said already on another device, or never there). */
export async function seenTakenOut(q: Queryable, me: string, conversationId: string): Promise<boolean> {
  const { rowCount } = await q.query(
    "update memberships set read_seq = left_seq where conversation_id = $1 and principal_id = $2 and left_seq is not null and read_seq < left_seq",
    [conversationId, me],
  );
  return (rowCount ?? 0) > 0;
}