import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { browserFamily } from "../admin/audit.ts";
import { AppError } from "../errors.ts";
import { requirePrincipal } from "../session.ts";

/**
 * 「登录的设备」: where a person is signed in, and ending any of it but the device they are on (that one signs out). A device is a row of
 * Better Auth's `session`; its token and the raw User-Agent never leave the service. Ending one is what signing out there does: the row goes
 * and its push registration with it (cascade), and its socket closes. A paired computer or assistant is no sign-in and is not here.
 */

const SYSTEMS = ["iphone", "ipad", "android", "windows", "mac", "linux"] as const;
const BROWSERS = ["chrome", "edge", "firefox", "safari"] as const;
type System = (typeof SYSTEMS)[number];
type Browser = (typeof BROWSERS)[number];

/** What a User-Agent says of its device; null where it says nothing known. `app`: the iOS app, which marks itself (app/ios, ShellConfig.swift). */
export function deviceOf(userAgent: string | null): { system: System | null; browser: Browser | null; app: boolean } {
  const ua = userAgent ?? "";
  const app = /\bHaiyoApp\//.test(ua);
  const system: System | null = /\biPhone\b/.test(ua)
    ? "iphone"
    : // (An iPad calls itself a Mac unless a page asks for its small version. The app runs on no Mac, so there it is one for certain.)
      /\biPad\b/.test(ua) || (app && /\bMacintosh\b/.test(ua))
      ? "ipad"
      : /\bAndroid\b/.test(ua)
        ? "android"
        : /\bWindows\b/.test(ua)
          ? "windows"
          : /\bMacintosh\b/.test(ua)
            ? "mac"
            : /\b(Linux|CrOS)\b/.test(ua)
              ? "linux"
              : null;
  const family = browserFamily(ua);
  return { system, browser: BROWSERS.find((b) => b === family) ?? null, app };
}

/** SQL: the sessions (`s`) of the person `$1`. */
const MINE = `s."userId" = (select p.auth_user_id from principals p where p.id = $1)`;

export function registerDeviceRoutes(app: FastifyInstance): void {
  const { db, sessions } = app.deps;
  const api = app.withTypeProvider<ZodTypeProvider>();
  const nothing = { params: z.object({}), querystring: z.object({}) };
  const done = { 200: z.object({ ok: z.literal(true) }) };

  api.get(
    "/api/me/devices",
    {
      schema: {
        ...nothing,
        response: {
          200: z.object({
            devices: z.array(
              z.object({
                id: z.string(),
                current: z.boolean(),
                system: z.enum(SYSTEMS).nullable(),
                browser: z.enum(BROWSERS).nullable(),
                app: z.boolean(),
                inUse: z.boolean(),
                lastUsedAt: z.string(),
              }),
            ),
          }),
        },
      },
    },
    async (req) => {
      const me = await requirePrincipal(req);
      const { rows } = await db.query<{ id: string; userAgent: string | null; updatedAt: Date }>(
        `select s.id, s."userAgent", s."updatedAt" from "session" s where ${MINE} and s."expiresAt" > now() order by s."updatedAt" desc, s.id`,
        [me.id],
      );
      const devices = rows.map((s) => ({
        id: s.id,
        current: s.id === me.sessionId,
        ...deviceOf(s.userAgent),
        inUse: app.realtime.hasSocketFor(s.id),
        lastUsedAt: s.updatedAt.toISOString(),
      }));
      // This one first, then those in use now: a session's own time moves once a day at most.
      return { devices: devices.sort((a, b) => Number(b.current) - Number(a.current) || Number(b.inUse) - Number(a.inUse)) };
    },
  );

  api.delete(
    "/api/me/devices/:id",
    { schema: { params: z.object({ id: z.string().regex(/^[\w-]{1,64}$/) }), querystring: z.object({}), response: done } },
    async (req) => {
      const me = await requirePrincipal(req);
      const { rowCount } = await db.query(`delete from "session" s where ${MINE} and s.id = $2 and s.id <> $3`, [me.id, req.params.id, me.sessionId]);
      if (rowCount === 0) throw new AppError(404, "not_found");
      sessions.emit(me.id, req.params.id, req.log);
      return { ok: true as const };
    },
  );

  api.post("/api/me/devices/end-others", { schema: { ...nothing, response: done } }, async (req) => {
    const me = await requirePrincipal(req);
    const { rows } = await db.query<{ id: string }>(`delete from "session" s where ${MINE} and s.id <> $2 returning s.id`, [me.id, me.sessionId]);
    for (const { id } of rows) sessions.emit(me.id, id, req.log);
    return { ok: true as const };
  });
}
