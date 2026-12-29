// @vitest-environment jsdom
// Reporting a person, a group and one message (migration 150; the owner's rulings of 2026-12-16): the same quiet form as an Agent's report,
// a message's report with the message attached unless unticked, blocking offered right after a person or a message is reported, and a
// message an operator removed shown to everybody as 「已被管理员移除」.
import "./markdown-ready.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { A1, AG1, ANN, BO, D1, G1, ME_ID, agentConv, agentPrincipal, apiError, deferred, direct, emptySocial, group, syncOf, wire } from "./fixtures.js";
import { PEOPLE, click, flush, goContacts, installBrowser, openApp, push, toastText } from "./harness.jsx";
import { canReport } from "../src/pages/messageActions.js";

beforeEach(() => installBrowser());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const dialog = () => document.querySelector("[role='dialog']");
const inDialog = () => within(dialog());
const routes = (over = {}) => ({
  reportContent: vi.fn(async () => ({ id: "r1" })),
  blockPrincipal: vi.fn(async () => ({ ok: true })),
  ...over,
});
async function openChat(name, sync, api) {
  const app = await openApp({ sync, api });
  fireEvent.click(screen.getByText(name, { selector: ".list-col .row-name" }));
  await flush();
  return app;
}
const rightClick = async (el) => {
  await act(async () => void el.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 50, clientY: 50 })));
};
const groupSync = (messages) => () => syncOf([group(G1, { lastSeq: messages.length, readSeq: messages.length })], messages);

describe("where 举报 is offered on a message", () => {
  it("someone else's stored message, my own Agent's too, not mine, not one removed", () => {
    const conv = { id: G1 };
    const msg = (over) => ({ kind: "text", seq: 1, from: ANN, ...over });
    expect(canReport(msg(), conv)).toBe(true);
    expect(canReport(msg({ from: "me" }), conv)).toBe(false);
    expect(canReport(msg({ from: "mine" }), conv)).toBe(true);
    expect(canReport(msg({ from: "mine" }), { id: A1, type: "agent" })).toBe(true);
    expect(canReport(msg({ from: "mine", seq: null }), { id: A1, type: "agent" })).toBe(false);
    expect(canReport(msg({ removed: true }), conv)).toBe(false);
    expect(canReport(msg({ kind: "system", from: null }), conv)).toBe(false);
    expect(canReport(msg(), undefined)).toBe(false);
  });
});

describe("a message's report", () => {
  it("from its menu: the reason, the note, the message attached unless unticked; then blocking its writer is offered", async () => {
    const api = routes();
    await openChat("周末小组", groupSync([wire(G1, 1, ANN, "过分的话")]), api);
    await rightClick(document.querySelector("li[data-msg] .bubble"));
    await click(screen.getByRole("menuitem", { name: "举报" }));
    expect(inDialog().getByRole("heading", { name: "举报这条消息" })).toBeTruthy();
    expect(dialog().textContent).toContain("被举报的人不会知道是谁举报的。");
    const attach = inDialog().getByRole("checkbox", { name: /附上这条消息/ });
    expect(attach.checked).toBe(true);
    fireEvent.click(inDialog().getByRole("radio", { name: "骚扰" }));
    await click(inDialog().getByRole("button", { name: "提交举报" }));
    expect(api.reportContent).toHaveBeenCalledWith({ kind: "message", conversationId: G1, seq: 1, attach: true, reason: "harassment" });
    expect(toastText()).toBe("已提交举报");
    // Blocking, offered at once; 不用 leaves it.
    expect(inDialog().getByRole("heading", { name: "要拉黑小安吗？" })).toBeTruthy();
    await click(inDialog().getByRole("button", { name: "确认拉黑" }));
    expect(api.blockPrincipal).toHaveBeenCalledWith(ANN);
    expect(dialog()).toBeNull();
  });

  it("a repeat with the message unticked acknowledges the merge and still offers blocking", async () => {
    const api = routes({ reportContent: vi.fn(async () => ({ id: "r1", fresh: false })) });
    await openChat("周末小组", groupSync([wire(G1, 1, ANN, "广告")]), api);
    await rightClick(document.querySelector("li[data-msg] .bubble"));
    await click(screen.getByRole("menuitem", { name: "举报" }));
    fireEvent.click(inDialog().getByRole("checkbox", { name: /附上这条消息/ }));
    await click(inDialog().getByRole("button", { name: "提交举报" }));
    expect(api.reportContent).toHaveBeenCalledWith({ kind: "message", conversationId: G1, seq: 1, attach: false, reason: "spam" });
    expect(toastText()).toBe("已合并到之前的举报");
    expect(dialog().textContent).toContain("已合并到之前的举报");
    await click(inDialog().getByRole("button", { name: "不用" }));
    expect(api.blockPrincipal).not.toHaveBeenCalled();
    expect(dialog()).toBeNull();
  });

  it("what my own Agent said, in my chat with it: last in the menu; the form says what stays closed, and nobody is there to block", async () => {
    const api = routes();
    await openChat("小助手", () => syncOf([agentConv(A1, AG1, { lastSeq: 2, readSeq: 2 })], [wire(A1, 1, ME_ID, "问"), wire(A1, 2, AG1, "很糟的回答")], [agentPrincipal()]), api);
    await rightClick([...document.querySelectorAll("li[data-msg] .bubble")].at(-1));
    expect(within(screen.getByRole("menu")).getAllByRole("menuitem").map((i) => i.textContent)).toEqual(["回复", "复制", "选择文字", "转发", "多选", "举报"]);
    await click(screen.getByRole("menuitem", { name: "举报" }));
    expect(dialog().textContent).toContain("管理员看不到这个聊天里的其他内容。");
    expect(dialog().textContent).not.toContain("被举报的人");
    // (Nobody's own Agent sends them advertisements: the reason starts at the one with room for words.)
    expect(inDialog().getByRole("radio", { name: "其他" }).checked).toBe(true);
    fireEvent.change(inDialog().getByRole("textbox"), { target: { value: "教人做坏事" } });
    await click(inDialog().getByRole("button", { name: "提交举报" }));
    expect(api.reportContent).toHaveBeenCalledWith({ kind: "message", conversationId: A1, seq: 2, attach: true, reason: "other", note: "教人做坏事" });
    expect(toastText()).toBe("已提交举报");
    expect(dialog()).toBeNull();
  });

  it("not offered on my own message", async () => {
    await openChat("周末小组", groupSync([wire(G1, 1, ME_ID, "我说的")]), routes());
    await rightClick(document.querySelector("li[data-msg] .bubble"));
    expect(screen.queryByRole("menuitem", { name: "举报" })).toBeNull();
  });
});

