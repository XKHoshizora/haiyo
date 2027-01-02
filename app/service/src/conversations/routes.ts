import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { announceEnded } from "../agents/group-leave.ts";
import { discardBlob } from "../attachments/pending.ts";
import { AVATAR_HEADERS, avatarBudget, dropAvatar, readStoredAvatar, registerAvatarPut, storeAvatar } from "../principals/avatar-upload.ts";
import { notFound } from "../errors.ts";
import { perPrincipalLimit, type PrincipalLimit } from "../limits.ts";
import { agentProfileShape, remarkShape } from "../messages/principals.ts";
import { groupTitle, uuidParam } from "../schemas.ts";
import { requirePrincipal } from "../session.ts";
import { clearChat } from "./clear.ts";
import type { Change } from "./events.ts";
import { addMember, assertMayChangeAvatar, createGroup, groupAvatarKey, handOverGroup, joinGroup, removeMember, renameGroup, swapGroupAvatar } from "./groups.ts";
import { clearNotice } from "./notice.ts";
import { groupsOn, listMembers } from "./store.ts";
import { seenTakenOut } from "./taken-out.ts";
import { pushWhispers } from "../whispers/routes.ts";

const empty = z.object({});
const ok = z.object({ ok: z.literal(true) });
const idParams = z.object({ id: uuidParam });

