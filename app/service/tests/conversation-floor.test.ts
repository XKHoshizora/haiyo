import { expect, it } from "vitest";
import { ContextPlan, minimalTokens, type ContextEntry } from "../src/agents/runtime/context.ts";
import { withHistory, systemTokens } from "../src/agents/runtime/prompt.ts";

const entry = (role: ContextEntry["role"]): ContextEntry => ({ role, text: "字".repeat(20) });
const pair = () => [entry("user"), entry("assistant")];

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
