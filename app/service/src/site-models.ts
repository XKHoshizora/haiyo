import { createHash } from "node:crypto";
import { z } from "zod";
import type { Config, ReasoningLevel, SiteModel } from "./config.ts";
import type { Queryable } from "./db.ts";
import { TOOL_PREAMBLE_TOKENS } from "./metering/tokens.ts";

/**
 * 站点模型 (docs/design/2026-12-10-admin-site-models-and-prices.md, revision 2): the list of models the site uses is the deployment's
 * `SITE_MODELS` — the models and their ROUTES (address, upstream name, key variable, protocol, limits), which only the deployment changes
 * — with the back office's changes applied per model id: its name (`label`), 免费/付费 (`tier`), its two prices (micro-points per token,
 * which is points per million tokens) and whether it is on the shelf (上架/下架). A model with no entry is exactly the deployment's; a
 * model added to the deployment later simply appears; an entry for an id the deployment no longer has changes nothing.
 *
 * Kept in ONE row of `site_settings` (migration 124), `name = 'site_model_overrides'`: a JSON object from a model's id to its entry.
 * Written only by the two commands of the back office (src/admin/commands/site-models.ts), under one lock on the setting's name.
 *
 * ONE loader (`loadSiteModels`) for the service at start, for the commands' publish step after their commit and for the operator's
 * `models:list`. The running app's list is `config.siteModels` on its one shared configuration (one replica, as `site_secrets` relies
 * on): `publishSiteModels` replaces it with the list rebuilt from what is COMMITTED, never from a command's own copy, one rebuild after
 * another — so the last one asked for has read every commit before it.
 *
 * Each entry of the published list that the back office changed carries the deployment's own (`SiteModel.deployed`), so the list always
 * knows the deployment's values to rebuild from; one taken off the shelf carries `offShelf`. 下架 hides, it does not remove: only what is
 * offered for a NEW choice leaves it out (`GET /api/models`, agents/store.ts `assertModelChoice`); everything else — resolving a model to
 * call, the queue, settlement, labels — reads the whole list.
 */

/** The declared name of the setting. */
export const SITE_MODEL_OVERRIDES = "site_model_overrides";

/** What the back office may change about a model the deployment has: these, nothing of its route. */
export const OVERRIDE_FIELDS = ["label", "tier", "inputMicroPerToken", "outputMicroPerToken", "shelf"] as const;
export type OverrideField = (typeof OVERRIDE_FIELDS)[number];

/** A model's values the back office shows and may change, as they are in effect. */
export interface SiteModelFields {
  label: string;
  tier: "free" | "paid";
  inputMicroPerToken: number;
  outputMicroPerToken: number;
  shelf: "on" | "off";
}

/** One model's entry: the fields changed for it (at least one). */
export type SiteModelOverride = Partial<SiteModelFields>;
/** Model id → its entry. */
export type SiteModelOverrides = Readonly<Record<string, SiteModelOverride>>;

/** A unit price: a whole number of micro-points per token, 0 or more, that a JS number holds exactly (as admission and settlement use it). */
export const isPrice = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const price = z.number().refine(isPrice, "a whole number of micro-points per token, 0 or more");

/** PostgreSQL's `bigint` at its largest: what a hold (`agent_runs.hold_micro`) is stored as. */
export const BIGINT_MAX = 2n ** 63n - 1n;

/**
 * What the largest hold of a model is made of (its route's numbers: the back office changes none of them), in tokens: one call's input at
 * its most — its text, at most what its context leaves beside its output limit, and its images and PDFs, which fit in that same room: so
 * under twice its context; and what providers add around tool definitions — and its whole output limit; two such calls for a model whose replies may be offered tools (a
 * reply on the free allowance keeps room for its last call beside its first, metering/admit.ts; a tool round's next call is held beside
 * what the one before may cost, agents/port-impl.ts `extend`). The page's dialog is given these numbers per model and checks the same.
 */