describe("a person's report from 会话资料, a group's from 群资料", () => {
  it("a direct chat: 举报, then blocking offered", async () => {
    const api = routes();
    await openChat("小安", () => syncOf([direct(D1, ANN, { lastSeq: 1, readSeq: 1 })], [wire(D1, 1, ANN, "早")]), api);
    await click(screen.getByRole("button", { name: "会话资料" }));
    await click(screen.getByRole("button", { name: "举报" }));
    expect(inDialog().getByRole("heading", { name: "举报小安" })).toBeTruthy();
    expect(inDialog().queryByRole("checkbox")).toBeNull();
    fireEvent.change(inDialog().getByRole("textbox"), { target: { value: "  一直骚扰  " } });
    await click(inDialog().getByRole("button", { name: "提交举报" }));
    expect(api.reportContent).toHaveBeenCalledWith({ kind: "person", personId: ANN, reason: "spam", note: "一直骚扰" });
    expect(inDialog().getByRole("heading", { name: "要拉黑小安吗？" })).toBeTruthy();
  });

  it("a group: 举报; no blocking to offer", async () => {
    const api = routes();
    await openChat("周末小组", groupSync([wire(G1, 1, ANN, "hi")]), api);
    await click(screen.getByRole("button", { name: "群资料" }));
    await click(screen.getByRole("button", { name: "举报" }));
    expect(inDialog().getByRole("heading", { name: "举报群“周末小组”" })).toBeTruthy();
    await click(inDialog().getByRole("button", { name: "提交举报" }));
    expect(api.reportContent).toHaveBeenCalledWith({ kind: "group", conversationId: G1, reason: "spam" });
    expect(dialog()).toBeNull();
  });

  it("a report that cannot be made says so and the dialog stays", async () => {
    const api = routes({ reportContent: vi.fn(async () => { throw apiError(404, "not_found"); }) });
    await openChat("周末小组", groupSync([wire(G1, 1, ANN, "hi")]), api);
    await click(screen.getByRole("button", { name: "群资料" }));
    await click(screen.getByRole("button", { name: "举报" }));
    await click(inDialog().getByRole("button", { name: "提交举报" }));
    expect(toastText()).toBe("举报没有提交成功，可能已经看不到了。");
    expect(inDialog().getByRole("button", { name: "提交举报" })).toBeTruthy();
  });
});

