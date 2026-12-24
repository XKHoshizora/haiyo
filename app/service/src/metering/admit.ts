import { ledgerForMoney } from "../images/settings.ts";
import { lockAccount, memoryUsedToday, nextSiteMidnight, siteDay } from "../accounts/store.ts";
import type { Config } from "../config.ts";
import type { Queryable, Tx } from "../db.ts";
import { AppError } from "../errors.ts";
import { routeOf, type Resolved } from "../models/resolve.ts";
import { runPartyDisabledSql } from "../principals/active.ts";
import { siteNumber } from "../site-numbers.ts";
import { othersAdmission, OthersLimit, type OthersLane } from "./others.ts";
import { anyLeft, extendRound, fitsAllowance, holders, start, type PayClass, type Spent } from "./pool.ts";
import { costsNothing, maxCostMicro } from "./prices.ts";
import { classOf, lockPots, modelPartOf, POOL_COLUMNS, readParts, rowOf, shareOf, type PoolColumns } from "./wallet.ts";

/**
 * Admission (spec 6.4; wallet v3, .superpowers/sdd/2026-11-22-polish/design-wallet-v3.md): before a site-model call, in
 * one transaction under the owner's account lock, decide the call's class and hold the most it can cost against the
 * owner's pots together — today's free allowance (A) and the points balance (B) — until it is settled (settle.ts), where
 * the charge is split between them; a memory call (purpose `memory`) holds against the memory allowance the site pays
 * (`MEMORY.freeDailyPoints`), never the other two. A run's hold counts while the run is `running`; settle it before, or
 * in the transaction that, moves it out of `running`. Settlement charges no call more than it held.
 *
 * The class (`classSql`, the one rule; recorded as the run's `charge_to`): a free-tier model's calls are `free` — the
 * allowance first, then the balance (pool class `AB`); a paid-tier model's are `balance` — the balance only (`B`): the
 * allowance never pays a paid-tier model round. A tool's priced call (the web search) is `AB` whatever the model's tier.
 *
 * The pool (pool.ts, read through wallet.ts): a running run's hold is parts — what the checks promised (the pots are
 * guaranteed to cover it) and what it took beyond them (`over`, promised to nobody). A new part is promised at most what
 * keeps every promise covered (`room`): an `AB` part checks A + B⁺ against every promise, a `B` part B⁺ too.
 *
 * Money that does not block (Task H; README "Metering", The debt bound). A call starts while something is left of its
 * class (A + B⁺ for a free-tier model, B for a paid one), however large its hold:
 * - it fits beside every other promise, the capacities scaled by `HOLDS.maxOpenShare`: promised whole;
 * - it is alone on its pots (no other running run holds on a pot it shares): it starts whatever its hold, promised what fits
 *   and over the rest;
 * - else it is held back (`HeldBack`): its run goes back to `queued` until one of the calls it waited for has ended
 *   (agents/port-impl.ts `begin`, `claimNext`); a persona draft, whose owner waits at the page, never waits: 503 `busy` at once
 *   (security review S2, finding 2: past what is left only alone, as a reply).
 * A reply that offers tools makes several calls on one admission; before each after its first, extension (`raiseHold`)
 * holds what the reply has cost so far — at most what it held for its calls: an upstream that reports more is wrong and
 * the rest is forgiven — and the most of that call, promised what fits beside the other promises and over the rest; once
 * what the reply has SPENT leaves nothing of what it may use, that call is its last — never refused. What becomes of
 * an over at settlement is the tier's (settle.ts): a free-tier one is forgiven (what could not be reserved at the time is
 * on the site), a paid-tier one is the reply's own debt on the balance. On `AB` a reply offered tools holds, from its
 * admission, room for its last call too (the most one call of its model can cost), renewed a round at a time: so a reply
 * passes what it may use by at most the call that used the last of it and its last call.
 * (tests/metering-concurrency.test.ts, tests/money-blocking.test.ts, tests/money-wallet.test.ts.)
 *
 * Lock order: the run row (admitRun, settle), then the `accounts` row. Neither function locks a conversation or an
 * `agents` row: callers that need those take them first.
 */

/**
 * A reply whose hold, beside what the owner's other running calls hold on the pots it would use, would pass what
 * `HOLDS.maxOpenShare` lets them hold: it waits for one of `behind` (those calls' run ids) to end. Thrown by `admit`, under
 * the account lock, before anything is written.
 */
