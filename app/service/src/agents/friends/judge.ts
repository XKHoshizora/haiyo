import type { FastifyBaseLogger } from "fastify";
import { siteDay } from "../../accounts/store.ts";
import type { Config } from "../../config.ts";
import type { Db, Queryable } from "../../db.ts";
import type { Answer, Judge, Question } from "../../judge/client.ts";
import { judgementsOn } from "../proactive/decide.ts";

/**
 * Agent friends, step A (design §4.4): the friends' judge bucket. Every question a friend chat puts to the site's judgement model — who
 * speaks next (CONTINUE), whether a line reveals something private (the guard's `reveals`), whether a quiet pair opens an exchange
 * (START) — is counted BEFORE it is sent, in `friend_judge_usage` (migration 114) AND in the site's one daily total `judge_usage`
 * (review #7: as an errand's call is), never in `errand_judge_usage`. So the site's daily limit holds over everyone's calls (the
 * errands', memory's and the groups' checks all read `judge_usage`); memory's own share is read without the friends' part, as without
 * the errands' (memory/sort.ts), and START — the one call nobody's message asked for — cannot use the chats'.
 *
 * One atomic reservation a call (one lock per site day, as the errands' `reserve`): the owner's day (`FRIENDS.judgePerOwnerDay`), all
 * friend chats' day (`FRIENDS.judgeShare` of `JUDGE.dailyLimit`), for START its own part of that (`FRIENDS.startShare`), and the site's
 * total at `JUDGE.dailyLimit`. Refused: nothing is sent and nothing counted; every caller fails closed (CONTINUE: nobody; the guard: a
 * hit; START: not asked). Nothing logs a state, a question or an answer: counters only.
 */

export type FriendWhich = "continue" | "guard" | "start";
export type FriendJudgeRefusal = "no_judge" | "owner" | "share" | "start_share" | "site" | "unread";

export interface FriendJudgeDeps {
  db: Db;
  judge: Judge | null;
  config: Pick<Config, "judge" | "friends" | "siteTimezone">;
  log: Pick<FastifyBaseLogger, "info">;
}

const COLUMN: Record<FriendWhich, "continue_calls" | "guard_calls" | "start_calls"> = { continue: "continue_calls", guard: "guard_calls", start: "start_calls" };

/**
 * `n` friend-chat judgement calls of owner `ownerId` for `which`, reserved before any is sent: null when reserved, else why not (counted
 * `friend_judge_refused {which, reason}`; nothing counted in the table). `alsoOwner` (START: one call for a pair): the other owner, whose
 * day must have room too — the units are counted on `ownerId` alone.
 */
export async function reserveFriendCalls(deps: FriendJudgeDeps, ownerId: string, n: number, which: FriendWhich, alsoOwner?: string): Promise<FriendJudgeRefusal | null> {
  const refusal = await reserve(deps, ownerId, n, which, alsoOwner);
  if (refusal !== null) deps.log.info({ metric: "friend_judge_refused", which, reason: refusal }, "a friend chat's judgement was not asked");
  return refusal;
}

async function reserve(deps: FriendJudgeDeps, ownerId: string, n: number, which: FriendWhich, alsoOwner?: string): Promise<FriendJudgeRefusal | null> {
  const F = deps.config.friends;
  const judgeConfig = deps.config.judge;
  if (deps.judge === null || judgeConfig === null) return "no_judge";
  const day = siteDay(new Date(), deps.config.siteTimezone);
  try {
    return await deps.db.tx(async (t) => {
      await t.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`friend-judge:${day}`]);
      const used = await t.query<{ mine: number; theirs: number; all_calls: number; starts: number }>(
        `select coalesce(sum(continue_calls + guard_calls + start_calls) filter (where owner_id = $2), 0)::int as mine,
                coalesce(sum(continue_calls + guard_calls + start_calls) filter (where owner_id = $3::uuid), 0)::int as theirs,
                coalesce(sum(continue_calls + guard_calls + start_calls), 0)::int as all_calls,
                coalesce(sum(start_calls), 0)::int as starts
           from friend_judge_usage where day = $1::date`,
        [day, ownerId, alsoOwner ?? null],
      );
      const u = used.rows[0]!;
      if (u.mine + n > F.judgePerOwnerDay || (alsoOwner !== undefined && u.theirs + n > F.judgePerOwnerDay)) return "owner";
      if (u.all_calls + n > F.judgeShare * judgeConfig.dailyLimit) return "share";
      if (which === "start" && u.starts + n > F.startShare * judgeConfig.dailyLimit) return "start_share";
      // The site's one daily total (`judge_usage`) holds the friends' calls too (review #7): every other consumer's limit reads it.
      if ((await judgementsOn(t, day)) + n > judgeConfig.dailyLimit) return "site";
      const column = COLUMN[which];
      await t.query(
        `insert into friend_judge_usage (owner_id, day, ${column}) values ($1, $2::date, $3)
         on conflict (owner_id, day) do update set ${column} = friend_judge_usage.${column} + $3`,
        [ownerId, day, n],
      );
      await t.query("insert into judge_usage (day, calls) values ($1::date, $2) on conflict (day) do update set calls = judge_usage.calls + $2", [day, n]);
      return null;
    });
  } catch {
    // The limits could not be read or counted: not asked.
    return "unread";
  }
}

/** Friend chats' judgements of site day `day`, every owner's together (`friend_judge_usage`): their part of the site's total. */
export async function friendJudgementsOn(q: Queryable, day: string): Promise<number> {
  const { rows } = await q.query<{ n: number }>("select coalesce(sum(continue_calls + guard_calls + start_calls), 0)::int as n from friend_judge_usage where day = $1::date", [day]);
  return rows[0]!.n;
}

/**
 * One friend-chat call, already reserved (`reserveFriendCalls`): `questions` about `state`, bounded as every judgement is (each channel
 * its `timeoutMs`). The answers by key (a key left out is no answer), or null when there is no judgement model or the call failed —
 * every caller fails closed.
 */
export async function askFriendJudge(deps: FriendJudgeDeps, state: string, questions: readonly Question[]): Promise<Map<string, Answer> | null> {
  const judgeConfig = deps.config.judge;
  if (deps.judge === null || judgeConfig === null) return null;
  try {
    return await deps.judge.ask(state, questions, AbortSignal.timeout(judgeConfig.timeoutMs * Math.max(1, judgeConfig.channels.length)));
  } catch {
    return null;
  }
}
