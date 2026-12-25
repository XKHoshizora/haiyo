import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { applyManualLedger, formatPoints, lockAccount } from "../../accounts/store.ts";
import { RESET_PASSWORD_TTL_SECONDS } from "../../auth/mail-copy.ts";
import { sendMail } from "../../auth/mailer.ts";
import type { Config } from "../../config.ts";
import type { Queryable, Tx } from "../../db.ts";
import { room } from "../../metering/pool.ts";
import { principalDisabledSql } from "../../principals/active.ts";
import { lockPots, readParts } from "../../metering/wallet.ts";
import { REASON_CATEGORIES } from "../audit.ts";
import { chargeCeiling, utcToday } from "../ceilings.ts";
import { grantReceipt, linkConfirmedReceipt, linkRequestReceipt, reverseReceipt, takeBackReceipt } from "../copy.ts";
import { LINK_PATH, operatorLinkMail } from "../mail.ts";
import { CommandRefused, type Command, type CommandContext } from "../registry.ts";

/**
 * The money commands of the back office (docs/design/2026-12-07-admin-foundation.md §2g, §3 B; task B1) and the personal-account link
 * they need (§2d). Each runs on the dispatcher's ONE transaction (permission → binding → run → audit row → receipt), and moves
 * points only through `applyManualLedger`, whose entry names this command's audit row.
 *
 * - `account.grant` (发放点数, `points.grant`): to an enabled human, never an Agent, never the operator's own linked account; charged to the
 *   role's ceiling of the UTC day (src/admin/ceilings.ts).
 * - `account.takeBack` (收回点数, `points.takeBack`): bounded by the UNRESERVED balance — under the wallet's lock (`lockPots`: the account),
 *   the balance less what running replies and open pictures are promised of it (the pool's room for a balance-only promise,
 *   metering/pool.ts `room`): usage already incurred still settles, and a reply's promise stays covered.
 * - `account.reverse` (撤销这笔, `points.reverse`): once per manual entry made by the back office (a grant or take-back with an audit id),
 *   for the same person; never usage, a welcome or another reversal. A grant's reversal takes back what is left of it within the
 *   unreserved balance (「已被用掉的部分不能收回」); a take-back's gives it back whole, charged to the ceiling (it issues points).
 * - `operator.linkAccount` / `operator.confirmLink`: the operator names their personal account; a one-time link goes to that account's
 *   verified address; opened in the operator's signed-in browser, it confirms the link. Every money command needs it confirmed.
 *
 * Lock order, every command the same: the person's account (`lockAccount` / `lockPots`), then the role's ceiling row. Settlement takes
 * the run row and then the account, and never the ceiling: no cycle.
 */

/** A person's id as the request names it: one spelling, the database's. */
const PRINCIPAL_ID = z.uuid().transform((s) => s.toLowerCase());
/** An amount as the dialog sends it: checked in `run`, so a bad one is refused with its own sentence (「点数要大于 0，最多 6 位小数」). */
const POINTS = z.string().max(32);
/** A ledger entry's id (a decimal string). */
const ENTRY_ID = z.string().regex(/^[1-9][0-9]{0,18}$/);

/** `points` as exact micro-points above 0 with at most 6 decimals and no sign, or refused `invalid_points`. */
function positivePoints(points: string): bigint {
  const m = /^([0-9]{1,12})(?:\.([0-9]{1,6}))?$/.exec(points);
  const micro = m ? BigInt(m[1]!) * 1_000_000n + BigInt((m[2] ?? "").padEnd(6, "0")) : 0n;
  if (micro <= 0n) throw new CommandRefused(400, "invalid_points");
  return micro;
}

/** The operator's confirmed personal account, or refused `link_required` (§2d: money commands need it). */
async function linkedAccount(q: Queryable, operatorId: string): Promise<string> {
  const { rows } = await q.query<{ linked: string | null; confirmed: boolean }>(
    "select linked_principal_id as linked, link_confirmed_at is not null as confirmed from operators where id = $1",
    [operatorId],
  );
  const r = rows[0];
  if (!r || r.linked === null || !r.confirmed) throw new CommandRefused(403, "link_required");
  return r.linked;
}

