import { personZone } from "../../accounts/zone.ts";
import type { Db } from "../../db.ts";
import { ownerCallOf } from "../runs.ts";
import { UNUSABLE } from "../runtime/loop.ts";
import type { ToolOutcome } from "../runtime/port.ts";
import { changeTimer, createTimer, cut, SAID_MAX, stopTimer, TIMER_COLUMNS, timerByNumber, WHAT_MAX, wordsOf, type TimerRow } from "./store.ts";
import { calendarDate, clockTime, instantOf, momentWords, nextAfter, ruleOf, ruleWords, wallOf, weekdaysOf, type Rule } from "./when.ts";
import { TIMER_NOTES } from "./words.ts";

/**
 * `timer` (design 2026-12-16, step 2 as built): the Agent sets, lists, changes and stops what it does at a set time, for its owner.
 *
 * - Who: `set`, `change` and `stop` act only when the reply answers words its owner TYPED (runs.ts `ownerCallOf`: in the owner's own
 *   chat every message of theirs; in a group the owner's own call — never a relay, never someone else's call the owner retried). Anyone
 *   else's request is answered `owner_only`: nothing is done, and the Agent says so in its own words. `list` reads only: in a group that
 *   group's timers, which its members see under the answers anyway.
 * - Where: a timer is set in the reply's room. From the owner's own chat the Agent reaches all of its timers; from a group, that group's.
 * - When: the server counts the next moment in the OWNER's zone (when.ts) and answers with it in words, and the present, so that what the
 *   Agent says is true. A `once` already past is not set (`past`).
 *
 * Nothing here logs the owner's sentence, the rule or the note: counts and outcome classes only (none at all, today).
 */

