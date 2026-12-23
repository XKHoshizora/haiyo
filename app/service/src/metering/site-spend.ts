import type { FastifyBaseLogger } from "fastify";
import { siteDay, siteDayStart } from "../accounts/store.ts";
import { SITE_SCOPE } from "../agents/tools/web/hold.ts";
import { MICRO_POINTS_PER_MICRO_USD, type Config } from "../config.ts";
import type { Queryable } from "../db.ts";

/**
 * What one judgement is taken to cost the site, in micro-USD: about 600 tokens read at Jev's list price, $0.042 a million, the answer free
 * (docs.typesafe.ai/models, read 2026-12-23). An estimate, because `judge_usage` counts the calls and nothing of their size.
 */
export const JUDGEMENT_MICRO_USD = 25n;

/** What the site pays for, each a part of the day's money: its models, web searches, pictures and judgements. */
export type SpendPart = "models" | "searches" | "pictures" | "judgements";

/** One site day's money, in micro-USD: all of it, and each part. `estimated`: some of it was worked out, not reported. */
export interface DaySpend {
  day: string;
  microUsd: bigint;
  estimated: boolean;
  parts: Record<SpendPart, bigint>;
}

/**
 * Everything the site itself spent, per site day that spent anything, newest first, from the records there are:
 * - `models`: every call settled on a site model (`usage_records`, source `site`) — replies, memory and rolling summaries, persona drafts —
 *   at its true cost, whoever it was charged to and whatever was forgiven. A call that failed with nothing written was recorded at 0
 *   until 2026-12-23: such a row counts what its upstream read, at the input price the run was admitted at. A call
 *   still running is in it once it has settled. At the models' prices in points, one point being $0.001 of the upstream's list price
 *   (config.ts `MICRO_POINTS_PER_MICRO_USD`): a price that is not the list price makes it as far off. Takeovers use the called model's
 *   separate total when it differs. What a reply was charged for searches (`web_micro`) is taken out: they are a part of their own;
 * - `searches`: the day's money of the search fuse (`web_search_days`, scope `site`) — what the engine said each cost, else the estimate;
 * - `pictures`: that of the picture fuse (`image_days`) — every request that left, at what one is configured to cost;
 * - `judgements`: the day's calls (`judge_usage`) at what one is taken to cost (`JUDGEMENT_MICRO_USD`).
 * A day is an estimate, and says so, when it holds pictures, judgements or a call whose usage its upstream did not report (the service
 * counted the characters instead). Not in it: the descriptions of Agents' looks, which keep no cost and are at most `LOOK`'s few hundred
 * calls a day.
 *
 * Operators read it (the back office's 模型与功能) and are warned by it. Nobody is ever refused because of it: a person with some of their
 * own free amount left goes on (the product owner, 2026-12-16).
 */
export async function siteSpend(q: Queryable, config: Pick<Config, "siteTimezone">, now: Date, days = 1): Promise<DaySpend[]> {
  const since = siteDayStart(now, config.siteTimezone, days - 1);
  const { rows } = await q.query<{ day: string; part: SpendPart; micro: string; estimated: boolean }>(
    `select day::text as day, part, sum(micro)::text as micro, bool_or(estimated and micro > 0) as estimated
       from (select (u.created_at at time zone $2)::date as day, 'models' as part, u.estimated,
                    coalesce(u.site_cost_micro_points, u.cost_micro - u.web_micro
                    + case when u.outcome = 'failed' and u.output_tokens = 0 and u.cost_micro = u.web_micro then u.input_tokens * coalesce(r.input_micro_per_token, 0) else 0 end) as micro
               from usage_records u left join agent_runs r on r.id = u.run_id
              where u.source = 'site' and u.created_at >= $1
             union all select day, 'searches', false, spent_micro_usd * $4::bigint from web_search_days where scope = $5 and day >= $3::date
             union all select day, 'pictures', true, spent_micro_usd * $4::bigint from image_days where day >= $3::date
             union all select day, 'judgements', true, calls * $6::bigint * $4::bigint from judge_usage where day >= $3::date) as spent
      group by day, part order by day desc`,
    [since, config.siteTimezone, siteDay(since, config.siteTimezone), MICRO_POINTS_PER_MICRO_USD.toString(), SITE_SCOPE, JUDGEMENT_MICRO_USD.toString()],
  );
  const byDay = new Map<string, DaySpend>();
  for (const r of rows) {
    const d = byDay.get(r.day) ?? { day: r.day, microUsd: 0n, estimated: false, parts: { models: 0n, searches: 0n, pictures: 0n, judgements: 0n } };
    // (Summed in micro-points, so that a day of many small calls is not rounded down call by call.)
    d.parts[r.part] = BigInt(r.micro) / MICRO_POINTS_PER_MICRO_USD;
    d.microUsd += d.parts[r.part];
    d.estimated ||= r.estimated;
    byDay.set(r.day, d);
  }
  return [...byDay.values()];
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
 * The operators' warning, asked once a minute (app.ts, with the stale-run sweep): a WARN line when all the site spent that day has reached 80 % and
 * then 100 % of `SITE_MODELS_WARN_USD_PER_DAY`, each once a site day (and once more after a restart: what was said is not stored); one
 * that passed both since it was last read says both in one line (`passed`). With no number set nothing is read. (The variable and the
 * metric keep the names they had when only the models were counted: a deployment's settings and log searches go on working.)
 */
export function siteSpendWatch(deps: { db: Queryable; config: Pick<Config, "siteTimezone" | "siteModelsWarnUsdPerDay">; log: Pick<FastifyBaseLogger, "warn"> }) {
  let said = { day: "", share: 0 };
  return async (now: Date = new Date()): Promise<void> => {
    const usdPerDay = deps.config.siteModelsWarnUsdPerDay;
    if (usdPerDay === null) return;
    const day = siteDay(now, deps.config.siteTimezone);
    if (said.day !== day) said = { day, share: 0 };
    if (said.share === WARN_AT[0]) return;
    const spent = (await siteSpend(deps.db, deps.config, now)).find((d) => d.day === day)?.microUsd ?? 0n;
    const passed = spendWarnings(spent, usdPerDay).filter((s) => s > said.share);
    const share = passed.at(-1);
    if (share === undefined) return;
    said.share = share;
    if (passed.length === 1) {
      deps.log.warn({ metric: "site_models_spend", share, usdPerDay }, `the site's spending today has reached ${share} % of SITE_MODELS_WARN_USD_PER_DAY; nobody is refused because of it`);
      return;
    }
    deps.log.warn(
      { metric: "site_models_spend", share, passed, usdPerDay },
      `the site's spending today has passed ${passed.join(" % and ")} % of SITE_MODELS_WARN_USD_PER_DAY since it was last read; nobody is refused because of it`,
    );
  };
}
