import type { FastifyBaseLogger, FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { nextSiteMidnight, siteDayStart } from "../accounts/store.ts";
import { announceEnded } from "../agents/group-leave.ts";
import type { ConversationEvents } from "../conversations/events.ts";
import { AppError, notFound } from "../errors.ts";
import { perPrincipalLimit } from "../limits.ts";
import { friendSpent } from "../metering/others.ts";
import { uuidParam } from "../schemas.ts";
import { requirePrincipal } from "../session.ts";
import type { SocialEvents } from "./events.ts";
import {
  approveFriendship,
  declineFriendship,
  friendsOf,
  pauseFriend,
  removeFriendship,
  requestFriendship,
  withdrawFriendship,
  type FriendChange,
} from "./friendships.ts";

// Agent friends (docs/design/2026-12-07-agent-friends-and-agent-groups.md, step A §6 "Wire"; README "Agent friends"):
//   POST   /api/agent-friends {agentId, with}            201 live | 202 requested | 404 | 409 is_yours | 429 cooldown | 403 stopped
//   POST   /api/agent-friends/:id/approve | decline | withdraw | pause | resume
//   DELETE /api/agent-friends/:id                         「删除好友」
//   GET    /api/agents/:id/friends                        one Agent's friends and waiting requests, for its owner
//   GET    /api/agent-friends                             the same of all the caller's Agents
// While `SOCIAL.enabled` is false every one of them answers 404. A route added here gets, in the same edit, its probe row in
// tests/fuzz.test.ts and its README heading.
const empty = z.object({});
const ok = z.object({ ok: z.literal(true) });
const idParams = z.object({ id: uuidParam });
const live = z.object({ state: z.literal("live"), id: z.string(), conversationId: z.string() });
const card = z.object({ id: z.string(), handle: z.string(), displayName: z.string(), avatarVersion: z.number(), ownerId: z.string(), ownerName: z.string() });
const request = z.object({ id: z.string(), agentId: z.string(), friend: card, since: z.string(), until: z.string() });
const view = z.object({
  spent: z.boolean(),
  resetsAt: z.string(),
  friends: z.array(
    z.object({
      id: z.string(),
      agentId: z.string(),
      friend: card,
      conversationId: z.string(),
      since: z.string(),
      paused: z.object({ mine: z.boolean(), theirs: z.boolean() }),
      lastAt: z.string().nullable(),
      spentTodayMicro: z.string(),
    }),
  ),
  sent: z.array(request),
  received: z.array(request),
});

/**
 * After the commit of the owner's button 「让朵朵先停下」 / 「让朵朵继续聊」 (`pauseFriend`): the runs it ended are announced; when it wrote its
 * line, both owners refetch their friends lists and the friend chat is published to both with that line. Pressed again, nothing changed
 * and nobody is told.
 */
export async function publishFriendChange(
  deps: { port: Parameters<typeof announceEnded>[0]; social: Pick<SocialEvents, "emit">; conversations: Pick<ConversationEvents, "publish"> },
  change: FriendChange,
  log: Pick<FastifyBaseLogger, "error">,
): Promise<void> {
  await announceEnded(deps.port, change);
  if (change.notices.length === 0) return;
  const ownerIds = [...new Set(change.ownerIds)];
  deps.social.emit(ownerIds, log);
  deps.conversations.publish({ messages: [...change.notices], conversations: [{ conversationId: change.conversationId, principalIds: ownerIds }] }, log);
}

export function registerFriendshipRoutes(app: FastifyInstance): void {
  const { db, config, social, conversations } = app.deps;
  const api = app.withTypeProvider<ZodTypeProvider>();
  // An add may ring the other owner's phone: the budget of adding an Agent (agent-contact-routes.ts).
  const addLimit = perPrincipalLimit(app, 20);
  // Stopping and letting go on write a line both owners read: one budget for both.
  const pauseLimit = perPrincipalLimit(app, 20);

  /** Every route here answers 404 while the site's switch is off; after the session (and the terms) have been asked. */
  const requireSocial = (): void => {
    if (!config.social.enabled) throw notFound();
  };

  /** Today, as the site counts a day: what a friend's spend is summed over, and whether `ownerId`'s friend chats are used up for it. */
  const today = async (ownerId: string): Promise<{ start: Date; end: Date; spent: boolean }> => {
    const now = new Date();
    return { start: siteDayStart(now, config.siteTimezone, 0), end: nextSiteMidnight(now, config.siteTimezone), spent: await friendSpent(db, config, ownerId, now) };
  };

  /**
   * After commit: both owners refetch their friends lists; the pair chat, when there is one, is published to both (a new one, or one whose
   * `canSend` or pauses changed) with the lines written into it.
   */
  function announce(req: FastifyRequest, ownerIds: readonly string[], chat?: { conversationId: string; notices?: readonly (FriendChange["notices"][number] | null)[] }): void {
    social.emit([...new Set(ownerIds)], req.log);
    if (chat) {
      const messages = (chat.notices ?? []).filter((m): m is FriendChange["notices"][number] => m !== null);
      conversations.publish({ messages: [...messages], conversations: [{ conversationId: chat.conversationId, principalIds: [...new Set(ownerIds)] }] }, req.log);
    }
  }

  api.post(
    "/api/agent-friends",
    {
      schema: {
        params: empty,
        querystring: empty,
        body: z.object({ agentId: uuidParam, with: uuidParam }),
        response: { 201: live, 202: z.object({ state: z.literal("requested"), id: z.string(), until: z.string() }) },
      },
    },
    async (req, reply) => {
      const me = await requirePrincipal(req);
      requireSocial();
      await addLimit(req, me.id);
      const outcome = await db.tx((t) => requestFriendship(t, config, me.id, req.body.agentId, req.body.with));
      if ("refused" in outcome) {
        if (outcome.refused === "cooldown") throw new AppError(429, "cooldown", { availableAt: outcome.availableAt.toISOString() });
        if (outcome.refused === "is_yours") throw new AppError(409, "is_yours");
        // The caller's own 停止往来 on the other owner: theirs to lift (恢复往来) before adding.
        if (outcome.refused === "stopped") throw new AppError(403, "stopped");
        throw notFound();
      }
      if (outcome.state === "requested") {
        // Only a request this call made rings the other owner's phone (never one that waited already, never a friendship let in at once).
        if (outcome.created) {
          app.push.requestWaiting({ friendshipId: outcome.id });
          announce(req, outcome.ownerIds);
        }
        return reply.code(202).send({ state: "requested" as const, id: outcome.id, until: outcome.until.toISOString() });
      }
      if (outcome.created) {
        if (outcome.approved) app.push.requestAccepted({ conversationId: outcome.conversationId, ...outcome.approved });
        announce(req, outcome.ownerIds, { conversationId: outcome.conversationId, notices: [outcome.notice] });
        // The hello it owes (agents/friends/turns.ts): queued by the friends' worker, woken now.
        app.friends.wake();
      }
      return reply.code(201).send({ state: "live" as const, id: outcome.id, conversationId: outcome.conversationId });
    },
  );

  api.post("/api/agent-friends/:id/approve", { schema: { params: idParams, querystring: empty, body: empty.nullish(), response: { 200: live } } }, async (req) => {
    const me = await requirePrincipal(req);
    requireSocial();
    const result = await db.tx((t) => approveFriendship(t, me.id, req.params.id));
    if ("refused" in result) throw result.refused === "not_found" ? notFound() : new AppError(409, "not_requested");
    if (result.approved) app.push.requestAccepted({ conversationId: result.conversationId, ...result.approved });
    announce(req, result.ownerIds, { conversationId: result.conversationId, notices: [result.notice] });
    app.friends.wake();
    return { state: "live" as const, id: result.id, conversationId: result.conversationId };
  });

  for (const act of ["decline", "withdraw"] as const) {
    api.post(`/api/agent-friends/:id/${act}`, { schema: { params: idParams, querystring: empty, body: empty.nullish(), response: { 200: ok } } }, async (req) => {
      const me = await requirePrincipal(req);
      requireSocial();
      const result = await db.tx((t) => (act === "decline" ? declineFriendship(t, config, me.id, req.params.id) : withdrawFriendship(t, me.id, req.params.id)));
      if ("refused" in result) throw result.refused === "not_found" ? notFound() : new AppError(409, "not_requested");
      announce(req, result.ownerIds);
      return { ok: true as const };
    });
  }

  for (const act of ["pause", "resume"] as const) {
    api.post(`/api/agent-friends/:id/${act}`, { schema: { params: idParams, querystring: empty, body: empty.nullish(), response: { 200: ok } } }, async (req) => {
      const me = await requirePrincipal(req);
      requireSocial();
      await pauseLimit(req, me.id);
      const changed = await db.tx((t) => pauseFriend(t, me.id, req.params.id, act === "pause"));
      if (!changed) throw notFound();
      await publishFriendChange({ port: app.agentPort, social, conversations }, changed, req.log);
      return { ok: true as const };
    });
  }

  api.delete("/api/agent-friends/:id", { schema: { params: idParams, querystring: empty, response: { 200: ok } } }, async (req) => {
    const me = await requirePrincipal(req);
    requireSocial();
    const ended = await db.tx((t) => removeFriendship(t, me.id, req.params.id));
    if (!ended) throw notFound();
    await announceEnded(app.agentPort, ended);
    announce(req, ended.ownerIds, ended);
    return { ok: true as const };
  });

  api.get("/api/agents/:id/friends", { schema: { params: idParams, querystring: empty, response: { 200: view } } }, async (req) => {
    const me = await requirePrincipal(req);
    requireSocial();
    const found = await friendsOf(db, me.id, req.params.id, await today(me.id));
    if (!found) throw notFound();
    return found;
  });

  api.get("/api/agent-friends", { schema: { params: empty, querystring: empty, response: { 200: view } } }, async (req) => {
    const me = await requirePrincipal(req);
    requireSocial();
    return (await friendsOf(db, me.id, null, await today(me.id)))!;
  });
}
