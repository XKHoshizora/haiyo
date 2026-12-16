import type { FastifyBaseLogger } from "fastify";
import { siteDay } from "../accounts/store.ts";
import { OPTIONAL_JUDGE_SHARE, type Config } from "../config.ts";
import type { Db, Queryable, Tx } from "../db.ts";
import type { Judge } from "./client.ts";

/**
 * The site's judgements of one site day (`judge_usage`, migrations 028 and 147): ONE total, `JUDGE.dailyLimit`, over everyone's calls.
 * Every kind that may be refused is held to a share of its own besides, counted where it is asked, and the shares add up to at most the
 * whole day (config.ts, checked at start): errands (`errand_judge_usage`, 0.3) and friend chats (`friend_judge_usage`, 0.2) reserve
 * before they ask; memory's is the sum of its own rows (`memory_judge_usage`, 0.25); what is said in groups that nobody asked an Agent
 * about (`unasked_calls`: whether one volunteers, and what listening Agents hear; 0.2) and the optional question (`optional_calls`,
 * 0.05) have a column beside the total. So whatever the others use, each kind still has the whole of its own share — the privacy guards
 * and errands above all. No part is ever worked out as what the others leave: a new caller would then be counted as somebody's (memory
 * was once charged every judgement about an unasked reply, and stopped for the whole site). The only calls on no share are the one or
 * two a picture asks (`countedJudge`), which are part of what a person asked for and never refused.
 */

/** The optional question's share of the site's day (config.ts `OPTIONAL_JUDGE_SHARE`): a twentieth. */
export const OPTIONAL_SHARE = OPTIONAL_JUDGE_SHARE;

/**
 * Errands and friend chats keep their own shares, but reserve out of the same day's total. Both must wait BEFORE
 * reading it: waiting at the upsert alone lets both take its last unit. Keep the errand lock's spelling so a worker
 * already reserving an errand on this day and a new worker reserving a friend call wait on the same key too.
 */
export async function lockJudgementsOn(t: Tx, day: string): Promise<void> {
  await t.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`errand-judge:${day}`]);
}

/** The site's judgements of site day `day` so far, everyone's. */
export async function judgementsOn(q: Queryable, day: string): Promise<number> {
  const { rows } = await q.query<{ calls: number }>("select calls from judge_usage where day = $1::date", [day]);
  return rows[0]?.calls ?? 0;
}

/**
 * Of them, those about what is said in groups that nobody asked an Agent about (agents/proactive/decide.ts): whether an Agent volunteers
 * a reply, and what Agents that listen for their owners hear.
 */
export async function unaskedJudgementsOn(q: Queryable, day: string): Promise<number> {
  const { rows } = await q.query<{ n: number }>("select unasked_calls as n from judge_usage where day = $1::date", [day]);
  return rows[0]?.n ?? 0;
}

/** Memory's live judgements of site day `day`, every owner's together (memory/sort.ts counts them as it asks). */
export async function memoryJudgementsOn(q: Queryable, day: string): Promise<number> {
  const { rows } = await q.query<{ n: number }>("select coalesce(sum(calls), 0)::int as n from memory_judge_usage where day = $1::date", [day]);
  return rows[0]!.n;
}

/**
 * One more of the site's judgements of site day `day`, whatever came of it. `group`: it was about what is said in a group that nobody
 * asked an Agent about (whether one volunteers, what listening Agents hear), and so one of the groups' share too.
 */
export async function countJudgement(db: Queryable, day: string, group = false): Promise<void> {
  await db.query(
    `insert into judge_usage (day, calls, unasked_calls) values ($1::date, 1, $2)
     on conflict (day) do update set calls = judge_usage.calls + 1, unasked_calls = judge_usage.unasked_calls + $2`,
    [day, group ? 1 : 0],
  );
}

/**
 * One optional question (agents/promise.ts): asked of ordinary replies, so its number grows with every reply on the site. It takes
 * nothing of anybody else's share: it is counted in the site's total and on a counter of its own, and refused once that counter has
 * reached its own share of the day (`OPTIONAL_SHARE`: `share`) or the day is used up (`site`). Nobody notices a refusal: the reply is
 * as it was. Null when reserved; else why not, counted (`judge_optional_refused`), so the day's figures say whether its share ever binds.
 * One statement takes the unit, under the day's row; whoever asked gives up soon (`signal`), so the wait for that row is bounded too,
 * and nothing is counted after it left.
 */
export async function reserveOptional(
  deps: { db: Db; judge: Judge | null; config: Pick<Config, "judge" | "siteTimezone">; log: Pick<FastifyBaseLogger, "info"> },
  signal: AbortSignal,
): Promise<"no_judge" | "share" | "site" | "unread" | null> {
  const { db, config, log } = deps;
  if (deps.judge === null || config.judge === null) return "no_judge";
  const own = Math.floor(config.judge.dailyLimit * OPTIONAL_SHARE);
  const day = siteDay(new Date(), config.siteTimezone);
  const refusal = await db
    .tx(async (t) => {
      signal.throwIfAborted();
      await t.query("set local lock_timeout = '1s'");
      const taken = await t.query(
        `insert into judge_usage as u (day, calls, optional_calls) select $1::date, 1, 1 where $2::int >= 1
         on conflict (day) do update set calls = u.calls + 1, optional_calls = u.optional_calls + 1 where u.optional_calls < $2::int and u.calls < $3::int`,
        [day, own, config.judge!.dailyLimit],
      );
      signal.throwIfAborted();
      if (taken.rowCount === 1) return null;
      // Which bound it was, read under the row the statement held.
      const { rows } = await t.query<{ optional: number }>("select optional_calls as optional from judge_usage where day = $1::date", [day]);
      return (rows[0]?.optional ?? 0) >= own ? ("share" as const) : ("site" as const);
    })
    // It could not be read or counted, or whoever asked has left: not asked.
    .catch(() => "unread" as const);
  if (refusal !== null) log.info({ metric: "judge_optional_refused", reason: refusal }, "an optional judgement was not asked");
  return refusal;
}

/**
 * `judge` for a question that is part of something its owner asked for (whether a reply invites a portrait and the owner agreed to it,
 * which picture they meant, whose words a description carries): each call is counted in the site's day, whatever came of it, and never
 * refused for it. There are one or two a picture, and no answer here would say no to a person. A count that cannot be written is lost.
 */
export function countedJudge(deps: { db: Queryable; config: Pick<Config, "siteTimezone"> }, judge: Judge | null | undefined): Judge | null {
  if (!judge) return null;
  return {
    ask: async (...question) => {
      try {
        return await judge.ask(...question);
      } finally {
        await countJudgement(deps.db, siteDay(new Date(), deps.config.siteTimezone)).catch(() => {});
      }
    },
  };
}