export class HeldBack extends Error {
  constructor(
    readonly behind: readonly string[],
    /** Its class (`held_back_on`): `any` a free-tier reply (it may use either pot), `balance` a paid-tier one; `free` only on the old code's rows. */
    readonly on: "free" | "balance" | "any",
  ) {
    super("admission: the holds of the owner's other running calls leave no room for this one now");
    this.name = "HeldBack";
  }
}

/**
 * The run's owner is a person an operator disabled (停用账号, `principals.disabled_at`; design §3, boundary Admission): no call of theirs
 * — a reply of any lane of their Agents', a persona draft, a memory call — is admitted. Thrown by `admitRun` under the run's row lock,
 * before anything is written. A reply ends `access_ended` (agents/port-impl.ts `admissionRefused`); an owner call is not started.
 */
export class AccountDisabled extends AppError {
  constructor() {
    super(403, "account_disabled");
    this.name = "AccountDisabled";
  }
}

export type ChargeTo = "free" | "balance" | "memory";

/** Where a call's cost goes (null: a provider model, which costs nothing) and what it holds meanwhile. */
export interface Admission {
  /** Its class: `free` (allowance, then balance), `balance` (balance only), `memory`; null a provider model. */
  chargeTo: ChargeTo | null;
  holdMicro: bigint;
  /**
   * Of `holdMicro`, the room a reply offered tools keeps on `AB` for its last call (`admit`'s `lastCallMicro`); absent when
   * none is kept.
   */
  reserveMicro?: bigint;
  /** Of `holdMicro`, what was held beyond what the pots could cover (a reply that started alone, or a draft); absent when nothing. */
  overMicro?: bigint;
}

/** What the owner's running memory calls hold against the memory allowance. */
export async function readMemoryHold(q: Queryable, ownerId: string): Promise<bigint> {
  const { rows } = await q.query<{ held: string }>(
    "select coalesce(sum(hold_micro), 0)::text as held from agent_runs where owner_id = $1 and status = 'running' and charge_to = 'memory'",
    [ownerId],
  );
  return BigInt(rows[0]!.held);
}

/**
 * What is left of the memory allowance of the site day `now` is in: the allowance of that day (`siteNumber` `memoryDaily`) less what is
 * used and what running calls hold.
 */
export async function memoryLeft(q: Queryable, config: Pick<Config, "siteTimezone" | "memory"> & Partial<Pick<Config, "siteNumbers">>, ownerId: string, now: Date): Promise<bigint> {
  const allowance = siteNumber(config, "memoryDaily", siteDay(now, config.siteTimezone));
  return allowance - (await memoryUsedToday(q, ownerId, now, config.siteTimezone)) - (await readMemoryHold(q, ownerId));
}

/** SQL expressions (columns or bound values) for what the class rule below reads. */
export interface SourceCols {
  /** Boolean: the model is free-tier (a site model without a tier is paid). */
  freeTier: string;
  /** Today's free allowance less what is used, holds aside. */
  freeLeft: string;
  /** The balance. */
  balance: string;
}

/** Whether a call may start at all, holds aside: something is left of what its class may use. Null: nothing (refused). */
export const anySourceSql = (c: SourceCols): string =>
  `(case when ${c.freeTier} and ${c.freeLeft} > 0 then 'free' when ${c.balance} > 0 then 'balance' end)`;

/**
 * THE class rule, written once as SQL and used by admission (`classOfCall`), by the queue's prediction of a queued reply's
 * class (agents/port-impl.ts `claimNext`) and by the usage page, so they cannot differ: the `charge_to` the call would be
 * admitted on — `free` a free-tier model (A + B⁺ > 0), `balance` a paid-tier one (B > 0) — or null when nothing is left
 * of what it may use (refused, 402 `no_quota`).
 */
export const classSql = (c: SourceCols): string => `(case when ${anySourceSql(c)} is null then null when ${c.freeTier} then 'free' else 'balance' end)`;

