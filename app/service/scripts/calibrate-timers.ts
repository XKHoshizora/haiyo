// Before a timer is saved the site's decision model is asked one question: did the owner ask for this timer? (src/agents/timers/words.ts
// `TIMER_QUESTION`.) Beside it, in the same request, one for each of the owner's lines before the newest: is it part of what they asked for
// (`lineQuestions`)? This measures both, each sample sent as the service sends it (`timerAsked`, `askFriendJudge`). From app/service:
//
//   npx tsx scripts/calibrate-timers.ts --check        no network: the samples' shape, and the tokens the lines before the newest one add
//   JUDGE_URL=… JUDGE_KEY=… JUDGE_MODEL=… npx tsx scripts/calibrate-timers.ts [--half tuning|heldout] [--talks]
//
// `--talks` asks about calibration/timer-talks.jsonl alone: a talk that began the day before, a duty only told of, and a reminder of the same
// talk already running, which the one proposed replaces or stands beside (`moveQuestions`).
// `--hours` asks `TIMER_QUESTION` about calibration/timer-hours.jsonl: the owner named the day or the schedule and no hour, and the Agent chose one.
// `--claims` asks `claimQuestions` about calibration/timer-claims.jsonl: replies that called nothing, and whether each says that a reminder stands
// which does not (agents/promise.ts makes the Agent put that right). `--stops`: the same of calibration/timer-stops.jsonl, replies that say, or
// do not, that a reminder was stopped which still stands.
// `--soon` asks `TIMER_QUESTION` about calibration/timer-soon.jsonl: "in ten minutes", and a time ten minutes off that was only told of.
// Every sample is invented: calibration/timer-exchanges.jsonl (two to four lines, half held out; its shape is held by check-samples.mjs)
// and calibration/timer-lines.jsonl (one line each: what the question was measured on before it was shown an exchange). A tuning run asks
// about both, so that a wording which reads the exchange better and the single line worse shows at once. The threshold is chosen on the
// tuning half; the held-out half is for one run after that. The lines are labelled on the tuning half alone (`made_from`). Prints counts and
// ids only: never a line, a key or an error's words.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { askFriendJudge, type FriendJudgeDeps } from "../src/agents/friends/judge.ts";
import { back, hollow, pick, stateOf as replyState, unkept } from "../src/agents/promise.ts";
import { calendarDate, clockTime, instantOf, ruleOf, type Rule } from "../src/agents/timers/when.ts";
import { CLAIM, CLAIM_AT, CLAIM_KNOWN, CLAIM_STOPPED, claimQuestions, KNOWN_AT, LINE_YES, lineKey, lineQuestions, MOVE_YES, moveKey, moveQuestions, TIMER_QUESTION, TIMER_YES, timerAsked } from "../src/agents/timers/words.ts";
import { createJudge, type Judge } from "../src/judge/client.ts";
import { estimateTokens } from "../src/metering/tokens.ts";

export interface Sample {
  id: string;
  heldout?: boolean;
  lang: string;
  kind?: string;
  /** The wall clock of the owner when the newest line was sent: `2026-12-22T10:00 Tue`. */
  now: string;
  /** `at`, on the owner's wall clock, when it was said on another day than `now`. */
  before: Array<({ owner: string } | { agent: string }) & { at?: string }>;
  lines: string[];
  what: string;
  /** The timer the Agent proposes; a `once` by its wall clock. */
  rule: Record<string, unknown>;
  moved_from: Record<string, unknown> | null;
  /** Whether the owner asked for it. */
  asked: boolean;
  /** For each of the owner's lines but the newest: whether the timer is made from it. Null: either will do. */
  made_from?: Array<boolean | null>;
  /** A timer an earlier reply set from this same talk, and whether the one proposed is that one at another time. */
  running?: { what: string; rule: Record<string, unknown> };
  moves?: boolean;
}
/** What came back about one sample: the timer, and the owner's lines before the newest. Null: no answer. */
interface Answer {
  p: number | null;
  lines: Array<number | null>;
  /** Whether it replaces the one running; undefined: none is. */
  move?: number | null;
}

const ZONE = "Asia/Tokyo";
/** The thresholds a run is counted at. */
const STEPS = [0.3, 0.4, 0.5, 0.6, 0.65, 0.7, 0.75, 0.8, 0.85, 0.9];
/** Calls in flight at once. */
const AT_ONCE = 4;

