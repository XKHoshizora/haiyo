import type { Queryable } from "../db.ts";
import { staleSql } from "./digest-read.ts";
import { clearSelf } from "./self.ts";
import { count } from "./stats.ts";

/**
 * How long the record of a change (`memory_changes`) is kept once it is over: for the owner's undo and the chip that shows it.
 * Longer than that nobody undoes it (and an undo of one that is gone is a 404, as for any change that is not theirs); the notice in the
 * conversation stays, without actions (messages/read.ts: `status: "expired"`).
 */
export const CHANGE_KEEP_DAYS = 30;

/** A run works through at most `CHANGE_SWEEP_BATCHES` batches of `CHANGE_SWEEP_BATCH` rows for each of its two jobs; what is left waits for the next run. */
export const CHANGE_SWEEP_BATCH = 500;
export const CHANGE_SWEEP_BATCHES = 20;

/**
 * The periodic clean-up of `memory_changes` (app.ts runs it on its own timer, and `attachments:sweep` by hand): a pending change older than
 * `CHANGE_KEEP_DAYS` days is discarded — nobody is going to answer it — and a change that is over (applied, undone, discarded) is
 * deleted once it is that old, counted from when it was resolved (from when it was made, for one applied at once). Bounded work: in batches
 * (`limits`, by default `CHANGE_SWEEP_BATCH` rows, `CHANGE_SWEEP_BATCHES` times), the index `(status, resolved_at)` finds them. `now` is the
 * clock. Never reads or logs a note. Each pending change it discards is a card nobody answered: counted `card_expired`.
 *
 * With them, what is over of the mentions of what an Agent learned (memory/digest.ts), whether or not that is switched on now: the words
 * of one that no longer hold are cleared (they were already sent to nobody), and a try that said nothing goes once its day is past in
 * every time zone. At most one row a day an Agent is ever written: one statement each is bounded work. And the sentences an Agent wrote
 * about itself whose line, room or note is gone (self.ts `clearSelf`): two a week an Agent at most.
 */
export async function sweepMemoryChanges(
  q: Queryable,
  now: Date = new Date(),
  limits: { batch?: number; batches?: number } = {},
): Promise<{ discarded: number; deleted: number }> {
  const batch = limits.batch ?? CHANGE_SWEEP_BATCH;
  const batches = limits.batches ?? CHANGE_SWEEP_BATCHES;
  const total = { discarded: 0, deleted: 0 };
  for (let i = 0; i < batches; i++) {
    const stale = await q.query(
      // The status is asked again in the update's own condition: a change confirmed while this waited for its row (now applied) is
      // left as the confirm left it, never written discarded over it.
      `update memory_changes set status = 'discarded', resolved_at = $1::timestamptz
        where id in (select id from memory_changes where status = 'pending' and created_at < $1::timestamptz - $2::int * interval '1 day' limit $3)
          and status = 'pending'`,
      [now, CHANGE_KEEP_DAYS, batch],
    );
    total.discarded += stale.rowCount ?? 0;
    if ((stale.rowCount ?? 0) < batch) break;
  }
  count(q, "card_expired", total.discarded);
  for (let i = 0; i < batches; i++) {
    const gone = await q.query(
      `delete from memory_changes
        where id in (
          select id from memory_changes
           where status in ('applied', 'undone', 'discarded')
             and (resolved_at < $1::timestamptz - $2::int * interval '1 day'
                  or (resolved_at is null and created_at < $1::timestamptz - $2::int * interval '1 day'))
           limit $3)`,
      [now, CHANGE_KEEP_DAYS, batch],
    );
    total.deleted += gone.rowCount ?? 0;
    if ((gone.rowCount ?? 0) < batch) break;
  }
  await q.query(`update lesson_digests d set text = null where d.text is not null and ${staleSql("d")}`);
  await clearSelf(q);
  await q.query("delete from lesson_digests where delivered_at is null and created_at < $1::timestamptz - interval '2 days'", [now]);
  return total;
}
