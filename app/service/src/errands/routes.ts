import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { notFound } from "../errors.ts";
import { perPrincipalLimit } from "../limits.ts";
import { uuidParam } from "../schemas.ts";
import { requirePrincipal } from "../session.ts";
import { ownerCardOf } from "./deliver.ts";
import { summaryPress } from "./limits.ts";
import { answerVault, endThread, postOpening, withdraw, type PostDeps, type VaultConsent } from "./opening.ts";
import { declineErrand, errandClosed } from "./person-thread.ts";

// Errands (托办), lane A's route plugin (docs/design/2026-11-28-errands-plan.md, Step 0, Task 0.4; A11). Every route asks for a session
// first, then answers 404 while either switch (`ERRANDS.enabled`, `SOCIAL.enabled`) is off — exactly what Step 0's stubs answered —, then
// counts the press (20 a minute a principal, the five routes together). Whoever is not the errand's (the other owner where it is not
// theirs, a stranger, an id that is no errand's) and whatever there is nothing to do for gets the same 404 (`notFound`). A route kept here
// keeps, in the same edit, its probe row in tests/fuzz.test.ts and its README heading.
const empty = z.object({});
const errandParams = z.object({ id: uuidParam });
const noteParams = z.object({ id: uuidParam, kind: z.enum(["owner", "self"]), noteId: uuidParam });
/** A partial consent must never become a refusal of every note. */
const vaultBody = z
  .object({
    say: z.boolean(),
    notes: z.array(z.object({ kind: z.enum(["owner", "self"]), id: uuidParam, version: z.string().min(1).max(64) })).min(1).optional(),
    revision: z.number().int().nonnegative().max(2_147_483_647).optional(),
  })
  .refine((b) => (b.notes === undefined) === (b.revision === undefined), { message: "notes and revision go together" });
/** The consent a body carries (milestone 2's: both parts, or none). */
const consentOf = (b: { say: boolean; notes?: VaultConsent["notes"]; revision?: number }): VaultConsent | undefined =>
  b.notes !== undefined && b.revision !== undefined ? { notes: b.notes, revision: b.revision } : undefined;
/** The card version the card shows (a moment in microseconds: a safe integer). */
const cardVersion = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
/** A held supplement's window as A's card shows it (`supplement.holdUntil`, ISO): the preview a press on it is bound to (one life, §4). */
const shownHold = z.string().min(1).max(40).optional();
/** 立即发送's body: the card version the card shows; on a held supplement also the supplement's `holdUntil`, which alone binds it. */
const sendNow = z.object({ version: cardVersion, holdUntil: shownHold });
/** 立即发送's body for a summary: the card version the card shows. */
const summaryBody = z.object({ version: cardVersion });
/**
 * 撤回's body: on a held supplement the supplement's `holdUntil` the card shows (one life, §4, review #1 — the preview, not the card's
 * version, which anything else may raise); an opening's 撤回 needs nothing. (`version` is accepted from an older page and not read.)
 */
const withdrawBody = z.object({ version: cardVersion.optional(), holdUntil: shownHold });

/** Presses on errands a principal may make in a minute, the five routes together (A11). */
const PRESSES_PER_MINUTE = 20;

