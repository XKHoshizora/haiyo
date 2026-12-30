import type { Db, Queryable } from "../db.ts";
import { AppError, isBusy } from "../errors.ts";
import type { SubscriptionKeys } from "./web.ts";

/** Which APNs a token is for: a development build's is the sandbox's. */
export type PushEnv = "sandbox" | "production";
/** Where a device takes its pushes: an iPhone from one of Apple's two, a browser (`web`) from its maker's push service. */
export type DeviceEnv = PushEnv | "web";

/** A phone or a browser that takes pushes (`push_devices`): one per signed-in session. */
export interface PushDevice {
  id: string;
  principalId: string;
  sessionId: string;
  /** The APNs device token, hex, lower-case; a browser's: its address (web.ts `pushAddress`). A secret of sorts: never logged. */
  token: string;
  env: DeviceEnv;
  /** A browser's two keys (web.ts `SubscriptionKeys`); a phone has none. */
  p256dh: string | null;
  auth: string | null;
}

/**
 * Binds `token` to the caller's session (`POST /api/push/devices`, `POST /api/push/web`). One row per session — a new token from the same
 * session replaces its old one (the phone's token changed) — and one per token: a token registered from another session, of this
 * account or another, moves here (the token names the phone, not the person). Under the session row's lock, so two
 * registrations of one session cannot both insert; a session gone meanwhile is 401, as everywhere. A browser registers each time its page
 * comes back: with nothing changed its row stays as it is (`last_seen_at` too), so that a push on its way still finds it.
 */
export async function registerDevice(
  db: Db,
  d: { principalId: string; sessionId: string; token: string } & ({ env: PushEnv; appVersion: string | null; keys?: undefined } | { env: "web"; appVersion?: undefined; keys: SubscriptionKeys }),
): Promise<void> {
  try {
    await db.tx(async (t) => {
      const live = await t.query(`select 1 from "session" where id = $1 and "expiresAt" > now() for no key update`, [d.sessionId]);
      if (live.rowCount === 0) throw new AppError(401, "unauthenticated");
      await t.query("delete from push_devices where session_id = $1 and token <> $2", [d.sessionId, d.token]);
      await t.query(
        `insert into push_devices (principal_id, session_id, token, env, app_version, p256dh, auth) values ($1, $2, $3, $4, $5, $6, $7)
         on conflict (token) do update
           set principal_id = excluded.principal_id, session_id = excluded.session_id, env = excluded.env,
               app_version = excluded.app_version, p256dh = excluded.p256dh, auth = excluded.auth, last_seen_at = now()
         where excluded.env <> 'web'
            or (push_devices.principal_id, push_devices.session_id, push_devices.p256dh, push_devices.auth)
               is distinct from (excluded.principal_id, excluded.session_id, excluded.p256dh, excluded.auth)`,
        [d.principalId, d.sessionId, d.token, d.env, d.appVersion ?? null, d.keys?.p256dh ?? null, d.keys?.auth ?? null],
      );
    });
  } catch (err) {
    // A busy database (errors.ts `isBusy`: 503) and our own refusals pass as they are. Any other database error would be
    // logged whole as a 500, and Postgres's `detail` of a refused row quotes it — the token: only its code goes on.
    if (err instanceof AppError || isBusy(err)) throw err;
    throw Object.assign(new Error("push device registration failed"), { code: (err as { code?: string }).code });
  }
}

/**
 * Deletes the phones of sessions that have expired (a session row goes only when its cookie is shown again, so an abandoned
 * phone's token would otherwise stay for good; such a phone is never pushed to anyway). Run by the periodic sweep
 * (app.ts `changeSweep`). Returns how many.
 */
export async function removeExpiredDevices(q: Queryable): Promise<number> {
  const { rowCount } = await q.query(`delete from push_devices d using "session" s where s.id = d.session_id and s."expiresAt" <= now()`);
  return rowCount ?? 0;
}

/** Unbinds the caller's session's phone or browser (`DELETE /api/push/devices/current`); none is no error. */
export async function removeSessionDevice(q: Queryable, sessionId: string): Promise<void> {
  await q.query("delete from push_devices where session_id = $1", [sessionId]);
}

/**
 * A token APNs (or a browser's push service) said is dead: its row goes — unless the phone registered it again after the push was decided (`seenAt`,
 * `last_seen_at` as text then, to the microsecond): Apple says a dead token may be pushed again once the app retrieves it
 * again, and a registration is the app saying so.
 */
export async function removeDeadDevice(q: Queryable, device: Pick<PushDevice, "id" | "token"> & { seenAt: string }): Promise<boolean> {
  const { rowCount } = await q.query("delete from push_devices where id = $1 and token = $2 and last_seen_at = $3::timestamptz", [device.id, device.token, device.seenAt]);
  return (rowCount ?? 0) > 0;
}
