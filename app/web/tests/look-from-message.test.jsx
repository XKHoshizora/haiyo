// @vitest-environment jsdom
// 设为形象 (docs/design/2026-12-10-agent-look-made-in-chat.md, slice 1): in the menu of my own Agent's reply that carries a picture it drew,
// in its own conversation with me, beside 保存图片 — and nowhere the service would refuse it; it sends the message (never bytes), says
// 「已设为{name}的形象」 once the picture is the look, and a refusal in the refusal's own words. Under an empty look the Agent form says the
// other way to one, in the Agent's name.
import "./markdown-ready.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { A1, AG1, G1, ME_ID, MODELS, PRINCIPALS, agentConv, agentOf, agentPrincipal, apiError, deferred, emptySocial, group, providerOf, syncOf, usageOf, wire } from "./fixtures.js";
import { click, flush, inMain, installBrowser, openApp, toastText } from "./harness.jsx";
import { lookFromMessageAgent, lookSetText, messageActions } from "../src/pages/messageActions.js";
import { pickerButton, pickerRow } from "./model-select-helpers.js";
import { toView } from "../src/data/viewmodel.js";
import * as M from "../src/data/model.js";

beforeEach(() => installBrowser());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const idOf = (n) => `00000000-0000-4000-8000-0000000d${String(n).padStart(4, "0")}`;
const still = (n) => ({ id: idOf(n), name: "图片.webp", size: 900, inline: true, mime: "image/webp" });
/** My Agent's reply with a picture it drew, as the service sends it: kind `text`, its words, its `attachment`. */
const drawn = (seq, text, n, extra = {}, conversationId = A1, sender = AG1) => wire(conversationId, seq, sender, text, { attachment: still(n), ...extra });
const ORIGINAL = { size: 3_250_000, type: "image/png" };
const STATE = { people: {}, agents: { [AG1]: { name: "小助手", deleted: false, mine: true } }, account: { id: ME_ID } };
const noop = () => {};
const store = { setAgentLookFromMessage: vi.fn() };
const ids = (state, conv, msg) => messageActions({ state, dispatch: noop, actions: store, msg, conv, onReply: noop }).map((x) => x.id);

describe("where 设为形象 is offered", () => {
  const viewOf = (conversations, messages) => toView(M.applyAgents(M.applySync(M.initial(), syncOf(conversations, messages, [...PRINCIPALS, agentPrincipal()])), [agentOf(AG1)]), { now: Date.now() });

  it("my own Agent's drawing in its own conversation: right after 保存图片 (and before 下载原图 when the original is kept)", () => {
    const view = viewOf([agentConv(A1, AG1, { lastSeq: 3, readSeq: 3 })], [drawn(1, "画好了", 1), drawn(2, "", 2), drawn(3, "原图也在", 3, { attachment: { ...still(3), original: ORIGINAL } })]);
    const conv = view.convs[A1];
    const [a, b, c] = conv.messages;
    // (举报 ends the menu, as it does on anybody else's message.)
    expect(ids(STATE, conv, a)).toEqual(["reply", "copy", "pick", "forward", "save", "look", "report"]);
    expect(ids(STATE, conv, b)).toEqual(["reply", "forward", "save", "look", "report"]);
    expect(ids(STATE, conv, c)).toEqual(["reply", "copy", "pick", "forward", "save", "look", "original", "report"]);
    const look = messageActions({ state: STATE, dispatch: noop, actions: store, msg: a, conv, onReply: noop }).find((x) => x.id === "look");
    expect(look.label).toBe("设为形象");
    expect(lookFromMessageAgent(STATE, conv, a)).toBe(STATE.agents[AG1]);
  });

  it("nowhere the service would refuse it: a reply in words alone, a picture I sent, my Agent's drawing in a group, a deleted Agent", () => {
    const view = viewOf(
      [agentConv(A1, AG1, { lastSeq: 3, readSeq: 3 }), group(G1, { lastSeq: 1, readSeq: 1, members: [{ id: ME_ID, role: "speaker", isCreator: true }, { id: AG1, role: "speaker", isCreator: false }] })],
      [
        wire(A1, 1, AG1, "只有字"),
        wire(A1, 2, ME_ID, "", { kind: "file", attachment: { id: idOf(9), name: "照片.png", size: 10, inline: true } }),
        drawn(3, "画好了", 3),
        drawn(1, "群里画的", 4, {}, G1),
      ],
    );
    const own = view.convs[A1];
    const [words, mine, picture] = own.messages;
    expect(ids(STATE, own, words)).not.toContain("look");
    expect(ids(STATE, own, mine)).not.toContain("look");
    const [inGroup] = view.convs[G1].messages;
    expect(inGroup.picture).toBeTruthy();
    expect(ids(STATE, view.convs[G1], inGroup)).toEqual(["reply", "copy", "pick", "forward", "save", "report"]);
    // Deleted: nothing to set.
    expect(ids({ ...STATE, agents: { [AG1]: { name: "小助手", deleted: true, mine: true } } }, own, picture)).not.toContain("look");
    // Without the conversation (a caller that does not say where the message is): not offered.
    expect(ids(STATE, undefined, picture)).toEqual(["reply", "copy", "pick", "save"]);
  });
});

