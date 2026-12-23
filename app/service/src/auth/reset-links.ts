import { createHash } from "node:crypto";

/**
 * A password-reset link, as the database keeps it: a hash, so what stands in the table (`verification`, and the operators'
 * `operator_auth.verification`) is no link. The link itself is only in the mail. Its token is 24 random characters of Better Auth's, so
 * a plain SHA-256 cannot be guessed back.
 *
 * The kept form begins with a word of its own. Better Auth, when the hash of an identifier finds nothing, looks for the identifier as it
 * was given: `reset-password:<whatever was sent as the token>`. A hash kept under that same beginning could be sent as a token and found.
 */
const GIVEN = "reset-password:";
const KEPT = "reset-link:";

const hashed = (identifier: string): string => KEPT + createHash("sha256").update(identifier, "utf8").digest("hex");

/** What the table holds for the link with this token. */
export const keptResetLink = (token: string): string => hashed(GIVEN + token);

/**
 * What a lookup by a link's token asks for: the kept form, and the form of a link asked for before links were hashed, which Better Auth
 * still accepts until it runs out (an hour). The two must agree on whose link it is: that account's other links and connections end with it.
 */
export const resetLinkIdentifiers = (token: string): string[] => [keptResetLink(token), GIVEN + token];

/** SQL: the rows of a `verification` table that are reset links, of either form. */
export const RESET_LINKS = `(identifier like '${KEPT}%' or identifier like '${GIVEN}%')`;

/**
 * Better Auth's `verification` option, for both sign-ins. Its other identifiers (a code's challenge, a trusted device) stay as they are:
 * they come back in a cookie signed with the service's secret, so whoever reads one cannot use it.
 */
export const RESET_LINK_STORAGE = {
  storeIdentifier: { default: "plain" as const, overrides: { [GIVEN]: { hash: async (identifier: string) => hashed(identifier) } } },
};