export interface HoldShape {
  inputTokens: number;
  outputTokens: number;
  calls: 1 | 2;
}
export const holdShapeOf = (m: Pick<SiteModel, "contextTokens" | "maxOutputTokens" | "tools">): HoldShape => ({
  inputTokens: 2 * m.contextTokens + TOOL_PREAMBLE_TOKENS,
  outputTokens: m.maxOutputTokens,
  calls: m.tools ? 2 : 1,
});

/**
 * THE check of a model's two prices (`siteModel.set`'s; the page's dialog says the same, app/admin/src/screens/SiteModels.jsx
 * `pricesFit`): each a price (`isPrice`), and the largest hold they produce for that model (`holdShapeOf`) within `BIGINT_MAX` — a
 * price past it would stop every reply on the model at admission.
 */
export function pricesFit(shape: HoldShape, prices: Pick<SiteModelFields, "inputMicroPerToken" | "outputMicroPerToken">): boolean {
  if (!isPrice(prices.inputMicroPerToken) || !isPrice(prices.outputMicroPerToken)) return false;
  const one = BigInt(shape.inputTokens) * BigInt(prices.inputMicroPerToken) + BigInt(shape.outputTokens) * BigInt(prices.outputMicroPerToken);
  return BigInt(shape.calls) * one <= BIGINT_MAX;
}

/**
 * One entry, each field as the deployment's own checks take it (config.ts `siteModelSchema`): a name of 1 to 100 characters (the white
 * space around it dropped), the tier, the two prices, the shelf. Strict, and never empty.
 */
export const overrideSchema = z
  .strictObject({
    label: z.string().trim().min(1).max(100).optional(),
    tier: z.enum(["free", "paid"]).optional(),
    inputMicroPerToken: price.optional(),
    outputMicroPerToken: price.optional(),
    shelf: z.enum(["on", "off"]).optional(),
  })
  .refine((o) => Object.values(o).some((v) => v !== undefined), "at least one field");

type Log = { warn(details: Record<string, unknown>, msg: string): void };

/** The entry of `id` in `overrides`, or null (own properties only: an id is any text the deployment chose). */
export const entryOf = (overrides: SiteModelOverrides, id: string): SiteModelOverride | null => (Object.hasOwn(overrides, id) ? overrides[id]! : null);

/** `overrides` with the entry of `id` replaced by `entry` (null: removed). Never assigns by a key, so no id can reach a prototype. */
export function withEntry(overrides: SiteModelOverrides, id: string, entry: SiteModelOverride | null): SiteModelOverrides {
  const rest = Object.entries(overrides).filter(([k]) => k !== id);
  return Object.fromEntries(entry === null ? rest : [...rest, [id, entry]]);
}

/**
 * The stored value as entries: each one the schema takes, by its id. An entry it does not take (a later code change, a hand edit) is
 * left out — that model is the deployment's — and one line says which.
 */
export function parseOverrides(value: unknown, log?: Log): SiteModelOverrides {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    log?.warn({ metric: "site_model_overrides_unreadable" }, "站点模型: the stored changes are not an object; the deployment's models are used as they are");
    return {};
  }
  const kept: Array<[string, SiteModelOverride]> = [];
  for (const [id, entry] of Object.entries(value)) {
    const parsed = overrideSchema.safeParse(entry);
    if (parsed.success) kept.push([id, Object.fromEntries(Object.entries(parsed.data).filter(([, v]) => v !== undefined)) as SiteModelOverride]);
    else log?.warn({ metric: "site_model_override_unreadable", model: id }, "站点模型: a model's stored changes are not readable; it is the deployment's as it is");
  }
  return Object.fromEntries(kept);
}

/** The deployment's own list, from a list as published (an entry the back office changed carries the deployment's). */
export const deployedOf = (list: readonly SiteModel[]): SiteModel[] => list.map((m) => m.deployed ?? m);

