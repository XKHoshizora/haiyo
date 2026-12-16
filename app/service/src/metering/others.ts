import { lockAccount, MICRO_PER_POINT, nextSiteMidnight, siteDay, siteDayStart } from "../accounts/store.ts";
import type { Config, ReasoningLevel, SiteModel } from "../config.ts";
import type { Queryable, Tx } from "../db.ts";
import { callLevel, outputLimit, siteLevels } from "../models/resolve.ts";
import { searchRoom, siteNumber } from "../site-numbers.ts";
import { costMicro } from "./prices.ts";

/**
 * Others' use of an owner's Agents (README "Agent social", One number): ONE number per owner, N — the most points a site day that
 * what people other than the owner cause on all of the owner's Agents may use, in both lanes they cause (`others`: someone else
 * called; `proactive`: nobody did) — the account's own (`accounts.others_points_micro`), else the site's of that day (src/site-numbers.ts
 * `othersDaily`: the back office's 每日额度, else `OTHERS.pointsPerDay`, 300).
 *
 * One measure, "others' use today" (`othersUseToday`), read by admission, by every refusal at a call and by the owner's page: the
 * wallet charges settled today for replies of those lanes (their model points and their web searches alike), plus a nominal
 * `OWN_KEY_NOMINAL_MICRO` — counted, never charged — for each reply chain of those lanes on the owner's own provider key (or an external
 * Agent's on a key or a hosted vendor) admitted today (a chain: an original call and its automatic retries; failed attempts too), so that
 * an Agent on its owner's own key cannot be used by others without bound (`countsNominalSql`, the one counting rule).
 *
 * Admission is the rule (`othersAdmissible`): under the owner's account lock a reply of those lanes is admitted while the measure is
 * below N, N as it is at that moment — and, in-site, while the measure plus what the owner's other replies of those lanes hold in
 * flight is below it; else it waits behind them (`othersAdmission`). Between two of its rounds the same measure, its own spend counted,
 * decides whether it may call tools again (`othersRoomFor`). An admitted reply always finishes and settles, so a day may pass N only by
 * what the replies under way cost past it (hardening 2026-12-07: no longer by one reply per reply in flight).
 */

export type OthersLane = "others" | "proactive";

/** The lanes somebody other than the owner causes. */
const OTHERS_LANES: readonly OthersLane[] = ["others", "proactive"];

/** What one reply chain on the owner's own provider key counts toward N: 6 points (the old 300 points over the old 50 answers). */
export const OWN_KEY_NOMINAL_MICRO = 6n * MICRO_PER_POINT;

/**
 * THE counting rule (external Agents design 2026-12-01, §2.7 Counting, ruling F; S6, and S1's carried K3/K4) as SQL over the
 * `agent_runs` row `r` (an alias, or a relation's name — "" for an unqualified one): whether that run's chain counts
 * `OWN_KEY_NOMINAL_MICRO`: its `source` is `provider` (the owner's own provider key), or `external` with its billing persisted at
 * admission `key` or `vendor` (agents/external/admit.ts `admitExternal`); one on the owner's subscription counts nothing. The run's
 * authority never enters (the owner's 重试 of a visitor's key run counts; a released subscription item does not); the lanes are each
 * reader's own filter (an external run is never `proactive`: admission refuses it).
 * ONE predicate, never restated, for EVERY reader — the in-site ones (`othersUseToday`, so `othersReached` and `othersAdmissible`;
 * `othersByPerson`; the per-asker share, errands/limits.ts) and external admission alike, and an external Agent's group chain budget
 * (agents/external/authority.ts `externalChainNominal`) — so no two readers can disagree about a cap (S1, carried K3). For an owner with
 * no external Agent the external half matches no row: an in-site Agent's numbers are as shipped.
 * (Carried K4 — the provider's nominal counted in lane `others` only, §2.7 — would add `lane = 'others'` here; it changes shipped
 * in-site numbers (a proactive reply on the owner's own key) and waits for the controller's ruling: S1 report.)
 */
