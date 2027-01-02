import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { noteTimeZone } from "../accounts/zone.ts";
import { onSessionEnded } from "../auth/auth.ts";
import { perPrincipalLimit } from "../limits.ts";
import { wireMessageSchema } from "../messages/model.ts";
import { syncPrincipalSchema } from "../messages/principals.ts";
import { requirePrincipal } from "../session.ts";
import { wireWhisperSchema } from "../whispers/wire.ts";
import { Hub } from "./hub.ts";
import { notFound } from "../errors.ts";
import { uuidParam } from "../schemas.ts";
import { CATCHUP_MAX_POSITIONS, catchUp, SYNC_HELD_MAX, syncConversation, syncView } from "./read.ts";
import { createTicketStore, type TicketStore } from "./tickets.ts";
import { registerWebSocketRoute, type OtherSocket } from "./ws.ts";

const empty = z.object({});
const role = z.enum(["speaker", "observer"]);

/** One conversation as the caller sees it: an element of `/api/sync`'s `conversations`, and `GET /api/conversations/:id`. */
export const conversationEntrySchema = z.object({
  id: z.string(),
  type: z.enum(["direct", "group", "agent", "agent_social"]),
  title: z.string().nullable(),
  creatorId: z.string().optional(),
  avatarVersion: z.number().optional(),
  myRole: role,
  removed: z.literal(true).optional(),
  closed: z.boolean(),
  createdAt: z.string(),
  peerId: z.string().optional(),
  agentId: z.string().optional(),
  agent: z.object({ paused: z.boolean(), deleted: z.boolean() }).optional(),
  canSend: z.object({ ok: z.boolean(), reason: z.enum(["blocked", "not_friends", "account_closed", "account_unavailable", "closed", "agent_deleted", "no_access", "agent_unavailable"]).optional() }),
  // Social conversations only: the two participants and their Agents with their owners (nothing owner-only).
  social: z
    .object({
      participants: z.array(z.string()),
      agents: z.array(z.object({ id: z.string(), ownerId: z.string() })),
      // Agent friends (step A): only on the pair chat of two Agent friends — its kind, and the friendship as it stands.
      kind: z.enum(["friends", "group"]).optional(),
      paused: z.array(z.string()).optional(),
      friendship: z.object({ id: z.string(), state: z.enum(["requested", "live", "ended"]), paused: z.array(z.string()) }).optional(),
    })
    .optional(),
  members: z.array(z.object({ id: z.string(), role, isCreator: z.boolean() })),
  lastSeq: z.number(),
  gistAt: z.number().optional(),
  readSeq: z.number(),
  joinedSeq: z.number().optional(),
  seatVersion: z.number().optional(),
  attentionAfterSeq: z.number().optional(),
  watchSeq: z.number().optional(),
  unread: z.number(),
  muted: z.literal(true).optional(),
  unreadMentions: z.number().optional(),
  pinned: z.literal(true).optional(),
  markedUnread: z.literal(true).optional(),
  hiddenSeq: z.number().optional(),
  clearedSeq: z.number().optional(),
  clearedAt: z.string().optional(),
  clearedNewestAt: z.string().optional(),
  notice: z.object({ seq: z.number(), text: z.string(), at: z.string(), seen: z.literal(true).optional() }).optional(),
  peerReadSeq: z.number().optional(),
  // The caller's own open whispers there, when there are any (src/whispers/).
  whispers: z.number().optional(),
  // Errands (托办; lane A's A8b fills these): of an errand's thread S, to an owner who observes it, the errand and where it stands —
  // whose turn is next, idle, and whether a done errand still listens.
  errand: z
    .object({
      id: z.string(),
      state: z.enum(["drafting", "holding", "open", "done", "ended"]),
      initiatorId: z.string(),
      targetId: z.string(),
      nextSide: z.enum(["initiator", "target"]).nullable(),
      idle: z.boolean(),
      listening: z.boolean(),
      consulting: z.enum(["initiator", "target"]).nullable().optional(),
      // An errand to a person (P2), only then: its kind, A and X's name as asked, when it expires (the post + the lifetime). Shown to A and P.
      targetKind: z.literal("person").optional(),
      ownerId: z.string().optional(),
      ownerName: z.string().optional(),
      agentName: z.string().optional(),
      expiresAt: z.string().nullable().optional(),
      // One life §6 (a person errand only): null while not closed; to A how it closed, to P only "closed".
      close: z.string().nullable().optional(),
    })
    .optional(),
  // Of an own conversation, to its owner: the errands of that Agent still live.
  errands: z.array(z.object({ id: z.string(), targetId: z.string(), state: z.enum(["drafting", "holding", "open"]) })).optional(),
});

const syncResponse = z.object({
  unreadTotal: z.number().int().nonnegative(),
  me: z.object({ id: z.string(), handle: z.string(), displayName: z.string(), avatarVersion: z.number(), email: z.string() }),
  // The site's Agent social switch.
  social: z.object({ enabled: z.boolean(), groups: z.literal(true).optional() }),
  conversations: z.array(conversationEntrySchema),
  principals: z.array(syncPrincipalSchema),
  removed: z.array(z.object({ conversationId: z.string(), seq: z.number().int().positive(), recalled: z.literal(true).optional(), files: z.array(z.string()).optional() })).optional(),
  takenOut: z.array(z.object({ conversationId: z.string(), title: z.string().nullable() })).optional(),
  messages: z.array(wireMessageSchema),
  short: z.array(z.string()).optional(),
  whispers: z.array(wireWhisperSchema).optional(),
});

