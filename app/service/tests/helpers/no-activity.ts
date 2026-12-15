import { expect } from "vitest";

/** Check what was actually offered and what went to the model. Checking a tool's refusal alone would miss a
 * private passage loaded by the plan, especially an opening or report that also runs in an own conversation. */
export function noActivity(call: { tools?: readonly { name: string }[]; system: string; messages: unknown }) {
  expect(call.tools?.some((t) => t.name === "my_activity") ?? false).toBe(false);
  expect(call.system.includes("最近做了什么")).toBe(false);
  expect(JSON.stringify(call.messages).includes("最近做了什么")).toBe(false);
}
