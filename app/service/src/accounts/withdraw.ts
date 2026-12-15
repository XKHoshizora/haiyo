import type { Queryable } from "../db.ts";

/** How long a person's request to delete their account waits before the erasure (accounts/erase.ts): a sign-in before then brings it back. */
export const DELETION_GRACE_DAYS = 14;

/** The moment a request made at `at` becomes final. */
export const finalAt = (at: Date): Date => new Date(at.getTime() + DELETION_GRACE_DAYS * 24 * 60 * 60 * 1000);

/**
 * A sign-in of a person in their 14 days after asking to delete their account (accounts/deletion.ts): the request is withdrawn, before the
 * session is made (auth/auth.ts, the session hook), so everything is back. True when there was one. Asked only of a person the hook read as
 * leaving (principals/active.ts `leavingSql`), so the statement runs only where the column exists. An erased person has no login.
 */
export async function withdrawDeletion(q: Queryable, userId: string): Promise<boolean> {
  const { rowCount } = await q.query(
    "update principals set deletion_requested_at = null where auth_user_id = $1 and deletion_requested_at is not null and erased_at is null",
    [userId],
  );
  return (rowCount ?? 0) > 0;
}
