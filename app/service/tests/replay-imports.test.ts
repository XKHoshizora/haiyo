// The search tool first: it starts the chain search.ts → agents/context.ts → agents/replay.ts that once closed a cycle.
import { SEARCH_MESSAGES } from "../src/agents/tools/search.ts";
import { describe, expect, it } from "vitest";
import { REFUSAL_SENTENCES, REPLAY_TOOLS, storedToolCalls } from "../src/agents/replay.ts";
import { OVER_CAP, UNUSABLE } from "../src/agents/runtime/loop.ts";
import type { ToolTrace } from "../src/agents/runtime/port.ts";
import { ASK_AGENT } from "../src/agents/tools/ask.ts";
import { QUERY_TOO_SHORT, SEARCH_TIMEOUT } from "../src/agents/tools/search-words.ts";
import { SEARCH_WEB } from "../src/agents/tools/web/tool.ts";

/**
 * agents/replay.ts builds its tables as it loads (review M3, fix round 1): the tools' names and sentences it reads live in
 * leaf modules (tools/search-words.ts, tools/web/words.ts), so however the service's modules are first loaded — here the
 * search tool first, the order that left `search_messages` unset when replay.ts still imported tools/search.ts — every
 * name and sentence is there.
 */
describe("replay.ts's tables, whatever is loaded first", () => {
  it("name every step-1 tool and hold every refusal sentence: nothing an import cycle left unset", () => {
    // Errands B11 (v2 §3.5): `ask_agent` joins the tools whose calls return. It counts against none of the step-1 caps (one a reply);
    // its name comes from tools/ask.ts, a leaf (types and runtime/loop.ts only). A refused call of it (no errands built, its cap, a
    // repeat) keeps `UNUSABLE` and no argument. Nothing can turn the refusal into a call in a later request.
    // An Agent can hand over a file (design 2026-12-10): `send_file` joins them too, so a reply that wrote a file keeps the replay of
    // its other calls; its name comes from tools/send-file-words.ts, a leaf (it imports nothing).
    expect(REPLAY_TOOLS).toEqual([SEARCH_WEB, SEARCH_MESSAGES, "current_time", ASK_AGENT, "send_file", "my_activity", "app_guide", "generate_image", "offer_choices", "start_poll"]);
    expect(ASK_AGENT).toBe("ask_agent");
    expect(REPLAY_TOOLS.every((name) => typeof name === "string")).toBe(true);
    expect([...REFUSAL_SENTENCES].every((s) => typeof s === "string" && s !== "")).toBe(true);
    expect([REFUSAL_SENTENCES.has(SEARCH_TIMEOUT), REFUSAL_SENTENCES.has(QUERY_TOO_SHORT), REFUSAL_SENTENCES.has(UNUSABLE)]).toEqual([true, true, true]);
    const refusedAsk = storedToolCalls([{ name: ASK_AGENT, round: 1, outcome: "refused", said: OVER_CAP } as ToolTrace], null, 10);
    expect(refusedAsk).toEqual([{ name: ASK_AGENT, round: 1, outcome: "refused", error: UNUSABLE }]);
  });
});