export function registerConversationRoutes(app: FastifyInstance, agentGroupChanges: PrincipalLimit): void {
  const { db, conversations, blobs } = app.deps;
  const api = app.withTypeProvider<ZodTypeProvider>();

  const createLimit = perPrincipalLimit(app, 10);
  // Renaming, adding and removing (or leaving) each append a notice every member gets: one shared budget.
  const changeLimit = perPrincipalLimit(app, 20);

  api.post(
    "/api/conversations",
    {
      schema: {
        params: empty,
        querystring: empty,
        body: z.object({
          title: groupTitle,
          // Bounded only to keep input small; the 500-member rule is a 403 in createGroup.
          memberIds: z.array(uuidParam).max(1000),
          agentIds: z.array(uuidParam).max(1000).optional(),
          // The press this is, repeated by a second try at it. Absent from a page loaded before there was one.
          clientTxn: uuidParam.optional(),
        }).refine(({ memberIds, agentIds }) => {
          const count = memberIds.length + (agentIds?.length ?? 0);
          return count >= 2 && count <= 1000;
        }),
        response: { 201: z.object({ id: z.string() }) },
      },
    },
    async (req, reply) => {
      const me = await requirePrincipal(req);
      await (req.body.memberIds.length ? createLimit : agentGroupChanges)(req, me.id);

      const { conversationId, change } = await db.tx((t) => createGroup(t, me.id, req.body.title, req.body.memberIds, req.body.agentIds, groupsOn(app.deps.config), req.body.clientTxn));
      conversations.publish(change, req.log);
      return reply.code(201).send({ id: conversationId });
    },
  );

  // This is a preference, including on a seat that can only watch. Publishing to the whole group
  // would tell everyone that the person changed something. Only their own sessions need a refresh.
  const choose = async (req: FastifyRequest, id: string, choice: "muted" | "pinned" | "marked_unread" | "hidden_seq" | "notice_seen_seq", value: boolean | number | null) => {
    const me = await requirePrincipal(req);
    // (Never past the chat's own newest: that would hide what is yet to be said. A notice stays seen when a page that has an older one says so.)
    const newest = "least($3::bigint, (select seq from conversations where id = $1))";
    const chosen = choice === "hidden_seq" ? `case when $3::bigint is not null then ${newest} end` : choice === "notice_seen_seq" ? `greatest(notice_seen_seq, ${newest})` : "$3";
    const changed = await db.query(`update memberships set ${choice} = ${chosen} where conversation_id = $1 and principal_id = $2 and left_seq is null`, [id, me.id, value]);
    if (!changed.rowCount) throw notFound();
    conversations.publish({ messages: [], conversations: [{ conversationId: id, principalIds: [me.id] }] }, req.log);
    return me;
  };
  api.put(
    "/api/conversations/:id/mute",
    { schema: { params: idParams, querystring: empty, body: z.object({ muted: z.boolean() }).strict(), response: { 200: ok } } },
    async (req) => {
      const me = await choose(req, req.params.id, "muted", req.body.muted);
      app.push.badgeMayHaveChanged(me.id, me.sessionId);
      return { ok: true as const };
    },
  );
  api.put(
    "/api/conversations/:id/pin",
    { schema: { params: idParams, querystring: empty, body: z.object({ pinned: z.boolean() }).strict(), response: { 200: ok } } },
    async (req) => {
      await choose(req, req.params.id, "pinned", req.body.pinned);
      return { ok: true as const };
    },
  );
  // (The read marker stays where it is, so the others' 已读 says what it said.)
  api.put(
    "/api/conversations/:id/unread",
    { schema: { params: idParams, querystring: empty, body: z.object({ unread: z.boolean() }).strict(), response: { 200: ok } } },
    async (req) => {
      const me = await choose(req, req.params.id, "marked_unread", req.body.unread);
      app.push.badgeMayHaveChanged(me.id, me.sessionId);
      return { ok: true as const };
    },
  );
  // (The seq comes from the page that asks: what was said since it last heard of the chat is news, and brings the chat back at once.)
  api.put(
    "/api/conversations/:id/hidden",
    { schema: { params: idParams, querystring: empty, body: z.object({ seq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable() }).strict(), response: { 200: ok } } },
    async (req) => {
      const me = await choose(req, req.params.id, "hidden_seq", req.body.seq);
      app.push.badgeMayHaveChanged(me.id, me.sessionId);
      return { ok: true as const };
    },
  );

  // (The seq is the newest the page had: what was said since is still to be seen. My whispers elsewhere may point at what is gone for me now.)
  api.put(
    "/api/conversations/:id/cleared",
    {
      schema: {
        params: idParams,
        querystring: empty,
        body: z.strictObject({ seq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER) }),
        response: { 200: ok.extend({ clearedSeq: z.number(), clearedAt: z.string() }) },
      },
    },
    async (req) => {
      const me = await requirePrincipal(req);
      const { id } = req.params;
      const cleared = await clearChat(db, me.id, id, req.body.seq);
      conversations.publish({ messages: [], conversations: [{ conversationId: id, principalIds: [me.id] }] }, req.log);
      app.push.badgeMayHaveChanged(me.id, me.sessionId);
      app.realtime.pushWhispersPointingInto(me.id, id);
      return { ok: true as const, ...cleared };
    },
  );

  // The seq is that of the notice the page showed: one published meanwhile is still to be seen.
  api.put(
    "/api/conversations/:id/notice/seen",
    { schema: { params: idParams, querystring: empty, body: z.strictObject({ seq: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER) }), response: { 200: ok } } },
    async (req) => {
      await choose(req, req.params.id, "notice_seen_seq", req.body.seq);
      return { ok: true as const };
    },
  );
  api.delete(
    "/api/conversations/:id/notice",
    { schema: { params: idParams, querystring: empty, response: { 200: ok } } },
    async (req) => {
      const me = await requirePrincipal(req);
      await changeLimit(req, me.id);
      conversations.publish(await db.tx((t) => clearNotice(t, req.params.id, me.id, groupsOn(app.deps.config))), req.log);
      return { ok: true as const };
    },
  );

  // 知道了 to 「你被移出了…」. Mine alone, and my other pages drop the line too. Nothing waiting there (said on another device, never a
  // member, no such group) is the same answer: there is nothing left to say, and nothing is told of the group.
  api.post(
    "/api/conversations/:id/taken-out/seen",
    { schema: { params: idParams, querystring: empty, response: { 200: ok } } },
    async (req) => {
      const me = await requirePrincipal(req);
      const id = req.params.id;
      if (await seenTakenOut(db, me.id, id)) conversations.publish({ messages: [], conversations: [{ conversationId: id, principalIds: [me.id] }] }, req.log);
      return { ok: true as const };
    },
  );

  api.patch(
    "/api/conversations/:id",
    {
      schema: {
        params: idParams,
        querystring: empty,
        body: z.object({ title: groupTitle }),
        response: { 200: z.object({ id: z.string(), title: z.string() }) },
      },
    },
    async (req) => {
      const me = await requirePrincipal(req);
      await changeLimit(req, me.id);
      const change = await db.tx((t) => renameGroup(t, req.params.id, me.id, req.body.title));
      conversations.publish(change, req.log);
      return { id: req.params.id, title: req.body.title };
    },
  );

  api.put(
    "/api/conversations/:id/creator",
    { schema: { params: idParams, querystring: empty, body: z.strictObject({ principalId: uuidParam }), response: { 200: ok } } },
    async (req) => {
      const me = await requirePrincipal(req);
      await changeLimit(req, me.id);
      const change = await db.tx((t) => handOverGroup(t, req.params.id, me.id, req.body.principalId, groupsOn(app.deps.config)));
      conversations.publish(change, req.log);
      return { ok: true as const };
    },
  );

  // The group's avatar, a group of Agents' too: only the creator changes it. A change counts in the avatar budget (shared with a person's and an
  // Agent's avatars: every one is a blob write) and in the budget of the other group changes.
  const avatarLimit = avatarBudget(app);
  registerAvatarPut(app, "/api/conversations/:id/avatar", idParams, async (req, body) => {
    const me = await requirePrincipal(req);
    await changeLimit(req, me.id);
    await avatarLimit(req, me.id);
    const id = (req.params as { id: string }).id;
    await assertMayChangeAvatar(db, id, me.id, groupsOn(app.deps.config));
    let change = null as Change | null;
    await storeAvatar(app, req.log, body, async (t, key) => {
      const swapped = await swapGroupAvatar(t, id, me.id, key, groupsOn(app.deps.config));
      change = swapped.change;
      return swapped.previous;
    });
    if (change) conversations.publish(change, req.log);
  });

  api.delete(
    "/api/conversations/:id/avatar",
    { schema: { params: idParams, querystring: empty, response: { 200: ok } } },
    async (req) => {
      const me = await requirePrincipal(req);
      await changeLimit(req, me.id);
      let change = null as Change | null;
      await dropAvatar(app, req.log, async (t) => {
        const swapped = await swapGroupAvatar(t, req.params.id, me.id, null, groupsOn(app.deps.config));
        change = swapped.change;
        return swapped.previous;
      });
      if (change) conversations.publish(change, req.log);
      return { ok: true as const };
    },
  );

  /** What `GET`/`HEAD …/avatar` answer: the stored image, to a current member only; 404 for everyone else and for a group without one. */
  async function avatarOf(req: FastifyRequest<{ Params: { id: string } }>, whole: boolean) {
    const me = await requirePrincipal(req);
    const key = await groupAvatarKey(db, req.params.id, me.id);
    const stored = key ? await readStoredAvatar(blobs, key, whole) : null;
    if (!stored) throw notFound();
    return stored;
  }
  const avatarSchema = { params: idParams, querystring: empty };
  // Declared before the GET, so Fastify does not derive a HEAD from it (that one would read the whole blob).
  app.withTypeProvider<ZodTypeProvider>().head("/api/conversations/:id/avatar", { schema: avatarSchema }, async (req, reply) => {
    const found = await avatarOf(req, false);
    reply.headers(AVATAR_HEADERS).type(found.type);
    if (found.complete) reply.header("content-length", String(found.body.length));
    return reply.send();
  });
  api.get("/api/conversations/:id/avatar", { schema: avatarSchema }, async (req, reply) => {
    const found = await avatarOf(req, true);
    return reply.headers(AVATAR_HEADERS).type(found.type).send(found.body);
  });

  api.get(
    "/api/conversations/:id/members",
    {
      schema: {
        params: idParams,
        querystring: empty,
        response: {
          200: z.object({
            members: z.array(
              z.object({
                id: z.string(),
                handle: z.string(),
                displayName: z.string(),
                avatarVersion: z.number(),
                kind: z.enum(["human", "agent"]),
                role: z.enum(["speaker", "observer"]),
                isCreator: z.boolean(),
                ...agentProfileShape,
                ...remarkShape,
              }),
            ),
          }),
        },
      },
    },
    async (req) => {
      const me = await requirePrincipal(req);
      const members = await listMembers(db, me.id, req.params.id, app.deps.config);
      if (!members) throw notFound();
      return { members };
    },
  );

  api.post(
    "/api/conversations/:id/members",
    {
      schema: {
        params: idParams,
        querystring: empty,
        body: z.object({ principalId: uuidParam }),
        response: { 201: ok },
      },
    },
    async (req, reply) => {
      const me = await requirePrincipal(req);
      await changeLimit(req, me.id);
      const change = await db.tx((t) => addMember(t, req.params.id, me.id, req.body.principalId, groupsOn(app.deps.config)));
      conversations.publish(change, req.log);
      return reply.code(201).send({ ok: true as const });
    },
  );

  // A watcher can be here through an ordinary group even on a site with Agent groups off.
  // One address and the same twenty attempts for both. The switch only decides which
  // conversations are visible, never where to retry a join.
  api.post(
    "/api/conversations/:id/join",
    { schema: { params: idParams, querystring: empty, response: { 200: ok } } },
    async (req) => {
      const me = await requirePrincipal(req);
      await agentGroupChanges(req, me.id);
      const change = await db.tx((t) => joinGroup(t, req.params.id, me.id, groupsOn(app.deps.config)));
      conversations.publish(change, req.log);
      return { ok: true as const };
    },
  );

  // Whether the Agents stay is the choice of whoever leaves, or of the creator taking somebody out. Keep it
  // off the old DELETE: a service that did not recognise a query option there could silently take the Agents
  // away too. Every exit uses the same change budget and delivers the same committed result to the other devices.
  const remove = async (req: FastifyRequest, id: string, target: string | { personId?: string; keepAgents: boolean }) => {
    const me = await requirePrincipal(req);
    await changeLimit(req, me.id);
    const who = typeof target === "string" ? target : { ...target, agentGroups: groupsOn(app.deps.config) };
    const { change, ended, whispers, personLeft, droppedAvatar } = await db.tx((t) => removeMember(t, id, me.id, who));
    // The replies of the Agents that left end (as a pause ends them) before the answer.
    await announceEnded(app.agentPort, ended);
    if (droppedAvatar) await discardBlob({ db, blobs }, droppedAvatar, req.log);
    conversations.publish(change, req.log);
    // The whispers that leaving expired, each to its owner (after the leaving's own pushes); and the person who left, her
    // whispers elsewhere that point here, as they read now (found on her own queue: the hub's).
    pushWhispers(app.realtime, whispers);
    if (personLeft) app.realtime.pushWhispersPointingInto(personLeft, id);
    return { ok: true as const };
  };

  api.post(
    "/api/conversations/:id/leave",
    { schema: { params: idParams, querystring: empty, body: z.object({ keepAgents: z.boolean() }), response: { 200: ok } } },
    (req) => remove(req, req.params.id, req.body),
  );

  api.post(
    "/api/conversations/:id/members/:principalId/remove",
    {
      schema: {
        params: z.object({ id: uuidParam, principalId: uuidParam }),
        querystring: empty,
        body: z.object({ keepAgents: z.boolean() }),
        response: { 200: ok },
      },
    },
    (req) => remove(req, req.params.id, { personId: req.params.principalId, keepAgents: req.body.keepAgents }),
  );

  api.delete(
    "/api/conversations/:id/members/:principalId",
    {
      schema: {
        params: z.object({ id: uuidParam, principalId: uuidParam }),
        querystring: empty,
        response: { 200: ok },
      },
    },
    (req) => remove(req, req.params.id, req.params.principalId),
  );
}
