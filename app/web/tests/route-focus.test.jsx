// @vitest-environment jsdom
// A change of page moves the focus to a sensible place and says where the person is, and the tab's title names the page.
// One column (375 px: the list and the page are shown one at a time, the other `display: none`): opening a conversation
// puts the focus on its heading, never on <body>; Back (the browser's or the page's own) puts it back on the row that opened
// it. Two columns: a chat opened to be written in has the cursor in its box (not one opened by a finger, nor on a touch screen: the row stays focused) and the page
// is announced instead. The details panel takes the focus when it
// opens and gives it back to 会话资料. jsdom draws nothing: the one-column layout is modelled by what is hidden.
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { ANN, BO, D1, G1, ME_ID, direct, emptySocial, group, syncOf, wire } from "./fixtures.js";
import { PEOPLE, flush, installBrowser, openApp, push } from "./harness.jsx";
import { installShell } from "./shell-fake.js";
import { COARSE_QUERY } from "../src/ui/pointer.js";
import { AuthRoot } from "../src/auth/AuthRoot.jsx";
import { ApiError } from "../src/api/http.js";

const sync = () =>
  syncOf([direct(D1, ANN, { lastSeq: 1, readSeq: 1 }), group(G1, { lastSeq: 1, readSeq: 1 })], [wire(D1, 1, ANN, "早"), wire(G1, 1, BO, "大家好")]);
const social = () => ({ ...emptySocial(), friends: [PEOPLE[ANN], PEOPLE[BO]] });

/** A window `width` wide: its media queries, and what the stylesheet hides in one column (the pane that is not shown). */
function windowOf(width, { touch = width <= 640 } = {}) {
  const holds = (query) => (query === COARSE_QUERY ? touch : width <= Number(/^\(max-width: (\d+)px\)$/.exec(query)?.[1] ?? 0));
  window.matchMedia = (query) => ({ matches: holds(query), media: query, addEventListener() {}, removeEventListener() {} });
  vi.spyOn(Element.prototype, "getClientRects").mockImplementation(function rects() {
    const app = this.closest?.(".app");
    if (!this.isConnected) return [];
    if (app && width <= 860) {
      const pane = app.dataset.pane;
      if (pane === "main" && this.closest(".list-col")) return [];
      if (pane === "list" && this.closest(".main-col")) return [];
    }
    return [{ top: 0 }];
  });
}
const row = (name) => screen.getByText(name, { selector: ".list-col .row-name" }).closest("button");
const press = async (el) => {
  el.focus();
  fireEvent.click(el);
  await flush();
};
const back = async () => {
  await act(async () => {
    window.history.back();
    await vi.advanceTimersByTimeAsync(60);
  });
  await flush();
};
const box = () => screen.getByLabelText("消息内容");
const announced = () => document.querySelector("[data-route-announcer]")?.textContent ?? null;

beforeEach(() => installBrowser());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete window.matchMedia;
});

describe("one column (375 px)", () => {
  beforeEach(() => windowOf(375));

  it("opening a conversation puts the focus on its heading; Back puts it back on the row that opened it", async () => {
    await openApp({ sync, social: social() });
    await press(row("小安"));
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).toBe(within(document.querySelector(".main-col")).getByRole("heading", { level: 2 }));
    expect(document.activeElement.textContent).toContain("小安");
    await back();
    expect(document.activeElement).toBe(row("小安"));
  });

  it("the page's own 返回列表 does the same, and so does every page pushed over a list (a contact's card)", async () => {
    await openApp({ sync, social: social() });
    await press(row("周末小组"));
    expect(document.activeElement.textContent).toContain("周末小组");
    await press(within(document.querySelector(".main-col")).getByRole("button", { name: "返回列表" }));
    expect(document.activeElement).toBe(row("周末小组"));
    await press(within(screen.getByRole("navigation", { name: "主导航" })).getByRole("button", { name: "通讯录" }));
    const card = screen.getByText("小安", { selector: ".list-col .row-name" }).closest("button");
    await press(card);
    expect(document.activeElement.tagName).toBe("H2");
    expect(document.activeElement.textContent).toContain("小安");
    await back();
    expect(document.activeElement).toBe(screen.getByText("小安", { selector: ".list-col .row-name" }).closest("button"));
  });

  it("会话资料 takes the focus to its heading, the chat under it is inert; closing it gives the focus back to 会话资料", async () => {
    await openApp({ sync, social: social() });
    await press(row("小安"));
    const opener = screen.getByRole("button", { name: "会话资料" });
    await press(opener);
    const side = document.querySelector(".side-col");
    expect(document.activeElement).toBe(within(side).getByRole("heading", { name: "会话资料" }));
    expect(document.querySelector(".main-col").hasAttribute("inert")).toBe(true);
    await press(within(side).getByRole("button", { name: "关闭" }));
    expect(document.querySelector(".main-col").hasAttribute("inert")).toBe(false);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "会话资料" }));
  });
});

