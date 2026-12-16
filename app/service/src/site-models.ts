import { createHash } from "node:crypto";
import type { Config, ReasoningLevel, SiteModel } from "./config.ts";
import type { Queryable } from "./db.ts";
import { TOOL_PREAMBLE_TOKENS } from "./metering/tokens.ts";
import { effortRoute, loadSite, publishSite, type LiveVersion } from "./site-config.ts";

/**
 * The site's models as the rest of the service reads them (docs/design/2026-12-16-admin-models-and-services.md): the list is
 * `config.siteModels`, made by src/site-config.ts from the deployment's `SITE_MODELS` and what the back office says (模型与功能, 供应商).
 * Here: whom a model is offered to, the bound a price must keep, how the audit names a model, what a route refused, and the operator's
 * `models:list`.
 */

/** A unit price: a whole number of micro-points per token, 0 or more, that a JS number holds exactly (as admission and settlement use it). */
export const isPrice = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;

/** PostgreSQL's `bigint` at its largest: what a hold (`agent_runs.hold_micro`) is stored as. */
export const BIGINT_MAX = 2n ** 63n - 1n;

/**
 * What the largest hold of a model is made of (its route's numbers), in tokens: one call's input at its most — its text, at most what its
 * context leaves beside its output limit, and its images and PDFs, which fit in that same room: so under twice its context; and what
 * providers add around tool definitions — and its whole output limit; two such calls for a model whose replies may be offered tools (a
 * reply on the free allowance keeps room for its last call beside its first, metering/admit.ts; a tool round's next call is held beside
 * what the one before may cost, agents/port-impl.ts `extend`).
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
 * THE check of a model's two prices: each a price (`isPrice`), and the largest hold they produce for that model (`holdShapeOf`) within
 * `BIGINT_MAX` — a price past it would stop every reply on the model at admission.
 */
export function pricesFit(shape: HoldShape, prices: Pick<SiteModel, "inputMicroPerToken" | "outputMicroPerToken">): boolean {
  if (!isPrice(prices.inputMicroPerToken) || !isPrice(prices.outputMicroPerToken)) return false;
  const one = BigInt(shape.inputTokens) * BigInt(prices.inputMicroPerToken) + BigInt(shape.outputTokens) * BigInt(prices.outputMicroPerToken);
  return BigInt(shape.calls) * one <= BIGINT_MAX;
}

/** Whether `m` is offered to everybody for a new choice (not 不给新的人选, not 先只给我自己试). */
/** One `site_settings` row's lock, for the caller's transaction (每日额度's commands write their rows under it). */
export async function lockSetting(q: Queryable, name: string): Promise<void> {
  await q.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`site_settings:${name}`]);
}

export const onShelf = (m: SiteModel): boolean => m.offShelf !== true && m.onlyFor === undefined;

/** Whether `m` is offered to the person `principalId` for a new choice: to everybody, or only to them; never once 不给新的人选. */
export const offeredTo = (m: SiteModel, principalId: string): boolean => m.offShelf !== true && (m.onlyFor === undefined || m.onlyFor.includes(principalId));

/**
 * Records that the site model a call was made on refused the thinking level it was sent at — on its ROUTE (`effortRoute`: its id,
 * protocol, address and upstream name), never on the id alone — and rebuilds the list so the next call leaves that level out.
 */
export async function markSiteEffortRefused(
  q: Queryable,
  config: Pick<Config, "siteModels" | "siteJobs">,
  call: Pick<SiteModel, "protocol" | "baseUrl" | "model"> & { upstreamId?: string; reasoning: ReasoningLevel },
): Promise<void> {
  const site = config.siteModels.find((m) => `site:${m.id}` === call.upstreamId);
  if (!site || site.protocol !== call.protocol || site.baseUrl !== call.baseUrl || site.model !== call.model) return;
  await q.query("insert into site_effort_refusals (route, effort) values ($1, $2) on conflict do nothing", [effortRoute(site), call.reasoning]);
  await publishSite(q, config);
}

/** The list the site uses, from the deployment's `deployed` and what is committed (src/site-config.ts `loadSite`); nothing is assigned. */
export async function loadSiteModels(q: Queryable, deployed: readonly SiteModel[], log?: { warn(details: Record<string, unknown>, msg: string): void }): Promise<{ models: SiteModel[]; live: LiveVersion | null }> {
  const { models, live } = await loadSite(q, deployed, log);
  return { models, live };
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
 * The operator's `models:list`: one line per model of the list the site uses, with where it comes from (`deployment` — the deployment's
 * `SITE_MODELS` as it is —, `back office` — a deployment's model the back office changed —, or `connection` — a model of a vendor
 * connected in the back office), and whom it is offered to. Prices are micro-points per token; no key, no address.
 */
export function describeSiteModels(models: readonly SiteModel[], live: LiveVersion | null): string[] {
  return models.map((m) => {
    const entry = live?.body.models.find((e) => e.id === m.id);
    const from = entry === undefined ? "deployment" : entry.route !== undefined ? "connection" : "back office";
    const offered = m.offShelf === true ? "no new people" : m.onlyFor !== undefined ? "only the operator" : "everybody";
    return `${m.id}  "${m.label}"  tier ${m.tier}  protocol ${m.protocol}  in ${m.inputMicroPerToken}  out ${m.outputMicroPerToken}  (${from}; offered to ${offered}; micro-points per token)`;
  });
}
