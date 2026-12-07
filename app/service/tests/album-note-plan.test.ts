import { describe, expect, it } from "vitest";
import { buildContext, type LoadedContext } from "../src/agents/context.ts";
import { ALBUM_NOTE, type ContextEntry } from "../src/agents/runtime/context.ts";
import { systemTokens, type SystemText } from "../src/agents/runtime/prompt.ts";
import { albumFileSpec, fileSpec, READ_FILE } from "../src/agents/tools/file.ts";
import { withAlbumWording } from "../src/agents/tools/index.ts";
import type { BlobStore } from "../src/attachments/blob.ts";
import { estimateTokens } from "../src/metering/tokens.ts";

/**
 * T2 rereview 3, item B (fixed at the step-0 integration, T4 part 2): what a request says about albums — `ALBUM_NOTE` in its system
 * text and `read_file`'s album wording — follows what its FINAL plan renders (`buildContext`), never what was read. An older album
 * the budget drops leaves the request exactly as it was before albums. No database: `buildContext` is given what `loadContext`
 * would have read, and reads no blob (none is looked up).
 */
const plain: SystemText = { text: "你是小盖。", rest: "你是小盖。", passage: "" };
const noted: SystemText = { text: `你是小盖。\n\n${ALBUM_NOTE}`, rest: `你是小盖。\n\n${ALBUM_NOTE}`, passage: "" };
const noBlobs = {} as BlobStore;
const log = { error: () => undefined };
const resolved = { vision: true, pdf: true };

const album: ContextEntry = {
  role: "user",
  text: "看看这两个",
  attachments: [
    { id: "0d000000-0000-4000-8000-000000000001", name: "甲.txt", image: false },
    { id: "0d000000-0000-4000-8000-000000000002", name: "乙.txt", image: false },
  ],
  source: { seq: 1, senderId: "u" },
};
const longReply: ContextEntry = { role: "assistant", text: "长".repeat(3000), attachments: [] };
const hello: ContextEntry = { role: "user", text: "你好", attachments: [], source: { seq: 3, senderId: "u" } };

/** What `loadContext` gives when it READ an album: its system text noted, and the same without the note beside it. */
const readAlbum = (budget: number, entries: ContextEntry[] = [album, longReply, hello]): LoadedContext => ({
  system: noted,
  systemWithoutAlbumNote: plain,
  speakers: [],
  mark: null,
  budget,
  planRatio: 1,
  entries,
  places: entries.map((_, k) => k + 1),
  attachments: new Map(),
  topicStart: 0,
  leftOut: null,
  summary: null,
  refs: null,
});
const texts = (built: { messages: Array<{ parts: Array<{ type: string; text?: string }> }> }) => built.messages.flatMap((m) => m.parts.map((p) => p.text ?? p.type));

describe("the album sentence and read_file's wording follow the rendered plan", () => {
  it("an older album the budget drops (behind a long reply): the request is sent the system text without the sentence, and is weighed by it", async () => {
    const built = await buildContext(noBlobs, readAlbum(1000), resolved, log);
    expect(texts(built)).toEqual(["你好"]);
    expect(built.albums).toBe(false);
    expect(built.system).toEqual(plain);
    expect(built.inputTokensEstimate).toBe(systemTokens(plain) + estimateTokens("你好"));
  });

  it("an album the plan renders: the sentence, and the estimate weighs it", async () => {
    const built = await buildContext(noBlobs, readAlbum(100_000), resolved, log);
    expect(texts(built).join("\n")).toContain("甲.txt");
    expect(built.albums).toBe(true);
    expect(built.system).toEqual(noted);
    expect(built.inputTokensEstimate).toBeGreaterThan(systemTokens(noted));
  });

  it("nothing read of an album: the system text as it was given, no album", async () => {
    const loaded = { ...readAlbum(100_000, [hello]), system: plain };
    delete loaded.systemWithoutAlbumNote;
    const built = await buildContext(noBlobs, loaded, resolved, log);
    expect([built.albums, built.system]).toEqual([false, plain]);
  });

  it("read_file's wording: the album's only when the plan renders an album; every other tool as it is, the same bytes", () => {
    const clock = { name: "current_time", description: "时间", parameters: { type: "object", properties: {} } };
    const tools = [clock, fileSpec];
    expect(withAlbumWording(tools, false)).toEqual([clock, fileSpec]);
    expect(withAlbumWording(tools, true)).toEqual([clock, albumFileSpec]);
    expect(withAlbumWording(tools, true).find((t) => t.name === READ_FILE)).toBe(albumFileSpec);
    expect(Buffer.byteLength(JSON.stringify(withAlbumWording(tools, true)), "utf8")).toBe(Buffer.byteLength(JSON.stringify(tools), "utf8"));
  });
});
