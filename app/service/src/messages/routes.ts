import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { personZone, saidZone } from "../accounts/zone.ts";
import { plainDeskInput, queueDesk } from "../agents/external/desk.ts";
import type { HubControl } from "../agents/external/contracts.ts";
import { endWaitingWhere } from "../agents/external/waiting.ts";
import { afterStop } from "../agents/run-routes.ts";
import { actOnTriggered, afterWaiting, maybeTrigger, noneTriggered, recallCalls, type Triggered } from "../agents/runs.ts";
import { announceTimers } from "../agents/timers/announce.ts";
import { withdrawRecalled, type PostDeps } from "../errands/opening.ts";
import { closePersonNow } from "../errands/person-close.ts";
import { personSend, type PersonSend, type ThreadSent } from "../errands/person-thread.ts";
import { SHOWN_MAX } from "../errands/resolve.ts";
import { AppError, albumsUnavailable, notFound } from "../errors.ts";
import { perPrincipalLimit, type PrincipalLimit } from "../limits.ts";
import { hasVisibleText, messageText, positiveInt, positiveIntString, searchTerm, uuidParam } from "../schemas.ts";
import { currentMemberIds, type WriteLock } from "../conversations/store.ts";
import type { Tx } from "../db.ts";
import { accountEligible, requirePrincipal } from "../session.ts";
import { whileConnected } from "../while-connected.ts";
import { FORWARD_MAX, storeForwards } from "./forward.ts";
import { ALBUM_MIN, ATTACHMENTS_MAX, recordLineSchema, wireMessageSchema, type StoredMessage, type WireMessage } from "./model.ts";
import { principalMapSchema, principalsOf } from "./principals.ts";
import { NOTICE_MAX, publishNotice } from "./notice.ts";
import { ReadMarkers } from "./read-markers.ts";
import { getMessage, getSentByTxn, listMessages, recordLinesOf, toWireFor } from "./read.ts";
import { recallMessage } from "./recall.ts";
import { discardRemovedFiles } from "./removed.ts";
import { chatDays, decodeSearchCursor, FOUND_AS, searchAll, searchConversation, type SearchDeps } from "./search.ts";
import { MESSAGE_TEXT_MAX, sendMessage, type SendInput } from "./send.ts";

const empty = z.object({});
const idParams = z.object({ id: uuidParam });
/** A send's idempotency key: the same rule the send applies (`sendBody`), for the sender's lookup by it. */
const clientTxnParam = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
/**
 * A send's answer: the message as its sender reads it once its calls were decided (`refused`: the Agents a limit kept a call of it
 * from, theirs alone), and whether it was a repeat.
 */
const sendResult = z.object({
  message: wireMessageSchema,
  duplicate: z.boolean(),
});

/**
 * A text message's send as the web's route takes it (`POST /api/conversations/:id/messages`): ITS rules for a message's text — what the web
 * refuses, every other sender of the same operation refuses (agents/external/chat.ts parses `{text, clientTxn}` with it).
 */
export const sendBody = z
  .object({
    // A caption may be empty or invisible; a text message must show something (the refinement below).
    text: messageText(0, MESSAGE_TEXT_MAX).optional(),
    attachmentId: uuidParam.optional(),
    replyToSeq: positiveInt.optional(),
    clientTxn: clientTxnParam,
    // The sender's word that this delivery is its first of the clientTxn (a retry never says it): only such a send of plain text
    // in the owner's own chat with an enabled DeepSeek Harness Agent may become a desk job (agents/external/desk.ts).
    fresh: z.boolean().optional(),
    // Mentions picked from the @ list (Task M): ranges of `text` as stored; checked against it and the members in the
    // send (400 `bad_mentions`). More than a hundred is no list a client makes.
    mentions: z.array(z.strictObject({ id: uuidParam, start: z.number().int(), length: z.number().int() })).max(100).optional(),
    // An errand to a person (P3; errands/person-thread.ts): the card a person's message answers (the chip 「回复 {A} 的问题」). A text
    // message only; a card not open to the sender → 409 `errand_closed`, nothing stored.
    errandReplyOf: uuidParam.optional(),
  })
  .refine(
    (b) => b.attachmentId !== undefined || (b.text !== undefined && hasVisibleText(b.text)),
    "a text message needs a visible character; a file message an attachmentId",
  )
  .refine((b) => b.errandReplyOf === undefined || b.attachmentId === undefined, "a reply to an errand's card is a text message");

