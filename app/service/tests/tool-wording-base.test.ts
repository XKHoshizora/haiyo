import { describe, expect, it } from "vitest";
import { READ_FILE } from "../src/agents/tools/file.ts";
import { SEARCH_MESSAGES } from "../src/agents/tools/search.ts";
import { toolSpecs, withAlbumWording } from "../src/agents/tools/index.ts";
import { activitySpec } from "../src/agents/tools/activity.ts";
import { guideSpec } from "../src/agents/tools/guide.ts";
import { sendFileSpec } from "../src/agents/tools/send-file.ts";
import type { ToolSpec } from "../src/models/gateway.ts";
import { estimateTokens } from "../src/metering/tokens.ts";
import { api, group, signUp } from "./helpers/actors.ts";
import { mustCreateAgent } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";

/**
 * T4 part 3, item 1 (the integration review's finding 1, ruled): whenever the run's final plan shows NO album, every tool description
 * and schema the model receives is BYTE-IDENTICAL to the pre-feature commit `de3c6525`. The album wording (`files` / `moreFiles`, and
 * read_file's `files` ref) appears only when the plan shows an album — and takes exactly the bytes of the text it replaces, so what a
 * request reserves and holds for its tools never depends on albums.
 *
 * Every literal below is copied VERBATIM from `git show de3c6525:app/service/src/agents/tools/{search,clock,file}.ts`
 * (`searchSpec`, `clockSpec`, `fileSpec`), but for the two descriptions changed on purpose since, each in the same bytes (`BASE_CLOCK`,
 * `BASE_FILE`), and what the search says of its `query` (`BASE_SEARCH_PARAMETERS`) and of `more` (`BASE_SEARCH`). `toolSpecs`' order and `withoutFileTool` are unchanged since de3c6525 (index.ts). What a reply's request is sent is
 * those three, then what its toolbox offers after them on purpose since: `app_guide` (how the app works; tools/guide.ts) and `send_file` (an
 * Agent can hand over a file, design 2026-12-10; tools/send-file.ts), their own bytes (`sentTools`) — the three before it still de3c6525's.
 */

/**
 * from de3c6525:app/service/src/agents/tools/search.ts `searchSpec` (description, per place) — but for what is said of `more`, changed on
 * purpose (de3c6525: 「还有更早的」): what is left out is no longer all older, for the last place goes to the oldest of those that match
 * equally well. More bytes than before, in every request alike, an album or none.
 */
const BASE_SEARCH: Record<"own" | "group" | "social", string> = {
  social:
    "在这段对话的聊天记录里按原文查找消息：找包含这些字的消息，不是按意思找。返回最新的几条，每条有编号 ref（引用时把它原样照抄进回复）、谁说的 who、什么时候 when、原文片段 text；文件消息还有 file（文件编号和文件名，可以用 read_file 读）。more 为 true 时还有别的（同样符合的，最早一条排在最后），可以换词或加日期再查。",
  group:
    "在这个群的聊天记录里按原文查找消息：找包含这些字的消息，不是按意思找。返回最新的几条，每条有编号 ref（引用时把它原样照抄进回复）、谁说的 who、什么时候 when、原文片段 text；文件消息还有 file（文件编号和文件名，可以用 read_file 读）。more 为 true 时还有别的（同样符合的，最早一条排在最后），可以换词或加日期再查。",
  own: "在我们的对话和你所在的群里按原文查找消息：找包含这些字的消息，不是按意思找。返回最新的几条，每条有编号 ref（引用时把它原样照抄进回复）、谁说的 who、什么时候 when、原文片段 text；在群里说的有 where（群名），没有 where 的就是我们之间说的；文件消息还有 file（文件编号和文件名，可以用 read_file 读）。more 为 true 时还有别的（同样符合的，最早一条排在最后），可以换词或加日期再查。",
};
/**
 * from de3c6525:app/service/src/agents/tools/search.ts `searchSpec` (parameters) — but for what is said of `query`, changed on purpose
 * (de3c6525: 「原文里连着出现的」): a search now also finds messages that hold the words apart, so a model that is not sure how a thing was
 * put is told to give several words at once. More bytes than before, in every request alike, an album or none.
 */
