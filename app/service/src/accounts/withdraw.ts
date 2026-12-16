import type { Queryable } from "../db.ts";

/** How long a person's request to delete their account waits before the erasure (accounts/erase.ts): a sign-in before then brings it back. */
export const DELETION_GRACE_DAYS = 14;

/** The moment a request made at `at` becomes final. */
export const finalAt = (at: Date): Date => new Date(at.getTime() + DELETION_GRACE_DAYS * 24 * 60 * 60 * 1000);

/**
 * A sign-in of a person in their 14 days after asking to delete their account (accounts/deletion.ts): the request is withdrawn, before the
 * session is made (auth/auth.ts, the session hook), so everything is back. True when it was. After the 14 days the request is final (the
 * owner's ruling on the review of 2026-12-16): nothing is withdrawn — the erasure may be at work — and the hook refuses the sign-in; so is
 * a person on the erasure list (a restored backup's). One statement under the row's lock, the one the erasure checks under
 * (accounts/erase.ts `stillDue`). Asked only of a person the hook read as leaving (principals/active.ts `leavingSql`), so the statement runs
 * only where the column exists. An erased person has no login.
 */
export async function withdrawDeletion(q: Queryable, userId: string): Promise<boolean> {
  const { rowCount } = await q.query(
    `update principals p set deletion_requested_at = null
      where p.auth_user_id = $1 and p.deletion_requested_at > now() - make_interval(days => $2) and p.erased_at is null
        and not exists (select 1 from erasures e where e.principal_id = p.id)`,
    [userId, DELETION_GRACE_DAYS],
  );
  return (rowCount ?? 0) > 0;
}
