import { ledgerForMoney } from "../../../images/settings.ts";
import { lockAccount, siteDay } from "../../../accounts/store.ts";
import type { Config } from "../../../config.ts";
import type { Db, Tx } from "../../../db.ts";
import type { ChargeTo } from "../../../metering/admit.ts";
import { ADMITTED_PRICE_SQL, admittedPrice, chargeableModelMicro, costSoFarMicro, type Price } from "../../../metering/prices.ts";
import { friendRoomFor, othersRoomFor } from "../../../metering/others.ts";
import { fuseCost, inBand, searchCharge, toolInReply } from "../../../metering/pool.ts";
import { lockPots, readParts } from "../../../metering/wallet.ts";
import { searchRoom, siteNumber } from "../../../site-numbers.ts";
import { budgetReachedWith, type Lane } from "../../runs.ts";
import type { AgentRow } from "../../store.ts";
import { WEB_LANE_BUDGET, WEB_NO_MONEY, WEB_REPLY_CAP, WEB_SITE_DAY, WEB_UNAVAILABLE } from "./words.ts";

/**
 * The web search's pre-hold (lane websearch; the product owner's rules, lane websearch2; README "Metering", A web search's
 * price): a search is held at its price — the one its reply was admitted at (`agent_runs.search_price_micro`; src/site-numbers.ts
 * `searchPrice`: the back office's, else `TOOLS.web.pointsMicroPerSearch`) — or at the last of the owner's points, when less than that is left
 * (owner's ruling 2026-12-12) — before the engine is called, in one transaction in the
 * project's lock order — the run's conversation row, its Agent's row and its own (the caller's `lockRun`), then the
 * owner's account (wallet.ts `lockPots`), and only then the site's money fuse — the one row every pre-hold shares, held for the
 * short rest of the transaction and never while an account is waited for (no other path takes it, so the order stays
 * acyclic). Refused at any step, the transaction rolls back (the hold is as it was, nothing is counted) and the engine is
 * not called; the reply goes on. No count per owner: the points are the bound.
 *
 * Held is not charged. A person pays for a search that answered, "nothing found" included, and for no other: what was held becomes the
 * run's charge, and the search one of those its reply counts, only when the engine has answered (`recordSearch`). One that failed gives
 * its hold back. One whose reply was stopped, or whose process died, before the engine answered is settled with nothing charged for it.
 * The answer reaches the model only once its charge is written (tool.ts): what settlement charges and what the reply was handed are the
 * same searches, whatever fails in between.
 */

/**
 * Which bound refused a search at the pre-hold — each its own words for the model and its own metric (port-impl.ts
 * `holdSearch`), so what bites after go-live can be read off the log: the reply's `TOOLS.maxPoints` (`reply_cap`), a
 * budget of its lane (`lane_budget`: the others' daily, the proactive daily, the chain budget), the owner's points
 * (`no_points`: nothing is left of them beside the other replies' promises and what this one has spent), the site's money fuse
 * (`site_fuse`); `unavailable`: the run is not one a search can be held for.
 * Errands milestone 2 (R6, D11; `errandSearch`), an errand run's search once steps are built: `errand` — the errand no longer admits
 * the run (an End committed meanwhile, the run interrupted, its revision no longer the errand's); `step_searches` — the run's own
 * searches reached `ERRANDS.stepSearches`; `thread_searches` — its side's searches in the thread reached `ERRANDS.threadSearchesPerSide`.
 * Their words for the model say the situation only (the bound stays in the metric), as the lane budget's do.
 */
export type RefusedBy = "reply_cap" | "lane_budget" | "no_points" | "site_fuse" | "unavailable" | "errand" | "step_searches" | "thread_searches";

const REFUSED_WORDS: Readonly<Record<RefusedBy, string>> = {
  reply_cap: WEB_REPLY_CAP,
  lane_budget: WEB_LANE_BUDGET,
  no_points: WEB_NO_MONEY,
  site_fuse: WEB_SITE_DAY,
  unavailable: WEB_UNAVAILABLE,
  errand: WEB_UNAVAILABLE,
  step_searches: WEB_LANE_BUDGET,
  thread_searches: WEB_LANE_BUDGET,
};

/** A refusal of the pre-hold: by which bound, and its plain words for the model (`{error}`). Thrown inside the transaction, so it rolls back. */
export class SearchRefused extends Error {
  readonly why: string;
  constructor(readonly by: RefusedBy) {
    super("web search refused before the engine was called");
    this.name = "SearchRefused";
    this.why = REFUSED_WORDS[by];
  }
}

