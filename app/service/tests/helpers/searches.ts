import type { Db } from "../../src/db.ts";
import { MARK, seal, sealBody } from "../../src/words/lock.ts";

/** Whether a statement looks at a batch of messages for a search (src/messages/search.ts `readBatch`). */
export const looks = (sql: string): boolean => sql.includes("as chat (id, at, seq, few)");

/** The chats such a statement names. */
export const chatsOf = (batch: { params: readonly unknown[] }): string[] => [...(batch.params.at(-4) as string[])].sort();

/** Whether a column holds no locked words (`MARK`, src/words/lock.ts): what lies locked already is left as it is. */
const open = (column: string): string => `strpos(${column}::text, chr(${MARK.codePointAt(0)})) = 0`;

/** Every message as it lies on a site whose words are locked. What anybody reads is the same as before. */
export async function lockMessages(db: Db): Promise<void> {
  const { rows } = await db.query<{ id: string; body: unknown }>(`select id::text, body from messages where ${open("body")}`);
  const locked = rows.map((r) => ({ id: r.id, was: JSON.stringify(r.body), body: JSON.stringify(sealBody(r.body)) })).filter((r) => r.body !== r.was);
  if (locked.length > 0) await db.query("update messages m set body = l.body from unnest($1::bigint[], $2::jsonb[]) as l (id, body) where m.id = l.id", [locked.map((r) => r.id), locked.map((r) => r.body)]);
}

/** Every 备注名 as it lies there. */
export async function lockRemarks(db: Db): Promise<void> {
  const { rows } = await db.query<{ owner: string; target: string; remark: string }>(`select owner_id as owner, target_id as target, remark from contact_remarks where ${open("remark")}`);
  for (const r of rows) await db.query("update contact_remarks set remark = $3 where owner_id = $1 and target_id = $2", [r.owner, r.target, seal(r.remark)]);
}
