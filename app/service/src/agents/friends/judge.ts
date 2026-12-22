import type { FastifyBaseLogger } from "fastify";
import { siteDay } from "../../accounts/store.ts";
import type { Config } from "../../config.ts";
import type { Db } from "../../db.ts";
import { REVEALS_PER_CALL } from "../../errands/judge.ts";
import type { Answer, Judge, Question } from "../../judge/client.ts";
import { chargeJudgements, judgementsOn, lockJudgementsOn, releaseJudgement, reserveOptional, wentOut } from "../../judge/day.ts";

/**
 * Agent friends, step A (design §4.4): the friends' judge bucket. Every question a friend chat puts to the site's judgement model — who
 * speaks next (CONTINUE), whether a line reveals something private (the guard's `reveals`), whether a quiet pair opens an exchange
 * (START) — is counted BEFORE it is sent, in `friend_judge_usage` (migration 114) AND in the site's one daily total `judge_usage`
 * (review #7: as an errand's call is), never in `errand_judge_usage`. So the site's daily limit holds over everyone's calls (the
 * errands', memory's and the groups' checks all read `judge_usage`), and START — the one call nobody's message asked for — cannot use the chats'.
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

/** The guard ranks at most this many items: whichever of its two caps binds. */
export function guardItemsLimit(E: Config["errands"]): number {
  return Math.min(E.revealsMax, REVEALS_PER_CALL * E.revealsCalls);
}

/** A group worker can die after reserving and before recording the decision. The mark goes with both counters, never in
 * a second transaction. The group row comes before the day lock; nobody takes a conversation or an Agent after either. */
export async function reserveGroupJudgement(deps: FriendJudgeDeps, ownerId: string, conversationId: string, lease: string, calls: number) {
  const refusal = await reserve(deps, ownerId, calls, "continue", undefined, { conversationId, lease });
  if (refusal !== null) deps.log.info({ metric: "friend_judge_refused", which: "continue", reason: refusal }, "a group judgement was not asked");
  return refusal;
}

/**
 * A quiet group's question (group-start.ts): nobody's line asks it, so it is the optional question. It takes nothing of an owner's
 * allowance or of the friend chats' share: one unit of the site's optional share on site day `day` (judge/day.ts `reserveOptional`).
 * Null when reserved.
 */
export function reserveGroupStart(deps: FriendJudgeDeps, day: string): Promise<FriendJudgeRefusal | null> {
  // Nobody waits for it to leave: the day's row is waited for a second at most.
  return reserveOptional(deps, day, new AbortController().signal);
}

/** The group's row if any, then the site day's advisory lock, then the two counters, in the same order for every caller. */
async function reserve(
  deps: FriendJudgeDeps, ownerId: string, calls: number, which: FriendWhich, alsoOwner?: string,
  group?: { conversationId: string; lease: string },
): Promise<FriendJudgeRefusal | null> {
  const F = deps.config.friends;
  const judgeConfig = deps.config.judge;
  if (deps.judge === null || judgeConfig === null) return "no_judge";
  const day = siteDay(new Date(), deps.config.siteTimezone);
  try {
    return await deps.db.tx(async (t) => {
      let n = calls;
      if (group) {
        const current = await t.query<{ judge_reserved: number }>(
          "select judge_reserved from agent_groups where conversation_id = $1 and judge_at = $2 for update",
          [group.conversationId, group.lease],
        );
        if (!current.rows[0]) return "unread";
        // A restarted judgement can have fewer candidates after a stop, or more after a resume.
        // Keep the earlier reservation and charge only the extra calls. Never change the count on
        // a refusal, and never carry the extra over to a retry of this transaction.
        n -= current.rows[0].judge_reserved;
        if (n <= 0) return null;
      }
      await lockJudgementsOn(t, day);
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
      if (group) await t.query("update agent_groups set judge_reserved = $2 where conversation_id = $1", [group.conversationId, calls]);
      await chargeJudgements(t, day, n);
      return null;
    });
  } catch {
    // The limits could not be read or counted: not asked.
    return "unread";
  }
}

/**
 * One friend-chat call, already reserved (`reserveFriendCalls`): `questions` about `state`, bounded as every judgement is (each channel
 * its `timeoutMs`). The answers by key (a key left out is no answer), or null when there is no judgement model or the call failed —
 * no new speaker is authorised. An Agent group may already have unanswered requests from before that line. `optionalOn`: the question
 * is one nobody's line needs, and its unit was taken on this site day (`reserveOptional`). It leaves the judgement's last places in
 * flight to those that are needed (judge/client.ts `ask`); when its request never went out its unit goes back to the optional share of
 * that same day, as every kind's does (judge/day.ts).
 */
export async function askFriendJudge(deps: FriendJudgeDeps, state: string | object, questions: readonly Question[], stop?: AbortSignal, optionalOn?: string): Promise<Map<string, Answer> | null> {
  const judgeConfig = deps.config.judge;
  if (deps.judge === null || judgeConfig === null) return null;
  try {
    const deadline = AbortSignal.timeout(judgeConfig.timeoutMs * Math.max(1, judgeConfig.channels.length));
    const signal = stop ? AbortSignal.any([stop, deadline]) : deadline;
    const optional = optionalOn !== undefined;
    return await (typeof state === "string"
      ? deps.judge.ask(state, questions, signal, undefined, optional)
      : deps.judge.ask(JSON.stringify(state), questions, signal, "json", optional));
  } catch (err) {
    if (optionalOn !== undefined && !wentOut(err)) await releaseJudgement(deps.db, optionalOn, "optional").catch(() => {});
    return null;
  }
}
