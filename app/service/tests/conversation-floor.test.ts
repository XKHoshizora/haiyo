import { Readable } from "node:stream";
import { expect, it } from "vitest";
import { buildContext, historySystem, loadContext, measureHistory, type PairSummary } from "../src/agents/context.ts";
import type { Queryable } from "../src/db.ts";
import { estimateTokens } from "../src/metering/tokens.ts";
import { ContextPlan, minimalTokens, type ContextEntry } from "../src/agents/runtime/context.ts";
import { FROM_BEFORE, withHistory, systemTokens } from "../src/agents/runtime/prompt.ts";

const entry = (role: ContextEntry["role"]): ContextEntry => ({ role, text: "字".repeat(20) });
const pair = () => [entry("user"), entry("assistant")];

// Use the real two halves of planning. Only the table reads are scripted. No gateway (and no comparison
// of whole prompts on a failing assertion): check exactly which places reached the request and how much they cost.
async function preview(window: number, summary: PairSummary = { stored: null, shown: null }) {
  const system = { text: "一", rest: "一", passage: "" };
  const rows = Array.from({ length: 13 }, (_, i) => ({
    seq: String(i + 1), sender_id: i % 2 === 0 ? "o" : "a", placed: true, answers: null, attachments: [], own_files: null,
    text: "字".repeat(i < 8 ? 500 : 20), reply_to: null, proposal_persona: null, run_id: null,
  })).reverse();
  const q = { query: async (sql: string, args: unknown[]) => {
    if (sql.includes("as joined")) return { rows: [{ joined: "0", topic: "0" }] };
    if (sql.includes("as unread")) return { rows: rows.filter((r) => Number(r.seq) > Number(args[2])) };
    if (sql.includes("count(*)::int")) return { rows: [{ n: Number(args[3]) - Number(args[2]) }] };
    throw new Error("unexpected query");
  } } as unknown as Queryable;
  const model = { contextTokens: window, call: { maxOutputTokens: 500 }, vision: false } as Parameters<typeof loadContext>[2];
  const loaded = await loadContext(q, {
    agentId: "a", ownerId: "o", conversationId: "c", coversSeq: 13, group: null, summary, search: true, planRatio: 1,
  }, model, () => system);
  const built = await buildContext({} as never, loaded, { vision: false, pdf: false }, {} as never);
  return { loaded, built, system };
}

it("the incident preview leaves out four exchanges and both forms of the new plan carry the gist", async () => {
  const { loaded, built } = await preview(1000);
  expect(loaded.leftOut).toEqual({ to: 8, messages: 8 });
  expect(built.system.text.includes("没有展示")).toBe(true);
  expect(built.stamps.map((s) => loaded.places[s.at])).toEqual([9, 10, 11, 12, 13]);
  const next = await preview(1000, { stored: { fromSeq: 1, uptoSeq: 8, items: null }, shown: { people: {}, sections: {} } });
  expect(next.loaded.leftOut).toBeNull();
  expect(next.built.floorKept).toBe(true);
  expect(next.built.stamps.map((s) => next.loaded.places[s.at])).toEqual([9, 10, 11, 12, 13]);
  expect(next.built.system.text.includes("search_messages")).toBe(true);
  const plain = historySystem(next.loaded.history!, next.system, false);
  expect(plain.text.includes("摘要") && !plain.text.includes("search_messages") && !plain.text.includes("没有展示")).toBe(true);
  expect(next.built.inputTokensEstimate).toBe(systemTokens(next.built.system) + 100);
});

it("the ordinary preview and the request both return the original system by identity", async () => {
  const { loaded, built, system } = await preview(16000);
  expect(loaded.system === system && built.system === system).toBe(true);
  expect(loaded.leftOut).toBeNull();
  expect(built.stamps.length).toBe(13);
});

it("when the disclosure displaces a file both prompts describe the messages that actually came back", async () => {
  const { loaded, system } = await preview(16000);
  // Give the newest file enough room only without the line. Re-offering it beside the line loses
  // the file, which lets every older entry back in. Removing the line must not start the cycle again.
  const file = { id: "1", image: false, name: "a" };
  const entries = [...pair(), { ...entry("user"), attachment: file, source: { seq: 3, senderId: "o" } }];
  loaded.entries = entries;
  loaded.places = [1, 2, 3];
  const h = loaded.history!;
  h.floor.units = [[2]];
  h.ordinary = [0, 1, 2];
  const bytes = Buffer.from("字".repeat(200));
  loaded.attachments.set("3:1", { blobKey: "1", size: bytes.length, inline: false, mime: "text/plain" } as never);
  const blobs = { get: async () => Readable.from([bytes]) };
  loaded.budget = minimalTokens(entries[2]!) + 205;
  const built = await buildContext(blobs as never, loaded, { vision: false, pdf: false }, {} as never);
  expect(built.stamps.map((s) => s.at)).toEqual([0, 1, 2]);
  expect(built.system === system).toBe(true);
  expect(historySystem(h, system, false) === system).toBe(true);
  expect(built.inputTokensEstimate).toBe(systemTokens(system) + entries.reduce((n, e) => n + minimalTokens(e), 0));
});

