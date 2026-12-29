import { forgetReplyInputs } from "../agents/conversation.ts";
import { forgetTimersOf, TIMER_OF_RECALLED, TIMER_OF_REMOVED } from "../agents/timers/store.ts";
import type { BlobStore } from "../attachments/blob.ts";
import { discardBlob, holdBlob, type BlobLog } from "../attachments/pending.ts";
import type { Queryable, Tx } from "../db.ts";
import { forgetAskedFrom } from "../errands/askback.ts";
import { forgetHeard, type NoticeChanged } from "../memory/heard-notices.ts";
import { forwardedText } from "./forwarded.ts";
import { postingRun } from "./read.ts";
import { attachmentsOf, MESSAGE_COLUMNS, toStored, type MessageRow, type StoredMessage } from "./model.ts";

/** Hold every file (or those of `ids` alone) before changing its message. A failed delete or a crash after commit leaves it for the sweep. */
export async function removeAttachments(t: Tx, messageId: string, ids: readonly string[] | null = null) {
  // Locked in the order a forward takes them (attachments/store.ts `shareAttachments`): an album recalled as it is passed on waits, or is waited for.
  await t.query("select 1 from attachments where message_id = $1 order by id for update", [messageId]);
  const { rows } = await t.query<{ blob_key: string | null; original_key: string | null }>(
    "delete from attachments where message_id = $1 and ($2::uuid[] is null or id = any($2::uuid[])) returning blob_key, original_key", [messageId, ids],
  );
  const keys = rows.flatMap(f => [f.blob_key, f.original_key]).filter(k => k !== null);
  for (const key of keys) await holdBlob(t, key);
  return { count: rows.length, keys };
}

/** Only after the transaction that removed the references has committed. */
export async function discardRemovedFiles(deps: { db: Queryable; blobs: BlobStore }, keys: string[], log: BlobLog): Promise<void> {
  for (const key of keys) await discardBlob(deps, key, log);
}

/**
 * The files `ids` leave the message `messageId`, which stays with its words and its other files (`message.hide {files}`): the message as it
 * is then. A mark stands in the place of each (model.ts `removedFilesOf`); one with no file left is a message of words, but a forward
 * stays one: its words are not its sender's. An Agent's own
 * reply also loses what its tools were given and gave, which may hold the file it wrote, and the summaries of it are made again: they may
 * name the file. What came of its words stands, as they do. `whole`: those files are all there is to it (no words, no question, no draft
 * of a persona), or it is gone already, so the whole message is to go. `unknown`: one of `ids` is no file of it; nothing changed.
 */
export async function takeOutFiles(t: Tx, messageId: string, ids: readonly string[]): Promise<StoredMessage | "whole" | "unknown"> {
  const read = await t.query<MessageRow>(`select ${MESSAGE_COLUMNS} from messages m where m.id = $1 for update`, [messageId]);
  const m = read.rows[0] ? toStored(read.rows[0]) : null;
  if (m === null || m.body.removed === true) return "whole";
  const files = attachmentsOf(m.body);
  if (ids.some((id) => !files.some((f) => f.id === id))) return "unknown";
  const left = files.filter((f) => !ids.includes(f.id));
  const { attachments: several, card, proposalId } = m.body as { attachments?: unknown; card?: unknown; proposalId?: unknown };
  const words = m.kind === "forward" ? forwardedText(m.body) : m.body.text;
  if (left.length === 0 && (typeof words !== "string" || words.trim() === "") && card === undefined && proposalId === undefined) return "whole";
  for (const f of files.filter((x) => ids.includes(x.id))) {
    const mark = JSON.stringify({ id: f.id, inline: f.inline, removed: true });
    if (Array.isArray(several)) await t.query("update messages set body = jsonb_set(body, array['attachments', $2::int::text], $3::jsonb) where id = $1", [messageId, several.indexOf(f), mark]);
    else await t.query("update messages set body = jsonb_set(body, '{attachment}', $2::jsonb) where id = $1", [messageId, mark]);
  }
  const { rows } = await t.query<MessageRow>(
    `update messages m set body = m.body - 'toolCalls', kind = case when m.kind = 'file' and $2 then 'text' else m.kind end where m.id = $1 returning ${MESSAGE_COLUMNS}`,
    [messageId, left.length === 0],
  );
  await forgetSummaries(t, m);
  return toStored(rows[0]!);
}

/** The summaries that cover message `m`: they are written again without it. One places an Agent's answer at the question it answered. */
async function forgetSummaries(t: Tx, m: Pick<StoredMessage, "id" | "conversationId" | "seq">): Promise<void> {
  const place = (await t.query<{ place: string }>(
    `select coalesce(r.covers_seq, m.seq)::text as place from messages m left join agent_runs r on ${postingRun("m", "r")} where m.id = $1`,
    [m.id],
  )).rows[0]?.place;
  await t.query("delete from conversation_summaries where conversation_id = $1 and upto_seq >= least($2::bigint, $3::bigint)", [m.conversationId, m.seq, place ?? m.seq]);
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
  await forgetSummaries(t, m);

  if (m.senderId === null) return { notices: [], timers };
  await t.query("delete from agent_hearsay where conversation_id = $1 and speaker_id = $2 and said_at = $3", [m.conversationId, m.senderId, m.createdAt]);
  const notices = await forgetHeard(t, { conversationId: m.conversationId, speakerId: m.senderId, saidAt: m.createdAt.toISOString() },
    m.recalled ? "（已撤回）" : HEARSAY_REMOVED_TEXT, m.recalled ? "听说的一句话已被撤回" : HEARD_REMOVED);
  return { notices, timers };
}
