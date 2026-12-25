import { choiceSpec } from "../src/messages/choices.ts";
import { pollSpec } from "../src/messages/polls.ts";
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it } from "vitest";
import { ASK_AGENT } from "../src/agents/tools/ask.ts";
import {
  ASK_REAL_RESULT_MAX_WEIGHT,
  ASK_REPORT_MAX_WEIGHT,
  type AskedFacts,
  EXCERPT_NOTE,
  EXCERPT_SNIPPET_MAX_WEIGHT,
  EXCERPT_TITLE_MAX_WEIGHT,
  hasExcerpt,
  GUIDE_NOTE,
  INPUT_MAX_WEIGHT,
  maxCallsOf,
  MESSAGES_NOTE,
  mostRecent,
  REAL_REPLIES,
  REAL_RESULT_MAX_WEIGHT,
  REFUSAL_NOTE,
  REFUSAL_SENTENCES,
  RESULT_MAX_WEIGHT,
  replayId,
  replayOf as replayOfCapped,
  siteOf,
  SITE_MAX_CHARS,
  storedToolCalls as storedCapped,
  TIME_NOTE,
  toolCallsOf,
  WEB_NOTE,
  withReplay,
} from "../src/agents/replay.ts";
import { ContextPlan, minimalTokens, partText, partTokens, type ContextEntry, type ReplayRound } from "../src/agents/runtime/context.ts";
import { OVER_CAP, REPEATED, UNUSABLE } from "../src/agents/runtime/loop.ts";
import type { ToolTrace } from "../src/agents/runtime/port.ts";
import { TOOL_MATERIAL } from "../src/agents/runtime/prompt.ts";
import { RunRefs } from "../src/agents/tools/refs.ts";
import { BAD_DATE, QUERY_TOO_LONG, QUERY_TOO_SHORT, SEARCH_BUSY, SEARCH_MESSAGES, SEARCH_TIMEOUT } from "../src/agents/tools/search-words.ts";
import { activitySpec } from "../src/agents/tools/activity.ts";
import { askSpec } from "../src/agents/tools/ask.ts";
import { clockSpec, CURRENT_TIME } from "../src/agents/tools/clock.ts";
import { APP_GUIDE, guideSpec } from "../src/agents/tools/guide.ts";
import { answeringLook, GENERATE_IMAGE, imageEditSpec, imageSpec } from "../src/agents/tools/image.ts";
import { searchSpec } from "../src/agents/tools/search.ts";
import { sendFileSpec } from "../src/agents/tools/send-file.ts";
import { contentPlaceholder, SEND_FILE } from "../src/agents/tools/send-file-words.ts";
import { SEARCH_WEB, webSpec } from "../src/agents/tools/web/tool.ts";
import * as WEB_WORDS from "../src/agents/tools/web/words.ts";
import { estimateTokens, TOOL_TEXT_FACTOR, weight } from "../src/metering/tokens.ts";

/**
 * The pure parts of the replay (docs/design/2026-11-24-agent-harness-design.md §3): what a reply that looked something
 * up keeps of its calls (`storedToolCalls`, read back by `toolCallsOf`: a web search's first pages' excerpt included), what
 * it returns as in a later reply's history (`replayOf`: native calls; results the excerpt for the most recent replies,
 * `mostRecent`, else a placeholder of stored facts), and how the plan weighs and lays that out (runtime/context.ts
 * `partText`, `ContextPlan`: the acknowledgement after the results).
 */

const DAY = "2026-11-22";
const ALL = new Map([webSpec, searchSpec("own"), clockSpec, askSpec, sendFileSpec, activitySpec, guideSpec, imageEditSpec].map((t) => [t.name, t.parameters]));
/** The step-1 tools' per-reply caps at their defaults (config.ts): web 3, messages search 6, clock 1. */
const CAP = maxCallsOf({ web: { perReply: 3 }, searchPerReply: 6, timePerReply: 1 });
const storedToolCalls = (trace: readonly ToolTrace[], refs: RunRefs | null, maxCalls = CAP) => storedCapped(trace, refs, maxCalls);
const replayOf = (stored: unknown, facts: Parameters<typeof replayOfCapped>[1], offered: typeof ALL, maxCalls = CAP, real = false) => replayOfCapped(stored, facts, offered, maxCalls, real);
const sources = (hosts: string[]) => hosts.map((h, i) => ({ n: i + 1, url: `https://${h}/page/${i + 1}`, title: `标题${i + 1}` }));
const web = (query: string, pages: number[], round = 1, excerpts?: ToolTrace["excerpts"]): ToolTrace => ({ name: SEARCH_WEB, round, outcome: "ok", input: { query }, pages, ...(excerpts ? { excerpts } : {}) });
/** What the worker hands over of three pages (worker.ts `excerptsOf`). */
const EXCERPTS = [
  { title: "上海天气预报_2026年11月22日", snippet: "今天白天上海多云，最高气温18℃，最低气温12℃。" },
  { title: "Hourly weather today in Shanghai", snippet: "Morning 8 °C, afternoon 16°." },
  { title: "奉贤区气象台今明天气预报", snippet: "晴到多云，明天下午起有短时小雨。" },
];
const refused = (said: string, name = SEARCH_WEB, round = 1): ToolTrace => ({ name, round, outcome: "refused", said });
/** Every fixed sentence a tool refuses a call with (and the loop's neutral one). */
const SENTENCES = [
  ...[WEB_WORDS.WEB_QUERY_LENGTH, WEB_WORDS.WEB_QUERY_PRIVATE, WEB_WORDS.WEB_BUSY, WEB_WORDS.WEB_SITE_DAY, WEB_WORDS.WEB_NO_MONEY, WEB_WORDS.WEB_REPLY_CAP, WEB_WORDS.WEB_LANE_BUDGET],
  ...[WEB_WORDS.WEB_UNAVAILABLE, WEB_WORDS.WEB_TIMEOUT, WEB_WORDS.WEB_REFUSED, WEB_WORDS.WEB_NO_RESULTS, WEB_WORDS.WEB_NOT_SEARCHED, SEARCH_TIMEOUT, SEARCH_BUSY, QUERY_TOO_SHORT, QUERY_TOO_LONG, BAD_DATE, UNUSABLE],
];
/** The loop's notes about a reply's own rounds: a later reply is shown them as the neutral UNUSABLE. */
const LOOP_NOTES = [REPEATED, OVER_CAP];

