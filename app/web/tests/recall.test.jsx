// @vitest-environment jsdom
import "./markdown-ready.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { ANN, BO, G1, ME_ID, PRINCIPALS, apiError, deferred, group, syncOf, wire } from "./fixtures.js";
import { click, elapse, flush, installBrowser, openApp, push, toastText } from "./harness.jsx";
import { noteServerDate, resetServerClock, serverNow } from "../src/api/serverClock.js";
import * as M from "../src/data/model.js";
import { messageActions } from "../src/pages/messageActions.js";
import { album, storedPdf, storedPng } from "./albums.js";

beforeEach(() => installBrowser());
afterEach(() => {
  cleanup();
  resetServerClock();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const sent = (age = 0) => wire(G1, 1, ME_ID, "recallneedle", { createdAt: new Date(serverNow() - age).toISOString() });
async function chat(messages, api = {}) {
  const principals = PRINCIPALS.map(p => p.id === ANN ? { ...p, remark: "同桌" } : p);
  const sync = () => syncOf([group(G1, { lastSeq: messages.length, readSeq: messages.length })], messages, principals);
  const app = await openApp({ sync, api });
  fireEvent.click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
  await flush();
  return app;
}
const row = () => document.querySelector("li[data-msg='m1']");
const menu = () => fireEvent.contextMenu(row().querySelector(".bubble"), { clientX: 50, clientY: 50 });
const recall = () => screen.queryByRole("menuitem", { name: "撤回" });

it("offers recall only on my sent ordinary messages and expires even in an open menu on the service clock", async () => {
  noteServerDate(new Date(Date.now() + 3600000).toUTCString(), Date.now(), Date.now());
  const recent = sent(119999);
  const offered = (fields) => messageActions({
    state: { agents: {}, people: {} }, conv: { id: G1, type: "human" }, actions: {},
    msg: { ...recent, from: "me", status: "sent", ...fields },
  }).some(a => a.label === "撤回");
  for (const kind of ["text", "image", "file", "album"]) expect(offered({ kind, attachments: [] })).toBe(true);
  for (const fields of [{ from: ANN }, { card: {} }, { kind: "system" }, { tap: {} }, { removed: true }, { status: "sending" }, { status: "failed" }]) expect(offered(fields)).toBe(false);
  await chat([recent]);
  menu();
  expect(recall()).toBeTruthy();
  await elapse(1);
  expect(recall()).toBeNull();
  expect(offered({})).toBe(false);
});

// (The message's own file: its links are a card's or a player's 下载, not a link in a text, whose menu is the browser's.)
it.each([
  ["a card that only downloads", { name: "旧的.zip" }, ".file-card-link .file-name"],
  ["a card that opens", { name: "合同.pdf", mime: "application/pdf" }, ".file-card-body"],
  ["下载 on a card", { name: "合同.pdf", mime: "application/pdf" }, ".file-card a[download]"],
  ["the table under a card", { name: "报价.xlsx", preview: { columns: ["名称"], rows: [["苹果"]] } }, ".table-preview td"],
  ["the lines under a card", { name: "草案.docx", preview: { title: "草案", lines: ["第一段"] } }, ".doc-preview p"],
  ["a video", { name: "a.mp4", mime: "video/mp4" }, "video"],
  ["下载 under a video", { name: "a.mp4", mime: "video/mp4" }, ".media-save"],
  ["a recording", { name: "a.mp3", mime: "audio/mpeg" }, "audio"],
])("撤回 is found by the right button on %s", async (_what, attachment, part) => {
  vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockReturnValue("maybe");
  await chat([{ ...sent(), text: undefined, kind: "file", attachment: { id: "00000000-0000-4000-8000-00000000f001", size: 1200, inline: false, ...attachment } }]);
  const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 50, clientY: 50 });
  act(() => void row().querySelector(part).dispatchEvent(event));
  expect(recall()).toBeTruthy();
  expect(event.defaultPrevented).toBe(true);
});