/** The app on my Agent 小助手's conversation with these messages; `setAgentLookFromMessage` faked as given. */
async function openChat(messages, setAgentLookFromMessage, fields = {}) {
  const record = agentOf(AG1, { model: { source: "site", id: "free-1" }, ...fields });
  const lastSeq = messages.reduce((max, m) => Math.max(max, m.seq), 0);
  const app = await openApp({
    sync: () => syncOf([agentConv(A1, AG1, { lastSeq, readSeq: lastSeq })], messages, [...PRINCIPALS, agentPrincipal()]),
    handlers: { agents: () => ({ agents: [record] }), agent: () => record, models: () => MODELS },
    api: { listProviders: vi.fn(async () => ({ providers: [] })), setAgentLookFromMessage },
  });
  await click(screen.getByText("小助手", { selector: ".list-col .row-name" }));
  return app;
}
const row = (seq) => document.querySelector(`ol.messages li[data-msg="m${seq}"]`);
const menuOf = async (seq) => {
  fireEvent.contextMenu(within(row(seq)).getByRole("button", { name: "图片.webp" }));
  await flush();
  return within(screen.getByRole("menu")).getAllByRole("menuitem").map((i) => i.textContent);
};

describe("设为形象 in the chat", () => {
  it("the invitation carries the price that was offered even if today's catalogue no longer offers pictures", async () => {
    await openChat([wire(A1, 1, AG1, "试试？", { lookOffer: "26.5" })], vi.fn());
    await flush();
    expect(row(1)?.textContent.includes("26.5 点")).toBe(true);
    expect(row(1)?.textContent.includes("直接设为形象")).toBe(true);
  });

  it("the price stays only while the invitation is open: not after my answer, nor once the Agent has a look", async () => {
    await openChat([wire(A1, 1, AG1, "试试？", { lookOffer: "25" }), wire(A1, 2, ME_ID, "先不用")], vi.fn());
    await flush();
    expect(row(1)?.textContent.includes("25 点")).toBe(false);
    cleanup();
    installBrowser();
    await openChat([wire(A1, 1, AG1, "试试？", { lookOffer: "25" }), wire(A1, 2, AG1, "对了，今天天气不错。")], vi.fn(), { look: { revision: 1, state: "shown", description: "", source: null, job: "idle", writer: true, held: false } });
    await flush();
    expect(row(1)?.textContent.includes("25 点")).toBe(false);
  });

  it("an Agent message after the question does not close it: my first message does", async () => {
    await openChat([wire(A1, 1, AG1, "试试？", { lookOffer: "25" }), wire(A1, 2, AG1, "对了，今天天气不错。")], vi.fn());
    await flush();
    expect(row(1)?.textContent.includes("25 点")).toBe(true);
  });

  it("a deleted Agent's invitation says no price: there is nobody left to answer", async () => {
    await openChat([wire(A1, 1, AG1, "试试？", { lookOffer: "25" })], vi.fn(), { deleted: true });
    await flush();
    expect(row(1)?.textContent).toContain("试试？");
    expect(row(1)?.textContent.includes("25 点")).toBe(false);
  });

  it("sends the message, never bytes; once the picture is the look the toast says 「已设为小助手的形象」", async () => {
    const answer = deferred();
    const setAgentLookFromMessage = vi.fn(() => answer.promise);
    await openChat([wire(A1, 1, ME_ID, "画一张你自己"), drawn(2, "画好了。", 1)], setAgentLookFromMessage);
    expect(await menuOf(2)).toEqual(["回复", "复制", "选择文字", "转发", "多选", "保存图片", "设为形象", "举报"]);
    fireEvent.click(screen.getByRole("menuitem", { name: "设为形象" }));
    await flush();
    expect(setAgentLookFromMessage).toHaveBeenCalledTimes(1);
    expect(setAgentLookFromMessage).toHaveBeenCalledWith(AG1, A1, 2);
    answer.resolve({ look: { revision: 1, state: "shown", description: "", source: null, job: "queued", held: false, writer: true } });
    await flush();
    expect(toastText()).toBe(lookSetText("小助手"));
    expect(toastText()).toBe("已设为小助手的形象");
  });

  it("a refusal is said in its own words, and nothing is promised", async () => {
    const setAgentLookFromMessage = vi.fn(async () => {
      throw apiError(400, "invalid_request");
    });
    await openChat([wire(A1, 1, ME_ID, "画一张你自己"), drawn(2, "画好了。", 1)], setAgentLookFromMessage);
    await menuOf(2);
    fireEvent.click(screen.getByRole("menuitem", { name: "设为形象" }));
    await flush();
    expect(toastText()).toBe("这张图不能设为形象。");
  });

  it("a reply in words alone has no 设为形象 in its menu", async () => {
    await openChat([wire(A1, 1, ME_ID, "你好"), wire(A1, 2, AG1, "你好。")], vi.fn());
    fireEvent.contextMenu(row(2).querySelector(".bubble"));
    await flush();
    expect(within(screen.getByRole("menu")).getAllByRole("menuitem").map((i) => i.textContent)).toEqual(["回复", "复制", "选择文字", "转发", "多选", "举报"]);
  });
});

