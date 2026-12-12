import type { Config, ImagesConfig } from "../config.ts";

/**
 * Pictures in chat (design 2026-12-07, docs/design/2026-12-07-image-generation-in-chat.md): what the rest of the service asks of
 * `IMAGES` — whether the ledger is read at all, whether the tool can be offered, the quote of one picture, the fuse.
 */

/**
 * The oldest web build that draws a picture on an Agent's reply (app/web/src/build.js `WEB_BUILD`, 2): what `/api/site` says as
 * `minWebBuild` while `IMAGES.enabled` — an older tab reloads itself at load and at each reconnect (app/web/src/staleBuild.js).
 */
export const MIN_WEB_BUILD_PICTURES = 2;

/**
 * Whether the picture ledger is read (`image_generations`, migration 093): the site switch. Off, nothing reads or writes it — but
 * for what an earlier run with the switch on left open (records.ts `ledgerRead`: recovery, reconciliation, the owner's promises and the sweep's care of a
 * stored picture, until nothing is open), and the usage page's history of the days' pictures (`recentPictures`, which asks for the
 * table first) — so every other statement is what it was before the feature, and the code runs on a schema without the table. A config
 * a test built by hand has no `images`: off.
 */
export const ledgerOn = (config: { images?: Pick<ImagesConfig, "enabled"> }): boolean => config.images?.enabled === true;

/** The app's live answer, shared with recovery. A switch-off start can still have a running picture, whose points are
 * promised until it ends. Looking at the switch alone would spend them twice. Looking at the table on every start or
 * every call would also ask for it where the migration has never run. The sweep already knows when to let it go. */
export interface WithPictureLedger {
  pictureLedger?: () => boolean;
}
export const ledgerForMoney = (config: Parameters<typeof ledgerOn>[0] & WithPictureLedger): boolean => ledgerOn(config) || config.pictureLedger?.() === true;

/** What ONE picture is quoted at: the owner's price in micro-points and the site's estimated cost in micro-USD. */
export interface Quote {
  pointsMicro: bigint;
  costMicroUsd: bigint;
  model: string;
  priceVersion: string;
}

/** The site's money fuse a day, in micro-USD (`IMAGES.siteUsdPerDay`); null: not set. */
export const fuseMicroUsd = (images: Pick<ImagesConfig, "siteUsdPerDay">): bigint | null =>
  images.siteUsdPerDay === null ? null : BigInt(Math.round(images.siteUsdPerDay * 1_000_000));

/**
 * Why the tool cannot be offered under `images` (null: it can), in the operator's words — each a thing the operator sets: the switch;
 * the price of one picture (`model.pointsMicro`) and its estimated cost (`model.costMicroUsd`), which ship UNSET and are set only after
 * real generations were measured; the fuse (`siteUsdPerDay`), which must hold at least one picture's estimate.
 */
export function notReady(images: ImagesConfig): "off" | "no_endpoint" | "no_price" | "no_cost" | "no_fuse" | "fuse_below_one" | null {
  if (!images.enabled) return "off";
  if (images.model.baseUrl === null || images.model.apiKeyEnv === null) return "no_endpoint";
  if (images.model.pointsMicro === null) return "no_price";
  if (images.model.costMicroUsd === null) return "no_cost";
  const fuse = fuseMicroUsd(images);
  if (fuse === null) return "no_fuse";
  if (fuse < BigInt(images.model.costMicroUsd)) return "fuse_below_one";
  return null;
}

/** The quote of one picture under `images`, or null while it cannot be offered (`notReady`). */
export function quoteOf(images: ImagesConfig): Quote | null {
  if (notReady(images) !== null) return null;
  return { pointsMicro: BigInt(images.model.pointsMicro!), costMicroUsd: BigInt(images.model.costMicroUsd!), model: images.model.id, priceVersion: images.model.priceVersion };
}

/**
 * Where each engine that takes pictures is called when `IMAGES.edit` names no address, its model when it names none, and who that
 * engine's vendor is — named to owners on the usage page (models/routes.ts `pictureEditVendor`): the prompt and the chosen pictures go there.
 */
export const EDIT_DEFAULTS = {
  gemini: { baseUrl: "https://generativelanguage.googleapis.com/v1beta", model: "gemini-nano-banana-3", vendor: "Google" },
  openai: { baseUrl: "https://api.openai.com/v1", model: null, vendor: "OpenAI" },
} as const;

/** The engine that takes pictures as `images` sets it (design 2026-12-09), or null while it is off: no engine named, or no key variable. */
export function editOf(images: ImagesConfig): { engine: "gemini" | "openai"; baseUrl: string; apiKeyEnv: string; model: string } | null {
  const { engine, baseUrl, apiKeyEnv, model } = images.edit;
  if (engine === null || apiKeyEnv === null) return null;
  // (OpenAI's own default is the site's image model: the same model, called directly.)
  return { engine, baseUrl: baseUrl ?? EDIT_DEFAULTS[engine].baseUrl, apiKeyEnv, model: model ?? EDIT_DEFAULTS[engine].model ?? images.model.model };
}

/** What each picture sent with a prompt adds to a drawing's quote (`IMAGES.edit.inputPointsMicro`, `inputCostMicroUsd`); null while either is not set. */
export function inputQuoteOf(images: ImagesConfig): { pointsMicro: bigint; costMicroUsd: bigint } | null {
  const { inputPointsMicro, inputCostMicroUsd } = images.edit;
  return inputPointsMicro === null || inputCostMicroUsd === null ? null : { pointsMicro: BigInt(inputPointsMicro), costMicroUsd: BigInt(inputCostMicroUsd) };
}

/**
 * The quote of ONE drawing made from `n` pictures (design 2026-12-09, Money): one picture's, as before, plus the per-picture amount
 * for each sent. With none it is `quote` itself. Reserved, charged and counted on the paths a drawing from words takes — no new counter.
 */
export function quoteWith(quote: Quote, input: { pointsMicro: bigint; costMicroUsd: bigint } | null, n: number): Quote {
  if (n === 0 || input === null) return quote;
  return { ...quote, pointsMicro: quote.pointsMicro + BigInt(n) * input.pointsMicro, costMicroUsd: quote.costMicroUsd + BigInt(n) * input.costMicroUsd };
}

/** `Config` as these helpers read it. */
export type ImagesOf = Pick<Config, "images">;
