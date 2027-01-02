import { dismissCleared } from "../agents/runs.ts";
import type { Queryable } from "../db.ts";
import { notFound } from "../errors.ts";

/**
 * 清空聊天记录: in their current stay `personId` no longer sees anything said in `conversationId` up to `seq`, for good (store.ts
 * `visibleAfterSql`). It only ever moves on, and never past the chat's own newest, which would hide what is yet to be said. No message
 * changes, and nobody else's row: the others read on, the Agents there remember what they remembered, and the files still count for whoever
 * sent them. The read marker stays too, so the others' 已读 says what it said; what was cleared is unread to nobody all the same
 * (attention.ts `unreadAfterSql`), and a mark made by hand (标为未读) goes with it. 404 without a current seat.
 */
export async function clearChat(q: Queryable, personId: string, conversationId: string, seq: number): Promise<void> {
  const { rows } = await q.query<{ cleared_seq: string }>(
    `update memberships set marked_unread = false, cleared_seq = greatest(cleared_seq, least($3::bigint, (select seq from conversations where id = $1)))
      where conversation_id = $1 and principal_id = $2 and left_seq is null
      returning cleared_seq`,
    [conversationId, personId, seq],
  );
  if (!rows[0]) throw notFound();
  await dismissCleared(q, personId, conversationId, Number(rows[0].cleared_seq));
}
