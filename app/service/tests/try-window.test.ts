import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { half, longer, main, problems, type Chat } from "../scripts/try-window.ts";
import type { Judge, Question } from "../src/judge/client.ts";
import type { ModelCall, ModelEvent, ToolCall } from "../src/models/gateway.ts";

/** The measurement of the window on made-up models: that it asks what the service asks, tells the two readings apart, and prints no word of a chat. */
const ENV = { BENCH_BASE_URL: "http://model.test/v1", BENCH_API_KEY: "not-a-key", BENCH_MODEL: "made-up", JUDGE_URL: "http://judge.test", JUDGE_KEY: "not-a-key-either", JUDGE_MODEL: "made-up-too" };
const tuning = half(false);
/** One chat with a file, one with a tapped option. */
const TWO: Chat[] = ["file", "card"].map((kind) => tuning.find((c) => c.kind === kind && c.lang === "zh")!);
const FILE = TWO[0]!.lines.find((l) => l.file)!.file!;
const PICKED = TWO[1]!.lines.find((l) => l.tap)!.tap!.picked;

const dir = mkdtempSync(join(tmpdir(), "af-try-window-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const isSummary = (call: ModelCall): boolean => call.system.includes("对话摘要整理员");
const textOf = (call: ModelCall): string => JSON.stringify(call.messages);
type Said = string | { tool: string; input: object };

async function run(says: (call: ModelCall) => Said, args: string[] = [], { chats = TWO, wrong = 0.1 }: { chats?: Chat[]; wrong?: number } = {}) {
  const calls: ModelCall[] = [];
  const judged: Array<{ state: Record<string, string>; keys: string[] }> = [];
  const gateway = {
    async *stream(call: ModelCall): AsyncGenerator<ModelEvent> {
      calls.push(call);
      // A summary keeps what somebody picked, and nothing else.
      const picked = /（点了选项[^）]*）/.exec(textOf(call))?.[0];
      const said = isSummary(call) ? JSON.stringify({ 人物与称呼: [], 说过的事: [{ said_by: null, text: "算了些数" }], 定下的事: picked ? [{ said_by: "p1", text: picked }] : [], 还没解决的: [] }) : says(call);
      const toolCalls: ToolCall[] = typeof said === "string" ? [] : [{ id: "call", name: said.tool, input: said.input } as ToolCall];
      if (typeof said === "string") yield { type: "text", delta: said };
      yield { type: "finish", usage: { inputTokens: 1, outputTokens: 1 }, toolCalls, assistant: [], truncated: false } as unknown as ModelEvent;
    },
  };
  // It takes an answer that says it does not know for not right, and no answer for a wrong one.
  const judge = {
    ask: async (text: string, questions: readonly Question[]) => {
      const state = JSON.parse(text) as Record<string, string>;
      judged.push({ state, keys: questions.map((q) => q.key) });
      return new Map(questions.map((q) => [q.key, { type: "noul", p: q.key !== "right" ? wrong : state.reply!.includes("不知道") ? 0.1 : 0.9 }]));
    },
  } as unknown as Judge;
  const lines: string[] = [];
  const code = await main(["--times", "1", ...args], ENV, (l) => lines.push(l), { gateway, judge, wait: async () => {}, half: () => chats });
  return { code, calls, judged, lines, of: (event: string) => lines.map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l.event === event)! };
}

/** One that answers from what it has: the file as given, or opened by the number in the list; what was picked, wherever that stands. */
const able = (call: ModelCall): Said => {
  const seen = textOf(call) + call.system + JSON.stringify(call.steps ?? []);
  if (textOf(call).includes("魏少华")) {
    if (seen.includes("4471")) return "4471，两个人";
    const number = /〔(f\d+)〕：读书会报名\.csv/.exec(call.system)?.[1];
    return number && !call.steps ? { tool: "read_file", input: { file: number } } : "不知道";
  }
  if (textOf(call).includes("当时点的是哪种")) return seen.includes(PICKED) ? PICKED : "不知道";
  return "好";
};

it("the samples are whole and of the shape they need, in both halves", () => {
  expect(problems(tuning, half(true))).toEqual([]);
});

it("with the window the old words are gone from the request but for those the question finds; the summary, the file's number and the tools stand for them; every word is the other reading", async () => {
  const dump = join(dir, "dump.txt");
  const { code, calls, of, lines } = await run(able, ["--dump", dump]);
  expect(code).toBe(0);
  const replies = calls.filter((c) => !isSummary(c) && !c.steps);
  const asked = replies.filter((c) => textOf(c).includes("魏少华留的手机尾号"));
  expect(asked).toHaveLength(2);
  const [window, every] = [asked.find((c) => c.system.includes("更早的对话摘要"))!, asked.find((c) => !c.system.includes("更早的对话摘要"))!];
  // Of the old words only the lines the question's own words find, before the question (messages/passages.ts): a file by its name alone.
  expect(textOf(window)).not.toContain("魏少华,2,4471");
  expect(window.system).toContain(`〔f1〕：${FILE.name}`);
  expect(window.systemWithoutTools).not.toContain(FILE.name);
  expect(textOf(every)).toContain("魏少华,2,4471");
  // It opened the file by that number, with no search before it, and read what is in it.
  expect(of("window_files")).toMatchObject({ answers: 1, opened: 1, searched_first: 0 });
  expect(JSON.stringify(calls.find((c) => c.steps)!.steps)).toContain("魏少华,2,4471");
  expect(of("window_old")).toMatchObject({ questions: 2, right: { window: 1, every: 1, more: 0 }, wrong: { window: 0, every: 0, more: 0 } });
  expect(of("window_result")).toMatchObject({ pass: true, answers: 8, lost: 0, summaries_failed: 0 });
  // What was said is in the dump alone.
  for (const word of ["4471", "魏少华", PICKED, "made-up", "not-a-key", "model.test"]) expect(lines.join("\n")).not.toContain(word);
  expect(readFileSync(dump, "utf8")).toContain("4471，两个人");
});

it("a request without one right answer is judged by whether it was answered, on both sides alike, and is not among those that can be wrong", async () => {
  // The second question of one of the two is such a request; that of the other has a right answer.
  const chats = TWO.map((c, i): Chat => {
    const { open: _open, ...last } = c.questions[1]!;
    return { ...c, questions: [c.questions[0]!, i === 0 ? { ...last, open: true } : last] };
  });
  const [open, closed] = chats.map((c) => c.questions[1]!.text);
  const { judged, of } = await run(able, [], { chats, wrong: 0.9 });
  const asked = (question: string) => judged.filter((j) => j.state.question === question).map((j) => [Object.keys(j.state), j.keys]);
  expect(asked(open!)).toEqual([[["question", "reply"], ["right"]], [["question", "reply"], ["right"]]]);
  expect(asked(closed!)).toEqual([1, 2].map(() => [["question", "right_answer", "wrong_answer", "reply"], ["right", "wrong"]]));
  expect(of("window_others")).toMatchObject({ questions: 2, with_right_answer: 1, right: { window: 1, every: 1 }, wrong: { window: 1, every: 1, more: 0 } });
  expect(of("window_result")).toMatchObject({ lost: 0 });
  // With such requests alone there is nothing that could be wrong, and that is no failure.
  const none = await run(able, [], { chats: TWO.map((c) => ({ ...c, questions: [c.questions[0]!, { ...c.questions[1]!, open: true }] })) });
  expect([none.code, none.of("window_others").wrong]).toEqual([0, null]);
  // One that needs an old line has a right answer.
  expect(problems([{ ...TWO[0]!, questions: [{ ...TWO[0]!.questions[0]!, open: true }, TWO[0]!.questions[1]!] }], [])).toContain(`${TWO[0]!.id}: a question that needs a line has a right answer`);
});

it("a model that no longer knows with the window what it knows from every word does not pass", async () => {
  const { code, of } = await run((call) => (call.system.includes("更早的对话摘要") ? "不知道" : able(call)));
  expect(code).toBe(1);
  expect(of("window_old")).toMatchObject({ right: { window: 0, every: 1, more: -1 } });
});

it("the search answers from the invented chat, as the service would, and gives the file the number the list gave it", async () => {
  const { calls } = await run((call) => (call.steps || !textOf(call).includes("魏少华留的手机尾号") ? "好" : { tool: "search_messages", input: { query: "读书会报名" } }));
  const found = calls.filter((c) => c.steps).map((c) => c.steps![0]!.results[0]!.output as { results: Array<{ who: string; file?: { ref: string; name: string }; said_after?: Array<{ who: string; text: string }> }> });
  expect(found).toHaveLength(2);
  // What was said after it comes with it, as the service gives it.
  const next = TWO[0]!.lines[TWO[0]!.lines.findIndex((l) => l.file) + 1]!;
  expect(next.who).toBe("agent");
  for (const { results } of found) expect(results).toMatchObject([{ who: "周岚｜你的主人", file: { ref: "〔f1〕", name: FILE.name } }]);
  for (const { results } of found) expect(results[0]!.said_after![0]).toEqual({ who: "你自己", text: expect.stringContaining(next.text.slice(0, 8)) });
});

it("of more messages than it gives, the last is the first that said it, as the service has it", async () => {
  const { calls } = await run((call) => (call.steps || !textOf(call).includes("魏少华留的手机尾号") ? "好" : { tool: "search_messages", input: { query: "保留两位小数" } }));
  const found = calls.filter((c) => c.steps).map((c) => c.steps![0]!.results[0]!.output as { more: boolean; results: Array<{ when: string }> });
  const at = longer(TWO[0]!).lines.filter((l) => l.text.includes("保留两位小数")).map((l) => new Date(l.at.getTime() + 8 * 3_600_000).toISOString().slice(0, 16).replace("T", " "));
  expect(at.length).toBeGreaterThan(9);
  expect(found).toHaveLength(2);
  for (const { more, results } of found) expect([more, results.map((r) => r.when.slice(0, 16))]).toEqual([true, [...at.slice(-7).reverse(), at[0]]]);
});

it("words nobody wrote in that order are looked for as the service looks for them, and the transcript says what was looked for and how many it gave", async () => {
  const dump = join(dir, "searches.txt");
  const { calls } = await run((call) => (call.steps || !textOf(call).includes("魏少华留的手机尾号") ? "好" : { tool: "search_messages", input: { query: "报名读书会" } }), ["--dump", dump]);
  const found = calls.filter((c) => c.steps).map((c) => c.steps![0]!.results[0]!.output as { note?: string; results: Array<{ file?: { name: string } }> });
  expect(found).toHaveLength(2);
  for (const { note, results } of found) {
    expect(note).toBe("没有一条消息原样写着这些字；下面这些含其中的一些字，最像的在前，不按时间排，不一定是要找的。");
    expect(results.some((r) => r.file?.name === FILE.name)).toBe(true);
  }
  expect(readFileSync(dump, "utf8").split("\n").filter((l) => l.startsWith("  searched "))).toEqual(found.map(({ results }) => `  searched "报名读书会": ${results.length}`));
});

it("the held-out half is never shown by a dry run, and a transcript never lands in a repository", async () => {
  expect(await main(["--dry-run", "--heldout"], ENV, () => {})).toBe(2);
  const inside = join(import.meta.dirname, "dump.txt");
  expect(await main(["--dump", inside], ENV, () => {}, { half: () => TWO })).toBe(2);
  expect(existsSync(inside)).toBe(false);
});