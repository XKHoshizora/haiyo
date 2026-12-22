import type { Queryable } from "../db.ts";
import { deleteInBatches } from "./mailer.ts";

/**
 * One run of the sign-in rows' retention (on the changes' sweep, app.ts `changeSweep`): a row holds when somebody signed in and their
 * browser's description, and Better Auth leaves it for good when nobody comes back to it. Rows past their `expiresAt`, which it refuses,
 * are deleted — people's and the back office's —, with what hangs on them (a phone's row, an operator session's clocks). The privacy
 * policy says so. Bounded work, oldest first. Returns the count (the caller logs it; nothing else).
 */
export async function sweepSessions(q: Queryable, now: Date = new Date(), limits: { batch?: number; batches?: number } = {}): Promise<number> {
  let gone = 0;
  for (const table of [`public."session"`, `operator_auth."session"`]) {
    gone += await deleteInBatches(q, `delete from ${table} where id in (select id from ${table} where "expiresAt" < $1::timestamptz order by "expiresAt" limit $2)`, [now], limits);
  }
  return gone;
}
