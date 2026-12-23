import type { FastifyBaseLogger } from "fastify";
import { siteDay } from "../accounts/store.ts";
import { OPTIONAL_JUDGE_SHARE, PICTURE_JUDGE_SHARE, type Config } from "../config.ts";
import type { Db, Queryable, Tx } from "../db.ts";
import { JudgeError, type Judge } from "./client.ts";

/**
 * The site's judgements of one site day (`judge_usage`, migrations 028, 152 and 153): ONE total, `JUDGE.dailyLimit`, over everyone's
 * calls, shared out: every kind is held to a share of its own, and the shares add up to at most the whole day (config.ts, checked at
 * start) — errands 0.3 (`errand_judge_usage`), friend chats 0.2 (`friend_judge_usage`), memory 0.2 (the sum of `memory_judge_usage`),
 * what is said in groups that nobody asked an Agent about 0.2 (`unasked_calls`: whether one volunteers, and what listening Agents hear),
 * a picture's questions 0.05 (`picture_calls`) and the optional question 0.05 (`optional_calls`). Every kind takes its unit BEFORE it
 * asks, in a statement (or, for errands, friend chats and memory, a transaction under the day's lock) that succeeds only while the kind
 * is under its share, so two callers racing for a kind's last unit cannot both have it; a unit whose request never went out is given
 * back (one that went out stays: it may be billed). So whatever the others do, each kind still has the whole of its own share — the
 * privacy guards and errands above all. No part is ever worked out as what the others leave: a new caller would then be counted as
 * somebody's (memory was once charged every judgement about an unasked reply, and stopped for the whole site).
 */

/** The optional question's share of the site's day (config.ts `OPTIONAL_JUDGE_SHARE`): a twentieth. */
export const OPTIONAL_SHARE = OPTIONAL_JUDGE_SHARE;
/** A picture's questions' share of the site's day (config.ts `PICTURE_JUDGE_SHARE`): a twentieth. */
export const PICTURE_SHARE = PICTURE_JUDGE_SHARE;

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

/** Charge the shared count after the caller reserves its own share under the day's lock. */
export async function chargeJudgements(t: Tx, day: string, n: number): Promise<void> {
  await t.query("insert into judge_usage (day, calls) values ($1::date, $2) on conflict (day) do update set calls = judge_usage.calls + $2", [day, n]);
}

/**
 * Of them, those about what is said in groups that nobody asked an Agent about (agents/proactive/decide.ts): whether an Agent volunteers
 * a reply, and what Agents that listen for their owners hear.
 */
export async function unaskedJudgementsOn(q: Queryable, day: string): Promise<number> {
  const { rows } = await q.query<{ n: number }>("select unasked_calls as n from judge_usage where day = $1::date", [day]);
  return rows[0]?.n ?? 0;
}

/** Memory's live judgements of site day `day`, every owner's together (taken by `reserveMemoryJudgement`). */
export async function memoryJudgementsOn(q: Queryable, day: string): Promise<number> {
  const { rows } = await q.query<{ n: number }>("select coalesce(sum(calls), 0)::int as n from memory_judge_usage where day = $1::date", [day]);
  return rows[0]!.n;
}

/**
 * The kinds that take their unit from a column of `judge_usage`: what is said in groups — `groups` (a judgement that may pick an Agent,
 * up to the groups' whole share) and `listen` (one that only listens, up to `MEMORY.listenShare` of it, so that listening never uses up
 * what unasked replies need), both on `unasked_calls` —, a picture's questions (`pictures`) and the optional questions (`optional`):
 * checking a reply and recognising a person's follow-up in a group, including when that one request carries a volunteer pick too.
 */
export type JudgeKind = "groups" | "listen" | "pictures" | "optional";

const COLUMN: Readonly<Record<JudgeKind, "unasked_calls" | "picture_calls" | "optional_calls">> = {
  groups: "unasked_calls",
  listen: "unasked_calls",
  pictures: "picture_calls",
  optional: "optional_calls",
};

/** What `reserveJudgement` reads of the configuration: the day's limit, and for the groups' kinds their share and listening's part of it. */
type DayConfig = Pick<Config, "judge"> & Partial<Pick<Config, "proactive" | "memory">>;