/**
 * The person `principalId` names: their handle and whether an operator disabled them (停用账号, migration 118), or refused `not_found` /
 * `not_a_person` (an Agent: points go to people only).
 */
async function person(q: Queryable, principalId: string): Promise<{ handle: string; disabled: boolean }> {
  const { rows } = await q.query<{ kind: string; handle: string; disabled: boolean }>(
    `select p.kind, p.handle::text as handle, ${principalDisabledSql("p")} as disabled from principals p where p.id = $1`,
    [principalId],
  );
  const r = rows[0];
  if (!r) throw new CommandRefused(404, "not_found");
  if (r.kind !== "human") throw new CommandRefused(409, "not_a_person");
  return { handle: r.handle, disabled: r.disabled };
}

/**
 * Locks the person's account the wallet's way (`lockPots`) and reads what a debit may take: the balance less what running replies and
 * open pictures are promised of it — the room a balance-only promise would have (`room(pots, parts, "B")`: B⁺ − P_B − max(0, P_A + P_AB −
 * A)). Taking at most that keeps every promise the pool made covered; anything a reply ran over its promise was never covered.
 */
async function unreserved(t: Tx, config: Pick<Config, "freeDailyMicro" | "siteTimezone">, principalId: string): Promise<{ balanceMicro: bigint; unreservedMicro: bigint }> {
  const { pots } = await lockPots(t, config, principalId, new Date());
  const parts = await readParts(t, principalId, null, true);
  return { balanceMicro: pots.B, unreservedMicro: room(pots, parts, "B") };
}

/** The audit fields every money command declares (§2e: amount, balance before and after, ledger id, accounting day). */
const MONEY_AUDIT = { ledgerId: "id", amountMicro: "micro", balanceBeforeMicro: "micro", balanceAfterMicro: "micro", day: "day" } as const;

export const accountGrant: Command<{ principalId: string; points: string }> = {
  name: "account.grant",
  permission: "points.grant",
  danger: "money",
  input: z.strictObject({ principalId: PRINCIPAL_ID, points: POINTS }),
  reasons: REASON_CATEGORIES,
  target: (input) => `principal:${input.principalId}`,
  audit: MONEY_AUDIT,
  async run(t, ctx, input) {
    const micro = positivePoints(input.points);
    const own = await linkedAccount(t, ctx.operatorId);
    if (own === input.principalId) throw new CommandRefused(403, "own_account");
    const { handle, disabled } = await person(t, input.principalId);
    // A disabled person is given nothing (§3: 「这个账号已停用，不能发放」); a take-back or a reversal still may correct their balance.
    if (disabled) throw new CommandRefused(409, "account_disabled");
    const before = (await lockAccount(t, input.principalId)).balanceMicro;
    const day = await chargeCeiling(t, ctx.role, micro, formatPoints);
    const entry = await applyManualLedger(t, input.principalId, micro, "grant", { auditId: await ctx.auditId() });
    const points = formatPoints(micro);
    const balance = formatPoints(entry.balanceMicro);
    return {
      result: { principalId: input.principalId, handle, points, balance, ledgerId: entry.ledgerId, day, message: grantReceipt({ points, handle, balance, operationId: ctx.operationId }) },
      targetIds: [`principal:${input.principalId}`, `ledger:${entry.ledgerId}`],
      fields: { ledgerId: entry.ledgerId, amountMicro: micro.toString(), balanceBeforeMicro: before.toString(), balanceAfterMicro: entry.balanceMicro.toString(), day },
    };
  },
};

