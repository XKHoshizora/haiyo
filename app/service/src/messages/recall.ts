import { lockConversation, VISIBLE_JOIN } from "../conversations/store.ts";
import type { Tx } from "../db.ts";
import { AppError, notFound } from "../errors.ts";
import { notDesk } from "./model.ts";
import { forgetRemovedContext, removeAttachments } from "./removed.ts";

/** How long after sending it a person can take a message back (the web shows 撤回 as long: messageActions.js). */
export const RECALL_MINUTES = 2;

/** The conversation lock orders recalls with sends, membership changes and summary writes.
 * Use the transaction start on the same clock as created_at so waiting on the lock costs the sender no time. */
export async function recallMessage(t: Tx, senderId: string, conversationId: string, seq: number) {
  if (!(await lockConversation(t, conversationId))) throw notFound();
  const { rows } = await t.query<{ id: string; recalled: boolean; expired: boolean }>(
    `select m.id, m.body -> 'recalled' = 'true'::jsonb as recalled,
            now() >= m.created_at + make_interval(mins => $4) as expired
       from messages m ${VISIBLE_JOIN}
       join principals p on p.id = m.sender_id and p.kind = 'human'
      where m.conversation_id = $2 and m.seq = $3 and m.sender_id = $1 and m.kind in ('text', 'file', 'forward')
        and ${notDesk("m")}
        and (m.removed_at is null or m.body -> 'recalled' = 'true'::jsonb)
        and not exists (select 1 from message_cards c where c.message_id = m.id)`,
    [senderId, conversationId, seq, RECALL_MINUTES],
  );
  const row = rows[0];
  if (!row) throw notFound();
  if (row.recalled) return null;
  if (row.expired) throw new AppError(409, "recall_expired");

  const { keys } = await removeAttachments(t, row.id);
  const removed = await t.query<{ created_at: Date }>(
    `update messages set kind = 'text', body = '{"removed":true,"recalled":true}'::jsonb, mentions = null, removed_at = now()
      where id = $1 and removed_at is null returning created_at`,
    [row.id],
  );
  const message = removed.rows[0];
  if (!message) throw notFound();
  const forgotten = await forgetRemovedContext(t, { id: row.id, conversationId, seq, senderId, createdAt: message.created_at, recalled: true });
  return { keys, ...forgotten };
}
