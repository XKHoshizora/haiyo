import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { chosenModel } from "../models/choice.ts";
import { displayName, remarkName, userText, uuidParam } from "../schemas.ts";
import { AppError, notFound } from "../errors.ts";
import { perPrincipalLimit } from "../limits.ts";
import { lockAccount } from "../accounts/store.ts";
import { assertModelChoice } from "../agents/store.ts";
import { paidSiteChoice } from "../memory/call.ts";
import { MEMORY_LANGUAGE_CODES } from "../memory/language.ts";
import { getMemoryModel, setDream, setMemoryLanguage, setMemoryModel, setNewNotes } from "../memory/store.ts";
import { lockRoom } from "../memory/write.ts";
import { NOTIFICATION_DETAILS, setNotificationDetail } from "../push/detail.ts";
import { requirePrincipal } from "../session.ts";
import { defaultAvatarSvg } from "./avatar.ts";
import { AVATAR_HEADERS, avatarBudget, readStoredAvatar, registerAvatarPut, storeAvatar } from "./avatar-upload.ts";
import { onSnapshot } from "../db.ts";
import { remarkShape } from "../messages/principals.ts";
import { setRemark } from "./remarks.ts";
import { circleOf, exactMatch, findAgentCard } from "./search.ts";
import { AGENT_HANDLE_PATTERN, changeHandle, findAgentByHandle, findAvatarSubject, findByHandle, findPersonById, HANDLE_PATTERN, swapAvatarKey, updateDisplayName } from "./store.ts";

// (`remark`: the caller's own 备注名 for a person or an Agent found, only when they gave one — principals/remarks.ts.)
const publicPrincipal = z.object({ id: z.string(), handle: z.string(), displayName: z.string(), avatarVersion: z.number(), ...remarkShape });
/**
 * A discoverable Agent as anyone it is discoverable to is told of it (plan A2): its profile, its owner's name, its intro and its field.
 * The one card: the lookup, the search and the card by id all answer it (find-agent fix round 1, F4). First in a union: a person has
 * no `kind`.
 */
const agentCard = publicPrincipal.extend({
  kind: z.literal("agent"),
  ownerId: z.string(),
  ownerName: z.string(),
  intro: z.string(),
  field: z.string(),
  lookRevision: z.number().optional(),
  // (EI-7) An external Agent's mark and product, as every profile of it carries them (messages/principals.ts `agentProfileShape`):
  // present only with the external wire on, for such an Agent.
  external: z.object({ product: z.string(), mark: z.string() }).optional(),
});
/** What a search answers (find-agent design, D4, D6): the circle, and with `exact=1` the exact match. */
const searchAnswer = z.object({
  circle: z.array(z.union([agentCard.extend({ via: z.enum(["friend", "group", "contact"]) }), publicPrincipal])),
  exact: z.union([z.object({ person: publicPrincipal, agents: z.array(agentCard) }), z.object({ agent: agentCard }), z.null()]).optional(),
});
/** A search's text: trimmed and a leading `@` dropped, then one line of at most 100 characters (F7); empty finds nobody. */
const searchText = z
  .string()
  .transform((s) => s.trim().replace(/^@/, ""))
  .pipe(userText(0, 100, { singleLine: true }));

