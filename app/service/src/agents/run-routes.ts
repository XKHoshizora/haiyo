import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { onSnapshot, type Queryable } from "../db.ts";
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
import { placeOfType, type Place } from "../social/place.ts";
import type { ConversationType } from "../conversations/store.ts";
import { dismissRun, externalRoute, groupRuns, groupRunsIn, haltAgents, latestOwnRuns, redrawPicture, retryRun, stopRun, toWireRun, wireRunSchema, withStartedOver, type RunRow, type StopResult } from "./runs.ts";

const RUN_BATCH_SIZE = 128;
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

/** After the stop commits, announce the queued changes or ask the worker holding the run to settle it. */
export async function afterStop(app: FastifyInstance, runId: string, { stopped, running, next }: StopResult): Promise<void> {
  // A told reply's announcement brings its owner its whisper as it is now: open again.
  if (stopped) app.agentPort.announce(stopped);
  if (next.run) app.agentPort.announce(next.run);
  app.agentPort.actOnTold(next);
  if (!running) return;
  // A local worker checks the flag within 50 ms. An external Agent's product is told to stop.
  // A run nobody here is working on would never read the flag, so release it as recovery would.
  if (app.agentWorker.isWorking(runId)) app.agentPort.stopAsked(runId);
  else if ((await app.agentPort.stopExternalRun(runId)) === null) await app.agentPort.releaseRun(runId);
}

/**
 * The owner's view of their Agent's replies (README "Replies"). For anyone else, and for a
 * conversation that is not an Agent's, a group or a social conversation, a single read answers the JSON 404 exactly as for an id that does not
 * exist. In a group a run's owner stops, retries and dismisses it (retry and dismiss name the Agent, `agentId`), and
 * every current member reads what they may know of the group's replies (`GET …/runs`). In a social conversation (`placeOf`) the same
 * but for retry, which is 404: the owner is there as an observer, the visitor reads the state and may stop the answer to what they asked. The one route here that is not
 * about one owner's runs: a group member's halt of Agents calling each other (`…/agents/halt`).
 * `readLimit`: the budget single and batched reads share with the owner's other reads of their Agents and providers.
 */
