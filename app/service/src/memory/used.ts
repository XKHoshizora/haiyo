import type { Queryable } from "../db.ts";
import { postingRun } from "../messages/read.ts";
import type { NoteKind } from "./store.ts";
import { exactTs } from "./write.ts";

/**
 * 用上了 (docs/design/2026-12-08-knows-you-better.md, T0.3): the first reply of an Agent, in its owner's OWN conversation with it, that
 * used a note it had just learned. A review's claim (`{"op":"used"}`, memory/ops.ts) is never taken on its word: a mark is written only
 * when the program can prove that the run which posted that reply carried this note at this version (`agent_runs.shown_notes`, written
 * at its admission — T0.2). One row a note (`note_uses`, migration 119): the first time only. Pointers only, no text; the rows go with
 * their note, their message, their Agent.
 *
 * `note_uses` has ONE reader, `usedNotesOf` below, for the owner's own conversation alone (messages/read.ts, and only with
 * `MEMORY.learn.used` "on"). Nothing else reads it: no group, no social reply, no errand, no prompt.
 */

/** A claim a review made: note `kind`/`noteId` was used by the Agent's message at `seq` of its own conversation. */
export interface UseClaim {
  kind: NoteKind;
  noteId: string;
  seq: number;
}

/**
 * Writes the marks among `claims` that can be proved, in the caller's transaction (the review's, the Agent locked); how many were
 * written (`marked`) and how many were refused because the reply's run was not shown that note at the version it has now (`refused`: no
 * such reply of this Agent's, a run that recorded nothing, a note changed or gone since). A note already marked is passed over, neither.
 *
 * One statement a claim proves and writes: the message is this Agent's own text reply at `seq` of `conversationId` (its own conversation
 * with its owner: the caller passes no other), posted by the reply run its `client_txn` names (never an acknowledgement), whose
 * `shown_notes` lists this note with exactly the note's `updated_at` as it is now (`exactTs`, to the microsecond) — the note read in its
 * owner's room (`ownerId`) or the Agent's own.
 */
export async function markUsed(
  q: Queryable,
  agent: { id: string; ownerId: string },
  conversationId: string,
  claims: ReadonlyArray<UseClaim>,
): Promise<{ marked: number; refused: number }> {
  const done = { marked: 0, refused: 0 };
  for (const c of claims) {
    const column = c.kind === "owner" ? "owner_note_id" : "agent_note_id";
    const had = await q.query(`select 1 from note_uses where ${column} = $1`, [c.noteId]);
    if ((had.rowCount ?? 0) > 0) continue;
    const note =
      c.kind === "owner"
        ? `select n.id, ${exactTs("n.updated_at")} as version from owner_notes n where n.id = $4 and n.owner_id = $5`
        : `select n.id, ${exactTs("n.updated_at")} as version from agent_notes n where n.id = $4 and n.agent_id = $1 and $5::uuid is not null`;
    const written = await q.query(
      `insert into note_uses (${column}, message_id, agent_id)
       select note.id, m.id, $1
         from messages m
         join agent_runs run on ${postingRun("m", "run")} and m.client_txn = run.id::text
         join (${note}) note on true
        where m.conversation_id = $2 and m.seq = $3 and m.sender_id = $1 and m.kind = 'text'
          and exists (
            select 1 from jsonb_array_elements(case when jsonb_typeof(run.shown_notes) = 'array' then run.shown_notes else '[]'::jsonb end) s
             where s ->> 'kind' = $6 and s ->> 'id' = note.id::text and s ->> 'version' = note.version)
       on conflict do nothing`,
      [agent.id, conversationId, c.seq, c.noteId, agent.ownerId, c.kind],
    );
    if ((written.rowCount ?? 0) > 0) done.marked++;
    else done.refused++;
  }
  return done;
}

/** A used note as its owner is shown it under the reply: the note as it reads now. */
export interface UsedNote {
  kind: NoteKind;
  id: string;
  text: string;
}

/**
 * THE reader of `note_uses`: for each reader among `readerIds` and each message among `messageIds`, the notes that reply was the first
 * to use — only for the owner of the Agent that sent it, only in that Agent's own conversation with them (`agent_conversations`), each
 * note read in the reader's own room or that Agent's. By `reader|message`. A note that is gone has no row any more.
 */
export async function usedNotesOf(q: Queryable, readerIds: ReadonlyArray<string>, messageIds: ReadonlyArray<string>): Promise<Map<string, UsedNote[]>> {
  const out = new Map<string, UsedNote[]>();
  if (readerIds.length === 0 || messageIds.length === 0) return out;
  const { rows } = await q.query<{ reader_id: string; message_id: string; kind: NoteKind; id: string; text: string }>(
    `select a.owner_id as reader_id, u.message_id::text as message_id, case when u.owner_note_id is null then 'self' else 'owner' end as kind,
            coalesce(o.id, g.id) as id, coalesce(o.text, g.text) as text
       from note_uses u
       join principals a on a.id = u.agent_id and a.owner_id = any($1::uuid[])
       join messages m on m.id = u.message_id and m.sender_id = u.agent_id
       join agent_conversations ac on ac.agent_id = u.agent_id and ac.conversation_id = m.conversation_id
       left join owner_notes o on o.id = u.owner_note_id and o.owner_id = a.owner_id
       left join agent_notes g on g.id = u.agent_note_id and g.agent_id = u.agent_id
      where u.message_id = any($2::bigint[]) and coalesce(o.id, g.id) is not null
      order by u.created_at, coalesce(o.id, g.id)`,
    [readerIds, messageIds],
  );
  for (const r of rows) {
    const key = `${r.reader_id}|${r.message_id}`;
    out.set(key, [...(out.get(key) ?? []), { kind: r.kind, id: r.id, text: r.text }]);
  }
  return out;
}
