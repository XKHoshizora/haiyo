import { z } from "zod";
import { clearSiteKey, isSiteKeySlot, siteKeyUses, storeSiteKey, variableSiteKey } from "../../site-keys.ts";
import { REASON_CATEGORIES } from "../audit.ts";
import { CommandRefused, type Command, type CommandContext } from "../registry.ts";

/**
 * 外部服务 (docs/design/2026-12-09-admin-external-services.md, with its revisions 2 and 3): the site's keys for outside services, kept
 * in the back office — each for ONE use (a slot, by its stable id: `chat_models:<variable>`, `judge:<host>`, `image`, `image_edit`,
 * `web_search`; src/site-key-slots.ts). Three commands, the owner's alone (`site.secrets`), all on the dispatcher's transaction:
 * - `secret.set {slot, value}` stores the key of that use (`site_secrets`, sealed for the slot);
 * - `secret.clear {slot}` removes the stored one — the deployment variable that use's configuration names, if set, is used again at once;
 * - `secret.test {slot}` makes one cheap call for that use with the key as it would be called now and says works / refused /
 *   unreachable. It stores nothing (it leaves an audit row, as every command does).
 * Set and clear change what the site calls an outside service with: they need a fresh factor proof (`site-key`).
 *
 * THE VALUE is in the request alone. It is never in the receipt (slot, source, last four characters of a key of 12 or more, time), the
 * audit row (the slot only), a log line or an error (a refusal is a fixed code; nothing here throws with it), and no stored fingerprint
 * covers it (`digest`: the operation's and the proof's hash the slot alone) — so the same operation id with the same slot is the same
 * operation whatever was typed, and its stored receipt is what a retry gets.
 *
 * The slots accepted are exactly those the running configuration has: nothing free-form — an id is the page's to send back as it
 * was listed, opaque to it.
 */

/** A use's slot, by its shape; whether the configuration has it is `mustBeAllowed`'s. */
const slot = z.string().refine(isSiteKeySlot);
/** A key as a person's own is taken (providers/routes.ts): printable ASCII without spaces, 8 to 1000 characters, the white space around it dropped. */
const value = z
  .string()
  .trim()
  .regex(/^[\x21-\x7e]{8,1000}$/);

/** The deployment variable `s` falls back to in `ctx`'s configuration, where there is no lookup to ask (a dispatcher driven alone). */
const variableOf = (ctx: CommandContext, s: string): string | null => {
  const use = siteKeyUses(ctx.config).find((u) => u.slot === s);
  return use ? variableSiteKey(use.variable) : null;
};

/** Refuses a slot that may not be kept or tested: one the running configuration does not have. */
function mustBeAllowed(ctx: CommandContext, s: string): void {
  const keys = ctx.services?.siteKeys;
  const allowed = keys ? keys.allowed(s) : siteKeyUses(ctx.config).some((u) => u.slot === s);
  if (!allowed) throw new CommandRefused(400, "secret_slot_refused");
}

const slotOnly = (input: Record<string, unknown>): Record<string, unknown> => ({ slot: input.slot });

export const secretSet: Command<{ slot: string; value: string }> = {
  name: "secret.set",
  permission: "site.secrets",
  danger: "site-key",
  input: z.strictObject({ slot, value }),
  reasons: REASON_CATEGORIES,
  target: (input) => input.slot,
  digest: slotOnly,
  audit: { slot: "id" },
  async run(t, ctx, input) {
    mustBeAllowed(ctx, input.slot);
    const row = await storeSiteKey(t, ctx.config.providerKeySecret, { slot: input.slot, value: input.value, auditId: await ctx.auditId() });
    // Live for the next call once committed (one replica: this process's hold is the only one).
    ctx.afterCommit(async () => {
      ctx.services?.siteKeys?.stored(row);
      await ctx.services?.siteKeys?.settle();
    });
    return {
      result: { slot: input.slot, source: "table", last4: row.last4, updatedAt: row.updatedAt.toISOString() },
      targetIds: [],
      fields: { slot: input.slot },
    };
  },
};

export const secretClear: Command<{ slot: string }> = {
  name: "secret.clear",
  permission: "site.secrets",
  danger: "site-key",
  input: z.strictObject({ slot }),
  reasons: REASON_CATEGORIES,
  target: (input) => input.slot,
  audit: { slot: "id", wasSet: "bool" },
  async run(t, ctx, input) {
    mustBeAllowed(ctx, input.slot);
    const wasSet = await clearSiteKey(t, input.slot);
    const keys = ctx.services?.siteKeys;
    ctx.afterCommit(async () => {
      keys?.cleared(input.slot);
      await keys?.settle();
    });
    // What answers from now on: the deployment variable this use's configuration names (live at once), or nothing.
    const source = (keys ? keys.variableSet(input.slot) : variableOf(ctx, input.slot) !== null) ? "variable" : "none";
    return {
      result: { slot: input.slot, wasSet, source, last4: null, updatedAt: null },
      targetIds: [],
      fields: { slot: input.slot, wasSet },
    };
  },
};

export const secretTest: Command<{ slot: string }> = {
  name: "secret.test",
  permission: "site.secrets",
  danger: "normal",
  input: z.strictObject({ slot }),
  reasons: REASON_CATEGORIES,
  target: (input) => input.slot,
  audit: { slot: "id" },
  async run(_t, ctx, input) {
    mustBeAllowed(ctx, input.slot);
    const test = ctx.services?.testSiteKey;
    // One word for that one use: nothing an upstream said, and never the key.
    const outcome = test ? await test(input.slot) : ("cannot_test" as const);
    const source = ctx.services?.siteKeys?.siteKeyState(input.slot).source ?? (variableOf(ctx, input.slot) !== null ? "variable" : "none");
    return {
      result: { slot: input.slot, source, outcome },
      targetIds: [],
      fields: { slot: input.slot },
    };
  },
};