/**
 * An album's send (design 2026-12-01 §4.2): strict — an unknown key (`attachmentId` too) is 400, never stripped; 2–10 ids, each
 * lower-cased by `uuidParam`, and a repeat refused AFTER that (so ids differing only in case are one), all before any lock is
 * taken. The text is a caption: optional, may be empty or invisible.
 */
const albumBody = z.strictObject({
  text: messageText(0, MESSAGE_TEXT_MAX).optional(),
  attachmentIds: z
    .array(uuidParam)
    .min(ALBUM_MIN)
    .max(ATTACHMENTS_MAX)
    .refine((ids) => new Set(ids).size === ids.length, "an attachment id given twice"),
  replyToSeq: positiveInt.optional(),
  clientTxn: clientTxnParam,
  mentions: z.array(z.strictObject({ id: uuidParam, start: z.number().int(), length: z.number().int() })).max(100).optional(),
});

/**
 * Forwarding (messages/forward.ts): strict, so that nothing of a request is dropped unsaid. A route of its own, for the ordinary send drops
 * what it does not know: a server without this one would store other people's words as the sender's.
 */
const forwardBody = z.strictObject({
  from: uuidParam,
  seqs: z.array(positiveInt).min(1).max(FORWARD_MAX),
  merged: z.literal(true).optional(),
  note: messageText(0, MESSAGE_TEXT_MAX).optional(),
  clientTxn: clientTxnParam,
});
const forwardResult = z.object({ messages: z.array(wireMessageSchema), duplicate: z.boolean() });

// Search terms (schemas.ts `searchTerm`): `%`, `_` and `\` are ordinary characters (see search.ts).
const searchLimit = positiveIntString(50);
/** A month of the calendar, `YYYY-MM`. */
const calendarMonth = z.string().regex(/^[12][0-9]{3}-(?:0[1-9]|1[0-2])$/);
/** What one chat is searched for: words (an empty box is none), what a message is, who sent it; at least one of the three. */
const chatSearch = z
  .object({
    q: z.string().optional().transform((q) => (q?.trim() === "" ? undefined : q)).pipe(searchTerm.optional()),
    kind: z.enum(FOUND_AS).optional(),
    from: uuidParam.optional(),
    before: positiveIntString().optional(),
    limit: searchLimit.optional(),
  })
  .refine(({ q, kind, from }) => q !== undefined || kind !== undefined || from !== undefined, "nothing to look for");
const searchCursor = z
  .string()
  .transform((s, ctx) => {
    const cursor = decodeSearchCursor(s);
    if (!cursor) ctx.addIssue({ code: "custom", message: "malformed cursor" });
    return cursor ?? z.NEVER;
  });

/**
 * Whether a message called an Agent, as its trigger found (`maybeTrigger`): a call was acted on or refused — a run, a
 * caller's limit, the owner's one number, a notice. Nothing more is read for it. A name the trigger did not reach (an Agent
 * outside the group, or one it skipped) reads as no; the decision then refuses that message at its first read.
 */
const calledAnAgent = (t: Triggered): boolean => t.runs.length > 0 || t.callerLimited.length > 0 || t.reached.length > 0 || t.notices.length > 0;

/**
 * Who a send is by. `{session: true}`: the signed-in principal of the request's session (`requirePrincipal`: its account's gates). `{ownerId,
 * hold}`: a person a paired computer acts for, with no session (agents/external/chat.ts) — the account's gates read for them
 * (`accountEligible`: 403 `account_ineligible`), and `hold` called first in the send's transaction, after the person thread's part and before
 * the conversation's row is taken for the send, to take and check under lock, in the service's order, whatever the caller's authority rests
 * on (it throws to refuse: nothing is stored, a repeat of a `clientTxn` included).
 */
