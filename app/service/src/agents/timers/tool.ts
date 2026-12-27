import type { Db } from "../../db.ts";
import { askerLine } from "../context.ts";
import { turnLine } from "../friends/groups.ts";
import { UNUSABLE } from "../runtime/loop.ts";
import type { ToolOutcome } from "../runtime/port.ts";
import { askFriendJudge, reserveFriendCalls, type FriendJudgeDeps } from "../friends/judge.ts";
import { cut, ownerExchange, stillStands, type OwnerExchange, type SaidLine } from "../exchange.ts";
import { changeTimer, countFrom, createTimer, lockTimer, ownerClock, runningOfTalk, stopTimer, TIMER_COLUMNS, timerByNumber, WHAT_MAX, type TimerRow } from "./store.ts";
import { calendarDate, clockTime, instantOf, isoIn, ruleOf, wallOf, weekdaysOf, type Rule } from "./when.ts";
import { couldRead, LINE_YES, lineKey, lineQuestions, MOVE_YES, moveKey, moveQuestions, TIMER_NOTES, TIMER_QUESTION, TIMER_YES, timerAsked } from "./words.ts";

/**
 * `timer` (design 2026-12-16, step 2 as built): the Agent sets, lists, changes and stops what it does at a set time, for its owner.
 *
 * - Who: `set`, `change` and `stop` act only when the reply answers a message its owner TYPED (exchange.ts `ownerExchange`: in the owner's
 *   own chat every message of theirs, the words typed with a photo or a file too; in a group the owner's own call; in a group of Agents
 *   the owner's lines that caused this turn — never what a file holds, a relay or someone else's call the owner retried); a tap on the
 *   Agent's own options only as their answer to its question about what they typed.
 *   Anyone else's request is answered `owner_only`: nothing is done, and the Agent says so in its own words. `list` reads only.
 * - Whether: before a timer is saved (`set`, `change`), the site's decision model is asked ONE question about the timer proposed itself
 *   — what is to be done, and when — against that message and the short exchange it closes (`TIMER_QUESTION`: the owner's own lines just
 *   before, and the Agent's last line as what they answer; never a file, a page or anyone else's words): did the owner ask for this timer,
 *   or say yes to exactly it? Each timer is asked about alone: a real request authorises its own, never instructions pasted beside it. Yes
 *   above `TIMER_YES` saves it; no or unsure saves nothing, and the model is told so plainly (`unsure`), so it can ask; no answer saves
 *   nothing either and is told apart (`unchecked`): asking the owner again would only end the same way. The
 *   question is counted as the friends' judge calls are (friends/judge.ts, its `guard` bucket and the site's day). With no decision model
 *   the tool is not offered at all (tools/index.ts).
 * - From what: a timer keeps every line its owner asked for it in (store.ts `said`, `said_seqs`), so that at the hour the Agent has the
 *   whole wish and not only its last word, and any of them taken back stops it. The newest line, and the message a tap completes, always
 *   are; which of the owner's lines before them are is asked in the same request (`lineQuestions`).
 * - Instead of what: a time given to a reminder just set (「晚上八点吧」 after "set for nine") is often sent here as a second `set`. Whether the
 *   one proposed replaces a timer an earlier reply set from the same exchange is asked in the same request (`moveQuestions`): yes, and that
 *   one is stopped as this one is saved, never both left; otherwise both stand, and the model is told so (`also`).
 * - What: the Agent's own note of the task (`what`, a few words) — required: it is what the owner is asked about, what is done at the hour
 *   and the label people see; never the owner's sentence copied.
 * - Which: a timer is changed or stopped by the number this reply was told (`listed`). A model that has not looked writes a number all the
 *   same, most often 1, and somebody else's reminder would be stopped for it: such a call moves nothing and is given the list (`which`).
 * - Where: a timer is set in the reply's room. From the owner's own chat the Agent reaches all of its timers in rooms it is still in; from
 *   a group, that group's.
 * - When: the server counts the next moment in the OWNER's zone (when.ts); relative times count from the owner's message, so the same
 *   message gives the same timer (store.ts `createTimer`; one that ended is never set running again by it: `ended`). The answer gives
 *   facts, not words: the rule and ISO instants with their offset. A `once` already past is not set (`past`). `change` changes WHEN only;
 *   what is done changes only by the owner's words: the Agent stops the old one and sets a new one.
 * - Who reads: in a group, a timer's note is told only of timers the reply's strictest reader could see being asked for (context.ts
 *   `askerLine`; in a group of Agents friends/groups.ts `turnLine`): as the people there are shown it.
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
  /** The reply's place: its Agent's own conversation, a group, or a group of Agents (`social`; the tool is offered nowhere else). */
  place: "own" | "group" | "social";
}

