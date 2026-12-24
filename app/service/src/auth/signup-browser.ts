import { createHash, randomBytes } from "node:crypto";
import { parseCookies } from "better-auth/cookies";
import type { Queryable } from "../db.ts";
import { VERIFY_EMAIL_TTL_SECONDS } from "./mail-copy.ts";

/**
 * The browser a sign-up was made in, so that the link of its verification mail lets the person in there without asking for the password
 * they have just chosen. The browser keeps a random secret (a cookie no script reads); the unverified
 * account keeps its hash. The link proves the mailbox and the secret proves the browser: with both, `GET /api/auth/verify-email` opens a
 * session (auth.ts). Any other browser is sent to the sign-in: somebody else may have registered with this address and know the
 * password, and whoever owns the mailbox must not be led into an account of that person's making without noticing.
 * The secret alone proves one thing more: that a sign-up at a mistyped address was this browser's own (`madeInBrowser`).
 */
const COOKIE = "signup_browser";
/**
 * What the hash is noted under in Better Auth's `verification`, the account's user as its value: a row that lives as long as the first
 * link does and that the mail's sweep then deletes (as the invitations' own notes there: invites.ts). Better Auth reads that table by
 * identifiers of its own making only.
 */
const NOTE = "signup-browser:";
const noteOf = (secret: string) => NOTE + createHash("sha256").update(secret).digest("hex");

/** The browser's cookie: `secret` for `seconds`. For `/api`: the link and `POST /api/register` have no longer path in common. */
const cookieOf = (appOrigin: string, secret: string, seconds: number): string =>
  `${COOKIE}=${secret}; Path=/api; Max-Age=${seconds}; HttpOnly; SameSite=Lax${new URL(appOrigin).protocol === "https:" ? "; Secure" : ""}`;

/**
 * A new secret and the `set-cookie` that leaves it in the browser. EVERY accepted registration sets one, also for an address that has an
 * account already, whose secret is noted nowhere: the answer must not tell the two apart.
 */
export function newSignupBrowser(appOrigin: string): { secret: string; cookie: string } {
  const secret = randomBytes(32).toString("base64url");
  return { secret, cookie: cookieOf(appOrigin, secret, VERIFY_EMAIL_TTL_SECONDS) };
}

/** The `set-cookie` that takes the secret out of the browser again: it was used (`takeSignupBrowser`), and opens nothing any more. */
export const usedSignupBrowser = (appOrigin: string): string => cookieOf(appOrigin, "", 0);

/** Notes, in the registration's transaction, that the new account `userId` was made in the browser holding `secret`. */
export async function rememberSignupBrowser(q: Queryable, secret: string, userId: string): Promise<void> {
  await q.query(
    `insert into verification (id, identifier, value, "expiresAt") values (gen_random_uuid()::text, $1, $2, now() + make_interval(secs => $3))`,
    [noteOf(secret), userId, VERIFY_EMAIL_TTL_SECONDS],
  );
}

/**
 * The address of the unverified account made in the browser with these cookies, when it is `email`; else null. Its address is named by the
 * page and not taken from the secret alone: somebody else may have registered in this browser since, and theirs must stay.
 */
export async function madeInBrowser(q: Queryable, cookies: string | undefined, email: string): Promise<string | null> {
  const secret = parseCookies(cookies ?? "").get(COOKIE);
  if (!secret) return null;
  const { rows } = await q.query<{ email: string }>(
    `select u.email from verification v join public."user" u on u.id = v.value
      where v.identifier = $1 and v."expiresAt" > now() and u.email = $2 and not u."emailVerified"`,
    [noteOf(secret), email.toLowerCase()],
  );
  return rows[0]?.email ?? null;
}

/** Whether the request's cookies hold the secret `userId` was registered with. It counts once: the note is gone afterwards. */
export async function takeSignupBrowser(q: Queryable, cookies: string | undefined, userId: string): Promise<boolean> {
  const secret = parseCookies(cookies ?? "").get(COOKIE);
  if (!secret) return false;
  const { rowCount } = await q.query(`delete from verification where identifier = $1 and value = $2 and "expiresAt" > now()`, [noteOf(secret), userId]);
  return rowCount === 1;
}

/** The notes of an unverified account that is being removed go with it. */
export async function forgetSignupBrowser(q: Queryable, userId: string): Promise<void> {
  await q.query(`delete from verification where value = $1 and identifier like '${NOTE}%'`, [userId]);
}