describe("what a reply keeps of its calls (storedToolCalls)", () => {
  it("keeps only the facts of a search whose words would need cleaning and none of a refused query", () => {
    const refs = new RunRefs({}, true);
    const stored = storedToolCalls([web(" 上海​ 今天〔m1〕天气\n", [1, 2, 3]), refused(WEB_WORDS.WEB_QUERY_PRIVATE, SEARCH_WEB, 2)], refs);
    expect(stored).toEqual([
      { name: SEARCH_WEB, round: 1, outcome: "ok", pages: [1, 2, 3] },
      { name: SEARCH_WEB, round: 2, outcome: "refused", error: WEB_WORDS.WEB_QUERY_PRIVATE },
    ]);
    expect(JSON.stringify(stored)).not.toContain("〔m1〕");
  });

  it("a refused call never keeps its input, whatever the trace holds; its tool's own refusal is kept, the loop's notes and any other sentence as UNUSABLE", () => {
    const stored = storedToolCalls([{ name: SEARCH_WEB, round: 1, outcome: "refused", said: "我的私事 13800138000", input: { query: "我的私事 13800138000" } }], null);
    expect(stored).toEqual([{ name: SEARCH_WEB, round: 1, outcome: "refused", error: UNUSABLE }]);
    expect([...REFUSAL_SENTENCES].sort()).toEqual([...SENTENCES].sort());
    for (const s of SENTENCES) expect(storedToolCalls([refused(s)], null)).toEqual([{ name: SEARCH_WEB, round: 1, outcome: "refused", error: s }]);
    for (const s of LOOP_NOTES) expect(storedToolCalls([refused(s)], null)).toEqual([{ name: SEARCH_WEB, round: 1, outcome: "refused", error: UNUSABLE }]);
  });

  it("at most the step-1 tools' per-reply caps summed (10 at the defaults): one call more and nothing is kept, all or nothing — and nothing more is read back", () => {
    expect(CAP).toBe(10);
    const calls = (n: number): ToolTrace[] => Array.from({ length: n }, (_, i) => (i < 3 ? web(`q${i}`, [i + 1]) : refused(WEB_WORDS.WEB_QUERY_PRIVATE, SEARCH_WEB, 1 + Math.floor(i / 4))));
    expect(storedToolCalls(calls(10), null)).toHaveLength(10);
    for (const n of [11, 24, 100]) expect([n, storedToolCalls(calls(n), null)]).toEqual([n, null]);
    // A body holding more (written by hand: the store writes none) returns as text.
    const eleven = storedToolCalls(calls(11), null, 24)!;
    expect(eleven).toHaveLength(11);
    expect(replayOf(eleven, { messageId: "1", day: DAY, webSources: [], webCites: [] }, ALL)).toBeNull();
  });

  it("keeps whole searches including escapes and filters and never drops an extra argument to make a call fit", () => {
    const messages = { query: "雨".repeat(60), from: "山".repeat(30), before: "2026-11-20", after: "2026-11-01" };
    const input = { query: '"'.repeat(120) };
    const trace: ToolTrace[] = [
      web(input.query, [1]),
      { name: SEARCH_MESSAGES, round: 1, outcome: "ok", input: messages, found: 3 },
      { name: CURRENT_TIME, round: 1, outcome: "ok", input: { extra: "x" } },
    ];
    const facts = { messageId: "1", day: DAY, webSources: [], webCites: [] };
    const stored = storedToolCalls(trace, null);
    const calls = replayOf(stored, facts, ALL)?.flatMap((r) => r.calls);
    expect(JSON.stringify(calls?.map((c) => c.input)) === JSON.stringify([input, messages])).toBe(true);
    expect(JSON.stringify(stored).includes("extra")).toBe(false);
  });

  it("a web search keeps an excerpt of its first 3 pages: each title and snippet cut (as JSON text, escapes counted), token-shaped strings out; read back only when within those bounds", () => {
    const refs = new RunRefs({}, true);
    const long = { title: "标".repeat(50) + '"', snippet: "摘".repeat(100) + "〔w1〕" };
    const stored = storedToolCalls([web("上海 天气", [1, 2, 3, 4], 1, [long, ...EXCERPTS])], refs)!;
    const kept = (stored[0] as { excerpts: Array<{ title: string; snippet: string }> }).excerpts;
    expect(kept).toHaveLength(3);
    expect(kept.slice(1)).toEqual(EXCERPTS.slice(0, 2));
    expect([weight(JSON.stringify(kept[0]!.title)) <= EXCERPT_TITLE_MAX_WEIGHT, weight(JSON.stringify(kept[0]!.snippet)) <= EXCERPT_SNIPPET_MAX_WEIGHT, kept[0]!.title.endsWith("…")]).toEqual([true, true, true]);
    expect(JSON.stringify(stored)).not.toContain("〔w1〕");
    expect(toolCallsOf(stored)).toEqual(stored);
    for (const excerpts of [[{ title: "t".repeat(200), snippet: "s" }], [{ title: "t", snippet: "s", url: "https://x" }], Array.from({ length: 4 }, () => ({ title: "t", snippet: "s" }))])
      expect(toolCallsOf([{ ...stored[0], excerpts }])).toBeNull();
    // A search that found nothing, a messages search: no excerpt.
    expect(storedToolCalls([web("q", [], 1, []), { name: SEARCH_MESSAGES, round: 1, outcome: "ok", input: { query: "川菜" }, found: 1 }], null)!.every((c) => !Object.hasOwn(c, "excerpts"))).toBe(true);
  });

  it("leaves an unlisted tool out without moving a later drawing or losing a lookup in the same round", () => {
    const read: ToolTrace = { name: "read_file", round: 1, outcome: "ok", input: { file: "f1" } };
    const drawn: ToolTrace = { name: GENERATE_IMAGE, round: 2, outcome: "ok", input: { prompt: "rain" } };
    const clock: ToolTrace = { name: CURRENT_TIME, round: 1, outcome: "ok", input: {} };
    expect(storedToolCalls([], null)).toBeNull();
    expect(storedToolCalls([read, refused(UNUSABLE, "x".repeat(5000))], null)).toBeNull();
    // Neither the read nor an unknown name consumes the last slot for the clock. Check reading an old
    // mixed trace separately: dropping just the first unknown call must not renumber the following round.
    const kept = storedToolCalls([read, clock, refused(UNUSABLE, "unknown"), drawn], null, 1);
    const shape = (calls: ReturnType<typeof toolCallsOf>) => calls?.map((c) => [c.name, c.round]);
    expect(shape(kept)).toEqual([[CURRENT_TIME, 1], [GENERATE_IMAGE, 2]]);
    expect(shape(toolCallsOf([read, ...(kept ?? [])]))).toEqual(shape(kept));
    expect(shape(storedToolCalls([read, drawn], null, 0))).toEqual([[GENERATE_IMAGE, 2]]);
  });

  it("read back only when well formed (toolCallsOf): anything else is no replay", () => {
    const good = storedToolCalls([web("天气", [1]), refused(WEB_WORDS.WEB_NO_MONEY, SEARCH_WEB, 2)], null);
    expect(toolCallsOf(good)).toEqual(good);
    for (const bad of [
      null,
      {},
      [],
      [{ name: "read_file", round: 1, outcome: "ok", input: {} }],
      [{ name: SEARCH_WEB, round: 0, outcome: "ok", input: { query: "a" } }],
      [{ name: SEARCH_WEB, round: 1, outcome: "refused", error: "我的私事" }],
      [{ name: SEARCH_WEB, round: 1, outcome: "refused", error: REPEATED }],
      [{ name: SEARCH_WEB, round: 1, outcome: "refused", error: UNUSABLE, input: { query: "私事" } }],
      [{ name: SEARCH_WEB, round: 1, outcome: "ok", input: { query: "天".repeat(INPUT_MAX_WEIGHT + 1) } }],
      [{ name: SEARCH_WEB, round: 2, outcome: "ok", input: { query: "a" } }, { name: SEARCH_WEB, round: 1, outcome: "ok", input: { query: "b" } }],
      [{ name: SEARCH_WEB, round: 1, outcome: "ok", input: { query: 3 } }],
    ]) {
      expect([bad, toolCallsOf(bad)]).toEqual([bad, null]);
    }
  });
});

