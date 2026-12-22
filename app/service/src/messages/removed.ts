import { forgetReplyInputs } from "../agents/conversation.ts";
import { forgetTimersOf, TIMER_OF_RECALLED, TIMER_OF_REMOVED } from "../agents/timers/store.ts";
import type { BlobStore } from "../attachments/blob.ts";
import { discardBlob, holdBlob, type BlobLog } from "../attachments/pending.ts";
import type { Queryable, Tx } from "../db.ts";
import { forgetAskedFrom } from "../errands/askback.ts";
import { forgetHeard, type NoticeChanged } from "../memory/heard-notices.ts";
import { postingRun } from "./read.ts";
import type { StoredMessage } from "./model.ts";

/** Hold every file before changing its message. A failed delete or a crash after commit leaves it for the sweep. */
export async function removeAttachments(t: Tx, messageId: string) {
  const { rows } = await t.query<{ blob_key: string | null; original_key: string | null }>(
    "delete from attachments where message_id = $1 returning blob_key, original_key", [messageId],
  );
  const keys = rows.flatMap(f => [f.blob_key, f.original_key]).filter(k => k !== null);
  for (const key of keys) await holdBlob(t, key);
  return { count: rows.length, keys };
}

/** Only after the transaction that removed the references has committed. */
export async function discardRemovedFiles(deps: { db: Queryable; blobs: BlobStore }, keys: string[], log: BlobLog): Promise<void> {
  for (const key of keys) await discardBlob(deps, key, log);
}

/** What a memory notice's line of a hearsay entry says once the message it was heard from is removed. */
export const HEARD_REMOVED = "听说的一句话已被管理员移除";
/** What an undo of a hearsay entry learned from a removed message would put back (never its words; the store wants at least a character). */
const HEARSAY_REMOVED_TEXT = "（已被管理员移除）";

/** What the caller tells the pages that are open, once it has committed. */
export interface Forgotten {
  /** Memory notices whose lines changed. */
  notices: NoticeChanged[];
  /** A timer set from it stopped: the conversation's timers are read again. */
  timers: boolean;
}

/**
 * A recall and an operator's removal invalidate the same derived context. Already saved notes have no
 * per-message attribution. Hearsay does, including its undo records and the linked lines in notices.
 * A summary places an Agent's answer at the question it answered, even when it was posted later.
 * A timer set from it stops, and an errand's ask forgets the names typed in it.
 */
export async function forgetRemovedContext(
  t: Tx, m: Pick<StoredMessage, "id" | "conversationId" | "seq" | "senderId" | "createdAt"> & { recalled?: boolean },
): Promise<Forgotten> {
  await forgetReplyInputs(t, m.conversationId, m.seq);
  const timers = await forgetTimersOf(t, m.conversationId, m.seq, m.recalled ? TIMER_OF_RECALLED : TIMER_OF_REMOVED);
  await forgetAskedFrom(t, m.conversationId, m.seq);
  await t.query("update image_generations set subject = '' where conversation_id = $1 and trigger_seq = $2 and subject <> ''", [m.conversationId, m.seq]);
  await t.query("delete from memory_flags where conversation_id = $1 and seq = $2", [m.conversationId, m.seq]);
  const place = (await t.query<{ place: string }>(
    `select coalesce(r.covers_seq, m.seq)::text as place from messages m left join agent_runs r on ${postingRun("m", "r")} where m.id = $1`,
    [m.id],
  )).rows[0]?.place;
  await t.query("delete from conversation_summaries where conversation_id = $1 and upto_seq >= least($2::bigint, $3::bigint)", [m.conversationId, m.seq, place ?? m.seq]);

  if (m.senderId === null) return { notices: [], timers };
  await t.query("delete from agent_hearsay where conversation_id = $1 and speaker_id = $2 and said_at = $3", [m.conversationId, m.senderId, m.createdAt]);
  const notices = await forgetHeard(t, { conversationId: m.conversationId, speakerId: m.senderId, saidAt: m.createdAt.toISOString() },
    m.recalled ? "（已撤回）" : HEARSAY_REMOVED_TEXT, m.recalled ? "听说的一句话已被撤回" : HEARD_REMOVED);
  return { notices, timers };
}