export const accountTakeBack: Command<{ principalId: string; points: string }> = {
  name: "account.takeBack",
  permission: "points.takeBack",
  danger: "money",
  input: z.strictObject({ principalId: PRINCIPAL_ID, points: POINTS }),
  reasons: REASON_CATEGORIES,
  target: (input) => `principal:${input.principalId}`,
  audit: MONEY_AUDIT,
  async run(t, ctx, input) {
    const micro = positivePoints(input.points);
    await linkedAccount(t, ctx.operatorId);
    const { handle } = await person(t, input.principalId);
    const { balanceMicro: before, unreservedMicro } = await unreserved(t, ctx.config, input.principalId);
    if (micro > unreservedMicro) {
      const held = (before > 0n ? before : 0n) - unreservedMicro;
      throw new CommandRefused(409, "over_unreserved", { n: formatPoints(unreservedMicro), held: formatPoints(held) });
    }
    const entry = await applyManualLedger(t, input.principalId, -micro, "adjust", { auditId: await ctx.auditId() });
    const day = await utcToday(t);
    const points = formatPoints(micro);
    const balance = formatPoints(entry.balanceMicro);
    return {
      result: { principalId: input.principalId, handle, points, balance, ledgerId: entry.ledgerId, day, message: takeBackReceipt({ points, handle, balance, operationId: ctx.operationId }) },
      targetIds: [`principal:${input.principalId}`, `ledger:${entry.ledgerId}`],
      fields: { ledgerId: entry.ledgerId, amountMicro: (-micro).toString(), balanceBeforeMicro: before.toString(), balanceAfterMicro: entry.balanceMicro.toString(), day },
    };
  },
};

export const accountReverse: Command<{ principalId: string; entryId: string }> = {
  name: "account.reverse",
  permission: "points.reverse",
  danger: "money",
  input: z.strictObject({ principalId: PRINCIPAL_ID, entryId: ENTRY_ID }),
  reasons: REASON_CATEGORIES,
  target: (input) => `principal:${input.principalId}`,
  audit: { ...MONEY_AUDIT, reversesId: "id" },
  async run(t, ctx, input) {
    await linkedAccount(t, ctx.operatorId);
    const { handle } = await person(t, input.principalId);
    // The account first (the wallet's lock): a second reversal of the same entry waits here, then sees the first's row below.
    const { balanceMicro: before, unreservedMicro } = await unreserved(t, ctx.config, input.principalId);
    const { rows } = await t.query<{ owner_id: string; delta: string; reason: string; audit_id: string | null; reversed: boolean }>(
      `select l.owner_id, l.delta_micro::text as delta, l.reason, l.audit_id::text as audit_id,
              exists (select 1 from balance_ledger r where r.reverses_id = l.id) as reversed
         from balance_ledger l where l.id = $1::bigint`,
      [input.entryId],
    );
    const e = rows[0];
    if (!e || e.owner_id !== input.principalId) throw new CommandRefused(404, "not_found");
    if ((e.reason !== "grant" && e.reason !== "adjust") || e.audit_id === null) throw new CommandRefused(409, "not_reversible");
    if (e.reversed) throw new CommandRefused(409, "already_reversed");
    const delta = BigInt(e.delta);
    let moved: bigint;
    let day: string;
    let short: string | null = null;
    if (delta > 0n) {
      // A grant: what is left of it, within the unreserved balance; what was used, or is promised to a running reply, stays.
      const back = delta < unreservedMicro ? delta : unreservedMicro;
      // Nothing of it is left: used, or promised to a running reply. Not `over_unreserved`'s sentence (a running reply may be none).
      if (back <= 0n) throw new CommandRefused(409, "grant_spent");
      moved = -back;
      if (back < delta) short = formatPoints(delta - back);
      day = await utcToday(t);
    } else {
      // A take-back: given back whole — it issues points, so the role's ceiling is charged.
      moved = -delta;
      day = await chargeCeiling(t, ctx.role, moved, formatPoints);
    }
    const entry = await applyManualLedger(t, input.principalId, moved, "reverse", { auditId: await ctx.auditId(), reversesId: input.entryId });
    const points = formatPoints(moved < 0n ? -moved : moved);
    const balance = formatPoints(entry.balanceMicro);
    return {
      result: {
        principalId: input.principalId,
        handle,
        reversesId: input.entryId,
        points,
        balance,
        ledgerId: entry.ledgerId,
        day,
        message: reverseReceipt({ direction: moved < 0n ? "took" : "returned", points, short, handle, balance, operationId: ctx.operationId }),
      },
      targetIds: [`principal:${input.principalId}`, `ledger:${entry.ledgerId}`, `ledger:${input.entryId}`],
      fields: { ledgerId: entry.ledgerId, reversesId: input.entryId, amountMicro: moved.toString(), balanceBeforeMicro: before.toString(), balanceAfterMicro: entry.balanceMicro.toString(), day },
    };
  },
};

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