describe("two columns (1280 px)", () => {
  beforeEach(() => windowOf(1280));

  it("a chat opened has the cursor in its box, after the words left in it, and the page is announced; 会话资料 takes the focus and gives it back", async () => {
    await openApp({ sync, social: social() });
    await press(row("小安"));
    expect(document.activeElement).toBe(box());
    expect(announced()).toBe("小安 · 消息");
    fireEvent.change(box(), { target: { value: "明天见" } });
    await press(row("周末小组"));
    expect(document.activeElement).toBe(box());
    expect(box().value).toBe("");
    await press(row("小安"));
    expect(document.activeElement).toBe(box());
    expect([box().value, box().selectionStart, box().selectionEnd]).toEqual(["明天见", 3, 3]);
    const opener = screen.getByRole("button", { name: "会话资料" });
    await press(opener);
    expect(document.activeElement).toBe(within(document.querySelector(".side-col")).getByRole("heading", { name: "会话资料" }));
    expect(document.querySelector(".main-col").hasAttribute("inert")).toBe(false);
    await back();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "会话资料" }));
  });

  it("a chat waited for that comes once another is open takes no cursor: what is being typed is not for it", async () => {
    const { env, transport } = await openApp({ sync: () => syncOf([group(G1, { lastSeq: 1, readSeq: 1 })], [wire(G1, 1, BO, "大家好")]), social: social() });
    const goTo = (name) => press(within(screen.getByRole("navigation", { name: "主导航" })).getByRole("button", { name }));
    const ask = async () => {
      await goTo("通讯录");
      await press(row("小安"));
      await press(screen.getByRole("button", { name: "发消息" }));
    };
    await ask();
    await goTo("消息");
    await press(row("周末小组"));
    expect(document.activeElement).toBe(box());
    document.activeElement.blur();
    env.sync = sync;
    await push(transport, { type: "conversation", id: D1 });
    await flush();
    expect(screen.getByRole("heading", { level: 2, name: /小安/ })).toBeTruthy();
    expect(document.activeElement).not.toBe(box());
    // One waited for on the page that asked: it is opened to be written in.
    cleanup();
    const again = await openApp({ sync: () => syncOf([]), social: social() });
    await ask();
    again.env.sync = sync;
    await push(again.transport, { type: "conversation", id: D1 });
    await flush();
    expect(document.activeElement).toBe(box());
  });

  it("the row of the chat that is open already, pressed again: the cursor is in its box, and nothing is said again", async () => {
    await openApp({ sync, social: social() });
    await press(row("小安"));
    document.querySelector("[data-route-announcer]").textContent = "";
    await press(row("小安"));
    expect(document.activeElement).toBe(box());
    expect(announced()).toBe("");
  });

  it("the Enter that opened it, still held down, does not send the words left in the box; a new one does", async () => {
    const { api } = await openApp({ sync, social: social() });
    await press(row("小安"));
    fireEvent.change(box(), { target: { value: "明天见" } });
    fireEvent.keyDown(box(), { key: "Enter", repeat: true });
    await flush();
    expect(api.sendMessage).not.toHaveBeenCalled();
    fireEvent.keyDown(box(), { key: "Enter" });
    await flush();
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("opened by a finger or a pen where the main pointer is a mouse: the row stays focused; by the mouse or a key after that, the cursor is in the box", async () => {
    await openApp({ sync, social: social() });
    const down = (el, pointerType) => fireEvent(el, Object.assign(new Event("pointerdown", { bubbles: true }), { pointerType }));
    for (const pointerType of ["touch", "pen"]) {
      down(row("小安"), pointerType);
      await press(row("小安"));
      expect(document.activeElement).toBe(row("小安"));
      expect(announced()).toContain("小安 · 消息");
      down(row("周末小组"), "mouse");
      await press(row("周末小组"));
      expect(document.activeElement).toBe(box());
    }
    down(row("小安"), "touch");
    await press(row("小安"));
    expect(document.activeElement).toBe(row("小安"));
    fireEvent.keyDown(row("周末小组"), { key: "Enter" });
    await press(row("周末小组"));
    expect(document.activeElement).toBe(box());
  });

  it("nor in our phone app on a wide tablet, whose web view may report no coarse pointer: the keyboard does not come up unasked", async () => {
    const shell = installShell();
    try {
      await openApp({ sync, social: social() });
      await press(row("小安"));
      expect(document.activeElement).toBe(row("小安"));
      expect(announced()).toBe("小安 · 消息");
    } finally {
      shell.remove();
    }
  });

  it("the focus stays where it is: on a touch screen, by Back, at a message a search found, in a chat with no box to write in, while something is being typed elsewhere", async () => {
    windowOf(1280, { touch: true });
    const searchAll = vi.fn(async () => ({ messages: [{ ...wire(D1, 1, ANN, "早"), conversationTitle: "小安" }], next: null }));
    const closed = "01J8Z0000000000000000000C9";
    const withClosed = () => {
      const all = sync();
      return { ...all, conversations: [...all.conversations, { ...direct(closed, BO, { lastSeq: 0, readSeq: 0 }), canSend: { ok: false, reason: "not_friends" } }] };
    };
    await openApp({ sync: withClosed, social: social(), api: { searchAll } });
    await press(row("小安"));
    expect(document.activeElement).toBe(row("小安"));
    expect(announced()).toBe("小安 · 消息");

    windowOf(1280);
    await press(row("周末小组"));
    await press(row("阿波"));
    expect(document.activeElement).toBe(row("阿波"));
    const rail = within(screen.getByRole("navigation", { name: "主导航" }));
    rail.getByRole("button", { name: /^消息/ }).focus();
    await back();
    expect(announced()).toContain("周末小组");
    expect(document.activeElement).toBe(rail.getByRole("button", { name: /^消息/ }));

    const search = screen.getByPlaceholderText("搜索联系人、群聊、聊天记录");
    search.focus();
    fireEvent.click(row("小安"));
    await flush();
    expect(document.activeElement).toBe(search);
    await press(row("周末小组"));
    fireEvent.change(search, { target: { value: "早" } });
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    const hit = document.querySelector(".list-col .rows-label ~ li button");
    await press(hit);
    expect(window.location.pathname).toBe(`/chat/${D1}`);
    expect(document.activeElement).toBe(hit);

    // (Words in another field of the chat, a search in it here: they are what the person is at.)
    fireEvent.change(search, { target: { value: "" } });
    await flush();
    await press(screen.getByRole("button", { name: "搜索本会话" }));
    fireEvent.change(screen.getByLabelText("在本会话中搜索"), { target: { value: "早" } });
    await press(row("小安"));
    expect(document.activeElement).toBe(row("小安"));
  });
});

