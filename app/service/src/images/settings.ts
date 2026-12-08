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
 * for what an earlier run with the switch on left open (records.ts `ledgerRead`: recovery, reconciliation and the sweep's care of a
 * stored picture, until nothing is open), and the usage page's history of the days' pictures (`recentPictures`, which asks for the
 * table first) — so every other statement is what it was before the feature, and the code runs on a schema without the table. A config
 * a test built by hand has no `images`: off.
 */
export const ledgerOn = (config: { images?: Pick<ImagesConfig, "enabled"> }): boolean => config.images?.enabled === true;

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

/** `Config` as these helpers read it. */
export type ImagesOf = Pick<Config, "images">;