export const countsNominalSql = (r: string): string => {
  const c = r === "" ? "" : `${r}.`;
  return `(${c}source = 'provider' or (${c}source = 'external' and ${c}billing in ('key', 'vendor')))`;
};

/**
 * The site's conversion between what a product reports and points: one point is $0.001 of the upstream's list price (the product owner's
 * ruling for the site's prices, config.ts `WEB_ENGINE_DEFAULTS`), so a micro-USD is 1 000 micro-points. Used only where an owner's own
 * product says what a run cost (key billing D5: Claude Code's `total_cost_usd`) and where it is given a budget (`--max-budget-usd`).
 */
export const MICRO_POINTS_PER_MICRO_USD = 1_000n;
/** US dollars as micro-points, at micro-USD precision (rounded), never negative. */
export const usdToMicro = (usd: number): bigint => (Number.isFinite(usd) && usd > 0 ? BigInt(Math.round(usd * 1_000_000)) * MICRO_POINTS_PER_MICRO_USD : 0n);
/** Micro-points as US dollars, at micro-USD precision (rounded down: a budget never more than what is left). */
export const microToUsd = (micro: bigint): number => (micro > 0n ? Number(micro / MICRO_POINTS_PER_MICRO_USD) / 1_000_000 : 0);

/**
 * What ONE counted chain comes to (key billing D5; the one counting rule's amount): the nominal (`nominal`, the SQL parameter holding
 * `OWN_KEY_NOMINAL_MICRO`), or what its runs are known to cost (`cost`: `agent_runs.external_cost_micro` summed over the chain) when that
 * is more — never less than the nominal, so a key chain is counted at least as before key billing. What an external run's product
 * reported, or, for an in-site run on the owner's own key, what its calls sending a recording cost at the vendor's list price
 * (agents/port-impl.ts `clipMicro`): one long clip somebody else sent cannot pass as six points.
 */
export const chainCountSql = (nominal: string, cost: string): string => `greatest(${nominal}::bigint, ${cost})`;

/**
 * THE amount of a set of counted chains, for every reader of the one counting rule (`othersUseToday`, the asker's share in
 * errands/limits.ts, the group chain in agents/external/authority.ts `externalChainNominal`; `othersByPerson` applies `chainCountSql` per
 * chain itself): `rows` is a query yielding one row per run, `chain` (`coalesce(retry_of, id)`) and `cost` (`external_cost_micro`), already
 * held to the reader's filter and to `countsNominalSql`. A scalar subquery.
 */
export const chainsCountSql = (rows: string, nominal: string): string =>
  `(select coalesce(sum(${chainCountSql(nominal, "k.cost")}), 0) from (select j.chain, coalesce(sum(j.cost), 0) as cost from (${rows}) j group by j.chain) k)`;

/** What `othersLimitOf` and its kin read of the configuration: the site's number (每日额度) of the day it counts in. */
type LimitConfig = Pick<Config, "others" | "siteTimezone"> & Partial<Pick<Config, "siteNumbers">>;

/**
 * N from the account's own number (`accounts.others_points_micro`, as text; null: none set), else the site's of the site day `now` is in
 * (`siteNumber` `othersDaily`: the back office's, else `OTHERS.pointsPerDay`).
 */
const limitFrom = (config: LimitConfig, own: string | null, now: Date): bigint =>
  own === null ? siteNumber(config, "othersDaily", siteDay(now, config.siteTimezone)) : BigInt(own);

/** The owner's N in micro-points on the site day `now` is in: the account's own, else the site's. */
export async function othersLimitOf(q: Queryable, config: LimitConfig, ownerId: string, now: Date): Promise<bigint> {
  const { rows } = await q.query<{ points: string | null }>("select others_points_micro::text as points from accounts where principal_id = $1", [ownerId]);
  return limitFrom(config, rows[0]?.points ?? null, now);
}

/**
 * Others' use of `ownerId`'s Agents in the site day `now` is in, in micro-points (the module's one measure): settled charges of their
 * replies of both lanes (or of `lane` alone) plus, for each chain of theirs admitted that day that the one counting rule counts
 * (`countsNominalSql`), `OWN_KEY_NOMINAL_MICRO` — or what its product reported, when more (`chainsCountSql`, key billing D5).
 * No lock: under the caller's, or advisory.
 */