describe("a reply that wrote a file (send_file) keeps its calls — never the file's content", () => {
  const CONTENT = "# 周报\n\n- 本周完成了三件事\n";
  const sent = (name: string, content: string, round = 1): ToolTrace => ({ name: SEND_FILE, round, outcome: "ok", input: { name, content } });
  const facts = { messageId: "4711", day: DAY, webSources: sources(["news1.example.com"]), webCites: [] };

  it("keeps the fact of the delivery beside the lookups and leaves the name and size to the post", () => {
    const search: ToolTrace = { name: SEARCH_MESSAGES, round: 1, outcome: "ok", input: { query: "周报" }, found: 3 };
    const clock: ToolTrace = { name: CURRENT_TIME, round: 1, outcome: "ok", input: {} };
    const stored = storedToolCalls([search, clock, sent("周报.md", CONTENT, 2)], null)!;
    expect(stored).toEqual([
      ...storedToolCalls([search, clock], null)!,
      { name: SEND_FILE, round: 2, outcome: "ok" },
    ]);
    expect(JSON.stringify(stored)).not.toContain("本周完成");
    expect(toolCallsOf(stored)).toEqual(stored);
  });

  it("never copies even a short file or a stand-in for a long one into the trace", () => {
    for (const content of ["abc", "雨".repeat(2_000_000)]) {
      const saved = storedToolCalls([sent("a.md", content)], null);
      expect(saved?.length === 1 && !Object.hasOwn(saved[0]!, "input")).toBe(true);
    }
  });

  it("its calls count against no step-1 cap: as many files as a message carries beside a reply's full share of lookups", () => {
    const lookups = Array.from({ length: CAP }, (_, i) => web(`查询 ${i}`, [], 1));
    const files = Array.from({ length: 10 }, (_, i) => sent(`第${i + 1}份.txt`, `内容 ${i}`, 2));
    expect(storedToolCalls([...lookups, ...files], null)).toHaveLength(CAP + 10);
    expect(replayOf(storedToolCalls([...lookups, ...files], null), facts, ALL)).not.toBeNull();
    // One lookup more than the caps is still no replay, files or not.
    expect(storedToolCalls([...lookups, web("再一个", [], 1), ...files], null)).toBeNull();
  });

  it("a refused call keeps neither its name nor a word of what it wrote", () => {
    const stored = storedToolCalls([{ name: SEND_FILE, round: 1, outcome: "refused", said: "内容里有这里不能发的东西，文件没有发，也没有保存。去掉那部分再试。", input: { name: "秘密.md", content: "保险箱密码 583921" } }], null);
    expect(stored).toEqual([{ name: SEND_FILE, round: 1, outcome: "refused", error: UNUSABLE }]);
    expect(replayOf(stored, facts, ALL)).toBeNull();
  });

  it("never replays a file call even when an old trace has a byte count where the content would go", () => {
    const old = sent("a.txt", contentPlaceholder(5));
    expect(replayOf([old], facts, ALL)).toBeNull();
    expect(replayOf(storedToolCalls([sent("a.txt", CONTENT)], null), facts, ALL)).toBeNull();
  });

  it("a stored body whose content is anything but the placeholder is not one written here: no replay", () => {
    for (const bad of [
      [{ name: SEND_FILE, round: 1, outcome: "ok", input: { name: "a.md", content: "真正的内容" } }],
      [{ name: SEND_FILE, round: 1, outcome: "ok", input: { name: "a.md" } }],
      [{ name: SEND_FILE, round: 1, outcome: "ok", input: { content: contentPlaceholder(3) } }],
      [{ name: SEND_FILE, round: 1, outcome: "ok", input: { name: "a.md", content: contentPlaceholder(3), query: "x" } }],
    ]) {
      expect([bad, toolCallsOf(bad)]).toEqual([bad, null]);
    }
  });
});

describe("a drawing's checked input", () => {
  it("keeps the whole description and the numbers in their original order beside the last allowed lookup", () => {
    const input = { prompt: "画".repeat(999) + "🌙", images: ["〔f2〕", "f1", "f1"] };
    const clock: ToolTrace = { name: CURRENT_TIME, round: 1, outcome: "ok", input: {} };
    const drawn: ToolTrace = { name: GENERATE_IMAGE, round: 2, outcome: "ok", input };
    const refs = new RunRefs();
    for (const id of ["one", "two", "three"]) refs.file(id, { conversationId: "1", seq: 1 });
    const saved = storedToolCalls([clock, drawn], refs, 1);
    expect(isDeepStrictEqual(toolCallsOf(saved), saved) && isDeepStrictEqual(saved?.[1]?.outcome === "ok" && saved[1].input, input)).toBe(true);
    expect(storedToolCalls([drawn, drawn], null)).toBeNull();
    expect(toolCallsOf([drawn, drawn])).toBeNull();
  });

  it("never gives a refused call an input or repairs a malformed description or list of numbers", () => {
    const name = GENERATE_IMAGE;
    const refused = { name, round: 1, outcome: "refused" as const, error: UNUSABLE };
    expect(storedToolCalls([refused], null)).toBeNull();
    expect(toolCallsOf([refused])).toBeNull();
    for (const input of [{}, { prompt: "" }, { prompt: " x " }, { prompt: "画".repeat(1001) }, { prompt: "x", images: "f1" }, { prompt: "x", images: ["f0"] }, { prompt: "x", images: [1] }, { prompt: "x", as_look: "yes" }]) {
      const call: ToolTrace = { name, round: 1, outcome: "ok", input };
      expect(storedToolCalls([call], null) === null && toolCallsOf([call]) === null).toBe(true);
    }
  });
});

