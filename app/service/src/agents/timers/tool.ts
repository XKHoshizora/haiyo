import { personZone } from "../../accounts/zone.ts";
import type { Db } from "../../db.ts";
import { UNUSABLE } from "../runtime/loop.ts";
import type { ToolOutcome } from "../runtime/port.ts";
import { askFriendJudge, reserveFriendCalls, type FriendJudgeDeps } from "../friends/judge.ts";
import { changeTimer, createTimer, cut, ownerTypedCall, SAID_MAX, stopTimer, TIMER_COLUMNS, timerByNumber, WHAT_MAX, type TimerRow } from "./store.ts";
import { calendarDate, clockTime, instantOf, isoIn, nextAfter, ruleOf, wallOf, weekdaysOf, type Rule } from "./when.ts";
import { TIMER_NOTES, TIMER_QUESTION, TIMER_YES } from "./words.ts";

/**
 * `timer` (design 2026-12-16, step 2 as built): the Agent sets, lists, changes and stops what it does at a set time, for its owner.
 *
 * - Who: `set`, `change` and `stop` act only when the reply answers a message its owner TYPED (store.ts `ownerTypedCall`: in the owner's
 *   own chat every message of theirs; in a group the owner's own call — never a relay, a file or someone else's call the owner retried).
 *   Anyone else's request is answered `owner_only`: nothing is done, and the Agent says so in its own words. `list` reads only.
 * - Whether: before a timer is saved (`set`, `change`), the site's decision model is asked ONE question about that typed message alone
 *   (`TIMER_QUESTION`; never a file, a quote, a page or anyone else's words): does the owner ask for something later or repeatedly? Yes
 *   above `TIMER_YES` saves it; no, unsure or no answer saves nothing, and the model is told so plainly (`unsure`), so it can ask. The
 *   question is counted as the friends' judge calls are (friends/judge.ts, its `guard` bucket and the site's day). With no decision model
 *   the tool is not offered at all (tools/index.ts).
 * - Where: a timer is set in the reply's room. From the owner's own chat the Agent reaches all of its timers in rooms it is still in; from
 *   a group, that group's.
 * - When: the server counts the next moment in the OWNER's zone (when.ts); relative times count from the owner's message, so the same
 *   message gives the same timer (store.ts `createTimer`). The answer gives facts, not words: the rule and ISO instants with their offset.
 *   A `once` already past is not set (`past`). `change` changes WHEN only; what is done changes only by the owner's words: the Agent stops
 *   the old one and sets a new one.
 *
 * Nothing here logs the owner's sentence, the rule or the note: counts and outcome classes only (none at all, today).
 */

export interface TimerToolDeps {
  db: Db;
  now: () => Date;
  /** The decision model and its counters (friends/judge.ts): the one question before a timer is saved. */
  judge: Omit<FriendJudgeDeps, "db">;
  /** After a commit that changed a timer of `conversationId`: tell whoever sees it (agents/timers/announce.ts). */
  changed?: (conversationId: string) => void;
}

export interface TimerScope {
  runId: string;
  agentId: string;
  ownerId: string;
  conversationId: string;
  /** The reply's place: its Agent's own conversation, or a group (the tool is offered nowhere else). */
  place: "own" | "group";
}

type Input = Record<string, unknown>;

/** What the model is told when its input does not make a rule (a note, never a sentence to repeat). */
const NEED = {
  repeat: "repeat 要写 once、daily、weekly 或 monthly。",
  time: "time 要写成 HH:MM（24 小时制）。",
  date: "once 要有 date（YYYY-MM-DD）和 time，或者 in_minutes。",
  weekdays: "weekly 要有 weekdays（1 是周一，7 是周日）。",
  day: "monthly 要有 day（1 到 31）。",
  number: "change 和 stop 要有 number（list 里的编号）。",
} as const;

/**
 * The rule `input` makes, over `base` (a change: what is not written stays as it was), counted from `asked` — the owner's message's own
 * time, so that the same message always makes the same rule — in `zone`; or why not. A `once` is fixed to its instant here.
 */