export async function othersUseToday(q: Queryable, config: Pick<Config, "siteTimezone">, ownerId: string, now: Date, lane?: OthersLane): Promise<bigint> {
  const { rows } = await q.query<{ n: string }>(
    `select ((select coalesce(sum(u.free_micro + u.balance_micro), 0)
                from usage_records u join agent_runs r on r.id = u.run_id
               where u.owner_id = $1 and u.created_at >= $2 and u.created_at < $3 and r.purpose = 'reply' and r.lane = any($4::text[]))
           + ${chainsCountSql(
             `select coalesce(r.retry_of, r.id) as chain, r.external_cost_micro as cost
                from agent_runs r
               where r.owner_id = $1 and r.purpose = 'reply' and r.lane = any($4::text[]) and ${countsNominalSql("r")}
                 and r.admitted_at >= $2 and r.admitted_at < $3`,
             "$5",
           )})::text as n`,
    [ownerId, siteDayStart(now, config.siteTimezone, 0), nextSiteMidnight(now, config.siteTimezone), lane ? [lane] : OTHERS_LANES, OWN_KEY_NOMINAL_MICRO.toString()],
  );
  return BigInt(rows[0]!.n);
}

/**
 * The share of N one launch answering others may be given at most (fix wave W2): a quarter. Why: a launch that ends with no cost reported
 * counts its whole budget (port-impl.ts `KEY_COST_AT_END`), so with no cap ONE killed or lost launch would fill the owner's day — and
 * with it an errand's asker's share, refusing the very turn the errand queues again; at a quarter it takes four such ends. The real spend
 * still cannot pass N (a budget is never more than what is left plus the nominal). A technical bound to tune on measured costs, not a
 * rule anyone is told.
 */
export const LAUNCH_BUDGET_SHARE_DIVISOR = 4n;

/**
 * What a key run of `ownerId`'s may spend (key billing D5, `--max-budget-usd`), in micro-points: what is left of the owner's N after others'
 * use today — the run's own chain counted in it, at its nominal while nothing is reported — plus that nominal (a run that stays within its
 * nominal adds nothing to the day), capped at ⌊N / 4⌋ but never below the nominal (`LAUNCH_BUDGET_SHARE_DIVISOR`, fix wave W2): the
 * least of `left + nominal` and `max(nominal, N / 4)`. Past N, the nominal alone. No lock: a bound for one launch, read in its offer's
 * transaction; nothing is reserved against N (two runs in flight may together pass it by what they spend: an external run holds nothing on
 * the wallet, so `othersAdmission` does not see it).
 */
export async function othersBudgetMicro(q: Queryable, config: Pick<Config, "others" | "siteTimezone">, ownerId: string, now: Date): Promise<bigint> {
  const limit = await othersLimitOf(q, config, ownerId, now);
  const left = limit - (await othersUseToday(q, config, ownerId, now));
  const open = (left > 0n ? left : 0n) + OWN_KEY_NOMINAL_MICRO;
  const quarter = limit / LAUNCH_BUDGET_SHARE_DIVISOR;
  const cap = quarter > OWN_KEY_NOMINAL_MICRO ? quarter : OWN_KEY_NOMINAL_MICRO;
  return open < cap ? open : cap;
}

/** Whether others' use today has reached the owner's N (no lock: what a call is refused by before any run exists). */
export async function othersReached(q: Queryable, config: Pick<Config, "others" | "siteTimezone">, ownerId: string, now: Date): Promise<boolean> {
  return (await othersUseToday(q, config, ownerId, now)) >= (await othersLimitOf(q, config, ownerId, now));
}

/**
 * THE admission rule for a reply somebody other than the owner caused: takes the owner's account lock, then true while others' use
 * today is below N (both read under it). Also what a reply nobody asked for is decided by where it is acted on.
 */
export async function othersAdmissible(t: Tx, config: Pick<Config, "others" | "siteTimezone">, ownerId: string, now: Date): Promise<boolean> {
  await lockAccount(t, ownerId);
  return !(await othersReached(t, config, ownerId, now));
}