export interface TimerToolDeps {
  db: Db;
  now: () => Date;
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
 * The rule `input` makes, over `base` (a change: what is not written stays as it was), with the present `now` in `zone`; or why not.
 * A `once` is fixed to its instant here.
 */
export function ruleFrom(input: Input, base: Rule | null, zone: string, now: Date): Rule | string {
  const repeat = typeof input.repeat === "string" ? input.repeat : base?.repeat;
  const time = input.time === undefined ? (base !== null && base.repeat !== "once" ? base.time : null) : clockTime(input.time);
  switch (repeat) {
    case "once": {
      if (typeof input.in_minutes === "number" && Number.isInteger(input.in_minutes) && input.in_minutes >= 1) {
        return { repeat: "once", at: new Date(Math.ceil((now.getTime() + input.in_minutes * 60_000) / 1000) * 1000).toISOString() };
      }
      const wasAt = base?.repeat === "once" ? wallOf(Date.parse(base.at), zone) : null;
      const date = input.date === undefined ? (wasAt ? { y: wasAt.y, m: wasAt.m, d: wasAt.d } : null) : calendarDate(input.date);
      const at = input.time === undefined && wasAt ? `${String(wasAt.h).padStart(2, "0")}:${String(wasAt.mi).padStart(2, "0")}` : clockTime(input.time);
      // (Only a clock time, no day: today's, in the owner's zone — past already, it is said so.)
      const day = date ?? (input.date === undefined && at !== null ? wallOf(now.getTime(), zone) : null);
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

/** What the model is told of a timer: its number, when, what, and the next moment (none while it is paused). */
const shown = (row: TimerRow, zone: string) => ({
  number: row.n,
  when: wordsOf(row, zone),
  what: row.what,
  ...(row.next_at ? { next: momentWords(row.next_at, zone) } : {}),
  ...(row.state === "paused" ? { paused: true } : {}),
});

/** One call of `timer` for `scope`'s reply. `noted` hears each timer the call set or changed (its reply's line goes under it). */
export async function timerTool(deps: TimerToolDeps, scope: TimerScope, input: unknown, noted: (id: string) => void): Promise<ToolOutcome> {
  if (typeof input !== "object" || input === null) return { output: { error: UNUSABLE } };
  const ask = input as Input;
  const { db } = deps;
  const zone = await personZone(db, scope.ownerId);
  const now = deps.now();
  // From the owner's own chat: every one of the Agent's timers; from a group: that group's.
  const room = scope.place === "own" ? null : scope.conversationId;
  if (ask.do === "list") {
    const { rows } = await db.query<TimerRow & { own: boolean; title: string | null }>(
      `select ${TIMER_COLUMNS}, t.conversation_id = ac.conversation_id as own, c.title
         from agent_timers t join agent_conversations ac on ac.agent_id = t.agent_id join conversations c on c.id = t.conversation_id
        where t.agent_id = $1 and t.state in ('on', 'paused') and ($2::uuid is null or t.conversation_id = $2)
        order by t.n`,
      [scope.agentId, room],
    );
    return { output: { timers: rows.map((r) => ({ ...shown(r, zone), ...(room === null ? { where: r.own ? "私聊" : (r.title ?? "群") } : {}) })), now: momentWords(now, zone) } };
  }
  if (ask.do !== "set" && ask.do !== "change" && ask.do !== "stop") return { output: { error: UNUSABLE } };
  const call = await ownerCallOf(db, scope.runId);
  if (call === null) return { output: { state: "owner_only", note: TIMER_NOTES.owner_only } };
  const number = typeof ask.number === "number" && Number.isInteger(ask.number) ? ask.number : null;
  if (ask.do !== "set" && number === null) return { output: { error: NEED.number } };

  const done = await db.tx(async (t) => {
    if (ask.do === "set") {
      const rule = ruleFrom(ask, null, zone, now);
      if (typeof rule === "string") return { output: { error: rule } };
      const next = nextAfter(rule, zone, now);
      if (next === null) return { output: { state: "past", now: momentWords(now, zone), note: TIMER_NOTES.past } };
      const what = typeof ask.what === "string" && ask.what.trim() !== "" ? ask.what.trim() : cut(call.text.trim(), WHAT_MAX);
      const made = await createTimer(t, {
        agentId: scope.agentId,
        ownerId: scope.ownerId,
        conversationId: scope.conversationId,
        rule,
        what: what === "" ? "到点提醒" : what,
        said: cut(call.text, SAID_MAX),
        saidSeq: call.seq,
        nextAt: next,
      });
      if (made === "full") return { output: { state: "full", note: TIMER_NOTES.full } };
      return { row: made, output: { state: "set", ...shown(made, zone), now: momentWords(now, zone), note: TIMER_NOTES.set } };
    }
    const row = await timerByNumber(t, scope.agentId, number!, room);
    if (row === null) return { output: { state: "not_found", note: TIMER_NOTES.not_found } };
    if (ask.do === "stop") {
      const stopped = await stopTimer(t, row.id, "owner");
      return { row: stopped, output: { state: "stopped", number: stopped.n, note: TIMER_NOTES.stopped } };
    }
    const rule = ruleFrom(ask, ruleOf(row.rule), zone, now);
    if (typeof rule === "string") return { output: { error: rule } };
    const next = nextAfter(rule, zone, now);
    if (next === null) return { output: { state: "past", now: momentWords(now, zone), note: TIMER_NOTES.past } };
    const what = typeof ask.what === "string" && ask.what.trim() !== "" ? ask.what.trim() : undefined;
    const changed = await changeTimer(t, row.id, rule, next, what);
    return { row: changed, output: { state: "changed", ...shown(changed, zone), when: ruleWords(rule, zone), now: momentWords(now, zone), note: TIMER_NOTES.changed } };
  });
  if ("row" in done && done.row) {
    noted(done.row.id);
    deps.changed?.(scope.conversationId);
    if (done.row.conversation_id !== scope.conversationId) deps.changed?.(done.row.conversation_id);
  }
  return { output: done.output };
}