/** The class rule on the owner's figures. */
export async function classOfCall(q: Queryable, f: { freeTier: boolean; freeLeft: bigint; balance: bigint }): Promise<"free" | "balance" | null> {
  const cols: SourceCols = { freeTier: "$1::boolean", freeLeft: "$2::bigint", balance: "$3::bigint" };
  const { rows } = await q.query<{ cls: "free" | "balance" | null }>(`select ${classSql(cols)} as cls`, [f.freeTier, f.freeLeft.toString(), f.balance.toString()]);
  return rows[0]!.cls;
}

/** What `held_back_on` a reply of class `cls` waits on (migration 054's values). */
const waitsOn = (cls: PayClass): "any" | "balance" => (cls === "AB" ? "any" : "balance");

/**
 * THE condition that `o` is an older reply of `q`'s owner still waiting with a mark (held back, not admitted yet: queued,
 * or claimed again and not admitted), whose turn `q` must respect — the owner's own reply (lane `own`) never behind one
 * someone else called for. Written once, for the queue (agents/port-impl.ts `claimNext`) and admission alike.
 */
export const olderMarkSql = (o: string, q: string): string =>
  `(${o}.owner_id = ${q}.owner_id and ${o}.purpose = 'reply' and ${o}.held_back_on is not null
    and (${o}.status = 'queued' or (${o}.status = 'running' and ${o}.source is null))
    and (${o}.created_at, ${o}.id) < (${q}.created_at, ${q}.id)
    and (${q}.lane <> 'own' or ${o}.lane = 'own'))`;

/** Whether an older reply of the run `runId`'s owner waits on the balance (a paid reply held back, `olderMarkSql`). */
async function paidReplyWaits(t: Tx, runId: string): Promise<boolean> {
  const { rows } = await t.query<{ waits: boolean }>(
    `select exists (select 1 from agent_runs o, agent_runs q where q.id = $1 and ${olderMarkSql("o", "q")} and o.held_back_on = 'balance') as waits`,
    [runId],
  );
  return rows[0]!.waits;
}

/**
 * Admits one call on `resolved` for `ownerId` (the run `runId`, whose own row is not counted beside it), under the account
 * lock. A provider model: `{chargeTo: null, holdMicro: 0n}`, nothing locked or read. A site model holds `maxCostMicro`
 * on the pool by its class (`classSql`):
 * - nothing left of what it may use is 402 `no_quota` with `reason` `free_and_balance` (free-tier model; `resetsAt`: the
 *   next site midnight) or `balance` (paid-tier model);
 * - a reply somebody other than the owner caused (`others`: its lane, `others` or `proactive`) is first held to the owner's one number
 *   for others' use (metering/others.ts `othersAdmission`, under the account lock): at it or past it, `OthersLimit`; below it but with
 *   what the owner's other replies for others hold in flight reaching it, `HeldBack` behind them (they are decided on what they cost
 *   first); else admitted, whatever it may cost. A provider's model too: its reply counts toward the number though it
 *   costs nothing;
 * - a reply (`purpose` `reply`) starts by the pool's start rule (pool.ts `start`: it fits, scaled by `HOLDS.maxOpenShare`;
 *   or it is alone on its pots) or throws `HeldBack` with the runs it waits behind (pool.ts `holders`) and its class. On
 *   `AB` a reply also holds `lastCallMicro` (a reply offered tools: room for its last call; `reserveMicro`), counted as its
 *   hold is;
 * - a persona draft (`draft`) starts by the same start rule; where a reply would wait it is 503 `busy` (it never waits);
 * - a memory call (`memory`) on a site model takes the memory allowance and nothing else, and is 402 `no_quota` with
 *   `reason` `memory` when it is used up (unchanged).
 * The caller stores `chargeTo`, `holdMicro` and `overMicro` on the run in the same transaction (`admitRun` does).
 */