export type SendBy = { session: true; plain?: boolean } | { ownerId: string; hold: (t: Tx) => Promise<void> };
/** What a send came to: the message stored (or found again: `duplicate`), as its sender reads it once its calls were decided. */
export interface SendDone {
  message: StoredMessage;
  wire: WireMessage;
  duplicate: boolean;
}
/**
 * THE SEND OPERATION (docs/design/2026-12-11-dsh-plugin-own-chat.md §How 4): the account's gates, the sender's send budget (one limiter
 * instance, whichever way the send came), the message stored and its calls decided in ONE transaction in the service's lock order, then
 * published and its runs announced; a repeated `clientTxn` returns the message it stored and starts nothing. The web's two send routes and
 * the plugin page's send call it, and forwarding shares all of it but what is stored (`deliver`); nothing else stores a person's message.
 */
export type SendOperation = (req: FastifyRequest, by: SendBy, conversationId: string, input: SendInput) => Promise<SendDone>;
/** What the message routes share with the other ways in: the send, its budget, and the budget the message list's reads spend. */
export interface MessageOperations {
  send: SendOperation;
  /**
   * The send's own budget (what `send` spends first): for a way in that stores a person's words without the send — a desk turn
   * (agents/external/chat.ts `/chat/turn`, docs/design/2026-12-12-dsh-native-session.md ruling 1), charged once at its first admission.
   */
  sendLimit: PrincipalLimit;
  /** The reads of the message list (`GET /api/conversations/:id/messages`): one budget per principal, whichever way the read came. */
  listLimit: PrincipalLimit;
}

/** 403 `account_ineligible`: the person a send without a session is for may not act now (disabled, terms not accepted, …). */
export const accountIneligible = (): AppError => new AppError(403, "account_ineligible");

