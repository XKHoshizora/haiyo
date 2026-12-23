import type { Queryable } from "../db.ts";
import type { NoteKind } from "./store.ts";
import { CHANGE_KEEP_DAYS } from "./sweep.ts";
import { listRoomVersioned } from "./write.ts";

/**
 * 最近学到的 (docs/design/2026-12-08-knows-you-better.md, T0.1): what an Agent really learned lately, for its owner alone. No model and
 * no ledger of its own: it is read from what is already kept — the record of changes (`memory_changes`, kept `CHANGE_KEEP_DAYS` days)
 * and the notes themselves.
 *
 * Learned is: a review's (`phase = 'rest'`) applied `add` or `replace` by this Agent whose note is STILL THERE, and what the owner typed
 * in the same days: a note of theirs (`origin = 'owner'`), or a learned one whose words they rewrote by hand since. Never learned:
 * anything a dream did (its merges, rewrites, splits and locks tidy what was known already), a review's merge, lock or `seen`, a change
 * that was undone or still waits for the owner, and a confirmed piece of hearsay (someone else's words). A note that is gone — undone,
 * forgotten, merged away — is gone from here too, so nothing shown outlives its note; with memory switched off nothing is shown at all.
 */

export interface LearnedItem {
  kind: NoteKind;
  noteId: string;
  /** The note as it reads NOW (never an older wording). */
  text: string;
  /** The version `text` is, from the same read (write.ts `exactTs`): what a mention of it is held to (memory/digest.ts). */
  version: string;
  /** When the note was last written: what a 删除 on the page is held to (routes.ts `mustBeAsShown`). */
  updatedAt: Date;
  vault: boolean;
  /** A review wrote it new, a review corrected it, or the owner typed it (also over what a review had written). */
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

/** One change on record that wrote a note's words: what it found and what it left, and whether it is this Agent learning (a review's add or correction). */
interface Write {
  change_id: string;
  at: Date;
  how: "add" | "replace";
  before: string | null;
  after: string | null;
  learned: boolean;
}

/**
 * Whether the owner typed over what the oldest of `writes` (newest first) left: every other change of a note's words is on record, so where
 * one did not leave the words the next one found — or, the newest, the words the note has now — the owner's own hand did (routes.ts `edit`).
 */
const typedSince = (text: string, writes: readonly Write[]): boolean =>
  writes.some((w, i) => {
    const next = i === 0 ? text : writes[i - 1]!.before;
    return w.after !== null && next !== null && w.after !== next;
  });

/** What `agent` learned in the last `CHANGE_KEEP_DAYS` days, newest first; empty when its memory is off. Reads only. */
export async function recentLearned(q: Queryable, agent: Learner, now: Date): Promise<Learned> {
  if (!agent.memory) return { items: [], week: 0 };
  // In sequence: `q` may be one transaction client.
  const notes = [...(agent.sharedNotes ? await listRoomVersioned(q, { kind: "owner", ownerId: agent.ownerId }) : []), ...(await listRoomVersioned(q, { kind: "self", agentId: agent.id }))];
  // Every change on record that wrote a note's words, whoever's: this Agent's own reviews' are what it learned, and all of them together
  // say whose words a note has now (`typedSince`).
  const { rows } = await q.query<Write & { kind: string; note_id: string }>(
    `select c.id as change_id, coalesce(c.resolved_at, c.created_at) as at, o ->> 'op' as how, o ->> 'kind' as kind, o ->> 'noteId' as note_id,
            o ->> 'before' as before, o ->> 'after' as after, c.agent_id = $1 and c.phase = 'rest' and o ->> 'op' <> 'merge' as learned
       from memory_changes c, jsonb_array_elements(c.ops) o
      where c.owner_id = $2 and c.status = 'applied'
        and coalesce(c.resolved_at, c.created_at) > $3::timestamptz - $4::int * interval '1 day'
        and o ->> 'op' in ('add', 'replace', 'merge') and o ->> 'noteId' is not null
      order by at desc, c.id`,
    [agent.id, agent.ownerId, now, CHANGE_KEEP_DAYS],
  );
  const writes = new Map<string, Write[]>();
  for (const r of rows) writes.set(key(r.kind, r.note_id), [...(writes.get(key(r.kind, r.note_id)) ?? []), r]);
  const since = now.getTime() - CHANGE_KEEP_DAYS * 86_400_000;
  const items: LearnedItem[] = [];
  let week = 0;
  for (const { note: n, version } of notes) {
    const written = writes.get(key(n.kind, n.id)) ?? [];
    // The newest it learned of each note is the one shown (and the one its undo takes back).
    const newest = written.findIndex((w) => w.learned);
    const change = written[newest];
    const item = { kind: n.kind, noteId: n.id, text: n.text, version, updatedAt: n.updatedAt, vault: n.vault };
    if (change && typedSince(n.text, written.slice(0, newest + 1))) items.push({ ...item, how: "manual", at: n.updatedAt, changeId: null });
    else if (change) items.push({ ...item, how: change.how, at: change.at, changeId: change.change_id });
    else if (n.origin === "owner" && n.createdAt.getTime() > since) items.push({ ...item, how: "manual", at: n.createdAt, changeId: null });
    else continue;
    if (n.createdAt.getTime() > now.getTime() - WEEK_MS) week++;
  }
  items.sort((a, b) => b.at.getTime() - a.at.getTime() || a.noteId.localeCompare(b.noteId));
  return { items, week };
}
