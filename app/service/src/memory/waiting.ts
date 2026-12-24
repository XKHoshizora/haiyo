import type { Queryable } from "../db.ts";
import type { PipelineDeps } from "./pipeline.ts";
import { judgeConfigured, lateVerdict } from "./sort.ts";
import { count } from "./stats.ts";
import { WAITING, type NoteKind } from "./store.ts";
import { lockRoom, settleWaiting, waitingNote, type Room } from "./write.ts";
import { didOpen } from "../words/lock.ts";

/**
 * A note nobody could judge is not a note judged private. While the judgement model does not answer (it is away, or a day's limit is
 * reached) a new note goes into the vault (sort.ts `sortNote`) and is marked as waiting there. This judges such a note once somebody can:
 * one that may be shared leaves the vault by itself, one found private or unsure stays, and either way it waits no more. Nobody is asked
 * or told, and no change is recorded: it is the same note, now where it would have gone had the judgement answered at once.
 *
 * It never opens a note that was judged, that the owner put in the vault, locked, or has written to since, nor one the owner is being asked
 * about (an `unlock` card: their answer decides). The mark holds only for the very version of the note it was written with (migration
 * 172), and the note is read again under its room's lock before anything is written (`settleWaiting`).
 *
 * It runs at the end of the sweep that looks for dreams (dream.ts), every `MEMORY.dreamSweepMs`: one request a note, one after another,
 * the oldest first whoever's it is, within half of the owner's judgements of the day and half of memory's of the site's (`lateVerdict`), so
 * that what is written today is still judged at once. One owner's half used up leaves the others' notes their turn. Anything else that
 * leaves a note without a verdict ends the pass until the next sweep: while the model is away that is one request a sweep. So does the time
 * between two sweeps, once a pass has taken it. Nothing is given up on: a note waits until it is judged.
 */

interface Waiting {
  kind: NoteKind;
  id: string;
  /** Whose room it is in: the owner's, or the Agent's. */
  room: string;
  owner_id: string;
}

/** SQL: the owner (`owner`) has the say about the note (`note`, its id as text), not a judgement: all their new notes go into the vault, or an open card asks them to take this one out. */
const OWNERS_SAY = (owner: string, note: string): string =>
  `(exists (select 1 from accounts acc where acc.principal_id = ${owner} and acc.new_notes = 'vault')
    or exists (select 1 from memory_changes c
                where c.owner_id = ${owner} and c.status = 'pending' and c.ops @> jsonb_build_array(jsonb_build_object('op', 'unlock', 'noteId', ${note}))))`;

/**
 * Every waiting note that may be judged now, the oldest first: of an owner with an Agent that remembers and reads that room (as for a
 * dream, `liveAgents`), and that is not theirs to say (`OWNERS_SAY`).
 */
async function waitingNotes(q: Queryable): Promise<Waiting[]> {
  const { rows } = await q.query<Waiting>(
    `select w.kind, w.id, w.room, w.owner_id
       from (select 'owner' as kind, id, owner_id as room, owner_id, created_at from owner_notes where ${WAITING}
             union all
             select 'self', n.id, n.agent_id, p.owner_id, n.created_at
               from (select id, agent_id, created_at from agent_notes where ${WAITING}) n join principals p on p.id = n.agent_id) w
      where exists (select 1 from agents a join principals p on p.id = a.principal_id
                     where p.owner_id = w.owner_id and a.memory and not a.paused and a.deleted_at is null
                       and case when w.kind = 'owner' then a.shared_notes else a.principal_id = w.room end)
        and not ${OWNERS_SAY("w.owner_id", "w.id::text")}
      order by w.created_at, w.id`,
  );
  return rows;
}

/**
 * One pass. `unanswered` is what the scheduler remembers between two (`DreamState`): the notes whose request failed the last time. They go
 * last, so that a note no answer ever comes for holds up nobody else's, and the one request a sweep that finds the model still away is not
 * always the same owner's.
 */
export async function sortWaiting(deps: Pick<PipelineDeps, "db" | "judge" | "config" | "log" | "now">, closing: AbortSignal, unanswered: Set<string>): Promise<void> {
  const { db, judge, config, log } = deps;
  if (!judgeConfigured(deps)) return;
  const until = deps.now() + config.memory.dreamSweepMs;
  const waiting = await waitingNotes(db);
  const failed = waiting.filter((w) => unanswered.has(w.id));
  // What waits no more is forgotten.
  unanswered.clear();
  for (const w of failed) unanswered.add(w.id);
  /** The owners whose half of the day is used up. */
  const spent = new Set<string>();
  let opened = 0;
  let kept = 0;
  try {
    for (const w of [...waiting.filter((x) => !unanswered.has(x.id)), ...failed]) {
      if (closing.aborted || deps.now() >= until) return;
      if (spent.has(w.owner_id)) continue;
      const room: Room = w.kind === "owner" ? { kind: "owner", ownerId: w.room } : { kind: "self", agentId: w.room };
      // As it is now: it may have been deleted, locked or written again while the ones before it were asked about.
      const note = await waitingNote(db, room, w.id);
      // (One whose words did not open waits on: a judgement of the sentence that stands for them says nothing of them.)
      if (note === null || !didOpen(note.text)) continue;
      const got = await lateVerdict({ db, judge, config, log, ownerId: w.owner_id }, note.text, w.kind, closing);
      if (got.verdict === null) {
        if (got.why === "owner_limit") {
          spent.add(w.owner_id);
          continue;
        }
        if (got.asked && got.why === "failed") unanswered.add(w.id);
        return;
      }
      const { verdict } = got;
      const settled = await db.tx(async (t) => {
        await lockRoom(t, room);
        // Asked again under the lock: since the notes were listed the owner may have been asked about it, or have chosen the vault for all
        // their new ones. Then it is theirs to say.
        const { rows } = await t.query<{ theirs: boolean }>(`select ${OWNERS_SAY("$1::uuid", "$2::text")} as theirs`, [w.owner_id, w.id]);
        return !rows[0]!.theirs && settleWaiting(t, room, w.id, note.version, verdict);
      });
      unanswered.delete(w.id);
      if (!settled) continue;
      if (verdict.vault) kept++;
      else opened++;
    }
  } finally {
    count(db, "sort_late_opened", opened);
    count(db, "sort_late_kept", kept);
  }
}