/** The deployment's list with `overrides` applied per model id (see the head). */
export function withOverrides(deployed: readonly SiteModel[], overrides: SiteModelOverrides): SiteModel[] {
  return deployed.map((d) => {
    const entry = entryOf(overrides, d.id);
    if (entry === null) return d;
    const { shelf, ...fields } = entry;
    const { offShelf: _offShelf, deployed: _deployed, ...own } = d;
    return { ...own, ...fields, ...(shelf === "off" ? { offShelf: true as const } : {}), deployed: d };
  });
}

/** A model's values as they are in effect. */
export const fieldsOf = (m: SiteModel): SiteModelFields => ({
  label: m.label,
  tier: m.tier,
  inputMicroPerToken: m.inputMicroPerToken,
  outputMicroPerToken: m.outputMicroPerToken,
  shelf: m.offShelf === true ? "off" : "on",
});

/** Whether `m` is offered for a new choice (上架). */
export const onShelf = (m: SiteModel): boolean => m.offShelf !== true;

/** One changed field, before → after. */
export interface FieldChange {
  field: OverrideField;
  before: string | number;
  after: string | number;
}

/** The fields whose value in effect differs between `before` and `after`, in the fields' order. */
export function changesBetween(before: SiteModelFields, after: SiteModelFields): FieldChange[] {
  return OVERRIDE_FIELDS.filter((f) => before[f] !== after[f]).map((field) => ({ field, before: before[field], after: after[field] }));
}

/** The stored entries; none when there is no row, or no table yet (a schema from before migration 124). */
export async function readOverrides(q: Queryable, log?: Log): Promise<SiteModelOverrides> {
  try {
    const { rows } = await q.query<{ value: unknown }>("select value from site_settings where name = $1", [SITE_MODEL_OVERRIDES]);
    return rows[0] === undefined ? {} : parseOverrides(rows[0].value, log);
  } catch (err) {
    if ((err as { code?: string }).code === "42P01") return {};
    throw err;
  }
}

/** Reusing a site's id for a different model, even at the same address, must not make that
 * model start thinking. Keep the whole route in the identity, as for a provider's saved model. */
const effortRoute = (m: Pick<SiteModel, "id" | "protocol" | "baseUrl" | "model">) =>
  createHash("sha256").update(JSON.stringify([m.id, m.protocol, m.baseUrl, m.model])).digest("hex");

export async function markSiteEffortRefused(
  q: Queryable,
  config: Pick<Config, "siteModels">,
  call: Pick<SiteModel, "protocol" | "baseUrl" | "model"> & { upstreamId?: string; reasoning: ReasoningLevel },
): Promise<void> {
  const site = config.siteModels.find((m) => `site:${m.id}` === call.upstreamId);
  if (!site || site.protocol !== call.protocol || site.baseUrl !== call.baseUrl || site.model !== call.model) return;
  await q.query("insert into site_effort_refusals (route, effort) values ($1, $2) on conflict do nothing", [effortRoute(site), call.reasoning]);
  await publishSiteModels(q, config);
}

/** THE loader: the list the site uses, from the deployment's `deployed` and what is stored, with the entries it applied. */
export async function loadSiteModels(q: Queryable, deployed: readonly SiteModel[], log?: Log): Promise<{ models: SiteModel[]; overrides: SiteModelOverrides }> {
  const overrides = await readOverrides(q, log);
  const models = withOverrides(deployed, overrides);
  if (models.length === 0) return { models, overrides };
  try {
    const { rows } = await q.query<{ route: string; effort: ReasoningLevel }>("select route, effort from site_effort_refusals where route = any($1::text[])", [models.map(effortRoute)]);
    for (const [i, model] of models.entries()) {
      const route = effortRoute(model);
      const refusedEfforts = rows.filter((row) => row.route === route).map((row) => row.effort);
      if (refusedEfforts.length) models[i] = { ...model, refusedEfforts, deployed: deployed[i]! };
    }
  } catch (err) {
    // The same pre-migration reads as readOverrides above.
    if ((err as { code?: string }).code !== "42P01") throw err;
  }
  return { models, overrides };
}