export function registerMessageRoutes(app: FastifyInstance, hub?: HubControl | null): MessageOperations {
  const { db, config, conversations, reads, searches, proactive } = app.deps;
  const api = app.withTypeProvider<ZodTypeProvider>();

  // (Closed once no request is on its way any more, and before the pool: hooks run last-in first-out.)
  const markers = new ReadMarkers(db);
  app.addHook("onClose", () => markers.close());

  const sendLimit = perPrincipalLimit(app, 120);
  /** What closing a person errand's card needs (errands/person-close.ts `closePersonNow`), from the app. */
  const errandPostDeps = (): PostDeps => ({
    db,
    config,
    log: app.log,
    conversations,
    social: app.deps.social,
    realtime: app.realtime,
    afterCommit: (errandId, o) => app.deps.errands.afterCommit(errandId, o),
  });
  /** Reads of one message: what a reply's lookups open, a row each, and a jump to a message. */
  const oneMessageLimit = perPrincipalLimit(app, 120);
  /** Reads of the message list (up to 100 rows and their rendering each): a budget of its own, as large as the reads of one message (security review S1-3). */
  const listLimit = perPrincipalLimit(app, 120);

  /** What a send stored: its messages, in order; with `duplicate` those found again. */
  interface Sent { messages: StoredMessage[]; duplicate: boolean; lock: WriteLock; poll?: true }
  /**
   * What a person sends, by any way in and of any kind: stored by `store`, its calls decided, rendered for its sender; then published, its
   * runs announced, the proactive note. Several messages of one request (a forward and its note) are stored together and are ONE thing said:
   * one trigger, one push and one note, for the last of them.
   */
  async function deliver(
    req: FastifyRequest,
    senderId: string,
    conversationId: string,
    o: {
      /** The part a person errand's card may have in it (`personSend`); null: none is asked for (a tap). */
      thread: { errandReplyOf?: string } | null;
      /** Called after that part and before the conversation's row is taken (`SendBy`). */
      hold?: (t: Tx) => Promise<void>;
      store: (t: Tx, gate?: PersonSend) => Promise<Sent>;
      desk?: (t: Tx, message: StoredMessage) => ReturnType<typeof queueDesk>;
    },
  ): Promise<{ messages: StoredMessage[]; wires: WireMessage[]; duplicate: boolean }> {
    // Rendered inside the transaction, under the locks that just proved the sender may read it. An owner's
    // message to their Agent, and a message in a group whose mentions (decided in the send) mean Agent members, queue their replies in the
    // same transaction (agents/runs.ts `maybeTrigger`; over an owner's replies a minute, a failed `rate_limited` run
    // instead). Each is announced to its own Agent's owner. A call a LIMIT refuses — over its sender's calls a minute on other
    // people's Agents, over the owner's others' replies a minute, or the owner's one number for others' use reached — is told
    // to its sender alone, on their copy of the message (`refused`: in this answer, rendered after the calls were decided, and
    // in every later read of theirs); the owner whose number refused is told once a day. Nothing is told the group.
    // An album is one message: one trigger, one publish, one note, whatever its number of files (design 2026-12-01 §6.1).
    // An errand to a person (P3; errands/person-thread.ts `personSend`): its part is made before the send takes S's row (P's reply takes
    // the pair locks first). P's tagged reply runs no trigger — never the visitor's path —, it owes X's step (queued here, announced after
    // commit); A's tagged message is an owner's interjection, the trigger's as today. A reply refused because P's way is lost rolled back
    // with nothing stored; the card is then ended in a transaction of its own, and the refusal answered.
    let gate: PersonSend | null = null;
    let sentAll;
    try {
      sentAll = await db.tx(async (t) => {
        if (o.thread !== null) gate = await personSend(t, { config }, { conversationId, senderId, ...o.thread });
        // A send without a session: what its authority rests on, taken and checked under lock before anything is read or stored.
        await o.hold?.(t);
        const sent = await o.store(t, gate ?? undefined);
        const last = sent.messages.at(-1)!;
        if (sent.poll) {
          const wires = await toWireFor(t, senderId, sent.messages, config);
          if (!wires[0]?.card?.mode) throw notFound();
          return { ...sent, last, wires, triggered: noneTriggered(), thread: null, desk: null };
        }
        // (Each message is tagged; the first of them did all there is to do to the card, and its locks are held.)
        let thread: ThreadSent | null = null;
        if (!sent.duplicate && gate !== null) for (const m of sent.messages) {
          const tagged = await (gate as PersonSend).after(t, m);
          thread ??= tagged;
        }
        // A message of the person thread runs no trigger (B): P's reply is never the visitor's path, and A's interjection ended this card's
        // step only (`after`), never X's ordinary replies in S or the calls waiting there.
        const desk = o.desk && !sent.duplicate && thread === null && sent.lock.conversation.type === "agent" ? await o.desk(t, last) : null;
        const triggered: Triggered =
          sent.duplicate || desk !== null ? noneTriggered() : thread !== null ? { ...noneTriggered(), runs: thread.cancelled, stopped: thread.stopped } : await maybeTrigger(t, sent.lock, last, config);
        const wires = await toWireFor(t, senderId, sent.messages, config);
        if (wires.length !== sent.messages.length) throw new Error("sendMessage: sender cannot read the message it just stored");
        return { ...sent, last, wires, triggered, thread, desk };
      });
    } catch (err) {
      // (One life: a reply refused because the card is due to close — its deadline, its way, X's side, a switch — closes it now, in a
      // transaction of its own after the rollback, as R-open says then.)
      const lost = (gate as PersonSend | null)?.lost() ?? null;
      if (lost !== null) await closePersonNow(errandPostDeps(), lost);
      throw err;
    }
    const { messages, last: message, duplicate, wires, triggered, lock, thread, desk } = sentAll;
    if (sentAll.poll) {
      if (!duplicate) app.realtime.pollChanged(message.conversationId, message.id);
      return { messages, wires, duplicate };
    }
    if (desk) hub?.deskWake?.(desk);
    // (H: a card whose turns changed — P's reply, A's interjection — is delivered again: its version was raised and its push marked.)
    if (thread !== null && (thread.queued !== null || thread.changed)) app.deps.errands.afterCommit(thread.errandId, thread.queued ? { queued: thread.queued } : {});
    if (!duplicate) conversations.publish({ messages: [...messages.map((m) => (m === message ? m : { ...m, alertSeats: [] })), ...triggered.notices], conversations: [] }, req.log);
    // (The message itself, published now, is rendered for its sender with what was refused: it is not pushed to them again.)
    const own = { ...triggered, refused: triggered.refused.filter((r) => !(r.conversationId === message.conversationId && r.seq === message.seq)) };
    actOnTriggered(own, { announce: (run) => app.agentPort.announce(run), log: req.log, interrupt: (ids) => app.agentPort.interruptRuns(ids), tell: (told) => app.agentPort.actOnTold(told), ...afterWaiting(app.deps.config) });
    // Agent friends: an owner wrote in a friend chat — who speaks next is asked now (agents/friends/worker.ts; open as shipped,
    // `FRIENDS.continues` false closes it).
    if (!duplicate && triggered.friendChat) app.friends.said(triggered.friendChat);
    // A person's message in a group may be answered unasked: the scheduler waits for people to stop, then has the latest
    // judged (agents/proactive/scheduler.ts); one that called an Agent cancels the wait instead. Without a judgement
    // model there is no scheduler.
    if (!duplicate && proactive !== null && lock.conversation.type === "group") {
      proactive.noted(message.conversationId, message.seq, message.senderId, message.kind === "tap" || calledAnAgent(triggered));
    }
    return { messages, wires, duplicate };
  }

  /** One send (`SendOperation`), by any way in. */
  const sendAs: SendOperation = async (req, by, conversationId, input) => {
    const me = "session" in by ? await requirePrincipal(req) : { id: by.ownerId, sessionId: null };
    if (input.tap && (!("session" in by) || config.chatChoices !== "on")) throw notFound();
    const plain = hub && "session" in by && by.plain;
    if (!("session" in by) && !(await accountEligible(db, me.id, config.legal.required))) throw accountIneligible();
    await sendLimit(req, me.id);
    const { messages, wires, duplicate } = await deliver(req, me.id, conversationId, {
      thread: input.tap ? null : input.errandReplyOf === undefined ? {} : { errandReplyOf: input.errandReplyOf },
      ...("session" in by ? {} : { hold: by.hold }),
      store: async (t, gate) => {
        const { message, ...sent } = await sendMessage(t, conversationId, me.id, input, config, gate);
        return { ...sent, messages: [message] };
      },
      // Only THIS entrance has the sending login and original structure. Never run this test on the rendered message or on a
      // delivery its sender did not mark as the first.
      ...(plain ? { desk: (t: Tx, message: StoredMessage) => queueDesk(t, message, input.text!, me.sessionId!, config.legal.required) } : {}),
    });
    return { message: messages[0]!, wire: wires[0]!, duplicate };
  };

  // The ordinary schema intentionally strips unknown fields. Notice any extra structure (including a forward from a newer
  // client) before that happens, but never pass an unvalidated field on to sendMessage. Albums are never in this set.
  const typed = new WeakSet<FastifyRequest>();

  /** A send of the web's: the session's principal; the album route's answer is the same shape as today's. */
  async function send(req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply, input: SendInput) {
    const { wire, duplicate } = await sendAs(req, { session: true, plain: typed.has(req) }, req.params.id, input);
    return reply.code(duplicate || wire.card?.mode ? 200 : 201).send({ message: wire, duplicate });
  }

  api.post(
    "/api/conversations/:id/messages",
    {
      preValidation: async (req) => {
        if (plainDeskInput(req.body)) typed.add(req);
      },
      schema: { params: idParams, querystring: empty, body: sendBody, response: { 200: sendResult, 201: sendResult } },
    },
    (req, reply) => send(req, reply, req.body),
  );

  // 群公告 is published by saying it (messages/notice.ts). Every page is told of the group again, for the notice it has now.
  api.put(
    "/api/conversations/:id/notice",
    {
      schema: {
        params: idParams, querystring: empty,
        body: z.strictObject({ text: messageText(1, NOTICE_MAX).refine(hasVisibleText), clientTxn: clientTxnParam }), response: { 200: z.object({ ok: z.literal(true) }) },
      },
    },
    async (req) => {
      const me = await requirePrincipal(req);
      await sendLimit(req, me.id);
      const { id } = req.params;
      const { duplicate } = await deliver(req, me.id, id, {
        thread: null,
        store: async (t) => {
          const { message, ...sent } = await publishNotice(t, id, me.id, req.body, config);
          return { ...sent, messages: [message] };
        },
      });
      if (!duplicate) conversations.publish({ messages: [], conversations: [{ conversationId: id, principalIds: await currentMemberIds(db, id) }] }, req.log);
      return { ok: true as const };
    },
  );

  api.post(
    "/api/conversations/:id/messages/:seq/recall",
    {
      schema: {
        params: z.object({ id: uuidParam, seq: positiveIntString() }), querystring: empty,
        body: z.strictObject({}).optional(), response: { 200: z.object({ ok: z.literal(true) }) },
      },
    },
    async (req) => {
      const me = await requirePrincipal(req);
      const { id, seq } = req.params;
      const result = await db.tx(async (t) => {
        const removed = await recallMessage(t, me.id, id, seq);
        if (!removed) return null;
        // Keep the conversation lock through the stop, but let the recall commit even after a SQL error.
        await t.query("savepoint recalled_calls");
        try {
          const stops = await recallCalls(t, id, seq, config);
          // What it left for an external Agent whose owner answers later is taken off that owner's list with it.
          await endWaitingWhere(t, "r.conversation_id = $1 and r.seq = $2", [id, seq]);
          return { ...removed, stops };
        } catch {
          await t.query("rollback to savepoint recalled_calls");
          req.log.warn({ conversationId: id, seq }, "could not stop replies to a recalled message");
          return { ...removed, stops: [] };
        }
      });
      if (result) {
        const discarding = discardRemovedFiles(app.deps, result.keys, req.log);
        void app.realtime.pushRemoved(id, seq, { recalled: true });
        app.push.messageRecalled(id, seq);
        for (const n of result.notices) void app.realtime.pushNoticeAgain(n.conversationId, n.ownerId, n.seq);
        if (result.timers) announceTimers(db, app.realtime, req.log, id);
        // An errand it asked for that has not gone out yet is withdrawn, as by its own 撤回.
        await withdrawRecalled(errandPostDeps(), id, seq, me.id).catch(() => req.log.warn({ conversationId: id, seq }, "could not withdraw an errand of a recalled message"));
        for (const { runId, result: stop } of result.stops) {
          try {
            await afterStop(app, runId, stop);
          } catch {
            req.log.warn({ runId }, "could not deliver a stop after recall");
          }
        }
        await discarding;
      }
      return { ok: true as const };
    },
  );

  api.post(
    "/api/conversations/:id/messages/:seq/card",
    {
      onRequest: async () => { if (config.chatChoices !== "on") throw notFound(); },
      schema: {
        params: z.object({ id: uuidParam, seq: positiveIntString() }), querystring: empty,
        // (The most any card shows: those an errand may be for. A card with fewer answers for itself, `closed`.)
        body: z.strictObject({ option: z.number().int().min(0).max(SHOWN_MAX - 1), chosen: z.boolean().optional(), clientTxn: clientTxnParam }),
        response: { 200: sendResult, 201: sendResult },
      },
    },
    (req, reply) => send(req, reply, { clientTxn: req.body.clientTxn, tap: { card: req.params.seq, option: req.body.option, chosen: req.body.chosen } }),
  );

  // Several attachments in one message (design 2026-12-01 §4.2): 2–10 of your own unsent uploads here, all linked or none. With
  // the switch at 1 (`ATTACHMENTS_PER_MESSAGE`, `GET /api/site`) it answers 409 `albums_unavailable` to any request — on
  // `onRequest`, before its body is read at all (a malformed or unparsable body too), as a server without the route answers 404 to
  // any — a tab then re-reads the site and gives the draft back. One file is today's route only.
  api.post(
    "/api/conversations/:id/albums",
    {
      schema: { params: idParams, querystring: empty, body: albumBody, response: { 200: sendResult, 201: sendResult } },
      onRequest: async () => {
        if (config.attachmentsPerMessage < ALBUM_MIN) throw albumsUnavailable();
      },
    },
    (req, reply) => send(req, reply, req.body),
  );

  // 转发 (docs/design/2026-12-29-forwarding.md): messages of a chat one sees, into this one. `:id` is where they go.
  api.post(
    "/api/conversations/:id/forwards",
    { schema: { params: idParams, querystring: empty, body: forwardBody, response: { 200: forwardResult, 201: forwardResult } } },
    async (req, reply) => {
      const me = await requirePrincipal(req);
      await sendLimit(req, me.id);
      const { note, merged, ...given } = req.body;
      const input = { ...given, merged: merged === true, ...(note !== undefined && hasVisibleText(note) ? { note } : {}) };
      const { wires, duplicate } = await deliver(req, me.id, req.params.id, { thread: {}, store: (t, gate) => storeForwards(t, req.params.id, me.id, input, config, gate) });
      return reply.code(duplicate ? 200 : 201).send({ messages: wires, duplicate });
    },
  );

  // A forwarded record as it is opened: all its lines.
  api.get(
    "/api/conversations/:id/messages/:seq/record",
    {
      schema: {
        params: z.object({ id: uuidParam, seq: positiveIntString() }), querystring: empty,
        response: { 200: z.object({ lines: z.array(recordLineSchema) }) },
      },
    },
    async (req) => {
      const me = await requirePrincipal(req);
      await oneMessageLimit(req, me.id);
      const lines = await recordLinesOf(db, me.id, req.params.id, req.params.seq);
      if (!lines) throw notFound();
      return { lines };
    },
  );

  api.get(
    "/api/conversations/:id/messages",
    {
      schema: {
        params: idParams,
        querystring: z.object({ before: positiveIntString().optional(), limit: positiveIntString(100).optional() }),
        response: { 200: z.object({ messages: z.array(wireMessageSchema), nextBefore: z.number().nullable(), principals: principalMapSchema }) },
      },
    },
    async (req) => {
      const me = await requirePrincipal(req);
      await listLimit(req, me.id);
      const { before, limit = 50 } = req.query;
      const page = await listMessages(db, me.id, req.params.id, { before, limit }, config);
      if (!page) throw notFound();
      return page;
    },
  );

  api.get(
    "/api/conversations/:id/messages/:seq",
    {
      schema: {
        params: z.object({ id: uuidParam, seq: positiveIntString() }),
        querystring: z.strictObject({ voters: z.literal("all").optional() }),
        response: { 200: z.object({ message: wireMessageSchema, principals: principalMapSchema }) },
      },
    },
    async (req) => {
      const me = await requirePrincipal(req);
      await oneMessageLimit(req, me.id);
      const message = await getMessage(db, me.id, req.params.id, req.params.seq, req.query.voters ? { ...config, fullVoters: true } : config);
      if (!message) throw notFound();
      return { message, principals: await principalsOf(db, [message], { id: me.id, config }) };
    },
  );

  // The sender's lookup (design 2026-12-01 §4.3): what a send with this `clientTxn` stored, if it stored anything — asked by a client
  // whose answer was lost before it gives a draft back. Only the caller's own message, which they can read now; 404 for anything else.
  api.get(
    "/api/conversations/:id/sent/:clientTxn",
    {
      schema: {
        params: z.object({ id: uuidParam, clientTxn: clientTxnParam }),
        querystring: empty,
        response: { 200: z.object({ message: wireMessageSchema }) },
      },
    },
    async (req) => {
      const me = await requirePrincipal(req);
      await oneMessageLimit(req, me.id);
      const message = await getSentByTxn(db, me.id, req.params.id, req.params.clientTxn, config);
      if (!message) throw notFound();
      return { message };
    },
  );

  // One budget for both search routes. Going on (`before`) is not a new search: the page does it by itself while somebody stays on it.
  const searchRate = perPrincipalLimit(app, 30);
  /** One search for the caller. It looks no further once their connection is gone: nobody is left to answer. */
  const search = async <T>(req: FastifyRequest, goesOn: boolean, run: (deps: SearchDeps, me: string) => Promise<T>): Promise<T> => {
    const me = await requirePrincipal(req);
    if (!goesOn) await searchRate(req, me.id);
    return whileConnected(req, (signal) => run({ db, searches, config, signal }, me.id));
  };
  /** What both routes say of how far they looked (search.ts `Reached`). */
  const lookedTo = z.string().nullable();

  api.get(
    "/api/conversations/:id/search",
    {
      schema: {
        params: idParams,
        querystring: chatSearch,
        response: {
          200: z.object({
            messages: z.array(wireMessageSchema), nextBefore: z.number().nullable(), lookedTo, principals: principalMapSchema,
            links: z.record(z.string(), z.string()).optional(),
          }),
        },
      },
    },
    async (req) => {
      const { limit = 20, ...query } = req.query;
      const page = await search(req, query.before !== undefined, (deps, me) => searchConversation(deps, me, req.params.id, { ...query, limit }, config));
      if (!page) throw notFound();
      return page;
    },
  );

  // The calendar beside the search: read a month at a time as somebody turns it, so it counts with the lists.
  api.get(
    "/api/conversations/:id/days",
    {
      schema: {
        params: idParams,
        querystring: z.object({ month: calendarMonth }),
        response: { 200: z.object({ days: z.array(z.object({ day: z.string(), seq: z.number() })), first: z.string().nullable() }) },
      },
    },
    async (req) => {
      const me = await requirePrincipal(req);
      await listLimit(req, me.id);
      const zone = saidZone(req) ?? (await personZone(db, me.id));
      const found = await chatDays({ db, config }, me.id, req.params.id, { month: req.query.month, zone }, config);
      if (!found) throw notFound();
      return found;
    },
  );

  api.get(
    "/api/search",
    {
      schema: {
        params: empty,
        querystring: z.object({ q: searchTerm, before: searchCursor.optional(), limit: searchLimit.optional() }),
        response: { 200: z.object({ messages: z.array(wireMessageSchema), nextBefore: z.string().nullable(), lookedTo, principals: principalMapSchema }) },
      },
    },
    async (req) => {
      const { q, before, limit = 20 } = req.query;
      return search(req, before !== undefined, (deps, me) => searchAll(deps, me, { q, before, limit }, config));
    },
  );

  api.post(
    "/api/conversations/:id/read",
    {
      schema: {
        params: idParams,
        querystring: empty,
        body: z.object({ seq: positiveInt }),
        response: { 200: z.object({ readSeq: z.number() }) },
      },
    },
    async (req) => {
      const me = await requirePrincipal(req);
      const marked = await markers.mark({ readerId: me.id, conversationId: req.params.id, seq: req.body.seq });
      if (!marked) throw notFound();
      // Reading on one screen clears the reader's others too, even for a chat nobody else gets a receipt in. The hub
      // decides who may hear of the move when it delivers it, under the membership then in force.
      if (marked.readSeq > marked.previous) {
        reads.publish({ conversationId: req.params.id, principalId: me.id, seq: marked.readSeq, ...(marked.type === "direct" ? {} : { selfOnly: true }) }, req.log);
      }
      // The number on my phones' icon may be lower now: they are corrected a little later (push/notify.ts), all but this session's.
      // Only a speaker reading above their attention floor contributes to that number (sync/unread.ts): an observer reading a watched
      // group or pair, or a promoted member reading pre-promotion history, cannot lower it.
      // The read has committed: nothing of that can fail it.
      if (marked.role === "speaker" && marked.readSeq > Math.max(marked.previous, marked.attentionAfterSeq)) {
        try {
          app.push.badgeMayHaveChanged(me.id, me.sessionId);
        } catch (err) {
          req.log.error({ err }, "push: a badge correction could not be asked for");
        }
      }
      return { readSeq: marked.readSeq };
    },
  );

  return { send: sendAs, sendLimit, listLimit };
}