it.each([["a visitor chat", [ME_ID, "agent"]], ["an errand thread", ["agent", "other"]]])("offers recall on my own ordinary line in %s", (_, participants) => {
  const conv = { id: G1, type: "agent_social", social: { participants } };
  const msg = { ...sent(), from: "me", status: "sent" };
  expect(messageActions({ state: {}, conv, msg, actions: {} }).some(a => a.id === "recall")).toBe(true);
});

it("one tap immediately replaces my message and preview with a quiet line and a failed recall gives the original back", async () => {
  const pending = deferred();
  const recallMessage = vi.fn(() => pending.promise);
  await chat([sent()], { recallMessage });
  menu();
  await click(recall());
  expect(recallMessage).toHaveBeenCalledWith(G1, 1);
  expect(row().matches(".msg-system")).toBe(true);
  expect(row().textContent).toContain("你撤回了一条消息");
  expect(document.body.textContent).not.toContain("recallneedle");
  await act(async () => pending.reject(apiError(409, "recall_expired")));
  await flush();
  expect(row().textContent).toContain("recallneedle");
  expect(toastText()).toContain("超过 2 分钟");
});

it("a successful recall stays without waiting for a socket, including the conversation preview", async () => {
  await chat([sent()], { recallMessage: async () => ({ ok: true }) });
  menu();
  await click(recall());
  await flush();
  expect(row().textContent).toContain("你撤回了一条消息");
  expect(document.querySelector(".list-col").textContent).toContain("你撤回了一条消息");
});

it("a stale response cannot restore a recall or a newly arrived quote, including in a detached window", () => {
  const original = sent();
  const snapshot = syncOf([group(G1, { lastSeq: 1 })], [original]);
  const before = M.applySync(M.initial(), snapshot);
  const confirmed = M.applyRemoved(before, G1, 1, true);
  const stale = M.applySync(confirmed, snapshot);
  const replyTo = { seq: 1, senderId: ME_ID, visible: true, kind: "text", text: original.text };
  const late = M.applyMessage(stale, wire(G1, 2, ANN, "reply", { replyTo })).state;
  expect(late.messages[G1][0].recalled).toBe(true);
  expect(late.messages[G1][1].replyTo).toEqual({ seq: 1, visible: false, recalled: true });
  const detached = { ...before, windows: { [G1]: { messages: [original] } } };
  const refreshed = M.applySync(detached, { ...snapshot, messages: [{ ...original, removed: true, recalled: true, text: "" }] });
  expect(refreshed.windows[G1].messages[0].recalled).toBe(true);
});

it("recalling an unread mention adjusts the badge only once", () => {
  const original = wire(G1, 1, ANN, "test", { mentions: [{ id: ME_ID, start: 0, length: 4 }] });
  const before = M.applySync(M.initial(), syncOf([group(G1, { lastSeq: 1, readSeq: 0, muted: true, unread: 1, unreadMentions: 1 })], [original]));
  const once = M.applyRemoved(before, G1, 1, true);
  expect(once.conversations[G1]).toMatchObject({ unread: 0, unreadMentions: 0 });
  expect(M.applyRemoved(once, G1, 1, true).conversations[G1]).toBe(once.conversations[G1]);
});

it("a recall removes an already open search hit outside the loaded history", async () => {
  const searchAll = async () => ({ messages: [wire(G1, 5, ANN, "recallneedle")], nextBefore: null, principals: {} });
  const sync = () => syncOf([group(G1, { lastSeq: 80, readSeq: 80 })], [wire(G1, 80, ANN)]);
  const { transport } = await openApp({ sync, api: { searchAll } });
  fireEvent.change(screen.getByLabelText("搜索联系人、群聊、聊天记录"), { target: { value: "needle" } });
  await elapse(500);
  expect(document.body.textContent).toContain("recallneedle");
  await push(transport, { type: "removed", conversationId: G1, seq: 5, recalled: true });
  await flush();
  expect(document.body.textContent).not.toContain("recallneedle");
});