export async function admit(
  t: Tx,
  config: Pick<Config, "freeDailyMicro" | "siteTimezone" | "memory" | "holds" | "others"> & Partial<Pick<Config, "images" | "tools" | "siteNumbers">>,
  ownerId: string,
  resolved: Pick<Resolved, "source" | "tier" | "price" | "call">,
  inputTokensEstimate: number,
  now: Date,
  purpose: "reply" | "draft" | "memory" = "reply",
  lastCallMicro = 0n,
  runId: string | null = null,
  others: OthersLane | null = null,
): Promise<Admission> {
  // Somebody other than the owner caused it: the owner's one number, decided once under the account lock before anything else — and
  // while only what the owner's other replies for others hold in flight stands in the way, it waits behind them (`othersAdmission`).
  if (purpose === "reply" && others !== null) {
    const n = await othersAdmission(t, config, ownerId, runId, now);
    if (n === "limit") throw new OthersLimit(now);
    if (n !== "ok") throw new HeldBack(n, "any");
  }
  if (resolved.source === "provider") return { chargeTo: null, holdMicro: 0n };
  // Its admission still counts for others. Only the model bypasses the pots: each paid tool takes its own hold.
  if (costsNothing(resolved.price)) return { chargeTo: purpose === "memory" ? "memory" : "free", holdMicro: maxCostMicro(resolved, inputTokensEstimate) };
  if (purpose === "memory") {
    // Memory is paid from its own allowance, whatever the model's tier: not the free allowance, not the balance.
    await lockAccount(t, ownerId);
    if ((await memoryLeft(t, config, ownerId, now)) <= 0n) {
      throw new AppError(402, "no_quota", { reason: "memory", resetsAt: nextSiteMidnight(now, config.siteTimezone).toISOString() });
    }
    return { chargeTo: "memory", holdMicro: maxCostMicro(resolved, inputTokensEstimate) };
  }
  // A site model without a tier is treated as paid: it never touches the free allowance.
  const tier = resolved.tier === "free" ? "free" : "paid";
  const { pots } = await lockPots(t, config, ownerId, now);
  const chargeTo = await classOfCall(t, { freeTier: tier === "free", freeLeft: pots.A, balance: pots.B });
  if (chargeTo === null) {
    throw new AppError(
      402,
      "no_quota",
      tier === "free" ? { reason: "free_and_balance", resetsAt: nextSiteMidnight(now, config.siteTimezone).toISOString() } : { reason: "balance" },
    );
  }
  const cls = classOf(chargeTo);
  // On `AB` a reply offered tools holds room for its last call too (a draft makes one call): every reply alike, whoever caused it.
  const reserveMicro = purpose === "reply" && cls === "AB" ? lastCallMicro : 0n;
  const holdMicro = maxCostMicro(resolved, inputTokensEstimate) + reserveMicro;
  const parts = await readParts(t, ownerId, runId, ledgerForMoney(config));
  const run = runId ?? "";
  // An older paid reply of the owner waits for the balance (the queue lets a free-tier reply past its mark: review I1): a
  // free-tier reply then starts only on the allowance alone — its hold beside what the others' promises need of it —
  // so it never takes the balance the paid one waits for; else it waits too, behind the runs holding the pots.
  if (purpose === "reply" && cls === "AB" && runId !== null && !fitsAllowance(pots, parts, { run, x: holdMicro }) && (await paidReplyWaits(t, runId))) {
    const behind = holders(parts, run, cls);
    if (behind.length > 0) throw new HeldBack(behind, waitsOn(cls));
  }
  const started = start(pots, parts, { run, cls, x: holdMicro, share: shareOf(config.holds.maxOpenShare) });
  // The class rule above and the pool's agree on whether anything is left; a refusal here is a bug.
  if (started.kind === "no_quota") throw new Error("admission: the pool found nothing left where the class rule found something");
  // (A persona draft never waits — its owner waits at the page: one that neither fits nor is alone is answered busy at once.)
  if (started.kind === "waits") throw purpose === "draft" ? new AppError(503, "busy") : new HeldBack(holders(parts, run, cls), waitsOn(cls));
  return {
    chargeTo,
    holdMicro,
    ...(reserveMicro > 0n ? { reserveMicro } : {}),
    ...(started.part.over > 0n ? { overMicro: started.part.over } : {}),
  };
}

