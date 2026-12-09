import { statSync } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import fastifyStatic from "@fastify/static";
import type { FastifyInstance, FastifyReply } from "fastify";
import { notFound } from "../errors.ts";
import { ASSETS_DIR, CONTENT_HASH, HAS_EXTENSION, segmentsOf } from "../web.ts";
import { ADMIN_ROUTE } from "./routes.ts";

/**
 * The admin app's pages (docs/design/2026-12-07-admin-foundation.md §2a): the people's policy (src/web.ts) made stricter.
 * - `connect-src 'self'` alone: the admin app has no WebSocket, and talks only to `/api/admin/*` on its own host.
 * - `worker-src 'none'`: no service worker or other worker, ever (§2a).
 * - `base-uri 'none'`: a Vite build needs no `<base>`.
 * - `script-src 'self'`: no inline script and no eval, as on the people's pages.
 * - `style-src` keeps `'unsafe-inline'`: Ant Design writes its styles at run time (Revision 3 accepts runtime CSS-in-JS).
 * - `img-src` is the people's (`data:` for the components' own icons, `blob:` for a picture shown from a fetched copy).
 */
export const ADMIN_CSP = [
  "default-src 'self'",
  "img-src 'self' data: blob:",
  "style-src 'self' 'unsafe-inline'",
  "script-src 'self'",
  "connect-src 'self'",
  "worker-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

function adminPageHeaders(adminOrigin: string): Record<string, string> {
  return {
    "content-security-policy": ADMIN_CSP,
    "x-content-type-options": "nosniff",
    "referrer-policy": "same-origin",
    "x-frame-options": "DENY",
    "permissions-policy": "camera=(), microphone=(), geolocation=()",
    ...(new URL(adminOrigin).protocol === "https:" ? { "strict-transport-security": "max-age=15552000" } : {}),
  };
}

/** A pattern matching exactly `host` (a `host[:port]` as `URL.host` gives it), in any letter case, as the host split compares it. */
function exactHost(host: string): RegExp {
  return new RegExp(`^${host.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i");
}

/**
 * Serves the built admin app (`ADMIN_DIST`, `app/admin`'s `npm run build`) on the admin host, as src/web.ts serves the people's app on
 * theirs: files from the directory, `index.html` for any other extensionless GET/HEAD outside `/api/` and `/assets/` (the admin app's own
 * router takes the path), a JSON 404 for a missing file. Hashed bundles are cached for a year, everything else (`index.html` above all)
 * revalidates (`no-cache`), and every answer carries `ADMIN_CSP`.
 *
 * Only with the back office (`ADMIN_ORIGIN`) AND an `index.html` in `ADMIN_DIST`; without it nothing is registered and the admin host
 * answers the API alone, pages 404 (a missing build never stops the people's site from starting: one line says so).
 *
 * How it stays on its own host — two locks, both by the request's `Host`:
 * 1. The route is one `GET /*` wildcard with a router constraint `host` = exactly `ADMIN_ORIGIN`'s host. The people's wildcard
 *    (src/web.ts) is the same pattern without a constraint, so the router picks this one for the admin host and the people's one for
 *    every other host: neither ever sees the other's requests.
 * 2. It is tagged `surface: "admin"` (`ADMIN_ROUTE`), so the host split (src/admin/host.ts, the first onRequest hook) answers it on the
 *    admin host only, and the people's untagged wildcard on the user host only — the same check as for every other route, unchanged.
 * Tagged `webClient` like the people's: it is no API route (kept out of `app.routeList` and the per-address ceiling; no database).
 *
 * Registered in a scope of its own: `@fastify/static` gives `reply.sendFile` one root per scope, and the people's is src/web.ts's.
 */
export async function registerAdminClient(app: FastifyInstance): Promise<void> {
  const { admin, adminDist: root } = app.deps.config;
  if (admin === null || root === undefined) return;
  let hasIndex = false;
  try {
    hasIndex = statSync(path.join(root, "index.html")).isFile();
  } catch {
    // said below
  }
  if (!hasIndex) {
    app.log.warn({ metric: "admin_app_missing" }, `ADMIN_DIST (${root}) has no index.html: the admin host serves the API alone, its pages are 404`);
    return;
  }
  const adminHost = new URL(admin.origin).host.toLowerCase();
  const headers = adminPageHeaders(admin.origin);

  await app.register(async (scope) => {
    // As src/web.ts: only `reply.sendFile` (ranges, ETag, HEAD, content types), no route of the plugin's own; no dotfiles; Cache-Control here.
    await scope.register(fastifyStatic, { root, serve: false, dotfiles: "ignore", cacheControl: false, index: false });

    const sendPage = (reply: FastifyReply, file: string) => {
      const hashed = file.startsWith(`${ASSETS_DIR}/`) && CONTENT_HASH.test(file);
      void reply.headers({ ...headers, "cache-control": hashed ? "public, max-age=31536000, immutable" : "no-cache" });
      return reply.sendFile(file);
    };

    scope.route<{ Params: { "*": string } }>({
      method: "GET", // Fastify derives the HEAD, with the same constraint
      url: "/*",
      constraints: { host: exactHost(adminHost) },
      config: { ...ADMIN_ROUTE, webClient: true },
      handler: async (req, reply) => {
        const wildcard = req.params["*"];
        // `/api/…` is never a page here either: an unknown admin API path stays a JSON 404.
        if (wildcard.split("/").find((s) => s !== "" && s !== ".") === "api") throw notFound();
        const segments = segmentsOf(wildcard);
        if (segments !== null && segments.length > 0) {
          const info = await stat(path.join(root, ...segments)).catch(() => null);
          if (info?.isFile()) return sendPage(reply, segments.join("/"));
        }
        // A missing file is a 404, not the page (a stale tab's import() of an old chunk fails plainly); only extensionless paths are pages.
        const last = wildcard.split("/").filter((x) => x !== "").at(-1) ?? "";
        const firstSegment = wildcard.split("/").find((x) => x !== "" && x !== ".");
        if (firstSegment === ASSETS_DIR || HAS_EXTENSION.test(last)) {
          return reply.code(404).header("cache-control", "no-store").send({ error: "not_found" });
        }
        return sendPage(reply, "index.html");
      },
    });
  });
}
