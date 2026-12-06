import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { actOnTriggered, maybeTrigger, noneTriggered, type Triggered } from "../agents/runs.ts";
import { toPersonBuilt } from "../errands/built.ts";
import type { PostDeps } from "../errands/opening.ts";
import { afterSuperseded, closeBesideTarget, endPersonUnreachable, errandClosed, personSend, type PersonSend } from "../errands/person-thread.ts";
import { albumsUnavailable, notFound } from "../errors.ts";
import { perPrincipalLimit } from "../limits.ts";
import { hasVisibleText, messageText, positiveInt, positiveIntString, searchTerm, uuidParam } from "../schemas.ts";
import type { Tx } from "../db.ts";
import { requirePrincipal } from "../session.ts";
import { withSlot } from "../slots.ts";
import { ALBUM_MIN, ATTACHMENTS_MAX, wireMessageSchema } from "./model.ts";
import { principalMapSchema, principalsOf } from "./principals.ts";
import { getMessage, getSentByTxn, listMessages, markRead, toWireFor } from "./read.ts";
import { decodeSearchCursor, inSearchBudget, searchAll, searchConversation } from "./search.ts";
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

const sendBody = z
  .object({
    // A caption may be empty or invisible; a text message must show something (the refinement below).
    text: messageText(0, MESSAGE_TEXT_MAX).optional(),
    attachmentId: uuidParam.optional(),
    replyToSeq: positiveInt.optional(),
    clientTxn: clientTxnParam,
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

// Search terms (schemas.ts `searchTerm`): `%`, `_` and `\` are ordinary characters (see search.ts).
const searchLimit = positiveIntString(50);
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

export function registerMessageRoutes(app: FastifyInstance): void {
  const { db, config, conversations, reads, searches, proactive } = app.deps;
  const api = app.withTypeProvider<ZodTypeProvider>();

  const sendLimit = perPrincipalLimit(app, 120);
  /** What ending a person errand's card needs (errands/person-thread.ts `endPersonUnreachable`), from the app. */
  const errandPostDeps = (): PostDeps => ({
    db,
    config,
    log: app.log,
    conversations,
    social: app.deps.social,
    realtime: app.realtime,
    afterCommit: (errandId, o) => app.deps.errands.afterCommit(errandId, o),
    built: app.deps.built,
  });
  /** Reads of one message: what a reply's lookups open, a row each, and a jump to a message. */
  const oneMessageLimit = perPrincipalLimit(app, 120);

  /**
   * One send, by either route: stored, its calls decided, rendered for its sender; then published, its runs announced, the
   * proactive note. The album route's answer is the same shape as today's.
   */
  async function send(req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply, input: SendInput) {
    const me = await requirePrincipal(req);
    await sendLimit(req, me.id);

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
    // (P3 fix round 1, G: until errands to a person are built, the send is today's exactly — no call of the person thread's, no statement;
    // a tagged send is refused at once, before any lock.)
    let gate: PersonSend | null = null;
    const errandReplyOf = "errandReplyOf" in input ? input.errandReplyOf : undefined;
    const toPerson = toPersonBuilt(app.deps.built);
    if (errandReplyOf !== undefined && !toPerson) throw errandClosed();
    let sentAll;
    try {
      sentAll = await db.tx(async (t) => {
        if (toPerson) gate = await personSend(t, { config, built: app.deps.built }, { conversationId: req.params.id, senderId: me.id, ...(errandReplyOf === undefined ? {} : { errandReplyOf }) });
        const sent = await sendMessage(t, req.params.id, me.id, input, config, gate ?? undefined);
        const thread = sent.duplicate || gate === null ? null : await (gate as PersonSend).after(t, sent.message);
        // A message of the person thread runs no trigger (B): P's reply is never the visitor's path, and A's interjection ended this card's
        // step only (`after`), never X's ordinary replies in S or the calls waiting there.
        const triggered: Triggered =
          sent.duplicate ? noneTriggered() : thread !== null ? { ...noneTriggered(), runs: thread.cancelled, stopped: thread.stopped } : await maybeTrigger(t, sent.lock, sent.message, config, app.deps.built);
        // (P7b: rendered by the app's `built`, as the gate above reads it — not the constant's, when a deployment's `built` differs.)
        const [rendered] = await toWireFor(t, me.id, [sent.message], config, app.deps.built);
        if (!rendered) throw new Error("sendMessage: sender cannot read the message it just stored");
        return { ...sent, wire: rendered, triggered, thread };
      });
    } catch (err) {
      const lost = (gate as PersonSend | null)?.lost() ?? null;
      if (lost !== null) await endPersonUnreachable(errandPostDeps(), lost);
      // (Task R3 A3: P answered a card whose place another card of A's, in another S, has taken — the older settled cards closed now.)
      const superseded = (gate as PersonSend | null)?.superseded() ?? null;
      if (superseded !== null) {
        const n = await closeBesideTarget(errandPostDeps(), superseded);
        if (n > 0) req.log.info({ metric: "errand_person_superseded", at: "reply_refused", n }, "older person cards closed beside the reply target");
      }
      throw err;
    }
    const { message, duplicate, wire, triggered, lock, thread } = sentAll;
    // (H: a card whose turns changed — P's reply, A's interjection — is delivered again: its version was raised and its push marked.)
    if (thread !== null && (thread.queued !== null || thread.changed)) app.deps.errands.afterCommit(thread.errandId, thread.queued ? { queued: thread.queued } : {});
    // (Task R3 A3: settled cards of A's to P closed at this reply — the reply target is a newer one — counted, their cards drawn again.)
    if (thread !== null && thread.superseded.length > 0) {
      req.log.info({ metric: "errand_person_superseded", at: "reply", n: thread.superseded.length }, "older person cards closed beside the reply target");
      await afterSuperseded(errandPostDeps(), thread.superseded);
    }
    if (!duplicate) conversations.publish({ messages: [message, ...triggered.notices], conversations: [] }, req.log);
    // (The message itself, published now, is rendered for its sender with what was refused: it is not pushed to them again.)
    const own = { ...triggered, refused: triggered.refused.filter((r) => !(r.conversationId === message.conversationId && r.seq === message.seq)) };
    actOnTriggered(own, { announce: (run) => app.agentPort.announce(run), log: req.log, interrupt: (ids) => app.agentPort.interruptRuns(ids), tell: (told) => app.agentPort.actOnTold(told) });
    // Agent friends: an owner wrote in a friend chat — who speaks next is asked now (agents/friends/worker.ts; closed until measured).
    if (!duplicate && triggered.friendChat) app.friends.said(triggered.friendChat);
    // A person's message in a group may be answered unasked: the scheduler waits for people to stop, then has the latest
    // judged (agents/proactive/scheduler.ts); one that called an Agent cancels the wait instead. Without a judgement
    // model there is no scheduler.
    if (!duplicate && proactive !== null && lock.conversation.type === "group") {
      proactive.noted(message.conversationId, message.seq, message.senderId, calledAnAgent(triggered));
    }
    return reply.code(duplicate ? 200 : 201).send({ message: wire, duplicate });
  }

  api.post(
    "/api/conversations/:id/messages",
    {
      schema: { params: idParams, querystring: empty, body: sendBody, response: { 200: sendResult, 201: sendResult } },
    },
    (req, reply) => send(req, reply, req.body),
  );

  // Several attachments in one message (design 2026-12-01 §4.2): 2–10 of your own unsent uploads here, all linked or none. With
  // the switch at 1 (`ATTACHMENTS_PER_MESSAGE`, `GET /api/site`) it answers 409 `albums_unavailable` to any request, before
  // its body is read for anything else — a tab then re-reads the site and gives the draft back. One file is today's route only.
  api.post(
    "/api/conversations/:id/albums",
    {
      schema: { params: idParams, querystring: empty, body: albumBody, response: { 200: sendResult, 201: sendResult } },
      preValidation: async () => {
        if (config.attachmentsPerMessage < ALBUM_MIN) throw albumsUnavailable();
      },
    },
    (req, reply) => send(req, reply, req.body),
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
      const { before, limit = 50 } = req.query;
      const page = await listMessages(db, me.id, req.params.id, { before, limit }, config, app.deps.built);
      if (!page) throw notFound();
      return page;
    },
  );

  api.get(
    "/api/conversations/:id/messages/:seq",
    {
      schema: {
        params: z.object({ id: uuidParam, seq: positiveIntString() }),
        querystring: empty,
        response: { 200: z.object({ message: wireMessageSchema, principals: principalMapSchema }) },
      },
    },
    async (req) => {
      const me = await requirePrincipal(req);
      await oneMessageLimit(req, me.id);
      const message = await getMessage(db, me.id, req.params.id, req.params.seq, config, app.deps.built);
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

  // One budget for both search routes: they are the same expensive read.
  const searchRate = perPrincipalLimit(app, 30);
  const searcher = async (req: FastifyRequest): Promise<string> => {
    const me = await requirePrincipal(req);
    await searchRate(req, me.id);
    return me.id;
  };
  /**
   * One search under both bounds: a slot of the caller's (at most 2 in progress; the slot is held until
   * the search's own transaction ends, even if the client has gone, because the work goes on) and the
   * search statement timeout.
   */
  const search = <T>(me: string, run: (t: Tx) => Promise<T>): Promise<T> =>
    withSlot(searches, me, () => inSearchBudget(db, config.searchStatementTimeoutMs, run));

  api.get(
    "/api/conversations/:id/search",
    {
      schema: {
        params: idParams,
        querystring: z.object({ q: searchTerm, before: positiveIntString().optional(), limit: searchLimit.optional() }),
        response: { 200: z.object({ messages: z.array(wireMessageSchema), nextBefore: z.number().nullable(), principals: principalMapSchema }) },
      },
    },
    async (req) => {
      const me = await searcher(req);
      const { q, before, limit = 20 } = req.query;
      const page = await search(me, (t) => searchConversation(t, me, req.params.id, { q, before, limit }, config));
      if (!page) throw notFound();
      return page;
    },
  );

  api.get(
    "/api/search",
    {
      schema: {
        params: empty,
        querystring: z.object({ q: searchTerm, before: searchCursor.optional(), limit: searchLimit.optional() }),
        response: { 200: z.object({ messages: z.array(wireMessageSchema), nextBefore: z.string().nullable(), principals: principalMapSchema }) },
      },
    },
    async (req) => {
      const me = await searcher(req);
      const { q, before, limit = 20 } = req.query;
      return search(me, (t) => searchAll(t, me, { q, before, limit }, config));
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
      const marked = await markRead(db, me.id, req.params.id, req.body.seq);
      if (!marked) throw notFound();
      // Only a direct chat shows the other side's read position, and only when it actually moved.
      if (marked.type === "direct" && marked.readSeq > marked.previous) {
        reads.publish({ conversationId: req.params.id, principalId: me.id, seq: marked.readSeq }, req.log);
      }
      return { readSeq: marked.readSeq };
    },
  );
}