const BASE_SEARCH_PARAMETERS = {
  type: "object",
  properties: {
    query: { type: "string", description: "要找的字或词，至少两个字。不确定原话怎么说，就一次写几个可能的词，用空格隔开。" },
    from: { type: "string", description: "只看这个人说的：写对话里显示的名字，或他的账号名。" },
    before: { type: "string", description: "只看这一天之前的（不含这一天），格式 YYYY-MM-DD。" },
    after: { type: "string", description: "只看这一天之后的（不含这一天），格式 YYYY-MM-DD。" },
  },
  required: ["query"],
  additionalProperties: false,
};
/**
 * from de3c6525:app/service/src/agents/tools/clock.ts `clockSpec` — but for its description's parenthesis, which task TZ changed on purpose
 * (de3c6525: 「按这个网站所在的时区」; the clock now answers in the zone of the person the reply answers) — in the same number of bytes, so
 * no reservation or golden moves. Albums still change no byte of it.
 */
const BASE_CLOCK = {
  name: "current_time",
  description: "看现在的日期、星期几和时间（按你在回答的人的时区）。不需要参数。",
  parameters: { type: "object", properties: {}, additionalProperties: false },
};
/**
 * from de3c6525:app/service/src/agents/tools/file.ts `fileSpec` — but for its description, which design 2026-12-09 changed on purpose
 * (de3c6525: 「读对话里一个文本文件的内容…图片和 PDF 读不了…」; read_file now reads Word, Excel and PPT too and says so; and CSV by its name, design 2026-12-24;
 * and that pictures and PDFs are not for it, where 「读不了」 had models say they could not see them, 2026-12-27) — in the same 288
 * bytes, so no reservation or golden moves. Albums still change only the bytes they replace.
 */
const BASE_FILE = {
  name: "read_file",
  description:
    "读对话里一个文件的文字，用文件编号（文件名前的那个，或查找结果里 file 的 ref，照抄；只写 f1 这样的编号也行）。Word、Excel、CSV 和 PPT 能读，图片和 PDF 不用它读。一次读一部分：没读完会给 next，用 from 接着读。",
  parameters: {
    type: "object",
    properties: {
      file: { type: "string", description: "文件编号，比如 f1。" },
      from: { type: "integer", description: "从第几个字开始读，默认 0。" },
    },
    required: ["file"],
    additionalProperties: false,
  },
};
/** de3c6525:app/service/src/agents/tools/index.ts `FILE_POINTER`, which `withoutFileTool` takes out. */
const BASE_FILE_POINTER = "，可以用 read_file 读";
/** de3c6525's `toolSpecs({place})`, as JSON: [search, clock, file]. */
const baseTools = (place: keyof typeof BASE_SEARCH) => [{ name: "search_messages", description: BASE_SEARCH[place], parameters: BASE_SEARCH_PARAMETERS }, BASE_CLOCK, BASE_FILE];
/** What a reply's request is sent (no web search, no pictures on this site): de3c6525's three, then `app_guide` and `send_file` (index.ts `createToolbox`). */
// (No `timer`: this site has no decision model, which a timer needs — agents/timers.)
const sentTools = (place: keyof typeof BASE_SEARCH) => [...baseTools(place), guideSpec, sendFileSpec, ...(place === "own" ? [activitySpec] : [])];
const bytes = (s: string) => Buffer.byteLength(s, "utf8");

describe("the tools as de3c6525 offered them (no album shown)", () => {
  it("toolSpecs is de3c6525's, byte for byte, in every place, and without read_file (an errand's answer) too", () => {
    for (const place of ["own", "group", "social"] as const) {
      expect(JSON.stringify(toolSpecs({ place }))).toBe(JSON.stringify(baseTools(place)));
      const [search] = toolSpecs({ place, file: false });
      expect(JSON.stringify(search)).toBe(JSON.stringify({ name: "search_messages", description: BASE_SEARCH[place].replace(BASE_FILE_POINTER, ""), parameters: BASE_SEARCH_PARAMETERS }));
      // A request that shows no album is sent them untouched.
      expect(JSON.stringify(withAlbumWording(toolSpecs({ place }), false))).toBe(JSON.stringify(baseTools(place)));
    }
  });

  it("a request that shows an album: the search names files / moreFiles and read_file names files' ref, each in exactly the bytes it replaces", () => {
    for (const place of ["own", "group", "social"] as const) {
      for (const where of [{ place }, { place, file: false as const }, { place, web: false, ask: true }]) {
        const plain = toolSpecs(where);
        const album = withAlbumWording(plain, true);
        expect(album.map((t) => t.name)).toEqual(plain.map((t) => t.name));
        const search = album.find((t) => t.name === SEARCH_MESSAGES)!;
        expect(search.description).toContain("files");
        expect(search.description).toContain("moreFiles");
        expect(search.parameters).toEqual(BASE_SEARCH_PARAMETERS);
        // Never a tool the request is not offered.
        if (where.file === false) expect(search.description).not.toContain(READ_FILE);
        else {
          expect(search.description).toContain(BASE_FILE_POINTER);
          expect(album.find((t) => t.name === READ_FILE)!.description).toContain("files");
        }
        album.forEach((t, k) => expect(bytes(t.description)).toBe(bytes(plain[k]!.description)));
        expect(bytes(JSON.stringify(album))).toBe(bytes(JSON.stringify(plain)));
        for (const ratio of [1, 1.2, 1.5, 2.37]) expect(estimateTokens(JSON.stringify(album), ratio)).toBe(estimateTokens(JSON.stringify(plain), ratio));
      }
    }
  });
});

