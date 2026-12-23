import type { Db } from "../../src/db.ts";
import { sealBody } from "../../src/words/lock.ts";

/** Whether a statement looks at a batch of messages for a search (src/messages/search.ts `readBatch`). */
export const looks = (sql: string): boolean => sql.includes("as chat (id, at, seq, few)");

/** The chats such a statement names. */
export const chatsOf = (batch: { params: readonly unknown[] }): string[] => [...(batch.params.at(-4) as string[])].sort();

/** Every message as it lies on a site whose words are locked. What anybody reads is the same as before. */
export async function lockMessages(db: Db): Promise<void> {
  const { rows } = await db.query<{ id: string; body: unknown }>("select id::text, body from messages");
  await db.query("update messages m set body = l.body from unnest($1::bigint[], $2::jsonb[]) as l (id, body) where m.id = l.id", [rows.map((r) => r.id), rows.map((r) => JSON.stringify(sealBody(r.body)))]);
}