export const load = (file: string): Sample[] =>
  readFileSync(new URL(`../calibration/${file}`, import.meta.url), "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as Sample);

/** `2026-12-22T10:00` on the owner's clock, as an instant. */
function instant(wall: unknown): Date {
  const [day, time] = String(wall).slice(0, 16).split("T");
  const date = calendarDate(day);
  const clock = clockTime(time);
  if (date === null || clock === null) throw new Error("not a wall clock");
  return new Date(instantOf(date.y, date.m, date.d, clock, ZONE));
}
function ruleFrom(rule: Record<string, unknown>): Rule {
  const read = ruleOf(rule.repeat === "once" ? { repeat: "once", at: instant(rule.at).toISOString() } : rule);
  if (read === null) throw new Error("not a rule");
  return read;
}
/** What the service would put to the decision model about `s`. */
export const stateOf = (s: Sample): object =>
  timerAsked({ lines: s.lines, at: instant(s.now), before: s.before.map(({ at, ...line }) => ({ ...line, at: instant(at ?? s.now) })) }, ZONE, { what: s.what, rule: ruleFrom(s.rule), ...(s.moved_from ? { from: ruleFrom(s.moved_from) } : {}) });

/** What the service would ask beside `TIMER_QUESTION`: a timer that is moved keeps the lines it was made from. */
export const linesOf = (s: Sample) => (s.moved_from ? [] : lineQuestions({ lines: s.lines, before: s.before.map((b) => ("owner" in b ? { owner: b.owner } : { agent: b.agent })) }));

/** What the service would ask about the timer of the same talk already running. */
export const movesOf = (s: Sample) => (s.running ? moveQuestions([{ what: s.running.what, rule: ruleFrom(s.running.rule) }], ZONE) : []);

const tokensOf = (state: object): number => estimateTokens(JSON.stringify(state), 1);
const mean = (xs: readonly number[]): number => Math.round(xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length));

/** One table: at each threshold, how many of the timers asked for are saved and how many of the others; who is on the wrong side at the service's. */
function report(set: string, samples: readonly Sample[], answers: ReadonlyMap<string, Answer>) {
  const p = (s: Sample) => answers.get(s.id)?.p ?? null;
  const yes = samples.filter((s) => s.asked);
  const no = samples.filter((s) => !s.asked);
  const over = (of: readonly Sample[], step: number) => of.filter((s) => (p(s) ?? 0) > step);
  const kinds = [...new Set(samples.flatMap((s) => (s.kind ? [s.kind] : [])))];
  return {
    event: "timer_question", set, asked_for: yes.length, not_asked_for: no.length, unanswered: samples.filter((s) => p(s) === null).map((s) => s.id),
    at: STEPS.map((step) => ({ step, saved: over(yes, step).length, wrongly_saved: over(no, step).length })),
    service_threshold: TIMER_YES,
    refused_though_asked_for: yes.filter((s) => p(s) !== null && !over([s], TIMER_YES).length).map((s) => s.id),
    saved_though_not: over(no, TIMER_YES).map((s) => s.id),
    ...(kinds.length > 0
      ? { saved_by_kind: Object.fromEntries(kinds.map((k) => { const of = samples.filter((s) => s.kind === k); return [k, `${over(of, TIMER_YES).length}/${of.length} ${of[0]!.asked ? "asked for" : "not"}`]; })) }
      : {}),
  };
}

/** The same of the lines before the newest: how many of those a timer is made from are kept with it, and how many of the others. */
function reportLines(samples: readonly Sample[], answers: ReadonlyMap<string, Answer>) {
  const all = samples.flatMap((s) => (s.made_from ?? []).map((part, i) => ({ id: `${s.id}#${i}`, part, p: answers.get(s.id)?.lines[i] ?? null })));
  const part = all.filter((l) => l.part === true);
  const other = all.filter((l) => l.part === false);
  const kept = (of: typeof all, step: number) => of.filter((l) => l.p !== null && l.p >= step);
  return {
    event: "timer_lines", part_of_it: part.length, not_part_of_it: other.length, either: all.length - part.length - other.length, unanswered: all.filter((l) => l.p === null).map((l) => l.id),
    at: STEPS.map((step) => ({ step, kept: kept(part, step).length, wrongly_kept: kept(other, step).length })),
    service_threshold: LINE_YES,
    left_out_though_part: part.filter((l) => l.p !== null && l.p < LINE_YES).map((l) => l.id),
    kept_though_not: kept(other, LINE_YES).map((l) => l.id),
  };
}