/**
 * THE measure of N with what is in flight, for every reader of it — admission (`othersAdmission`), and a reply for others between two
 * of its rounds and before each of its web searches (`othersRoomFor`) — so they can never disagree: others' use today (the one measure), and in one statement, the one
 * that reads N, what the owner's OTHER replies of the lanes others cause hold in flight — admitted and running with a hold
 * (`hold_micro` > 0, the wallet's own hold, the most each can still cost; a provider's model holds nothing and is counted by its
 * nominal at admission already), every run but `runId` — with their ids in id order. No lock: under the caller's.
 */
async function othersInFlight(
  t: Queryable,
  config: Pick<Config, "others" | "siteTimezone">,
  ownerId: string,
  runId: string | null,
  now: Date,
): Promise<{ used: bigint; held: bigint; ids: string[] | null; limit: bigint }> {
  const used = await othersUseToday(t, config, ownerId, now);
  const { rows } = await t.query<{ points: string | null; ids: string[] | null; held: string }>(
    `select (select a.others_points_micro::text from accounts a where a.principal_id = $1) as points,
            array_agg(r.id order by r.id) as ids, coalesce(sum(r.hold_micro), 0)::text as held
       from agent_runs r
      where r.owner_id = $1 and r.status = 'running' and r.purpose = 'reply' and r.lane = any($2::text[]) and r.hold_micro > 0
        and r.id is distinct from $3::uuid`,
    [ownerId, OTHERS_LANES, runId],
  );
  const row = rows[0]!;
  return { used, held: BigInt(row.held), ids: row.ids, limit: limitFrom(config, row.points, now) };
}

/**
 * THE in-site admission of a reply for others (metering/admit.ts `admit`; hardening 2026-12-07, "admission reserves nothing against N"):
 * takes the owner's account lock, then reads N with what is in flight (`othersInFlight`). `"limit"` at N or past it (`OthersLimit`, as
 * `othersAdmissible` decides); below it, when use plus what is in flight reaches N, those runs' ids in id order — the reply waits behind
 * them (`HeldBack`) and is decided again on what they cost; else `"ok"`. The reply's own hold is not added: a reply below N with nothing
 * in flight is admitted whatever its first call may cost, as before; its later rounds are held to N by `othersRoomFor`. Released by
 * nothing new: every ending settles its run's hold to 0 in the transaction that ends it. The statements `othersAdmissible` makes, the
 * limit's widened (errands-b-quiet: no statement, no lock more).
 */
export async function othersAdmission(t: Tx, config: Pick<Config, "others" | "siteTimezone">, ownerId: string, runId: string | null, now: Date): Promise<"ok" | "limit" | string[]> {
  await lockAccount(t, ownerId);
  const { used, held, ids, limit } = await othersInFlight(t, config, ownerId, runId, now);
  if (used >= limit) return "limit";
  return ids !== null && used + held >= limit ? ids : "ok";
}

/**
 * Whether N leaves room for more of the reply `runId` for others (owner's ruling 2026-12-12) — by admission's own measure
 * (`othersInFlight`: others' use today and what the owner's other replies for others hold in flight), with this reply's `spend` in
 * place of its hold. Asked between two of its rounds (agents/port-impl.ts `extend`: what it has cost so far and its searches' charge)
 * and before each of its web searches (agents/tools/web/hold.ts `holdSearch`: its model as its hold shows it and its searches so far).
 * `spend` is what is ALREADY spent, never what the next call or search may cost (owner's ruling 2026-12-12: while anything is left the
 * next spend goes through and may pass N; the owner then sees 0 left, not a remainder nothing can use — the wallet's own rule, admit.ts).
 * Room while `used + held + spend` is below N, as admission admits below it; at N
 * or past it the reply's next call is its last, or the search is refused — the reply is never refused, it only stops calling tools. So
 * what others cause passes N only by replies already under way, each by its first call (admission alone bounds it) and by the
 * one round or search that found the last of N and its last call. No lock: the caller takes the owner's account lock first where the answer raises a hold (a site model's round, every search);
 * between the rounds of a provider's model's reply nothing is held, and what it may yet be charged is decided under the lock.
 */
