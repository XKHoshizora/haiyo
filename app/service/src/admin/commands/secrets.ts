import { z } from "zod";
import { checkPushPair, PUSH_SLOT, pushFieldsOf, pushPairValue } from "../../push/credential.ts";
import { clearSiteKey, isSiteKeySlot, siteKeyUses, storeSiteKey, useVariableKey } from "../../site-keys.ts";
import { REASON_CATEGORIES } from "../audit.ts";
import { CommandRefused, type Command, type CommandContext } from "../registry.ts";

/**
 * 外部服务 (docs/design/2026-12-09-admin-external-services.md, with its revisions 2 to 5): the site's keys for outside services, kept
 * in the back office — each for ONE use (a slot, by its stable id: `chat_models:<variable>`, `judge:<host>`, `image`, `image_edit`,
 * `web_search`, `mail`, `push`; src/site-key-slots.ts). Three commands, the owner's alone (`site.secrets`), all on the dispatcher's transaction:
 * - `secret.set {slot, value}` stores the key of that use (`site_secrets`, sealed for the slot) — for `push`, `value` is the pair as one
 *   JSON object `{"keyId","p8"}` (revision 5, src/push/credential.ts), checked as start-up checks the variables and refused, saying
 *   which of the two is wrong (`push_pair_refused`, `wrong`: `key_id` | `p8` | `both`), when it fails; the last four kept are the key
 *   id's;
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
const KEY_SHAPE = /^[\x21-\x7e]{8,1000}$/;
/** The longest value taken: push's pair (a `.p8` is some 250 characters; its JSON with the id, a few hundred). */
const VALUE_MAX = 10_000;
/**
 * `{slot, value}`: a key (`KEY_SHAPE`, trimmed) for every slot but `push`, whose value is the JSON object `{"keyId","p8"}` of two
 * strings (whether each is right is `run`'s, which says which is not).
 */
const setInput = z
  .strictObject({ slot, value: z.string().max(VALUE_MAX) })
  .transform((v) => (v.slot === PUSH_SLOT ? v : { slot: v.slot, value: v.value.trim() }))
  .refine((v) => (v.slot === PUSH_SLOT ? pushFieldsOf(v.value) !== null : KEY_SHAPE.test(v.value)));

/** The deployment variable `s` falls back to in `ctx`'s configuration, where there is no lookup to ask (a dispatcher driven alone). */
const variableOf = (ctx: CommandContext, s: string): string | null => {
  const use = siteKeyUses(ctx.config).find((u) => u.slot === s);
  return use ? useVariableKey(use, process.env, ctx.config.apple) : null;
};

/** Refuses a slot that may not be kept or tested: one the running configuration does not have. */
function mustBeAllowed(ctx: CommandContext, s: string): void {
  const keys = ctx.services?.siteKeys;
  const allowed = keys ? keys.allowed(s) : siteKeyUses(ctx.config).some((u) => u.slot === s);
  if (!allowed) throw new CommandRefused(400, "secret_slot_refused");
}

const slotOnly = (input: Record<string, unknown>): Record<string, unknown> => ({ slot: input.slot });

/**
 * What is stored for `slot`: the value and the last four characters to keep. Push's pair is checked first (revision 5 §2): refused,
 * naming which of the two is wrong and nothing of either, when it fails; kept as `pushPairValue` makes it, its id's last four shown.
 */
function toStore(slot: string, value: string): { value: string; last4?: string | null } {
  if (slot !== PUSH_SLOT) return { value };
  const fields = pushFieldsOf(value);
  const checked = checkPushPair(String(fields?.keyId ?? ""), String(fields?.p8 ?? ""));
  if ("wrong" in checked) throw new CommandRefused(400, "push_pair_refused", { wrong: checked.wrong });
  return { value: pushPairValue(checked.pair), last4: checked.pair.keyId.slice(-4) };
}

export const secretSet: Command<{ slot: string; value: string }> = {
  name: "secret.set",
  permission: "site.secrets",
  danger: "site-key",
  input: setInput,
  reasons: REASON_CATEGORIES,
  target: (input) => input.slot,
  digest: slotOnly,
  audit: { slot: "id" },
  async run(t, ctx, input) {
    mustBeAllowed(ctx, input.slot);
    const kept = toStore(input.slot, input.value);
    const row = await storeSiteKey(t, ctx.config.providerKeySecret, { slot: input.slot, ...kept, auditId: await ctx.auditId() });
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