describe("what it returns as (replayOf)", () => {
  const facts = (over: Partial<Parameters<typeof replayOf>[1]> = {}) => ({ messageId: "4711", day: DAY, webSources: sources(["news1.example.com", "news2.example.com", "news3.example.com", "news4.example.com"]), webCites: [], ...over });

  it("checks every file number against the current attachment and every argument against today's offer", () => {
    const numbered = (...ids: string[]) => {
      const refs = new RunRefs();
      for (const id of ids) refs.file(id, { conversationId: "1", seq: 1 });
      return refs;
    };
    const original = numbered("one", "two");
    const input = { prompt: "rain", images: ["〔ｆ０２〕", "f1", "f1"] };
    const trace = (input: unknown) => storedToolCalls([{ name: GENERATE_IMAGE, round: 2, outcome: "ok", input }], original);
    const result = (stored: unknown, refs: RunRefs, spec = imageEditSpec) =>
      replayOf(stored, facts({ refs, drawing: true }), new Map(ALL).set(GENERATE_IMAGE, spec.parameters))?.[0]?.calls[0]?.input;
    expect(isDeepStrictEqual(result(trace(input), original), input)).toBe(true);
    expect(result(trace(input), numbered("other", "two")) === undefined).toBe(true);
    expect(result(trace(input), numbered("one")) === undefined).toBe(true);
    expect(result(trace(input), original, imageSpec) === undefined).toBe(true);
    const answering = answeringLook(imageEditSpec);
    expect(result(trace(input), original, answering) === undefined).toBe(true);
    for (const as_look of [false, true]) {
      const checked = { ...input, as_look };
      expect(isDeepStrictEqual(result(trace(checked), original, answering), checked)).toBe(true);
      expect(result(trace(checked), original) === undefined).toBe(true);
    }
  });

  it("checks the current limits and choices even when the names and types of the arguments stayed the same", () => {
    // The live loop's quick check of an input's primitive types cannot tell these offers apart. A
    // request can drop a choice or shorten a field without changing the tool name or requiring a new key.
    const activity = { name: activitySpec.name, round: 1, outcome: "ok" as const, input: { kind: "memory" } };
    const stored = storedToolCalls([web("longer", [1]), activity, { name: CURRENT_TIME, round: 1, outcome: "ok", input: {} }], null);
    const narrower = new Map(ALL);
    narrower.set(SEARCH_WEB, { ...webSpec.parameters, properties: { query: { type: "string", maxLength: 4 } } });
    narrower.set(activity.name, { ...activitySpec.parameters, properties: { kind: { type: "string", enum: ["made"] } } });
    const entry = withReplay({ role: "assistant", text: "" }, stored, facts(), { tools: narrower, maxCalls: CAP });
    expect(entry.replay?.flatMap((r) => r.calls.map((c) => c.name))).toEqual([CURRENT_TIME]);
    expect(entry.receipt?.includes("results_returned_then") && entry.receipt.includes(activity.name)).toBe(true);
    expect(/longer|memory/.test(JSON.stringify(entry))).toBe(false);
  });

  it("a look into the app's guide returns as a call without its text, and takes no search's place", () => {
    const guide: ToolTrace = { name: APP_GUIDE, round: 1, outcome: "ok", input: {} };
    const searches = Array.from({ length: CAP }, (_, k) => web(`q${k}`, [1], 2));
    const stored = storedToolCalls([guide, ...searches], null);
    const entry = withReplay({ role: "assistant", text: "" }, stored, facts(), { tools: ALL, maxCalls: CAP });
    expect(entry.replay?.flatMap((r) => r.calls)).toHaveLength(CAP + 1);
    expect(entry.replay?.[0]).toMatchObject({ calls: [{ name: APP_GUIDE, input: {} }], results: [{ name: APP_GUIDE, output: { text_kept_here: false, note: GUIDE_NOTE, date: DAY } }] });
    expect(weight(JSON.stringify(entry.replay![0]!.results[0]!.output))).toBeLessThanOrEqual(RESULT_MAX_WEIGHT);
  });

  it("returns facts for an old shortened search, a missing argument and a changed reference without losing their neighbours", () => {
    const refs = new RunRefs();
    refs.file("one", { conversationId: "1", seq: 1 });
    const clock: ToolTrace = { name: CURRENT_TIME, round: 1, outcome: "ok", input: {} };
    const first = storedToolCalls([clock, web("ref 〔f1〕", [1]), refused(UNUSABLE)], refs)!;
    const old = web("shortened", [1, 2]);
    const last = storedToolCalls([{ ...clock, round: 3 }], refs)!;
    const mixed = [...first, old, ...last];
    const now = new RunRefs();
    now.file("other", { conversationId: "1", seq: 1 });
    const entry = withReplay({ role: "assistant", text: "" }, mixed, facts({ refs: now }), { tools: ALL, maxCalls: CAP });
    expect(entry.replay?.map((r) => r.calls.map((c) => c.name))).toEqual([[CURRENT_TIME], [CURRENT_TIME]]);
    expect(entry.replay?.map((r) => r.results.map((c) => c.id))).toEqual([[replayId("4711", 0)], [replayId("4711", 4)]]);
    expect(entry.receipt?.includes('"results_returned_then":2')).toBe(true);
    expect(/shortened|〔f1〕|query/.test(JSON.stringify(entry))).toBe(false);
    const ignored = storedToolCalls([{ name: ASK_AGENT, round: 1, outcome: "ok", input: { extra: "private" } }], null);
    expect(replayOf(ignored, facts(), ALL) === null && !JSON.stringify(ignored).includes("private")).toBe(true);
  });

  it("pairs the real calls with their own results and drops a round with only a refusal", () => {
    const stored = storedToolCalls([web("北京 天气", [1, 2, 3, 4]), { name: CURRENT_TIME, round: 1, outcome: "ok", input: {} }, refused(WEB_WORDS.WEB_NO_MONEY, SEARCH_WEB, 2)], null);
    const rounds = replayOf(stored, facts({ webCites: [{ at: 1, n: 3 }] }), ALL)!;
    const [a, b, c] = [replayId("4711", 0), replayId("4711", 1), replayId("4711", 2)];
    expect(rounds).toEqual([
      {
        calls: [
          { type: "tool-call", id: a, name: SEARCH_WEB, input: { query: "北京 天气" } },
          { type: "tool-call", id: b, name: CURRENT_TIME, input: {} },
        ],
        results: [
          { type: "tool-result", id: a, name: SEARCH_WEB, output: { results_returned_then: 4, text_kept_here: false, note: WEB_NOTE, sites: ["news3.example.com", "news1.example.com", "news2.example.com"], date: DAY } },
          { type: "tool-result", id: b, name: CURRENT_TIME, output: { note: TIME_NOTE, date: DAY } },
        ],
      },
    ]);
    expect(new Set([a, b, c, replayId("4712", 0)]).size).toBe(4);
    expect(a).toMatch(/^[0-9a-f]{22}$/);
    expect(replayOf(stored, facts({ webCites: [{ at: 1, n: 3 }] }), ALL)).toEqual(rounds);
  });

  it("a messages search: how many it found, never what, and that their text is not kept here — a recent reply's too", () => {
    const stored = storedToolCalls([{ name: SEARCH_MESSAGES, round: 1, outcome: "ok", input: { query: "川菜" }, found: 12 }], null);
    for (const real of [false, true]) expect([real, replayOf(stored, facts(), ALL, CAP, real)![0]!.results[0]!.output]).toEqual([real, { messages_found_then: 12, text_kept_here: false, note: MESSAGES_NOTE, date: DAY }]);
  });

  it("a messages search that did not look at everything: also the day it came back to, as a day or not at all", () => {
    const stored = storedToolCalls([{ name: SEARCH_MESSAGES, round: 1, outcome: "ok", input: { query: "川菜" }, found: 0, lookedTo: "2026-11-04" }], null)!;
    expect(replayOf(stored, facts(), ALL)![0]!.results[0]!.output).toEqual({ messages_found_then: 0, looked_back_to: "2026-11-04", text_kept_here: false, note: MESSAGES_NOTE, date: DAY });
    expect(toolCallsOf(stored)).toEqual(stored);
    for (const lookedTo of ["昨天", 20261104, "2026-11-04T00:00:00Z", null]) expect([lookedTo, toolCallsOf([{ ...stored[0], lookedTo }])]).toEqual([lookedTo, null]);
  });

  it("a recent reply (`real`): a web search shows the excerpt it kept — the material sentence, how many came back, each page's site, title and snippet, that only an excerpt is here; with none kept, the placeholder", () => {
    const stored = storedToolCalls([web("上海 今天 天气", [1, 2, 3], 1, EXCERPTS), refused(WEB_WORDS.WEB_NO_MONEY, SEARCH_WEB, 2)], null);
    const [real, refusal] = replayOf(stored, facts(), ALL, CAP, true)!.flatMap((r) => r.results.map((x) => x.output));
    expect(real).toEqual({
      about: TOOL_MATERIAL,
      results_returned_then: 3,
      excerpts: EXCERPTS.map((e, i) => ({ site: `news${i + 1}.example.com`, ...e })),
      note: EXCERPT_NOTE,
      date: DAY,
    });
    expect(refusal).toBeUndefined();
    // Not recent: the placeholder, nothing of the excerpt.
    const older = replayOf(stored, facts(), ALL)![0]!.results[0]!.output;
    expect(older).toEqual({ results_returned_then: 3, text_kept_here: false, note: WEB_NOTE, sites: ["news1.example.com", "news2.example.com", "news3.example.com"], date: DAY });
    // A reply posted before excerpts were kept: the placeholder however recent it is; it counts for none of the recent ones.
    const before = storedToolCalls([web("上海 今天 天气", [1, 2, 3])], null);
    expect([hasExcerpt(before), hasExcerpt(stored)]).toEqual([false, true]);
    expect(replayOf(before, facts(), ALL, CAP, true)![0]!.results[0]!.output).toEqual(older);
  });

  it("the recent ones: the REAL_REPLIES (2) newest that kept an excerpt, newest first", () => {
    expect(REAL_REPLIES).toBe(2);
    expect([...mostRecent(["a", "b", "c", "d", "e"], (x) => x !== "e")]).toEqual(["d", "c"]);
    expect([...mostRecent(["a"], () => true)]).toEqual(["a"]);
  });

  it("sites: one each, whole labels from the right while at most 30 characters — a 253-character host is cut so, one with no such label is left out", () => {
    const deep = `${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(58)}.example.com`;
    expect(deep.length).toBe(253);
    expect(siteOf(`https://${deep}/x`)).toBe("example.com");
    expect(siteOf("https://www.tianqi.com/shanghai/")).toBe("www.tianqi.com");
    expect(siteOf("https://a.very-long-subdomain-name.example.co.uk/")).toBe("example.co.uk");
    expect(siteOf(`https://x.${"t".repeat(31)}/`)).toBeNull();
    const stored = storedToolCalls([web("q", [1, 2, 3])], null);
    const sites = (replayOf(stored, facts({ webSources: sources([deep, "news.example.com", "news.example.com"]) }), ALL)![0]!.results[0]!.output as { sites: string[] }).sites;
    expect(sites).toEqual(["example.com", "news.example.com"]);
    for (const s of sites) expect(s.length).toBeLessThanOrEqual(SITE_MAX_CHARS);
  });

  it("no replay: a call to a tool this request does not offer, nothing stored, nothing well formed", () => {
    const stored = storedToolCalls([web("q", [1])], null);
    expect(replayOf(stored, facts(), new Map([...ALL].filter(([name]) => name !== SEARCH_WEB)))).toBeNull();
    expect(replayOf(undefined, facts(), ALL)).toBeNull();
    expect(replayOf([{ name: SEARCH_WEB }], facts(), ALL)).toBeNull();
  });

  it("the wording (measured live): the answer was written from those results, their text is not here, a detail beyond it needs a new search; only an excerpt is kept of a recent one; a refusal was that reply's alone", () => {
    expect([WEB_NOTE, MESSAGES_NOTE, EXCERPT_NOTE, REFUSAL_NOTE, TIME_NOTE]).toEqual([
      "那次回答是根据这些结果写的；原文没有保存在这里，回答以外的细节要重新搜索",
      "回答以外的细节要重新查找",
      "这里只留了摘录，那次回答是根据完整结果写的；回答以外的细节要重新搜索",
      "只限那次回复",
      "当时给过你那时的时间。",
    ]);
    // Not the first wording, which was read as "that search did not have it".
    for (const note of [WEB_NOTE, MESSAGES_NOTE, EXCERPT_NOTE]) expect(note).not.toContain("给你看过");
  });

  it("bounds the facts and the whole argument separately even when the JSON holds escapes", () => {
    const wide = Array.from({ length: 3 }, (_, i) => `${String.fromCharCode(97 + i).repeat(18)}.example.com`);
    expect(wide.every((h) => h.length === SITE_MAX_CHARS)).toBe(true);
    const stored = storedToolCalls(
      [
        web("搜".repeat(120), [1, 2, 3]),
        ...SENTENCES.map((s) => refused(s, SEARCH_WEB, 2)),
        { name: SEARCH_MESSAGES, round: 3, outcome: "ok", input: { query: "找".repeat(60), from: "名".repeat(30), before: "2026-11-20", after: "2026-11-01" }, found: 999 },
        { name: CURRENT_TIME, round: 3, outcome: "ok", input: {} },
      ],
      null,
      24,
    );
    const rounds = replayOf(stored, facts({ webSources: sources(wide) }), ALL, 24)!;
    const results = rounds.flatMap((r) => r.results);
    const calls = rounds.flatMap((r) => r.calls);
    const worst = { result: Math.max(...results.map((r) => weight(JSON.stringify(r.output)))), input: Math.max(...calls.map((c) => weight(JSON.stringify(c.input)))) };
    expect(worst.result).toBeLessThanOrEqual(RESULT_MAX_WEIGHT);
    expect(worst.input).toBeLessThanOrEqual(INPUT_MAX_WEIGHT);
    // One call with its result, as the plan and the holds weigh it (`partText`).
    const pair = Math.max(...calls.map((c, i) => weight(partText(c)!) + weight(partText(results[i]!)!)));
    expect(pair).toBeLessThanOrEqual(INPUT_MAX_WEIGHT + RESULT_MAX_WEIGHT + 60);
  });

  it("bounds the complete lookups and their excerpts, even when a reply uses every search", () => {
    const wide = Array.from({ length: 3 }, (_, i) => `${String.fromCharCode(97 + i).repeat(18)}.example.com`);
    const worst: ToolTrace[] = [
      ...[0, 1, 2].map((i) => web("搜".repeat(80 + i), [1, 2, 3])),
      ...[0, 1, 2, 3, 4, 5].map((i): ToolTrace => ({ name: SEARCH_MESSAGES, round: 2, outcome: "ok", input: { query: "找".repeat(55 + i), from: "名".repeat(40), before: "2026-11-20", after: "2026-11-01" }, found: 999 })),
      refused(WEB_WORDS.WEB_QUERY_PRIVATE, SEARCH_WEB, 3),
    ];
    const heavy = Array.from({ length: 3 }, () => ({ title: '"'.repeat(80), snippet: '"'.repeat(200) }));
    for (const w of worst.slice(0, 3)) w.excerpts = heavy;
    const weighOf = (rounds: ReturnType<typeof replayOf>) => rounds!.flatMap((r) => [...r.calls, ...r.results]).reduce((n, p) => n + weight(partText(p)!), 0);
    const stored = storedToolCalls(worst, null);
    const bound = CAP * (INPUT_MAX_WEIGHT + RESULT_MAX_WEIGHT + 60);
    expect(weighOf(replayOf(stored, facts({ webSources: sources(wide) }), ALL))).toBeLessThanOrEqual(bound);
    const real = replayOf(stored, facts({ webSources: sources(wide) }), ALL, CAP, true)!;
    expect(Math.max(...real.flatMap((r) => r.results.map((x) => weight(JSON.stringify(x.output)))))).toBeLessThanOrEqual(REAL_RESULT_MAX_WEIGHT);
    expect(weighOf(real)).toBeLessThanOrEqual(bound + 3 * (REAL_RESULT_MAX_WEIGHT - RESULT_MAX_WEIGHT));
    // What the excerpts add to the stored body: their strings at most 3 x 3 x (20 + 40) weight (1 620 bytes); with their keys, under 2 000 bytes.
    const excerptText = JSON.stringify((stored as Array<{ excerpts?: unknown }>).flatMap((c) => c.excerpts ?? []));
    expect(Buffer.byteLength(excerptText, "utf8")).toBeLessThanOrEqual(2000);
    // Refusals consume slots but cannot turn into calls even under a larger cap.
    const looping: ToolTrace[] = [...worst, ...Array.from({ length: 14 }, () => refused(WEB_WORDS.WEB_QUERY_PRIVATE, SEARCH_WEB, 4))];
    expect(storedToolCalls(looping, null)).toBeNull();
    const kept = replayOf(storedToolCalls(looping, null, 24), facts({ webSources: sources(wide) }), ALL, 24)!;
    expect(kept.flatMap((r) => r.calls).length).toBe(9);
  });
});