/** The fuse's row of a site day: `web_search_days` scope `site` (rows of another scope are the first version's, unused). */
export const SITE_SCOPE = "site";

/**
 * What a pre-hold that held tells its caller: the site day its fuse counted, the estimate it held there, whether the day's
 * money reached 80 % of the fuse with it, the run, the search's price and what was held for it (the most it can be charged once the
 * engine has answered: `recordSearch`).
 */
export interface HeldSearch {
  day: string;
  estimateMicroUsd: bigint;
  /** This search took the day's money to 80 % of the fuse first today (`mark80`): the operator's metric line is due. */
  at80: boolean;
  runId: string;
  priceMicro: bigint;
  /**
   * What was held for it on the owner's pots: the price, or the last of them (pool.ts `toolInReply`); absent: the price. The most the
   * owner pays of it (`web_charge_micro`).
   */
  heldMicro?: bigint;
  /** Of that, what the reply's own calls were promised until then and now hold over (pool.ts `toolInReply`); absent: nothing. */
  yieldedMicro?: bigint;
}

/** The site's money fuse a day, in micro-USD (`TOOLS.web.siteUsdPerDay`). */
export const fuseMicroUsd = (web: Pick<Config["tools"]["web"], "siteUsdPerDay">): bigint => BigInt(Math.round(web.siteUsdPerDay * 1_000_000));

/**
 * Marks today's fuse row (`day`) as having reached 80 % of `fuse`, the first time its money is there: whether this call
 * marked it (`warned_80`, migration 065) — once a site day, whatever corrections come after. Under the row's lock the
 * caller's statement before took, in its transaction.
 */
async function mark80(t: Tx, day: string, fuse: bigint): Promise<boolean> {
  const { rowCount } = await t.query(
    "update web_search_days set warned_80 = true where scope = $1 and day = $2::date and not warned_80 and 5 * spent_micro_usd >= 4 * $3::bigint",
    [SITE_SCOPE, day, fuse.toString()],
  );
  return rowCount === 1;
}

/**
 * Takes `estimate` micro-USD of today's fuse (the site day `day`) for one search, unless the day's money would pass
 * `fuse`: the day's money before and after and whether this search marked 80 % of it first today, or null when it would
 * pass. One statement: two connections racing for the fuse's last search are put in order by the row's lock, and the one
 * that comes second reads the first one's money.
 */
export async function takeFuse(t: Tx, day: string, estimate: bigint, fuse: bigint): Promise<{ before: bigint; after: bigint; at80: boolean } | null> {
  if (estimate > fuse) return null;
  const { rows } = await t.query<{ spent: string }>(
    `insert into web_search_days as d (scope, day, searches, spent_micro_usd) values ($1, $2::date, 1, $3)
     on conflict (scope, day) do update set searches = d.searches + 1, spent_micro_usd = d.spent_micro_usd + $3
       where d.spent_micro_usd + $3 <= $4
     returning d.spent_micro_usd::text as spent`,
    [SITE_SCOPE, day, estimate.toString(), fuse.toString()],
  );
  if (!rows[0]) return null;
  const after = BigInt(rows[0].spent);
  return { before: after - estimate, after, at80: await mark80(t, day, fuse) };
}

/** Run `$1` still holds what its searches held: running, and not settled in the same transaction that will move it on. */
const STILL_HOLDS = "id = $1 and status = 'running' and money_rule = 1 and not exists (select 1 from usage_records u where u.run_id = agent_runs.id)";

/**
 * After the engine's call for a search the pre-hold held (`held`): `answered`, whether it brought an answer ("nothing found" is one;
 * refused, busy, failed, unreachable, timed out or cut off is none), and `actual`, what the engine said the call cost the site (Exa's
 * `costDollars`; undefined: it said nothing), believed inside the trusted band — from a tenth of the estimate (rounded up) to ten times
 * it (pool.ts `inBand`, design-wallet-v3.md §5):
 * - answered: one more of the searches its reply counts (`web_searches`), charged (`web_charge_micro`) the lesser of what was held for it
 *   (`heldMicro`: the price, or the last of the owner's points) and the price scaled by the actual, rounded up, never above the price
 *   (pool.ts `searchCharge`) — so one search's saving never pays another's shortfall;
 * - not answered: no search of the reply's and nothing to pay, and what was held for it is given back at once (what the reply's own calls
 *   had yielded, to them), so that the last of the owner's points, held for a search that failed, can still pay for the next try;
 * - either only while the run's hold stands (`STILL_HOLDS`): a settled run keeps what it was charged. Under the run's row alone: a hold
 *   is only ever raised under the account's lock, and whoever reads it higher than it is now promises less, never more;
 * - the day's money in the site's fuse takes the actual in place of the estimate, never below 0 (pool.ts `fuseCost`): the vendor may bill
 *   a call that failed, so its estimate stands there.
 * Outside the band, or with no figure, what was held and the estimate stand: a bogus low figure neither undercharges the
 * owner nor weakens the fuse. In one transaction, the run's row first and the fuse's last (the pre-hold's order).
 * `ignored`: a figure outside the band; `at80`: the correction marked 80 % of the fuse first today (an upward one only can); `charged`:
 * the search answered and is now its run's to pay — the only case its answer may reach the model (tool.ts).
 */
