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
 * The person's choice; `full` when they never chose, and for an account without a settings row. On a schema without the column (088
 * taken back, before the code from before it is started; the older migrations' tests run this code on such a schema) it reads as never
 * chosen: `GET /api/me` still answers.
 */
export async function getNotificationDetail(q: Queryable, principalId: string): Promise<NotificationDetail> {
  try {
    const { rows } = await q.query<{ notification_detail: string }>("select notification_detail from accounts where principal_id = $1", [principalId]);
    const stored = rows[0]?.notification_detail;
    return isDetail(stored) ? stored : DEFAULT_NOTIFICATION_DETAIL;
  } catch (err) {
    if ((err as { code?: string }).code === UNDEFINED_COLUMN) return DEFAULT_NOTIFICATION_DETAIL;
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