describe("the plan: a reply and its replay are one unit, weighed by one function (partText)", () => {
  const round = (id: string): ReplayRound => ({
    calls: [{ type: "tool-call", id, name: SEARCH_WEB, input: { query: "北京 天气" } }],
    results: [{ type: "tool-result", id, name: SEARCH_WEB, output: { results_returned_then: 1, text_kept_here: false, note: WEB_NOTE, sites: ["news1.example.com"], date: DAY } }],
  });
  const ack: ContextEntry = { role: "assistant", text: "我查一下。", attachment: null, ack: true };
  const answer = (rounds: ReplayRound[]): ContextEntry => ({ role: "assistant", text: "今天晴。", attachment: null, replay: rounds });
  const user = (text: string): ContextEntry => ({ role: "user", text, attachment: null });

  it("partText: a text part's text, a call's {id, name, input}, a result's {id, name, output}; images and PDFs none (their constants stand)", () => {
    const [call] = round("abc").calls;
    const [result] = round("abc").results;
    expect(partText({ type: "text", text: "你好" })).toBe("你好");
    expect(partText(call!)).toBe(JSON.stringify({ id: "abc", name: SEARCH_WEB, input: { query: "北京 天气" } }));
    expect(partText(result!)).toBe(JSON.stringify({ id: "abc", name: SEARCH_WEB, output: result!.output }));
    expect(partText({ type: "image", mime: "image/png", data: new Uint8Array(3) })).toBeNull();
    expect(partTokens(call!, 1.2)).toBe(estimateTokens(partText(call!)!, 1.2 * TOOL_TEXT_FACTOR));
    expect(minimalTokens(answer([round("abc")]), 1.2)).toBe(estimateTokens("今天晴。", 1.2) + partTokens(call!, 1.2) + partTokens(result!, 1.2));
  });

  it("build: [the round's calls] > [their results], round by round, then [the acknowledgement, the answer]: no replayed turn holds text and then a call; the tool parts counted in tokens, never as fixed", () => {
    const plan = new ContextPlan([user("北京今天天气？"), ack, answer([round("a1"), round("a2")]), user("那明天呢？")], 100_000);
    plan.keepOlder();
    const built = plan.build();
    expect(built.messages.map((m) => [m.role, m.parts.map((p) => (p.type === "text" ? p.text : `${p.type}:${(p as { id: string }).id}`))])).toEqual([
      ["user", ["北京今天天气？"]],
      ["assistant", ["tool-call:a1"]],
      ["tool", ["tool-result:a1"]],
      ["assistant", ["tool-call:a2"]],
      ["tool", ["tool-result:a2"]],
      ["assistant", ["我查一下。", "今天晴。"]],
      ["user", ["那明天呢？"]],
    ]);
    const parts = built.messages.flatMap((m) => m.parts);
    expect(built.tokens).toBe(parts.reduce((n, p) => n + partTokens(p), 0));
    expect(built.fixed).toBe(0);
  });

  it("an acknowledgement stays where it is before an answer that returns as its text; one not marked (no replaying plan marks none) opens its call's turn; withReplay adds the replay alone", () => {
    const plain: ContextEntry = { role: "assistant", text: "今天晴。", attachment: null };
    const shape = (entries: ContextEntry[]) => {
      const plan = new ContextPlan(entries, 100_000);
      plan.keepOlder();
      return plan.build().messages.map((m) => [m.role, m.parts.map((p) => (p.type === "text" ? p.text : p.type))]);
    };
    expect(shape([user("北京今天天气？"), ack, plain, user("那明天呢？")])).toEqual([["user", ["北京今天天气？"]], ["assistant", ["我查一下。", "今天晴。"]], ["user", ["那明天呢？"]]]);
    const { ack: _marked, ...unmarked } = ack;
    expect(shape([user("北京今天天气？"), unmarked, answer([round("a1")]), user("那明天呢？")])[1]).toEqual(["assistant", ["我查一下。", "tool-call"]]);
    const stored = storedToolCalls([web("北京 天气", [1])], null);
    const facts = { messageId: "4711", day: DAY, webSources: sources(["news1.example.com"]), webCites: [] };
    expect(withReplay(plain, stored, facts, { tools: ALL, maxCalls: CAP })).toEqual({ ...plain, replay: replayOf(stored, facts, ALL) });
    expect(withReplay(plain, undefined, facts, { tools: ALL, maxCalls: CAP })).toBe(plain);
  });

  it("kept or left out as one: a budget that holds the answer's text but not its replay shows neither (nor anything older)", () => {
    const entries = [user("北京今天天气？"), ack, answer([round("a1")]), user("那明天呢？")];
    const newest = minimalTokens(entries[3]!);
    // Room for every text, the older question's included, but not for the answer's replay: neither the answer nor
    // anything older is shown (were the replay not counted with it, all four would be).
    const texts = newest + estimateTokens("今天晴。") + estimateTokens("我查一下。") + estimateTokens("北京今天天气？");
    const plan = new ContextPlan(entries, texts + 1);
    plan.keepOlder();
    expect(plan.shownAt()).toEqual([3]);
    const whole = new ContextPlan(entries, newest + minimalTokens(entries[2]!) + minimalTokens(entries[1]!) + minimalTokens(entries[0]!));
    whole.keepOlder();
    expect(whole.shownAt()).toEqual([0, 1, 2, 3]);
  });
});