const model = {
  id: "edge",
  label: "edge",
  tier: "free",
  protocol: "anthropic",
  baseUrl: "https://api.example.test/v1",
  apiKeyEnv: "WORDING_TEST_KEY",
  model: "edge-1",
  inputMicroPerToken: 1,
  outputMicroPerToken: 0,
  maxOutputTokens: 200,
  contextTokens: 6000,
  vision: true,
  pdf: true,
  reasoning: [],
};
const gateway = scriptedGateway();
const { app } = useApp({ env: { WORDING_TEST_KEY: "not-a-real-key", SITE_MODELS: JSON.stringify([model]) }, models: gateway, agentWorker: false, tools: true });

let n = 0;
/** One text-only reply of a fresh Agent whose persona is `persona` characters long: the tools its request was sent (none: []). */
async function toolsSent(persona: number): Promise<ToolSpec[]> {
  const owner = await signUp(app, `wd${++n}`);
  const agent = await mustCreateAgent(app, owner, { handle: `wd${n}_bot`, model: { source: "site", id: "edge" }, persona: "简".repeat(persona), memory: false });
  expect((await api(app, owner, "POST", `/api/conversations/${agent.conversationId}/messages`, { text: "你好", clientTxn: `wd${n}` })).status).toBe(201);
  const before = gateway.calls.length;
  gateway.reply("你好。");
  expect(await app.agentWorker.runOnce()).toBe(true);
  // The reply was made (with tools or without): never a run too small for its newest message.
  expect(gateway.pending()).toBe(0);
  expect(gateway.calls.length).toBe(before + 1);
  return gateway.calls[before]!.tools ?? [];
}

describe("a text-only conversation, sent to the model", () => {
  it("in the Agent's own conversation and in a group: the tools are de3c6525's, byte for byte, then app_guide, send_file and only at home my_activity", async () => {
    expect(JSON.stringify(await toolsSent(10))).toBe(JSON.stringify(sentTools("own")));
    const [v, m, o] = [await signUp(app, "wdgv"), await signUp(app, "wdgm"), await signUp(app, "wdgo")];
    const g = await group(app, v, "措辞群", [m, o]);
    const agent = await mustCreateAgent(app, v, { handle: "wdg_bot", model: { source: "site", id: "edge" }, persona: "简短。", memory: false });
    expect((await api(app, v, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
    expect((await api(app, m, "POST", `/api/conversations/${g}/messages`, { text: "@wdg_bot 你好", clientTxn: "wdg1" })).status).toBe(201);
    const before = gateway.calls.length;
    gateway.reply("你好。");
    expect(await app.agentWorker.runOnce()).toBe(true);
    expect(JSON.stringify(gateway.calls[before]!.tools)).toBe(JSON.stringify(sentTools("group")));
  });

  // The boundary: the longest persona at which a text-only reply is still offered tools is where the definitions' reservation decides.
  // There, and one character later (none), the request is what de3c6525 sent: the tools byte for byte (then app_guide and send_file), or none.
  it("at the context limit keeps the whole offer up to the last character that fits", async () => {
    let lo = 1;
    expect((await toolsSent(lo)).length).toBeGreaterThan(0);
    let hi = 64;
    while ((await toolsSent(hi)).length > 0) {
      lo = hi;
      hi *= 2;
    }
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      if ((await toolsSent(mid)).length > 0) lo = mid;
      else hi = mid;
    }
    expect(JSON.stringify(await toolsSent(lo))).toBe(JSON.stringify(sentTools("own")));
    expect(await toolsSent(lo + 1)).toEqual([]);
    // (About twenty replies, each of a fresh account: past the default 15 s on a busy machine.)
  }, 60_000);
});