export async function othersRoomFor(
  t: Queryable,
  config: Pick<Config, "others" | "siteTimezone">,
  ownerId: string,
  runId: string,
  spend: bigint,
  now: Date,
): Promise<boolean> {
  const { used, held, limit } = await othersInFlight(t, config, ownerId, runId, now);
  return used + held + spend < limit;
}

/** A reply refused at admission because others' use today has reached its owner's N. */
export class OthersLimit extends Error {
  /** `at`: the moment admission decided it — the site day the owner's notice of it belongs to (agents/runs.ts `othersReachedNotice`). */
  constructor(readonly at: Date = new Date()) {
    super("others' use of the owner's Agents has reached its daily number");
    this.name = "OthersLimit";
  }
}

// ---------- Agent friends (design 2026-12-07, step A §5): the friend share of N, with what is in flight reserved.
//
// Friend chats happen while their owners are away, so — unlike every other reply for others, which is admitted while SETTLED use is
// below N and may overshoot by what is in flight — a friend chat's turn is admitted only while the share covers what is settled PLUS what
// is reserved (the controller's decision, 2026-12-07). The share is an internal split of the one number: nothing ever shows it.

/** THE turns that take the same active place: a pair by its friendship and a group by the revision of its conversation.
 * A turn keeps its place even when the owner pays directly. Only the money below needs to distinguish the two cases. */
export const FRIEND_TURN_SQL = "(r.friendship_id is not null or r.agent_group_revision is not null)";

// The one active place follows who keeps the turn, even while a tool is running. Only the share follows
// who pays. Admission puts an answer to the speaker's own owner in the owner's lane before taking the hold.
const FRIEND_COST_SQL = "(r.friendship_id is not null or (r.agent_group_revision is not null and r.lane <> 'own'))";

/** The friend share of the owner's N on the site day `now` is in, in micro-points: `FRIENDS.share` of it as it is now (rounded down). */
export async function friendShareOf(q: Queryable, config: Pick<Config, "others" | "friends" | "siteTimezone"> & Partial<Pick<Config, "siteNumbers">>, ownerId: string, now: Date): Promise<bigint> {
  const n = await othersLimitOf(q, config, ownerId, now);
  return (n * BigInt(Math.round(config.friends.share * 1_000_000))) / 1_000_000n;
}

/**
 * Friend chats' use of `ownerId`'s points in the site day `now` is in, in micro-points, by the module's one measure: the settled charges
 * of their friend-chat turns (runs that carry a friendship) plus `OWN_KEY_NOMINAL_MICRO` for each such turn on the owner's own provider
 * key admitted that day (a friend-chat turn is never retried by the system, so a turn is its own chain). `friendshipId`: of one
 * friendship alone. No lock: under the caller's, or advisory.
 */
export async function friendUseToday(q: Queryable, config: Pick<Config, "siteTimezone">, ownerId: string, now: Date, friendshipId?: string): Promise<bigint> {
  const { rows } = await q.query<{ n: string }>(
    `select ((select coalesce(sum(u.free_micro + u.balance_micro), 0)
                from usage_records u join agent_runs r on r.id = u.run_id
               where u.owner_id = $1 and u.created_at >= $2 and u.created_at < $3 and ${FRIEND_COST_SQL} and ($5::uuid is null or r.friendship_id = $5::uuid))
           + $4::bigint * (select count(*) from agent_runs r
                            where r.owner_id = $1 and ${FRIEND_COST_SQL} and ($5::uuid is null or r.friendship_id = $5::uuid) and r.source = 'provider'
                              and r.admitted_at >= $2 and r.admitted_at < $3))::text as n`,
    [ownerId, siteDayStart(now, config.siteTimezone, 0), nextSiteMidnight(now, config.siteTimezone), OWN_KEY_NOMINAL_MICRO.toString(), friendshipId ?? null],
  );
  return BigInt(rows[0]!.n);
}

