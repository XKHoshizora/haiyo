import type { Queryable } from "../db.ts";
import { exactTs } from "./write.ts";

/**
 * An Agent's mentions of what it learned, the reading half (memory/digest.ts says the whole of it): how one stands NOW. Kept apart from
 * digest.ts, which writes them (and so imports the pipeline), because messages/read.ts imports this and the imports of the pipeline lead
 * back to read.ts. Reads only; never logs the words or a note.
 */

/**
 * SQL, digest alias `d`: a note it rests on is gone (its item went with its note), is in the vault, or is not the very version the words
 * were made from (`exactTs`, as memory/used.ts holds a reply to it) — its words may say what is no longer so, or no longer to be said.
 * Never "changed since": undoing a change puts the note's earlier `updated_at` back with its earlier text, and back into the vault.
 */
export const staleSql = (d: string): string =>
  `((select count(*) from lesson_digest_items i where i.digest_id = ${d}.id) < ${d}.items_total
    or exists (select 1 from lesson_digest_items i join owner_notes n on n.id = i.owner_note_id where i.digest_id = ${d}.id and (n.vault or ${exactTs("n.updated_at")} is distinct from i.version))
    or exists (select 1 from lesson_digest_items i join agent_notes n on n.id = i.agent_note_id where i.digest_id = ${d}.id and (n.vault or ${exactTs("n.updated_at")} is distinct from i.version)))`;

/** A digest as its owner is sent it (messages/read.ts): the words when they still hold, the notes still there, how many of them are in the vault. */
export interface DigestCard {
  ownerId: string;
  text: string | null;
  items: Array<{ kind: "owner" | "self"; id: string; text: string }>;
  vault: number;
  /** The Agent was told 以后不用说. */
  muted: boolean;
}

/**
 * The digests `ids` name, by id, as they stand now — THE one reader of `lesson_digests` and `lesson_digest_items` for anyone outside
 * this file, called only for the `learned_week` notices of an Agent's own conversation. A digest that is gone (memory was switched off,
 * the account deleted), whose Agent keeps no notes now, or of which no note is left has no entry: its notice is sent to nobody.
 */
export async function digestCardsOf(q: Queryable, ids: readonly string[]): Promise<Map<string, DigestCard>> {
  const out = new Map<string, DigestCard>();
  if (ids.length === 0) return out;
  const { rows } = await q.query<{ id: string; owner_id: string; text: string | null; muted: boolean; items: Array<{ kind: "owner" | "self"; id: string; text: string; vault: boolean }> }>(
    `select d.id, d.owner_id, case when ${staleSql("d")} then null else d.text end as text, not a.learned_digest as muted,
            (select coalesce(jsonb_agg(jsonb_build_object('kind', x.kind, 'id', x.id, 'text', x.text, 'vault', x.vault) order by x.created_at, x.id), '[]'::jsonb)
               from (select 'owner' as kind, n.id, n.text, n.vault, n.created_at from lesson_digest_items i join owner_notes n on n.id = i.owner_note_id and n.owner_id = d.owner_id where i.digest_id = d.id
                     union all
                     select 'self', n.id, n.text, n.vault, n.created_at from lesson_digest_items i join agent_notes n on n.id = i.agent_note_id and n.agent_id = d.agent_id where i.digest_id = d.id) x) as items
       from lesson_digests d join agents a on a.principal_id = d.agent_id
      where d.id = any($1::uuid[]) and a.memory and a.deleted_at is null`,
    [ids],
  );
  for (const r of rows) {
    if (r.items.length === 0) continue;
    out.set(r.id, {
      ownerId: r.owner_id,
      text: r.text,
      items: r.items.filter((i) => !i.vault).map((i) => ({ kind: i.kind, id: i.id, text: i.text })),
      vault: r.items.filter((i) => i.vault).length,
      muted: r.muted,
    });
  }
  return out;
}