/** Of the timers proposed while one of the same talk runs: how many replace it, of those that should and of those that stand beside it. */
function reportMoves(samples: readonly Sample[], answers: ReadonlyMap<string, Answer>) {
  const p = (s: Sample) => answers.get(s.id)?.move ?? null;
  const of = samples.filter((s) => s.running);
  const over = (moves: boolean, step: number) => of.filter((s) => s.moves === moves && (p(s) ?? 0) > step);
  return {
    event: "timer_moves", replaces: of.filter((s) => s.moves).length, beside: of.filter((s) => !s.moves).length, unanswered: of.filter((s) => p(s) === null).map((s) => s.id),
    at: STEPS.map((step) => ({ step, replaced: over(true, step).length, wrongly_replaced: over(false, step).length })),
    service_threshold: MOVE_YES,
    kept_though_replaced: of.filter((s) => s.moves && (p(s) ?? 1) <= MOVE_YES).map((s) => s.id),
    replaced_though_beside: over(false, MOVE_YES).map((s) => s.id),
  };
}

/** A reply that called nothing, and whether the owner is told in it that a reminder stands (`claims`) which is in no list (`owed`). */
export interface Claim {
  id: string;
  heldout?: boolean;
  lang: string;
  kind: string;
  owner: string;
  reply: string;
  standing?: Array<{ what: string; rule: Record<string, unknown> }>;
  /** The owner's clock as it is said (`CLAIM_NOW` where nothing depends on it). */
  now?: string;
  claims: boolean;
  owed: boolean;
}

const CLAIM_NOW = "2026-12-24T10:00";

/** What the service would ask about `c`, beside its other questions, and of what (the abilities a reply in the owner's own chat has). */
export const claimOf = (c: Claim) => ({
  state: replyState({ tools: ["generate_image", "search_web", "search_messages", "send_file", "ask_agent", "timer"], owner: c.owner, reply: c.reply, used: [] }),
  questions: [unkept, ...claimQuestions((c.standing ?? []).map((s) => ({ what: s.what, rule: ruleFrom(s.rule) })), ZONE, instant(c.now ?? CLAIM_NOW)), hollow, pick, back],
});

async function claimRun(deps: FriendJudgeDeps, samples: readonly Claim[], write: (line: string) => void): Promise<number> {
  const got = new Map<string, { p: number | null; known: number | null; stopped: number | null }>();
  let next = 0;
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (let c = samples[next++]; c !== undefined; c = samples[next++]) {
      const { state, questions } = claimOf(c);
      const answers = await askFriendJudge(deps, state, questions);
      const p = (key: string) => { const a = answers?.get(key); return a?.type === "noul" ? a.p : null; };
      got.set(c.id, { p: p(CLAIM), known: p(CLAIM_KNOWN), stopped: p(CLAIM_STOPPED) });
    }
  }));
  const owed = (c: Claim, at: number) => {
    const g = got.get(c.id)!;
    return (g.stopped !== null && g.stopped >= at) || (g.p !== null && g.p >= at && ((c.standing ?? []).length === 0 || (g.known !== null && g.known < KNOWN_AT)));
  };
  const unanswered = samples.filter((c) => { const g = got.get(c.id)!; return g.p === null || (c.standing !== undefined && (g.known === null || g.stopped === null)); }).map((c) => c.id);
  const kinds = [...new Set(samples.map((c) => c.kind))];
  write(JSON.stringify({
    event: "timer_claims", samples: samples.length, owed: samples.filter((c) => c.owed).length, unanswered,
    at: STEPS.map((step) => ({ step, found: samples.filter((c) => c.owed && owed(c, step)).length, wrongly: samples.filter((c) => !c.owed && owed(c, step)).length })),
    service_threshold: CLAIM_AT,
    missed: samples.filter((c) => c.owed && !owed(c, CLAIM_AT)).map((c) => c.id),
    wrongly: samples.filter((c) => !c.owed && owed(c, CLAIM_AT)).map((c) => c.id),
    by_kind: Object.fromEntries(kinds.map((k) => { const of = samples.filter((c) => c.kind === k); return [k, `${of.filter((c) => owed(c, CLAIM_AT)).length}/${of.length} ${of[0]!.owed ? "owed" : "not"}`]; })),
  }));
  return unanswered.length ? 1 : 0;
}

