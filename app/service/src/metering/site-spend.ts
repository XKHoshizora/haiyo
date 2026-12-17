import type { FastifyBaseLogger } from "fastify";
import { siteDay, siteDayStart } from "../accounts/store.ts";
import type { Config } from "../config.ts";
import type { Queryable } from "../db.ts";
import { MICRO_POINTS_PER_MICRO_USD } from "./others.ts";

/**
 * What the site itself spent on site models, per site day: every call settled on one (`usage_records`, source `site`) — replies, memory
 * and rolling summaries, persona drafts — at its true cost, whoever it was charged to and whatever was forgiven; and what a call that
 * failed with nothing written cost though nobody pays for it (settle.ts: such a call is settled at 0): what its upstream read, at the
 * input price the run was admitted at. Read from the records themselves, so a call still running is in it once it has settled. A day
 * holding a call whose usage its upstream did not report (`estimated`: the service counted the characters instead) is an estimate, and
 * says so (`estimated`). At the models' prices in points, one point being $0.001 of the upstream's list price (metering/others.ts): a
 * price that is not the list price makes it as far off. Takeovers use the called model's separate total when it differs. Web searches (`web_micro`, taken out here), pictures and the judgement model have figures of their own.
 *
 * Operators read it (the back office's 站点模型) and are warned by it. Nobody is ever refused because of it: a person with some of their
 * own free amount left goes on (the product owner, 2026-12-16).
 */
export async function siteModelSpend(
  q: Queryable,
  config: Pick<Config, "siteTimezone">,
  now: Date,
  days = 1,
): Promise<Array<{ day: string; microUsd: bigint; estimated: boolean }>> {
  const { rows } = await q.query<{ day: string; micro: string; estimated: boolean }>(
    `select day, sum(micro)::text as micro, bool_or(estimated and micro > 0) as estimated
       from (select (u.created_at at time zone $2)::date::text as day, u.estimated,
                    coalesce(u.site_cost_micro_points, u.cost_micro - u.web_micro
                    + case when u.outcome = 'failed' and u.output_tokens = 0 then u.input_tokens * coalesce(r.input_micro_per_token, 0) else 0 end) as micro
               from usage_records u left join agent_runs r on r.id = u.run_id
              where u.source = 'site' and u.created_at >= $1) as calls
      group by day order by day desc`,
    [siteDayStart(now, config.siteTimezone, days - 1), config.siteTimezone],
  );
  return rows.map((r) => ({ day: r.day, microUsd: BigInt(r.micro) / MICRO_POINTS_PER_MICRO_USD, estimated: r.estimated }));
}

/** The lines an operator is warned at, in percent of `siteModelsWarnUsdPerDay`, highest first. */
const WARN_AT = [100, 80] as const;

/** Thresholds reached, lowest first, shared by the live log and the closed day's owner mail. */
export function spendWarnings(spent: bigint, usdPerDay: number | null): number[] {
  if (usdPerDay === null) return [];
  const line = BigInt(Math.round(usdPerDay * 1_000_000));
  return WARN_AT.filter((s) => spent * 100n >= line * BigInt(s)).reverse();
}

/**
 * The operators' warning, asked once a minute (app.ts, with the stale-run sweep): a WARN line when the day's spending has reached 80 % and
 * then 100 % of `SITE_MODELS_WARN_USD_PER_DAY`, each once a site day (and once more after a restart: what was said is not stored); one
 * that passed both since it was last read says both in one line (`passed`). With no number set nothing is read.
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
    const passed = spendWarnings(spent, usdPerDay).filter((s) => s > said.share);
    const share = passed.at(-1);
    if (share === undefined) return;
    said.share = share;
    if (passed.length === 1) {
      deps.log.warn({ metric: "site_models_spend", share, usdPerDay }, `site models: today's spending has reached ${share} % of SITE_MODELS_WARN_USD_PER_DAY; nobody is refused because of it`);
      return;
    }
    deps.log.warn(
      { metric: "site_models_spend", share, passed, usdPerDay },
      `site models: today's spending has passed ${passed.join(" % and ")} % of SITE_MODELS_WARN_USD_PER_DAY since it was last read; nobody is refused because of it`,
    );
  };
}
