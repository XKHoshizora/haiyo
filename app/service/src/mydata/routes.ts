import { Readable } from "node:stream";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { personZone } from "../accounts/zone.ts";
import { wallOf } from "../agents/timers/when.ts";
import { dosTime, zipStream } from "../attachments/making/zip.ts";
import { contentDisposition } from "../attachments/routes.ts";
import { PRODUCT_NAME } from "../brand.ts";
import { AppError } from "../errors.ts";
import { requirePrincipal } from "../session.ts";
import { createSlots } from "../slots.ts";
import { myData } from "./export.ts";
import { dayName } from "./pages.ts";

/** Downloads under way at once: one of a person, and of everybody together few, for each reads a whole account. */
const DOWNLOADS = { each: 1, all: 2 } as const;

const nothing = z.object({});

/**
 * 下载我的数据 (docs/design/2026-12-24-my-data.md): one zip with everything of the caller's that the app shows them, made while it is sent.
 * `GET /api/me/data` says beforehand whether it may start now — a page can then say why not, which a file cannot.
 */
export function registerMyDataRoutes(app: FastifyInstance): void {
  const { deps } = app;
  const api = app.withTypeProvider<ZodTypeProvider>();
  const slots = createSlots(DOWNLOADS.each, DOWNLOADS.all);
  const underWay = new Set<Readable>();
  // The service's stop does not wait for a slow phone, and once it has begun nothing new does.
  let closing = false;
  app.addHook("preClose", async () => {
    closing = true;
    for (const s of underWay) s.destroy();
  });
  const refuse = (why: "principal_full" | "total_full"): AppError => (why === "principal_full" ? new AppError(409, "download_running") : new AppError(503, "busy"));

  api.get("/api/me/data", { schema: { params: nothing, querystring: nothing, response: { 200: z.object({ ok: z.literal(true) }) } } }, async (req) => {
    const me = await requirePrincipal(req);
    if (slots.inProgress(me.id) >= DOWNLOADS.each) throw refuse("principal_full");
    if (slots.inProgress() >= DOWNLOADS.all) throw refuse("total_full");
    return { ok: true as const };
  });

  // (No HEAD beside it: it would make the whole file to send nothing.)
  api.get("/api/me/data.zip", { exposeHeadRoute: false, schema: { params: nothing, querystring: nothing } }, async (req, reply) => {
    const me = await requirePrincipal(req);
    const now = new Date();
    const zone = await personZone(deps.db, me.id);
    const taken = closing ? "total_full" : slots.take(me.id);
    if (taken !== "taken") throw refuse(taken);
    const zip = Readable.from(zipStream(myData(deps, me), dosTime(wallOf(now.getTime(), zone))));
    underWay.add(zip);
    // Closed is said once, whatever ended it, and only when a page being read has been read: nothing of it runs after the place is free.
    zip.once("close", () => {
      underWay.delete(zip);
      slots.release(me.id);
    });
    return reply
      .headers({
        "content-type": "application/zip",
        "content-disposition": contentDisposition(`${PRODUCT_NAME}-我的数据-${dayName(now, zone)}.zip`, false),
        "cache-control": "private, no-store",
      })
      .send(zip);
  });

  app.decorate("myData", { inProgress: slots.inProgress });
}

declare module "fastify" {
  interface FastifyInstance {
    /** Downloads of one's own data under way (for tests and diagnostics). */
    myData: { inProgress(principalId?: string): number };
  }
}
