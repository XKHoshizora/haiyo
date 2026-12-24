// @vitest-environment jsdom
// The phone layout in the DOM: below 641px the rail is a bottom tab bar on the top-level list pages and is gone inside a
// conversation; wider screens are untouched. (How it looks is pinned by tests/mobile-styles.test.js and e2e/mobile.spec.mjs.)
import React, { useLayoutEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { A1, AG1, ANN, D1, G1, MODELS, PRINCIPALS, agentConv, agentOf, agentPrincipal, apiError, deferred, direct, fakeTimers, fakeTransport, group, syncOf, wire } from "./fixtures.js";
import Shell from "../src/AppShell.jsx";
import { StoreProvider, createDataLayer } from "../src/data/store.jsx";
import { elapse, flush, goContacts, installBrowser, openApp, toastText } from "./harness.jsx";
import { installShell } from "./shell-fake.js";
import { COARSE_QUERY, PHONE_QUERY } from "../src/ui/pointer.js";
import { AvatarDialog } from "../src/pages/AvatarDialog.jsx";

/** A window whose media queries answer from `on` (the queries that match). */
function media(on) {
  window.matchMedia = (query) => ({ matches: on.includes(query), media: query, addEventListener() {}, removeEventListener() {} });
}

beforeEach(() => installBrowser());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete window.matchMedia;
});

const sync = () => syncOf([direct(D1, ANN, { lastSeq: 3, readSeq: 1, unread: 2 })], [wire(D1, 1, ANN, "早"), wire(D1, 2, ANN, "在吗"), wire(D1, 3, ANN, "喂")]);
const bar = () => screen.queryByRole("navigation", { name: "主导航" });

