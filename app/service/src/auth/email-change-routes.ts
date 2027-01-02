import { randomInt } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { z } from "zod";
import type { Tx } from "../db.ts";
import { AppError } from "../errors.ts";
import { perPrincipalLimit } from "../limits.ts";
import { requirePrincipal, type Principal } from "../session.ts";
import { isKeyed, keyed } from "../words/lock.ts";
import { clearAddress, lockAccountEmail, readAccountByEmail } from "./accounts.ts";
import { holdUntilFloor, startAnswerClock, type AnswerFloor } from "./answer-floor.ts";
import { endResetLinks, endUndoLinks, mayChangeEmail, newUndoLink, undoTo } from "./email-change.ts";
import { EMAIL_CODE_TTL_SECONDS, emailChangedMail, emailCodeMail } from "./mail-copy.ts";
import { mailPolicy, sendMail } from "./mailer.ts";
import { assertOwnPassword } from "./own-password.ts";
import { noticeRegistrationAttempt } from "./register.ts";

/**
 * Changing the sign-in e-mail, for whoever is signed in (docs/design/2027-01-02-email-change-and-signed-in-devices.md, after OWASP's
 * "Changing a User's Registered Email Address"): the password and the new address first, then the code mailed there. Until the code is
 * typed nothing changes. What is kept of it, the link back and the order of the locks: email-change.ts.
 *
 * Neither answer tells whether the new address has an account: a change to one is noted like any other, and no code is ever right for it.
 * Its owner hears of it instead, as of a registration.
 */

/** How many wrong codes end a change. */
const CODE_TRIES = 5;
/** How many codes an account may ask for in an hour; an address's own mails have a cap besides (`sendMail`). */
const CHANGES_AN_HOUR = 5;

/** What the code's hash is made of: a code is good for the address it was mailed to and no other. */
const codeFor = (email: string, code: string): string => `email-code\u0000${email}\u0000${code}`;