describe("ask_agent in the replay (errands B11)", () => {
  const facts = (asked?: AskedFacts | null) => ({ messageId: "4711", day: DAY, webSources: sources(["news1.example.com"]), webCites: [], ...(asked === undefined ? {} : { asked }) });
  const ask = (round = 1, input: unknown = {}): ToolTrace => ({ name: ASK_AGENT, round, outcome: "ok", input });
  const long = (c: string, n: number) => c.repeat(n);

  it("keeps the real empty input of an ask beside a search in the same round", () => {
    const stored = storedToolCalls([web("北京 天气", [1]), ask()], null);
    expect(stored).toEqual([
      { name: SEARCH_WEB, round: 1, outcome: "ok", bindings: {}, input: { query: "北京 天气" }, pages: [1] },
      { name: ASK_AGENT, round: 1, outcome: "ok", bindings: {}, input: {} },
    ]);
    expect(toolCallsOf(stored)).toEqual(stored);
    const rounds = replayOf(stored, facts({ to: "lin.lin_bot", status: "open" }), ALL)!;
    expect(rounds.length).toBe(1);
    expect(rounds[0]!.calls.map((c) => [c.name, c.input])).toEqual([
      [SEARCH_WEB, { query: "北京 天气" }],
      [ASK_AGENT, {}],
    ]);
    expect(rounds[0]!.results[1]!.output).toEqual({ to: "lin.lin_bot", status: "open", date: DAY });
  });

  it("one ask a reply, counted apart from the step-1 caps: ten searches and an ask are kept; two asks are not", () => {
    const ten = Array.from({ length: 10 }, (_, i) => (i < 3 ? web(`q${i}`, [i + 1]) : refused(WEB_WORDS.WEB_QUERY_PRIVATE, SEARCH_WEB, 1 + Math.floor(i / 4))));
    expect(storedToolCalls([...ten, ask(4)], null)).toHaveLength(11);
    expect(replayOf(storedToolCalls([...ten, ask(4)], null), facts({ to: "a", status: "open" }), ALL)).not.toBeNull();
    expect(storedToolCalls([ask(1), ask(2)], null)).toBeNull();
    expect(toolCallsOf([{ name: ASK_AGENT, round: 1, outcome: "ok", input: {} }, { name: ASK_AGENT, round: 2, outcome: "ok", input: {} }])).toBeNull();
    // An input kept by hand is no stored ask.
    expect(toolCallsOf([{ name: ASK_AGENT, round: 1, outcome: "ok", input: { query: "x" } }])).toBeNull();
  });

  it("the thread's latest call (the context says which): under the material sentence, at most 3 reports, each at most 200 weight; otherwise {to, status, date}; both within their bounds", () => {
    const stored = storedToolCalls([ask()], null);
    const reports = [1, 2, 3, 4].map((n) => ({ kind: n === 1 ? "final" : "late", text: `${n}${long("周六下午三点以后可以，", 60)}` }));
    const real = replayOf(stored, facts({ to: long("h", 200), status: "done", reports }), ALL)![0]!.results[0]!.output as Record<string, any>;
    expect(Object.keys(real)).toEqual(["about", "to", "status", "date", "reports"]);
    expect(real.about).toBe(TOOL_MATERIAL);
    // The newest three, oldest first.
    expect(real.reports.map((r: { text: string }) => r.text[0])).toEqual(["2", "3", "4"]);
    expect(real.reports.map((r: { kind: string }) => r.kind)).toEqual(["late", "late", "late"]);
    for (const r of real.reports) expect(weight(JSON.stringify(r.text))).toBeLessThanOrEqual(ASK_REPORT_MAX_WEIGHT);
    expect(ASK_REPORT_MAX_WEIGHT).toBe(200);
    expect(weight(JSON.stringify(real))).toBeLessThanOrEqual(ASK_REAL_RESULT_MAX_WEIGHT);
    // The worst case by construction: every field at its cut.
    const worst = replayOf(stored, facts({ to: long("\"", 200), status: long("\"", 200), reports: [1, 2, 3].map(() => ({ kind: long("\"", 50), text: long("\"", 500) })) }), ALL)![0]!.results[0]!.output;
    expect(weight(JSON.stringify(worst))).toBeLessThanOrEqual(ASK_REAL_RESULT_MAX_WEIGHT);
    const worstPlain = replayOf(stored, facts({ to: long("\"", 200), status: long("\"", 200) }), ALL)![0]!.results[0]!.output;
    expect(weight(JSON.stringify(worstPlain))).toBeLessThanOrEqual(RESULT_MAX_WEIGHT);
    const plain = replayOf(stored, facts({ to: long("h", 200), status: "done" }), ALL)![0]!.results[0]!.output;
    expect(Object.keys(plain as object)).toEqual(["to", "status", "date"]);
    expect(weight(JSON.stringify(plain))).toBeLessThanOrEqual(RESULT_MAX_WEIGHT);
  });

  it("a call that made no errand: its status alone; one with nothing known of it: not_started; a refused ask: no input, its sentence", () => {
    const stored = storedToolCalls([ask()], null);
    expect(replayOf(stored, facts({ to: null, status: "not_named" }), ALL)![0]!.results[0]!.output).toEqual({ status: "not_named", date: DAY });
    expect(replayOf(stored, facts(), ALL)![0]!.results[0]!.output).toEqual({ status: "not_started", date: DAY });
    const refusedAsk = storedToolCalls([refused(UNUSABLE, ASK_AGENT)], null);
    expect(refusedAsk).toEqual([{ name: ASK_AGENT, round: 1, outcome: "refused", error: UNUSABLE }]);
    expect(replayOf(refusedAsk, facts(), ALL)).toBeNull();
  });

  it("keeps the search when the current tools leave out the ask in the same round", () => {
    const stored = storedToolCalls([web("北京 天气", [1]), ask()], null);
    const tools = new Map(ALL);
    tools.delete(ASK_AGENT);
    expect(replayOf(stored, facts(), tools)?.flatMap((r) => r.calls.map((c) => c.name))).toEqual([SEARCH_WEB]);
  });

  it("keeps the same paired rounds with and without excerpts and no fabricated refusal input", () => {
    const trace: ToolTrace[] = [
      web("北京 天气", [1, 2, 3, 4], 1, EXCERPTS),
      { name: CURRENT_TIME, round: 1, outcome: "ok", input: {} },
      { name: SEARCH_MESSAGES, round: 2, outcome: "ok", input: { query: "周末 安排", from: "主人" }, found: 7 },
      refused(WEB_WORDS.WEB_NO_MONEY, SEARCH_WEB, 3),
    ];
    const stored = storedToolCalls(trace, null);
    const f = { messageId: "4711", day: DAY, webSources: sources(["news1.example.com", "news2.example.com", "news3.example.com", "news4.example.com"]), webCites: [{ at: 1, n: 3 }] };
    const plain = replayOf(stored, f, ALL)!;
    const recent = replayOf(stored, f, ALL, CAP, true)!;
    expect(plain.map((r) => r.calls.length)).toEqual([2, 1]);
    expect(isDeepStrictEqual(plain.map((r) => r.calls), recent.map((r) => r.calls))).toBe(true);
    for (const r of [...plain, ...recent]) expect(r.results.map((p) => p.id)).toEqual(r.calls.map((p) => p.id));
  });
});