export function registerErrandRoutes(app: FastifyInstance): void {
  const api = app.withTypeProvider<ZodTypeProvider>();
  const presses = perPrincipalLimit(app, PRESSES_PER_MINUTE);

  /** The session, then the switches (off: 404, as the stubs were), then the press counted. The caller's id. */
  const admit = async (req: FastifyRequest): Promise<string> => {
    const me = await requirePrincipal(req);
    const { config } = app.deps;
    if (!config.errands.enabled || !config.social.enabled) throw notFound();
    await presses(req, me.id);
    return me.id;
  };
  /** What the opening's post, 撤回, 结束 and the vault answers need, from the app (after commit: `app.deps.errands.afterCommit`). */
  const deps = (): PostDeps => ({
    db: app.deps.db,
    config: app.deps.config,
    log: app.log,
    conversations: app.deps.conversations,
    social: app.deps.social,
    push: app.push,
    realtime: app.realtime,
    afterCommit: (errandId, o) => app.deps.errands.afterCommit(errandId, o),
  });

  /**
   * 撤回: A, while the errand is `drafting` or `holding` (opening.ts `withdraw`) — or an open person card's held supplement (the integrated
   * fix round, C), bound to the preview shown: its `holdUntil` (one life, §4, review #1; another, or none → 404, nothing changed).
   */
  api.post("/api/errands/:id/withdraw", { schema: { params: errandParams, querystring: empty, body: withdrawBody } }, async (req) => {
    const me = await admit(req);
    if ((await withdraw(deps(), req.params.id, me, req.body.holdUntil)) !== "withdrawn") throw notFound();
    return { ok: true as const };
  });

  /**
   * 立即发送: A, while the errand is `holding` at the card version A's card shows (`version`) — the hold's own post now (opening.ts
   * `postOpening` with the press: every lock, re-check and outcome of the timer's). Anything else is 撤回's late answer (404, nothing
   * changed). The answer: what came of it, and A's card as it is now, to be drawn from at once (its re-publish follows as after the timer).
   * On an open person card's held supplement the press is bound to the supplement shown, its `holdUntil` (review #1), not the version.
   */
  api.post("/api/errands/:id/send", { schema: { params: errandParams, querystring: empty, body: sendNow } }, async (req) => {
    const me = await admit(req);
    const out = await postOpening(deps(), req.params.id, { by: me, version: req.body.version, holdUntil: req.body.holdUntil });
    if (out === "not_holding" || out === "early") throw notFound();
    const { config, db } = app.deps;
    const card = await ownerCardOf(db, req.params.id, { errandsOn: config.errands.enabled, socialOn: config.social.enabled, lifetimeHours: config.errands.lifetimeHours });
    const outcome = out === "posted" ? ("posted" as const) : out === "redrafted" ? ("redrafting" as const) : ("ended" as const);
    return { outcome, card };
  });

  /**
   * 让 {Agent} 总结一下 (D12; S5): the owner of one side — A for X's final, B for Y's — while that side's final stands refused, at the card
   * version the card shows → that final queued as the owner's own run (limits.ts `summaryPress`), told after commit → 200 `{ok: true}`.
   * The presser's points cannot pay it now → the app's usual 402 `no_quota` inline, nothing queued, the button stays. Anything else → 404.
   */
  api.post("/api/errands/:id/summary", { schema: { params: errandParams, querystring: empty, body: summaryBody } }, async (req) => {
    const me = await admit(req);
    const { config, db } = app.deps;
    const queued = await db.tx((t) => summaryPress(t, config, { errandId: req.params.id, by: me, version: req.body.version, now: () => new Date() }));
    if (queued === null) throw notFound();
    app.deps.errands.afterCommit(req.params.id, { queued });
    return { ok: true as const };
  });

  /** 结束: A or B, while the thread is `open` (opening.ts `endThread`); P on a person card: 不回答's own ending (404 when refused). */
  api.post("/api/errands/:id/end", { schema: { params: errandParams, querystring: empty, body: empty } }, async (req) => {
    const me = await admit(req);
    if ((await endThread(deps(), req.params.id, me)) !== "ended") throw notFound();
    return { ok: true as const };
  });

  /** Decline a person errand without disclosing whether an inaccessible card exists. */
  api.post("/api/errands/:id/decline", { schema: { params: errandParams, querystring: empty, body: empty } }, async (req) => {
    const me = await admit(req);
    if ((await declineErrand(deps(), req.params.id, me)) !== "declined") throw errandClosed();
    return { ok: true as const };
  });


  /** 说 / 不说 of every note of the errand's vault cards (opening.ts `answerVault`); milestone 2: exactly the notes the card displayed (D8). */
  api.post("/api/errands/:id/notes", { schema: { params: errandParams, querystring: empty, body: vaultBody } }, async (req) => {
    const me = await admit(req);
    const answered = await answerVault(deps(), req.params.id, me, "all", req.body.say, consentOf(req.body));
    if (answered === "not_found") throw notFound();
    return answered;
  });

  /** 说 / 这次别说 of one vault note (opening.ts `answerVault`); milestone 2: the body's one note is this one, as displayed (D8). */
  api.post("/api/errands/:id/notes/:kind/:noteId", { schema: { params: noteParams, querystring: empty, body: vaultBody } }, async (req) => {
    const me = await admit(req);
    const answered = await answerVault(deps(), req.params.id, me, { kind: req.params.kind, id: req.params.noteId }, req.body.say, consentOf(req.body));
    if (answered === "not_found") throw notFound();
    return answered;
  });
}