/** How many units `kind` may take of a day of `limit` judgements: its share, rounded down (so the shares never add up past the day). */
function roomOf(config: DayConfig, kind: JudgeKind, limit: number): number {
  const share =
    kind === "groups"
      ? config.proactive!.judgeShare
      : kind === "listen"
        ? config.memory!.listenShare * config.proactive!.judgeShare
        : kind === "pictures"
          ? PICTURE_SHARE
          : OPTIONAL_SHARE;
  // (A billionth's room for binary fractions: 0.05 × 20 is one whole unit.)
  return Math.floor(share * limit + 1e-9);
}

/**
 * Takes one unit of `kind` on site day `day`, in one statement under the day's row: counted in the day's total and on the kind's
 * column, only while the kind is under its share and the day under its limit. Whether it was taken (false: not asked).
 */
export async function reserveJudgement(q: Queryable, config: DayConfig, day: string, kind: JudgeKind): Promise<boolean> {
  if (config.judge === null) return false;
  const column = COLUMN[kind];
  const { rowCount } = await q.query(
    `insert into judge_usage as u (day, calls, ${column}) select $1::date, 1, 1 where $2::int >= 1 and $3::int >= 1
     on conflict (day) do update set calls = u.calls + 1, ${column} = u.${column} + 1 where u.${column} < $2::int and u.calls < $3::int`,
    [day, roomOf(config, kind, config.judge.dailyLimit), config.judge.dailyLimit],
  );
  return rowCount === 1;
}

/** Gives back a unit `reserveJudgement` took for a question whose request never went out. */
export async function releaseJudgement(q: Queryable, day: string, kind: JudgeKind): Promise<void> {
  const column = COLUMN[kind];
  await q.query(`update judge_usage set calls = greatest(calls - 1, 0), ${column} = greatest(${column} - 1, 0) where day = $1::date`, [day]);
}

/** Whether a judgement's request went out: an answer, or any failure but a `JudgeError` that says nothing was sent. */
export const wentOut = (failure: unknown): boolean => !(failure instanceof JudgeError) || failure.sent;

/** How many judgements `part` of `whole` is: rounded down (a hair is added for what a product like 0.2 × 20 000 loses as it is computed). */
export const partOf = (part: number, whole: number): number => Math.floor(part * whole + 1e-9);

/**
 * One unit of memory's judgements for owner `ownerId` on site day `day`, taken before memory asks (memory/sort.ts), in one transaction
 * under the day's lock (`lockJudgementsOn`, the one errands and friend chats take): the owner's own day under `ceiling` of
 * `MEMORY.judgePerOwnerDay` (`owner_limit`), memory's — every owner's — under `ceiling` of its share of the site's day and the site's day
 * under its limit (`site_share`); then counted on the owner's row and in the site's total. Null when taken. Not given back by the caller
 * unless its request never went out (`releaseMemoryJudgement`). A read or write that fails throws (the caller asks nothing).
 */
export async function reserveMemoryJudgement(
  db: Db,
  config: Pick<Config, "judge" | "memory">,
  ownerId: string,
  day: string,
  ceiling = 1,
): Promise<"owner_limit" | "site_share" | null> {
  if (config.judge === null) return "site_share";
  const limit = config.judge.dailyLimit;
  return db.tx(async (t) => {
    await lockJudgementsOn(t, day);
    const own = await t.query<{ calls: number }>("select calls from memory_judge_usage where owner_id = $1 and day = $2::date", [ownerId, day]);
    if ((own.rows[0]?.calls ?? 0) >= partOf(ceiling, config.memory.judgePerOwnerDay)) return "owner_limit";
    if ((await memoryJudgementsOn(t, day)) >= partOf(ceiling * config.memory.judgeShare, limit) || (await judgementsOn(t, day)) >= limit) {
      return "site_share";
    }
    await t.query(
      "insert into memory_judge_usage (owner_id, day, calls) values ($1, $2::date, 1) on conflict (owner_id, day) do update set calls = memory_judge_usage.calls + 1",
      [ownerId, day],
    );
    await t.query("insert into judge_usage (day, calls) values ($1::date, 1) on conflict (day) do update set calls = judge_usage.calls + 1", [day]);
    return null;
  });
}