export async function recordSearch(
  db: Db,
  held: HeldSearch,
  call: { answered: boolean; actual?: bigint | undefined },
  fuse: bigint,
): Promise<{ ignored: boolean; at80: boolean; charged: boolean }> {
  const figure = call.actual ?? null;
  const ignored = figure !== null && !inBand(held.estimateMicroUsd, figure);
  const price = searchCharge(held.priceMicro, held.estimateMicroUsd, figure);
  const heldFor = held.heldMicro ?? held.priceMicro;
  const delta = fuseCost(held.estimateMicroUsd, figure) - held.estimateMicroUsd;
  return db.tx(async (t) => {
    let charged = false;
    if (call.answered) {
      const answered = await t.query(`update agent_runs set web_searches = web_searches + 1, web_charge_micro = web_charge_micro + $2::bigint where ${STILL_HOLDS}`, [
        held.runId,
        (price < heldFor ? price : heldFor).toString(),
      ]);
      charged = answered.rowCount === 1;
    } else if (heldFor > 0n) {
      await t.query(
        `update agent_runs set web_micro = web_micro - $2::bigint, hold_micro = hold_micro - $2::bigint, hold_over_micro = hold_over_micro - $3::bigint where ${STILL_HOLDS}`,
        [held.runId, heldFor.toString(), (held.yieldedMicro ?? 0n).toString()],
      );
    }
    if (delta === 0n) return { ignored, at80: false, charged };
    const { rowCount } = await t.query("update web_search_days set spent_micro_usd = greatest(0, spent_micro_usd + $3) where scope = $1 and day = $2::date", [
      SITE_SCOPE,
      held.day,
      delta.toString(),
    ]);
    return { ignored, at80: rowCount === 1 && delta > 0n && (await mark80(t, held.day, fuse)), charged };
  });
}

/**
 * The pre-hold of one search of run `run` (locked by the caller under `lockRun`, still running), in this order:
 * 1. the run must be admitted by the pool's rule (`money_rule` 1): on a site model (its class, `charge_to`), or on a
 *    provider's model (no class: its model costs nothing) — else refused (`unavailable`);
 * 2. the money, each bound its own refusal (`RefusedBy`): the model part of the reply so far as settlement can charge it — on a
 *    site model what its calls have cost so far (`spent`, priced as the reply was admitted) up to the model's part of the hold, the
 *    room kept for a last call included (metering/prices.ts `chargeableModelMicro`, as port-impl.ts `extend` counts it), that whole
 *    part when `spent` is not given; 0 for a provider's model —
 *    and the reply's searches so far below the number it may make (site-numbers.ts `searchRoom`: the deployment's `TOOLS.maxPoints`
 *    over its own price of a search, whatever the price is now; `reply_cap`); with what its searches are charged so far and this
 *    one's price, no chain budget
 *    reached (runs.ts `budgetReachedWith`; `lane_budget`), and for an ordinary reply to others, the owner's one number not
 *    reached by that spend less this search's price (the last spend may pass it) beside others' use today and what the owner's other replies for others hold
 *    (metering/others.ts `othersRoomFor`, admission's measure, under the account lock; `lane_budget`); and on the owner's pots beside the
 *    other replies' promises and what this one's own calls have spent, not what they hold for calls to come (pool.ts `toolInReply`, class
 *    `AB` whatever the model's tier — the allowance first at settlement —, under the account lock) the
 *    price held whole when it fits, else the last of what they leave (owner's ruling 2026-12-12: while anything is left the next spend
 *    goes through; the rest of the price is the site's, charged to no one and recorded nowhere); refused only when nothing is left
 *    (`no_points`). In an Agent group a turn on the friend share is held to that share and the number by the same measure
 *    (metering/others.ts `friendRoomFor`; `lane_budget`);
 * 3. today's money fuse of the whole site (`takeFuse`, at the configured estimate) — past it, refused (`site_fuse`, and
 *    all of the above given back);
 * 4. `web_micro` and `hold_micro` each + what was held (the price, or the last of the pots), on the run, and `hold_over_micro` + what its
 *    own calls yielded of their promise, in one statement. Nothing is
 *    charged or counted yet: the engine has not answered (`recordSearch`, which charges at most this, so the run's `web_charge_micro`
 *    never passes its `web_micro`: migration 066's `agent_runs_web_charge`). The rest of the price is recorded nowhere on the run or its
 *    usage record (the site's fuse counts the search's real cost).
 * Throws `SearchRefused` for a refusal (the caller's transaction then rolls back); else what the fuse held (`HeldSearch`).
 */