describe("card history", () => {
  const input = { question: "Q", options: ["A", "B"] };
  const offered = new Map([choiceSpec, pollSpec, clockSpec].map(t => [t.name, t.parameters]));
  const facts = { day: DAY, messageId: "one", webSources: null, webCites: null };
  const trace = { name: choiceSpec.name, round: 2, outcome: "ok", input, terminal: true } as const;
  const card = { seq: 2, ...input };

  it("requires a visible matching post, a complete record and the current schema without taking a clock slot", () => {
    const saved = storedToolCalls([{ name: CURRENT_TIME, round: 1, outcome: "ok", input: {} }, trace], null, 1);
    expect(toolCallsOf(saved)).toEqual([{ name: CURRENT_TIME, round: 1, outcome: "ok", input: {}, bindings: {} }, { ...trace, bindings: {} }]);
    for (const [seen, tools] of [[facts, offered], [{ ...facts, card: { ...card, question: "else" } }, offered],
      [{ ...facts, card }, ALL], [{ ...facts, card }, new Map([...offered, [trace.name, { type: "object", properties: { other: { type: "string" } }, required: ["other"] }]])]] as const) {
      const entry = withReplay({ role: "assistant", text: "words" }, saved, seen, { tools, maxCalls: 1 });
      expect(entry.replay?.flatMap(r => r.calls.map(c => c.name))).toEqual([CURRENT_TIME]);
      expect(entry.receipt).toBeUndefined();
    }
    expect(replayOf(saved, { ...facts, card }, offered, 1)?.map(r => r.calls[0]?.name)).toEqual([CURRENT_TIME, trace.name]);
    expect(replayOf(saved, { ...facts, card }, offered, 0)).toBeNull();
    expect(replayOf([trace], { ...facts, card }, offered)).toBeNull();
    expect(toolCallsOf([trace, trace])).toBeNull();
    for (const bad of [{ ...input, extra: "hidden" }, { ...input, options: ["A", "Ａ"] }, { ...input, options: ["A", "〔m1〕"] }]) {
      expect(toolCallsOf([{ ...trace, input: bad, bindings: {} }])).toBeNull();
    }
  });

  it("checks option references and keeps an explicit closing time byte for byte without inventing a default", () => {
    const refs = new RunRefs();
    refs.file("one", { conversationId: "1", seq: 1 });
    const changed = new RunRefs();
    changed.file("two", { conversationId: "1", seq: 1 });
    for (const when of [{}, { closes_at: "2026-11-23T9:05" }]) {
      const poll = { ...input, mode: "signup" as const, options: ["A", "f1"], ...when };
      const post = { ...facts, card: { ...card, ...poll, ...("closes_at" in when ? { closesAt: "2026-11-23T09:05:00Z" } : {}) } };
      const stored = storedToolCalls([{ ...trace, name: pollSpec.name, input: poll }], refs);
      expect(replayOf(stored, { ...post, refs }, offered)?.[0]?.calls[0]?.input).toEqual(poll);
      expect(replayOf(stored, { ...post, refs: changed }, offered)).toBeNull();
      if ("closes_at" in when) for (const closesAt of ["2026-11-23T09:06:00Z", "2026-11-26T09:05:00Z"]) {
        expect(replayOf(stored, { ...post, refs, card: { ...post.card, closesAt } }, offered)).toBeNull();
      }
    }
  });

  it("keeps the full dated fact when the budget drops the assistant and shortens it only alongside the actual call", () => {
    const reply = withReplay({ role: "assistant", text: "words" }, storedToolCalls([trace], null), { ...facts, card }, { tools: offered, maxCalls: CAP });
    const user = { role: "user", text: "next" } as const;
    const fact = { role: "user", text: "full dated fact", cardFact: { seq: 2, brief: "dated state" } } as const;
    const show = (room: number) => {
      const plan = new ContextPlan([user, reply, fact, user], room);
      plan.keepOlder();
      return plan.build().messages.flatMap(m => m.parts.map(partText));
    };
    expect(show(minimalTokens(fact) + minimalTokens(user))).toEqual([fact.text, user.text]);
    expect(show(5000).slice(-2)).toEqual([fact.cardFact.brief, user.text]);
  });

  it("reserves the dated status across a gap and retains the full fact alone when the exchange no longer fits", () => {
    const reply = withReplay({ role: "assistant", text: "words" }, storedToolCalls([trace], null), { ...facts, card }, { tools: offered, maxCalls: CAP });
    const user = { role: "user", text: "next" } as const;
    const fact = { role: "user", text: "Q A B closed", created: true, cardFact: { seq: 2, brief: "closed" } } as const;
    const entries = [user, reply, fact, { ...user, text: "字".repeat(1000) }, user];
    const cost = [user, reply, fact, user].reduce((n, e) => n + minimalTokens(e), 0);
    const plan = new ContextPlan(entries, cost, 1, { window: 5000, units: [[4], [0, 1]] });
    plan.keepOlder();
    expect(plan.shownAt()).toEqual([0, 1, 2, 4]);
    expect(plan.floorKept()).toBe(true);
    expect(plan.build().messages.at(-1)?.parts[0]).toEqual({ type: "text", text: fact.cardFact.brief, whenLowered: fact.text });
    const tight = plan.withLessRoom(entries, cost - 1);
    expect(tight.floorKept()).toBe(false);
    expect(tight.build().messages.flatMap(m => m.parts.map(partText))).toEqual([fact.text, user.text]);
  });
});
