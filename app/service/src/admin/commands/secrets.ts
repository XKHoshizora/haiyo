import { z } from "zod";
import { clearSiteKey, isServiceSecret, siteKeyUses, SITE_KEY_NAME_MAX, storeSiteKey, variableSiteKey } from "../../site-keys.ts";
import { REASON_CATEGORIES } from "../audit.ts";
import { CommandRefused, type Command, type CommandContext } from "../registry.ts";

/**
 * 外部服务 (docs/design/2026-12-09-admin-external-services.md, with its revision 2): the site's keys for outside services, kept in the
 * back office. Three commands, the owner's alone (`site.secrets`), all on the dispatcher's transaction:
 * - `secret.set {name, value}` stores the key under the name the configuration uses for it (`site_secrets`, sealed);
 * - `secret.clear {name}` removes the stored one — the deployment variable of that name, if any, is used again at once;
 * - `secret.test {name}` makes one cheap call with the key as it would be used now and says works / refused / unreachable. It stores
 *   nothing (it leaves an audit row, as every command does).
 * Set and clear change what the whole site calls an outside service with: they need a fresh factor proof (`site-key`).
 *
 * THE VALUE is in the request alone. It is never in the receipt (name, source, last four characters of a key of 12 or more, time), the
 * audit row (the name only: a token of letters, digits and `_`, at most 64), a log line or an error (a refusal is a fixed code; nothing
 * here throws with it), and no stored fingerprint covers it (`digest`: the operation's and the proof's hash the name alone) — so the
 * same operation id with the same name is the same operation whatever was typed, and its stored receipt is what a retry gets.
 *
 * The names accepted are exactly those the running configuration refers to, minus the service's own secrets: nothing free-form.
 */

/** A key's name: a variable's, at most 64 characters (config.ts `keyVariable`; the table's check). */
const name = z
  .string()
  .regex(/^[A-Za-z_][A-Za-z0-9_]*$/)
  .max(SITE_KEY_NAME_MAX);
/** A key as a person's own is taken (providers/routes.ts): printable ASCII without spaces, 8 to 1000 characters, the white space around it dropped. */
const value = z
  .string()
  .trim()
  .regex(/^[\x21-\x7e]{8,1000}$/);

/** Refuses a name that may not be kept or tested: one of the service's own secrets, or one the running configuration does not use. */
function mustBeAllowed(ctx: CommandContext, n: string): void {
  const keys = ctx.services?.siteKeys;
  const allowed = keys ? keys.allowed(n) : !isServiceSecret(n) && siteKeyUses(ctx.config).some((u) => u.name === n);
  if (!allowed) throw new CommandRefused(400, "secret_name_refused");
}

const nameOnly = (input: Record<string, unknown>): Record<string, unknown> => ({ name: input.name });

export const secretSet: Command<{ name: string; value: string }> = {
  name: "secret.set",
  permission: "site.secrets",
  danger: "site-key",
  input: z.strictObject({ name, value }),
  reasons: REASON_CATEGORIES,
  target: (input) => input.name,
  digest: nameOnly,
  audit: { name: "id" },
  async run(t, ctx, input) {
    mustBeAllowed(ctx, input.name);
    const row = await storeSiteKey(t, ctx.config.providerKeySecret, { name: input.name, value: input.value, auditId: await ctx.auditId() });
    // Live for the next call once committed (one replica: this process's hold is the only one).
    ctx.afterCommit(async () => {
      ctx.services?.siteKeys?.stored(row);
      await ctx.services?.siteKeys?.settle();
    });
    return {
      result: { name: input.name, source: "table", last4: row.last4, updatedAt: row.updatedAt.toISOString() },
      targetIds: [],
      fields: { name: input.name },
    };
  },
};

export const secretClear: Command<{ name: string }> = {
  name: "secret.clear",
  permission: "site.secrets",
  danger: "site-key",
  input: z.strictObject({ name }),
  reasons: REASON_CATEGORIES,
  target: (input) => input.name,
  audit: { name: "id", wasSet: "bool" },
  async run(t, ctx, input) {
    mustBeAllowed(ctx, input.name);
    const wasSet = await clearSiteKey(t, input.name);
    const keys = ctx.services?.siteKeys;
    ctx.afterCommit(async () => {
      keys?.cleared(input.name);
      await keys?.settle();
    });
    // What answers from now on: the deployment variable of that name (live at once), or nothing.
    const source = (keys ? keys.variableSet(input.name) : variableSiteKey(input.name) !== null) ? "variable" : "none";
    return {
      result: { name: input.name, wasSet, source, last4: null, updatedAt: null },
      targetIds: [],
      fields: { name: input.name, wasSet },
    };
  },
};

export const secretTest: Command<{ name: string }> = {
  name: "secret.test",
  permission: "site.secrets",
  danger: "normal",
  input: z.strictObject({ name }),
  reasons: REASON_CATEGORIES,
  target: (input) => input.name,
  audit: { name: "id" },
  async run(_t, ctx, input) {
    mustBeAllowed(ctx, input.name);
    const test = ctx.services?.testSiteKey;
    // Words only: nothing an upstream said, and never the key.
    const checks = test ? await test(input.name) : siteKeyUses(ctx.config).filter((u) => u.name === input.name).map((u) => ({ purpose: u.purpose, outcome: "cannot_test" as const }));
    const source = ctx.services?.siteKeys?.siteKeyState(input.name).source ?? (variableSiteKey(input.name) !== null ? "variable" : "none");
    return {
      result: { name: input.name, source, checks },
      targetIds: [],
      fields: { name: input.name },
    };
  },
};
