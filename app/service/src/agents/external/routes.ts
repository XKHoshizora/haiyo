import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { notFound } from "../../errors.ts";
import { perPrincipalLimit } from "../../limits.ts";
import { uuidParam } from "../../schemas.ts";
import { requirePrincipal } from "../../session.ts";
import { readOwnedAgent } from "../store.ts";
import { parseStanding, type ExternalSeam, type ExternalStanding, type WithExternal } from "./authority.ts";
import { dismissWaiting, latestNotice, listWaiting, releaseWaiting, WAITING_COPY } from "./waiting.ts";

const empty = z.object({});
const idParams = z.object({ id: uuidParam });
/**
 * The calls the owner was shown, by id (§2.3: a release authorises exactly those that still wait). Any number (R6): the far fuse is an
 * admission rule (`leaveWaiting`), never a press validation — a group grown past it by successors is still released or ignored whole.
 */
const namedBody = z.object({ calls: z.array(uuidParam) });
const outcome = z.enum(["queued", "pending", "gone", "expired", "dismissed"]);
const callResults = z.object({ calls: z.array(z.object({ id: z.string(), outcome, runId: z.string().nullable() })) });
const callView = z.object({ id: z.string(), seq: z.number(), text: z.string(), at: z.string(), expiresAt: z.string(), retry: z.boolean(), lane: z.enum(["own", "others"]), errand: z.boolean() });
const groupView = z.object({
  conversation: z.object({ id: z.string(), type: z.string(), title: z.string().nullable() }),
  sender: z.object({ id: z.string(), displayName: z.string() }).nullable(),
  lane: z.enum(["own", "others"]),
  errand: z.boolean(),
  calls: z.array(callView),
  firstLine: z.string(),
  at: z.string(),
  retry: z.boolean(),
});
const listReply = z.object({
  form: z.enum(["full", "owner_only", "unconfined"]).nullable(),
  /** Whether 让它处理 / 全部让它处理 are offered (the full form, bound, neither paused nor deleted); else 忽略 only. */
  releasable: z.boolean(),
  /** In a reduced form, the line the page and each 留言 show (§8.3). */
  formLine: z.string().nullable(),
  /** The Agent's newest notice while anything waits. */
  notice: z.string().nullable(),
  groups: z.array(groupView),
});

/**
 * The owner's 留言 of an external Agent (external Agents design §8.4, §2.3; tasks S4, S4R; README "External Agents' 留言"): the list (the
 * waiting calls, grouped when read), 让它处理 / 全部让它处理 (one route: the calls shown, by id) and 忽略. Owner only: anyone else, and an
 * id that is no Agent, gets the 404 of an id that does not exist. Whether the Agent is external is read by the route's own owner query
 * (`readOwnedAgent` with the seam's `standingSql`): an in-site Agent has no 留言 and nothing of S4 runs for it. A release is refused in a
 * reduced form (409 `owner_only`), while the Agent is not bound (409 `agent_offline`), paused or deleted. `seam`: the external seam
 * (S1/S8 wire it as `config.external`); absent, every Agent is in-site.
 */
export function registerExternalRoutes(app: FastifyInstance, o: { seam?: () => ExternalSeam | undefined } = {}): void {
  const { db } = app.deps;
  const seamOf = o.seam ?? (() => (app.deps.config as WithExternal).external);
  const api = app.withTypeProvider<ZodTypeProvider>();
  const readLimit = perPrincipalLimit(app, 60);
  const writeLimit = perPrincipalLimit(app, 60);
  /** The owner's Agent with its standing, read by the one owner query (no statement more); 404 for anyone else. */
  const ownedAgent = async (q: Parameters<typeof readOwnedAgent>[0], ownerId: string, agentId: string, seam: ExternalSeam | undefined) => {
    const agent = seam === undefined ? await readOwnedAgent(q, ownerId, agentId) : await readOwnedAgent(q, ownerId, agentId, seam.standingSql);
    if (!agent) throw notFound();
    const external: ExternalStanding | null | undefined = seam === undefined ? undefined : parseStanding((agent as { external?: unknown }).external);
    return { ...agent, external };
  };

  api.get("/api/agents/:id/waiting", { schema: { params: idParams, querystring: empty, response: { 200: listReply } } }, async (req) => {
    const me = await requirePrincipal(req);
    await readLimit(req, me.id);
    const agent = await ownedAgent(db, me.id, req.params.id, seamOf());
    const standing = agent.external ?? null;
    if (standing === null) return { form: null, releasable: false, formLine: null, notice: null, groups: [] };
    const reduced = standing.form !== "full";
    return {
      form: standing.form,
      releasable: !reduced && standing.bound && !agent.paused && !agent.deleted,
      formLine: reduced ? WAITING_COPY.ownerOnly(agent.name) : null,
      notice: await latestNotice(db, me.id, agent.id),
      groups: await listWaiting(db, me.id, agent.id),
    };
  });

  api.post("/api/agents/:id/waiting/release", { schema: { params: idParams, querystring: empty, body: namedBody, response: { 200: callResults } } }, async (req) => {
    const me = await requirePrincipal(req);
    await writeLimit(req, me.id);
    const seam = seamOf();
    const result = await db.tx(async (t) => releaseWaiting(t, me.id, await ownedAgent(t, me.id, req.params.id, seam), seam, req.body.calls, "release"));
    for (const run of result.queued) app.agentPort.announce(run);
    return { calls: result.calls };
  });

  api.post("/api/agents/:id/waiting/dismiss", { schema: { params: idParams, querystring: empty, body: namedBody, response: { 200: callResults } } }, async (req) => {
    const me = await requirePrincipal(req);
    await writeLimit(req, me.id);
    const seam = seamOf();
    return db.tx(async (t) => dismissWaiting(t, me.id, await ownedAgent(t, me.id, req.params.id, seam), seam, req.body.calls));
  });
}
