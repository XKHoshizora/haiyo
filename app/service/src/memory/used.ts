import type { Queryable } from "../db.ts";
import { postingRun } from "../messages/model.ts";
import type { NoteKind } from "./store.ts";
import { exactTs } from "./write.ts";

/**
 * 用上了 (docs/design/2026-12-08-knows-you-better.md, T0.3): the first reply of an Agent, in its owner's OWN conversation with it, that
 * used a note it had just learned. A review's claim (`{"op":"used"}`, memory/ops.ts) is never taken on its word: a review is only offered
 * the pairs that can be true (`usable`), and a mark is written only when the program can prove that the run which posted that reply
 * carried this note at this version (`agent_runs.shown_notes`, written at its admission — T0.2). One row a note (`note_uses`, migration
 * 119): the first time only. Pointers only, no text; the rows go with their note, their message, their Agent.
 *
 * `note_uses` has ONE reader for a person, `usedNotesOf` below, for the owner's own conversation alone (messages/read.ts, and only with
 * `MEMORY.learn.used` "on"). Nothing else shows it: no group, no social reply, no errand, no prompt.
 */

/** A claim a review made: note `kind`/`noteId` was used by the Agent's message at `seq` of its own conversation. */
export interface UseClaim {
  kind: NoteKind;
  noteId: string;
  seq: number;
}

type Learner = { id: string; ownerId: string };

/**
 * SQL, THE proof: which notes without a mark yet each of the Agent's replies was given, at the version the note still has. `$1` the
 * Agent, `$2` its own conversation with its owner (a caller passes no other), `$3` the owner, `$4` the replies' seqs. A reply is this
 * Agent's own text message, posted by the reply run its `client_txn` names, whose `shown_notes` lists the note with exactly the note's
 * `updated_at` as it is now (`exactTs`, to the microsecond) — the note read in its owner's room or the Agent's own.
 */
const GIVEN = `select m.seq, m.id as message_id, s ->> 'kind' as kind, n.id as note_id, n.created_at, coalesce(run.call_seqs, array[run.covers_seq]) as answers
   from messages m
   join agent_runs run on ${postingRun("m", "run")} and m.client_txn = run.id::text
   cross join lateral jsonb_array_elements(case when jsonb_typeof(run.shown_notes) = 'array' then run.shown_notes else '[]'::jsonb end) s
   join lateral (
     select o.id, o.created_at from owner_notes o
      where s ->> 'kind' = 'owner' and o.owner_id = $3 and o.id::text = s ->> 'id' and ${exactTs("o.updated_at")} = s ->> 'version'
     union all
     select g.id, g.created_at from agent_notes g
      where s ->> 'kind' = 'self' and g.agent_id = $1 and g.id::text = s ->> 'id' and ${exactTs("g.updated_at")} = s ->> 'version'
   ) n on true
  where m.conversation_id = $2 and m.seq = any($4::bigint[]) and m.sender_id = $1 and m.kind = 'text'
    and not exists (select 1 from note_uses u where u.owner_note_id = n.id or u.agent_note_id = n.id)`;

/**
 * What a review may be asked about: of the Agent's `replies` (their seqs), which was given (`GIVEN`) which NEWLY LEARNED note. Learned since
 * `since` is what 最近学到的 calls learned (memory/learned.ts): the note was first written then, or a review corrected it then. Never
 * merely touched: a dream's rewrite, a merge, a lock or a change of language gives an old note a new `updated_at` and teaches nothing,
 * and 「用上了刚记下的」 under a reply would be untrue of it.
 *
 * Only a reply whose every line it answers (its run's `call_seqs`) is among `held`, the seqs of what the review's window holds: whether
 * the owner had just said the fact themselves can only be told with those lines in view. A window ends at the owner's last line and the
 * next one starts after it, so a reply is judged by one review and never again without them; nor is it when a window begins between two
 * lines it answers, or one of them was taken back. A message that answers no line (the Agent spoke of its own accord) is in no such window.
 */
export async function usable(q: Queryable, agent: Learner, conversationId: string, replies: readonly number[], held: readonly number[], since: Date): Promise<UseClaim[]> {
  if (replies.length === 0) return [];
  const { rows } = await q.query<{ seq: string; kind: NoteKind; note_id: string }>(
    `select g.seq::text as seq, g.kind, g.note_id from (${GIVEN}) g
      where cardinality(g.answers) > 0 and g.answers <@ $6::bigint[]
        and (g.created_at > $5
          or exists (select 1 from memory_changes c cross join lateral jsonb_array_elements(c.ops) op
                      where c.owner_id = $3 and c.status = 'applied' and c.phase = 'rest' and coalesce(c.resolved_at, c.created_at) > $5
                        and op ->> 'op' = 'replace' and op ->> 'noteId' = g.note_id::text))
      order by g.seq`,
    [agent.id, conversationId, agent.ownerId, replies, since, held],
  );
  return rows.map((r) => ({ kind: r.kind, noteId: r.note_id, seq: Number(r.seq) }));
}