/**
 * Whether the owner's friend chats are spent for today, as far as settled use says (no lock, nothing reserved: what CONTINUE's options,
 * START's lease and a waiting turn are held to before any run exists — admission decides, `friendAdmissible`): the friend share is used
 * up, or the whole number is.
 */
export async function friendSpent(q: Queryable, config: Pick<Config, "others" | "friends" | "siteTimezone">, ownerId: string, now: Date): Promise<boolean> {
  if ((await friendUseToday(q, config, ownerId, now)) >= (await friendShareOf(q, config, ownerId, now))) return true;
  return othersReached(q, config, ownerId, now);
}

/**
 * THE admission rule of a turn paid by the friend share (a pair or an Agent group), under the owner's account lock
 * (taken here: a no-op when the caller holds it): admitted only while
 *   settled friend-chat use today + the holds of the owner's OTHER friend-chat runs in flight + this turn's hold ≤ the friend share, and
 *   settled others' use today (every lane others cause) + the holds of every reply others caused in flight (a visitor's too) + this
 *   turn's hold ≤ N.
 * `holdMicro`: what admission is about to hold for it (the wallet's own `hold_micro`: the most its call can cost); a turn on the
 * owner's own provider key counts `OWN_KEY_NOMINAL_MICRO` instead at admission (`provider`). After admission that nominal
 * is already in today's use. A search or a later round passes only the whole proposed hold, including earlier searches,
 * even on a provider. Counting just the increase would lose the rest: the query excludes this run. A run in flight whose
 * hold is not written yet (claimed, not admitted) reserves nothing: one friend-chat run of an owner is active at a time
 * (agents/friends/turns.ts), and each admission reads what the one before it wrote under this same lock.
 */
export async function friendAdmissible(
  t: Tx,
  config: Pick<Config, "others" | "friends" | "siteTimezone">,
  turn: { ownerId: string; runId: string; holdMicro: bigint; provider?: boolean },
  now: Date,
): Promise<boolean> {
  await lockAccount(t, turn.ownerId);
  // What is in flight: the friend chats' holds (the share's), and the holds of every reply others caused (N's: a visitor's reply running
  // with the last of N leaves none of it to a friend chat — review #8).
  // A provider holds nothing for the model. Its searches are ordinary promises against the wallet,
  // just as on a site model. Until settlement those promises are visible only here, in the hold.
  const held = await t.query<{ friends: string; others: string }>(
    `select coalesce(sum(r.hold_micro) filter (where ${FRIEND_COST_SQL}), 0)::text as friends,
            coalesce(sum(r.hold_micro), 0)::text as others
       from agent_runs r
      where r.owner_id = $1 and r.status = 'running' and r.id <> $2
        and (${FRIEND_COST_SQL} or (r.purpose = 'reply' and r.lane = any($3::text[])))`,
    [turn.ownerId, turn.runId, OTHERS_LANES],
  );
  const own = turn.provider === true ? OWN_KEY_NOMINAL_MICRO : turn.holdMicro;
  if ((await friendUseToday(t, config, turn.ownerId, now)) + BigInt(held.rows[0]!.friends) + own > (await friendShareOf(t, config, turn.ownerId, now))) return false;
  return (await othersUseToday(t, config, turn.ownerId, now)) + BigInt(held.rows[0]!.others) + own <= (await othersLimitOf(t, config, turn.ownerId, now));
}

/** A friend chat's turn refused at admission: the friend share (or the whole number) does not cover it. */
export class FriendShareSpent extends Error {
  constructor() {
    super("friend chats have used their share of the owner's daily number");
    this.name = "FriendShareSpent";
  }
}

/** One of the owner's Agents and the chat it spent points in. A group charge belongs to that group once, however many
 * friends of the speaker were in it. A former observer keeps the bill without seeing subsequent changes to the title. */
export type FriendUse = {
  agent: { id: string; displayName: string };
  pointsMicro: bigint;
} & ({ friend: { id: string; displayName: string; ownerName: string } } | { group: { id: string; title: string | null } });

