import type { FastifyBaseLogger } from "fastify";
import { siteDay } from "../accounts/store.ts";
import type { Config } from "../config.ts";
import type { Db, Queryable, Tx } from "../db.ts";
import type { Judge } from "./client.ts";

/**
 * The site's judgements of one site day (`judge_usage`, migrations 028 and 147): ONE total, `JUDGE.dailyLimit`, over everyone's calls.
 * Who asks is held to a part of it besides, each counted where it is asked: errands (`errand_judge_usage`) and friend chats
 * (`friend_judge_usage`) reserve before they ask; memory's is the sum of its own rows (`memory_judge_usage`); unasked replies and the
 * optional question have a column beside the total. No part is ever worked out as what the others leave: a new caller would then be
 * counted as somebody's (memory was once charged every judgement about an unasked reply, and stopped for the whole site).
 */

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

/** Of them, the ones that asked whether an Agent volunteers a reply (agents/proactive/decide.ts). */
export async function unaskedJudgementsOn(q: Queryable, day: string): Promise<number> {
  const { rows } = await q.query<{ n: number }>("select unasked_calls as n from judge_usage where day = $1::date", [day]);
  return rows[0]?.n ?? 0;
}

/** Memory's live judgements of site day `day`, every owner's together (memory/sort.ts counts them as it asks). */
export async function memoryJudgementsOn(q: Queryable, day: string): Promise<number> {
  const { rows } = await q.query<{ n: number }>("select coalesce(sum(calls), 0)::int as n from memory_judge_usage where day = $1::date", [day]);
  return rows[0]!.n;
}

/** One more of the site's judgements of site day `day`, whatever came of it. `unasked`: it asked whether an Agent volunteers a reply. */
export async function countJudgement(db: Queryable, day: string, unasked = false): Promise<void> {
  await db.query(
    `insert into judge_usage (day, calls, unasked_calls) values ($1::date, 1, $2)
     on conflict (day) do update set calls = judge_usage.calls + 1, unasked_calls = judge_usage.unasked_calls + $2`,
    [day, unasked ? 1 : 0],
  );
}

/** The part of the site's day an optional question may be asked in (`reserveOptional`). */
const OPTIONAL_PART = 0.5;

/**
 * One optional question (agents/promise.ts): asked of ordinary replies, so its number grows with every reply on the site. It takes
 * nothing of anybody's share: it is counted in the site's total and on a counter of its own, and refused once everyone's calls have used
 * the first half of the day's limit. Null when reserved; else why not, counted (`judge_optional_refused`), so the day's figures say
 * whether the half ever binds. One statement takes the unit, under the day's row; whoever asked gives up soon (`signal`), so the wait for
 * that row is bounded too, and nothing is counted after it left.
 */
export async function reserveOptional(
  deps: { db: Db; judge: Judge | null; config: Pick<Config, "judge" | "siteTimezone">; log: Pick<FastifyBaseLogger, "info"> },
  signal: AbortSignal,
): Promise<"no_judge" | "site" | "unread" | null> {
  const { db, config, log } = deps;
  if (deps.judge === null || config.judge === null) return "no_judge";
  const half = Math.floor(config.judge.dailyLimit * OPTIONAL_PART);
  const refusal = await db
    .tx(async (t) => {
      signal.throwIfAborted();
      await t.query("set local lock_timeout = '1s'");
      const taken = await t.query(
        `insert into judge_usage as u (day, calls, optional_calls) select $1::date, 1, 1 where $2::int >= 1
         on conflict (day) do update set calls = u.calls + 1, optional_calls = u.optional_calls + 1 where u.calls < $2::int`,
        [siteDay(new Date(), config.siteTimezone), half],
      );
      signal.throwIfAborted();
      return taken.rowCount === 1 ? null : ("site" as const);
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
