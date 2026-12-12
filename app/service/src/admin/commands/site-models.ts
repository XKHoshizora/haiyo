import { z } from "zod";
import type { SiteModel } from "../../config.ts";
import type { Tx } from "../../db.ts";
import {
  changesBetween,
  deployedOf,
  fieldsOf,
  holdShapeOf,
  lockSetting,
  overrideSchema,
  pricesFit,
  SITE_MODEL_OVERRIDES,
  siteModelRef,
  withEntry,
  withOverrides,
  writeOverride,
  type SiteModelFields,
  type SiteModelOverride,
} from "../../site-models.ts";
import { canonical, REASON_CATEGORIES } from "../audit.ts";
import { CommandRefused, type Command, type CommandContext } from "../registry.ts";

/**
 * 站点模型 (docs/design/2026-12-10-admin-site-models-and-prices.md, revision 2): the back office changes four things about a model the
 * deployment already has — its name, 免费/付费, its two prices, 上架/下架 — never its route (src/site-models.ts). Two commands, the
 * owner's alone (`site.models`), with a fresh factor proof (`money`: they change what people pay), on the dispatcher's transaction:
 * - `siteModel.set {id, expected, fields}`: `fields` written over the model's entry;
 * - `siteModel.clear {id, expected}`: the model's entry removed (恢复: the deployment's values from now on; what was charged stays).
 * A set that changes a price is refused `site_model_price_too_large` unless the two prices in effect after it fit the largest hold the
 * model can produce (src/site-models.ts `pricesFit`, which the page's dialog mirrors).
 * `expected` is the model's entry as the page opened it (null: none). Under the ONE lock on the setting's name (taken also while it has
 * no row: two first saves wait for each other), the committed entry is read; one that is not `expected` any more — another tab, another
 * operator — refuses `site_model_changed` (「别人刚改过，请重新打开」) and changes nothing. Only that model's entry changes: restoring A
 * leaves B's. After the commit the running app's list is rebuilt from what is committed (`CommandServices.siteModels`).
 *
 * The audit row names the model by `siteModelRef` (an id such as `vendor/model` is no audit token) and counts the fields whose value in
 * effect changed; the receipt bound to it holds the id and each changed field before → after, prices included.
 */

/** A model's id as the deployment's (config.ts `siteModelSchema`); whether the deployment has it is `deployedModel`'s. */
const id = z.string().min(1).max(64);

/** The deployment's own entry of `modelId`, or the refusal: the commands change only a model the deployment has. */
function deployedModel(ctx: CommandContext, modelId: string): SiteModel {
  const found = deployedOf(ctx.config.siteModels).find((m) => m.id === modelId);
  if (!found) throw new CommandRefused(400, "site_model_unknown");
  return found;
}

/** The values in effect of the deployment's `model` with `entry` applied (null: none). */
const effective = (model: SiteModel, entry: SiteModelOverride | null): SiteModelFields => fieldsOf(withOverrides([model], withEntry({}, model.id, entry))[0]!);

/** Under the setting's lock, the committed entry for `modelId`, held to what the page opened (see the head). */
async function committed(t: Tx, modelId: string, expected: SiteModelOverride | null): Promise<SiteModelOverride | null> {
  await lockSetting(t, SITE_MODEL_OVERRIDES);
  // The page can fall back to the deployment for an entry this build does not understand. A writer cannot:
  // the owner's next edit would silently replace the saved prices, or a clear would succeed without clearing.
  // Read just this id after taking the lock, distinguishing even a stored JSON null from an absent key.
  const { rows } = await t.query<{ object: boolean; present: boolean; entry: unknown }>(
    "select jsonb_typeof(value) = 'object' as object, value ? $2::text as present, value -> $2::text as entry from site_settings where name = $1",
    [SITE_MODEL_OVERRIDES, modelId],
  );
  const row = rows[0];
  const parsed = row?.present ? overrideSchema.safeParse(row.entry) : null;
  if ((row && !row.object) || (parsed && !parsed.success)) throw new CommandRefused(409, "site_model_changed");
  const entry = parsed?.data ?? null;
  if (canonical(entry) !== canonical(expected)) throw new CommandRefused(409, "site_model_changed");
  return entry;
}

/** After the commit: the running app's list rebuilt from what is committed. */
const publishAfter = (ctx: CommandContext): void =>
  ctx.afterCommit(async () => {
    await ctx.services?.siteModels?.publish();
  });

export const siteModelSet: Command<{ id: string; expected: SiteModelOverride | null; fields: SiteModelOverride }> = {
  name: "siteModel.set",
  permission: "site.models",
  danger: "money",
  input: z.strictObject({ id, expected: overrideSchema.nullable(), fields: overrideSchema }),
  reasons: REASON_CATEGORIES,
  target: (input) => siteModelRef(input.id),
  audit: { changed: "int" },
  async run(t, ctx, input) {
    const model = deployedModel(ctx, input.id);
    const entry = await committed(t, input.id, input.expected);
    const next: SiteModelOverride = { ...(entry ?? {}), ...input.fields };
    const after = effective(model, next);
    // A price set: the two in effect after it must fit what admission holds for this model (`pricesFit`), or every reply on it would stop.
    const pricing = input.fields.inputMicroPerToken !== undefined || input.fields.outputMicroPerToken !== undefined;
    if (pricing && !pricesFit(holdShapeOf(model), after)) throw new CommandRefused(400, "site_model_price_too_large");
    const changes = changesBetween(effective(model, entry), after);
    await writeOverride(t, input.id, next, await ctx.auditId());
    publishAfter(ctx);
    const ref = siteModelRef(input.id);
    return { result: { id: input.id, ref, changes, entry: next }, targetIds: [ref], fields: { changed: changes.length } };
  },
};

export const siteModelClear: Command<{ id: string; expected: SiteModelOverride | null }> = {
  name: "siteModel.clear",
  permission: "site.models",
  danger: "money",
  input: z.strictObject({ id, expected: overrideSchema.nullable() }),
  reasons: REASON_CATEGORIES,
  target: (input) => siteModelRef(input.id),
  audit: { changed: "int" },
  async run(t, ctx, input) {
    const model = deployedModel(ctx, input.id);
    const entry = await committed(t, input.id, input.expected);
    const changes = changesBetween(effective(model, entry), effective(model, null));
    if (entry !== null) {
      await writeOverride(t, input.id, null, await ctx.auditId());
      publishAfter(ctx);
    }
    const ref = siteModelRef(input.id);
    return { result: { id: input.id, ref, changes, hadEntry: entry !== null }, targetIds: [ref], fields: { changed: changes.length } };
  },
};