it("the other reader sees their remark name and the quote loses its words", async () => {
  const replyTo = { seq: 1, senderId: ANN, visible: true, kind: "text", text: "recallneedle" };
  const { transport } = await chat([wire(G1, 1, ANN, "recallneedle"), wire(G1, 2, ME_ID, "reply", { replyTo })]);
  await push(transport, { type: "removed", conversationId: G1, seq: 1, recalled: true });
  await flush();
  expect(row().matches(".msg-system")).toBe(true);
  expect(row().textContent).toContain("同桌撤回了一条消息");
  expect(document.body.textContent).not.toContain("recallneedle");
  expect(document.querySelector("li[data-msg='m2'] blockquote").textContent).toBe("引用的消息已撤回");
});

describe("重新编辑 on my line 「你撤回了一条消息」", () => {
  const again = () => screen.queryByRole("button", { name: "重新编辑" });
  const box = () => screen.getByRole("textbox", { name: "消息内容" });
  const lineOf = (seq) => document.querySelector(`li[data-msg='m${seq}']`);
  const takeBack = async (seq) => {
    fireEvent.contextMenu(lineOf(seq).querySelector(".bubble, .album-cell"), { clientX: 50, clientY: 50 });
    await click(recall());
  };
  const now = () => new Date(serverNow()).toISOString();
  const said = "@小安 周六见";
  const mine = (seq, extra = {}) => wire(G1, seq, ME_ID, said, { createdAt: now(), mentions: [{ id: ANN, start: 0, length: 3 }], ...extra });
  const quoting = { replyTo: { seq: 1, senderId: BO, visible: true, kind: "text", text: "几点？" } };
  const recallMessage = async () => ({ ok: true });

  it("puts the words behind what the box holds, with whom they name, the cursor after them; what they quoted stays away: the draft was no reply; once, and nothing of them is stored before", async () => {
    const { api } = await chat([wire(G1, 1, BO, "几点？"), mine(2, quoting)], { recallMessage });
    fireEvent.change(box(), { target: { value: "写了一半" } });
    await takeBack(2);
    expect(lineOf(2).textContent).toBe("你撤回了一条消息重新编辑");
    await elapse(5000);
    expect(JSON.stringify([{ ...sessionStorage }, { ...localStorage }])).not.toContain("周六见");
    await click(again());
    expect(box().value).toBe(`写了一半\n${said}`);
    expect([document.activeElement === box(), box().selectionStart, box().selectionEnd]).toEqual([true, box().value.length, box().value.length]);
    expect(document.querySelector(".composer .mention-chip").textContent).toBe("@小安");
    expect(document.querySelector(".composer .reply-chip")).toBeNull();
    expect(again()).toBeNull();
    await click(screen.getByRole("button", { name: "发送" }));
    const [, sent] = api.sendMessage.mock.lastCall;
    expect(sent).toMatchObject({ text: `写了一半\n${said}`, mentions: [{ id: ANN, start: 5, length: 3 }] });
    expect(sent.replyToSeq ?? null).toBeNull();
  });

  it("into an empty box it is the reply it was", async () => {
    const { api } = await chat([wire(G1, 1, BO, "几点？"), mine(2, quoting)], { recallMessage });
    await takeBack(2);
    await click(again());
    expect(document.querySelector(".composer .reply-chip").textContent).toContain("几点？");
    await click(screen.getByRole("button", { name: "发送" }));
    expect(api.sendMessage.mock.lastCall).toEqual([G1, expect.objectContaining({ text: said, replyToSeq: 1, mentions: [{ id: ANN, start: 0, length: 3 }] })]);
  });

  it("my own account name in it is a mention still, as it was; one that has left is words", async () => {
    const own = "我的账号是 @me_one，@老周 也在";
    const mentions = [{ id: ME_ID, start: 6, length: 7 }, { id: "00000000-0000-4000-8000-0000000000ff", start: 14, length: 3 }];
    const { api } = await chat([mine(1, { text: own, mentions })], { recallMessage });
    await takeBack(1);
    await click(again());
    expect(box().value).toBe("我的账号是 @me_one，老周 也在");
    expect([...document.querySelectorAll(".composer .mention-chip")].map((chip) => chip.textContent)).toEqual(["@me_one"]);
    expect(document.querySelector(".composer").textContent).toContain("@老周");
    await click(screen.getByRole("button", { name: "发送" }));
    expect(api.sendMessage.mock.lastCall[1].mentions).toEqual([mentions[0]]);
  });

  it("the question it answered comes back with the words into an empty box alone: over a draft, words on their way there or files, these go where they were going", () => {
    const words = { text: said, mentions: [], replyToSeq: 1, errandReplyOf: "errand" };
    const taken = M.keepTakenBack(M.applySync(M.initial(), syncOf([group(G1, { lastSeq: 2 })], [wire(G1, 1, BO, "几点？")])), G1, 2, words);
    const goesTo = (before) => {
      const after = M.writeAgain(before, G1, 2);
      expect(after.refills[G1].text.endsWith(said)).toBe(true);
      return [after.replyTo[G1] ?? null, M.stagedOf(after, G1).quote];
    };
    expect(goesTo(taken)).toEqual(["errand", 1]);
    expect(goesTo(M.setDraft(taken, G1, "写了一半"))).toEqual([null, null]);
    expect(goesTo(M.handWords(taken, G1, { text: "先放回来的" }))).toEqual([null, null]);
    expect(goesTo(M.stageItems(taken, G1, [{ key: "k", name: "a.pdf", size: 5, status: "done" }]))).toEqual([null, null]);
    expect(goesTo(M.setStagedQuote(M.setDraft(taken, G1, "写了一半"), G1, 1))).toEqual([null, 1]);
  });

  it("of a message with files its words alone; none where it had no words, and none on what was taken back elsewhere", async () => {
    const { transport } = await chat([
      album(G1, 1, ME_ID, [storedPng(1), storedPdf(2)], "两个都要", { createdAt: now() }),
      album(G1, 2, ME_ID, [storedPng(3), storedPdf(4)], "", { createdAt: now() }),
      mine(3),
    ], { recallMessage });
    await push(transport, { type: "removed", conversationId: G1, seq: 3, recalled: true });
    await takeBack(2);
    expect([lineOf(2).textContent, lineOf(3).textContent, again()]).toEqual(["你撤回了一条消息", "你撤回了一条消息", null]);
    await takeBack(1);
    await click(again());
    expect(box().value).toBe("两个都要");
    expect(document.querySelector(".composer .staging, .composer .staging-chip")).toBeNull();
  });

  it("not on a message that could not be taken back, nor while it is not said to be, nor where nothing can be written any more", async () => {
    const pending = deferred();
    const env = { conv: group(G1, { lastSeq: 1, readSeq: 1 }) };
    const { transport } = await openApp({ sync: () => syncOf([env.conv], [mine(1)]), api: { recallMessage: vi.fn(async () => ({ ok: true })).mockImplementationOnce(() => pending.promise) } });
    await click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
    await takeBack(1);
    expect([lineOf(1).textContent, again()]).toEqual(["你撤回了一条消息", null]);
    await act(async () => pending.reject(apiError(500, "internal")));
    await flush();
    expect([lineOf(1).querySelector(".bubble").textContent.includes("周六见"), again()]).toEqual([true, null]);
    await takeBack(1);
    expect(again()).not.toBeNull();
    env.conv = { ...env.conv, canSend: { ok: false, reason: "account_suspended" } };
    await push(transport, { type: "conversation", id: G1 });
    await flush();
    expect(again()).toBeNull();
  });

  it("goes with the account that signs out, and with the chat", () => {
    const held = M.applySync(M.initial(), syncOf([group(G1, { lastSeq: 1 })], [mine(1)]));
    const kept = M.keepTakenBack(M.applyRemoved(held, G1, 1, true), G1, 1, M.wordsOfHeld(held, G1, 1));
    expect(M.applySync(kept, syncOf([group(G1, { lastSeq: 1 })], [])).takenBack[G1][1].text).toBe(said);
    // (Taken out and added again while away: what is caught up with is a stay of its own, before anything is synced.)
    const back = M.applyCatchup(kept, { messages: [wire(G1, 9, ANN, "欢迎回来")] }).state;
    for (const after of [M.resetKeepingDrafts(kept), M.applyGone(kept, G1), M.applySync(kept, syncOf([], [])), back]) expect(JSON.stringify(after.takenBack)).toBe("{}");
  });
});