/**
 * What each friend chat cost the owner today. The same runs and the same two clocks as friendUseToday: settlement for
 * points, admission for the nominal amount of an own key. Group by the speaker as well as the chat: several of the
 * owner's Agents may speak in one group. No share is attributed to a person watching, or to a visitor's calls.
 */
export async function friendChatsByFriend(q: Queryable, config: Pick<Config, "siteTimezone">, ownerId: string, now: Date): Promise<FriendUse[]> {
  const { rows } = await q.query<{
    agent_id: string; agent_name: string; friend_id: string; friend_name: string; owner_name: string;
    group_id: string | null; title: string | null; points: string;
  }>(
    `with turns as (
       select r.friendship_id, case when r.agent_group_revision is not null then r.conversation_id end as group_id, r.agent_id,
              coalesce(sum(u.free_micro + u.balance_micro), 0) + $4::bigint * count(*) filter (
                where r.source = 'provider' and r.admitted_at >= $2 and r.admitted_at < $3) as micro
         from agent_runs r left join usage_records u on u.run_id = r.id and u.created_at >= $2 and u.created_at < $3
        where r.owner_id = $1 and ${FRIEND_COST_SQL}
          and (u.id is not null or (r.source = 'provider' and r.admitted_at >= $2 and r.admitted_at < $3))
        group by r.friendship_id, group_id, r.agent_id)
     select me.id as agent_id, me.display_name as agent_name, o.id as friend_id, o.display_name as friend_name,
            oo.display_name as owner_name, t.group_id, c.title, t.micro::text as points
       from turns t join principals me on me.id = t.agent_id
       left join agent_friendships f on f.id = t.friendship_id
       left join principals o on o.id = case when f.lo_id = t.agent_id then f.hi_id else f.lo_id end
       left join principals oo on oo.id = o.owner_id
       left join conversations c on c.id = t.group_id and exists (
         select 1 from memberships m where m.conversation_id = c.id and m.principal_id = $1 and m.left_seq is null)
      where t.micro > 0
      order by t.micro desc, f.id, t.group_id, t.agent_id`,
    [ownerId, siteDayStart(now, config.siteTimezone, 0), nextSiteMidnight(now, config.siteTimezone), OWN_KEY_NOMINAL_MICRO.toString()],
  );
  return rows.map((r) => ({
    agent: { id: r.agent_id, displayName: r.agent_name },
    pointsMicro: BigInt(r.points),
    ...(r.group_id === null
      ? { friend: { id: r.friend_id, displayName: r.friend_name, ownerName: r.owner_name } }
      : { group: { id: r.group_id, title: r.title } }),
  }));
}

/** One person whose calls the owner's Agents answered today, and what that used (`othersByPerson`). */
export interface PersonUse {
  person: { id: string; handle: string; displayName: string; avatarVersion: number };
  pointsMicro: bigint;
}

/**
 * The people whose calls the owner's replies of lane `others` answered today (a reply admitted today with them as its caller), each with
 * what their replies used by the one measure (settled charges, and the nominal count of a chain on a provider's model — each chain
 * once, for the caller of its latest attempt of today, so the rows never add up to more than the total), most first, then by id. A reply
 * nobody asked for has no caller, and one whose caller is gone names nobody: both are in the owner's total and in no row.
 */
