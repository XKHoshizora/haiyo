import type { Queryable } from "../db.ts";

/**
 * What memory really spends of the site's daily allowance (`MEMORY.freeDailyPoints`, per owner and site day): the measurement the
 * design 越用越懂你 asks for before anything is added to a review (docs/design/2026-12-08-knows-you-better.md, T0.0). Read-only, and
 * numbers only: it reads `memory_usage` (what each owner used each day), `usage_records.memory_micro` of the runs of purpose `memory`
 * (what one call cost) and `memory_stats` (content-free counters) — never a note, a message, a name or an id, and it prints none.
 *
 * A memory run does not record which kind of call it was (a review, a dream, a hearsay pass, a rolling summary: all are purpose
 * `memory` with no Agent and no conversation), so one call's cost is given over all of them, with the day counters that say how many of
 * each kind ran in the same days.
 */

export interface SpendReport {
  /** The window: the `days` site days that end with the latest day anything was used. */
  days: number;
  /** The allowance the numbers are measured against, in whole points. */
  freeDailyPoints: number;
  /** How many owner-days used anything, and how many owners they are. */
  ownerDays: number;
  owners: number;
  /** What an owner used in a day they used anything, in points: the four numbers the design asks for. */
  median: number;
  p95: number;
  max: number;
  /** Owner-days that ended with no room for one more heavy call: used at least the allowance less one call's 95th percentile. */
  atCap: number;
  /** One memory call of any kind, in points, and how many there were. */
  calls: number;
  callMedian: number;
  callP95: number;
  callMax: number;
  /** The counters of the same days (`memory_stats`): reviews run, hearsay calls, summaries run, and calls refused because the allowance was spent. */
  reviewRuns: number;
  hearsayCalls: number;
  summaryRuns: number;
  refused: number;
}

const MICRO = 1_000_000;
const points = (micro: string | number | null): number => Math.round((Number(micro ?? 0) / MICRO) * 100) / 100;

/** The measurement over the `days` site days ending with the latest day in `memory_usage`; all zero when nothing was ever used. */
export async function readSpend(q: Queryable, days: number, freeDailyPoints: number): Promise<SpendReport> {
  const cap = freeDailyPoints * MICRO;
  const call = (
    await q.query<{ n: string; median: string | null; p95: string | null; max: string | null }>(
      `with last as (select max(day) as day from memory_usage)
       select count(*)::text as n,
              percentile_cont(0.5) within group (order by u.memory_micro)::text as median,
              percentile_cont(0.95) within group (order by u.memory_micro)::text as p95,
              max(u.memory_micro)::text as max
         from usage_records u join agent_runs r on r.id = u.run_id and r.purpose = 'memory', last
        where u.memory_micro > 0 and u.created_at >= (last.day - $1::int + 1)::timestamp - interval '1 day'`,
      [days],
    )
  ).rows[0]!;
  const day = (
    await q.query<{ n: string; owners: string; median: string | null; p95: string | null; max: string | null; at_cap: string }>(
      `select count(*)::text as n, count(distinct owner_id)::text as owners,
              percentile_cont(0.5) within group (order by used_micro)::text as median,
              percentile_cont(0.95) within group (order by used_micro)::text as p95,
              max(used_micro)::text as max,
              count(*) filter (where used_micro >= $2::numeric - $3::numeric)::text as at_cap
         from memory_usage
        where used_micro > 0 and day > (select max(day) from memory_usage) - $1::int`,
      [days, cap, Number(call.p95 ?? 0)],
    )
  ).rows[0]!;
  const stats = (
    await q.query<{ name: string; n: string }>(
      `select name, sum(n)::text as n from memory_stats
        where name in ('review_run', 'hearsay_call', 'summary_run', 'memory_refused_allowance')
          and day > (select max(day) from memory_usage) - $1::int
        group by name`,
      [days],
    )
  ).rows;
  const stat = (name: string): number => Number(stats.find((s) => s.name === name)?.n ?? 0);
  return {
    days,
    freeDailyPoints,
    ownerDays: Number(day.n),
    owners: Number(day.owners),
    median: points(day.median),
    p95: points(day.p95),
    max: points(day.max),
    atCap: Number(day.at_cap),
    calls: Number(call.n),
    callMedian: points(call.median),
    callP95: points(call.p95),
    callMax: points(call.max),
    reviewRuns: stat("review_run"),
    hearsayCalls: stat("hearsay_call"),
    summaryRuns: stat("summary_run"),
    refused: stat("memory_refused_allowance"),
  };
}

/** What `memory-spend` prints: counts and points only. */
export function formatSpend(r: SpendReport): string {
  if (r.ownerDays === 0) return "no memory spend recorded yet";
  return [
    `memory spend, last ${r.days} site days with any use, against ${r.freeDailyPoints} points a day per owner`,
    `owner-days with any use      ${r.ownerDays} (${r.owners} owners)`,
    `points per owner-day         median ${r.median}   p95 ${r.p95}   max ${r.max}`,
    `owner-days at the allowance  ${r.atCap} (used >= ${r.freeDailyPoints} less one call's p95)`,
    `room left at the p95 day     ${Math.round((r.freeDailyPoints - r.p95) * 100) / 100} points`,
    `one memory call (any kind)   ${r.calls} calls   median ${r.callMedian}   p95 ${r.callP95}   max ${r.callMax}`,
    `counters of the same days    review_run ${r.reviewRuns}   hearsay_call ${r.hearsayCalls}   summary_run ${r.summaryRuns}   memory_refused_allowance ${r.refused}`,
    "(a memory run does not record its kind: a review's and a dream's cost are not told apart here)",
  ].join("\n");
}
