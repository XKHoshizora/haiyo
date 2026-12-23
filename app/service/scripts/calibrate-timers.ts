// Before a timer is saved the site's decision model is asked one question: did the owner ask for this timer? (src/agents/timers/words.ts
// `TIMER_QUESTION`.) This measures it, each sample sent as the service sends it (`timerAsked`, `askFriendJudge`). From app/service:
//
//   npx tsx scripts/calibrate-timers.ts --check        no network: the samples' shape, and the tokens the lines before the newest one add
//   JUDGE_URL=… JUDGE_KEY=… JUDGE_MODEL=… npx tsx scripts/calibrate-timers.ts [--half tuning|heldout]
//
// Every sample is invented: calibration/timer-exchanges.jsonl (two to four lines, half held out; its shape is held by check-samples.mjs)
// and calibration/timer-lines.jsonl (one line each: what the question was measured on before it was shown an exchange). A tuning run asks
// about both, so that a wording which reads the exchange better and the single line worse shows at once. The threshold is chosen on the
// tuning half; the held-out half is for one run after that. Prints counts and ids only: never a line, a key or an error's words.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { askFriendJudge, type FriendJudgeDeps } from "../src/agents/friends/judge.ts";
import { calendarDate, clockTime, instantOf, ruleOf, type Rule } from "../src/agents/timers/when.ts";
import { TIMER_QUESTION, TIMER_YES, timerAsked, type Exchange } from "../src/agents/timers/words.ts";
import { createJudge, type Judge } from "../src/judge/client.ts";
import { estimateTokens } from "../src/metering/tokens.ts";

export interface Sample {
  id: string;
  heldout?: boolean;
  lang: string;
  kind?: string;
  /** The wall clock of the owner when the newest line was sent: `2026-12-22T10:00 Tue`. */
  now: string;
  before: Exchange["before"];
  lines: string[];
  what: string;
  /** The timer the Agent proposes; a `once` by its wall clock. */
  rule: Record<string, unknown>;
  moved_from: Record<string, unknown> | null;
  /** Whether the owner asked for it. */
  asked: boolean;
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
  timerAsked({ lines: s.lines, at: instant(s.now), before: s.before }, ZONE, { what: s.what, rule: ruleFrom(s.rule), ...(s.moved_from ? { from: ruleFrom(s.moved_from) } : {}) });

const tokensOf = (state: object): number => estimateTokens(JSON.stringify(state), 1);
const mean = (xs: readonly number[]): number => Math.round(xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length));

/** One table: at each threshold, how many of the timers asked for are saved and how many of the others; who is on the wrong side at the service's. */
function report(set: string, samples: readonly Sample[], answers: ReadonlyMap<string, number | null>) {
  const p = (s: Sample) => answers.get(s.id) ?? null;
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

export async function main(args: string[], env: NodeJS.ProcessEnv, write: (line: string) => void = console.log, stub?: Judge): Promise<number> {
  const { values } = parseArgs({ args, options: { check: { type: "boolean" }, half: { type: "string", default: "tuning" } } });
  if (values.half !== "tuning" && values.half !== "heldout") return write("--half is tuning or heldout"), 2;
  const exchanges = load("timer-exchanges.jsonl");
  const lines = load("timer-lines.jsonl");
  const wording = createHash("sha256").update(JSON.stringify(TIMER_QUESTION)).digest("hex").slice(0, 12);
  if (values.check) {
    const sizes = exchanges.map((s) => ({ whole: tokensOf(stateOf(s)), alone: tokensOf(stateOf({ ...s, before: [] })) }));
    const single = lines.map((s) => tokensOf(stateOf(s)));
    write(JSON.stringify({
      event: "timer_check", wording, exchanges: exchanges.length, held_out: exchanges.filter((s) => s.heldout).length, asked_for: exchanges.filter((s) => s.asked).length, single_lines: lines.length,
      question_tokens: tokensOf(TIMER_QUESTION), state_tokens: mean(sizes.map((s) => s.whole)), without_the_lines_before: mean(sizes.map((s) => s.alone)), single_line_state_tokens: mean(single),
    }));
    return 0;
  }
  if (!stub && (!env.JUDGE_URL || !env.JUDGE_KEY || !env.JUDGE_MODEL)) return write("JUDGE_URL, JUDGE_KEY and JUDGE_MODEL are needed"), 2;
  const config = { model: env.JUDGE_MODEL ?? "stub", channels: [{ url: env.JUDGE_URL ?? "", apiKeyEnv: "JUDGE_KEY" }], timeoutMs: 10_000, dailyLimit: 1_000 };
  // (The service's own call; nothing of it but the model and its settings is read here: the database counts calls, which this does not.)
  const deps = { judge: stub ?? createJudge(config, { env }), config: { judge: config } } as unknown as FriendJudgeDeps;
  const held = values.half === "heldout";
  const mine = exchanges.filter((s) => (s.heldout === true) === held);
  const sets: Array<[string, Sample[]]> = held ? [["exchanges, held out", mine]] : [["exchanges, tuning", mine], ["single lines", lines]];
  const jobs = sets.flatMap(([, samples]) => samples);
  const answers = new Map<string, number | null>();
  let next = 0;
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (let s = jobs[next++]; s !== undefined; s = jobs[next++]) {
      const answer = (await askFriendJudge(deps, stateOf(s), [TIMER_QUESTION]))?.get(TIMER_QUESTION.key);
      answers.set(s.id, answer?.type === "noul" ? answer.p : null);
    }
  }));
  write(JSON.stringify({ event: "timer_run", judge: config.model, wording, calls: jobs.length }));
  for (const [set, samples] of sets) write(JSON.stringify(report(set, samples, answers)));
  return [...answers.values()].includes(null) ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2), process.env);