/**
 * Writes the marks among `claims` that can be proved NOW, in the caller's transaction (the review's, the Agent locked); how many were
 * written (`marked`) and how many were not (`refused`: the note changed, went or was marked while the model was answering). One
 * statement proves and writes.
 */
export async function markUsed(q: Queryable, agent: Learner, conversationId: string, claims: ReadonlyArray<UseClaim>): Promise<{ marked: number; refused: number }> {
  if (claims.length === 0) return { marked: 0, refused: 0 };
  const { rowCount } = await q.query(
    `insert into note_uses (owner_note_id, agent_note_id, message_id, agent_id)
     select case when g.kind = 'owner' then g.note_id end, case when g.kind = 'self' then g.note_id end, g.message_id, $1
       from (${GIVEN}) g join unnest($5::text[], $6::uuid[], $4::bigint[]) as c (kind, id, seq) on c.kind = g.kind and c.id = g.note_id and c.seq = g.seq
     on conflict do nothing`,
    [agent.id, conversationId, agent.ownerId, claims.map((c) => c.seq), claims.map((c) => c.kind), claims.map((c) => c.noteId)],
  );
  const marked = rowCount ?? 0;
  return { marked, refused: claims.length - marked };
}

/** A used note as its owner is shown it under the reply: in the words the reply was given, with its version for what they do to it there. */
export interface UsedNote {
  kind: NoteKind;
  id: string;
  text: string;
  updatedAt: string;
}

/**
 * THE reader of `note_uses` for a person: for each reader among `readerIds` and each message among `messageIds`, the notes that reply
 * was the first to use — only for the owner of the Agent that sent it, only in that Agent's own conversation with them
 * (`agent_conversations`), only while the Agent keeps notes, each note read in the reader's own room or that Agent's. By
 * `reader|message`.
 *
 * Only while the note is still the version the reply was given (its run's `shown_notes`, as a social reply's `shownNotes` are read): a
 * mark says a reply used these words, so a note edited, tidied or merged since would make it say the reply used words it never saw. A
 * note that is gone has no row any more.
 */
export async function usedNotesOf(q: Queryable, readerIds: ReadonlyArray<string>, messageIds: ReadonlyArray<string>): Promise<Map<string, UsedNote[]>> {
  const out = new Map<string, UsedNote[]>();
  if (readerIds.length === 0 || messageIds.length === 0) return out;
  const { rows } = await q.query<{ reader_id: string; message_id: string; kind: NoteKind; id: string; text: string; updated_at: Date }>(
    `select a.owner_id as reader_id, u.message_id::text as message_id, n.kind, n.id, n.text, n.updated_at
       from note_uses u
       join principals a on a.id = u.agent_id and a.owner_id = any($1::uuid[])
       join agents keeps on keeps.principal_id = u.agent_id and keeps.memory
       join messages m on m.id = u.message_id and m.sender_id = u.agent_id
       join agent_conversations ac on ac.agent_id = u.agent_id and ac.conversation_id = m.conversation_id
       join agent_runs run on ${postingRun("m", "run")} and m.client_txn = run.id::text
       join lateral (
         select 'owner' as kind, o.id, o.text, o.updated_at, ${exactTs("o.updated_at")} as version from owner_notes o where o.id = u.owner_note_id and o.owner_id = a.owner_id
         union all
         select 'self', g.id, g.text, g.updated_at, ${exactTs("g.updated_at")} from agent_notes g where g.id = u.agent_note_id and g.agent_id = u.agent_id
       ) n on run.shown_notes @> jsonb_build_array(jsonb_build_object('kind', n.kind, 'id', n.id, 'version', n.version))
      where u.message_id = any($2::bigint[])
      order by u.created_at, n.id`,
    [readerIds, messageIds],
  );
  for (const r of rows) {
    const key = `${r.reader_id}|${r.message_id}`;
    out.set(key, [...(out.get(key) ?? []), { kind: r.kind, id: r.id, text: r.text, updatedAt: r.updated_at.toISOString() }]);
  }
  return out;
}