/**
 * `admit` for the run `runId`, which must be `running`, belong to `ownerId` and be neither admitted nor settled yet (a
 * hold taken after its usage record would never be released): locks the run row, admits, and records on it the call's
 * `source` and `model` (`resolved.name`) with its `charge_to`, `hold_micro` and `hold_over_micro` and the two unit prices held at
 * (`input_micro_per_token`, `output_micro_per_token`: a reply keeps the price it started with; `cached_input_micro_per_token`, its price
 * for input read from a prompt cache, null when it has none) — what settlement goes by — `money_rule` 1 (the pool's; the one place it is set, migration 066), and the reasoning level the call is sent at
 * (`resolved.reasoning`: what its reply's `via` shows its owner) and the route it is called on (models/resolve.ts `routeOf`: what a
 * `model_refused` run is told apart by, agents/runs.ts `retryable`), all in the caller's transaction; a reply held back
 * before has its mark cleared (`held_back_by`, `held_back_on`: the owner's younger replies stop waiting behind it,
 * agents/port-impl.ts `claimNext`). A refusal (402 `no_quota`) or a reply held back (`HeldBack`) throws and writes
 * nothing. `lastCallMicro`: `admit`'s.
 */
export async function admitRun(
  t: Tx,
  config: Pick<Config, "freeDailyMicro" | "siteTimezone" | "memory" | "holds" | "others"> & Partial<Pick<Config, "images" | "tools" | "siteNumbers">>,
  runId: string,
  ownerId: string,
  resolved: Pick<Resolved, "source" | "name" | "tier" | "price" | "sitePrice" | "call" | "reasoning">,
  inputTokensEstimate: number,
  /**
   * The moment of admission, which decides the site day the owner's number and allowances are read for. A function (what `begin`
   * passes: the wall clock) is asked UNDER the owner's account lock, once the run's turn has come: a reply prepared before the
   * site's midnight and admitted after it is held against the new day (fix round 3, point 2). A date is taken as given (tests).
   */
  now: Date | (() => Date),
  lastCallMicro = 0n,
  /**
   * Errands (B6a; plan X9): what else the run is held to at admission, asked with the moment of admission once the owner's account is
   * locked and before anything is admitted — an errand's answer meets its asker's numbers (`askerAdmissible`). It throws to refuse,
   * and then nothing is written. Absent: nothing more is asked (every other run, exactly as before).
   */
  hook?: (at: Date) => Promise<void>,
): Promise<Admission> {
  const { rows } = await t.query<{
    owner_id: string;
    status: string;
    source: string | null;
    purpose: "reply" | "draft" | "memory";
    lane: "own" | "others" | "proactive";
    agent_id: string | null;
    owner_disabled: boolean;
  }>(
    // (The disable of its owner or of the person who asked for it — a call BY a disabled person on another's Agent, B34 review B2 — read
    // with the run's row: no statement more. A subquery in the select list takes no row lock.)
    `select owner_id, status, source, purpose, lane, agent_id, ${runPartyDisabledSql("agent_runs")} as owner_disabled from agent_runs where id = $1 for update`,
    [runId],
  );
  const run = rows[0];
  if (!run || run.owner_id !== ownerId || run.status !== "running") throw new Error(`admitRun: ${runId} is not a running run of ${ownerId}`);
  if (run.owner_disabled) throw new AccountDisabled();
  if (run.source !== null) throw new Error(`admitRun: ${runId} is already admitted`);
  if ((await t.query("select 1 from usage_records where run_id = $1", [runId])).rowCount !== 0) {
    throw new Error(`admitRun: ${runId} is already settled`);
  }
  // A reply somebody other than the Agent's owner caused meets the owner's one number (`othersAdmission`).
  const others: OthersLane | null = run.lane !== "own" && run.agent_id !== null ? run.lane : null;
  const at = typeof now === "function" ? (await lockAccount(t, ownerId), now()) : now;
  if (hook) await hook(at);
  const admission = await admit(t, config, ownerId, resolved, inputTokensEstimate, at, run.purpose, lastCallMicro, runId, others);
  // The two unit prices the hold was taken at (a site model's; none for a provider's), and its price for cached input when it has one:
  // what settlement prices this run's tokens with, whatever the back office changes while it runs (prices.ts `admittedPrice`). So too
  // the price of a web search and of a picture (每日额度, src/site-numbers.ts): the reply's searches and its picture are charged at those
  // in effect now (migration 147); and the free allowance of this day, which what it is promised stays covered by when it settles on a
  // later one (metering/wallet.ts `lockPots`).
  const picture = siteNumber(config, "picturePrice");
  await t.query(
    `update agent_runs set source = $2, model = $3, charge_to = $4, hold_micro = $5, hold_over_micro = $6, money_rule = 1, reasoning = $7,
            held_back_by = null, held_back_on = null, admitted_at = $8, route = $9, input_micro_per_token = $10, output_micro_per_token = $11,
            search_price_micro = $12, picture_price_micro = $13, free_daily_micro = $14, cached_input_micro_per_token = $15, site_price = $16::jsonb
      where id = $1`,
    [
      runId,
      resolved.source,
      resolved.name,
      admission.chargeTo,
      admission.holdMicro.toString(),
      (admission.overMicro ?? 0n).toString(),
      resolved.reasoning,
      at,
      routeOf(resolved.call),
      resolved.price?.inputMicroPerToken ?? null,
      resolved.price?.outputMicroPerToken ?? null,
      config.tools === undefined ? null : siteNumber({ tools: config.tools, siteNumbers: config.siteNumbers }, "searchPrice").toString(),
      picture === null ? null : picture.toString(),
      siteNumber(config, "freeDaily", siteDay(at, config.siteTimezone)).toString(),
      resolved.price?.cachedInputMicroPerToken ?? null,
      resolved.sitePrice ?? null,
    ],
  );
  return admission;
}