it("a newest album that barely fits cannot clear a real gap from either prompt", async () => {
  const { loaded, system } = await preview(16000);
  const h = loaded.history!;
  const file = { id: "1", image: true, name: "a" };
  const entries = [...pair(), { ...entry("user"), attachments: [file, { ...file, id: "2" }] }];
  h.ordinary = [0, 1, 2];
  h.floor.units = [[2]];
  const room = minimalTokens(entries[2]!) + 1;
  const measured = measureHistory(h, entries, 1, (s) => room + systemTokens(system) - systemTokens(s));
  expect(measured.system.text.includes("没有展示")).toBe(true);
  expect(historySystem(h, system, false).text.includes("没有展示")).toBe(true);
  expect(measured.budget).toBeLessThan(minimalTokens(entries[2]!));
});

it("keeps two whole answers and the lines they answered before a file may take the rest", () => {
  const file = { id: "1", image: false, name: "a" };
  const entries = [...pair(), entry("user"), ...pair(), ...pair(), { ...entry("user"), attachment: file }];
  const floor = { window: 1000, units: [[7], [5, 6], [2, 3, 4]] };
  const cost = entries.slice(2).reduce((n, e) => n + minimalTokens(e), 0);
  const plan = new ContextPlan(entries, cost + 10, 1, floor);
  expect(plan.offer(0, { type: "text", text: "字".repeat(35), chars: 35 })).toBe(false);
  plan.keepOlder();
  expect(plan.shownAt()).toEqual([2, 3, 4, 5, 6, 7]);
  expect(plan.floorKept()).toBe(true);
  expect(plan.build().messages).toHaveLength(5);
});

it("the system's own last line, which is in no exchange, is set aside before any of them: whole, and the request no longer than its budget", () => {
  const word: ContextEntry = { role: "user", text: `〔m1 系统〕${"时".repeat(20)}`, attachments: [], created: true };
  const entries = [...pair(), ...pair(), word];
  const said = entries.slice(0, 4).reduce((n, e) => n + minimalTokens(e), 0);
  for (const spare of [0, 5, 100]) {
    const plan = new ContextPlan(entries, said + spare, 1, { window: 4 * said, units: [[2, 3], [0, 1]] });
    plan.keepOlder();
    const { messages, tokens } = plan.build();
    expect(messages.at(-1)!.parts.at(-1)).toEqual({ type: "text", text: word.text });
    expect(tokens).toBeLessThanOrEqual(said + spare);
    expect(plan.shownAt()).toEqual(spare === 100 ? [0, 1, 2, 3, 4] : [2, 3, 4]);
  }
  // Somebody's line that finds no room beside what is set aside is left out, not sent as the mark of a cut alone.
  const full = new ContextPlan([entry("user"), entry("user")], minimalTokens(entry("user")), 1, { window: 1000, units: [[0]] });
  full.keepOlder();
  expect(full.build().tokens).toBe(minimalTokens(entry("user")));
});

