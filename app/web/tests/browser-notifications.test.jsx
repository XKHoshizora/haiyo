// @vitest-environment jsdom
// Notifications in a browser, as a person meets them: the bar over the chat list, 设置 → 通知, a notification that goes once it is read, a click
// on one, and the sign-out. What stands behind them: tests/web-push.test.js.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { startWebPush, webPushSessionEnded } from "../src/shell/webPush.js";
import { ANN, BO, D1, ME, apiError, deferred, direct, syncOf, wire } from "./fixtures.js";
import { D2, click, flush, goChats, goContacts, installBrowser, openApp, push, rowNames } from "./harness.jsx";
import { KEY, fakeWebPushApi, installBrowserPush } from "./web-push-fake.js";

const BLOCKED = "浏览器拦住了提醒。点地址栏旁边的图标，把「通知」改成「允许」。";
const FAILED = "这个浏览器现在收不到提醒。";
let browser;
let session;
let readOnly;

const chats = () => syncOf([direct(D1, ANN, { lastSeq: 3, readSeq: 1 }), direct(D2, BO, { lastSeq: 9, readSeq: 9 })], [wire(D1, 3, ANN, "在吗"), wire(D2, 9, BO, "好")]);
const open = async ({ permission = "default", answer = "granted", sync = chats, site = () => ({ webPushKey: KEY }), ...rest } = {}) => {
  browser = installBrowserPush({ permission, answer });
  session = fakeWebPushApi(browser, { signOut: vi.fn(async () => (browser.order.push("sign out"), { success: true })) });
  startWebPush();
  readOnly = { getMe: vi.fn(async () => ({ ...ME, notificationDetail: "full" })) };
  const app = await openApp({ sync, site, session, api: readOnly, ...rest });
  await flush();
  return app;
};
const bar = () => document.querySelector(".notify-bar");
const inBar = (name) => within(bar()).getByRole("button", { name });
const goSettings = async () => {
  fireEvent.click(within(screen.getByRole("navigation", { name: "主导航" })).getByRole("button", { name: /^设置/ }));
  await flush();
};
const labels = () => [...document.querySelectorAll(".list-col .rows-label")].map((x) => x.textContent);
const setting = () => document.querySelector(".list-col .rows .notify-line");
const inSetting = (name) => within(setting()).getByRole("button", { name });
const detail = () => screen.queryByRole("radiogroup", { name: "通知里显示什么" });