describe("on a phone", () => {
  beforeEach(() => media([PHONE_QUERY, COARSE_QUERY]));

  it("the conversation list has the four entries along the bottom, the unread badge on 消息, no brand mark and no avatar entry", async () => {
    await openApp({ sync });
    expect(bar()).toBeTruthy();
    expect(document.querySelector(".app").dataset.tabbar).toBe("on");
    const names = within(bar()).getAllByRole("button").map((b) => b.textContent.replace(/\d+/g, ""));
    expect(names).toEqual(["消息", "通讯录", "Agent", "设置"]);
    expect(within(bar()).getByRole("button", { name: "消息，2 条未读" }).getAttribute("aria-current")).toBe("page");
    expect(bar().querySelector(".badge").textContent).toBe("2");
    expect(bar().querySelector(".brand-mark")).toBeNull();
    expect(bar().querySelector(".rail-me")).toBeNull();
    // The header already says the name.
    expect(document.querySelector(".list-head .brand-name")).toBeTruthy();
  });

  it("a reload inside a chat: the FIRST committed render is already the chat's — no list pane, no tab bar — before anything has been synced", () => {
    history.replaceState(null, "", `/chat/${D1}`);
    const seen = [];
    // (A sibling's layout effect runs in the commit that put the shell on the page, before any effect of the shell's own.)
    function Probe() {
      useLayoutEffect(() => {
        const app = document.querySelector(".app");
        seen.push({ pane: app?.dataset.pane, tabbar: app?.dataset.tabbar, bar: Boolean(bar()), list: Boolean(document.querySelector(".list-col .row, .list-col .list-head")) && app?.dataset.pane === "list" });
      }, []);
      return null;
    }
    const layer = createDataLayer({ transport: fakeTransport({ sync: () => syncOf([]) }), api: {}, timers: fakeTimers(), now: () => 0, random: () => 0.5, uuid: () => "tx" });
    render(
      <StoreProvider dataLayer={layer}>
        <Shell />
        <Probe />
      </StoreProvider>,
    );
    expect(seen).toEqual([{ pane: "main", tabbar: "off", bar: false, list: false }]);
    // Not yet synced: the chat's own shell — its header with 返回列表, and the list's own loading line inside it — never the "choose a chat" text.
    const main = within(document.querySelector(".main-col"));
    expect(main.getByRole("button", { name: "返回列表" })).toBeTruthy();
    expect(main.getByRole("status").textContent).toBe("正在读取…");
    expect(document.querySelector(".main-col").textContent).not.toContain("选择一个会话开始聊天");
  });

  it("a reload inside a chat whose first sync fails: the connection state shows inside the chat, and 返回列表 reaches the list with its tab bar", async () => {
    history.replaceState(null, "", `/chat/${D1}`);
    await openApp({
      sync: () => {
        throw apiError(0, "network_error");
      },
    });
    const main = within(document.querySelector(".main-col"));
    expect(main.getByRole("status").textContent).toContain("连不上服务，正在重试…");
    expect(main.getByRole("button", { name: "立即重试" })).toBeTruthy();
    expect(bar()).toBeNull();
    fireEvent.click(main.getByRole("button", { name: "返回列表" }));
    await flush();
    expect(location.pathname).toBe("/");
    expect(document.querySelector(".app").dataset.pane).toBe("list");
    expect(bar()).toBeTruthy();
  });

  it("a reload at a chat the sync then shows is not mine: today's fallback — the list, the tab bar, and the notice", async () => {
    history.replaceState(null, "", "/chat/00000000-0000-4000-8000-00000000dead");
    const answer = deferred();
    await openApp({ sync: () => answer.promise });
    expect(document.querySelector(".app").dataset.pane).toBe("main");
    await act(async () => answer.resolve(sync()));
    await flush();
    expect(document.querySelector(".app").dataset.pane).toBe("list");
    expect(bar()).toBeTruthy();
    expect(location.pathname).toBe("/");
    expect(toastText()).toBeTruthy();
  });

  it("the 设置 list reads as a list: a row for each entry (the three public pages last) with a chevron, no 「快捷入口」 label", async () => {
    await openApp({ sync });
    fireEvent.click(within(bar()).getByRole("button", { name: "设置" }));
    await flush();
    const rows = [...document.querySelectorAll(".list-col .row.slim")].filter((r) => !r.classList.contains("danger-row"));
    expect(rows.map((r) => r.querySelector(".row-name").textContent)).toEqual(["我的资料", "模型供应商", "用量与余额", "别人怎么用我的 Agent", "记忆宫殿", "拉黑", "服务条款", "隐私政策", "联系我们"]);
    for (const row of rows) expect(row.querySelector("svg.row-chevron")).toBeTruthy();
    expect(document.querySelector(".list-col").textContent).not.toContain("快捷入口");
  });

  it("a header whose title grows after the chat is open (a rename, a late load) keeps the list at its newest message", async () => {
    const observers = [];
    globalThis.ResizeObserver = class {
      constructor(callback) {
        this.callback = callback;
        observers.push(this);
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    try {
      await openApp({ sync });
      fireEvent.click(document.querySelector(".list-col .row"));
      await flush();
      const list = document.querySelector("ol.messages");
      let top = 0;
      Object.defineProperty(list, "scrollHeight", { configurable: true, value: 900 });
      Object.defineProperty(list, "scrollTop", { configurable: true, get: () => top, set: (v) => (top = v) });
      expect(observers.length).toBeGreaterThan(0);
      top = 100; // (the header grew: the list shrank under a position that was the bottom)
      act(() => observers.forEach((o) => o.callback([])));
      expect(top).toBe(900);
    } finally {
      delete globalThis.ResizeObserver;
    }
  });

  it("is gone inside a conversation, and back with the list", async () => {
    await openApp({ sync });
    fireEvent.click(document.querySelector(".list-col .row"));
    await flush();
    expect(bar()).toBeNull();
    expect(document.querySelector(".app").dataset.tabbar).toBe("off");
    fireEvent.click(screen.getByRole("button", { name: "返回列表" }));
    await flush();
    expect(bar()).toBeTruthy();
  });

  it("switches tabs; 设置 lands on the settings list, not on a page", async () => {
    await openApp({ sync });
    await goContacts();
    expect(within(bar()).getByRole("button", { name: /^通讯录/ }).getAttribute("aria-current")).toBe("page");
    expect(bar()).toBeTruthy();
    fireEvent.click(within(bar()).getByRole("button", { name: /^设置/ }));
    await flush();
    expect(document.querySelector(".app").dataset.pane).toBe("list");
    expect(bar()).toBeTruthy();
    expect(document.querySelector(".list-col .settings-me")).toBeTruthy();
    // A settings page is a pushed page: no bar, a back button.
    fireEvent.click(screen.getByText("模型供应商", { selector: ".list-col .row-name" }));
    await flush();
    expect(bar()).toBeNull();
  });
});

// A tab is its section's list wherever one pane shows at a time (a phone, one column); where two show, it is the section's last page.
const ONE_COLUMN = "(max-width: 860px)";
const syncWithAgent = () =>
  syncOf(
    [direct(D1, ANN, { lastSeq: 1, readSeq: 1 }), agentConv(A1, AG1)],
    [wire(D1, 1, ANN, "早"), wire(A1, 1, AG1, "你好")],
    [...PRINCIPALS, agentPrincipal(AG1, "helper", "小助手")],
  );
const openWithAgent = () => openApp({ sync: syncWithAgent, handlers: { agents: () => ({ agents: [agentOf(AG1)] }), models: () => MODELS } });
const tab = (name) => within(bar()).getByRole("button", { name });
const press = async (el) => {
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
const path = () => window.location.pathname;
const pane = () => document.querySelector(".app").dataset.pane;
const listNames = () => [...document.querySelectorAll(".list-col .row-name")].map((x) => x.textContent);

describe("a tab on a phone is its section's list", () => {
  beforeEach(() => media([PHONE_QUERY, COARSE_QUERY, ONE_COLUMN]));

  it("a chat opened from the Agent section: Back twice is the Agent list with the tab bar, and 消息 is the conversation list — not that chat again", async () => {
    await openWithAgent();
    await press(tab(/^Agent/));
    await press(screen.getByText("小助手", { selector: ".list-col .row-name" }));
    expect(path()).toBe(`/agents/${AG1}`);
    await press(screen.getByRole("tab", { name: "参与的会话" }));
    await press(screen.getByRole("button", { name: "进入查看" }));
    expect(path()).toBe(`/chat/${A1}`);
    expect(bar()).toBeNull();
    await back();
    await back();
    expect(path()).toBe("/agents");
    expect(bar()).toBeTruthy();
    await press(tab(/^消息/));
    expect(path()).toBe("/");
    expect(pane()).toBe("list");
    expect(bar()).toBeTruthy();
    expect(listNames()).toEqual(expect.arrayContaining(["小安", "小助手"]));
    expect(tab(/^消息/).getAttribute("aria-current")).toBe("page");
    // Tapped again: still the list, and no new entry.
    const index = window.history.state.index;
    await press(tab(/^消息/));
    expect(path()).toBe("/");
    expect(pane()).toBe("list");
    expect(window.history.state.index).toBe(index);
    // One Back is the Agent list it was tapped from.
    await back();
    expect(path()).toBe("/agents");
    expect(bar()).toBeTruthy();
  });
});

describe("a section's entry in one column (641 to 860 px: the rail stays on the left)", () => {
  beforeEach(() => media([ONE_COLUMN]));

  it("消息 is the conversation list, from another section and from inside a conversation", async () => {
    await openWithAgent();
    await press(screen.getByText("小安", { selector: ".list-col .row-name" }));
    expect(path()).toBe(`/chat/${D1}`);
    await press(tab(/^通讯录/));
    expect(path()).toBe("/contacts");
    await press(tab(/^消息/));
    expect(path()).toBe("/");
    expect(pane()).toBe("list");
    await press(screen.getByText("小安", { selector: ".list-col .row-name" }));
    await press(tab(/^消息/));
    expect(path()).toBe("/");
    expect(pane()).toBe("list");
  });
});

describe("the layout changes with a conversation open (a window made narrower, a phone turned)", () => {
  let now;
  let listeners;
  beforeEach(() => {
    now = [];
    listeners = new Set();
    window.matchMedia = (query) => ({
      get matches() {
        return now.includes(query);
      },
      media: query,
      addEventListener: (_type, listener) => listeners.add(listener),
      removeEventListener: (_type, listener) => listeners.delete(listener),
    });
  });
  const layout = async (queries) => {
    now = queries;
    await act(async () => listeners.forEach((listener) => listener()));
    await flush();
  };

  it("wide → a phone: the conversation fills the screen without the tab bar, 返回列表 is the list with it, and 消息 from another tab is the list; wide again, 消息 is a section's last page as before", async () => {
    await openWithAgent();
    await press(screen.getByText("小安", { selector: ".list-col .row-name" }));
    expect(path()).toBe(`/chat/${D1}`);
    await layout([PHONE_QUERY, COARSE_QUERY, ONE_COLUMN]);
    // Nothing moved: the same address, drawn as a phone draws it.
    expect(path()).toBe(`/chat/${D1}`);
    expect(pane()).toBe("main");
    expect(bar()).toBeNull();
    await press(screen.getByRole("button", { name: "返回列表" }));
    // (The list is the entry below: its own back is the browser's, which answers a moment later.)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60);
    });
    await flush();
    expect(path()).toBe("/");
    expect(bar()).toBeTruthy();
    await press(tab(/^通讯录/));
    await press(tab(/^消息/));
    expect(path()).toBe("/");
    expect(pane()).toBe("list");
    // Wide again, with a conversation open and another section visited: 消息 is that conversation.
    await press(screen.getByText("小安", { selector: ".list-col .row-name" }));
    await layout([]);
    expect(path()).toBe(`/chat/${D1}`);
    await press(tab(/^通讯录/));
    await press(tab(/^消息/));
    expect(path()).toBe(`/chat/${D1}`);
  });

  it("wide → one column with a conversation open: the rail is still beside it, and 消息 there is the list", async () => {
    await openWithAgent();
    await press(screen.getByText("小安", { selector: ".list-col .row-name" }));
    await layout([ONE_COLUMN]);
    expect(path()).toBe(`/chat/${D1}`);
    expect(bar()).toBeTruthy();
    await press(tab(/^消息/));
    expect(path()).toBe("/");
    expect(pane()).toBe("list");
  });
});

describe("on a tablet or a desktop", () => {
  it("a section's entry is its last page: 消息 returns to the conversation that was open", async () => {
    await openWithAgent();
    await press(screen.getByText("小安", { selector: ".list-col .row-name" }));
    await press(tab(/^通讯录/));
    await press(tab(/^消息/));
    expect(path()).toBe(`/chat/${D1}`);
    expect(pane()).toBe("main");
  });

  it("nothing changes: the rail with the brand mark and the avatar stays, also inside a conversation", async () => {
    media([COARSE_QUERY]); // a touch tablet: wide
    await openApp({ sync });
    expect(bar().querySelector(".brand-mark")).toBeTruthy();
    expect(bar().querySelector(".rail-me")).toBeTruthy();
    expect(document.querySelector(".app").dataset.tabbar).toBe("off");
    fireEvent.click(document.querySelector(".list-col .row"));
    await flush();
    expect(bar()).toBeTruthy();
  });

  it("设置 is its list at every width; the profile is drawn beside it by default (no width in what the page is)", async () => {
    await openApp({ sync });
    fireEvent.click(within(bar()).getByRole("button", { name: /^设置/ }));
    await flush();
    expect(document.querySelector(".app").dataset.pane).toBe("list");
    expect(document.querySelector(".main-col").textContent).toContain("我的资料");
    expect(window.location.pathname).toBe("/settings");
  });

});

describe("hints for a keyboard and a mouse", () => {
  const composerHint = () => document.querySelector(".composer-hint")?.textContent ?? "";

  async function openComposer() {
    const { api } = await openApp({ sync });
    fireEvent.click(document.querySelector(".list-col .row"));
    await flush();
    return { box: screen.getByLabelText("消息内容"), send: api.sendMessage };
  }

  it.each([
    ["a phone browser", [PHONE_QUERY, COARSE_QUERY], false],
    ["the iOS app before hello, even when the web view reports no coarse pointer", [PHONE_QUERY], true],
  ])("Return starts another line and only the button sends in %s", async (_where, queries, inApp) => {
    media(queries);
    const shell = inApp ? installShell({ hello: () => new Promise(() => {}) }) : null;
    try {
      const { box, send } = await openComposer();
      expect(composerHint()).toBe("");
      fireEvent.change(box, { target: { value: "1" } });
      // jsdom does not edit a textarea for an uncancelled key. Check that Return belongs to the browser, then give
      // React the edit the browser makes for it (e2e/mobile.spec.mjs checks the keystroke itself, and the box growing).
      expect(fireEvent.keyDown(box, { key: "Enter" })).toBe(true);
      expect(send).not.toHaveBeenCalled();
      expect(box.getAttribute("enterkeyhint")).toBe("enter");
      fireEvent.change(box, { target: { value: "1\n2" } });
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0][1].text).toBe("1\n2");
      expect(box.value).toBe("");
    } finally {
      shell?.remove();
    }
  });

  it("a tablet with a fine pointer as well as touch keeps the keyboard hint and shortcuts", async () => {
    media([COARSE_QUERY, "(any-pointer: fine)"]);
    const { box, send } = await openComposer();
    expect(composerHint()).toBe("Enter 发送 · Shift+Enter 换行");
    fireEvent.change(box, { target: { value: "1" } });
    expect(fireEvent.keyDown(box, { key: "Enter", shiftKey: true })).toBe(true);
    expect(send).not.toHaveBeenCalled();
    expect(fireEvent.keyDown(box, { key: "Enter" })).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("Return on the phone still makes a line while a mention is offered", async () => {
    media([PHONE_QUERY, COARSE_QUERY]);
    const { box, send } = await openComposer();
    fireEvent.change(box, { target: { value: "@" } });
    expect(box.getAttribute("aria-expanded")).toBe("true");
    expect(fireEvent.keyDown(box, { key: "Enter" })).toBe(true);
    expect(send).not.toHaveBeenCalled();
  });

  it("the avatar dialog's help says what a finger does", async () => {
    const props = { file: new File(["x"], "me.png", { type: "image/png" }), onSave: async () => "", onCancel() {} };
    render(<AvatarDialog {...props} />);
    await act(async () => {});
    expect(document.body.textContent).toContain("拖动调整位置，滑块或滚轮缩放。");
    cleanup();
    media([COARSE_QUERY]);
    render(<AvatarDialog {...props} />);
    await act(async () => {});
    expect(document.body.textContent).toContain("拖动调整位置，双指或滑块缩放。");
    expect(document.body.textContent).not.toContain("滚轮");
  });
});

describe("the avatar dialog's save button", () => {
  it("keeps its class while it says 保存中…, so its width holds", async () => {
    let finish;
    const props = { file: new File(["x"], "me.png", { type: "image/png" }), onSave: () => new Promise((r) => (finish = r)), onCancel() {} };
    render(<AvatarDialog {...props} />);
    await act(async () => {});
    const save = () => screen.getByRole("button", { name: /^保存/ });
    expect(save().className).toContain("btn-save");
    fireEvent.click(save());
    await act(async () => {});
    expect(save().textContent).toBe("保存中…");
    expect(save().className).toContain("btn-save");
    await act(async () => finish(""));
  });
});

describe("the chat header of a group", () => {
  const groupSync = () => syncOf([group(G1, { lastSeq: 1, readSeq: 1 })], [wire(G1, 1, ANN, "早")]);
  const open = async () => {
    await openApp({ sync: groupSync });
    fireEvent.click(document.querySelector(".list-col .row"));
    await flush();
  };

  it("群资料 is the one button about the group, an icon with its name, beside the search: on a phone…", async () => {
    media([PHONE_QUERY, COARSE_QUERY]);
    await open();
    const head = document.querySelector(".chat-head");
    const button = within(head).getByRole("button", { name: "群资料" });
    expect(button.textContent).toBe("");
    expect(button.querySelector("svg")).toBeTruthy();
    expect(within(head).getAllByRole("button").map((b) => b.getAttribute("aria-label") ?? b.textContent)).toEqual(["返回列表", "搜索本会话", "群资料"]);
  });

  it("…and on a wide screen", async () => {
    await open();
    const buttons = [...document.querySelectorAll(".chat-head-actions button")];
    expect(buttons.map((b) => b.getAttribute("aria-label"))).toEqual(["搜索本会话", "群资料"]);
    expect(buttons[1].textContent).toBe("");
  });
});

describe("an address of a conversation that is not here", () => {
  const GONE = "00000000-0000-4000-8000-0000000000ee";

  it("a link or reload on it draws the list with the existing notice, and the entry becomes the list", async () => {
    window.history.replaceState(null, "", `/chat/${GONE}`);
    await openApp({ sync });
    await flush();
    expect(window.location.pathname).toBe("/");
    expect(document.querySelector(".toast")?.textContent).toBe("找不到这个会话，或你已不在其中");
    expect(document.querySelector(".app").dataset.pane).toBe("list");
    expect(document.querySelector(".list-col .row")).toBeTruthy();
  });

  it("Forward to a conversation that is gone by then shows the list, not the conversation (and not an 8 s wait)", async () => {
    const { env, layer } = await openApp({ sync });
    fireEvent.click(document.querySelector(".list-col .row"));
    await flush();
    const path = window.location.pathname;
    expect(path).toMatch(/^\/chat\//);
    await act(async () => {
      window.history.back();
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(window.location.pathname).toBe("/");
    env.sync = () => syncOf([], []);
    await act(async () => layer.actions.syncNow());
    await flush();
    await act(async () => {
      window.history.forward();
      await vi.advanceTimersByTimeAsync(50);
    });
    await flush();
    expect(window.location.pathname).toBe("/");
    expect(document.querySelector(".app").dataset.pane).toBe("list");
  });
});

describe("addresses of other pages that do not resolve", () => {
  const cold = async (path) => {
    window.history.replaceState(null, "", path);
    await openApp({ sync });
    await flush();
  };

  it("/contacts/<nobody> is the contacts list with a notice (never a dead end), the entry is the list", async () => {
    await cold("/contacts/00000000-0000-4000-8000-0000000000ee");
    expect(window.location.pathname).toBe("/contacts");
    expect(toastText()).toBe("找不到这位联系人");
    expect(document.querySelector(".app").dataset.pane).toBe("list");
  });

  it("/agents/<not mine> is the Agents list with a notice", async () => {
    await cold("/agents/00000000-0000-4000-8000-0000000000ee");
    expect(window.location.pathname).toBe("/agents");
    expect(toastText()).toBe("找不到这个 Agent");
  });

  it("/chat/<a 1:1 chat>/info is the chat, not group info", async () => {
    await cold(`/chat/${D1}/info`);
    expect(window.location.pathname).toBe(`/chat/${D1}`);
    expect(document.querySelector('[aria-label="群资料"]')).toBeNull();
  });
});

describe("the lists before the first sync has answered", () => {
  it("say loading, never the empty state; the empty state only when the answer is empty", async () => {
    const answer = deferred();
    await openApp({ sync: () => answer.promise });
    const list = () => document.querySelector(".list-col").textContent;
    expect(list()).toContain("正在读取…");
    expect(list()).not.toContain("还没有会话");
    await act(async () => answer.resolve(syncOf([])));
    await flush();
    expect(list()).toContain("还没有会话");
    expect(list()).not.toContain("正在读取…");
  });

  it("the Agents list and the contacts list the same", async () => {
    const answer = deferred();
    await openApp({ sync: () => answer.promise });
    fireEvent.click(within(document.querySelector(".rail")).getByRole("button", { name: /^Agent/ }));
    await flush();
    expect(document.querySelector(".list-col").textContent).toContain("正在读取…");
    expect(document.querySelector(".list-col").textContent).not.toContain("还没有 Agent");
    fireEvent.click(within(document.querySelector(".rail")).getByRole("button", { name: /^通讯录/ }));
    await flush();
    expect(document.querySelector(".list-col").textContent).not.toContain("还没有联系人");
    await act(async () => answer.resolve(syncOf([])));
    await flush();
    expect(document.querySelector(".list-col").textContent).toContain("还没有联系人");
  });
});

describe("when the first sync fails", () => {
  it("the lists say so, with a retry, instead of 正在读取… for ever", async () => {
    await openApp({
      sync: () => {
        throw apiError(0, "network_error");
      },
    });
    const list = () => document.querySelector(".list-col").textContent;
    expect(list()).toContain("连不上服务，正在重试…");
    expect(list()).not.toContain("正在读取…");
    expect(list()).not.toContain("还没有会话");
    expect(screen.getByRole("button", { name: "立即重试" })).toBeTruthy();
    // It stays the failure line between attempts (the engine alternates connecting and reconnecting): never 「正在读取…」 again.
    await elapse(20_000);
    expect(list()).toContain("连不上服务，正在重试…");
    expect(list()).not.toContain("正在读取…");
  });
});
