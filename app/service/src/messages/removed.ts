import type { Tx } from "../db.ts";
import type { StoredMessage } from "./model.ts";

/** What a memory notice's line of a hearsay entry says once the message it was heard from is removed. */
export const HEARD_REMOVED = "听说的一句话已被管理员移除";
/** What an undo of a hearsay entry learned from a removed message would put back (never its words; the store wants at least a character). */
const HEARSAY_REMOVED_TEXT = "（已被管理员移除）";

/**
 * The words of a message an operator removed (src/admin/commands/reports.ts `message.hide`) leave every copy the site keeps of them
 * (the review of 2026-12-16, BLOCK 9; the owner's ruling): in the caller's transaction, after the message's own body is gone —
 * - a picture's record of the request (`image_generations.subject`, which a later reply's context and replay show its Agent);
 * - what other Agents heard from it in a group (`agent_hearsay`: the entries with its speaker and moment — notes learned only from it,
 *   retired), the text of those entries in their memory changes (an undo cannot bring it back) and in their owners' memory notices;
 * - the flags on it not yet heard (`memory_flags`), so nobody learns from it later;
 * - the summaries of the conversation that cover it (`conversation_summaries`: written again from what is left when next needed).
 * Messages that searched for it or cite it keep only references, which now open a removed message. Counts of what went.
 */
export async function forgetRemovedWords(t: Tx, m: Pick<StoredMessage, "conversationId" | "seq" | "senderId" | "createdAt">): Promise<{ hearsay: number }> {
  await t.query("update image_generations set subject = '' where conversation_id = $1 and trigger_seq = $2 and subject <> ''", [m.conversationId, m.seq]);
  await t.query("delete from memory_flags where conversation_id = $1 and seq = $2", [m.conversationId, m.seq]);
  await t.query("delete from conversation_summaries where conversation_id = $1 and from_seq <= $2 and upto_seq >= $2", [m.conversationId, m.seq]);
  if (m.senderId === null) return { hearsay: 0 };
  const heard = await t.query<{ id: string; text: string }>(
    "delete from agent_hearsay where conversation_id = $1 and speaker_id = $2 and said_at = $3 returning id::text, text",
    [m.conversationId, m.senderId, m.createdAt],
  );
  if (heard.rows.length === 0) return { hearsay: 0 };
  const ids = new Set(heard.rows.map((h) => h.id));
  const texts = heard.rows.map((h) => h.text);
  const changes = await t.query<{ id: string; ops: Array<Record<string, unknown>> }>(
    `select id::text, ops from memory_changes
      where exists (select 1 from jsonb_array_elements(ops) o where o ->> 'hearsayId' = any($1::text[])) for update`,
    [[...ids]],
  );
  for (const c of changes.rows) {
    const ops = c.ops.map((o) => (typeof o.hearsayId === "string" && ids.has(o.hearsayId) ? { ...o, text: HEARSAY_REMOVED_TEXT } : o));
    await t.query("update memory_changes set ops = $2::jsonb where id = $1", [c.id, JSON.stringify(ops)]);
  }
  if (changes.rows.length > 0) {
    const notices = await t.query<{ id: string; body: { lines?: unknown } & Record<string, unknown> }>(
      `select id::text, body from messages where kind = 'system' and body ->> 'event' = 'memory_changed' and body ->> 'changeId' = any($1::text[]) for update`,
      [changes.rows.map((c) => c.id)],
    );
    for (const n of notices.rows) {
      if (!Array.isArray(n.body.lines)) continue;
      const lines = n.body.lines.map((l) => (typeof l === "string" && texts.some((x) => l.includes(x)) ? HEARD_REMOVED : l));
      await t.query("update messages set body = $2::jsonb where id = $1", [n.id, JSON.stringify({ ...n.body, lines })]);
    }
  }
  return { hearsay: heard.rows.length };
}
