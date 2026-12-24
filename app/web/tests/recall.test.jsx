// @vitest-environment jsdom
import "./markdown-ready.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { ANN, G1, ME_ID, PRINCIPALS, apiError, deferred, group, syncOf, wire } from "./fixtures.js";
import { click, elapse, flush, installBrowser, openApp, push, toastText } from "./harness.jsx";
import { noteServerDate, resetServerClock, serverNow } from "../src/api/serverClock.js";
import * as M from "../src/data/model.js";
import { messageActions } from "../src/pages/messageActions.js";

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