/** Gives back a unit `reserveMemoryJudgement` took for a question whose request never went out. */
export async function releaseMemoryJudgement(db: Db, ownerId: string, day: string): Promise<void> {
  await db.tx(async (t) => {
    await t.query("update memory_judge_usage set calls = greatest(calls - 1, 0) where owner_id = $1 and day = $2::date", [ownerId, day]);
    await t.query("update judge_usage set calls = greatest(calls - 1, 0) where day = $1::date", [day]);
  });
}

/**
 * One optional question (agents/promise.ts): asked of ordinary replies, so its number grows with every reply on the site. It takes
 * nothing of anybody else's share: it is counted in the site's total and on a counter of its own, and refused once that counter has
 * reached its own share of the day (`OPTIONAL_SHARE`: `share`) or the day is used up (`site`). Nobody notices a refusal: the reply is
 * as it was. Null when reserved; else why not, counted (`judge_optional_refused`), so the day's figures say whether its share ever binds.
 * One statement takes the unit, under the day's row; whoever asked gives up soon (`signal`), so the wait for that row is bounded too,
 * and nothing is counted after it left. `day`: the site day of the asking, which the caller keeps — a unit whose request never went out
 * goes back to the day it was taken from (`releaseJudgement`), though midnight has passed since.
 */
export async function reserveOptional(
  deps: { db: Db; judge: Judge | null; config: Pick<Config, "judge">; log: Pick<FastifyBaseLogger, "info"> },
  day: string,
  signal: AbortSignal,
): Promise<"no_judge" | "share" | "site" | "unread" | null> {
  const { db, config, log } = deps;
  if (deps.judge === null || config.judge === null) return "no_judge";
  const own = roomOf(config, "optional", config.judge.dailyLimit);
  const refusal = await db
    .tx(async (t) => {
      signal.throwIfAborted();
      await t.query("set local lock_timeout = '1s'");
      const taken = await reserveJudgement(t, config, day, "optional");
      signal.throwIfAborted();
      if (taken) return null;
      // Which bound it was, read under the row the statement held.
      const { rows } = await t.query<{ optional: number }>("select optional_calls as optional from judge_usage where day = $1::date", [day]);
      return (rows[0]?.optional ?? 0) >= own ? ("share" as const) : ("site" as const);
    })
    // It could not be read or counted, or whoever asked has left: not asked.
    .catch(() => "unread" as const);
  if (refusal !== null) log.info({ metric: "judge_optional_refused", reason: refusal }, "an optional judgement was not asked");
  return refusal;
}

/** A picture's question refused before it was asked: its share of the day is used, or its unit could not be taken. */
export class PictureShareSpent extends JudgeError {
  constructor() {
    super("busy", false, false);
    this.name = "PictureShareSpent";
  }
}

/**
 * `judge` for a picture's questions (whether a reply invites a portrait and the owner agreed to it, which picture they meant, whose words
 * a description carries): each takes a unit of the pictures' share before it is asked (`reserveJudgement`), and gives it back when its
 * request never went out. Past the share, or when the unit cannot be taken, it is not asked: it rejects (`PictureShareSpent`), which
 * every caller reads as no answer — as it reads any failure.
 */
export function countedJudge(deps: { db: Queryable; config: Pick<Config, "siteTimezone" | "judge"> }, judge: Judge | null | undefined): Judge | null {
  if (!judge) return null;
  return {
    ask: async (...question) => {
      const day = siteDay(new Date(), deps.config.siteTimezone);
      // (A judge given without the site's judgement settings — a test's — has no day to share out: its questions are counted, never refused.)
      const taken =
        deps.config.judge === null
          ? await deps.db
              .query("insert into judge_usage (day, calls, picture_calls) values ($1::date, 1, 1) on conflict (day) do update set calls = judge_usage.calls + 1, picture_calls = judge_usage.picture_calls + 1", [day])
              .then(() => true, () => true)
          : await reserveJudgement(deps.db, deps.config, day, "pictures").catch(() => false);
      if (!taken) throw new PictureShareSpent();
      try {
        return await judge.ask(...question);
      } catch (err) {
        if (!wentOut(err)) await releaseJudgement(deps.db, day, "pictures").catch(() => {});
        throw err;
      }
    },
  };
}