export function ruleFrom(input: Input, base: Rule | null, zone: string, asked: Date): Rule | string {
  const repeat = typeof input.repeat === "string" ? input.repeat : base?.repeat;
  const time = input.time === undefined ? (base !== null && base.repeat !== "once" ? base.time : null) : clockTime(input.time);
  switch (repeat) {
    case "once": {
      if (typeof input.in_minutes === "number" && Number.isInteger(input.in_minutes) && input.in_minutes >= 1) {
        return { repeat: "once", at: new Date(Math.ceil((asked.getTime() + input.in_minutes * 60_000) / 60_000) * 60_000).toISOString() };
      }
      const wasAt = base?.repeat === "once" ? wallOf(Date.parse(base.at), zone) : null;
      const date = input.date === undefined ? (wasAt ? { y: wasAt.y, m: wasAt.m, d: wasAt.d } : null) : calendarDate(input.date);
      const at = input.time === undefined && wasAt ? `${String(wasAt.h).padStart(2, "0")}:${String(wasAt.mi).padStart(2, "0")}` : clockTime(input.time);
      // (Only a clock time, no day: today's, in the owner's zone — past already, it is said so.)
      const day = date ?? (input.date === undefined && at !== null ? wallOf(asked.getTime(), zone) : null);
      if (day === null || at === null) return NEED.date;
      return { repeat: "once", at: new Date(instantOf(day.y, day.m, day.d, at, zone)).toISOString() };
    }
    case "daily":
      return time === null ? NEED.time : { repeat: "daily", time };
    case "weekly": {
      const days = input.weekdays === undefined ? (base?.repeat === "weekly" ? base.weekdays : null) : weekdaysOf(input.weekdays);
      if (days === null) return NEED.weekdays;
      if (time === null) return NEED.time;
      return days.length === 7 ? { repeat: "daily", time } : { repeat: "weekly", weekdays: days, time };
    }
    case "monthly": {
      const day = input.day === undefined ? (base?.repeat === "monthly" ? base.day : null) : typeof input.day === "number" && Number.isInteger(input.day) && input.day >= 1 && input.day <= 31 ? input.day : null;
      if (day === null) return NEED.day;
      return time === null ? NEED.time : { repeat: "monthly", day, time };
    }
    default:
      return NEED.repeat;
  }
}

/** The rule as the model is told it: facts, no words (a once by its instant on the owner's clock). */
const ruleFact = (rule: Rule, zone: string) => (rule.repeat === "once" ? { repeat: "once", at: isoIn(new Date(rule.at), zone) } : rule);

/** What the model is told of a timer: its number, its rule, what, and the next moment (none while it is paused). */
const shown = (row: TimerRow, zone: string) => {
  const rule = ruleOf(row.rule);
  return {
    number: row.n,
    ...(rule ? { rule: ruleFact(rule, zone) } : {}),
    what: row.what,
    ...(row.next_at ? { next: isoIn(row.next_at, zone) } : {}),
    ...(row.state === "paused" ? { paused: true } : {}),
  };
};

/** The decision model's one question about the owner's typed message: true only for yes above `TIMER_YES`. */
async function asksForLater(deps: TimerToolDeps, ownerId: string, said: string): Promise<boolean> {
  const judge = { ...deps.judge, db: deps.db };
  if ((await reserveFriendCalls(judge, ownerId, 1, "guard")) !== null) return false;
  const answer = (await askFriendJudge(judge, { owner_said: said }, [TIMER_QUESTION]))?.get(TIMER_QUESTION.key);
  return answer?.type === "noul" && answer.p > TIMER_YES;
}

