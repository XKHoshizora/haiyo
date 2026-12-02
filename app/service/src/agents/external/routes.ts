import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { notFound } from "../../errors.ts";
import { perPrincipalLimit } from "../../limits.ts";
import { uuidParam } from "../../schemas.ts";
import { requirePrincipal } from "../../session.ts";
import { readOwnedAgent } from "../store.ts";
import { standingOf, type ExternalSeam, type WithExternal } from "./authority.ts";
import { dismissWaiting, listWaiting, OPEN_ITEMS_FUSE, releaseWaiting, WAITING_COPY } from "./waiting.ts";

const empty = z.object({});
const idParams = z.object({ id: uuidParam });
/** The items the owner was shown, each at the revision shown (§2.3: a release authorises exactly those). At most the fuse's 200. */
const shownBody = z.object({ items: z.array(z.object({ id: uuidParam, revision: z.number().int().min(1).max(2_147_483_647) })).max(OPEN_ITEMS_FUSE) });
const outcome = z.enum(["queued", "pending", "gone", "stale", "expired", "dismissed"]);
const itemResults = z.object({ items: z.array(z.object({ id: z.string(), outcome, runId: z.string().nullable() })) });
const itemView = z.object({
  id: z.string(),
  revision: z.number(),
  state: z.enum(["open", "claimed"]),
  conversation: z.object({ id: z.string(), type: z.string(), title: z.string().nullable() }),
  sender: z.object({ id: z.string(), displayName: z.string() }).nullable(),
  firstLine: z.string(),
  calls: z.number(),
  retry: z.boolean(),
  errand: z.boolean(),
  at: z.string(),
  expiresAt: z.string(),
  notice: z.string().nullable(),
});
const listReply = z.object({
  form: z.enum(["full", "owner_only", "unconfined"]).nullable(),
  /** Whether 让它处理 / 全部让它处理 are offered (the full form, bound); else 忽略 only. */
  releasable: z.boolean(),
  /** In a reduced form, the line the page and each 留言 show (§8.3). */
  formLine: z.string().nullable(),
  items: z.array(itemView),
});

/**
 * The owner's 留言 of an external Agent (external Agents design §8.4, §2.3; task S4; README "External Agents' 留言"): the list, 让它处理 /
 * 全部让它处理 (one route: the items shown, each at the revision shown — 全部 sends every item shown), and 忽略. Owner only: anyone else,
 * and an id that is no Agent, gets the 404 of an id that does not exist. An in-site Agent has no 留言 (an empty list; nothing to release).
 * A release is refused in a reduced form (409 `owner_only`, §2.3 "仅主人 binds every release" — the route, not only the button), while the
 * Agent is not bound (409 `agent_offline`), paused or deleted. `seam`: the external seam (S1/S8 wire it as `config.external`); absent,
 * every Agent is in-site.
 */
export function registerExternalRoutes(app: FastifyInstance, o: { seam?: () => ExternalSeam | undefined } = {}): void {
  const { db } = app.deps;
  const seamOf = o.seam ?? (() => (app.deps.config as WithExternal).external);
  const api = app.withTypeProvider<ZodTypeProvider>();
  const readLimit = perPrincipalLimit(app, 60);
  const writeLimit = perPrincipalLimit(app, 60);

  api.get("/api/agents/:id/waiting", { schema: { params: idParams, querystring: empty, response: { 200: listReply } } }, async (req) => {
    const me = await requirePrincipal(req);
    await readLimit(req, me.id);
    const agent = await readOwnedAgent(db, me.id, req.params.id);
    if (!agent) throw notFound();
    // The standing on the row read (S1: `readOwnedAgent` carries it as `lockAgent` does): no statement more for an in-site Agent.
    const standing = standingOf(agent, seamOf());
    const reduced = standing !== null && standing.form !== "full";
    return {
      form: standing?.form ?? null,
      releasable: standing !== null && !reduced && standing.bound && !agent.paused && !agent.deleted,
      formLine: reduced ? WAITING_COPY.ownerOnly : null,
      items: await listWaiting(db, me.id, agent.id),
    };
  });

  api.post("/api/agents/:id/waiting/release", { schema: { params: idParams, querystring: empty, body: shownBody, response: { 200: itemResults } } }, async (req) => {
    const me = await requirePrincipal(req);
    await writeLimit(req, me.id);
    const result = await db.tx(async (t) => {
      const agent = await readOwnedAgent(t, me.id, req.params.id);
      if (!agent) throw notFound();
      // External or in-site: decided by `releaseWaiting` from this row, before anything else (an in-site Agent: every item gone, nothing
      // more read or locked — as before S4). Deleted, paused, the form and the binding of an external one: read under its locked row.
      return releaseWaiting(t, me.id, agent, seamOf(), req.body.items, "release");
    });
    for (const run of result.queued) app.agentPort.announce(run);
    return { items: result.items };
  });

  api.post("/api/agents/:id/waiting/dismiss", { schema: { params: idParams, querystring: empty, body: shownBody, response: { 200: itemResults } } }, async (req) => {
    const me = await requirePrincipal(req);
    await writeLimit(req, me.id);
    return db.tx(async (t) => {
      const agent = await readOwnedAgent(t, me.id, req.params.id);
      if (!agent) throw notFound();
      return dismissWaiting(t, me.id, agent.id, req.body.items);
    });
  });
}
