import type { FastifyInstance, FastifyRequest } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { notFound } from "../errors.ts";
import { perPrincipalLimit } from "../limits.ts";
import { uuidParam } from "../schemas.ts";
import { requirePrincipal } from "../session.ts";
import { BUILT } from "./basis.ts";
import { ownerCardOf } from "./deliver.ts";
import { pressSummary } from "./engine.ts";
import { answerVault, endThread, postOpening, withdraw, type PostDeps } from "./opening.ts";

// Errands (托办), lane A's route plugin (docs/design/2026-11-28-errands-plan.md, Step 0, Task 0.4; A11). Every route asks for a session
// first, then answers 404 while either switch (`ERRANDS.enabled`, `SOCIAL.enabled`) is off — exactly what Step 0's stubs answered —, then
// counts the press (20 a minute a principal, the five routes together). Whoever is not the errand's (the other owner where it is not
// theirs, a stranger, an id that is no errand's) and whatever there is nothing to do for gets the same 404 (`notFound`). A route kept here
// keeps, in the same edit, its probe row in tests/fuzz.test.ts and its README heading.
const empty = z.object({});
const errandParams = z.object({ id: uuidParam });
const noteParams = z.object({ id: uuidParam, kind: z.enum(["owner", "self"]), noteId: uuidParam });
const say = z.object({ say: z.boolean() });
/** 立即发送's body: the card version the card shows (a moment in microseconds: a safe integer). */
const sendNow = z.object({ version: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER) });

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

  /** 撤回: A, while the errand is `drafting` or `holding` (opening.ts `withdraw`). */
  api.post("/api/errands/:id/withdraw", { schema: { params: errandParams, querystring: empty, body: empty } }, async (req) => {
    const me = await admit(req);
    if ((await withdraw(deps(), req.params.id, me)) !== "withdrawn") throw notFound();
    return { ok: true as const };
  });

  /**
   * 立即发送: A, while the errand is `holding` at the card version A's card shows (`version`) — the hold's own post now (opening.ts
   * `postOpening` with the press: every lock, re-check and outcome of the timer's). Anything else is 撤回's late answer (404, nothing
   * changed). The answer: what came of it, and A's card as it is now, to be drawn from at once (its re-publish follows as after the timer).
   */
  api.post("/api/errands/:id/send", { schema: { params: errandParams, querystring: empty, body: sendNow } }, async (req) => {
    const me = await admit(req);
    const out = await postOpening(deps(), req.params.id, { by: me, version: req.body.version });
    if (out === "not_holding" || out === "early") throw notFound();
    const { config, db } = app.deps;
    const card = await ownerCardOf(db, req.params.id, { errandsOn: config.errands.enabled, socialOn: config.social.enabled });
    const outcome = out === "posted" ? ("posted" as const) : out === "redrafted" ? ("redrafting" as const) : ("ended" as const);
    return { outcome, card };
  });

  /**
   * 让 {X} 总结一下 (D12; R1S S4): A, while X's final stands refused, at the card version A's card shows — X's final queued as A's own run
   * (engine.ts `pressSummary`), announced after commit. A's points cannot pay it now: the app's usual inline points error (402 `no_quota`),
   * nothing queued, the button stays. Anything else: 404.
   * C3 (R1S review: milestone 1 unchanged): REGISTERED ONLY ONCE REPORTS GO BY OBLIGATION (basis.ts `BUILT.steps`, true from I3's flip):
   * with the shipped constants the path is no route — the app's own 404 for an unknown path, before any session, statement or press
   * counted, exactly as before R1. (Only reports by obligation record a refused final: clamped there is nothing to press.)
   */
  if (BUILT.steps) {
    api.post("/api/errands/:id/summary", { schema: { params: errandParams, querystring: empty, body: sendNow } }, async (req) => {
      const me = await admit(req);
      const { config, db } = app.deps;
      const queued = await db.tx((t) => pressSummary(t, config, { errandId: req.params.id, by: me, version: req.body.version, now: new Date() }));
      if (queued === null) throw notFound();
      app.deps.errands.afterCommit(req.params.id, { queued });
      return { ok: true as const };
    });
  }

  /** 结束: A or B, while the thread is `open` (opening.ts `endThread`). */
  api.post("/api/errands/:id/end", { schema: { params: errandParams, querystring: empty, body: empty } }, async (req) => {
    const me = await admit(req);
    if ((await endThread(deps(), req.params.id, me)) !== "ended") throw notFound();
    return { ok: true as const };
  });

  /** 说 / 不说 of every note of the errand's vault cards (opening.ts `answerVault`). */
  api.post("/api/errands/:id/notes", { schema: { params: errandParams, querystring: empty, body: say } }, async (req) => {
    const me = await admit(req);
    const answered = await answerVault(deps(), req.params.id, me, "all", req.body.say);
    if (answered === "not_found") throw notFound();
    return answered;
  });

  /** 说 / 这次别说 of one vault note (opening.ts `answerVault`). */
  api.post("/api/errands/:id/notes/:kind/:noteId", { schema: { params: noteParams, querystring: empty, body: say } }, async (req) => {
    const me = await admit(req);
    const answered = await answerVault(deps(), req.params.id, me, { kind: req.params.kind, id: req.params.noteId }, req.body.say);
    if (answered === "not_found") throw notFound();
    return answered;
  });
}
