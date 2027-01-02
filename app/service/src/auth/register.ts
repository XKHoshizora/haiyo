import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import { APIError } from "better-auth/api";
import { z } from "zod";
import type { Tx } from "../db.ts";
import { AppError } from "../errors.ts";
import { acceptanceFields, assertCurrentVersions, recordAcceptance } from "../legal.ts";
import { handleFree, HANDLE_PATTERN } from "../principals/store.ts";
import { displayName } from "../schemas.ts";
import { findAccountByEmail, lockAccountEmail, removeUnverifiedAccount, type ExistingAccount } from "./accounts.ts";
import { holdUntilFloor, startAnswerClock, type AnswerFloor } from "./answer-floor.ts";
import { runInTransaction } from "./auth.ts";
import { countReplacedTry, earlierTryHolding, inviteUsable, rememberInvite } from "./invites.ts";
import { registrationAttemptMail } from "./mail-copy.ts";
import { mailPolicy, sendMail, type MailPolicy } from "./mailer.ts";
import { madeInBrowser, newSignupBrowser, rememberSignupBrowser } from "./signup-browser.ts";

const UNIQUE_VIOLATION = "23505";

const accountFields = {
  inviteCode: z.string().max(100).optional(),
  email: z.email().max(254),
  password: z.string().min(10).max(128),
  displayName,
  handle: z.string().regex(HANDLE_PATTERN),
};

/**
 * The account, and the acceptance: the terms and the privacy policy shown, and the 18+ declaration. Optional in the shape:
 * while the site requires the terms (`LEGAL.required`) a registration without them is refused with a code of its own
 * (400 `terms_required`, so a page that did not ask can ask and send again); while it does not, they are not read.
 */
export const registerBody = z.object({
  ...accountFields,
  termsVersion: acceptanceFields.termsVersion.optional(),
  privacyVersion: acceptanceFields.privacyVersion.optional(),
  adult: z.boolean().optional(),
  /** The address of this browser's sign-up before, which was wrong: this one takes its place (`madeInBrowser`). */
  replaces: accountFields.email.optional(),
});

/** How often, at most, the owner of an address hears that someone tried to register it again. */
const ATTEMPT_NOTICE_INTERVAL = "1 hour";

/**
 * Tells the owner of a verified account that someone tried to register its address, or to make it their own account's
 * (email-change-routes.ts); at most once per ATTEMPT_NOTICE_INTERVAL per address (the caller holds the address's lock, so two
 * attempts cannot both send).
 */
export async function noticeRegistrationAttempt(t: Tx, account: Pick<ExistingAccount, "email">, appOrigin: string, policy: MailPolicy): Promise<void> {
  const recent = await t.query(
    `select 1 from mail_outbox
      where recipient = $1 and kind = 'registration_attempt' and created_at > now() - $2::interval limit 1`,
    [account.email, ATTEMPT_NOTICE_INTERVAL],
  );
  if (recent.rowCount) return;
  const mail = registrationAttemptMail(`${appOrigin}/signin`, `${appOrigin}/forgot`);
  await sendMail(t, "registration_attempt", account.email, mail.subject, mail.body, policy, mail.html);
}