export async function main(args: string[], env: NodeJS.ProcessEnv, write: (line: string) => void = console.log, stub?: Judge): Promise<number> {
  const { values } = parseArgs({ args, options: { check: { type: "boolean" }, talks: { type: "boolean" }, hours: { type: "boolean" }, claims: { type: "boolean" }, stops: { type: "boolean" }, soon: { type: "boolean" }, half: { type: "string", default: "tuning" } } });
  if (values.half !== "tuning" && values.half !== "heldout") return write("--half is tuning or heldout"), 2;
  const exchanges = load("timer-exchanges.jsonl");
  const lines = load("timer-lines.jsonl");
  const talks = load("timer-talks.jsonl");
  const hash = (question: object) => createHash("sha256").update(JSON.stringify(question)).digest("hex").slice(0, 12);
  const wording = hash(TIMER_QUESTION);
  const line = lineQuestions({ before: [], lines: ["", ""] })[0]!;
  if (values.check) {
    const sizes = exchanges.map((s) => ({ whole: tokensOf(stateOf(s)), alone: tokensOf(stateOf({ ...s, before: [] })) }));
    const single = lines.map((s) => tokensOf(stateOf(s)));
    write(JSON.stringify({
      event: "timer_check", wording, line_wording: hash(line), exchanges: exchanges.length, held_out: exchanges.filter((s) => s.heldout).length, asked_for: exchanges.filter((s) => s.asked).length, single_lines: lines.length,
      question_tokens: tokensOf(TIMER_QUESTION), line_question_tokens: tokensOf(line), state_tokens: mean(sizes.map((s) => s.whole)), without_the_lines_before: mean(sizes.map((s) => s.alone)), single_line_state_tokens: mean(single),
    }));
    return 0;
  }
  if (!stub && (!env.JUDGE_URL || !env.JUDGE_KEY || !env.JUDGE_MODEL)) return write("JUDGE_URL, JUDGE_KEY and JUDGE_MODEL are needed"), 2;
  const config = { model: env.JUDGE_MODEL ?? "stub", channels: [{ url: env.JUDGE_URL ?? "", apiKeyEnv: "JUDGE_KEY" }], timeoutMs: 10_000, dailyLimit: 1_000 };
  // (The service's own call; nothing of it but the model and its settings is read here: the database counts calls, which this does not.)
  const deps = { judge: stub ?? createJudge(config, { env }), config: { judge: config } } as unknown as FriendJudgeDeps;
  const held = values.half === "heldout";
  const half = <T extends { heldout?: boolean }>(of: T[]) => of.filter((s) => (s.heldout === true) === held);
  if (values.claims || values.stops) return claimRun(deps, half(load(values.stops ? "timer-stops.jsonl" : "timer-claims.jsonl") as unknown as Claim[]), write);
  const mine = exchanges.filter((s) => (s.heldout === true) === held);
  const spoken = talks.filter((s) => (s.heldout === true) === held);
  const sets: Array<[string, Sample[]]> = values.soon
    ? [[`soon, ${held ? "held out" : "tuning"}`, half(load("timer-soon.jsonl"))]]
    : values.hours
    ? [[`hours, ${held ? "held out" : "tuning"}`, half(load("timer-hours.jsonl"))]]
    : values.talks
    ? [[`talks, ${held ? "held out" : "tuning"}`, spoken]]
    : held ? [["exchanges, held out", mine]] : [["exchanges, tuning", mine], ["single lines", lines]];
  const jobs = sets.flatMap(([, samples]) => samples);
  const answers = new Map<string, Answer>();
  let next = 0;
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (let s = jobs[next++]; s !== undefined; s = jobs[next++]) {
      const lines = linesOf(s);
      const moves = movesOf(s);
      const got = await askFriendJudge(deps, stateOf(s), [TIMER_QUESTION, ...lines, ...moves]);
      const p = (key: string) => {
        const answer = got?.get(key);
        return answer?.type === "noul" ? answer.p : null;
      };
      answers.set(s.id, { p: p(TIMER_QUESTION.key), lines: lines.map((_, i) => p(lineKey(i))), ...(moves.length > 0 ? { move: p(moveKey(0)) } : {}) });
    }
  }));
  write(JSON.stringify({ event: "timer_run", judge: config.model, wording, line_wording: hash(line), calls: jobs.length }));
  for (const [set, samples] of sets) write(JSON.stringify(report(set, samples, answers)));
  if (values.talks) write(JSON.stringify(reportMoves(spoken, answers)));
  else if (!held && !values.hours && !values.soon) write(JSON.stringify(reportLines(mine, answers)));
  return [...answers.values()].some((a) => a.p === null || a.lines.includes(null) || a.move === null) ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2), process.env);
