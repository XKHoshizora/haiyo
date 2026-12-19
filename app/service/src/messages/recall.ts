import { holdBlob } from "../attachments/pending.ts";
import { isAgentGroup, lockConversation, VISIBLE_JOIN } from "../conversations/store.ts";
import type { Tx } from "../db.ts";
import { AppError, notFound } from "../errors.ts";
import { notDesk } from "./model.ts";
import { forgetRemovedContext } from "./removed.ts";

/** The conversation lock orders recalls with sends, membership changes and summary writes.
 * Use the transaction start on the same clock as created_at so waiting on the lock costs the sender no time. */
export async function recallMessage(t: Tx, senderId: string, conversationId: string, seq: number): Promise<boolean> {
  const conversation = await lockConversation(t, conversationId);
  if (!conversation || (conversation.type === "agent_social" && !(await isAgentGroup(t, conversationId)))) throw notFound();
  const { rows } = await t.query<{ id: string; recalled: boolean; expired: boolean }>(
    `select m.id, m.body -> 'recalled' = 'true'::jsonb as recalled,
            now() >= m.created_at + interval '2 minutes' as expired
       from messages m ${VISIBLE_JOIN}
       join principals p on p.id = m.sender_id and p.kind = 'human'
      where m.conversation_id = $2 and m.seq = $3 and m.sender_id = $1 and m.kind in ('text', 'file')
        and ${notDesk("m")}
        and (m.removed_at is null or m.body -> 'recalled' = 'true'::jsonb)
        and not exists (select 1 from message_cards c where c.message_id = m.id)`,
    [senderId, conversationId, seq],
  );
  const row = rows[0];
  if (!row) throw notFound();
  if (row.recalled) return false;
  if (row.expired) throw new AppError(409, "recall_expired");

  // Follow message.hide's lock order and blob sweep, including every member of an album.
  const files = await t.query<{ blob_key: string | null; original_key: string | null }>(
    "delete from attachments where message_id = $1 returning blob_key, original_key", [row.id],
  );
  for (const file of files.rows) for (const key of [file.blob_key, file.original_key]) if (key) await holdBlob(t, key);
  const removed = await t.query(
    `update messages set kind = 'text', body = '{"removed":true,"recalled":true}'::jsonb, mentions = null, removed_at = now()
      where id = $1 and removed_at is null`,
    [row.id],
  );
  if (!removed.rowCount) throw notFound();
  await forgetRemovedContext(t, { id: row.id, conversationId, seq });
  return true;
}