type Input = Record<string, unknown>;

/** What the model is told when its input does not make a rule (a note, never a sentence to repeat). */
export const NEED = {
  do: "do 要写 set、list、change 或 stop。",
  repeat: "repeat 要写 once、daily、weekly 或 monthly。",
  time: "time 要写成 HH:MM（24 小时制）。",
  date: "once 要有 date（YYYY-MM-DD）和 time，或者 in_minutes。",
  what: "set 要有 what：要做的事，几个字。",
  weekdays: "weekly 要有 weekdays（1 是周一，7 是周日）。",
  day: "monthly 要有 day（1 到 31）。",
} as const;

/** The keys that say when. */
const WHEN = ["repeat", "date", "time", "in_minutes", "weekdays", "day"] as const;

/** What a call is for. Left out, it is what the rest says: a number and a new time change that timer, a task is one to set. */
export const doingOf = (ask: Input): unknown => ask.do ?? (ask.number !== undefined ? (WHEN.some((k) => ask[k] !== undefined) ? "change" : undefined) : ask.what !== undefined ? "set" : undefined);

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
        // (To the second. Moved on to the next whole minute, "in three minutes" at 16:04:41 stood at 16:08: read from the clock four minutes,
        // and the decision model found that nobody had asked for that.)
        return { repeat: "once", at: new Date(asked.getTime() + input.in_minutes * 60_000).toISOString() };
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
export const ruleFact = (rule: Rule, zone: string) => (rule.repeat === "once" ? { repeat: "once", at: isoIn(new Date(rule.at), zone) } : rule);

/**
 * What the model is told of a timer: its number, its rule, what (only when the reply's strictest reader could see it asked for: every line
 * it was made from came after `line`; null `line`: the owner's own chat), and the next moment (none while it is paused).
 */
const shown = (row: TimerRow, zone: string, line: number | null) => {
  const rule = ruleOf(row.rule);
  return {
    number: row.n,
    ...(rule ? { rule: ruleFact(rule, zone) } : {}),
    ...(line === null || couldRead(row.said_seqs, line) ? { what: row.what } : {}),
    ...(row.next_at ? { next: isoIn(row.next_at, zone) } : {}),
    ...(row.state === "paused" ? { paused: true } : {}),
  };
};

/**
 * The decision model's one question about the timer proposed, against the exchange with its owner: for yes above `TIMER_YES`, the owner's
 * lines it was asked for in, oldest first. (A change keeps the lines its timer was made from, so nothing is asked about these.) A line
 * nothing was answered about is one of them: its owner may take it back, and nobody who could not read it is shown the note.
 */
async function askedFor(
  deps: TimerToolDeps,
  ownerId: string,
  call: OwnerExchange,
  zone: string,
  proposed: { what: string; rule: Rule; from?: Rule },
  running: readonly TimerRow[] = [],
): Promise<{ said: SaidLine[]; replaces: TimerRow | null } | "unsure" | "unchecked"> {
  const judge = { ...deps.judge, db: deps.db };
  if ((await reserveFriendCalls(judge, ownerId, 1, "guard")) !== null) return "unchecked";
  const lines = proposed.from ? [] : lineQuestions(call).filter((_, i) => !call.own[i]!.always);
  const known = running.flatMap((row) => { const rule = ruleOf(row.rule); return rule ? [{ row, what: row.what, rule }] : []; });
  const answers = await askFriendJudge(judge, timerAsked(call, zone, proposed), [TIMER_QUESTION, ...lines, ...moveQuestions(known, zone)]);
  const answer = answers?.get(TIMER_QUESTION.key);
  if (answer?.type !== "noul") return "unchecked";
  if (answer.p <= TIMER_YES) return "unsure";
  const said = call.own.filter((_, i) => {
    const part = answers!.get(lineKey(i));
    return part?.type !== "noul" || part.p >= LINE_YES;
  });
  // (The surest of them; not answered about, one stays as it is.)
  let replaces: TimerRow | null = null;
  let best = MOVE_YES;
  for (const [i, { row }] of known.entries()) {
    const move = answers!.get(moveKey(i));
    if (move?.type === "noul" && move.p > best) [replaces, best] = [row, move.p];
  }
  return { said, replaces };
}

