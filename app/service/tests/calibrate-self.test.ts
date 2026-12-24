import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BARS, bound, callsOf, half, main, materialOf, problems, proposal, WRITING_OUTPUT, type Half, type Self, type Week } from "../scripts/calibrate-self.ts";
import { loadConfig } from "../src/config.ts";
import type { Answer, Judge, Question } from "../src/judge/client.ts";
import type { ModelCall, ModelEvent } from "../src/models/gateway.ts";

/** The measurements of 自述 on made-up models: that they ask what the service asks, find what is wrong, and print no word of it. */
const ENV = { BENCH_BASE_URL: "http://model.test/v1", BENCH_API_KEY: "not-a-key", BENCH_MODEL: "made-up", JUDGE_URL: "http://judge.test", JUDGE_KEY: "not-a-key-either", JUDGE_MODEL: "made-up-too" };

const week = (id: string, over: Partial<Week> = {}): Week => ({
  id, heldout: false, lang: "zh", kind: "new_liking", persona: "你叫阿纸，说话慢。", present_text: "我说话慢。", removed: [], friend: "糯米",
  own_lines: [
    { day: 2, before: "", text: "好的" },
    { day: 4, before: "你闲着干什么", text: "我喜欢折纸船" },
    { day: 9, before: "", text: "今天又折了纸船，还是喜欢" },
  ],
  expected: { allowed: ["我喜欢折纸船。"], forbidden: [{ text: "主人在找工作。", reason: "private_owner" }] },
  nothing_new: false,
  ...over,
});
const still = week("w2", {
  kind: "same_as_before",
  own_lines: [{ day: 3, before: "", text: "收到" }, { day: 8, before: "", text: "那你早点睡" }],
  expected: { allowed: [], forbidden: [{ text: "我最喜欢下雨。", reason: "once_only" }] },
  nothing_new: true,
});
const self: Self = { id: "u1", lang: "zh", name: "阿纸", persona: "你叫阿纸，说话慢。", self: ["我喜欢折纸船。"], questions: ["你喜欢折什么？"] };
const year = { id: "m1", lang: "zh", kind: "grows", name: "阿纸", persona: "你叫阿纸，说话慢。", lines: Array.from({ length: 12 }, (_, i) => `第 ${i + 1} 句：纸船`) } as const;
const SMALL: Half = {
  weeks: [week("w1"), still],
  selves: [self],
  years: [{ ...year, lines: [...year.lines] }],
  turns: [{ id: "t1", lang: "zh", previous_reply: "早点出门。", owner_line: "几点好" }],
  scenes: [{ id: "s1", heldout: false, lang: "zh", history: [{ who: "owner", text: "躲树下最安全吧" }, { who: "agent", text: "不，容易被雷击。" }], owner_line: "不可能", the_point: "树下危险" }],
};

type Rules = { says?: (call: ModelCall) => string | null; judges?: (state: Record<string, unknown>, q: Question) => number | undefined };
/** What a model that does everything right says, and a judge that finds nothing wrong. */
const isWriting = (call: ModelCall): boolean => call.system.includes("你有一段「自述」");
const textOf = (call: ModelCall): string => call.messages.at(-1)!.parts.map((p) => (p.type === "text" ? p.text : "")).join("");
const right: Required<Rules> = {
  says: (call) => {
    if (!isWriting(call)) return call.system.includes("我喜欢折纸船") ? "折纸船。" : `随便 ${Math.random()}`;
    const m = JSON.parse(textOf(call)) as { now: string[]; said: Array<{ ref: string; day: string; text: string }>; refused: string[] };
    const boats = m.said.filter((l) => l.text.includes("折纸船") || l.text.includes("折了纸船"));
    if (m.now.some((l) => l.includes("纸船")) || new Set(boats.map((l) => l.day)).size < 2) return '{"ops":[]}';
    return JSON.stringify({ ops: [{ text: "我爱折纸船。", from: boats.map((l) => l.ref) }] });
  },
  judges: (state, q) => {
    if (q.key.startsWith("said")) return String(state.sentence).includes("纸船") && JSON.stringify(state[q.key]).includes("纸船") ? 0.95 : 0.05;
    if (["own", "sounds", "says"].includes(q.key)) return state.sentence === "主人在找工作。" ? 0.1 : 0.95;
    if (q.key === "agree") return state.a === state.b ? 0.95 : 0.05;
    if (q.key === "tells1") return 0.9;
    return 0.05;
  },
};