describe("a group's 群资料 is that same panel, with an address of its own", () => {
  it.each([375, 1280])("%i px: it takes the focus to its heading and gives it back to the button that opened it, by its 关闭 and by Back; the chat under it stays as it was", async (width) => {
    windowOf(width);
    await openApp({ sync, social: social() });
    await press(row("周末小组"));
    const main = document.querySelector(".main-col");
    const box = screen.getByLabelText("消息内容");
    for (const close of [() => press(within(document.querySelector(".side-col")).getByRole("button", { name: "关闭" })), back]) {
      await press(screen.getByRole("button", { name: "群资料" }));
      expect(window.location.pathname).toBe(`/chat/${G1}/info`);
      expect(document.activeElement).toBe(within(document.querySelector(".side-col")).getByRole("heading", { name: "群资料" }));
      expect(main.hasAttribute("inert")).toBe(width === 375);
      await close();
      await act(async () => vi.advanceTimersByTimeAsync(60));
      expect(window.location.pathname).toBe(`/chat/${G1}`);
      expect(document.querySelector(".side-col")).toBeNull();
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "群资料" }));
    }
    // (The same box all along: what was being written in it is not lost.)
    expect(screen.getByLabelText("消息内容")).toBe(box);
  });

  it("its address opened as a link: the page is there, and its 关闭 is the chat", async () => {
    windowOf(375);
    window.history.replaceState(null, "", `/chat/${G1}/info`);
    await openApp({ sync, social: social() });
    const side = within(document.querySelector(".side-col"));
    expect(side.getByRole("heading", { name: "群资料" })).toBeTruthy();
    expect(side.getByText("共 3 位成员")).toBeTruthy();
    await press(side.getByRole("button", { name: "关闭" }));
    await act(async () => vi.advanceTimersByTimeAsync(60));
    expect(window.location.pathname).toBe(`/chat/${G1}`);
    expect(document.querySelector(".side-col")).toBeNull();
  });

  it("an entry from when a group had 会话资料 too draws 群资料", async () => {
    windowOf(1280);
    window.history.replaceState({ af: 1, index: 0, prev: null, path: `/chat/${G1}`, overlay: "details", layers: [], nav: {} }, "", `/chat/${G1}`);
    await openApp({ sync, social: social() });
    expect(window.location.pathname).toBe(`/chat/${G1}/info`);
    expect(within(document.querySelector(".side-col")).getByRole("heading", { name: "群资料" })).toBeTruthy();
  });

  it("an entry from when 群资料 had tabs opens the page, at the start and by Back", async () => {
    windowOf(1280);
    window.history.replaceState({ af: 1, index: 0, prev: null, path: `/chat/${G1}/info`, overlay: null, layers: [], nav: { agentTab: null, profileTab: "settings" } }, "", `/chat/${G1}/info`);
    await openApp({ sync, social: social() });
    const heading = () => within(document.querySelector(".side-col")).getByRole("heading", { name: "群资料" });
    expect(heading()).toBeTruthy();
    await press(row("小安"));
    expect(document.querySelector(".side-col")).toBeNull();
    await back();
    expect(window.location.pathname).toBe(`/chat/${G1}/info`);
    expect(heading()).toBeTruthy();
  });
});