/** One call of `timer` for `scope`'s reply. `noted` hears each timer the call set or changed (its reply's line goes under it). */
export async function timerTool(deps: TimerToolDeps, scope: TimerScope, input: unknown, noted: (id: string) => void): Promise<ToolOutcome> {
  if (typeof input !== "object" || input === null) return { output: { error: UNUSABLE } };
  const ask = input as Input;
  const { db } = deps;
  const zone = await personZone(db, scope.ownerId);
  const now = deps.now();
  // From the owner's own chat: every one of the Agent's timers in a room it is still in; from a group: that group's.
  const room = scope.place === "own" ? null : scope.conversationId;
  if (ask.do === "list") {
    // (A group's title as its owner may read it now: never one renamed after the owner left.)
    const { rows } = await db.query<TimerRow & { own: boolean; title: string | null }>(
      `select ${TIMER_COLUMNS}, t.conversation_id = ac.conversation_id as own,
              case when exists (select 1 from memberships v where v.conversation_id = c.id and v.principal_id = t.owner_id and v.left_seq is null)
                   then c.title end as title
         from agent_timers t join agent_conversations ac on ac.agent_id = t.agent_id join conversations c on c.id = t.conversation_id
        where t.agent_id = $1 and t.state in ('on', 'paused') and ($2::uuid is null or t.conversation_id = $2)
          and (t.conversation_id = ac.conversation_id
               or exists (select 1 from memberships m where m.conversation_id = t.conversation_id and m.principal_id = t.agent_id and m.left_seq is null))
        order by t.n`,
      [scope.agentId, room],
    );
    return { output: { timers: rows.map((r) => ({ ...shown(r, zone), ...(room === null ? { where: r.own ? "own" : { group: r.title ?? "" } } : {}) })), now: isoIn(now, zone) } };
  }
  if (ask.do !== "set" && ask.do !== "change" && ask.do !== "stop") return { output: { error: UNUSABLE } };
  const call = await ownerTypedCall(db, scope.runId);
  if (call === null) return { output: { state: "owner_only", note: TIMER_NOTES.owner_only } };
  const number = typeof ask.number === "number" && Number.isInteger(ask.number) ? ask.number : null;
  if (ask.do !== "set" && number === null) return { output: { error: NEED.number } };
  // Saving a timer (set, change) first asks the decision model about the owner's typed words alone.
  if (ask.do !== "stop" && !(await asksForLater(deps, scope.ownerId, call.text))) return { output: { state: "unsure", note: TIMER_NOTES.unsure } };

  const done = await db.tx(async (t) => {
    if (ask.do === "set") {
      const rule = ruleFrom(ask, null, zone, call.at);
      if (typeof rule === "string") return { output: { error: rule } };
      const next = nextAfter(rule, zone, now);
      if (next === null) return { output: { state: "past", now: isoIn(now, zone), note: TIMER_NOTES.past } };
      const what = typeof ask.what === "string" && ask.what.trim() !== "" ? ask.what.trim() : cut(call.text.trim(), WHAT_MAX);
      const made = await createTimer(t, {
        agentId: scope.agentId,
        ownerId: scope.ownerId,
        conversationId: scope.conversationId,
        rule,
        what,
        said: cut(call.text, SAID_MAX),
        saidSeq: call.seq,
        nextAt: next,
      });
      if (made === "full") return { output: { state: "full", note: TIMER_NOTES.full } };
      return { row: made, output: { state: "set", ...shown(made, zone), now: isoIn(now, zone), note: TIMER_NOTES.set } };
    }
    const row = await timerByNumber(t, scope.agentId, number!, room);
    if (row === null) return { output: { state: "not_found", note: TIMER_NOTES.not_found } };
    if (ask.do === "stop") {
      const stopped = await stopTimer(t, row.id, "owner");
      return { row: stopped, output: { state: "stopped", number: stopped.n, note: TIMER_NOTES.stopped } };
    }
    const rule = ruleFrom(ask, ruleOf(row.rule), zone, call.at);
    if (typeof rule === "string") return { output: { error: rule } };
    const next = nextAfter(rule, zone, now);
    if (next === null) return { output: { state: "past", now: isoIn(now, zone), note: TIMER_NOTES.past } };
    const changed = await changeTimer(t, row.id, rule, next);
    return { row: changed, output: { state: "changed", ...shown(changed, zone), now: isoIn(now, zone), note: TIMER_NOTES.changed } };
  });
  if ("row" in done && done.row) {
    noted(done.row.id);
    deps.changed?.(scope.conversationId);
    if (done.row.conversation_id !== scope.conversationId) deps.changed?.(done.row.conversation_id);
  }
  return { output: done.output };
}
