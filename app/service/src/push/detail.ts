import type { Queryable } from "../db.ts";

/**
 * What a notification shows (`accounts.notification_detail`, migration 088; the owner's choice, 2026-12-07): `full` — who wrote, and
 * the message's words (the default, for every account); `sender` — who wrote only; `none` — 「你有新消息」, today's payload byte for
 * byte. Per account: it follows the person to every phone. Read at each push (push/notify.ts), so a change takes effect at the next.
 */
export const NOTIFICATION_DETAILS = ["full", "sender", "none"] as const;
export type NotificationDetail = (typeof NOTIFICATION_DETAILS)[number];
export const DEFAULT_NOTIFICATION_DETAIL: NotificationDetail = "full";

const isDetail = (v: unknown): v is NotificationDetail => (NOTIFICATION_DETAILS as readonly unknown[]).includes(v);

/** Postgres' `undefined_column`. */
const UNDEFINED_COLUMN = "42703";

/**
 * The person's choice; `full` when they never chose, and for an account without a settings row. Any failure to read it — a schema
 * without the column (088 taken back while this code runs), a timeout — is thrown: a push then says the generic text (push/notify.ts
 * `payloadOf`), never `full` for someone who may have chosen `none`.
 */
export async function getNotificationDetail(q: Queryable, principalId: string): Promise<NotificationDetail> {
  const { rows } = await q.query<{ notification_detail: string }>("select notification_detail from accounts where principal_id = $1", [principalId]);
  const stored = rows[0]?.notification_detail;
  return isDetail(stored) ? stored : DEFAULT_NOTIFICATION_DETAIL;
}

/**
 * What `GET /api/me` says of it. On a schema without the column (088 taken back; the older migrations' tests run this code on such a
 * schema) the pushes say the generic text (`getNotificationDetail` throws), so the page is told that — `none` — and `/api/me` still
 * answers. Any other failure is thrown, as every read of `/api/me` is.
 */
export async function shownNotificationDetail(q: Queryable, principalId: string): Promise<NotificationDetail> {
  try {
    return await getNotificationDetail(q, principalId);
  } catch (err) {
    if ((err as { code?: string }).code === UNDEFINED_COLUMN) return "none";
    throw err;
  }
}

/** Sets it, creating the person's settings row as the memory settings do (memory/store.ts `setNewNotes`). */
export async function setNotificationDetail(q: Queryable, principalId: string, value: NotificationDetail): Promise<void> {
  await q.query(
    `insert into accounts (principal_id, notification_detail) values ($1, $2)
     on conflict (principal_id) do update set notification_detail = excluded.notification_detail`,
    [principalId, value],
  );
}
