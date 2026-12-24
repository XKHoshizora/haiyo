import { expect } from "vitest";
import { RECENT_HEADING } from "../../src/agents/activity.ts";
import { SELF_CANARY } from "./planted-self.ts";

/** Check what was actually offered and what went to the model. Checking a tool's refusal alone would miss a
 * private passage loaded by the plan, especially an opening or report that also runs in an own conversation. */
export function noActivity(call: { tools?: readonly { name: string }[]; system: string; messages: unknown }) {
  expect(call.tools?.some((t) => t.name === "my_activity") ?? false).toBe(false);
  expect(call.system.includes(RECENT_HEADING)).toBe(false);
  expect(JSON.stringify(call.messages).includes(RECENT_HEADING)).toBe(false);
  // Nor what the Agent wrote about itself (a file with `plantedSelf` gives every Agent a sentence to look for).
  expect(JSON.stringify([call.system, call.messages]).includes(SELF_CANARY)).toBe(false);
}
