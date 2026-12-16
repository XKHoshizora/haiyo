import type { FastifyBaseLogger } from "fastify";
import { siteDay } from "../../accounts/store.ts";
import type { Config } from "../../config.ts";
import type { Db, Queryable } from "../../db.ts";
import { REVEALS_PER_CALL } from "../../errands/judge.ts";
import type { Answer, Judge, Question } from "../../judge/client.ts";
import { judgementsOn, lockJudgementsOn } from "../proactive/decide.ts";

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

/** The guard ranks at most this many items. Keep its two caps together: whichever binds also
 * decides how many batches an optional question must leave room for. */
export function guardItemsLimit(E: Config["errands"]): number {
  return Math.min(E.revealsMax, REVEALS_PER_CALL * E.revealsCalls);
}

/** The guard reserves one batch at a time. Even a single item in its last batch needs a whole
 * call, and the next speaker's items are unknown here. Leave a full guard at every limit under
 * the same day lock, without charging those calls. A closed threshold sends no batches. */
export function reserveOptional(deps: FriendJudgeDeps & { config: Pick<Config, "errands"> }, ownerId: string, signal: AbortSignal) {
  const E = deps.config.errands;
  const spare = E.revealsAt === null ? 0 : Math.ceil(guardItemsLimit(E) / REVEALS_PER_CALL);
  return reserve(deps, ownerId, 1, "guard", undefined, undefined, { signal, spare });
}

/** A group worker can die after reserving and before recording the decision. The mark goes with both counters, never in
 * a second transaction. The group row comes before the day lock; nobody takes a conversation or an Agent after either. */
export async function reserveGroupJudgement(deps: FriendJudgeDeps, ownerId: string, conversationId: string, lease: string, calls: number) {
  const refusal = await reserve(deps, ownerId, calls, "continue", undefined, { conversationId, lease });
  if (refusal !== null) deps.log.info({ metric: "friend_judge_refused", which: "continue", reason: refusal }, "a group judgement was not asked");
  return refusal;
}

/** The share of each daily allowance an optional question may use (`reserveOptional`). */
const OPTIONAL_PART = 0.5;

/**
 * A quiet group's question (group-start.ts): nobody's line asks it, so it is optional. Counted in the site's day alone and on no owner,
 * so it never takes what an owner's Agents need to answer; refused once it would take the site's day past `OPTIONAL_PART`, as every
 * optional question (`reserveOptional`). Null when reserved, else why not (counted as every refusal here).
 */
export async function reserveGroupStart(deps: FriendJudgeDeps): Promise<FriendJudgeRefusal | null> {
  const judgeConfig = deps.config.judge;
  const day = siteDay(new Date(), deps.config.siteTimezone);
  const refusal = deps.judge === null || judgeConfig === null ? "no_judge" : await deps.db.tx(async (t) => {
    await lockJudgementsOn(t, day);
    if ((await judgementsOn(t, day)) + 1 > judgeConfig.dailyLimit * OPTIONAL_PART) return "site" as const;
    await t.query("insert into judge_usage (day, calls) values ($1::date, 1) on conflict (day) do update set calls = judge_usage.calls + 1", [day]);
    return null;
  }).catch(() => "unread" as const);
  if (refusal !== null) deps.log.info({ metric: "friend_judge_refused", which: "group_start", reason: refusal }, "a quiet group's question was not asked");
  return refusal;
}

/** The group's row if any, then the site day's advisory lock, then the two counters, in the same order for every caller. */
async function reserve(
  deps: FriendJudgeDeps, ownerId: string, calls: number, which: FriendWhich, alsoOwner?: string,
  group?: { conversationId: string; lease: string },
  optional?: { signal: AbortSignal; spare: number },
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
      // A connection may still be waiting when the optional caller gives up. Bound
      // that wait too, and never spend a guard's place after the caller left.
      const spare = optional?.spare ?? 0;
      // An optional question is asked of ordinary replies, so its number grows with every reply on the site. It may only
      // ever use the first half of each allowance: what Agents' chats and the guards NEED is never crowded out by it, and
      // once its half is gone the optional question is simply not asked for the rest of the day (nothing else changes).
      const over = (used: number, limit: number) => used + n + spare > limit || (optional !== undefined && used + n > limit * OPTIONAL_PART);
      if (optional) {
        optional.signal.throwIfAborted();
        await t.query("set local lock_timeout = '1s'");
      }
      await lockJudgementsOn(t, day);
      optional?.signal.throwIfAborted();
      const used = await t.query<{ mine: number; theirs: number; all_calls: number; starts: number }>(
        `select coalesce(sum(continue_calls + guard_calls + start_calls) filter (where owner_id = $2), 0)::int as mine,
                coalesce(sum(continue_calls + guard_calls + start_calls) filter (where owner_id = $3::uuid), 0)::int as theirs,
                coalesce(sum(continue_calls + guard_calls + start_calls), 0)::int as all_calls,
                coalesce(sum(start_calls), 0)::int as starts
           from friend_judge_usage where day = $1::date`,
        [day, ownerId, alsoOwner ?? null],
      );
      const u = used.rows[0]!;
      if (over(u.mine, F.judgePerOwnerDay) || (alsoOwner !== undefined && u.theirs + n > F.judgePerOwnerDay)) return "owner";
      if (over(u.all_calls, F.judgeShare * judgeConfig.dailyLimit)) return "share";
      if (which === "start" && u.starts + n > F.startShare * judgeConfig.dailyLimit) return "start_share";
      // The site's one daily total (`judge_usage`) holds the friends' calls too (review #7): every other consumer's limit reads it.
      if (over(await judgementsOn(t, day), judgeConfig.dailyLimit)) return "site";
      optional?.signal.throwIfAborted();
      const column = COLUMN[which];
      await t.query(
        `insert into friend_judge_usage (owner_id, day, ${column}) values ($1, $2::date, $3)
         on conflict (owner_id, day) do update set ${column} = friend_judge_usage.${column} + $3`,
        [ownerId, day, n],
      );
      if (group) await t.query("update agent_groups set judge_reserved = $2 where conversation_id = $1", [group.conversationId, calls]);
      await t.query("insert into judge_usage (day, calls) values ($1::date, $2) on conflict (day) do update set calls = judge_usage.calls + $2", [day, n]);
      optional?.signal.throwIfAborted();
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
 * no new speaker is authorised. An Agent group may already have unanswered requests from before that line. `optional`: the question
 * nobody's line needs, which leaves the judgement's last places in flight to those that do (judge/client.ts `ask`).
 */
export async function askFriendJudge(deps: FriendJudgeDeps, state: string | object, questions: readonly Question[], stop?: AbortSignal, optional = false): Promise<Map<string, Answer> | null> {
  const judgeConfig = deps.config.judge;
  if (deps.judge === null || judgeConfig === null) return null;
  try {
    const deadline = AbortSignal.timeout(judgeConfig.timeoutMs * Math.max(1, judgeConfig.channels.length));
    const signal = stop ? AbortSignal.any([stop, deadline]) : deadline;
    return await (typeof state === "string"
      ? deps.judge.ask(state, questions, signal, undefined, optional)
      : deps.judge.ask(JSON.stringify(state), questions, signal, "json", optional));
  } catch {
    return null;
  }
}
