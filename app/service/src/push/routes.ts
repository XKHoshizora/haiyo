import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { AppError } from "../errors.ts";
import { perPrincipalLimit } from "../limits.ts";
import { requirePrincipal } from "../session.ts";
import { registerAvatarLink } from "./avatar-link.ts";
import { registerDevice, removeSessionDevice } from "./devices.ts";
import { pushAddress, subscriptionKeys } from "./web.ts";

const empty = z.object({});
const ok = z.object({ ok: z.literal(true) });

/**
 * What the iOS app's `push.register` gives the page, sent on: the APNs device token in hex (32 to 100 bytes; any case,
 * stored lower-case), which APNs it is for, and optionally the app's version as the shell reports it (one line, ≤ 32).
 */
const deviceBody = z.object({
  token: z
    .string()
    .regex(/^([0-9A-Fa-f]{2}){32,100}$/)
    .transform((s) => s.toLowerCase()),
  env: z.enum(["sandbox", "production"]),
  appVersion: z
    .string()
    .min(1)
    .max(32)
    .regex(/^[\x20-\x7e]+$/)
    .optional(),
});

/** A browser's subscription (`PushSubscription.toJSON()`): whose address may be posted to and what its keys are, web.ts says. */
const webBody = z.object({ endpoint: z.string(), keys: z.object({ p256dh: z.string(), auth: z.string() }) });

/**
 * `POST /api/push/devices`, `POST /api/push/web` and `DELETE /api/push/devices/current` (README "Push notifications"): the signed-in
 * page binds its phone (in the iOS app) or its browser to its session, and unbinds it on sign-out. 30 a minute together per person.
 */
export function registerPushRoutes(app: FastifyInstance): void {
  const { db } = app.deps;
  const api = app.withTypeProvider<ZodTypeProvider>();
  const limit = perPrincipalLimit(app, 30);

  api.post(
    "/api/push/devices",
    { schema: { params: empty, querystring: empty, body: deviceBody, response: { 200: ok } } },
    async (req) => {
      const me = await requirePrincipal(req);
      await limit(req, me.id);
      const { token, env, appVersion } = req.body;
      await registerDevice(db, { principalId: me.id, sessionId: me.sessionId, token, env, appVersion: appVersion ?? null });
      return { ok: true as const };
    },
  );

  api.post(
    "/api/push/web",
    { schema: { params: empty, querystring: empty, body: webBody, response: { 200: ok } } },
    async (req) => {
      const me = await requirePrincipal(req);
      await limit(req, me.id);
      const token = pushAddress(req.body.endpoint);
      if (token === null) throw new AppError(400, "push_service_unknown");
      const keys = subscriptionKeys(req.body.keys);
      if (keys === null) throw new AppError(400, "invalid_request");
      await registerDevice(db, { principalId: me.id, sessionId: me.sessionId, token, env: "web", keys });
      return { ok: true as const };
    },
  );

  api.delete(
    "/api/push/devices/current",
    { schema: { params: empty, querystring: empty, response: { 200: ok } } },
    async (req) => {
      const me = await requirePrincipal(req);
      await limit(req, me.id);
      await removeSessionDevice(db, me.sessionId);
      return { ok: true as const };
    },
  );

  // The signed avatar link a named push points at (push/avatar-link.ts): no session, the signature is the permission.
  registerAvatarLink(app);
}