/** Each configuration's rebuild in progress: the next one waits for it. */
const rebuilding = new WeakMap<object, Promise<unknown>>();

/**
 * Rebuilds `config.siteModels` from what is committed (`loadSiteModels` over the deployment's own list) and returns the entries applied:
 * at start, after a command's commit, at the page's read. One after another per configuration, so a rebuild that began before a commit
 * never lands after the one that read it.
 */
export function publishSiteModels(q: Queryable, config: Pick<Config, "siteModels">, log?: Log): Promise<SiteModelOverrides> {
  const before = rebuilding.get(config) ?? Promise.resolve();
  const next = before
    .catch(() => {})
    .then(async () => {
      const { models, overrides } = await loadSiteModels(q, deployedOf(config.siteModels), log);
      config.siteModels = models;
      return overrides;
    });
  rebuilding.set(config, next);
  return next;
}

/**
 * The one lock the writers of a setting take (in the command's transaction, until it ends), keyed on the setting's NAME: it holds also
 * while the setting has no row yet, so two first saves are made one after the other.
 */
export async function lockSetting(q: Queryable, name: string): Promise<void> {
  await q.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`site_settings:${name}`]);
}

/**
 * Under the setting's lock, change just this id in the stored object. The list we can read omits entries a newer build may have
 * written: writing it back would silently clear another model's prices. Even a clear drops the row only with its last stored id.
 */
export async function writeOverride(q: Queryable, id: string, entry: SiteModelOverride | null, auditId: string): Promise<void> {
  if (entry === null) {
    const removed = await q.query("delete from site_settings where name = $1 and value - $2::text = '{}'::jsonb", [SITE_MODEL_OVERRIDES, id]);
    if (!removed.rowCount) await q.query("update site_settings set value = value - $2::text, updated_at = now(), audit_id = $3 where name = $1", [SITE_MODEL_OVERRIDES, id, auditId]);
    return;
  }
  await q.query(
    `insert into site_settings (name, value, updated_at, audit_id) values ($1, $2::jsonb, now(), $3)
     on conflict (name) do update set value = site_settings.value || excluded.value, updated_at = excluded.updated_at, audit_id = excluded.audit_id`,
    [SITE_MODEL_OVERRIDES, JSON.stringify({ [id]: entry }), auditId],
  );
}

/**
 * How the audit names a model (an audit row's token: letters, digits, `.`, `:`, `_`, `-`, at most 64): `model:` and its id with every
 * other character as `-` (at most 40), then 8 hex digits of its SHA-256 — so `vendor/model` and `vendor-model` are told apart. The
 * receipt bound to the row holds the id itself.
 */
export function siteModelRef(id: string): string {
  const readable = id.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 40);
  return `model:${readable}:${createHash("sha256").update(id, "utf8").digest("hex").slice(0, 8)}`;
}

/**
 * The operator's `models:list`: one line per model of the list the site uses, with where its prices come from (`deployment` — the
 * deployment's `SITE_MODELS` — or `back office`) and whether it is offered. Prices are micro-points per token; the key is never read.
 */
export function describeSiteModels(models: readonly SiteModel[], overrides: SiteModelOverrides): string[] {
  return models.map((m) => {
    const entry = entryOf(overrides, m.id);
    const from = (f: OverrideField) => (entry?.[f] !== undefined ? "back office" : "deployment");
    return (
      `${m.id}  "${m.label}"  tier ${m.tier}  protocol ${m.protocol}  in ${m.inputMicroPerToken} (${from("inputMicroPerToken")})  ` +
      `out ${m.outputMicroPerToken} (${from("outputMicroPerToken")})  ${onShelf(m) ? "on the shelf" : "off the shelf"}  (micro-points per token)`
    );
  });
}