describe("what is reported goes while its report is open", () => {
  const openGroupReport = async (api = routes()) => {
    const { transport } = await openChat("周末小组", groupSync([wire(G1, 1, ANN, "过分的话")]), api);
    await click(screen.getByRole("button", { name: "群资料" }));
    await click(screen.getByRole("button", { name: "举报" }));
    expect(inDialog().getByRole("heading", { name: "举报群“周末小组”" })).toBeTruthy();
    return transport;
  };
  const openMessageReport = async (api = routes()) => {
    const { transport } = await openChat("周末小组", groupSync([wire(G1, 1, ANN, "过分的话")]), api);
    await rightClick(document.querySelector("li[data-msg] .bubble"));
    await click(screen.getByRole("menuitem", { name: "举报" }));
    expect(inDialog().getByRole("heading", { name: "举报这条消息" })).toBeTruthy();
    return transport;
  };

  it("a group I am out of: it says so and cannot be sent", async () => {
    const transport = await openGroupReport();
    await push(transport, { type: "gone", id: G1 });
    await flush();
    expect(inDialog().getByText("你已不在这个群里，不能再举报。")).toBeTruthy();
    expect(inDialog().getByRole("button", { name: "提交举报" }).disabled).toBe(true);
  });

  it("a message taken back: it says so and cannot be sent, and what I have written stays; another message going changes nothing", async () => {
    const transport = await openMessageReport();
    await push(transport, { type: "message", message: wire(G1, 2, BO, "回一句") });
    await push(transport, { type: "removed", conversationId: G1, seq: 2, recalled: true });
    await flush();
    const note = () => inDialog().getByRole("textbox");
    fireEvent.change(note(), { target: { value: "他骂了人" } });
    expect(inDialog().getByRole("button", { name: "提交举报" }).disabled).toBe(false);
    await push(transport, { type: "removed", conversationId: G1, seq: 1, recalled: true });
    await flush();
    expect(inDialog().getByText("这条消息已经看不到了，不能再举报。")).toBeTruthy();
    expect(inDialog().getByRole("button", { name: "提交举报" }).disabled).toBe(true);
    expect(note().value).toBe("他骂了人");
  });

  it("not while my report is on its way: its answer says how it went, and blocking is offered as ever", async () => {
    const answer = deferred();
    const transport = await openMessageReport(routes({ reportContent: vi.fn(() => answer.promise) }));
    await click(inDialog().getByRole("button", { name: "提交举报" }));
    await push(transport, { type: "removed", conversationId: G1, seq: 1 });
    await flush();
    expect(dialog()).toBeTruthy();
    await act(async () => answer.resolve({ id: "r1" }));
    await flush();
    expect(toastText()).toBe("已提交举报");
    expect(inDialog().getByRole("heading", { name: "要拉黑小安吗？" })).toBeTruthy();
  });
});

describe("a person's report from their contact card", () => {
  it("举报小安 beside 拉黑, the same dialog, then blocking offered", async () => {
    const api = routes();
    await openApp({ sync: () => syncOf([direct(D1, ANN, { lastSeq: 1, readSeq: 1 })], [wire(D1, 1, ANN, "早")]), social: { ...emptySocial(), friends: [PEOPLE[ANN]] }, api });
    await goContacts();
    await click(screen.getByText("小安", { selector: ".list-col .row-name" }));
    await click(screen.getByRole("button", { name: "举报小安" }));
    fireEvent.click(inDialog().getByRole("radio", { name: "泄露隐私" }));
    await click(inDialog().getByRole("button", { name: "提交举报" }));
    expect(api.reportContent).toHaveBeenCalledWith({ kind: "person", personId: ANN, reason: "privacy" });
    expect(inDialog().getByRole("heading", { name: "要拉黑小安吗？" })).toBeTruthy();
  });
});

describe("a message an operator removed", () => {
  it("reads 已被管理员移除 to everybody, and offers no 举报 or 复制", async () => {
    await openChat("周末小组", groupSync([wire(G1, 1, ANN, "", { removed: true })]), routes());
    const row = document.querySelector("li[data-msg]");
    expect(row.textContent).toContain("已被管理员移除");
    await rightClick(row.querySelector(".bubble"));
    expect(screen.queryByRole("menuitem", { name: "举报" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "复制" })).toBeNull();
  });
});

describe("a message removed while it is open (the `removed` push: the review of 2026-12-16, BLOCK 8)", () => {
  it("the copy held loses its words at once, and a quote of it in another message no longer shows them", async () => {
    const quoted = { seq: 1, visible: true, senderId: ANN, text: "过分的话", kind: "text" };
    const { transport } = await openChat("周末小组", groupSync([wire(G1, 1, ANN, "过分的话"), wire(G1, 2, BO, "回一句", { replyTo: quoted })]), routes());
    expect(document.querySelector(".main-col").textContent).toContain("过分的话");
    await push(transport, { type: "removed", conversationId: G1, seq: 1 });
    await flush();
    expect(document.querySelector("li[data-msg='m1']").textContent).toContain("已被管理员移除");
    expect(document.querySelector(".main-col").textContent).not.toContain("过分的话");
    expect(document.querySelector("li[data-msg='m2']").textContent).toContain("回一句");
  });
});