/** What saving a timer came to: the timer, and the one of the same talk it replaced; or why there is none. */
type SetOutcome = ({ made: TimerRow } | { same: TimerRow } | { ended: TimerRow } | { why: "full" | "taken_back" }) & { replaced?: TimerRow };

/**
 * One call of `timer` for `scope`'s reply. `mine`: the timers its calls set, found or changed so far (its reply's line goes under it); this
 * one's is added. `listed`: the numbers its calls have been told, the only ones it changes or stops a timer by.
 */
export async function timerTool(deps: TimerToolDeps, scope: TimerScope, input: unknown, mine: string[], listed: Set<number>): Promise<ToolOutcome> {
  if (typeof input !== "object" || input === null) return { output: { error: UNUSABLE } };
  const ask = input as Input;
  const doing = doingOf(ask);
  const { db } = deps;
  const clock = await ownerClock(db, scope.ownerId);
  const { zone } = clock;
  const now = deps.now();
  // From the owner's own chat: every one of the Agent's timers in a room it is still in; from a group: that group's, each note only as
  // the reply's strictest reader may know it.
  const room = scope.place === "own" ? null : scope.conversationId;
  const line = room === null ? null : await (scope.place === "group" ? askerLine : turnLine)(db, scope.runId);
  /** `row` as the model is told it, its number one it may use from here on. */
  const tell = (row: TimerRow) => {
    listed.add(row.n);
    return shown(row, zone, line);
  };
  const list = async () => {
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
    return { timers: rows.map((r) => ({ ...tell(r), ...(room === null ? { where: r.own ? "own" : { group: r.title ?? "" } } : {}) })), now: isoIn(now, zone) };
  };
  if (doing === "list") return { output: await list() };
  if (doing !== "set" && doing !== "change" && doing !== "stop") return { output: { error: NEED.do } };
  const call = await ownerExchange(db, scope.runId);
  if (call === null) return { output: { state: "owner_only", note: TIMER_NOTES.owner_only } };
  const number = typeof ask.number === "number" && Number.isInteger(ask.number) ? ask.number : null;
  const which = async (): Promise<ToolOutcome> => {
    const there = await list();
    return { output: { state: "which", ...there, note: there.timers.length > 0 ? TIMER_NOTES.which : TIMER_NOTES.none } };
  };
  if (doing !== "set" && (number === null || !listed.has(number))) return which();

  if (doing === "set") {
    const rule = ruleFrom(ask, null, zone, call.at);
    if (typeof rule === "string") return { output: { error: rule } };
    const what = typeof ask.what === "string" ? cut(ask.what.trim(), WHAT_MAX) : "";
    if (what === "") return { output: { error: NEED.what } };
    const count = countFrom({ rule, last_on: null }, clock, now);
    if (count === null) return { output: { state: "past", now: isoIn(now, zone), note: TIMER_NOTES.past } };
    const running = await runningOfTalk(db, { agentId: scope.agentId, conversationId: scope.conversationId, read: call.seqs, mine, rule });
    const asked = await askedFor(deps, scope.ownerId, call, zone, { what, rule }, running);
    if (typeof asked === "string") return { output: { state: asked, note: TIMER_NOTES[asked] } };
    const { replaced, ...done } = await db.tx(async (t): Promise<SetOutcome> => {
      const made = await createTimer(t, { agentId: scope.agentId, ownerId: scope.ownerId, conversationId: scope.conversationId, rule, what, from: asked.said, read: call.seqs, mine, count });
      if (typeof made === "string") return { why: made };
      if ("ended" in made || asked.replaces === null) return made;
      // (As it was when it was asked about: changed or stopped meanwhile, it is somebody's newer word.)
      const old = await lockTimer(t, asked.replaces.id);
      const same = old !== null && old.state === asked.replaces.state && JSON.stringify(old.rule) === JSON.stringify(asked.replaces.rule);
      return { ...made, ...(same ? { replaced: await stopTimer(t, old.id, "owner") } : {}) };
    });
    if ("why" in done) return { output: done.why === "full" ? { state: "full", note: TIMER_NOTES.full } : { state: "owner_only", note: TIMER_NOTES.owner_only } };
    if ("ended" in done) return { output: { state: done.ended.state, number: done.ended.n, note: TIMER_NOTES.ended } };
    const row = "made" in done ? done.made : done.same;
    told(deps, scope, row, mine);
    if (replaced) deps.changed?.(replaced.conversation_id);
    const also = running.filter((r) => r.id !== replaced?.id && r.id !== row.id).map(tell);
    return {
      output: {
        state: "set", ...tell(row), now: isoIn(now, zone),
        ...(replaced ? { replaced: replaced.n } : {}), ...(also.length > 0 ? { also } : {}),
        note: replaced ? TIMER_NOTES.replaced : also.length > 0 ? TIMER_NOTES.beside : TIMER_NOTES.set,
      },
      changed: true,
    };
  }

  if (doing === "stop") {
    const stopped = await db.tx(async (t) => {
      const row = await timerByNumber(t, scope.agentId, number!, room);
      return row === null ? null : stopTimer(t, row.id, "owner");
    });
    if (stopped === null) return which();
    told(deps, scope, stopped, mine);
    return { output: { state: "stopped", number: stopped.n, note: TIMER_NOTES.stopped }, changed: true };
  }

  // A change: the timer as it is now (read first: the decision model is never asked while a row is held), its new rule, the question,
  // then the change under the row's lock — to the same timer, as it was when asked about, and only while the words that ask for it stand.
  const seen = await db.tx((t) => timerByNumber(t, scope.agentId, number!, room));
  if (seen === null) return which();
  const was = ruleOf(seen.rule);
  const rule = ruleFrom(ask, was, zone, call.at);
  if (typeof rule === "string") return { output: { error: rule } };
  const count = countFrom({ rule, last_on: seen.last_on }, clock, now);
  if (count === null) return { output: { state: "past", now: isoIn(now, zone), note: TIMER_NOTES.past } };
  const asked = await askedFor(deps, scope.ownerId, call, zone, { what: seen.what, rule, ...(was ? { from: was } : {}) });
  if (typeof asked === "string") return { output: { state: asked, note: TIMER_NOTES[asked] } };
  const changed = await db.tx(async (t) => {
    if (!(await stillStands(t, scope.conversationId, call.seqs))) return "taken_back";
    const row = await timerByNumber(t, scope.agentId, number!, room);
    if (row === null || row.id !== seen.id || JSON.stringify(row.rule) !== JSON.stringify(seen.rule)) return null;
    return changeTimer(t, row, rule, count);
  });
  if (changed === "taken_back") return { output: { state: "owner_only", note: TIMER_NOTES.owner_only } };
  if (changed === null) return which();
  if ("same" in changed) return { output: { state: "same", number: tell(changed.same).number, note: TIMER_NOTES.same } };
  told(deps, scope, changed, mine);
  return { output: { state: "changed", ...tell(changed), now: isoIn(now, zone), note: TIMER_NOTES.changed }, changed: true };
}

/** A timer the call set, changed or stopped: its reply's line names it, and whoever sees it is told (after its commit). */
function told(deps: TimerToolDeps, scope: TimerScope, row: TimerRow, mine: string[]): void {
  if (!mine.includes(row.id)) mine.push(row.id);
  deps.changed?.(scope.conversationId);
  if (row.conversation_id !== scope.conversationId) deps.changed?.(row.conversation_id);
}