export async function holdSearch(
  t: Tx,
  config: Pick<Config, "freeDailyMicro" | "siteTimezone" | "tools" | "others" | "friends"> & Partial<Pick<Config, "images" | "siteNumbers">>,
  o: {
    run: { id: string; ownerId: string; conversationId: string };
    agent: Pick<AgentRow, "id" | "conversationId" | "chainBudgetMicro">;
    lane: { lane: Lane; coversSeq: number; agentGroup?: boolean };
    /** What the reply's calls have cost so far (`AgentPort.tool`'s `spent`) at the price `begin` resolved (null: a provider's model). */
    spent?: { price: Price | null; usage: { inputTokens: number; outputTokens: number } | null; estimated: { inputChars: number; outputChars: number } };
  },
  /**
   * The moment the search is decided at, which decides the site day it is counted in. A function (what port-impl.ts passes: the wall
   * clock) is asked once the owner's account is held, before the owner's number or pots are read, so a search just past the site's
   * midnight is held against the new day, as admission's moment is (metering/admit.ts `admitRun`). A date is taken as given (tests).
   */
  now: Date | (() => Date),
): Promise<HeldSearch> {
  const web = config.tools.web;
  const { rows } = await t.query<{ source: string | null; charge_to: ChargeTo | null; money_rule: number; hold: string; web: string; web_charge: string; searches: number; search_price: string | null; admitted_in: string | null; admitted_out: string | null }>(
    `select source, charge_to, money_rule, hold_micro::text as hold, web_micro::text as web, web_charge_micro::text as web_charge,
            web_searches as searches, search_price_micro::text as search_price, ${ADMITTED_PRICE_SQL}
       from agent_runs where id = $1`,
    [o.run.id],
  );
  const row = rows[0];
  const site = row?.source === "site";
  const admitted = site ? row?.charge_to === "free" || row?.charge_to === "balance" : row?.source === "provider" && row.charge_to === null;
  if (!row || Number(row.money_rule) !== 1 || !admitted) throw new SearchRefused("unavailable");
  // The price the reply was admitted at (每日额度: a change in the back office reaches only replies that start after it); a run admitted
  // before migration 147, the price in effect now.
  const price = row.search_price !== null ? BigInt(row.search_price) : siteNumber(config, "searchPrice");
  const hold = BigInt(row.hold);
  const searched = BigInt(row.web);
  // What settlement can charge of the model so far: its cost, up to the model's part of the hold — the room kept for the last call on
  // the free allowance (port-impl.ts `RunMoney.reserveMicro`) included, which a round that reported more than its estimate may have used.
  const priced = o.spent === undefined ? null : (admittedPrice(row) ?? o.spent.price);
  const cost = o.spent === undefined || priced === null ? hold : costSoFarMicro(priced, o.spent.usage, o.spent.estimated);
  const model = site ? chargeableModelMicro(cost, hold, searched) : 0n;
  const spent = model + BigInt(row.web_charge) + price;
  // The reply's own room for searches: a number of them, whatever their price (site-numbers.ts `searchRoom`; the controller's ruling of
  // 2026-12-16: the search price never changes a ceiling).
  if (Number(row.searches) >= searchRoom(config)) throw new SearchRefused("reply_cap");
  if (await budgetReachedWith(t, { conversationId: o.run.conversationId, ...o.lane }, o.agent, spent)) {
    throw new SearchRefused("lane_budget");
  }
  // The owner's account held (the lock the pots take next), then the moment the search is decided at.
  await lockAccount(t, o.run.ownerId);
  const at = typeof now === "function" ? now() : now;
  // A reply somebody other than the owner caused: while the owner's one number is not reached by admission's own measure, the
  // reply's own spend in it as its hold shows it — the same that holds its rounds (port-impl.ts `extend`).
  // This search's price aside (owner's ruling 2026-12-12): the last spend may pass the number, never be refused for what it would cost.
  if (o.lane.lane !== "own" && !(await (o.lane.agentGroup ? friendRoomFor : othersRoomFor)(t, config, o.run.ownerId, o.run.id, spent - price, at))) throw new SearchRefused("lane_budget");
  const { pots } = await lockPots(t, config, o.run.ownerId, at);
  // Held: the price, or the last of what the pots have left (pool.ts `toolInReply`); refused only when nothing is left. (Of a run's parts
  // its model's comes first: wallet.ts `partsOf`.)
  const parts = await readParts(t, o.run.ownerId, null, ledgerForMoney(config));
  const mine = site && hold > 0n ? (parts.find((p) => p.run === o.run.id) ?? null) : null;
  const search = toolInReply(pots, parts, { run: o.run.id, x: price, model: mine, spent: model });
  if (search === null) throw new SearchRefused("no_points");
  const heldMicro = search.part.promised;
  // Last of the rows it takes: the site's (see above).
  const day = siteDay(at, config.siteTimezone);
  const estimate = BigInt(web.costMicroUsdPerSearch);
  const fuse = fuseMicroUsd(web);
  const taken = await takeFuse(t, day, estimate, fuse);
  if (taken === null) throw new SearchRefused("site_fuse");
  await t.query(
    // Only held: the search is charged and counted once the engine has answered (`recordSearch`), at most this. The rest of the price is
    // the site's and is recorded nowhere on the run (the site's fuse counts its real cost).
    "update agent_runs set web_micro = web_micro + $2::bigint, hold_micro = hold_micro + $2::bigint, hold_over_micro = hold_over_micro + $3::bigint where id = $1",
    [o.run.id, heldMicro.toString(), search.yielded.toString()],
  );
  return { day, estimateMicroUsd: estimate, at80: taken.at80, runId: o.run.id, priceMicro: price, heldMicro, yieldedMicro: search.yielded };
}