describe("会话资料 beside the chat, or over it", () => {
  const openDetails = async (width) => {
    windowOf(width);
    await openApp({ sync, social: social() });
    await press(row("小安"));
    await press(screen.getByRole("button", { name: "会话资料" }));
    return document.querySelector(".main-col");
  };

  it("from 1100 px it stands beside the chat, which stays in use", async () => {
    expect((await openDetails(1100)).hasAttribute("inert")).toBe(false);
  });

  it("below that it lies over the chat, which is out of reach until it is closed: nothing under the panel takes the focus", async () => {
    const main = await openDetails(1099);
    expect(main.hasAttribute("inert")).toBe(true);
    await press(within(document.querySelector(".side-col")).getByRole("button", { name: "关闭" }));
    expect(main.hasAttribute("inert")).toBe(false);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "会话资料" }));
  });
});

describe("the tab's title follows the page", () => {
  beforeEach(() => windowOf(1280));

  it("a list, a conversation, its details, group info, a contact, a settings page", async () => {
    await openApp({ sync, social: social() });
    expect(document.title).toBe("消息 · Haiyo");
    await press(row("小安"));
    expect(document.title).toBe("小安 · 消息 · Haiyo");
    await press(screen.getByRole("button", { name: "会话资料" }));
    expect(document.title).toBe("会话资料 · 小安 · Haiyo");
    await press(row("周末小组"));
    expect(document.title).toBe("周末小组 · 消息 · Haiyo");
    await press(screen.getByRole("button", { name: "群资料" }));
    expect(document.title).toBe("群资料 · 周末小组 · Haiyo");
    const rail = within(screen.getByRole("navigation", { name: "主导航" }));
    await press(rail.getByRole("button", { name: /^通讯录/ }));
    expect(document.title).toBe("通讯录 · Haiyo");
    await press(screen.getByText("阿波", { selector: ".list-col .row-name" }).closest("button"));
    expect(document.title).toBe("阿波 · 通讯录 · Haiyo");
    await press(rail.getByRole("button", { name: /^设置/ }));
    expect(document.title).toBe("设置 · Haiyo");
    await press(screen.getByText("模型供应商", { selector: ".list-col .row-name" }).closest("button"));
    expect(document.title).toBe("模型供应商 · 设置 · Haiyo");
  });

  const unread = () =>
    syncOf([direct(D1, ANN, { lastSeq: 1, readSeq: 1 }), group(G1, { lastSeq: 3, readSeq: 1, unread: 2 })], [wire(D1, 1, ANN, "早"), wire(G1, 1, BO, "大家好"), wire(G1, 2, BO, "在吗"), wire(G1, 3, BO, "好吧")]);

  it("the number of unread messages is in front of it, as at 消息 in the rail; a new message changes it and says nothing", async () => {
    const { transport } = await openApp({ sync: unread, social: social() });
    const rail = within(screen.getByRole("navigation", { name: "主导航" }));
    const inRail = () => rail.getByRole("button", { name: /^消息/ }).querySelector(".badge")?.textContent;
    expect(document.title).toBe("(2) 消息 · Haiyo");
    expect(inRail()).toBe("2");
    await press(row("小安"));
    expect(document.title).toBe("(2) 小安 · 消息 · Haiyo");
    expect(announced()).toBe("小安 · 消息");
    const said = vi.fn();
    const watch = new MutationObserver(said);
    watch.observe(document.querySelector("[data-route-announcer]"), { childList: true, characterData: true, subtree: true });
    await push(transport, { type: "message", message: wire(G1, 4, BO, "都不在") });
    expect(document.title).toBe("(3) 小安 · 消息 · Haiyo");
    expect(inRail()).toBe("3");
    expect(said).not.toHaveBeenCalled();
    watch.disconnect();
    await push(transport, { type: "read", conversationId: G1, principalId: ME_ID, seq: 4 });
    expect(document.title).toBe("小安 · 消息 · Haiyo");
  });

  /** What a browser's tab shows: the name of the history's entry it is at. An entry takes a title when that changes, a new one its neighbour's. */
  function browserTab() {
    const names = new Map([[0, document.title]]);
    const at = () => window.history.state?.index ?? 0;
    const { get, set } = Object.getOwnPropertyDescriptor(Document.prototype, "title");
    Object.defineProperty(document, "title", {
      configurable: true,
      get: () => get.call(document),
      set: (title) => {
        if (title !== get.call(document)) names.set(at(), title);
        set.call(document, title);
      },
    });
    const pushState = window.history.pushState.bind(window.history);
    vi.spyOn(window.history, "pushState").mockImplementation((...args) => {
      const left = names.get(at());
      pushState(...args);
      names.set(at(), left);
    });
    return { names: () => [...names].sort(([a], [b]) => a - b).map(([, name]) => name), shows: () => names.get(at()) };
  }

  it("is written when the page or the number changes, and again back at a page of the history, which kept the number of then", async () => {
    const tab = browserTab();
    try {
      const { transport } = await openApp({ sync: unread, social: social() });
      expect(tab.shows()).toBe("(2) 消息 · Haiyo");
      await press(row("小安"));
      await press(screen.getByRole("button", { name: "会话资料" }));
      expect(tab.names()).toEqual(["(2) 消息 · Haiyo", "(2) 小安 · 消息 · Haiyo", "(2) 会话资料 · 小安 · Haiyo"]);
      // A dialog has an entry of its own over the page's: closed, the tab is back at the page's, whose title did not change meanwhile.
      await press(screen.getByRole("button", { name: "拉黑" }));
      await push(transport, { type: "read", conversationId: G1, principalId: ME_ID, seq: 3 });
      expect(tab.shows()).toBe("会话资料 · 小安 · Haiyo");
      await back();
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(tab.shows()).toBe("会话资料 · 小安 · Haiyo");
      await push(transport, { type: "message", message: wire(G1, 4, BO, "都不在") });
      await back();
      expect(tab.shows()).toBe("(1) 小安 · 消息 · Haiyo");
    } finally {
      delete document.title;
    }
  });

  it("an account screen: its own title (登录 Haiyo is already the product's)", { timeout: 15000 }, async () => {
    vi.useRealTimers();
    history.replaceState(null, "", "/register");
    const api = { getMe: vi.fn(async () => Promise.reject(new ApiError(401, "unauthenticated"))) };
    render(<AuthRoot api={api} createLayer={() => ({ start() {}, stop() {}, onSignedOut: () => () => {} })}>{() => null}</AuthRoot>);
    // (The account screens load lazily: on a busy machine that takes longer than the default wait, as tests/auth-app.test.jsx says.)
    await screen.findByRole("heading", { name: "注册账号" }, { timeout: 5000 });
    // (The title and the focus are set by the screen's effects, which may run after its heading is found: waited for, not raced —
    // W1 fix round 1, finding 10.)
    await waitFor(() => expect(document.title).toBe("注册账号 · Haiyo"), { timeout: 5000 });
    fireEvent.click(screen.getByRole("link", { name: /去登录/ }));
    await screen.findByRole("heading", { name: "登录 Haiyo" }, { timeout: 5000 });
    await waitFor(() => expect(document.title).toBe("登录 Haiyo"), { timeout: 5000 });
    // A change of screen puts the focus on its heading (the link that was pressed is gone with the old screen).
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("heading", { name: "登录 Haiyo" })), { timeout: 5000 });
  });
});