export function registerRegistrationRoutes(
  app: FastifyInstance,
  rateLimit: { max: number; timeWindow: string },
  answerFloor: AnswerFloor,
): void {
  const { db, config, social } = app.deps;
  const api = app.withTypeProvider<ZodTypeProvider>();

  api.post(
    "/api/register",
    {
      config: { rateLimit },
      // Once the body is in (however late the client sent it): the answer floor counts from here.
      preValidation: startAnswerClock,
      schema: {
        params: z.object({}),
        querystring: z.object({}),
        body: registerBody,
        response: { 201: z.object({ ok: z.literal(true) }) },
      },
    },
    async (req, reply) => {
      const { inviteCode, email, password, displayName, handle, replaces } = req.body;
      const needsInvite = config.registrationMode === "invite";
      // Before anything is locked or used up: a page older than the documents in force is told to reload (409).
      const asksTerms = config.legal.required;
      if (asksTerms) {
        const { termsVersion, privacyVersion, adult } = req.body;
        if (adult !== true || termsVersion === undefined || privacyVersion === undefined) throw new AppError(400, "terms_required");
        assertCurrentVersions({ termsVersion, privacyVersion });
      }

      const browser = newSignupBrowser(config.appOrigin);
      let told: string[];
      try {
        // One transaction for the whole decision: the invite lock, the address's lock and account, removing an
        // unverified one, Better Auth's user/account rows and mail (joined to this transaction, see auth.ts), the
        // principal, and which invite it came with all commit together, or nothing does.
        told = await db.tx(async (client) => {
          // The invite first: without one, nothing (not even whether a handle is taken) is revealed.
          if (needsInvite) {
            if (!inviteCode || !(await inviteUsable(client, inviteCode))) throw new AppError(400, "invalid_invite");
          }

          // Whoever holds the handle — also an unverified account this registration would replace — or gave it up
          // (`reserved_handles`: theirs for good), it is taken: the answer must not depend on whose e-mail is being registered.
          // The person's own earlier try gives way, so that a mistyped address does not keep the name: the one this browser says was wrong
          // (`madeInBrowser`, under whatever name), and the one this code made under the same name (`earlierTryHolding`).
          const earlierTries = async () => [
            ...new Set([
              replaces === undefined ? null : await madeInBrowser(client, req.headers.cookie, replaces),
              needsInvite ? await earlierTryHolding(client, inviteCode!, handle) : null,
            ]),
          ].filter((address) => address !== null);
          const earlier = await earlierTries();
          if (earlier.length === 0 && !(await handleFree(client, handle, null))) throw new AppError(409, "handle_taken");

          // Every address's lock, always in one order: two tries whose addresses cross cannot wait for each other.
          for (const address of [...new Set([email, ...earlier].map((e) => e.toLowerCase()))].sort()) await lockAccountEmail(client, address);
          const affected: string[] = [];
          if (earlier.length > 0) {
            // Asked again now that nothing can change it: its link may have been opened, or another try taken its place, meanwhile.
            const still = await earlierTries();
            for (const address of earlier.filter((e) => still.includes(e))) {
              const old = await findAccountByEmail(client, address);
              // The same address again mails nobody new (its mails have a cap of their own); another one is one more the code has mailed.
              if (old?.principalId && address.toLowerCase() !== email.toLowerCase()) await countReplacedTry(client, old.principalId);
              if (old) affected.push(...(await removeUnverifiedAccount(client, old)));
            }
            if (!(await handleFree(client, handle, null))) throw new AppError(409, "handle_taken");
          }

          // From here on the answer is 201, account or not; the invite is untouched either way (its use is taken at verification).
          const existing = await findAccountByEmail(client, email);
          if (existing?.verified) {
            // Never touched: its owner is told that someone tried, and nothing is created.
            await noticeRegistrationAttempt(client, existing, config.appOrigin, mailPolicy(config, app.log));
            return affected;
          }
          // An unverified account proves nobody owns the address yet: the newest registration replaces it.
          if (existing) affected.push(...(await removeUnverifiedAccount(client, existing)));

          const created = await runInTransaction(client, () =>
            app.auth.api.signUpEmail({
              body: { name: displayName, email, password, callbackURL: `${config.appOrigin}/verify` },
            }),
          );
          // Better Auth answers a taken e-mail with a synthetic user and writes nothing; under the address's lock,
          // with no account left, that cannot be the case.
          const real = await client.query(`select 1 from "user" where id = $1`, [created.user.id]);
          if (real.rowCount !== 1) throw new Error("registration: Better Auth created no user for an address without one");
          await rememberSignupBrowser(client, browser.secret, created.user.id);

          let principalId: string;
          try {
            const { rows } = await client.query<{ id: string }>(
              `insert into principals (kind, handle, display_name, auth_user_id)
               values ('human', $1, $2, $3) returning id`,
              [handle, displayName, created.user.id],
            );
            principalId = rows[0]!.id;
          } catch (err) {
            if ((err as { code?: string }).code === UNIQUE_VIOLATION) throw new AppError(409, "handle_taken");
            throw err;
          }
          // What the new account accepted, with it (an account whose address was taken gets nothing: nothing was made).
          if (asksTerms) await recordAcceptance(client, principalId);
          if (needsInvite) await rememberInvite(client, inviteCode!, principalId);
          return affected;
        });
      } catch (err) {
        if (err instanceof APIError && err.statusCode >= 400 && err.statusCode < 500) {
          throw new AppError(400, "invalid_request");
        }
        throw err;
      }
      // Friend requests to and blocks of a replaced account are gone: their makers' lists changed.
      if (told.length > 0) social.emit(told, req.log);
      await holdUntilFloor(req, answerFloor);
      return reply.code(201).header("set-cookie", browser.cookie).send({ ok: true });
    },
  );
}
