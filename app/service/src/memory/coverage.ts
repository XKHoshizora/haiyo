import type { Queryable } from "../db.ts";
import type { PipelineDeps } from "./pipeline.ts";
import { COVERED_FILLERS, coveredState, mayBeTold, NOTES_AT_LEAST, NOTES_PER_CALL, noteQuestions } from "./permit-questions.ts";
import { permitStandsSql, unaskedOf, UNASKED, writeCoverage, type Unasked } from "./permits.ts";
import { askAllOutcome, judgeConfigured, LATE_PART, type NoAnswer } from "./sort.ts";
import { count } from "./stats.ts";
import { listRoomExact } from "./write.ts";

/**
 * Which notes a permission reaches (docs/design/2026-12-23-who-may-be-told.md; permits.ts): the judgement model is asked, once for each
 * note in the vault as it is written, whether everything in it falls within what the owner allowed this person about this matter. It is asked when a permission is given
 * (about every note there) and when a note is written while one stands (about that note); never by a message, a visitor or an errand.
 *
 * Until it has answered, the note is not told: no answer is no. What stays unasked (the model is away, the owner's or the site's day is
 * used up, a restart) is found again in the rows by the sweep (`coverWaiting`), so nothing has to be remembered here.
 */

/** Look at what this owner's permissions were not asked about yet (reviewer.ts `wrote`): one at a time for each owner. */
export interface CoverJob {
  kind: "cover";
  agentId: string;
  conversationId: "cover";
  ownerId: string;
}
export const coverJob = (ownerId: string): CoverJob => ({ kind: "cover", agentId: `cover:${ownerId}`, conversationId: "cover", ownerId });

type CoverDeps = Pick<PipelineDeps, "db" | "judge" | "config" | "log" | "now" | "pages">;

/**
 * The owners (all, or just `only`) with something to ask about and an Agent that could tell it: one that remembers and reads the notes
 * about its owner.
 */
async function coverable(q: Queryable, only: string | null): Promise<string[]> {
  const { rows } = await q.query<{ owner_id: string }>(
    `select tp.owner_id from tell_permits tp
      where ($1::uuid is null or tp.owner_id = $1) and ${permitStandsSql("tp")}
        and exists (select 1 from owner_notes n where ${UNASKED("tp", "n")})
        and exists (select 1 from agents a join principals p on p.id = a.principal_id
                     where p.owner_id = tp.owner_id and a.memory and a.shared_notes and not a.paused and a.deleted_at is null)
      group by tp.owner_id order by min(tp.created_at), tp.owner_id`,
    [only],
  );
  return rows.map((r) => r.owner_id);
}

/** The notes of a request that are not asked about are there so that the ones asked about are not read alone: the owner's own first, then invented ones in the same language. */
function filled(asked: readonly string[], others: readonly string[]): string[] {
  const texts = [...asked, ...others].slice(0, Math.max(NOTES_AT_LEAST, asked.length));
  const all = texts.join("");
  const fillers = COVERED_FILLERS[/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(all) ? "ja" : /\p{Script=Han}/u.test(all) ? "zh" : "en"];
  return [...texts, ...fillers.slice(0, Math.max(0, NOTES_AT_LEAST - texts.length))];
}

/** Whose permissions are being asked about, and by the last in line. */
const line = new Map<string, Promise<unknown>>();
/** How many owners have somebody in line: none once everything asked for has ended, however it ended. */
export const coversInLine = (): number => line.size;

/**
 * `coverNow`, one at a time for each owner, whoever asks: a job of now and the late pass find the same rows, and would both ask about a note
 * while neither has its answer. The one that waits reads what is unasked after the other has written.
 */
async function cover(deps: CoverDeps, ownerId: string, ...how: [closing: AbortSignal, ceiling: number, until: number]): ReturnType<typeof coverNow> {
  const before = line.get(ownerId);
  const mine = (async () => {
    await before?.catch(() => {});
    return coverNow(deps, ownerId, ...how);
  })();
  line.set(ownerId, mine);
  try {
    return await mine;
  } finally {
    if (line.get(ownerId) === mine) line.delete(ownerId);
  }
}

