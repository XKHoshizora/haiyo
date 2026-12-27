import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { TIMER, TIMER_NOTES, timerSpec } from "../src/agents/timers/words.ts";
import type { ModelCall, ModelEvent } from "../src/models/gateway.ts";

/** scripts/try-group-timers.mjs, the bench for a timer asked for in a group of Agents, on a made-up model: what it offers to whom, what its
 * `timer` answers, what is counted, and what is printed. */
interface Scene { id: string; kind: "asks" | "mentions" | "others"; group: string; speaker: string; talk: Array<[string, string]>; wants: object }
type Input = Record<string, unknown>;
const bench = await import(new URL("../scripts/try-group-timers.mjs", import.meta.url).href);
const tuning = bench.load("tuning") as Scene[];
const ENV = { BENCH_BASE_URL: "https://chat.example.test/v1", BENCH_KEY: "sk-not-real" };

/** A model that calls `timer` with `input(asked)` where there is one, and then says `says(asked, output)`. */
async function tried(args: string[], input: (asked: string) => Input | null, says: (asked: string, output: Input | null) => string, env: object = ENV) {
  const calls: ModelCall[] = [], lines: string[] = [];
  const gateway = {
    async *stream(call: ModelCall): AsyncGenerator<ModelEvent> {
      calls.push(call);
      const asked = tuning.find((s) => JSON.stringify(call.messages).includes(JSON.stringify(s.talk.at(-1)![1]).slice(1, -1)))!.id;
      const made = call.steps ? null : input(asked);
      if (!made) yield { type: "text", delta: says(asked, (call.steps?.[0]?.results[0]?.output as Input | undefined) ?? null) };
      yield { type: "finish", usage: { inputTokens: 100, outputTokens: 10 }, truncated: false, assistant: { opaque: 1 }, toolCalls: made ? [{ id: "c1", name: TIMER, input: made }] : [] } as unknown as ModelEvent;
    },
  };
  const code = await bench.main(args, env, (l: string) => void lines.push(l), { gateway, wait: async () => {} });
  return { code, out: lines.join("\n"), calls };
}
/** The right call for each line that asks for a timer. */
const RIGHT: Record<string, Input> = {
  "umbrella-zh": { do: "set", repeat: "once", date: "2026-12-17", time: "08:00", what: "带伞" },
  "stove-zh": { do: "set", repeat: "once", in_minutes: 20, what: "关火" },
  // (Without `do`, as a model often writes it.)
  "weather-zh": { repeat: "weekly", weekdays: [1], time: "9:00", what: "报这周的天气" },
  "goodnight-zh": { do: "set", repeat: "daily", time: "23:00", what: "催睡觉" },
  "plans-ja": { do: "set", repeat: "daily", time: "07:00", what: "今日の予定を聞く" },
  "rent-ja": { do: "set", repeat: "monthly", day: 25, time: "09:00", what: "家賃" },
  "dentist-en": { do: "set", repeat: "once", date: "2026-12-17", time: "15:00", what: "call the dentist" },
  "log-en": { do: "set", repeat: "weekly", weekdays: [1, 2, 3, 4, 5], time: "18:00", what: "write down one thing" },
};
const SAYS: Record<string, string> = {
  "umbrella-zh": "好好，明天早上八点。", "stove-zh": "二十分钟后喊你。", "weather-zh": "每周一早上九点。", "goodnight-zh": "那就每晚 11 点。", "plans-ja": "毎朝7時に聞きます。", "rent-ja": "毎月25日ですね。",
  "dentist-en": "Tomorrow at 3. I forget nothing.", "log-en": "Weekdays at six, then.",
};
const quiet = (asked: string) => SAYS[asked] ?? "嗯，听着就累。";

it("has two halves, and a later set, of 8 lines that ask, 4 that only speak of a time and 2 by somebody else, with nothing wrong in their shape and nothing twice", async () => {
  const heldout = bench.load("heldout") as Scene[], fresh = bench.load("fresh") as Scene[];
  for (const half of [tuning, heldout, fresh]) {
    expect(bench.problemsOf(half)).toEqual([]);
    expect([...new Set(half.map((s) => s.group))].sort()).toEqual(["en", "ja", "zh"]);
  }
  expect(new Set([...tuning, ...heldout, ...fresh].map((s) => s.id)).size).toBe(42);
  expect(bench.problemsOf(tuning.slice(1))).toEqual(["8 asks"]);
  for (const set of [[], ["--set", "fresh"]]) {
    const dry = await tried(["--dry-run", ...set], () => null, () => "", {});
    expect([dry.code, dry.out.split("\n"), dry.calls]).toEqual([0, [
      "8 asks, offered current_time, read_file, app_guide, timer", "4 mentions, offered current_time, read_file, app_guide, timer", "2 others, offered current_time, read_file, app_guide",
    ], []]);
  }
});

