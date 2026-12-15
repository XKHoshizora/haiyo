import type { FastifyBaseLogger } from "fastify";
import { siteDay, siteDayStart } from "../accounts/store.ts";
import type { Config } from "../config.ts";
import type { Queryable } from "../db.ts";
import { MICRO_POINTS_PER_MICRO_USD } from "./others.ts";

/**
 * What the site itself spent on site models, per site day: every call settled on one (`usage_records`, source `site`) — replies, memory
 * and rolling summaries, persona drafts — at its true cost, whoever it was charged to and whatever was forgiven. Read from the records
 * themselves, so it is what was spent and never an estimate; a call still running is in it once it has settled. At the models' prices in
 * points, one point being $0.001 of the upstream's list price (metering/others.ts): a price that is not the list price makes it as far off.
 * Web searches (`web_micro`, taken out here), pictures and the judgement model have figures of their own.
 *
 * Operators read it (the back office's 站点模型) and are warned by it. Nobody is ever refused because of it: a person with some of their
 * own free amount left goes on (the product owner, 2026-12-16).
 */
export async function siteModelSpend(q: Queryable, config: Pick<Config, "siteTimezone">, now: Date, days = 1): Promise<Array<{ day: string; microUsd: bigint }>> {
  const { rows } = await q.query<{ day: string; micro: string }>(
    `select (created_at at time zone $2)::date::text as day, sum(cost_micro - web_micro)::text as micro
       from usage_records where source = 'site' and created_at >= $1
      group by 1 order by 1 desc`,
    [siteDayStart(now, config.siteTimezone, days - 1), config.siteTimezone],
  );
  return rows.map((r) => ({ day: r.day, microUsd: BigInt(r.micro) / MICRO_POINTS_PER_MICRO_USD }));
}

/** The lines an operator is warned at, in percent of `siteModelsWarnUsdPerDay`, highest first. */
const WARN_AT = [100, 80] as const;

/**
 * The operators' warning, asked once a minute (app.ts, with the stale-run sweep): a WARN line when the day's spending has reached 80 % and
 * then 100 % of `SITE_MODELS_WARN_USD_PER_DAY`, each once a site day (and once more after a restart: what was said is not stored). With no
 * number set nothing is read.
 */
export function siteSpendWatch(deps: { db: Queryable; config: Pick<Config, "siteTimezone" | "siteModelsWarnUsdPerDay">; log: Pick<FastifyBaseLogger, "warn"> }) {
  let said = { day: "", share: 0 };
  return async (now: Date = new Date()): Promise<void> => {
    const usdPerDay = deps.config.siteModelsWarnUsdPerDay;
    if (usdPerDay === null) return;
    const day = siteDay(now, deps.config.siteTimezone);
    if (said.day !== day) said = { day, share: 0 };
    if (said.share === WARN_AT[0]) return;
    const spent = (await siteModelSpend(deps.db, deps.config, now)).find((d) => d.day === day)?.microUsd ?? 0n;
    const line = BigInt(Math.round(usdPerDay * 1_000_000));
    const share = WARN_AT.find((s) => spent * 100n >= line * BigInt(s));
    if (share === undefined || share <= said.share) return;
    said.share = share;
    deps.log.warn({ metric: "site_models_spend", share, usdPerDay }, `site models: today's spending has reached ${share} % of SITE_MODELS_WARN_USD_PER_DAY; nobody is refused because of it`);
  };
}
