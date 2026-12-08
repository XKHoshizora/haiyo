import type { Queryable } from "../db.ts";
import { listAgentNotes, listOwnerNotes, type Note, type NoteKind } from "./store.ts";
import { CHANGE_KEEP_DAYS } from "./sweep.ts";

/**
 * 最近学到的 (docs/design/2026-12-08-knows-you-better.md, T0.1): what an Agent really learned lately, for its owner alone. No model and
 * no ledger of its own: it is read from what is already kept — the record of changes (`memory_changes`, kept `CHANGE_KEEP_DAYS` days)
 * and the notes themselves.
 *
 * Learned is: a review's (`phase = 'rest'`) applied `add` or `replace` by this Agent whose note is STILL THERE, and a note the owner
 * typed (`origin = 'owner'`) in the same days. Never learned: anything a dream did (its merges, rewrites, splits and locks tidy what
 * was known already), a review's merge, lock or `seen`, a change that was undone or still waits for the owner, and a confirmed piece of
 * hearsay (someone else's words). A note that is gone — undone, forgotten, merged away — is gone from here too, so nothing shown
 * outlives its note; with memory switched off nothing is shown at all.
 */

export interface LearnedItem {
  kind: NoteKind;
  noteId: string;
  /** The note as it reads NOW (never an older wording). */
  text: string;
  vault: boolean;
  /** A review wrote it new, a review corrected it, or the owner typed it. */
  how: "add" | "replace" | "manual";
  /** When: the change took effect, or the owner typed it. */
  at: Date;
  /** The change that can still be undone (`POST …/memory/changes/:changeId/undo`); null for a note the owner typed: that one is only forgotten. */
  changeId: string | null;
}

export interface Learned {
  items: LearnedItem[];
  /** How many of `items` are notes first written in the last seven days (by the note's own `created_at`: tidying never makes it more). */
  week: number;
}

/** A week, in ms: what 这周 counts over. */
const WEEK_MS = 7 * 86_400_000;

const key = (kind: string, id: string): string => `${kind}|${id}`;

type Learner = { id: string; ownerId: string; memory: boolean; sharedNotes: boolean };

/** What `agent` learned in the last `CHANGE_KEEP_DAYS` days, newest first; empty when its memory is off. Reads only. */
export async function recentLearned(q: Queryable, agent: Learner, now: Date): Promise<Learned> {
  const items = await read(q, agent, now);
  return { items: items.map(({ createdAt: _c, ...item }) => item), week: items.filter((i) => thisWeek(i, now)).length };
}

/** Of what `recentLearned` lists, the notes first written in the last seven days — exactly the ones its `week` counts (the week's note, digest.ts). */
export async function learnedThisWeek(q: Queryable, agent: Learner, now: Date): Promise<LearnedItem[]> {
  return (await read(q, agent, now)).filter((i) => thisWeek(i, now)).map(({ createdAt: _c, ...item }) => item);
}

const thisWeek = (i: { createdAt: Date }, now: Date): boolean => i.createdAt.getTime() > now.getTime() - WEEK_MS;

async function read(q: Queryable, agent: Learner, now: Date): Promise<Array<LearnedItem & { createdAt: Date }>> {
  if (!agent.memory) return [];
  // In sequence: `q` may be one transaction client.
  const notes: Note[] = [...(agent.sharedNotes ? await listOwnerNotes(q, agent.ownerId) : []), ...(await listAgentNotes(q, agent.id))];
  const { rows } = await q.query<{ change_id: string; at: Date; how: "add" | "replace"; kind: string; note_id: string }>(
    `select c.id as change_id, coalesce(c.resolved_at, c.created_at) as at, o ->> 'op' as how, o ->> 'kind' as kind, o ->> 'noteId' as note_id
       from memory_changes c, jsonb_array_elements(c.ops) o
      where c.agent_id = $1 and c.owner_id = $2 and c.phase = 'rest' and c.status = 'applied'
        and coalesce(c.resolved_at, c.created_at) > $3::timestamptz - $4::int * interval '1 day'
        and o ->> 'op' in ('add', 'replace') and o ->> 'noteId' is not null
      order by at desc, c.id`,
    [agent.id, agent.ownerId, now, CHANGE_KEEP_DAYS],
  );
  // The newest change of each note is the one shown (and the one its undo takes back).
  const latest = new Map<string, (typeof rows)[number]>();
  for (const r of rows) if (!latest.has(key(r.kind, r.note_id))) latest.set(key(r.kind, r.note_id), r);
  const since = now.getTime() - CHANGE_KEEP_DAYS * 86_400_000;
  const items: Array<LearnedItem & { createdAt: Date }> = [];
  for (const n of notes) {
    const change = latest.get(key(n.kind, n.id));
    if (change) items.push({ kind: n.kind, noteId: n.id, text: n.text, vault: n.vault, how: change.how, at: change.at, changeId: change.change_id, createdAt: n.createdAt });
    else if (n.origin === "owner" && n.createdAt.getTime() > since) items.push({ kind: n.kind, noteId: n.id, text: n.text, vault: n.vault, how: "manual", at: n.createdAt, changeId: null, createdAt: n.createdAt });
  }
  items.sort((a, b) => b.at.getTime() - a.at.getTime() || a.noteId.localeCompare(b.noteId));
  return items;
}
