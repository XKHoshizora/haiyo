import type { Tx } from "../db.ts";
import { forgetHeard, type NoticeChanged } from "../memory/heard-notices.ts";
import { postingRun } from "./read.ts";
import type { StoredMessage } from "./model.ts";

/** What a memory notice's line of a hearsay entry says once the message it was heard from is removed. */
export const HEARD_REMOVED = "听说的一句话已被管理员移除";
/** What an undo of a hearsay entry learned from a removed message would put back (never its words; the store wants at least a character). */
const HEARSAY_REMOVED_TEXT = "（已被管理员移除）";

/** A recall leaves notes already saved alone. Both kinds of removal invalidate future conversation context. */
export async function forgetRemovedContext(t: Tx, m: Pick<StoredMessage, "id" | "conversationId" | "seq">): Promise<void> {
  await t.query("update image_generations set subject = '' where conversation_id = $1 and trigger_seq = $2 and subject <> ''", [m.conversationId, m.seq]);
  await t.query("delete from memory_flags where conversation_id = $1 and seq = $2", [m.conversationId, m.seq]);
  const place = (await t.query<{ place: string }>(
    `select coalesce(r.covers_seq, m.seq)::text as place from messages m left join agent_runs r on ${postingRun("m", "r")} where m.id = $1`,
    [m.id],
  )).rows[0]?.place;
  await t.query("delete from conversation_summaries where conversation_id = $1 and upto_seq >= least($2::bigint, $3::bigint)", [m.conversationId, m.seq, place ?? m.seq]);
}

/**
 * The words of a message an operator removed (src/admin/commands/reports.ts `message.hide`) leave every copy the site keeps of them
 * (the review of 2026-12-16, BLOCK 9, and its round 3; the owner's ruling): in the caller's transaction, after the message's own body is
 * gone —
 * - a picture's record of the request (`image_generations.subject`, which a later reply's context and replay show its Agent);
 * - what other Agents heard from it in a group: the hearsay entries with its speaker and moment (notes learned only from it, retired),
 *   and, wherever a link to it is kept, the text in their memory changes (an undo cannot bring it back) and the line in their owners'
 *   memory notices (memory/heard-notices.ts);
 * - the flags on it not yet heard (`memory_flags`), so nobody learns from it later;
 * - the summaries of the conversation that cover it, by the same place a summary reads it at (agents/summary/store.ts: a reply's place is
 *   the question its run answered): written again from what is left when next needed.
 * Messages that searched for it or cite it keep only references, which now open a removed message. Returns the notices changed, for
 * their owners' open pages.
 */
export async function forgetRemovedWords(t: Tx, m: Pick<StoredMessage, "id" | "conversationId" | "seq" | "senderId" | "createdAt">): Promise<NoticeChanged[]> {
  await forgetRemovedContext(t, m);
  if (m.senderId === null) return [];
  await t.query("delete from agent_hearsay where conversation_id = $1 and speaker_id = $2 and said_at = $3", [m.conversationId, m.senderId, m.createdAt]);
  return forgetHeard(t, { conversationId: m.conversationId, speakerId: m.senderId, saidAt: m.createdAt.toISOString() }, HEARSAY_REMOVED_TEXT, HEARD_REMOVED);
}