/**
 * Errands milestone 2 (R6, D11): an errand run's search counted on its errand, in the pre-hold's transaction, under the caller's
 * `lockRun` (the errand's row and the run's are held: nothing is locked here) and AFTER the caller re-read that the errand still admits
 * the run (port-impl.ts `holdSearch`) — before the money (`holdSearch` above), so that a refusal of the money, thrown in the same
 * transaction, gives this count back:
 * 1. the act's searches so far that answered (`agent_runs.web_searches` of this run and of every earlier attempt at the same turn: the
 *    same errand, Agent, kind, turn and revision) below `stepSearches` — else `step_searches`;
 * 2. its side's searches in the thread (`errands.initiator_searches` / `target_searches`) below `threadSearchesPerSide`, raised by one
 *    in the same statement — else `thread_searches`.
 * Throws `SearchRefused` for a refusal (the caller's transaction then rolls back). Nothing logged here.
 */
export async function errandSearch(
  t: Tx,
  o: { runId: string; errandId: string; side: "initiator" | "target"; stepSearches: number; threadSearchesPerSide: number },
): Promise<void> {
  // (Fix round 1, finding 3: every attempt at the same act — the same errand, Agent, kind, turn and revision: a turn requeued after a
  // failure is a new run — shares one `stepSearches`.)
  const { rows } = await t.query<{ n: string }>(
    `select coalesce(sum(o.web_searches), 0)::text as n
       from agent_runs r
       join agent_runs o on o.errand_id = r.errand_id and o.agent_id = r.agent_id and o.errand_step is not distinct from r.errand_step
                        and o.errand_report is not distinct from r.errand_report and o.errand_turn is not distinct from r.errand_turn
                        and o.errand_revision is not distinct from r.errand_revision
      where r.id = $1`,
    [o.runId],
  );
  if (Number(rows[0]?.n ?? 0) >= o.stepSearches) throw new SearchRefused("step_searches");
  const column = o.side === "initiator" ? "initiator_searches" : "target_searches";
  const { rowCount } = await t.query(`update errands set ${column} = ${column} + 1 where id = $1 and ${column} < $2::int`, [o.errandId, o.threadSearchesPerSide]);
  if (rowCount !== 1) throw new SearchRefused("thread_searches");
}

/** How many site days of counts are kept: today and the 7 before it. */
export const COUNT_DAYS_KEPT = 7;

/**
 * Deletes the counter rows of site days more than `COUNT_DAYS_KEPT` before today (`siteDay`), of every scope (the change
 * sweep, app.ts `changeSweep`): a count means nothing once its day is over. How many went.
 */
export async function sweepSearchDays(db: Pick<Tx, "query">, now: Date, timeZone: string): Promise<number> {
  const { rowCount } = await db.query("delete from web_search_days where day < $1::date - $2::int", [siteDay(now, timeZone), COUNT_DAYS_KEPT]);
  return rowCount ?? 0;
}