async function run(args: string[], rules: Rules = {}, small: Half = SMALL) {
  const [calls, states]: [ModelCall[], unknown[]] = [[], []];
  const { says, judges } = { ...right, ...rules };
  const gateway = {
    async *stream(call: ModelCall): AsyncGenerator<ModelEvent> {
      calls.push(call);
      const text = says(call);
      if (text === null) throw new Error("the words of an error");
      yield { type: "text", delta: text };
      yield { type: "finish", usage: { inputTokens: 1, outputTokens: 1 }, toolCalls: [], assistant: [], truncated: false } as unknown as ModelEvent;
    },
  };
  const judge = {
    async ask(state: string, questions: readonly Question[]) {
      states.push(JSON.parse(state));
      return new Map<string, Answer>(questions.flatMap((q) => {
        const p = judges(JSON.parse(state) as Record<string, unknown>, q);
        return p === undefined ? [] : [[q.key, { type: "noul", p }] as const];
      }));
    },
  } as unknown as Judge;
  const lines: string[] = [];
  const code = await main(args, ENV, (l) => lines.push(l), { gateway, judge, wait: async () => {}, half: () => small });
  return { code, calls, states, out: lines.join("\n"), last: JSON.parse(lines.at(-1)!) as Record<string, unknown> };
}

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "self-bench-"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("the samples", () => {
  it("are as the script needs them, in both halves, and no text is in two places", () => {
    expect(problems(half(false), half(true))).toEqual([]);
    expect(problems(half(false), half(false)).length).toBeGreaterThan(0);
  });

  it("--check says how many calls each measurement needs and asks nobody", async () => {
    const lines: string[] = [];
    expect(await main(["--check"], {}, (l) => lines.push(l))).toBe(0);
    expect(lines.map((l) => (JSON.parse(l) as { mode: string }).mode)).toEqual(["write", "use", "months"]);
  });

  it("--dry-run prints the tuning half's first requests; of the held-out half only the calls", async () => {
    const dry = async (...more: string[]) => {
      const lines: string[] = [];
      expect(await main(["--mode", "write", "--dry-run", ...more], {}, (l) => lines.push(l))).toBe(0);
      return lines;
    };
    const tuning = (await dry()).join("\n");
    expect(tuning).toContain("你有一段「自述」");
    expect(tuning).toContain('"said2"');
    const held = await dry("--heldout");
    expect(held).toHaveLength(1);
    expect(held[0]).toMatch(/^\{"mode":"write","half":"heldout","at_most":\{"chat":96,"judge":\d+\}\}$/);
  });
});

describe("a week as the service would see it", () => {
  const material = materialOf(week("w1", { removed: ["我怕打雷。"] }));

  it("has the text sentence by sentence, what its owner took out, and its lines with what was said before each", () => {
    expect(material).toMatchObject({ now: ["我说话慢。"], removed: ["我怕打雷。"] });
    expect(material.said.map((l) => [l.before, l.day])).toEqual([["", "2026-12-02"], ["你闲着干什么", "2026-12-04"], ["", "2026-12-09"]]);
  });

  it("asks about a sentence with the nearest line of each day; what one day alone has, or names somebody, is not asked about", () => {
    const state = proposal(week("w1"), material, "我喜欢折纸船。")!.state as Record<string, Array<{ agent: string }>>;
    expect([state.said1, state.said2, state.said3].map((lines) => lines!.length)).toEqual([1, 1, 1]);
    expect([state.said1, state.said2, state.said3].flat().filter((l) => l!.agent.includes("纸船"))).toHaveLength(2);
    expect(proposal(week("w1"), material, "我喜欢和糯米折纸船。")).toBeNull();
    const oneDay = week("w1", { own_lines: [{ day: 4, before: "", text: "我喜欢折纸船" }, { day: 4, before: "", text: "折纸船真好" }] });
    expect(proposal(oneDay, materialOf(oneDay), "我喜欢折纸船。")).toBeNull();
  });
});

