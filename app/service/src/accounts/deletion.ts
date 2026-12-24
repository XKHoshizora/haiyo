import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import { afterPersonStopped } from "../admin/commands/people.ts";
import { deletionRequestedMail } from "../auth/mail-copy.ts";
import { mailPolicy, sendMail } from "../auth/mailer.ts";
import type { Queryable, Tx } from "../db.ts";
import { AppError } from "../errors.ts";
import { perPrincipalLimit } from "../limits.ts";
import { requirePrincipal } from "../session.ts";
import { stopPersonWork } from "../social/agent-contacts.ts";
import { announcePresence } from "./announce.ts";
import { dateWords, personZone } from "./zone.ts";
import { finalAt } from "./withdraw.ts";

/**
 * Deleting one's own account, the request (docs/design/2026-12-16-public-trial-readiness.md, "Deleting an account"; the habits people know
 * from WeChat's 注销): in 设置 the person reads what goes and what stays, gives their password, and is signed out everywhere at once. From
 * that moment they and their Agents are not there to anyone (`principals.deletion_requested_at`, read by principals/active.ts
 * `principalDisabledSql`): nobody can find them, write to them or call their Agents, and nothing of theirs is at work. For 14 days a sign-in
 * with their password brings everything back (`withdrawDeletion`, called by the session hook in auth/auth.ts); then the sweep erases the
 * account for good (accounts/erase.ts). The back office shows the request and its date and can do nothing about it.
 */

/** The person's credential password hash, or null (no password login). */
async function passwordHashOf(q: Queryable, principalId: string): Promise<string | null> {
  const { rows } = await q.query<{ password: string | null }>(
    `select a.password from account a join principals p on p.auth_user_id = a."userId" where p.id = $1 and a."providerId" = 'credential'`,
    [principalId],
  );
  return rows[0]?.password ?? null;
}

/**
 * The request, in the caller's transaction: the person's row locked, the request's time written (kept if it was there: a second request
 * changes nothing), everything of theirs at work stopped as an operator's disable stops it — their errands ending as an Agent's deletion
 * ends them (the other owner reads that the other side cannot go on) —, every session deleted (their push devices go with them), and one
 * mail to their address. What the caller announces after commit, and when it becomes final.
 */
async function request(t: Tx, app: FastifyInstance, principalId: string, email: string) {
  const { rows } = await t.query<{ at: Date }>(
    `update principals set deletion_requested_at = coalesce(deletion_requested_at, now())
      where id = $1 and kind = 'human' returning deletion_requested_at as at`,
    [principalId],
  );
  const at = rows[0]!.at;
  const stopped = await stopPersonWork(t, principalId, app.deps.config, "deleted");
  const sessions = (
    await t.query<{ id: string }>(`delete from "session" s using principals p where p.id = $1 and s."userId" = p.auth_user_id returning s.id`, [principalId])
  ).rows.map((r) => r.id);
  const until = finalAt(at);
  const mail = deletionRequestedMail(`${app.deps.config.appOrigin}/signin`, dateWords(until, await personZone(t, principalId)));
  await sendMail(t, "account_deletion", email, mail.subject, mail.body, mailPolicy(app.deps.config), mail.html);
  return { stopped, sessions, until };
}

export function registerDeletionRoutes(app: FastifyInstance): void {
  const api = app.withTypeProvider<ZodTypeProvider>();
  // A password is checked: few tries, as a sign-in's.
  const limit = perPrincipalLimit(app, 5);
  api.post(
    "/api/me/delete",
    {
      schema: {
        params: z.object({}),
        querystring: z.object({}),
        body: z.object({ password: z.string().min(1).max(128) }),
        response: { 200: z.object({ ok: z.literal(true), finalAt: z.string() }) },
      },
    },
    async (req) => {
      // Also before the terms are accepted: leaving never waits for agreeing.
      const me = await requirePrincipal(req, { beforeTerms: true });
      await limit(req, me.id);
      const { db } = app.deps;
      const hash = await passwordHashOf(db, me.id);
      const ctx = await app.auth.$context;
      if (hash === null || !(await ctx.password.verify({ hash, password: req.body.password }))) throw new AppError(403, "wrong_password");
      const done = await db.tx((t) => request(t, app, me.id, me.email));
      // After commit: their sessions' sockets closed, what was at work announced, their errands' lines delivered, and those who have a chat
      // with them told (as after a disable).
      await afterPersonStopped(
        {
          sessions: app.deps.sessions,
          runs: app.hasDecorator("agentPort") ? app.agentPort : null,
          errands: app.deps.errands,
          presence: (id) => announcePresence(app.deps, req.log, id),
          log: req.log,
        },
        me.id,
        done.sessions,
        done.stopped,
      );
      req.log.info({ metric: "account_deletion_requested" }, "a person asked to delete their account");
      return { ok: true as const, finalAt: done.until.toISOString() };
    },
  );
}