export function registerEmailChangeRoutes(app: FastifyInstance, answerFloor: AnswerFloor): void {
  const { db, config, social } = app.deps;
  const api = app.withTypeProvider<ZodTypeProvider>();
  const passwords = perPrincipalLimit(app, 5);
  const changes = perPrincipalLimit(app, CHANGES_AN_HOUR, "1 hour");
  const policy = mailPolicy(config, app.log);

  api.post(
    "/api/me/email",
    {
      preValidation: startAnswerClock,
      schema: {
        params: z.object({}),
        querystring: z.object({}),
        body: z.object({ email: z.email().max(254), password: z.string().min(1).max(128) }),
        response: { 200: z.object({ ok: z.literal(true) }) },
      },
    },
    async (req) => {
      const me = await requirePrincipal(req);
      if (!(await mayChangeEmail(app.deps, me.id))) throw new AppError(403, "forbidden");
      await passwords(req, me.id);
      await assertOwnPassword(app, me.id, req.body.password);
      const email = req.body.email.toLowerCase();
      if (email === me.email) throw new AppError(400, "same_email");
      await changes(req, me.id);
      await db.tx((t) => ask(t, me, email));
      await holdUntilFloor(req, answerFloor);
      return { ok: true as const };
    },
  );

  async function ask(t: Tx, me: Principal, email: string): Promise<void> {
    await lockAccountEmail(t, email);
    const there = await readAccountByEmail(t, email);
    const code = String(randomInt(1_000_000)).padStart(6, "0");
    if (there?.verified) {
      await noticeRegistrationAttempt(t, there, config.appOrigin, policy);
    } else {
      const mail = emailCodeMail(code);
      if (!(await sendMail(t, "email_code", email, mail.subject, mail.body, policy, mail.html))) {
        // Over the address's cap no new code went out, so the last one mailed there stays good. One mailed to another address does not:
        // that it still worked would tell that this address is over its cap, and so has no account.
        await t.query("delete from email_changes where principal_id = $1 and changed_at is null and new_email <> $2", [me.id, email]);
        return;
      }
    }
    await t.query(
      `insert into email_changes (principal_id, new_email, code_hash, code_until) values ($1, $2, $3, now() + make_interval(secs => $4))
       on conflict (principal_id) where changed_at is null
         do update set new_email = excluded.new_email, code_hash = excluded.code_hash, code_until = excluded.code_until, tries = 0`,
      [me.id, email, keyed(me.id, codeFor(email, code)), EMAIL_CODE_TTL_SECONDS],
    );
  }

  api.post(
    "/api/me/email/confirm",
    {
      schema: {
        params: z.object({}),
        querystring: z.object({}),
        body: z.object({ code: z.string().regex(/^\d{6}$/) }),
        response: { 200: z.object({ email: z.string() }) },
      },
    },
    async (req) => {
      const me = await requirePrincipal(req);
      const done = await db.tx((t) => confirm(t, me, req.body.code));
      // (Answered out here: thrown inside, the try that was counted would be rolled back with the rest.)
      if (done === null) throw new AppError(400, "wrong_code");
      if (done.affected.length > 0) social.emit(done.affected, req.log);
      return { email: done.email };
    },
  );

  /** The change made; or null, with the try counted when there was one to count. */
  async function confirm(t: Tx, me: Principal, code: string): Promise<{ email: string; affected: string[] } | null> {
    const waiting = await t.query<{ email: string }>("select new_email as email from email_changes where principal_id = $1 and changed_at is null", [me.id]);
    const email = waiting.rows[0]?.email;
    if (email === undefined) return null;
    await lockAccountEmail(t, email);
    const own = await t.query<{ userId: string; email: string }>(
      `select u.id as "userId", u.email from "user" u join principals p on p.auth_user_id = u.id where p.id = $1 for update of u`,
      [me.id],
    );
    // Behind the lock a reset holds: an owner who has just set a new password ended this session, and with it the change somebody else began.
    const live = await t.query(`select 1 from "session" where id = $1 and "expiresAt" > now()`, [me.sessionId]);
    const mine = own.rows[0];
    if (mine === undefined || live.rowCount === 0) throw new AppError(401, "unauthenticated");
    // (Asked for again meanwhile with another address: that one is not held, and this code was for the one before.)
    const open = await t.query<{ id: string; hash: string }>(
      `select id, code_hash as hash from email_changes
        where principal_id = $1 and changed_at is null and new_email = $2 and code_until > now() and tries < $3 for update`,
      [me.id, email, CODE_TRIES],
    );
    const change = open.rows[0];
    if (change === undefined) return null;
    const affected = isKeyed(change.hash, me.id, codeFor(email, code)) ? await clearAddress(t, email, mine.userId) : null;
    if (affected === null) {
      await t.query("update email_changes set tries = tries + 1 where id = $1", [change.id]);
      return null;
    }

    await t.query(`update "user" set email = $2, "emailVerified" = true, "updatedAt" = now() where id = $1`, [mine.userId, email]);
    await endResetLinks(t, mine.userId);
    // Back at an address whose link still works, its owner has done what the link is for; nobody else can read the code mailed there.
    const back = await undoTo(t, me.id, email);
    if (back !== null) await endUndoLinks(t, back);
    const link = back === null ? await newUndoLink(t, mine.userId) : null;
    await t.query("update email_changes set old_email = $2, changed_at = now(), undo_link = $3, code_hash = null, code_until = null where id = $1", [change.id, mine.email, link?.kept ?? null]);
    const mail = emailChangedMail(email, link === null ? null : `${config.appOrigin}/reset-password?token=${link.token}`);
    const sent = await sendMail(t, "email_changed", mine.email, mail.subject, mail.body, policy, mail.html);
    // No change without its way back: everything above is undone, and the same code works a little later.
    if (!sent && link !== null) throw new AppError(503, "busy");
    return { email, affected };
  }
}
