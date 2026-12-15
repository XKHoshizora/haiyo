import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { notFound } from "../errors.ts";
import { perPrincipalLimit, type PrincipalLimit } from "../limits.ts";
import { uuidParam } from "../schemas.ts";
import { requirePrincipal } from "../session.ts";
import { externalWire } from "../messages/principals.ts";
import { drawingRuns } from "../images/records.ts";
import { modelRouteOf } from "../models/resolve.ts";
import { canReply, parseStanding } from "./external/authority.ts";
import { externalViewSql } from "./routes.ts";
import { readOwnedAgent } from "./store.ts";
import { dismissRun, externalRoute, groupRuns, haltAgents, latestRun, ownedAgentOf, redrawPicture, retryRun, stopRun, toWireRun, wireRunSchema, withRefusedRoutes, type RunRow } from "./runs.ts";

const empty = z.object({});
const idParams = z.object({ id: uuidParam });
const ok = z.object({ ok: z.literal(true) });
/** Retry and dismiss: which Agent's run, in a group (required there); in an Agent's own conversation it plays no part. */
const agentBody = z.object({ agentId: uuidParam.optional() }).nullish();
/**
 * `POST …/runs/retry`: the failed run to answer again. `agentId` (External Agents, S8; optional): in a social conversation with S8's
 * switch on, the owner's own external Agent whose failure it is — the owner observes there, so the route is told which Agent
 * (runs.ts `retryRun`'s `social.externalAgentId`). Accepted as `unknown` here and parsed only when consumed, so with S8 off — and for
 * any in-site retry — `{ runId, agentId: null }` or an extra `agentId` answers exactly as before this branch (never 400).
 */
const retryBody = z.object({ runId: uuidParam, agentId: z.unknown().optional() });
/** The reply whose failed picture card was pressed (重新生成), by its seq. */
const redrawBody = z.object({ seq: z.number().int().positive() });

/**
 * The owner's view of their Agent's replies, per conversation (README "Replies"). For anyone else, and for a
 * conversation that is not an Agent's, a group or a social conversation, every route answers the JSON 404 exactly as for an id that does not
 * exist. In a group a run's owner stops, retries and dismisses it (retry and dismiss name the Agent, `agentId`), and
 * every current member reads what they may know of the group's replies (`GET …/runs`). In a social conversation (`placeOf`) the same
 * but for retry, which is 404: the owner is there as an observer, the visitor reads the state. The one route here that is not
 * about one owner's runs: a group member's halt of Agents calling each other (`…/agents/halt`).
 * `readLimit`: the budget `GET …/run` and `GET …/runs` share with the owner's other reads of their Agents and providers.
 */