export function registerRunRoutes(app: FastifyInstance, { readLimit }: { readLimit: PrincipalLimit }): void {
  const { db, config, conversations } = app.deps;
  const api = app.withTypeProvider<ZodTypeProvider>();
  // Stop, retry and dismiss share one budget; a retry also counts toward the replies one may start a minute.
  const writeLimit = perPrincipalLimit(app, 60);
  const noBody = empty.nullish();

  const ownAnswer = z.object({ run: wireRunSchema.nullable(), activity: z.literal("image").optional(), after: z.number().optional() });
  /**
   * The owner's view of the latest reply in each of `ids` that is their own conversation with an Agent of theirs, by id. A reply that is
   * drawing (images/records.ts `drawingRuns`) has `activity: "image"`, as its push said when the drawing began — for a page loaded or
   * connected again since, whose waiting box would otherwise wait for the picture itself. Only while the picture ledger is read.
   * One that was stopped has `after`: the last message it answers, by which the page tells whether anything was said since.
   */
  const readOwn = async (q: Queryable, readerId: string, ids: readonly string[]) => {
    const found = await latestOwnRuns(q, readerId, ids);
    const running = [...found.values()].flatMap(({ run }) => (run?.status === "running" ? [run.id] : []));
    const drawing = app.agentPort.ledger ? await drawingRuns(q, running) : new Set<string>();
    const answers = new Map<string, z.infer<typeof ownAnswer>>();
    for (const [id, { agentId, clearedSeq, run }] of found) {
      // A failure the owner dismissed is no longer shown. One shown is retryable by the Agent's model as it is now, and never once a new topic began after it.
      if (!run || (run.status === "failed" && run.dismissed_at !== null)) answers.set(id, { run: null });
      else if (run.status === "failed") {
        await withStartedOver(q, [run]);
        answers.set(id, await failedOwn(q, readerId, agentId, run));
      }
      else {
        const stopped = run.status === "stopped" && typeof run.covers_seq === "string";
        // (One that was to answer something its owner cleared left its line there.)
        if (stopped && Number(run.covers_seq) <= clearedSeq) answers.set(id, { run: null });
        else answers.set(id, { run: toWireRun(run, undefined), ...(drawing.has(run.id) ? { activity: "image" as const } : {}), ...(stopped ? { after: Number(run.covers_seq) } : {}) });
      }
    }
    return answers;
  };
  const failedOwn = async (q: Queryable, readerId: string, agentId: string, run: RunRow) => {
    // External Agents (S8, its switch on): the same owner query carries the Agent's standing (S1's expression, through the owner's view
    // column); an external Agent's failure is retryable while it can reply — bound (`canReply`, §2.2), never by a model's route.
    if (externalWire() !== null) {
      const seen = await readOwnedAgent(q, readerId, agentId, externalViewSql);
      const standing = seen === null ? null : parseStanding(seen.external);
      if (seen !== null && standing !== null) return { run: toWireRun(run, externalRoute(canReply({ model: seen.model, external: standing }))) };
      return { run: toWireRun(run, seen ? await modelRouteOf(q, config, seen) : undefined) };
    }
    const agent = await readOwnedAgent(q, readerId, agentId);
    return { run: toWireRun(run, agent ? await modelRouteOf(q, config, agent) : undefined) };
  };

  const groupEntry = z.object({ agentId: z.string(), state: z.enum(["replying", "unavailable"]).optional(), run: wireRunSchema.optional(), answer: z.object({ id: z.string(), status: z.enum(["replying", "stopped"]) }).optional(), activity: z.literal("image").optional(), after: z.number().optional() });
  const groupAnswer = z.object({ runs: z.array(groupEntry) });
  const readGroup = async (q: Queryable, readerId: string, id: string) => ({
    runs: await groupRuns(q, readerId, id, config, { pictures: app.agentPort.ledger }),
  });

  const batchAnswer = z.object({ conversations: z.record(z.string(), z.union([ownAnswer, groupAnswer])) });
  api.get(
    "/api/runs/latest",
    { schema: { querystring: empty, response: { 200: batchAnswer } } },
    async (req) => {
      const me = await requirePrincipal(req);
      await readLimit(req, me.id);
      // Membership, the latest visible activity and each single read must describe the same stay.
      return onSnapshot(db, async (t) => {
        const { rows } = await t.query<{ id: string; type: ConversationType }>(
          `select c.id, c.type
             from memberships me
             join conversations c on c.id = me.conversation_id
             left join messages m on m.conversation_id = c.id and m.seq = c.seq and m.seq > me.joined_seq
            where me.principal_id = $1 and me.left_seq is null
              and (c.type in ('agent', 'agent_social') or (c.type = 'group' and exists (
                select 1 from memberships a join principals p on p.id = a.principal_id and p.kind = 'agent'
                 where a.conversation_id = c.id and a.left_seq is null)))
            order by coalesce(m.created_at, c.created_at) desc, c.id desc
            limit $2`,
          [me.id, RUN_BATCH_SIZE],
        );
        const own = await readOwn(t, me.id, rows.flatMap((c) => (c.type === "agent" ? [c.id] : [])));
        const shared = new Map<string, Place>(rows.flatMap(({ id, type }) => (type === "agent" ? [] : [[id, placeOfType(type, id, { conversationId: id })] as const])));
        const runsIn = await groupRunsIn(t, me.id, shared, config, { pictures: app.agentPort.ledger });
        // In the order of `rows`, the most recently active first (README): one's own chats and shared ones together.
        const conversations: z.infer<typeof batchAnswer>["conversations"] = {};
        for (const { id } of rows) {
          const runs = runsIn.get(id);
          const answer = runs ? { runs } : own.get(id);
          if (answer) conversations[id] = answer;
        }
        return { conversations };
      });
    },
  );

  api.get(
    "/api/conversations/:id/run",
    { schema: { params: idParams, querystring: empty, response: { 200: ownAnswer } } },
    async (req) => {
      const me = await requirePrincipal(req);
      await readLimit(req, me.id);
      const [answer] = (await readOwn(db, me.id, [req.params.id])).values();
      if (!answer) throw notFound();
      return answer;
    },
  );

  api.get(
    "/api/conversations/:id/runs",
    { schema: { params: idParams, querystring: empty, response: { 200: groupAnswer } } },
    async (req) => {
      const me = await requirePrincipal(req);
      await readLimit(req, me.id);
      return readGroup(db, me.id, req.params.id);
    },
  );

  api.post(
    "/api/conversations/:id/runs/:runId/stop",
    { schema: { params: z.object({ id: uuidParam, runId: uuidParam }), querystring: empty, body: noBody, response: { 200: ok } } },
    async (req) => {
      const me = await requirePrincipal(req);
      await writeLimit(req, me.id);
      const result = await db.tx((t) => stopRun(t, me.id, req.params.id, req.params.runId, config));
      await afterStop(app, req.params.runId, result);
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

  // Any current member of a group, or of a group of Agents, stops Agents calling each other there (runs.ts `haltAgents`); a budget of its own.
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