/**
 * Extension: a reply that offers tools makes a call per round (agents/runtime/worker.ts), and before each call after its
 * first the model's part of the hold of its run — admitted on a site model by the pool's rule (`money_rule` 1), still
 * running, its row locked by the caller — is raised; never lowered. `wanted` are the model part's targets (its searches
 * aside: they hold apart, each its price or the last of the pots): `ok` what the reply has spent and the most of the next call, and on `AB` the
 * room kept for the last call; `final` what it has spent and the most of the next call. By the pool (pool.ts
 * `extendRound`, docs/design/2026-12-24-last-points-rounds.md):
 * - "ok": `toolsAllowed` (the caller's cap and lane budgets), and what the reply has `spent` leaves something of what it may
 *   use beside the owner's other promises — never whether the next call fits: the hold becomes `wanted.ok`;
 * - "final": else — the next call is the reply's last, the hold `wanted.final`: a reply that has started is never refused
 *   for money (Task H, rule 1); it only stops calling tools.
 * Either way promised what fits and over the rest, also past what is left and below zero.
 * - "stop", for a call the reply could do without (`optional`): it has spent all the pots hold for its model (what the owner's other
 *   replies were promised of them does not count here). Nothing is raised.
 * A memory call makes one call and is never extended (it would be refused here). Under the owner's account lock (lock
 * order: the run's row, then the account), so two runs of one owner raise their holds one after the other, each seeing
 * the other's.
 */
export async function raiseHold(
  t: Tx,
  config: Pick<Config, "freeDailyMicro" | "siteTimezone"> & Partial<Pick<Config, "images">>,
  run: { id: string; ownerId: string; chargeTo: ChargeTo },
  wanted: { spent: Spent; ok: bigint; final: bigint },
  toolsAllowed: boolean,
  now: Date,
  optional = false,
): Promise<"ok" | "final" | "stop"> {
  if (run.chargeTo === "memory") throw new Error("raiseHold: a memory call makes one call; it is never extended");
  const { pots } = await lockPots(t, config, run.ownerId, now);
  const parts = await readParts(t, run.ownerId, null, ledgerForMoney(config));
  const cls = classOf(run.chargeTo);
  // (Calls that cost nothing need nothing left.)
  if (optional && wanted.final > 0n && !anyLeft(pots, [], { run: run.id, cls, spent: wanted.spent })) return "stop";
  // The model part's size as the pool reads it (wallet.ts, the one mapping), from the run's row the caller has locked.
  const { rows } = await t.query<PoolColumns>(`select ${POOL_COLUMNS} from agent_runs where id = $1`, [run.id]);
  const model = rows[0] ? modelPartOf(rowOf(rows[0])) : null;
  const held = model === null ? 0n : model.promised + model.over;
  const r = extendRound(pots, parts, { run: run.id, cls, held, ...wanted, allowed: toolsAllowed });
  if (r.add.promised + r.add.over > 0n) {
    await t.query("update agent_runs set hold_micro = hold_micro + $2::bigint, hold_over_micro = hold_over_micro + $3::bigint where id = $1", [
      run.id,
      (r.add.promised + r.add.over).toString(),
      r.add.over.toString(),
    ]);
  }
  return r.answer;
}