/**
 * Asks about everything that is unasked of one owner, a permission at a time, the newest first: `NOTES_PER_CALL` notes a request, within
 * `ceiling` of the day's judgements. Null when all of it was asked; else why the first request that got no answer got none, and nothing
 * more is asked. A note whose three questions were not all answered is left unasked too.
 */
async function coverNow(deps: CoverDeps, ownerId: string, closing: AbortSignal, ceiling: number, until: number): Promise<{ why: NoAnswer | "time"; asked: boolean } | null> {
  const { db, judge, config, log } = deps;
  const byPermit = new Map<string, Unasked[]>();
  for (const u of await unaskedOf(db, ownerId)) byPermit.set(u.permitId, [...(byPermit.get(u.permitId) ?? []), u]);
  let covered = 0;
  let not = 0;
  try {
    for (const [permitId, notes] of byPermit) {
      for (let from = 0; from < notes.length; from += NOTES_PER_CALL) {
        if (deps.now() >= until) return { why: "time", asked: false };
        // The notes as they are now: one may have been written again, or deleted, while the ones before it were asked about.
        const vault = (await listRoomExact(db, { kind: "owner", ownerId })).filter((e) => e.note.vault).reverse();
        const batch = notes.slice(from, from + NOTES_PER_CALL);
        const asked = vault.filter((e) => batch.some((u) => u.noteId === e.note.id && u.version === e.updatedAt));
        if (asked.length === 0) continue;
        const others = vault.filter((e) => !asked.includes(e));
        const state = coveredState(batch[0]!, filled(asked.map((e) => e.note.text), others.map((e) => e.note.text)));
        const questions = asked.flatMap((_, i) => noteQuestions(i));
        const got = await askAllOutcome({ db, judge, config, log, ownerId }, JSON.stringify(state), questions, "covers", { closing, ceiling, json: true });
        if (got.answers === null) return { why: got.why, asked: got.started };
        const { answers } = got;
        const judged = asked.flatMap((e, i) => (noteQuestions(i).every((q) => answers.has(q.key)) ? [{ noteId: e.note.id, version: e.updatedAt, covers: mayBeTold(answers, i) }] : []));
        await db.tx((t) => writeCoverage(t, ownerId, permitId, judged));
        covered += judged.filter((j) => j.covers).length;
        not += judged.filter((j) => !j.covers).length;
      }
    }
    return null;
  } finally {
    count(db, "cover_yes", covered);
    count(db, "cover_no", not);
    // (A note just written has no 「可以告诉」 on the page until this.)
    if (covered > 0) deps.pages?.pushMemory(ownerId);
  }
}

/** A permission was given, or a note about the owner was written: whatever is unasked of them is asked now. */
export async function runCover(deps: CoverDeps, job: CoverJob, ctx: { closing: AbortSignal }): Promise<void> {
  if (!judgeConfigured(deps)) return;
  for (const ownerId of await coverable(deps.db, job.ownerId)) await cover(deps, ownerId, ctx.closing, 1, Number.POSITIVE_INFINITY);
}

/**
 * The late pass, after the notes that wait for their own judgement (waiting.ts `sortWaiting`, whose rules it follows): within half of the
 * day's judgements; an owner whose half is used up leaves the others their turn, anything else without an answer ends the pass until the
 * next sweep, and so does the time between two. `unanswered` is what the scheduler remembers between two: the owners whose request failed
 * the last time, who go last.
 */
export async function coverWaiting(deps: CoverDeps, closing: AbortSignal, unanswered: Set<string>): Promise<void> {
  if (!judgeConfigured(deps)) return;
  const until = deps.now() + deps.config.memory.dreamSweepMs;
  const owners = await coverable(deps.db, null);
  const failed = owners.filter((id) => unanswered.has(id));
  unanswered.clear();
  for (const id of failed) unanswered.add(id);
  for (const ownerId of [...owners.filter((id) => !unanswered.has(id)), ...failed]) {
    if (closing.aborted) return;
    const left = await cover(deps, ownerId, closing, LATE_PART, until);
    if (left?.why === "owner_limit") continue;
    if (left?.why === "failed" && left.asked) unanswered.add(ownerId);
    if (left !== null) return;
    unanswered.delete(ownerId);
  }
}