/** `held` of a short sync: the ids of the conversations whose messages the client holds, with commas; empty when it holds none. */
const heldConversations = z
  .string()
  .transform((s) => (s === "" ? [] : s.split(",")))
  .pipe(z.array(z.uuid()).max(SYNC_HELD_MAX));

/** `{conversationId: lastSeqTheClientHas}`: ≤ 500 uuid keys (case-insensitive, lower-cased), bounded non-negative integers. */
const positions = z
  .record(z.uuid(), z.number().int().min(0).max(Number.MAX_SAFE_INTEGER))
  .refine((r) => Object.keys(r).length <= CATCHUP_MAX_POSITIONS, "too many positions")
  .refine((r) => new Set(Object.keys(r).map((k) => k.toLowerCase())).size === Object.keys(r).length, "duplicate id")
  .transform((r) => new Map(Object.entries(r).map(([id, seq]) => [id.toLowerCase(), seq])));

const catchUpResponse = z.object({ messages: z.array(wireMessageSchema), gone: z.array(z.string()), more: z.boolean(), cleared: z.record(z.string(), z.object({ seq: z.number(), at: z.string().optional() })).optional(), whispers: z.array(wireWhisperSchema).optional() });

function registerSyncRoutes(app: FastifyInstance, tickets: TicketStore): void {
  const { db, config } = app.deps;
  const api = app.withTypeProvider<ZodTypeProvider>();
  const ticketLimit = perPrincipalLimit(app, 30);
  const syncLimit = perPrincipalLimit(app, 60);
  const conversationLimit = perPrincipalLimit(app, 120);
  const catchUpLimit = perPrincipalLimit(app, 60);

  api.get(
    "/api/sync",
    { schema: { params: empty, querystring: z.object({ held: heldConversations.optional() }), response: { 200: syncResponse } } },
    async (req) => {
      const me = await requirePrincipal(req);
      await syncLimit(req, me.id);
      const { timeZone, ...view } = await syncView(db, me.id, config, req.query.held);
      // Each (re)connection says the client's zone again (`X-Time-Zone`): a traveller's new one is kept (accounts/zone.ts).
      await noteTimeZone(db, req, me.id, timeZone);
      return { me: { id: me.id, handle: me.handle, displayName: me.displayName, avatarVersion: me.avatarVersion, email: me.email }, ...view };
    },
  );

  // What a client fetches on a `conversation` push instead of a full sync. Not a current member: 404, like
  // an id that does not exist.
  api.get(
    "/api/conversations/:id",
    { schema: { params: z.object({ id: uuidParam }), querystring: empty, response: { 200: conversationEntrySchema } } },
    async (req) => {
      const me = await requirePrincipal(req);
      await conversationLimit(req, me.id);
      const entry = await syncConversation(db, me.id, req.params.id, config);
      if (!entry) throw notFound();
      return entry;
    },
  );

  api.post(
    "/api/sync/catchup",
    {
      schema: { params: empty, querystring: empty, body: z.object({ positions }), response: { 200: catchUpResponse } },
    },
    async (req) => {
      const me = await requirePrincipal(req);
      await catchUpLimit(req, me.id);
      return catchUp(db, me.id, req.body.positions, config);
    },
  );

  api.post(
    "/api/ws-ticket",
    {
      // No body (Fastify passes null) or an empty JSON object.
      schema: { params: empty, querystring: empty, body: empty.nullish(), response: { 200: z.object({ ticket: z.string() }) } },
    },
    async (req) => {
      const me = await requirePrincipal(req);
      await ticketLimit(req, me.id);
      return { ticket: tickets.issue({ principalId: me.id, sessionId: me.sessionId }) };
    },
  );
}

/**
 * Sync, catch-up and pushes: `GET /api/sync`, `POST /api/sync/catchup`, `POST /api/ws-ticket`,
 * `GET /api/ws`. The ticket store and the hub live in this process (single instance; see README). `heartbeat`: whether
 * the hub's heartbeat runs on its timer (app.ts `BuildOptions.heartbeat`).
 */
export async function registerSync(app: FastifyInstance, opts: { heartbeat: boolean; otherSocket?: OtherSocket } = { heartbeat: true }): Promise<void> {
  const { db, config, conversations, social, reads } = app.deps;
  const tickets = createTicketStore();
  const hub = new Hub({ db, config, conversations, social, reads, log: app.log });
  hub.start(opts);
  const offSessionEnded = onSessionEnded(app, (_principalId, sessionId) => {
    tickets.revokeSession(sessionId);
    hub.endSession(sessionId);
  });
  app.addHook("onClose", async () => {
    offSessionEnded();
    hub.stop();
  });
  app.decorate("realtime", hub);

  // The WebSocket plugin first: it wraps (through an onRoute hook) only routes registered after it, and
  // refusing an upgrade to any other route relies on that.
  await registerWebSocketRoute(app, hub, tickets, opts.otherSocket);
  registerSyncRoutes(app, tickets);
}
