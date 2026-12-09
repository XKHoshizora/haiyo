import type { FastifyInstance } from "fastify";
import type { Config } from "../config.ts";
import { notFound } from "../errors.ts";

/**
 * The host split (docs/design/2026-12-07-admin-foundation.md §2a, task A1): one process, two front doors. Registered only with
 * `ADMIN_ORIGIN` (without it nothing here exists and every host is answered as before), as the FIRST `onRequest` hook — before the Origin
 * check, the WebSocket plugin's upgrade check and every route's own hooks — it decides by the request's `Host` header, exactly as the
 * browser sent it (lower-cased; never `X-Forwarded-Host`: Railway and Cloudflare pass the client's `Host` through):
 * - exactly `APP_ORIGIN`'s host: the people's routes only — the API, the people's auth mount, the WebSocket upgrade (`/api/ws`), the web
 *   client's files and its wildcard (src/web.ts), Apple's file — and the router's own 404 for anything unknown, as before;
 * - exactly `ADMIN_ORIGIN`'s host: the routes tagged `surface: "admin"` only (src/admin/routes.ts: `/api/admin/*` and the operators' mount;
 *   src/admin/files.ts: the admin app's files and its wildcard);
 * - `GET` / `HEAD /api/health` on any host (the image's HEALTHCHECK calls 127.0.0.1);
 * - anything else — another host (Railway's `*.up.railway.app` alias), a route of the other host, an unknown path on the admin host, HEAD /
 *   OPTIONS included — 404 `not_found`, before any handler, body parser or upgrade.
 * It decides by the ROUTE the router matched (its pattern and tag), never by the raw URL, which the router decodes (`/%61pi/…`).
 *
 * The admin app (`app/admin`, task A4) is served by src/admin/files.ts: a `GET /*` wildcard tagged `surface: "admin"` and constrained by
 * the router to the admin host, with the admin CSP. This hook is what keeps it there and the people's wildcard (src/web.ts) off the admin
 * host, as for every other route. Without a build in `ADMIN_DIST` the admin host serves the API alone.
 */
export function registerHostSplit(app: FastifyInstance, config: Config): void {
  if (config.admin === null) return;
  const userHost = new URL(config.appOrigin).host.toLowerCase();
  const adminHost = new URL(config.admin.origin).host.toLowerCase();
  // A refused WebSocket upgrade: this hook runs before the WebSocket plugin marks the request as one (its own onRequest), so the plugin
  // never destroys the raw upgrade socket after the 404 — done here, once the answer is out.
  const refusedUpgrades = new WeakSet<object>();
  app.addHook("onRequest", async (req) => {
    const host = (req.headers.host ?? "").toLowerCase();
    const route = req.routeOptions;
    if (route.url === "/api/health" && (req.method === "GET" || req.method === "HEAD")) return;
    const admin = route.config?.surface === "admin";
    if (host === userHost && !admin) return;
    if (host === adminHost && admin && route.url !== undefined) return;
    if (req.headers.upgrade !== undefined) refusedUpgrades.add(req);
    throw notFound();
  });
  app.addHook("onResponse", async (req) => {
    if (refusedUpgrades.has(req)) req.raw.socket?.destroy();
  });
}