beforeEach(() => {
  localStorage.clear();
  installBrowser();
});
afterEach(async () => {
  cleanup();
  webPushSessionEnded();
  await flush();
  browser.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("the bar over the chat list", () => {
  it("offers it in one line between the list's head and the chats; 打开 is the one press", async () => {
    await open();
    expect(bar().querySelector("span").textContent).toBe("有新消息时提醒我");
    expect(bar().nextElementSibling.className).toBe("rows");
    expect(within(bar()).getAllByRole("button").map((b) => b.getAttribute("aria-label") ?? b.textContent)).toEqual(["打开", "关闭"]);
    expect(inBar("打开").getAttribute("aria-describedby")).toBe(bar().querySelector("span").id);
    await click(inBar("打开"));
    expect(browser.order).toEqual(["ask", "register", "subscribe", "POST"]);
    expect(bar()).toBeNull();
  });

  it("stays until it is on, and cannot be pressed twice meanwhile", async () => {
    await open();
    const reached = deferred();
    browser.reach = () => reached.promise;
    await click(inBar("打开"));
    expect(inBar("打开").getAttribute("aria-disabled")).toBe("true");
    await click(inBar("打开"));
    expect(browser.order.filter((x) => x === "ask")).toHaveLength(1);
    await act(async () => reached.resolve());
    await flush();
    expect(bar()).toBeNull();
  });

  it("the browser cannot be reached: it says so, 重试 tries again", async () => {
    await open();
    browser.reach = async () => Promise.reject(new Error("push service error"));
    await click(inBar("打开"));
    expect(within(bar()).getByRole("status").textContent).toBe(FAILED);
    browser.reach = async () => {};
    await click(inBar("重试"));
    expect(bar()).toBeNull();
  });

  it("refused: it says how to allow it, with nothing to press but ×", async () => {
    await open({ answer: "denied" });
    await click(inBar("打开"));
    expect(within(bar()).getByRole("status").textContent).toBe(BLOCKED);
    expect(within(bar()).getAllByRole("button")).toEqual([inBar("关闭")]);
    await click(inBar("关闭"));
    expect(bar()).toBeNull();
  });

  it("closed once, it never comes back in this browser", async () => {
    await open();
    await click(inBar("关闭"));
    expect(bar()).toBeNull();
    await goContacts();
    await goChats();
    expect(bar()).toBeNull();
    cleanup();
    browser.remove();
    await open();
    expect(rowNames()).toHaveLength(2);
    expect(bar()).toBeNull();
  });

  it.each([
    ["allowed already", { permission: "granted" }],
    ["refused already", { permission: "denied" }],
    ["an older service", { site: () => ({}) }],
    ["no chat yet", { sync: () => syncOf([]) }],
  ])("is not there: %s", async (_name, options) => {
    await open(options);
    expect(bar()).toBeNull();
  });

  it("never pushes a list down that is drawn: what is learned later waits until the list is shown again", async () => {
    const answer = deferred();
    await open({ site: () => answer.promise });
    expect(rowNames()).toHaveLength(2);
    await act(async () => answer.resolve({ webPushKey: KEY }));
    await flush();
    expect(bar()).toBeNull();
    await goContacts();
    await goChats();
    expect(bar()).not.toBeNull();
  });
});

describe("设置 → 通知 in a browser", () => {
  it("打开, then what a notification shows is asked; 关闭 takes both back", async () => {
    await open();
    await goSettings();
    expect(labels()).toContain("通知");
    expect(setting().textContent).toBe("新消息提醒打开");
    expect(detail()).toBeNull();
    const button = inSetting("打开");
    await click(button);
    expect(setting().textContent).toBe("新消息提醒关闭");
    expect(inSetting("关闭")).toBe(button);
    expect(detail()).not.toBeNull();
    await click(button);
    expect(setting().textContent).toBe("新消息提醒打开");
    expect(detail()).toBeNull();
    expect(browser.order.slice(-2)).toEqual(["DELETE", "unsubscribe 1"]);
  });

  it("turned off here: the bar does not ask for it either", async () => {
    await open({ permission: "granted" });
    await goSettings();
    await click(inSetting("关闭"));
    await goChats();
    expect(bar()).toBeNull();
  });

  it("blocked in the browser: how to allow it; it follows when that is done, with nothing more to press", async () => {
    await open({ permission: "denied" });
    await goSettings();
    expect(setting().textContent).toBe(BLOCKED);
    expect(within(setting()).queryByRole("button")).toBeNull();
    await act(async () => browser.allow("granted"));
    await flush();
    expect(setting().textContent).toBe("新消息提醒关闭");
  });

  it("not to be reached: said, with 重试", async () => {
    await open({ site: () => ({}) });
    expect(labels()).not.toContain("通知");
    cleanup();
    browser.remove();
    browser = null;
    await open();
    browser.reach = async () => Promise.reject(new Error("push service error"));
    await goSettings();
    await click(inSetting("打开"));
    expect(setting().textContent).toBe(`${FAILED}重试`);
    expect(detail()).toBeNull();
  });

  it("a browser that cannot: neither the heading nor a question", async () => {
    await open({ site: () => ({}) });
    await goSettings();
    expect(labels()).toContain("关于");
    expect(labels()).not.toContain("通知");
    expect(detail()).toBeNull();
  });
});

describe("reading clears", () => {
  const shown = (data) => browser.show({ title: "小安", body: "在吗", ...data });
  const standing = () => browser.shown.map((n) => n.data.tag);

  it("one of a message goes once my read mark reaches it, read elsewhere too; one of a later message stays", async () => {
    const app = await open({ permission: "granted" });
    shown({ tag: D1, seq: 3, path: `/chat/${D1}` });
    shown({ tag: D2, seq: 12, path: `/chat/${D2}` });
    await push(app.transport, { type: "read", conversationId: D1, principalId: ME.id, seq: 2 });
    expect(standing()).toEqual([D1, D2]);
    await push(app.transport, { type: "read", conversationId: D1, principalId: ME.id, seq: 3 });
    expect(standing()).toEqual([D2]);
  });

  it("one of a message I cleared goes, also when I cleared the chat on another device; one of a later message stays", async () => {
    let cleared = {};
    const app = await open({ permission: "granted", sync: () => syncOf([direct(D1, ANN, { lastSeq: 3, readSeq: 1, ...cleared }), direct(D2, BO, { lastSeq: 9, readSeq: 9 })], cleared.clearedSeq ? [] : [wire(D1, 3, ANN, "在吗")]) });
    shown({ tag: D1, seq: 3, path: `/chat/${D1}` });
    shown({ tag: D1, seq: 4, path: `/chat/${D1}` });
    cleared = { clearedSeq: 3 };
    await push(app.transport, { type: "conversation", id: D1 });
    await flush();
    expect(browser.shown.map((n) => n.data.seq)).toEqual([4]);
  });

  it("one of a recalled message goes, unread as it is, also when it is shown after the recall was heard; the next one's stays", async () => {
    const app = await open({ permission: "granted" });
    shown({ tag: D1, seq: 90, path: `/chat/${D1}` });
    shown({ tag: D2, seq: 91, path: `/chat/${D2}` });
    await push(app.transport, { type: "removed", conversationId: D1, seq: 90, recalled: true });
    expect(standing()).toEqual([D2]);
    shown({ tag: D1, seq: 90, path: `/chat/${D1}` });
    shown({ tag: D1, seq: 92, path: `/chat/${D1}` });
    await act(async () => browser.say({ type: "shown" }));
    await flush();
    expect(browser.shown.map((n) => n.data.seq)).toEqual([91, 92]);
  });

  it("recalled while the page lies behind other windows: what stands there says so and stays, until the person is back", async () => {
    const app = await open({ permission: "granted" });
    document.hasFocus.mockReturnValue(false);
    await push(app.transport, { type: "removed", conversationId: D1, seq: 90, recalled: true });
    shown({ tag: D1, seq: 90, body: "一条消息已撤回", path: `/chat/${D1}` });
    await act(async () => browser.say({ type: "shown" }));
    await flush();
    expect(standing()).toEqual([D1]);
    document.hasFocus.mockReturnValue(true);
    await act(async () => window.dispatchEvent(new Event("focus")));
    await flush();
    expect(standing()).toEqual([]);
  });

  it("read before it was even shown: the worker says that it was, and it goes", async () => {
    await open({ permission: "granted" });
    shown({ tag: D2, seq: 9, path: `/chat/${D2}` });
    shown({ tag: D1, seq: 3, path: `/chat/${D1}` });
    await act(async () => browser.say({ type: "shown" }));
    await flush();
    expect(standing()).toEqual([D1]);
  });

  it("one without a number goes when what it points to is opened, not for having nothing unread", async () => {
    await open({ permission: "granted" });
    shown({ tag: "requests", path: "/contacts" });
    shown({ tag: D2, path: `/chat/${D2}` });
    await act(async () => browser.say({ type: "shown" }));
    await flush();
    expect(standing()).toEqual(["requests", D2]);
    await goContacts();
    expect(standing()).toEqual([D2]);
    await goChats();
    await click("阿波");
    expect(standing()).toEqual([]);
  });

  it("a page that lies behind other windows has not been looked at: it goes when the person is back", async () => {
    await open({ permission: "granted" });
    await goContacts();
    document.hasFocus.mockReturnValue(false);
    shown({ tag: "requests", path: "/contacts" });
    await act(async () => browser.say({ type: "shown" }));
    await flush();
    expect(standing()).toEqual(["requests"]);
    document.hasFocus.mockReturnValue(true);
    await act(async () => window.dispatchEvent(new Event("focus")));
    await flush();
    expect(standing()).toEqual([]);
  });
});

describe("a click on a notification, and leaving", () => {
  it("the chat opens in the window that is there", async () => {
    await open({ permission: "granted" });
    await act(async () => browser.say({ type: "open", path: `/chat/${D1}` }));
    await flush();
    expect(location.pathname).toBe(`/chat/${D1}`);
  });

  it("退出登录: this browser is let go and what is shown closes before the session ends; one that fails puts it back", async () => {
    const app = await open({ permission: "granted" });
    browser.show({ tag: D1, seq: 3 });
    browser.order.length = 0;
    session.signOut.mockImplementationOnce(async () => (browser.order.push("sign out"), Promise.reject(apiError(500, "internal"))));
    await goSettings();
    const leave = async () => {
      const buttons = screen.getAllByRole("button", { name: "退出登录" });
      await click(buttons[0]);
      const sure = document.querySelector('[role="dialog"]');
      if (sure) await click(within(sure).getByRole("button", { name: "退出登录" }));
    };
    await leave();
    expect(browser.order).toEqual(["DELETE", "unsubscribe 1", "sign out", "register", "subscribe", "POST"]);
    expect(browser.shown).toEqual([]);
    browser.order.length = 0;
    await leave();
    expect(browser.order.slice(0, 3)).toEqual(["DELETE", "unsubscribe 2", "sign out"]);
    expect(browser.subscription).toBeNull();
    expect(app.layer).toBeTruthy();
  });
});