export function registerRunRoutes(app: FastifyInstance, { readLimit }: { readLimit: PrincipalLimit }): void {
  const { db, config, conversations } = app.deps;
  const api = app.withTypeProvider<ZodTypeProvider>();
  // Stop, retry and dismiss share one budget; a retry also counts toward the replies one may start a minute.
  const writeLimit = perPrincipalLimit(app, 60);
  const noBody = empty.nullish();
  /**
   * A reply running in the Agent's own conversation that is drawing (images/records.ts `drawingRuns`): `activity: "image"`, as its push
   * said when the drawing began — for a page loaded or connected again since, whose waiting box would otherwise wait for the picture
   * itself. Only while the picture ledger is read.
   */
  const drawingOf = async (run: RunRow): Promise<{ activity?: "image" }> =>
    run.status === "running" && app.agentPort.ledger && (await drawingRuns(db, [run.id])).has(run.id) ? { activity: "image" } : {};

  api.get(
    "/api/conversations/:id/run",
    { schema: { params: idParams, querystring: empty, response: { 200: z.object({ run: wireRunSchema.nullable(), activity: z.literal("image").optional() }) } } },
    async (req) => {
      const me = await requirePrincipal(req);
      await readLimit(req, me.id);
      const agentId = await ownedAgentOf(db, me.id, req.params.id);
      if (!agentId) throw notFound();
      const run = await latestRun(db, req.params.id);
      // A failure the owner dismissed is no longer shown. One shown is retryable by the Agent's model as it is now.
      if (!run || (run.status === "failed" && run.dismissed_at !== null)) return { run: null };
      if (run.status !== "failed") return { run: toWireRun(run, undefined), ...(await drawingOf(run)) };
      await withRefusedRoutes(db, [run]);
      // External Agents (S8, its switch on): the same owner query carries the Agent's standing (S1's expression, through the owner's view
      // column); an external Agent's failure is retryable while it can reply — bound (`canReply`, §2.2), never by a model's route.
      if (externalWire() !== null) {
        const seen = await readOwnedAgent(db, me.id, agentId, externalViewSql);
        const standing = seen === null ? null : parseStanding(seen.external);
        if (seen !== null && standing !== null) return { run: toWireRun(run, externalRoute(canReply({ model: seen.model, external: standing }))) };
        return { run: toWireRun(run, seen ? await modelRouteOf(db, config, seen) : undefined) };
      }
      const agent = await readOwnedAgent(db, me.id, agentId);
      return { run: toWireRun(run, agent ? await modelRouteOf(db, config, agent) : undefined) };
    },
  );

  // A group's replies as this member may know them: the state of each Agent's, the run of their own (runs.ts `groupRuns`).
  const groupEntry = z.object({ agentId: z.string(), state: z.enum(["replying", "unavailable"]), run: wireRunSchema.optional(), activity: z.literal("image").optional() });
  api.get(
    "/api/conversations/:id/runs",
    { schema: { params: idParams, querystring: empty, response: { 200: z.object({ runs: z.array(groupEntry) }) } } },
    async (req) => {
      const me = await requirePrincipal(req);
      await readLimit(req, me.id);
      return { runs: await groupRuns(db, me.id, req.params.id, config, { pictures: app.agentPort.ledger }) };
    },
  );

  api.post(
    "/api/conversations/:id/runs/:runId/stop",
    { schema: { params: z.object({ id: uuidParam, runId: uuidParam }), querystring: empty, body: noBody, response: { 200: ok } } },
    async (req) => {
      const me = await requirePrincipal(req);
      await writeLimit(req, me.id);
      const { stopped, running, next } = await db.tx((t) => stopRun(t, me.id, req.params.id, req.params.runId, config));
      // (A told reply's announcement brings its owner its whisper as it is now: open again — sync/hub.ts.)
      if (stopped) app.agentPort.announce(stopped);
      // A queued run stopped: the reply queued for what waited behind it, after the stopped one.
      if (next.run) app.agentPort.announce(next.run);
      app.agentPort.actOnTold(next);
      if (running) {
        // This process's worker stops it within 50 ms; a later attempt of it ends stopped (the stop is kept in its row).
        // A run nobody here is working on (another instance's, or one left by a process that is gone) would never read
        // the flag: it is released now, as recovery would end it.
        // An external Agent's run is nobody's here either, but it is not lost: its product is told to stop and the run ends stopped
        // (port-impl.ts `stopExternalRun`; null: no external run).
        if (app.agentWorker.isWorking(req.params.runId)) app.agentPort.stopAsked(req.params.runId);
        else if ((await app.agentPort.stopExternalRun(req.params.runId)) === null) await app.agentPort.releaseRun(req.params.runId);
      }
      return { ok: true as const };
    },
  );

  api.post(
    "/api/conversations/:id/runs/retry",
    { schema: { params: idParams, querystring: empty, body: retryBody, response: { 201: z.object({ run: wireRunSchema }) } } },
    async (req, reply) => {
      const me = await requirePrincipal(req);
      await writeLimit(req, me.id);
      // The failure the owner was shown, by its id (runs.ts `retryRun`).
      // (With S8's switch on, a valid UUID `agentId` names an external Agent's failure in a social conversation; with S8 off, or when
      // absent / null / not a UUID, it is ignored so an in-site retry answers exactly as before this branch.)
      const parsed = externalWire() !== null ? uuidParam.safeParse(req.body.agentId) : null;
      const named = parsed?.success ? parsed.data : undefined;
      const queued = await db.tx((t) =>
        named === undefined ? retryRun(t, me.id, req.params.id, req.body.runId, config) : retryRun(t, me.id, req.params.id, req.body.runId, config, { externalAgentId: named }),
      );
      app.agentPort.announce(queued);
      return reply.code(201).send({ run: queued.run });
    },
  );

  // The owner's 重新生成 on a failed picture card (runs.ts `redrawPicture`): a new reply that draws that message's picture again.
  api.post(
    "/api/conversations/:id/pictures/redraw",
    { schema: { params: idParams, querystring: empty, body: redrawBody, response: { 201: z.object({ run: wireRunSchema }) } } },
    async (req, reply) => {
      const me = await requirePrincipal(req);
      await writeLimit(req, me.id);
      // (Whether its reply could draw now is the port's to say: the reads its offer and its drawing make.)
      const queued = await db.tx((t) => redrawPicture(t, me.id, req.params.id, req.body.seq, config, (tx, agent) => app.agentPort.drawRefusal(tx, agent)));
      app.agentPort.announce(queued);
      return reply.code(201).send({ run: queued.run });
    },
  );

  // Any current member of a group stops Agents calling each other there (runs.ts `haltAgents`); a budget of its own.
  const haltLimit = perPrincipalLimit(app, 20);
  api.post(
    "/api/conversations/:id/agents/halt",
    { schema: { params: idParams, querystring: empty, body: noBody, response: { 200: ok } } },
    async (req) => {
      const me = await requirePrincipal(req);
      await haltLimit(req, me.id);
      const halted = await db.tx((t) => haltAgents(t, req.params.id, me.id, config));
      // Before answering: the interrupted calls are abandoned, and nothing more of them reaches their owners.
      app.agentPort.interruptRuns(halted.running);
      for (const cancelled of halted.cancelled) app.agentPort.announce(cancelled);
      if (halted.notice) conversations.publish({ messages: [halted.notice], conversations: [] }, req.log);
      // What waited behind a queued run it ended gets its reply (announced above): what deciding it appended.
      app.agentPort.actOnTold(halted.next);

      return { ok: true as const };
    },
  );

  api.post(
    "/api/conversations/:id/runs/dismiss",
    { schema: { params: idParams, querystring: empty, body: agentBody, response: { 200: ok } } },
    async (req) => {
      const me = await requirePrincipal(req);
      await writeLimit(req, me.id);
      const dismissed = await db.tx((t) => dismissRun(t, me.id, req.params.id, req.body?.agentId));
      // In a group the others' line for that Agent goes (its owner, who closed it, is not told).
      if (dismissed) app.realtime.pushRunState(dismissed.conversationId, dismissed.runId);
      return { ok: true as const };
    },
  );
}