export function registerPrincipalRoutes(app: FastifyInstance): void {
  const { db, blobs } = app.deps;
  const api = app.withTypeProvider<ZodTypeProvider>();

  // Handle lookup is the only way to probe for handles, so it is throttled per principal; a search's explicit step is one too, in
  // the same budget. What a search suggests as one types reaches the caller's own circle only: a budget of its own, larger.
  const lookupLimit = perPrincipalLimit(app, 30);
  const suggestLimit = perPrincipalLimit(app, 120);
  // With the site's Agent social switch off the lookup is what it always was: a dotted handle is not a handle (400).
  const lookupHandle = app.deps.config.social.enabled ? z.union([z.string().regex(HANDLE_PATTERN), z.string().regex(AGENT_HANDLE_PATTERN)]) : z.string().regex(HANDLE_PATTERN);
  // Others see both everywhere (and every avatar is a blob write): 10 changes a minute each; the avatar budget also
  // counts your Agents' avatars.
  const renameLimit = perPrincipalLimit(app, 10);
  const avatarLimit = avatarBudget(app);

  api.patch(
    "/api/me",
    {
      schema: {
        params: z.object({}),
        querystring: z.object({}),
        body: z
          .object({
            displayName: displayName.optional(),
            handle: z.string().regex(HANDLE_PATTERN).optional(),
            newNotes: z.enum(["auto", "vault", "open"]).optional(),
            memoryModel: chosenModel(uuidParam).nullable().optional(),
            dream: z.boolean().optional(),
            memoryLanguage: z.enum(MEMORY_LANGUAGE_CODES).nullable().optional(),
            notificationDetail: z.enum(NOTIFICATION_DETAILS).optional(),
          })
          .refine(
            (b) =>
              b.displayName !== undefined ||
              b.handle !== undefined ||
              b.newNotes !== undefined ||
              b.memoryModel !== undefined ||
              b.dream !== undefined ||
              b.memoryLanguage !== undefined ||
              b.notificationDetail !== undefined,
            "displayName, handle, newNotes, memoryModel, dream, memoryLanguage or notificationDetail",
          ),
        response: { 200: publicPrincipal },
      },
    },
    async (req) => {
      const me = await requirePrincipal(req);
      await renameLimit(req, me.id);
      const { displayName: name, handle, newNotes, memoryModel, dream, memoryLanguage, notificationDetail } = req.body;
      let avatarVersion = me.avatarVersion;
      // All or nothing: a model or a handle that is refused changes nothing, the name and the setting included.
      const renamed = await db.tx(async (t): Promise<{ agents: Array<{ id: string; deleted: boolean }> } | null> => {
        // An owner's provider, as for an Agent's choice: lock its models before the person's row below.
        if (memoryModel?.source === "provider") await assertModelChoice(t, me.id, memoryModel, "none", app.deps.config);
        // Once a year (`changeHandle`); the Agents' full handles follow by themselves (`handleOf`). It locks the person's row
        // as an update that changes no key does (`for no key update`), before anything below takes their account's (the
        // settings): no foreign key's check on that row — a send of theirs, a settlement, a run queued for them — waits for
        // it, so nothing waits in a circle whichever order those take the two rows in (final review m-7; round 2, N-2).
        const changed = handle !== undefined && (await changeHandle(t, me.id, handle));
        if (name !== undefined) avatarVersion = await updateDisplayName(t, me.id, name);
        if (newNotes !== undefined) {
          // An errand's guard reads this choice with the notes: moving it can change which vault items need judging
          // without changing a single note, so the change also waits for the owner's room (a post that checked its basis
          // under lockMemoryOf finishes on the choice it read). Lock order: the account FIRST, then the owner's room — the
          // order a memory update takes them (memory/apply.ts `applyOps`: lockAccount, then `loadState`'s rooms); the room
          // first would wait in a circle with it.
          await lockAccount(t, me.id);
          await lockRoom(t, { kind: "owner", ownerId: me.id });
          await setNewNotes(t, me.id, newNotes);
        }
        if (memoryModel?.source === "site") {
          // A withdrawn model can be kept only. Read the choice under the lock that saves it, after a tab
          // clearing it has committed. A paid choice is refused even if it was saved when it was free.
          if (newNotes === undefined) await lockAccount(t, me.id);
          const saved = await getMemoryModel(t, me.id);
          if (paidSiteChoice(app.deps.config, memoryModel)) throw new AppError(400, "invalid_request");
          await assertModelChoice(t, me.id, memoryModel, "none", app.deps.config, saved?.source === "site" && saved.id === memoryModel.id);
        }
        if (memoryModel !== undefined) await setMemoryModel(t, me.id, memoryModel);
        if (dream !== undefined) await setDream(t, me.id, dream);
        if (memoryLanguage !== undefined) await setMemoryLanguage(t, me.id, memoryLanguage);
        // What a notification shows (push/detail.ts): read at each push, so it takes effect at the next.
        if (notificationDetail !== undefined) await setNotificationDetail(t, me.id, notificationDetail);
        // The Agents' ids are read here, in the change's own transaction: nothing after it commits may turn it into an error.
        if (!changed) return null;
        const agents = await t.query<{ id: string; deleted: boolean }>(
          "select p.id, a.deleted_at is not null as deleted from principals p join agents a on a.principal_id = p.id where p.owner_id = $1 order by p.id",
          [me.id],
        );
        return { agents: agents.rows };
      });
      // Whoever sees them is told the new name and handle, as an avatar change is told (`pushPrincipalChanged`); a new handle is one of
      // their Agents' too: whoever sees one that is not deleted (a deleted one is in no group) is told, and their own clients refetch
      // each. Best effort: the change has committed, and a client that missed a push reads it at its next sync.
      const announce = async (push: () => unknown): Promise<void> => {
        try {
          await push();
        } catch (err) {
          req.log.error({ err }, "profile change announcement failed");
        }
      };
      if (renamed || name !== undefined) await announce(() => app.realtime.pushPrincipalChanged(me.id));
      for (const { id, deleted } of renamed?.agents ?? []) {
        if (!deleted) await announce(() => app.realtime.pushPrincipalChanged(id));
        await announce(() => app.realtime.pushAgentChanged(me.id, id));
      }
      return { id: me.id, handle: renamed ? handle! : me.handle, displayName: name ?? me.displayName, avatarVersion };
    },
  );

  api.get(
    "/api/principals/lookup",
    {
      schema: {
        params: z.object({}),
        querystring: z.object({
          handle: z
            .string()
            .max(100)
            .transform((s) => s.toLowerCase())
            .pipe(lookupHandle),
        }),
        response: { 200: z.union([agentCard, publicPrincipal]) },
      },
    },
    async (req) => {
      const me = await requirePrincipal(req);
      await lookupLimit(req, me.id);
      // A person by handle; a dotted handle is an Agent's, found only when it is discoverable to the caller (an undiscoverable one is
      // answered exactly as a handle nobody has).
      const found = req.query.handle.includes(".")
        ? await findAgentByHandle(db, req.query.handle, me.id, app.deps.config)
        : await findByHandle(db, req.query.handle, me.id);
      if (!found) throw new AppError(404, "not_found");
      return found;
    },
  );

  // Finding someone's Agent (find-agent design): both routes are Agent social's, and neither logs what it was asked or what it found.
  // While the switch is off they answer 404 after the session (as the routes of agent-contact-routes.ts do) and before the shape of
  // the request is looked at (fix round 1, F6): a route that is not there has no query to get wrong. Asked at each request.
  const socialGate = async (req: FastifyRequest): Promise<void> => {
    if (app.deps.config.social.enabled) return;
    await requirePrincipal(req);
    throw notFound();
  };

  api.get(
    "/api/principals/search",
    {
      preValidation: socialGate,
      schema: {
        params: z.object({}),
        querystring: z.object({ q: searchText, exact: z.literal("1").optional() }),
        response: { 200: searchAnswer },
      },
    },
    async (req) => {
      const me = await requirePrincipal(req);
      // Typing suggests the circle only; the exact step (Enter, 查找) is a lookup, in the lookup's budget (D6).
      const explicit = req.query.exact !== undefined;
      await (explicit ? lookupLimit : suggestLimit)(req, me.id);
      const term = req.query.q;
      if (!explicit) return { circle: term === "" ? [] : await circleOf(db, me.id, term, app.deps.config) };
      if (term === "") return { circle: [], exact: null };
      // One moment (F1): the circle, the exact match and the person's Agents all read on one snapshot, so the answer is one that a
      // single state of who is visible gives — never an Agent in the circle and hidden from the exact match, or the other way round.
      return onSnapshot(db, async (t) => {
        const circle = await circleOf(t, me.id, term, app.deps.config);
        return { circle, exact: await exactMatch(t, me.id, term, app.deps.config) };
      });
    },
  );

  // The card by id (D1), in the suggestions' budget (F8). Any string is taken and a string that is no id is read as SQL null: the
  // same one statement and the same 404 as a missing id (F5). The wildcard twin takes the id the router's parameter limit (100
  // characters) would otherwise refuse with 414 before any route (or a path with a slash): the same handler, the same answer.
  const idOf = (given: string): string | null => uuidParam.safeParse(given).data ?? null;
  const answerCard = async (req: FastifyRequest, given: string): Promise<z.infer<typeof agentCard>> => {
    const me = await requirePrincipal(req);
    await suggestLimit(req, me.id);
    const found = await findAgentCard(db, idOf(given), me.id, app.deps.config);
    if (!found) throw notFound();
    return found;
  };
  const cardSchema = { querystring: z.object({}), response: { 200: agentCard } };
  api.get("/api/principals/agent-card/:id", { preValidation: socialGate, schema: { params: z.object({ id: z.string() }), ...cardSchema } }, (req) =>
    answerCard(req, req.params.id),
  );
  api.get("/api/principals/agent-card/*", { preValidation: socialGate, schema: { params: z.object({ "*": z.string() }), ...cardSchema } }, (req) =>
    answerCard(req, req.params["*"]),
  );

  // A person by their account's id: what their QR code's link holds (`/u/<id>`; docs/design/2027-01-02-friend-request-note-and-qr-card.md),
  // for an account name changes and a printed code does not. It tells no more than the account name does, so it is the lookup's: its
  // answer, its budget, its one 404 — and no part of Agent social (no `socialGate`). Any string is taken, as for an Agent's card above.
  const answerPerson = async (req: FastifyRequest, given: string): Promise<z.infer<typeof publicPrincipal>> => {
    const me = await requirePrincipal(req);
    await lookupLimit(req, me.id);
    const found = await findPersonById(db, idOf(given), me.id);
    if (!found) throw notFound();
    return found;
  };
  const personSchema = { querystring: z.object({}), response: { 200: publicPrincipal } };
  api.get("/api/principals/person-card/:id", { schema: { params: z.object({ id: z.string() }), ...personSchema } }, (req) => answerPerson(req, req.params.id));
  api.get("/api/principals/person-card/*", { schema: { params: z.object({ "*": z.string() }), ...personSchema } }, (req) => answerPerson(req, req.params["*"]));

  // 备注名 (docs/design/2026-12-09-remark-names.md): the caller's own private name for someone whose card they can open, a person or
  // another person's Agent (principals/remarks.ts `setRemark` decides who). `remark` cleaned as a display name is (schemas.ts
  // `remarkName`, 1–30 characters); "" (or white space alone) or null removes it. Answered with what is kept now. Nobody else is told
  // anything: the caller's own sockets alone hear of it (their other devices), and every later read names it to them alone. Its text is
  // never logged — not here, not in a refusal (`setRemark`).
  const remarkLimit = perPrincipalLimit(app, 30);
  api.put(
    "/api/principals/:id/remark",
    {
      schema: {
        params: z.object({ id: uuidParam }),
        querystring: z.object({}),
        body: z.object({ remark: remarkName.nullable() }),
        response: { 200: z.object({ id: z.string(), remark: z.string().nullable() }) },
      },
    },
    async (req) => {
      const me = await requirePrincipal(req);
      await remarkLimit(req, me.id);
      const target = req.params.id;
      const remark = req.body.remark;
      const changed = await db.tx((t) => setRemark(t, me.id, target, remark, app.deps.config));
      if (changed) app.realtime.pushRemark(me.id, target, remark);
      return { id: target, remark };
    },
  );

  const avatarSchema = { params: z.object({ id: uuidParam }), querystring: z.object({}) };

  /**
   * What `GET`/`HEAD /api/principals/:id/avatar` answer with: the stored image (its type from the bytes,
   * only when browsers may show it) or the generated SVG. `whole: false` reads no more than the sniffing
   * prefix of a stored image, so a HEAD does not drain the blob. Any person's; an Agent's for its owner, for whoever shares a
   * conversation with it now and for whoever it is discoverable to (anybody else: the 404 of an id that is no principal; `findAvatarSubject`).
   */
  async function avatarOf(
    req: FastifyRequest<{ Params: { id: string } }>,
    whole: boolean,
  ): Promise<{ type: string; body: Buffer | string; complete: boolean }> {
    const me = await requirePrincipal(req);
    const subject = await findAvatarSubject(db, req.params.id, me.id, app.deps.config);
    if (!subject) throw new AppError(404, "not_found");
    const stored = subject.avatarKey ? await readStoredAvatar(blobs, subject.avatarKey, whole) : null;
    if (stored) return stored;
    return { type: "image/svg+xml", body: defaultAvatarSvg(subject.displayName, subject.id), complete: true };
  }

  // Declared before the GET, so Fastify does not derive a HEAD from it (that one would read the whole blob).
  // The same decision and headers; of a stored image only the first bytes are read, so there is no
  // `Content-Length` for it (the generated SVG has one).
  app.withTypeProvider<ZodTypeProvider>().head("/api/principals/:id/avatar", { schema: avatarSchema }, async (req, reply) => {
    const found = await avatarOf(req, false);
    reply.headers(AVATAR_HEADERS).type(found.type);
    if (found.complete) reply.header("content-length", String(Buffer.byteLength(found.body)));
    return reply.send();
  });

  api.get("/api/principals/:id/avatar", { schema: avatarSchema }, async (req, reply) => {
    const found = await avatarOf(req, true);
    return reply.headers(AVATAR_HEADERS).type(found.type).send(found.body);
  });

  registerAvatarPut(app, "/api/me/avatar", z.object({}), async (req, body) => {
    const me = await requirePrincipal(req);
    await avatarLimit(req, me.id);
    await storeAvatar(app, req.log, body, (t, key) => swapAvatarKey(t, me.id, key));
    await app.realtime.pushPrincipalChanged(me.id);
  });
}
