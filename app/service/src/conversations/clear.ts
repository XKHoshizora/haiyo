import type { Queryable } from "../db.ts";
import { notFound } from "../errors.ts";

/** How far a chat is cleared for somebody, and when they last cleared it: what came since under the last of it is still to be seen (attention.ts `clearedAsOfSql`). */
export interface Cleared {
  clearedSeq: number;
  clearedAt: string;
}

/**
 * 清空聊天记录: in their current stay `personId` no longer sees anything said in `conversationId` up to `seq`, for good (store.ts
 * `visibleAfterSql`), nor what stood under it. It only ever moves on, and never past the chat's own newest, which would hide what is yet to be
 * said: as far as it is, pressed again, it takes what came under the last message since, and from a page that had heard less, nothing. No message
 * changes, and nobody else's row: the others read on, the Agents there remember what they remembered, and the files still count for whoever
 * sent them. The read marker stays too, so the others' 已读 says what it said; what was cleared is unread to nobody all the same
 * (attention.ts `unreadAfterSql`), and a mark made by hand (标为未读) goes with it. 404 without a current seat.
 */
export async function clearChat(q: Queryable, personId: string, conversationId: string, seq: number): Promise<Cleared> {
  const { rows } = await q.query<{ cleared_seq: string; cleared_at: Date }>(
    `update memberships
        set marked_unread = false, cleared_seq = greatest(cleared_seq, upto.seq),
            cleared_at = case when upto.seq >= coalesce(cleared_seq, 0) then greatest(cleared_at, now()) else cleared_at end
       from (select least($3::bigint, c.seq) as seq from conversations c where c.id = $1) upto
      where conversation_id = $1 and principal_id = $2 and left_seq is null
      returning cleared_seq, cleared_at`,
    [conversationId, personId, seq],
  );
  if (!rows[0]) throw notFound();
  return { clearedSeq: Number(rows[0].cleared_seq), clearedAt: rows[0].cleared_at.toISOString() };
}
