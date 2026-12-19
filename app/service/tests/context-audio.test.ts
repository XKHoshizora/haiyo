import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { buildContext, fileKey, type LoadedContext } from "../src/agents/context.ts";
import { ownerTurn } from "../src/agents/port-impl.ts";
import { CALL_ATTACHMENT_MAX_BYTES, ContextPlan, minimalTokens, type ContextEntry } from "../src/agents/runtime/context.ts";
import type { Protocol } from "../src/config.ts";
import { estimateTokens } from "../src/metering/tokens.ts";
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
    ["sent", "（你在收到它的那一轮听过这段录音；音频只随那一轮发送，这里只留文件名）"],
    ["omitted", "（本轮仅收到文件名，未收到音频内容）"],
    ["unknown", "（本轮未附上这段录音）"],
  ] as const)("the plan reserves the exact label of an earlier recording whose delivery is %s", (audioHistory, suffix) => {
    const file = { id: "a", name: "a.wav", image: false, audio: true as const, audioHistory };
    const earlier: ContextEntry = { role: "user", text: "", attachments: [file] };
    const entries: ContextEntry[] = [earlier, { role: "assistant", text: "1" }, { role: "user", text: "2" }];
    // In a tight window even one token matters. The line must fit whole with its fact,
    // or fall out of history. The hold counts the same line at its UTF-8 bytes.
    const label = `[文件：a.wav]${suffix}`;
    const ratio = 1.5;
    const room = estimateTokens(label, ratio);
    expect(minimalTokens(earlier, ratio)).toBe(room);
    const budget = room + estimateTokens("1", ratio) + estimateTokens("2", ratio);
    const plan = new ContextPlan(entries, budget, ratio);
    plan.keepOlder();
    const part = plan.build().messages[0]!.parts[0]!;
    expect(part.type === "text" && part.text === label).toBe(true);
    const tight = new ContextPlan(entries, budget - 1, ratio);
    tight.keepOlder();
    expect(tight.attachments(true).length).toBe(0);
  });

  it.each([
    ["an errand", { errand_id: "e" }],
    ["a greeting", { greets: true }],
    ["a reply nobody asked for", { lane: "proactive", caller_id: null, triggered_by: "agent" }],
  ] as const)("in the owner's conversation %s gets only the file name even when the model can hear", async (_kind, changes) => {
    const allowed = ownerTurn(true, "own", "owner", { ...state, call_seqs: ["1"], ...changes });
    expect(await plan(allowed, "gemini", "audio/wav", wave(1))).toMatchObject({ reads: 0, label: true, tokens: [] });
  });

  it("where other people are, a recording of the current turn goes whoever sent it, and an older one stays its name unread", async () => {
    const clip = (id: string) => ({ id, name: `${id}.wav`, image: false, audio: true as const });
    const loaded = {
      system: { text: "", rest: "", passage: "" }, budget: 20000, planRatio: 1, places: [1, 2, 3], recorded: [3], audioSeqs: "turn",
      entries: [
        { role: "user", text: "", source: { seq: 1, senderId: "mia" }, attachments: [clip("a")] },
        { role: "assistant", text: "ok" },
        { role: "user", text: "", source: { seq: 3, senderId: "ned" }, attachments: [clip("b")] },
      ],
      attachments: new Map([1, 3].map((seq, i) => [fileKey(seq, i ? "b" : "a"), { mime: "audio/wav", inline: false, size: wave(1).length, blobKey: i ? "b" : "a" }])),
    } as unknown as LoadedContext;
    const read: string[] = [];
    const built = await buildContext({ get: async (key: string) => { read.push(key); return Readable.from([wave(1)]); } } as never,
      loaded, { vision: false, pdf: false, audioIn: true, call: { protocol: "gemini" } }, {} as never);
    expect(read).toEqual(["b"]);
    expect(built.messages.flatMap((m) => m.parts.filter((p) => p.type === "audio")).length).toBe(1);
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

  it("a recording whose base64 alone is too large is named without opening the blob", async () => {
    const size = 16 * 1024 * 1024;
    expect(await plan(true, "gemini", "audio/wav", wave(1), size)).toMatchObject({ reads: 0, reason: "audio_size", label: true, tokens: [] });
  });

  it("each file spends its own padded base64 length before the next recording is read", async () => {
    // The raw sizes together are just below three quarters of the ceiling. Each part is
    // padded separately, so a check on the sum of the raw lengths would let the second in.
    const first = wave(1, 8 * 1024 * 1024 - 45);
    const second = 3 * CALL_ATTACHMENT_MAX_BYTES / 4 - first.length - 1;
    const loaded = {
      system: { text: "", rest: "", passage: "" }, budget: 20000, planRatio: 1, places: [1], recorded: [1], audioSeqs: [1],
      entries: [{ role: "user", text: "", source: { seq: 1, senderId: "owner" },
        attachments: ["a", "b"].map((id) => ({ id, name: id, image: false, audio: true })) }],
      attachments: new Map(["a", "b"].map((id, i) =>
        [fileKey(1, id), { mime: "audio/wav", inline: false, size: i === 0 ? first.length : second, blobKey: id }])),
    } as unknown as LoadedContext;
    let reads = 0;
    const built = await buildContext({ get: async () => { reads++; return Readable.from([first]); } } as never,
      loaded, { vision: false, pdf: false, audioIn: true, call: { protocol: "gemini" } }, {} as never);
    expect(reads).toBe(1);
    expect(built.coverage[0]!.items.map((item) => item.state === "omitted" ? item.reason : item.state)).toEqual(["shown", "audio_size"]);
  });
});