describe("the Agent form under an empty look", () => {
  const LINE = "没有现成的图？在聊天里让小助手画一张自己，再点图上的“设为形象”。";
  const LOOK = { revision: 1, state: "shown", description: "", source: null, job: "idle", held: false, writer: true };
  async function openEdit(record, draws = true, tools = true, siteModels = MODELS.siteModels) {
    // (`tools` false: the site's model takes no tools, so its Agent cannot draw.)
    const models = { ...MODELS, siteModels, picturesAvailable: draws, ...(tools ? {} : { siteModels: siteModels.map((m) => ({ ...m, tools: false })) }) };
    await openApp({
      sync: () => syncOf([agentConv(A1, AG1)], [], [...PRINCIPALS, { ...agentPrincipal(AG1), ...(record.look ? { lookRevision: record.look.revision } : {}) }]),
      social: emptySocial(),
      api: {
        getModels: vi.fn(async () => models),
        listProviders: vi.fn(async () => ({ providers: [providerOf()] })),
        getUsage: vi.fn(async () => usageOf()),
        listAgents: vi.fn(() => new Promise(() => {})),
      },
      handlers: { agents: () => ({ agents: [record] }), agent: () => record, models: () => models },
    });
    fireEvent.click(within(screen.getByRole("navigation", { name: "主导航" })).getByRole("button", { name: /^Agent/ }));
    await flush();
    await click(within(document.querySelector(".list-col")).getByText("小助手", { selector: ".row-name" }));
    await click(inMain().getByRole("button", { name: /编辑/ }));
  }
  const field = () => inMain().getByText("形象", { selector: ".field-label" }).closest(".field");

  it("says nothing of drawing where the site does not draw", async () => {
    await openEdit(agentOf(AG1, { model: { source: "site", id: "free-1" }, look: null }), false);
    expect(field().textContent).not.toContain("没有现成的图");
  });

  it("says the other way to a look, in the Agent's name (never 「它」)", async () => {
    await openEdit(agentOf(AG1, { model: { source: "site", id: "free-1" }, look: null }));
    expect(field().textContent).toContain(LINE);
    expect(field().textContent).not.toContain("它");
  });

  it("says nothing of drawing for an Agent whose model takes no tools: asked, it could not draw", async () => {
    await openEdit(agentOf(AG1, { model: { source: "site", id: "free-1" }, look: null }), true, false);
    expect(field().textContent).not.toContain("没有现成的图");
  });

  it("follows the model the Agent has (saved), not one chosen in the form and not saved yet: its 画一张 draws with the saved one", async () => {
    const siteModels = MODELS.siteModels.map((m) => (m.id === "paid-1" ? { ...m, tools: false } : m));
    await openEdit(agentOf(AG1, { model: { source: "site", id: "free-1" }, look: null }), true, true, siteModels);
    expect(field().textContent).toContain(LINE);
    // Another model, one that could not draw, chosen in the form and not saved: the Agent still has (and draws with) its saved model.
    const box = pickerButton("模型", document.querySelector(".main-col"));
    await click(box);
    await click(pickerRow("大模型"));
    expect(box.textContent).toContain("大模型");
    expect(field().textContent).toContain(LINE);
  });

  it("is not said once there is a picture", async () => {
    await openEdit(agentOf(AG1, { model: { source: "site", id: "free-1" }, look: LOOK }));
    expect(field().textContent).not.toContain("没有现成的图");
  });
});