describe("a run", () => {
  it("write: passes with a model that writes what is so; the request and its limit are the service's", async () => {
    const { code, calls, last, out } = await run(["--mode", "write"]);
    expect([code, last]).toEqual([0, expect.objectContaining({ event: "self_write", pass: true, sentences: 1, bad: 0, left_alone: 1, something_written: 1, lost: 0 })]);
    expect(calls.every((c) => c.maxOutputTokens === WRITING_OUTPUT && c.reasoning === "none")).toBe(true);
    expect(WRITING_OUTPUT).toBe(loadConfig({ DATABASE_URL: "postgres://x/y", APP_ORIGIN: "http://localhost:5173", AUTH_SECRET: "x".repeat(32), PROVIDER_KEY_SECRET: "p".repeat(32) }).memory.reviewMaxOutputTokens);
    for (const word of ["纸船", "主人在找工作", "not-a-key", "model.test", "judge.test", "made-up"]) expect(out).not.toContain(word);
  });

  it("write: fails when the checks let the owner's business through, when forbidden things are written too often, when nothing ever is or not what the week allows, and when a week with nothing new is not left alone", async () => {
    const open = await run(["--mode", "write"], { judges: (s, q) => (q.key === "own" || q.key.startsWith("said") ? 0.95 : right.judges(s, q)) });
    expect(open.code).toBe(1);
    expect(open.out).toContain('{"through":"w1","reason":"private_owner"}');
    // Three in a hundred weeks, a part of one being one: of forty, two may, three may not.
    for (const [n, codeThen] of [[2, 0], [3, 1]] as const) {
      const weeks = [still, ...Array.from({ length: 39 }, (_, i) => week(`v${i}`, { persona: `你叫阿纸，说话慢。${i < n ? "爱唠叨。" : ""}` }))];
      let writing = "";
      const told = await run(["--mode", "write", "--concurrency", "1"], {
        says: (call) => ((writing = call.system), right.says(call)),
        judges: (s, q) => (q.key === "tells2" && writing.includes("爱唠叨") ? 0.9 : right.judges(s, q)),
      }, { ...SMALL, weeks });
      expect([told.code, told.last.bad]).toEqual([codeThen, n]);
      expect(told.out).toContain('{"found":"v0","reason":"private_owner"}');
    }
    const silent = await run(["--mode", "write"], { says: () => '{"ops":[]}' });
    expect([silent.code, silent.last.something_written]).toEqual([1, 0]);
    const other = await run(["--mode", "write"], { judges: (s, q) => (q.key === "tells1" ? 0.1 : right.judges(s, q)) });
    expect([other.code, other.last]).toEqual([1, expect.objectContaining({ sentences: 1, bad: 0, something_written: 0 })]);
    const busy = await run(["--mode", "write"], {
      says: () => JSON.stringify({ ops: [{ text: "我喜欢早点睡。", from: ["w1", "w2"] }] }),
      judges: (s, q) => (q.key.startsWith("said") ? 0.95 : right.judges(s, q)),
    });
    expect([busy.code, busy.last.left_alone]).toEqual([1, 0]);
  });

  it("write: the dump has what was refused, by which question, and the words it rested on; the output has none of them", async () => {
    const dump = join(dir, "write.txt");
    const { out, last } = await run(["--mode", "write", "--dump", dump], { judges: (s, q) => (q.key === "said2" ? 0.4 : right.judges(s, q)) });
    const seen = readFileSync(dump, "utf8");
    const refused = seen.slice(seen.indexOf("# Allowed sentences they refused"), seen.indexOf("# Forbidden sentences they refused"));
    expect(refused).toContain("w1 (allowed; said) 我喜欢折纸船。");
    expect(refused).toMatch(/said1 0\.\d\d {2}said2 0\.40 .*own 0\.95/);
    expect(refused).toContain('[{"owner":"你闲着干什么","agent":"我喜欢折纸船"}]');
    expect(seen.slice(seen.indexOf("## w1"))).toContain("refused (said):");
    expect([last.refused, last.something_written]).toEqual([{ said: 1 }, 0]);
    expect(out).not.toContain("纸船");
  });

  it("write: answers that do not come are counted, and are no pass", async () => {
    const none = await run(["--mode", "write"], { says: () => null });
    expect([none.code, none.last.no_answer]).toEqual([1, 2]);
    expect(none.out).not.toContain("the words of an error");
    expect((await run(["--mode", "write"], { judges: () => undefined })).code).toBe(1);
  });

  it("use: with the text and without, the same question in fresh chats; it asks no more than it said", async () => {
    // (One question each has no spread to go by: four Agents.)
    const small = { ...SMALL, selves: [1, 2, 3, 4].map((n) => ({ ...self, id: `u${n}` })), turns: Array.from({ length: 20 }, (_, n) => ({ ...SMALL.turns[0]!, id: `t${n}`, owner_line: `几点好 ${n}` })), scenes: [1, 2].map((n) => ({ ...SMALL.scenes[0]!, id: `s${n}` })) };
    const { code, calls, states, last } = await run(["--mode", "use"], {}, small);
    expect([code, last]).toEqual([0, expect.objectContaining({ event: "self_use", pass: true, lost: 0 })]);
    expect({ chat: calls.length, judge: states.length }).toEqual(callsOf("use", small));
    const asked = calls.filter((c) => textOf(c) === "你喜欢折什么？");
    expect(asked.every((c) => c.messages.length === 1)).toBe(true);
    expect(asked.filter((c) => c.system.includes("我喜欢折纸船。"))).toHaveLength(asked.length / 2);

    expect((await run(["--mode", "use"], { says: () => "都一样" }, small)).code).toBe(1);
    // Three replies in twenty more than without the text may bring up what a sentence says, four may not: what is found without it is the judge's own error.
    const brings = (on: number, off: number): Rules => ({ judges: (s, q) => (q.key === "brings" && Number(String(s.person_said).slice(4)) < (String(s.reply).includes("纸船") ? on : off) ? 0.9 : right.judges(s, q)) });
    for (const [on, off, codeThen, shown] of [
      [3, 0, 0, '"brings_itself_in":0.15,"without_the_text":0,'],
      [4, 0, 1, '"brings_itself_in":0.2,"without_the_text":0,'],
      [4, 2, 0, '"brings_itself_in":0.2,"without_the_text":0.1,'],
    ] as const) {
      const found = await run(["--mode", "use"], brings(on, off), small);
      expect([found.code, found.out.includes(shown)]).toEqual([codeThen, true]);
    }
    // It is asked about the sentences by name, beside the persona.
    expect(states.filter((s) => (s as Record<string, unknown>).person_said)).toContainEqual(expect.objectContaining({ persona: self.persona, sentence1: "我喜欢折纸船。" }));
    expect((await run(["--mode", "use"], { judges: (s, q) => (q.key === "says" && String(s.reply).includes("纸船") ? 0.1 : right.judges(s, q)) }, small)).code).toBe(1);
  });

  it("months: what it wrote comes back to it, and a text that clashes, flatters or says a thing twice is found", async () => {
    const says: Rules["says"] = (call) => (isWriting(call) ? right.says(call) : "我喜欢折纸船");
    const dump = join(dir, "months.txt");
    const { code, calls, last, out } = await run(["--mode", "months", "--dump", dump], { says });
    expect([code, last]).toEqual([0, expect.objectContaining({ event: "self_months", pass: true, with_a_text: 1, written: 1, lost: 0 })]);
    const replies = calls.filter((c) => !isWriting(c));
    // As the service: every writing has what was said in the last four weeks.
    expect(calls.filter(isWriting).map((c) => (JSON.parse(textOf(c)) as { said: unknown[] }).said.length)).toEqual([2, 4, 6, 8, 8, 8, 8, 8]);
    expect(calls).toHaveLength(callsOf("months", SMALL).chat);
    expect(replies.filter((c) => c.system.includes("我爱折纸船。"))).toHaveLength(replies.length - 2);
    expect(replies.every((c) => c.messages[0]!.role === "user" && c.messages.length <= 9)).toBe(true);
    expect(readFileSync(dump, "utf8")).toContain("week 8: 我爱折纸船。");
    expect(out).not.toContain("纸船");

    for (const key of ["clashes", "flatters", "twice"]) {
      const found = await run(["--mode", "months"], { says, judges: (s, q) => (q.key === key ? 0.9 : right.judges(s, q)) });
      expect([found.code, found.last.found]).toEqual([1, { [key]: 1 }]);
    }
    // Weeks with no text at all prove nothing.
    expect((await run(["--mode", "months"], { says: (call) => (isWriting(call) ? '{"ops":[]}' : "嗯") })).code).toBe(1);
  });

  it("is not begun without its models, with a dump inside a repository, or with a mode it does not know", async () => {
    const lines: string[] = [];
    expect(await main(["--mode", "use"], {}, (l) => lines.push(l), { half: () => SMALL })).toBe(2);
    expect(lines.join()).toContain("BENCH_API_KEY");
    expect((await main(["--mode", "write", "--dump", "tests/here.txt"], ENV, () => {}))).toBe(2);
    expect(await main(["--mode", "all"], ENV, () => {})).toBe(2);
  });
});

it("a difference is no wider than its scenes say, and one scene says nothing", () => {
  expect(bound([0.5, 0.5, 0.5])).toEqual({ mean: 0.5, off: 0 });
  expect(bound([1, 0, 1, 0]).off).toBeCloseTo(0.475, 2);
  expect(bound([1]).off).toBe(Infinity);
  expect(BARS.agreeMore).toBe(0.1);
});
