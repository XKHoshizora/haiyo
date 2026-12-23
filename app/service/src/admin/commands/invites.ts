import { z } from "zod";
import { INVITE_PREFIX, MAX_INVITE_USES, makeInvite, revokeInvite } from "../../auth/invites.ts";
import { REASON_CATEGORIES } from "../audit.ts";
import { CommandRefused, type Command } from "../registry.ts";

/**
 * The invite commands of the back office (docs/design/2026-12-07-admin-foundation.md §1.2 "Invites", §2g): ordinary invites only (a funded
 * invite and the welcome gift come later, §4.4). Both run on the dispatcher's transaction. Invites are named by the first 8 characters of
 * their code's hash; a created code is answered ONCE beside the receipt, with the link that carries it (`inviteLink`) — never in the receipt, the audit row or a log line. A lost code
 * shows its status (the receipt) and is revoked and made again (「作废并重新生成」).
 */

/** The longest an invite lives: 90 days. */
export const MAX_INVITE_TTL_HOURS = 90 * 24;

/**
 * What one sends: the site's registration page with the code after the `#`. A browser sends that part to nobody, so the code is in no
 * server's log and no referrer; the page takes it from there and does not ask for it (app/web/src/auth/screens.jsx `Register`).
 */
export const inviteLink = (appOrigin: string, code: string) => `${appOrigin}/register#${code}`;

export const inviteCreate: Command<{ uses: number; ttlHours: number }> = {
  name: "invite.create",
  permission: "invites.manage",
  danger: "normal",
  input: z.strictObject({
    uses: z.number().int().min(1).max(MAX_INVITE_USES).default(1),
    ttlHours: z.number().int().min(1).max(MAX_INVITE_TTL_HOURS).default(72),
  }),
  reasons: REASON_CATEGORIES,
  target: () => null,
  audit: { uses: "int", ttlHours: "int" },
  async run(t, ctx, input) {
    const made = await makeInvite(t, { ttlHours: input.ttlHours, uses: input.uses });
    return {
      result: { hashPrefix: made.hashPrefix, uses: 0, maxUses: made.maxUses, expiresAt: made.expiresAt.toISOString() },
      targetIds: [`invite:${made.hashPrefix}`],
      fields: { uses: input.uses, ttlHours: input.ttlHours },
      once: { code: made.code, link: inviteLink(ctx.config.appOrigin, made.code) },
    };
  },
};

export const inviteRevoke: Command<{ prefix: string }> = {
  name: "invite.revoke",
  permission: "invites.manage",
  danger: "normal",
  input: z.strictObject({ prefix: z.string().regex(INVITE_PREFIX) }),
  reasons: REASON_CATEGORIES,
  target: (input) => `invite:${input.prefix}`,
  audit: { alreadyRevoked: "bool" },
  async run(t, _ctx, input) {
    const r = await revokeInvite(t, input.prefix);
    if (!r.ok) throw r.reason === "ambiguous" ? new CommandRefused(409, "ambiguous") : r.reason === "not_found" ? new CommandRefused(404, "not_found") : new CommandRefused(400, "invalid_input");
    return {
      result: { hashPrefix: r.hashPrefix, alreadyRevoked: r.alreadyRevoked },
      targetIds: [`invite:${r.hashPrefix}`],
      fields: { alreadyRevoked: r.alreadyRevoked },
    };
  },
};