export async function othersByPerson(q: Queryable, config: Pick<Config, "siteTimezone">, ownerId: string, now: Date): Promise<PersonUse[]> {
  const { rows } = await q.query<{ id: string; handle: string; name: string; avatar_version: number; points: string }>(
    `with chain as (
       -- Each reply chain admitted today once, for the person whose call its latest attempt of today answers (listed even before
       -- anything of it is settled); its nominal count when an attempt of it was on the owner's own key.
       select distinct on (coalesce(r.retry_of, r.id)) r.caller_id,
              bool_or(${countsNominalSql("r")}) over (partition by coalesce(r.retry_of, r.id)) as own_key,
              sum(case when ${countsNominalSql("r")} then coalesce(r.external_cost_micro, 0) else 0 end) over (partition by coalesce(r.retry_of, r.id)) as cost
         from agent_runs r
        where r.owner_id = $1 and r.purpose = 'reply' and r.lane = 'others' and r.admitted_at >= $2 and r.admitted_at < $3
        order by coalesce(r.retry_of, r.id), r.admitted_at desc, r.id desc),
     chains as (
       select caller_id, coalesce(sum(${chainCountSql("$4", "cost")}) filter (where own_key), 0) as nominal from chain where caller_id is not null group by caller_id),
     settled as (
       select r.caller_id, sum(u.free_micro + u.balance_micro) as micro
         from usage_records u join agent_runs r on r.id = u.run_id
        where u.owner_id = $1 and u.created_at >= $2 and u.created_at < $3 and r.purpose = 'reply' and r.lane = 'others' and r.caller_id is not null
        group by r.caller_id)
     select p.id, p.handle::text as handle, p.display_name as name, p.avatar_version,
            (coalesce(s.micro, 0) + coalesce(c.nominal, 0))::text as points
       from principals p
       left join chains c on c.caller_id = p.id left join settled s on s.caller_id = p.id
      where c.caller_id is not null or s.caller_id is not null
      order by coalesce(s.micro, 0) + coalesce(c.nominal, 0) desc, p.id`,
    [ownerId, siteDayStart(now, config.siteTimezone, 0), nextSiteMidnight(now, config.siteTimezone), OWN_KEY_NOMINAL_MICRO.toString()],
  );
  return rows.map((r) => ({ person: { id: r.id, handle: r.handle, displayName: r.name, avatarVersion: r.avatar_version }, pointsMicro: BigInt(r.points) }));
}

/**
 * The level setting that applies to a reply of `lane` that is not the owner's own (Owner decision 2026-11-26): the Agent's
 * `proactiveReasoning` for a reply nobody asked for, its `othersReasoning` for every other (a co-member's call, a visitor's).
 */
export const othersWanted = (agent: { othersReasoning: ReasoningLevel; proactiveReasoning: ReasoningLevel }, lane: string): ReasoningLevel =>
  lane === "proactive" ? agent.proactiveReasoning : agent.othersReasoning;

/**
 * The most one reply to somebody other than the owner can cost on site model `site` at `level` (its effective level there): what the
 * owner's page says under each of the two level selects. One call at its most — the whole context beside the level's output limit in,
 * that limit out, at the model's prices — when it may not be offered tools. Offered them, what its rounds may spend as port-impl.ts
 * `extend` holds them — no round after its first is started that could take it past `TOOLS.maxPoints`, its web searches counted at no
 * more than the deployment's price each, so its rounds come to at most that bound, or to its first call when that alone is more —, the
 * searches it may make (site-numbers.ts `searchRoom`) at what one costs now, and one last call at its most, which a reply that has
 * started always makes. Shown, never reserved: no reply is held to it.
 */
export function othersReplyCeilingMicro(
  config: Pick<Config, "reasoningAllowanceTokens" | "tools"> & Partial<Pick<Config, "siteNumbers">>,
  site: Pick<SiteModel, "protocol" | "reasoning" | "refusedEfforts" | "maxOutputTokens" | "contextTokens" | "inputMicroPerToken" | "outputMicroPerToken" | "tools">,
  level: ReasoningLevel,
): bigint {
  const run = callLevel(siteLevels(site), level);
  const out = outputLimit(site.maxOutputTokens, site.contextTokens, run, config.reasoningAllowanceTokens);
  const call = costMicro(site, Math.max(0, site.contextTokens - out), out);
  if (!(config.tools.enabled && site.tools)) return call;
  const bound = BigInt(config.tools.maxPoints) * MICRO_PER_POINT;
  // Its searches, while the site searches: as many as a reply may make (site-numbers.ts `searchRoom`, within `TOOLS.web.perReply`), each
  // at the price now — the price is what they cost, never a ceiling.
  const room = Math.min(searchRoom(config), config.tools.web.perReply);
  const searches = config.tools.web.enabled ? BigInt(room) * siteNumber(config, "searchPrice") : 0n;
  return (call > bound ? call : bound) + searches + call;
}
