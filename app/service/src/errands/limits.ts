import { lockAccount, MICRO_PER_POINT, nextSiteMidnight, siteDayStart } from "../accounts/store.ts";
import type { Config } from "../config.ts";
import type { Queryable, Tx } from "../db.ts";
import { countsNominalSql, type Counting, othersLimitOf, OWN_KEY_NOMINAL_MICRO } from "../metering/others.ts";
import type { ErrandRow } from "./types.ts";

/**
 * Errands (托办), lane A, A5: the daily numbers (docs/design/2026-11-28-errands-plan.md, A5; v2 §4; T11, T12, T33; X9). Two kinds:
 *  - A's own: threads A started that reached `open` in the site day — `threadsPerDay` in all, `threadsPerTargetOwnerDay` toward one target
 *    owner's Agents (read at the ask, step 3, cross-owner only);
 *  - per asker (`askerAdmissible`, read at the admission of a run of Y's): per asking owner A, per target owner B, per site day — the
 *    admitted `answer` runs of A's errands on B's Agents (`askerTurnsPerDay`), and what the runs of B's side of A's errands settled that day
 *    against the asker's share of B's own number N.
 * Counts only; nothing here logs.
 */

/** Millionths: a share (0–1) as a whole number, so that a threshold is compared in exact integers (127.5 is 127.5, not 127.4999…). */
const PPM = 1_000_000n;
const ppm = (share: number): bigint => BigInt(Math.round(share * 1_000_000));

/** The site day `now` is in, as the half-open range [from, to). */
function today(config: Pick<Config, "siteTimezone">, now: Date): [Date, Date] {
  return [siteDayStart(now, config.siteTimezone, 0), nextSiteMidnight(now, config.siteTimezone)];
}

/**
 * Whether A's daily thread numbers are reached for one more thread toward target owner `targetOwnerId`: A's threads (any target, the same
 * owner's too) that reached `open` in the site day of `now` — `opened_at` in it, whatever they became since — together with the threads
 * PROMISED (ruling h of fix round 2: an errand `drafting` or `holding`, which may still open), at `threadsPerDay` or more, or those toward
 * that target owner's Agents at `threadsPerTargetOwnerDay` or more. A thread withdrawn or ended `private` never opened and is not counted.
 * One statement; the ask reads it again under A's account row before it writes the draft (`askAgent`), so the last unit of a day is
 * promised once.
 */
export async function threadsReached(
  q: Queryable,
  config: Pick<Config, "errands" | "siteTimezone">,
  ownerId: string,
  targetOwnerId: string,
  now: Date,
): Promise<boolean> {
  const [from, to] = today(config, now);
  const { rows } = await q.query<{ total: number; target: number }>(
    `select count(*)::int as total, count(*) filter (where target_owner_id = $2)::int as target
       from errands where owner_id = $1 and ((opened_at >= $3 and opened_at < $4) or state in ('drafting', 'holding'))`,
    [ownerId, targetOwnerId, from, to],
  );
  const r = rows[0]!;
  return r.total >= config.errands.threadsPerDay || r.target >= config.errands.threadsPerTargetOwnerDay;
}

/**
 * An errand's answer refused at admission by its asker's numbers (`askerAdmissible` not `ok`): what agents/external/admit.ts
 * `admitExternal` throws (port-impl's private class of the same name is the in-site one; S6 report, written needs).
 */
export class AskerRefused extends Error {
  constructor(readonly refused: "asker_share" | "asker_turns") {
    super(`errand turn refused at admission: ${refused}`);
    this.name = "AskerRefused";
  }
}

/** What the runs of the target's side of A's errands toward B did in the site day: admitted answers, and settled micro-points. */
async function askerUseToday(
  q: Queryable,
  config: Pick<Config, "siteTimezone">,
  ownerId: string,
  targetOwnerId: string,
  now: Date,
  counting: Counting,
): Promise<{ turns: number; micro: bigint }> {
  const [from, to] = today(config, now);
  // A run of the target's side: the run's Agent is the errand's target (so the same owner's own Agent asking is never counted as B's side).
  const { rows } = await q.query<{ turns: number; micro: string }>(
    `with mine as (
       select r.id, r.errand_step, r.admitted_at, r.source${counting === "all" ? ", r.billing" : ""}, coalesce(r.retry_of, r.id) as chain
         from agent_runs r join errands e on e.id = r.errand_id
        where e.owner_id = $1 and e.target_owner_id = $2 and r.agent_id = e.target_id and r.purpose = 'reply')
     select (select count(*) from mine where errand_step = 'answer' and admitted_at >= $3 and admitted_at < $4)::int as turns,
            ((select coalesce(sum(u.free_micro + u.balance_micro), 0) from usage_records u join mine m on m.id = u.run_id
               where u.created_at >= $3 and u.created_at < $4)
             + $5::bigint * (select count(distinct chain) from mine where ${countsNominalSql("", counting)} and admitted_at >= $3 and admitted_at < $4))::text as micro`,
    [ownerId, targetOwnerId, from, to, OWN_KEY_NOMINAL_MICRO.toString()],
  );
  return { turns: rows[0]!.turns, micro: BigInt(rows[0]!.micro) };
}

/**
 * The `AskerAdmissible` seam: whether a run of Y's for `errand` may be admitted now by the per-asker numbers (A = `errand.ownerId`, B =
 * `errand.targetOwnerId`), under B's account lock (as `othersAdmissible` reads B's number):
 *  - `o.kind` `answer` (absent: an answer): A's errands' admitted answers on B's Agents today at `askerTurnsPerDay` or more →
 *    `asker_turns`; what B's side of A's errands settled today at `askerTurnShare` of the share or more → `asker_share`;
 *  - `o.kind` `report` (Y's end report, B9y): admitted up to the whole share — at the share or more → `asker_share`; turns do not refuse it.
 * The share is ⌊N × askerShare⌋ points, N being B's own number (`accounts.others_points_micro`, else `OTHERS.pointsPerDay`). What B's side
 * settled is the one measure of `metering/others.ts` restricted to those runs: settled charges today, plus the nominal count of a chain
 * admitted today that the one counting rule counts (`countsNominalSql` under `o.counting`: `site` by default, a provider's model — the
 * statement as before —; `all` for an external Y's answer, an external Agent on a key or a hosted vendor too). A's ordinary chats with B's Agents are no errand's and count toward neither number. The seam's type
 * (Step 0) has no `o`: the report's call needs it added (lane report).
 */
export async function askerAdmissible(
  t: Tx,
  config: Pick<Config, "errands" | "others" | "siteTimezone">,
  errand: ErrandRow,
  now: Date,
  o: { kind?: "answer" | "report"; counting?: Counting } = {},
): Promise<"ok" | "asker_share" | "asker_turns"> {
  const E = config.errands;
  await lockAccount(t, errand.targetOwnerId);
  const used = await askerUseToday(t, config, errand.ownerId, errand.targetOwnerId, now, o.counting ?? "site");
  const report = o.kind === "report";
  if (!report && used.turns >= E.askerTurnsPerDay) return "asker_turns";
  const n = await othersLimitOf(t, config, errand.targetOwnerId);
  // ⌊N × askerShare⌋ points, in micro-points.
  const shareMicro = ((n * ppm(E.askerShare)) / (PPM * MICRO_PER_POINT)) * MICRO_PER_POINT;
  const over = report ? used.micro >= shareMicro : used.micro * PPM >= ppm(E.askerTurnShare) * shareMicro;
  return over ? "asker_share" : "ok";
}
