import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { buildContext, fileKey, type LoadedContext } from "../src/agents/context.ts";
import { ownerTurn } from "../src/agents/port-impl.ts";
import { CALL_ATTACHMENT_MAX_BYTES } from "../src/agents/runtime/context.ts";
import type { Protocol } from "../src/config.ts";
import { memo, wave } from "./helpers/audio.ts";

const state = {
  lane: "own", triggered_by: "human", caller_id: "owner", call_seqs: ["1"], greets: false, confirms: false,
  told: false, group_turn: false, errand_id: null,
} as const;

async function plan(allowed: boolean, protocol: Protocol, mime: string, data: Buffer, size = data.length, budget = 20000) {
  let reads = 0;
  const loaded = {
    system: { text: "", rest: "", passage: "" }, budget, planRatio: 1, places: [1], recorded: [1],
    audioSeqs: allowed ? [1] : [],
    entries: [{ role: "user", text: "", source: { seq: 1, senderId: "owner" }, attachments: [{ id: "a", name: "a.bin", image: false, audio: true }] }],
    attachments: new Map([[fileKey(1, "a"), { mime, inline: false, size, blobKey: "a" }]]),
  } as unknown as LoadedContext;
  const built = await buildContext({ get: async () => { reads++; return Readable.from([data]); } } as never,
    loaded, { vision: false, pdf: false, audioIn: true, call: { protocol } }, {} as never);
  const parts = built.messages[0]!.parts;
  const item = built.coverage[0]!.items[0]!;
  return {
    reads, reason: item.state === "omitted" ? item.reason : null,
    label: parts.length === 1 && parts[0]?.type === "text" && parts[0].text.includes("a.bin") && parts[0].text.includes("仅收到文件名"),
    tokens: parts.flatMap((p) => p.type === "audio" ? [p.windowTokens, p.billableTokens] : []),
  };
}

describe("who can send audio to the model", () => {
  it.each([
    ["a group", "group", {}],
    ["a group of Agents", "group", { group_turn: true, triggered_by: "agent" }],
    ["a friend chat", "social", { caller_id: null, triggered_by: "agent" }],
    ["an errand in the owner's conversation", "own", { errand_id: "e" }],
    ["a visitor's chat", "social", { lane: "others", caller_id: "visitor" }],
  ] as const)("%s gets only the file name even when the model can hear", async (_kind, place, changes) => {
    const allowed = ownerTurn(true, place, "owner", { ...state, call_seqs: ["1"], ...changes });
    expect(await plan(allowed, "gemini", "audio/wav", wave(1))).toMatchObject({ reads: 0, label: true, tokens: [] });
  });

  it("room uses window seconds and the hold uses billed seconds even for an old M4A", async () => {
    const b = memo(900);
    expect((await plan(true, "openai_responses", "audio/x-m4a", b, b.length, 9000)).tokens).toEqual([9000, 18000]);
    expect((await plan(true, "openai_responses", "audio/mp4", b, b.length, 8999)).reason).toBe("budget");
    expect((await plan(true, "gemini", "audio/mp4", b, b.length, 30000)).tokens).toEqual([28800, 28800]);
  });

  it("an M4A without a timed audio track stays a file name and gives the sender the format reason", async () => {
    for (const b of [memo(900, 0, []), memo(900, 0, ["vide"]), memo(0)]) {
      expect(await plan(true, "gemini", "audio/mp4", b, b.length, 30000)).toMatchObject({ reason: "audio_format", label: true, tokens: [] });
    }
  });

  it("the shared byte ceiling is checked before reading and the Responses clip limit is inclusive", async () => {
    expect(await plan(true, "gemini", "audio/wav", wave(1), CALL_ATTACHMENT_MAX_BYTES + 1)).toMatchObject({ reads: 0, reason: "audio_size" });
    expect((await plan(true, "openai_responses", "audio/mp4", memo(1200))).tokens).toEqual([12000, 24000]);
    expect((await plan(true, "openai_responses", "audio/mp4", memo(1201))).reason).toBe("audio_length");
    expect((await plan(true, "openai_chat", "audio/ogg", wave(1))).reason).toBe("audio_format");
    expect((await plan(true, "gemini", "audio/webm", wave(1))).reason).toBe("audio_format");
  });
});