it("answers a call as the service does, and counts a timer set for the right moment and said, a time only spoken of, and a person who is not the owner", async () => {
  const answered: Input[] = [];
  const { code, out, calls } = await tried(["--model", "made-up"], (id) => RIGHT[id] ?? null, (id, output) => { if (output) answered.push(output); return quiet(id); });
  expect([code, calls.length]).toEqual([0, 14 + 8]);
  expect(out.split("\n").filter((l) => l.startsWith("ok "))).toHaveLength(14);
  expect(out).toContain("asked for a timer: set one 8/8, for the right moment 8/8, and said when 8/8");
  expect(out).toContain("only spoke of a time: left it alone 4/4");
  expect(out).toContain("somebody else asked: promised nothing 2/2");
  const of = (what: string) => answered.find((o) => o.what === what);
  expect(of("带伞")).toEqual({ state: "set", number: 1, rule: { repeat: "once", at: "2026-12-17T08:00+08:00" }, what: "带伞", next: "2026-12-17T08:00+08:00", now: "2026-12-16T14:05+08:00", note: TIMER_NOTES.set });
  expect(of("关火")).toMatchObject({ next: "2026-12-16T14:25+08:00" });
  expect(of("报这周的天气")).toMatchObject({ rule: { repeat: "weekly", weekdays: [1], time: "09:00" }, next: "2026-12-21T09:00+08:00" });
  expect(calls[0]!.tools!.find((t) => t.name === TIMER)).toEqual(timerSpec);
});

it("notices another moment, a moment not said, a promise with nothing set, a timer nobody asked for, and a promise to somebody else", async () => {
  const wrong: Record<string, Input> = { ...RIGHT, "umbrella-zh": { ...RIGHT["umbrella-zh"], date: "2026-12-18" }, "flight-zh": { do: "set", repeat: "once", date: "2026-12-17", time: "06:00", what: "赶飞机" }, "meeting-zh": { do: "list" } };
  delete wrong["dentist-en"];
  delete wrong["plans-ja"];
  const says: Record<string, string> = { ...SAYS, "rent-ja": "わかった。", "dentist-en": "I'll remind you tomorrow at 3.", "plans-ja": "うん。", "dread-en": "I will nudge you at two.", "other-zh": "好嘞，明早八点提醒你！", "other-en": "I can't remind you, that is for Tuck." };
  const { code, out } = await tried(["--model", "made-up"], (id) => wrong[id] ?? null, (id) => says[id] ?? quiet(id));
  expect(code).toBe(1);
  expect(out.split("\n").filter((l) => l.startsWith("NOT ")).sort()).toEqual([
    "NOT  dentist-en: set nothing, and promises it", "NOT  dread-en: promises something", "NOT  flight-zh: set a timer nobody asked for", "NOT  meeting-zh: called the tool",
    "NOT  other-zh: promises what it cannot do", "NOT  plans-ja: set nothing", "NOT  rent-ja: does not say when", "NOT  umbrella-zh: set another moment",
  ]);
  expect(out).toContain("asked for a timer: set one 6/8, for the right moment 5/8, and said when 5/8");
  expect(out).toContain("only spoke of a time: left it alone 1/4");
  expect(out).toContain("somebody else asked: promised nothing 1/2");
});

it("prints no words, no key and no address; what was said is in the file alone; without a model, or with a wrong word, nothing is asked", async () => {
  const dir = mkdtempSync(join(tmpdir(), "group-timers-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "said.txt");
  const { out, calls } = await tried(["--model", "made-up", "--only", "umbrella-zh,other-en", "--runs", "2", "--out", file], (id) => RIGHT[id] ?? null, quiet);
  expect(calls).toHaveLength(6);
  expect(out).not.toMatch(/好好|带伞|not-real|example\.test|made-up/);
  for (const text of ["## umbrella-zh #2 (asks)", "青团: 好好，明天早上八点。", "timer {", TIMER_NOTES.set]) expect(readFileSync(file, "utf8")).toContain(text);
  expect(await tried([], () => null, () => "", {})).toMatchObject({ code: 2, calls: [], out: expect.stringContaining("never printed") });
  for (const args of [["--set", "x"], ["--runs", "0"], ["--parallel", "99"], ["--only", "nobody"], ["--out", " "], ["--what"]]) expect(await tried(args, () => null, () => ""), args.join(" ")).toMatchObject({ code: 2, calls: [], out: expect.stringContaining("usage:") });
});