export const operatorLinkAccount: Command<{ principalId: string }> = {
  name: "operator.linkAccount",
  permission: "points.grant",
  danger: "normal",
  input: z.strictObject({ principalId: PRINCIPAL_ID }),
  reasons: REASON_CATEGORIES,
  target: (input) => `principal:${input.principalId}`,
  audit: {},
  async run(t, ctx, input) {
    const { rows: mine } = await t.query<{ confirmed: boolean }>("select link_confirmed_at is not null as confirmed from operators where id = $1 for update", [ctx.operatorId]);
    if (mine[0]?.confirmed) throw new CommandRefused(409, "already_linked");
    const { handle } = await person(t, input.principalId);
    const { rows } = await t.query<{ email: string; verified: boolean }>(
      `select u.email, u."emailVerified" as verified from principals p join public."user" u on u.id = p.auth_user_id where p.id = $1`,
      [input.principalId],
    );
    const address = rows[0];
    if (!address || !address.verified) throw new CommandRefused(409, "no_verified_address");
    const token = randomBytes(32).toString("base64url");
    const { rows: made } = await t.query<{ expires_at: Date }>(
      `insert into operator_link_requests (operator_id, principal_id, token_hash, expires_at) values ($1, $2, $3, now() + make_interval(secs => $4))
       on conflict (operator_id) do update set principal_id = excluded.principal_id, token_hash = excluded.token_hash, expires_at = excluded.expires_at
       returning expires_at`,
      [ctx.operatorId, input.principalId, sha256(token), RESET_PASSWORD_TTL_SECONDS],
    );
    const origin = ctx.config.admin?.origin;
    if (origin === undefined) throw new Error("the back office's commands run only with ADMIN_ORIGIN");
    const mail = operatorLinkMail(`${origin}${LINK_PATH}?token=${encodeURIComponent(token)}`, handle);
    // Kind `operator_setup`: a one-time link of an operator's setup, living as long as a reset link (the mail's own expiry).
    await sendMail(t, "operator_setup", address.email, mail.subject, mail.body, ctx.mailPolicy);
    const { rows: queued } = await t.query<{ status: string }>(
      "select status from mail_outbox where lower(recipient) = lower($1) and kind = 'operator_setup' order by id desc limit 1",
      [address.email],
    );
    // The link is the only way to confirm: refused, with nothing kept, when its mail cannot be queued for delivery (the hourly cap).
    if (queued[0]?.status !== "queued") throw new CommandRefused(429, "link_mail_not_queued");
    return {
      result: { principalId: input.principalId, handle, expiresAt: made[0]!.expires_at.toISOString(), message: linkRequestReceipt({ handle, hours: RESET_PASSWORD_TTL_SECONDS / 3600 }) },
      targetIds: [`principal:${input.principalId}`],
      fields: {},
    };
  },
};

export const operatorConfirmLink: Command<{ token: string }> = {
  name: "operator.confirmLink",
  permission: "points.grant",
  danger: "normal",
  input: z.strictObject({ token: z.string().min(16).max(128) }),
  reasons: REASON_CATEGORIES,
  target: () => null,
  audit: {},
  async run(t, ctx: CommandContext, input) {
    // The token AND the operator who asked: a link opened in another operator's browser (or by whoever got the mail) confirms nothing.
    const { rows } = await t.query<{ principal_id: string }>(
      "delete from operator_link_requests where operator_id = $1 and token_hash = $2 and expires_at > now() returning principal_id",
      [ctx.operatorId, sha256(input.token)],
    );
    const principalId = rows[0]?.principal_id;
    if (principalId === undefined) throw new CommandRefused(409, "link_invalid");
    const { handle } = await person(t, principalId);
    const linked = await t.query(
      "update operators set linked_principal_id = $2, link_confirmed_at = now() where id = $1 and link_confirmed_at is null",
      [ctx.operatorId, principalId],
    );
    if ((linked.rowCount ?? 0) !== 1) throw new CommandRefused(409, "already_linked");
    return {
      result: { principalId, handle, message: linkConfirmedReceipt(handle) },
      targetIds: [`principal:${principalId}`],
      fields: {},
    };
  },
};