it("a PDF is taken only where the line that would stand in its place fits too, and a recording gives none of its name's room away", () => {
  const name = `${"名".repeat(100)}.pdf`;
  const entries = [{ ...entry("user"), attachment: { id: "1", image: false, name } }];
  const takes = (spare: number) => {
    const plan = new ContextPlan(entries, minimalTokens(entries[0]!) + spare);
    if (!plan.offer(0, { type: "pdf", data: new Uint8Array(10) })) return null;
    const part = plan.build().messages[0]!.parts.at(-1)!;
    return part.type === "file" ? part.instead! : "";
  };
  const line = takes(1000)!;
  expect(line.length).toBeGreaterThan(name.length);
  const more = estimateTokens(line) - (minimalTokens(entries[0]!) - minimalTokens(entry("user")));
  expect([takes(more), more > 0 ? takes(more - 1) : null]).toEqual([line, null]);
  // The recording costs less than its name, which is sent in its place where the vendor refuses it: nothing older takes what that saves.
  const heard = [...pair(), { ...entry("user"), attachment: { id: "1", image: false, name, audio: true as const } }];
  const plan = new ContextPlan(heard, minimalTokens(heard[2]!) + minimalTokens(heard[1]!) + minimalTokens(heard[0]!) - 1);
  expect(plan.offer(0, { type: "audio", mime: "audio/wav", data: new Uint8Array(10), windowTokens: 1, billableTokens: 1 })).toBe(true);
  plan.keepOlder();
  expect(plan.shownAt()).toEqual([2]);
});
it("counts a replay with its answer before the file takes room and sends the facts beside it", () => {
  const answer = entry("assistant");
  const call = { type: "tool-call" as const, name: "search_messages", id: "1", input: {} };
  answer.replay = [{ calls: [call], results: [{ type: "tool-result", name: call.name, id: call.id, output: {} }] }];
  const entries = [entry("user"), answer, entry("user")];
  const cost = entries.reduce((n, e) => n + minimalTokens(e), 0);
  const plan = new ContextPlan(entries, cost, 1, { window: 2 * cost, units: [[2], [0, 1]] });
  plan.keepOlder();
  expect(plan.build().messages.map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant", "user"]);
  expect(plan.floorKept()).toBe(true);
});

it("gives the asker priority over intervening group lines and drops the oldest unit first at half the window", () => {
  const entries = [...pair(), ...pair(), entry("user"), entry("user")];
  const floor = { window: 120, units: [[5], [2, 3], [0, 1]] };
  const plan = new ContextPlan(entries, 80, 1, floor);
  plan.keepOlder();
  expect(plan.shownAt()).toEqual([2, 3, 4, 5]);
  expect(plan.floorKept()).toBe(false);
  const tight = new ContextPlan(entries, 60, 1, floor);
  tight.keepOlder();
  expect(tight.shownAt()).toEqual([2, 3, 5]);
});

it("outside the half window the answer pays for both calls before intervening talk can take either place", () => {
  const entries = [entry("user"), entry("user"), ...pair(), entry("user")];
  const plan = new ContextPlan(entries, 80, 1, { window: 100, units: [[4], [0, 2, 3]] });
  plan.keepOlder();
  expect(plan.shownAt()).toEqual([0, 2, 3, 4]);
  expect(plan.floorKept()).toBe(true);
});

it("drops a whole exchange when only its last question line and answer would fit", () => {
  const entries = [entry("user"), ...pair(), ...pair(), entry("user")];
  const plan = new ContextPlan(entries, 100, 1, { window: 300, units: [[5], [3, 4], [0, 1, 2]] });
  plan.keepOlder();
  expect(plan.shownAt()).toEqual([3, 4, 5]);
  expect(plan.floorKept()).toBe(false);
});

it("beside a summary says what a summary leaves out and to look it up first; with a gap alone there is no summary to speak of", () => {
  const system = { text: "一", rest: "一", passage: "" };
  const LOOK_FIRST = "摘要只记了大概：问到日期、数字、名字或当初怎么说的，而摘要里没写全，先用 search_messages 查一下再答。";
  const summary = { people: {}, sections: {} };
  expect(withHistory(system, summary, false, true).text).toContain(`前面的对话有一部分整理成了摘要。${LOOK_FIRST}`);
  expect(withHistory(system, summary, true, true).text).toContain(LOOK_FIRST);
  expect(withHistory(system, summary, false, false).text).not.toContain("先用");
  expect(withHistory(system, null, true, true).text).toBe(`一\n\n有些较早的消息没有展示。需要原话时，可以用 search_messages 查聊天记录。${FROM_BEFORE}`);
});

it("wherever a part is not shown and can be searched, says that names, nicknames and jokes asked about are probably from there: look first", () => {
  const system = { text: "一", rest: "一", passage: "" };
  const summary = { people: {}, sections: {} };
  expect(FROM_BEFORE).toBe("对方问起的名字、外号或玩笑，多半出自没有展示的那些话，先查再答。");
  const says = (...how: [typeof summary | null, boolean, boolean]) => withHistory(system, ...how).text.split(FROM_BEFORE).length - 1;
  expect([says(summary, false, true), says(summary, true, true), says(null, true, true)]).toEqual([1, 1, 1]);
  // Never without the tool, nor where everything is shown.
  expect([says(summary, true, false), says(null, true, false), says(null, false, true)]).toEqual([0, 0, 0]);
});

it("does not change a plan that fits and only suggests a lookup when the call can make one", () => {
  const system = { text: "一", rest: "一", passage: "" };
  expect(withHistory(system, null, false, true)).toBe(system);
  const plain = withHistory(system, null, true, false);
  const tools = withHistory(system, null, true, true);
  expect(plain.text.includes("没有展示")).toBe(true);
  expect(plain.text.includes("search_messages")).toBe(false);
  expect(tools.text.includes("search_messages")).toBe(true);
  expect(systemTokens(tools)).toBeGreaterThan(systemTokens(plain));
  expect(tools.text === tools.rest).toBe(true);
  const entries = [...pair(), ...pair(), entry("user")];
  const was = new ContextPlan(entries, 500);
  const now = new ContextPlan(entries, 500, 1, { window: 1000, units: [[4], [2, 3], [0, 1]] });
  was.keepOlder();
  now.keepOlder();
  expect(JSON.stringify(now.build()) === JSON.stringify(was.build())).toBe(true);
});
