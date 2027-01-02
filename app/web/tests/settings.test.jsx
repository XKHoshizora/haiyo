// @vitest-environment jsdom
// Settings (profile, avatar, blocked people), avatars on screen, the Agent empty state, the lazy application shell.
import { dateTimeText } from "../src/data/errorTexts.js";
import { PRODUCT_NAME } from "../src/brand.js";
import { HELP_PAGE_NAME, HELP_PAGE_OPEN } from "../../shared/help-page.mjs";
import React from "react";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { ANN, BO, D1, G1, ME, ME_ID, apiError, deferred, direct, emptySocial, fakeFile, fakeTimers, fakeTransport, group, syncOf, wire } from "./fixtures.js";
import { decodeAvatar, fake, resetFake } from "./avatar-fake.js";
import { DORA, NOW, PEOPLE, button, click, dialog, elapse, flush, goContacts, inMain, installBrowser, mainText, openApp, toastText } from "./harness.jsx";
import { App } from "../src/App.jsx";
import { createDataLayer } from "../src/data/store.jsx";
import { ASK_AT_MOST_MS, reloadWhenFree } from "../src/reloadGuard.js";

beforeEach(() => {
  resetFake();
  installBrowser();
  let n = 0;
  URL.createObjectURL = vi.fn(() => `blob:preview-${++n}`);
  URL.revokeObjectURL = vi.fn();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const baseSync = () => syncOf([direct(D1, ANN, { lastSeq: 1, readSeq: 1 })], [wire(D1, 1, ANN, "早")]);
const rail = (name) => within(screen.getByRole("navigation", { name: "主导航" })).getByRole("button", { name });
const goSettings = async () => {
  fireEvent.click(rail(/^设置/));
  await flush();
};
const settingsRow = (name) => screen.getByText(name, { selector: ".list-col .row-name" });
const dialogButton = (name) => within(dialog()).getByRole("button", { name });
const nameBox = () => screen.getByLabelText("昵称");
const fileBox = () => screen.getByLabelText("选择头像图片");
const choose = async (file) => {
  fireEvent.change(fileBox(), { target: { files: [file] } });
  await flush();
};
const source = (file) => readFileSync(path.join(import.meta.dirname, "..", file), "utf8");
const png = (size = 1000) => fakeFile("me.png", size, "image/png");

describe("settings list", () => {
  it("offers the profile, model providers, usage, the memory palace, blocked people; no Agent or demo entries, and of devices only where I am signed in", async () => {
    await openApp({ sync: baseSync, api: { listDevices: async () => ({ devices: [] }) } });
    await goSettings();
    expect([...document.querySelectorAll(".list-col .row-name")].map((x) => x.textContent)).toEqual(["我的资料", "模型供应商", "用量与余额", "别人怎么用我的 Agent", "记忆宫殿", "拉黑", ...(HELP_PAGE_OPEN ? [HELP_PAGE_NAME] : []), "服务条款", "隐私政策", "联系我们"]);
    // (The one row about others' use of my Agents names them: it is the only place the word is allowed.)
    const text = (document.querySelector(".list-col").textContent + mainText()).replaceAll(PRODUCT_NAME, "").replaceAll("别人怎么用我的 Agent", "").replaceAll("别人每天最多用多少，今天用了多少", "").replaceAll("你拉黑的人和 Agent，可在这里解除", "").replaceAll("登录的设备", "");
    for (const word of ["Agent", "设备", "演示", "重置", "示例数据"]) expect(text).not.toContain(word);
    expect(document.querySelector(".list-col .settings-me").textContent).toContain("Mei");
  });
});

describe("settings list: which page is open", () => {
  const marked = () => [...document.querySelectorAll(".list-col .row.active")].map((row) => [row.querySelector(".row-name").textContent, row.getAttribute("aria-current")]);

  it("marks the page open beside the list, for the eye and for a screen reader, and moves the mark with it", async () => {
    await openApp({ sync: baseSync });
    await goSettings();
    expect(marked()).toEqual([["我的资料", "page"]]);
    fireEvent.click(settingsRow("拉黑"));
    await flush();
    expect(marked()).toEqual([["拉黑", "page"]]);
  });

  it.each([390, 641, 860])("marks nothing in one column (%i px), where the list stands alone", async (width) => {
    vi.stubGlobal("matchMedia", (query) => ({ matches: width <= Number(/^\(max-width: (\d+)px\)$/.exec(query)?.[1] ?? 0), media: query, addEventListener() {}, removeEventListener() {} }));
    try {
      await openApp({ sync: baseSync });
      await goSettings();
      expect(settingsRow("我的资料")).toBeTruthy();
      expect(marked()).toEqual([]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("settings list: my picture and name", () => {
  it.each([390, 1280])("are one button that opens 我的资料 (%i px)", async (width) => {
    vi.stubGlobal("matchMedia", (query) => ({ matches: width <= Number(/^\(max-width: (\d+)px\)$/.exec(query)?.[1] ?? 0), media: query, addEventListener() {}, removeEventListener() {} }));
    try {
      await openApp({ sync: baseSync });
      await goSettings();
      if (width > 860) await click(settingsRow("用量与余额"));
      const me = screen.getByRole("button", { name: "我的资料：Mei @me_one" });
      expect(me.querySelector(".avatar")).toBeTruthy();
      await click(me);
      expect(window.location.pathname).toBe("/settings/profile");
      expect(document.querySelector(".app").dataset.pane).toBe("main");
      expect(document.querySelector(".main-col .profile-head h2").textContent).toBe("我的资料");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
describe("settings list: the terms, the privacy policy and the contact page", () => {
  it("are rows of the list under 关于, each opening its public page in a new tab", async () => {
    await openApp({ sync: baseSync });
    await goSettings();
    const about = [...document.querySelectorAll(".list-col .rows-label")].find((x) => x.textContent === "关于");
    expect(about).toBeTruthy();
    for (const [name, href] of [["服务条款", "/terms"], ["隐私政策", "/privacy"], ["联系我们", "/contact"]]) {
      const row = settingsRow(name).closest("a");
      expect([name, row?.getAttribute("href"), row?.getAttribute("target"), row?.getAttribute("rel"), row?.classList.contains("row")]).toEqual([name, href, "_blank", "noopener", true]);
    }
  });
});

describe("profile page", () => {
  it("shows the account name and the e-mail as text, not as fields", async () => {
    await openApp({ sync: baseSync });
    await goSettings();
    const kv = document.querySelector(".kv");
    expect(kv.textContent).not.toContain("me_one");
    expect(kv.textContent).toContain("me@example.test");
    expect(document.querySelector(".profile-head").textContent).toContain("@me_one");
    expect(inMain().queryByDisplayValue("me@example.test")).toBeNull();
    expect(inMain().queryByDisplayValue("@me_one")).toBeNull();
    expect(nameBox().value).toBe("Mei");
  });

  it("复制 beside my account name puts it on the clipboard as a friend types it, and says so; the saved one, not what is being typed", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    try {
      await openApp({ sync: baseSync });
      await goSettings();
      fireEvent.change(screen.getByLabelText("账号名"), { target: { value: "me_two" } });
      await click(within(document.querySelector(".profile-head")).getByRole("button", { name: "复制账号名" }));
      expect(writeText.mock.calls).toEqual([["me_one"]]);
      expect(toastText()).toBe("已复制");
    } finally {
      delete navigator.clipboard;
    }
  });

  it("there is no 复制 beside my account name until the first load has said what it is", async () => {
    const first = deferred();
    await openApp({ sync: () => first.promise });
    await goSettings();
    const copy = () => within(document.querySelector(".profile-head")).queryByRole("button", { name: "复制账号名" });
    expect(copy()).toBeNull();
    first.resolve(baseSync());
    await flush();
    expect(copy()).toBeTruthy();
  });

  it("修改密码 leads to the page that sends the link to set a new one", async () => {
    await openApp({ sync: baseSync });
    await goSettings();
    fireEvent.click(inMain().getByRole("button", { name: "修改密码" }));
    expect(window.location.pathname).toBe("/forgot");
  });

  it("keeps the sign-out button, in an action row spaced like the avatar's (not stuck to the hint above it)", async () => {
    await openApp({ sync: baseSync });
    await goSettings();
    const signOut = inMain().getByRole("button", { name: "退出登录" });
    const avatarRow = inMain().getByRole("button", { name: "更换头像" }).parentElement;
    expect(signOut.parentElement.className).toBe(avatarRow.className);
    expect(signOut.parentElement.classList.contains("row-actions")).toBe(true);
  });

  it("signing out is asked about once, and says that what is not sent may be lost only when something is", async () => {
    const LOST = "还没发出的内容可能会丢失。";
    const ask = async () => {
      await goSettings();
      await click(inMain().getByRole("button", { name: "退出登录" }));
      const said = dialog().textContent.includes(LOST);
      expect(screen.getByRole("dialog", { name: "退出登录？" })).toBeTruthy();
      await click(dialogButton("取消"));
      expect(dialog()).toBeNull();
      expect(inMain().getByRole("button", { name: "退出登录" })).toBeTruthy();
      return said;
    };
    const write = async (text) => {
      fireEvent.click(rail(/^消息/));
      await flush();
      if (!screen.queryByLabelText("消息内容")) await click(screen.getByText("小安", { selector: ".list-col .row-name" }));
      fireEvent.change(screen.getByLabelText("消息内容"), { target: { value: text } });
    };
    await openApp({ sync: baseSync });
    expect(await ask()).toBe(false);
    await write("写到一半");
    expect(await ask()).toBe(true);
    await write("");
    expect(await ask()).toBe(false);
    // (A message on its way: the send of this harness never answers.)
    await write("在路上");
    await click(button("发送"));
    expect(await ask()).toBe(true);
  });

  it("what I had not sent is said to be at risk before the first sync of a page loaded again too, and on the page that asks for the terms, which asks the same", async () => {
    const LOST = "还没发出的内容可能会丢失。";
    const reload = async (me, over = {}) => {
      cleanup();
      const api = { getMe: async () => me, ...over };
      const transport = fakeTransport({ sync: () => new Promise(() => {}) });
      render(<App api={api} createLayer={() => createDataLayer({ transport, api: {}, timers: fakeTimers(), now: () => NOW })} />);
      await flush();
    };
    const signOut = vi.fn().mockRejectedValueOnce(apiError(0, "network_error")).mockResolvedValue(null);
    await reload(ME);
    await goSettings();
    await click(inMain().getByRole("button", { name: "退出登录" }));
    expect(dialog().textContent).not.toContain(LOST);

    cleanup();
    await openApp({ sync: baseSync });
    await click(rail(/^消息/));
    await click(screen.getByText("小安", { selector: ".list-col .row-name" }));
    fireEvent.change(screen.getByLabelText("消息内容"), { target: { value: "写到一半" } });
    await elapse(1000);
    await reload(ME);
    await goSettings();
    await click(inMain().getByRole("button", { name: "退出登录" }));
    expect(dialog().textContent).toContain(LOST);

    await reload({ ...ME, termsAccepted: false, termsRequired: true }, { signOut });
    await click(button("退出登录"));
    expect(screen.getByRole("dialog", { name: "退出登录？" })).toBeTruthy();
    expect(dialog().textContent).toContain(LOST);
    await click(dialogButton("取消"));
    expect([dialog(), signOut.mock.calls.length]).toEqual([null, 0]);
    await click(button("退出登录"));
    await click(dialogButton("退出登录"));
    expect(within(dialog()).getByRole("alert").textContent).toBe("退出登录失败，请检查网络后重试");
    await click(dialogButton("退出登录"));
    expect(dialog()).toBeNull();
    expect(button("登录")).toBeTruthy();
  });
});

describe("display name", () => {
  const saveName = async (value) => {
    fireEvent.change(nameBox(), { target: { value } });
    await click(button("保存"));
  };

  it("is saved trimmed, then shows everywhere", async () => {
    const updateMe = vi.fn(async (displayName) => ({ id: ME_ID, handle: "me_one", displayName }));
    await openApp({ sync: baseSync, api: { updateMe } });
    await goSettings();
    expect(button("保存").disabled).toBe(true);
    await saveName("  新昵称 ");
    expect(updateMe).toHaveBeenCalledWith("新昵称");
    expect(toastText()).toBe("昵称已更新");
    expect(document.querySelector(".profile-head .muted").textContent).toContain("新昵称");
    expect(document.querySelector(".settings-me").textContent).toContain("新昵称");
    expect(button("保存").disabled).toBe(true);
  });

  // (reloadGuard.js: 我的资料 opens with my names in its boxes, and a page left open there kept an old build for good.)
  it("the page's own reload waits for a name that is written and not saved, not for the names the page opened with nor for one saved", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const updateMe = vi.fn(async (displayName) => ({ id: ME_ID, handle: "me_one", displayName }));
    await openApp({ sync: baseSync, api: { updateMe } });
    await goSettings();
    const reload = vi.fn();
    const held = new Map();
    const wanted = (key) => reloadWhenFree(key, { storage: { getItem: (k) => held.get(k) ?? null, setItem: (k, v) => void held.set(k, v) }, reload });
    act(() => nameBox().focus());
    await wanted("opened");
    expect(reload).toHaveBeenCalledTimes(1);
    fireEvent.change(nameBox(), { target: { value: "新昵称" } });
    void wanted("written");
    await act(() => vi.advanceTimersByTimeAsync(10 * ASK_AT_MOST_MS));
    expect(reload).toHaveBeenCalledTimes(1);
    await click(button("保存"));
    await act(() => vi.advanceTimersByTimeAsync(ASK_AT_MOST_MS));
    expect(reload).toHaveBeenCalledTimes(2);
    // (Nor while a dialog is open: what is picked or cropped in it is in no field.)
    await click(button("退出登录"));
    void wanted("in a dialog");
    await act(() => vi.advanceTimersByTimeAsync(10 * ASK_AT_MOST_MS));
    expect(reload).toHaveBeenCalledTimes(2);
    await click(within(screen.getByRole("dialog")).getByRole("button", { name: "取消" }));
    await act(() => vi.advanceTimersByTimeAsync(ASK_AT_MOST_MS));
    expect(reload).toHaveBeenCalledTimes(3);
  });

  it("is checked before any request: empty, only spaces, a line break, over 40 characters", async () => {
    const updateMe = vi.fn(async (displayName) => ({ displayName }));
    await openApp({ sync: baseSync, api: { updateMe } });
    await goSettings();
    await saveName("   ");
    expect(screen.getByText("请输入昵称")).toBeTruthy();
    await saveName("名".repeat(41));
    expect(screen.getByText("昵称最多 40 个字")).toBeTruthy();
    expect(updateMe).not.toHaveBeenCalled();
    await saveName("😀".repeat(40));
    expect(updateMe).toHaveBeenCalledTimes(1);
  });

  it("shows a pending state and says why a refusal happened", async () => {
    const pending = deferred();
    const updateMe = vi.fn(() => pending.promise);
    await openApp({ sync: baseSync, api: { updateMe } });
    await goSettings();
    await saveName("新昵称");
    expect(button("保存中…").disabled).toBe(true);
    await act(async () => pending.reject(apiError(400, "invalid_request")));
    await flush();
    expect(toastText()).toBe("昵称需要 1–40 个字，且只能一行。");
    expect(nameBox().value).toBe("新昵称");
    expect(document.querySelector(".profile-head .muted").textContent).toContain("Mei");
    updateMe.mockImplementation(async () => {
      throw apiError(429, "rate_limited");
    });
    await click(button("保存"));
    expect(toastText()).toBe("操作太频繁了，请稍等一分钟再试。");
  });
});

describe("account name (账号名, Task N)", () => {
  const handleBox = () => screen.getByLabelText("账号名");
  const changeButton = () => inMain().getByRole("button", { name: /^修改账号名$|^保存中…$/ });
  const handleField = () => handleBox().closest(".field");
  /** A local day's midnight, as the service would send an instant; `hour` later that day shows as the next day (M7). */
  const dayAt = (y, m, d, hour = 0) => new Date(y, m - 1, d, hour, 0).toISOString();

  it("says it can change once a year; while it may change now there is no date", async () => {
    const getMe = vi.fn(async () => ({ ...ME, handleChangeAvailableAt: null }));
    await openApp({ sync: baseSync, api: { getMe } });
    await goSettings();
    expect(handleBox().value).toBe("me_one");
    expect(handleField().textContent).toContain("一年可以改一次");
    expect(handleField().textContent).not.toContain("起可以再改");
    expect(changeButton().disabled).toBe(true);
  });

  it("within the year shows the next date it may change, and the box stays as it is", async () => {
    const getMe = vi.fn(async () => ({ ...ME, handleChangeAvailableAt: dayAt(2027, 11, 20, 15) }));
    const updateHandle = vi.fn();
    await openApp({ sync: baseSync, api: { getMe, updateHandle } });
    await goSettings();
    expect(handleField().textContent).toContain("一年可以改一次，2027年11月21日起可以再改");
    expect(handleBox().disabled).toBe(true);
    expect(changeButton().disabled).toBe(true);
    expect(updateHandle).not.toHaveBeenCalled();
  });

  it("changes it: checked first, sent, shown everywhere at once, with the next date", async () => {
    let changed = null;
    const getMe = vi.fn(async () => ({ ...ME, handle: changed ?? ME.handle, handleChangeAvailableAt: changed ? dayAt(2027, 11, 21) : null }));
    const updateHandle = vi.fn(async (handle) => {
      changed = handle;
      return { id: ME_ID, handle, displayName: "Mei", avatarVersion: 0 };
    });
    await openApp({ sync: baseSync, api: { getMe, updateHandle } });
    await goSettings();
    fireEvent.change(handleBox(), { target: { value: "Mei.2" } });
    await click(changeButton());
    expect(handleField().textContent).toContain("账号名为 3 到 24 位小写字母、数字或下划线");
    expect(updateHandle).not.toHaveBeenCalled();
    fireEvent.change(handleBox(), { target: { value: "mei_2" } });
    await click(changeButton());
    expect(updateHandle).toHaveBeenCalledWith("mei_2");
    expect(toastText()).toBe("账号名已更新");
    expect(document.querySelector(".profile-head").textContent).toContain("@mei_2");
    expect(document.querySelector(".settings-me").textContent).toContain("mei_2");
    expect(handleField().textContent).toContain("2027年11月21日起可以再改");
  });

  it("says why a change was refused: the name is taken, or the year has not passed", async () => {
    const getMe = vi.fn(async () => ({ ...ME, handleChangeAvailableAt: null }));
    const updateHandle = vi.fn(async () => {
      throw apiError(409, "handle_taken");
    });
    await openApp({ sync: baseSync, api: { getMe, updateHandle } });
    await goSettings();
    fireEvent.change(handleBox(), { target: { value: "ann" } });
    await click(changeButton());
    expect(handleField().textContent).toContain("这个名字已经有人用了");
    expect(handleBox().getAttribute("aria-invalid")).toBe("true");
    expect(toastText()).toBeNull();
    updateHandle.mockImplementation(async () => {
      throw apiError(429, "handle_change_too_soon", null, { availableAt: dayAt(2027, 3, 5) });
    });
    fireEvent.change(handleBox(), { target: { value: "mei_3" } });
    await click(changeButton());
    expect(handleField().textContent).toContain("离上次改名还不到一年，2027年3月5日起可以再改");
    expect(handleBox().disabled).toBe(true);
    expect(document.querySelector(".profile-head").textContent).toContain("@me_one");
  });
});

describe("avatar", () => {
  const dialogOf = () => screen.queryByRole("dialog", { name: "调整头像" });
  const saveInDialog = async () => {
    await click(dialogButton("保存"));
    await flush();
  };

  it("refuses a file that is not a picture, or is over 20 MB, without a dialog or a request — in the line under the buttons and in a notice nobody can miss", async () => {
    const uploadAvatar = vi.fn(async () => ({ ok: true }));
    await openApp({ sync: baseSync, api: { uploadAvatar } });
    await goSettings();
    const line = () => document.querySelector(".avatar-editor .field-msg");
    expect(line()).toBeNull();
    await choose(fakeFile("a.pdf", 100, "application/pdf"));
    expect(line().textContent).toBe("这个文件不是图片，请换一张。");
    // (Read out once: the notice speaks; the line that stays is not a second alert.)
    expect(line().getAttribute("role")).toBeNull();
    expect(toastText()).toBe("这个文件不是图片，请换一张。");
    // The same file picked again is refused again where it cannot be missed: a new notice, not the old one left standing.
    const first = document.querySelector(".toast");
    await elapse(60_000);
    expect(document.querySelector(".toast")).toBeNull();
    expect(line().textContent).toBe("这个文件不是图片，请换一张。");
    await choose(fakeFile("a.pdf", 100, "application/pdf"));
    expect(toastText()).toBe("这个文件不是图片，请换一张。");
    expect(document.querySelector(".toast")).not.toBe(first);
    expect(line().textContent).toBe("这个文件不是图片，请换一张。");
    await choose(fakeFile("notes.txt", 100, ""));
    expect(line().textContent).toBe("这个文件不是图片，请换一张。");
    await choose(fakeFile("big.png", 20 * 1024 * 1024 + 1, "image/png"));
    expect(line().textContent).toBe("图片不能超过 20 MB。");
    expect(toastText()).toBe("图片不能超过 20 MB。");
    await choose(fakeFile("IMG_0101.HEIC", 20 * 1024 * 1024 + 1, "image/heic"));
    expect(line().textContent).toBe("图片不能超过 20 MB。");
    expect(dialogOf()).toBeNull();
    expect(decodeAvatar).not.toHaveBeenCalled();
    expect(uploadAvatar).not.toHaveBeenCalled();
    // A picture picked after a refusal opens the dialog, and the refusal is gone from the line.
    await choose(png());
    expect(dialogOf()).toBeTruthy();
    expect(line()).toBeNull();
  });

  it("the picker offers every picture (an iPhone's photos are HEIC) and the line under it says what is true", async () => {
    await openApp({ sync: baseSync, api: { uploadAvatar: vi.fn() } });
    await goSettings();
    expect(fileBox().getAttribute("accept")).toBe("image/*");
    expect(document.querySelector(".avatar-editor .field-hint").textContent).toBe("支持常见图片格式，不超过 20 MB；选好后可以拖动和缩放。");
  });

  it("opens the adjust dialog at the first pick for any picture up to exactly 20 MB — PNG, JPEG, WebP, an iPhone's HEIC, a GIF — and a file whose type is unknown but whose name says so", async () => {
    await openApp({ sync: baseSync, api: { uploadAvatar: vi.fn() } });
    await goSettings();
    const files = [png(20 * 1024 * 1024), fakeFile("a.jpg", 10, "image/jpeg"), fakeFile("a.webp", 10, "image/webp"), fakeFile("a.JPEG", 10, ""), fakeFile("IMG_0101.HEIC", 10, "image/heic"), fakeFile("IMG_0102.heif", 10, "image/heif"), fakeFile("IMG_0103.HEIC", 10, ""), fakeFile("a.gif", 10, "image/gif")];
    for (const file of files) {
      await choose(file);
      expect(dialogOf(), file.name).toBeTruthy();
      expect(decodeAvatar).toHaveBeenLastCalledWith(file);
      await click(dialogButton("取消"));
      expect(dialogOf()).toBeNull();
    }
    expect(decodeAvatar).toHaveBeenCalledTimes(files.length);
  });

  it("a picture this browser cannot read (a HEIC outside Safari): the dialog says so, and another can be picked", async () => {
    await openApp({ sync: baseSync, api: { uploadAvatar: vi.fn() } });
    await goSettings();
    fake.fail = "这张图片无法读取，请换一张。";
    await choose(fakeFile("IMG_0101.HEIC", 10, "image/heic"));
    expect(within(dialog()).getByRole("alert").textContent).toBe("这张图片无法读取，请换一张。");
    await click(dialogButton("知道了"));
    expect(dialogOf()).toBeNull();
    fake.fail = null;
    await choose(png());
    expect(dialogOf()).toBeTruthy();
    expect(within(dialog()).queryByRole("alert")).toBeNull();
  });

  it("uploads what the dialog saved, never the picked file, and gives my avatar a new version", async () => {
    const uploadAvatar = vi.fn(async () => ({ ok: true }));
    await openApp({ sync: baseSync, api: { uploadAvatar } });
    await goSettings();
    const mine = () => [...document.querySelectorAll(".rail-me img, .settings-me img, .avatar-editor img")].map((i) => i.getAttribute("src"));
    expect(mine().every((src) => src === `/api/principals/${ME_ID}/avatar`)).toBe(true);
    const opener = button("更换头像");
    opener.focus();
    const file = png(15 * 1024 * 1024);
    await choose(file);
    expect(uploadAvatar).not.toHaveBeenCalled();
    await saveInDialog();
    expect(uploadAvatar).toHaveBeenCalledTimes(1);
    // The dialog is gone: the focus is back on the button that opened it, not on the page's heading.
    expect(document.activeElement).toBe(opener);
    const sent = uploadAvatar.mock.calls[0][0];
    expect(sent).not.toBe(file);
    expect(sent.type).toBe("image/webp");
    expect(sent.name).toBe("avatar.webp");
    expect(await sent.text()).toBe("cropped-bytes");
    expect(dialogOf()).toBeNull();
    expect(toastText()).toBe("头像已更新");
    // (A URL of this change: the service's version kept, a token of the change beside it.)
    const versioned = mine()[0];
    expect(versioned).toMatch(new RegExp(`^/api/principals/${ME_ID}/avatar\\?v=\\d+\\.tx-\\d+$`));
    expect(mine().length).toBeGreaterThanOrEqual(3);
    expect(mine().every((src) => src === versioned)).toBe(true);
  });

  it("a person's avatar elsewhere does not change", async () => {
    await openApp({ sync: baseSync, api: { uploadAvatar: vi.fn(async () => ({ ok: true })) } });
    await goSettings();
    await choose(png());
    await saveInDialog();
    await click(rail(/^消息/));
    const src = document.querySelector(".list-col .row img").getAttribute("src");
    expect(src).toBe(`/api/principals/${ANN}/avatar`);
  });

  it("cancelling leaves everything as it was: nothing is uploaded, the avatar and its version stay, and focus returns to the button", async () => {
    const uploadAvatar = vi.fn(async () => ({ ok: true }));
    await openApp({ sync: baseSync, api: { uploadAvatar } });
    await goSettings();
    const opener = button("更换头像");
    opener.focus();
    await choose(png());
    await click(dialogButton("取消"));
    expect(uploadAvatar).not.toHaveBeenCalled();
    expect(toastText()).toBeNull();
    expect(document.querySelector(".rail-me img").getAttribute("src")).toBe(`/api/principals/${ME_ID}/avatar`);
    expect(document.activeElement).toBe(opener);
    // Esc does the same.
    await choose(png());
    fireEvent.keyDown(dialog(), { key: "Escape" });
    await flush();
    expect(dialogOf()).toBeNull();
    expect(uploadAvatar).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(opener);
    expect(fake.images.every((image) => image.close.mock.calls.length === 1)).toBe(true);
  });

  it("the picker may leave the focus on another field: 保存 gives it back to 更换头像", async () => {
    await openApp({ sync: baseSync, api: { uploadAvatar: vi.fn(async () => ({ ok: true })) } });
    await goSettings();
    // (On a phone the tap on the button does not move the DOM focus: the field that had it still has it when the picker closes.)
    nameBox().focus();
    await choose(png());
    await saveInDialog();
    expect(document.activeElement).toBe(button("更换头像"));
  });

  it("the dialog's 保存 leaves an unsaved nickname alone: the avatar is the only write", async () => {
    const updateMe = vi.fn();
    const uploadAvatar = vi.fn(async () => ({ ok: true }));
    await openApp({ sync: baseSync, api: { updateMe, uploadAvatar } });
    await goSettings();
    fireEvent.change(nameBox(), { target: { value: "没保存的昵称" } });
    await choose(png());
    await saveInDialog();
    expect(uploadAvatar).toHaveBeenCalledTimes(1);
    expect(updateMe).not.toHaveBeenCalled();
    expect(nameBox().value).toBe("没保存的昵称");
    expect(toastText()).toBe("头像已更新");
  });

  it("a refusal says why in the dialog, which stays; saving again works once the service accepts", async () => {
    const uploadAvatar = vi.fn(async () => {
      throw apiError(413, "too_large");
    });
    await openApp({ sync: baseSync, api: { uploadAvatar } });
    await goSettings();
    await choose(png());
    await saveInDialog();
    expect(within(dialog()).getByRole("alert").textContent).toBe("头像不能超过 2 MB。");
    uploadAvatar.mockImplementation(async () => {
      throw apiError(400, "invalid_request");
    });
    await saveInDialog();
    expect(within(dialog()).getByRole("alert").textContent).toBe("头像需要是 PNG、JPEG 或 WebP 格式的图片。");
    expect(document.querySelector(".rail-me img").getAttribute("src")).toBe(`/api/principals/${ME_ID}/avatar`);
    uploadAvatar.mockImplementation(async () => ({ ok: true }));
    await saveInDialog();
    expect(dialogOf()).toBeNull();
    expect(toastText()).toBe("头像已更新");
  });

  it("shows a pending state while uploading, and Esc does not drop a save under way", async () => {
    const pending = deferred();
    await openApp({ sync: baseSync, api: { uploadAvatar: vi.fn(() => pending.promise) } });
    await goSettings();
    await choose(png());
    await saveInDialog();
    expect(dialogButton("保存中…").disabled).toBe(true);
    expect(dialogButton("取消").disabled).toBe(true);
    fireEvent.keyDown(dialog(), { key: "Escape" });
    await flush();
    expect(dialogOf()).toBeTruthy();
    await act(async () => pending.resolve({ ok: true }));
    await flush();
    expect(dialogOf()).toBeNull();
  });

  it("a picture that cannot be decoded gets a clear message, not a broken dialog", async () => {
    const uploadAvatar = vi.fn();
    await openApp({ sync: baseSync, api: { uploadAvatar } });
    await goSettings();
    fake.fail = "这张图片无法读取，请换一张。";
    await choose(png());
    expect(within(dialog()).getByRole("alert").textContent).toBe("这张图片无法读取，请换一张。");
    expect(within(dialog()).queryByRole("button", { name: "保存" })).toBeNull();
    await click(dialogButton("知道了"));
    expect(dialogOf()).toBeNull();
    expect(uploadAvatar).not.toHaveBeenCalled();
  });
});

describe("avatars on screen", () => {
  const sync = () =>
    syncOf(
      [direct(D1, ANN, { lastSeq: 2, readSeq: 2 }), group(G1, { lastSeq: 2, readSeq: 2 })],
      [wire(D1, 1, ANN, "早"), wire(D1, 2, ME_ID, "早啊"), wire(G1, 1, BO, "大家好"), wire(G1, 2, ANN, "你好")],
    );

  it("every person is a picture from the service, lazy, over an initial", async () => {
    await openApp({ sync });
    const rowImg = document.querySelector(".list-col .row img");
    expect(rowImg.getAttribute("loading")).toBe("lazy");
    await click(screen.getByText("小安", { selector: ".list-col .row-name" }));
    const urls = [...document.querySelectorAll(".main-col .msg img")].map((i) => i.getAttribute("src"));
    expect(urls).toEqual([`/api/principals/${ANN}/avatar`, `/api/principals/${ME_ID}/avatar`]);
    expect(document.querySelector(".msg .avatar-fallback").textContent.startsWith("小")).toBe(true);
    expect(document.querySelector(".msg.mine .avatar-fallback").textContent.startsWith("M")).toBe(true);
  });

  it("an image that fails to load leaves the initial, and is asked for again when the connection is back", async () => {
    const { transport, timers } = await openApp({ sync });
    await click(screen.getByText("小安", { selector: ".list-col .row-name" }));
    const avatar = document.querySelector(".main-col .msg .avatar");
    fireEvent.error(avatar.querySelector("img"));
    expect(avatar.querySelector("img")).toBeNull();
    expect(avatar.textContent).toBe("小");
    await act(async () => transport.socket.drop(1006));
    await act(async () => timers.advance(60_000));
    await flush();
    expect(avatar.querySelector("img")).not.toBeNull();
  });

  it("a group keeps the prototype's composite of member avatars", async () => {
    await openApp({ sync });
    const composite = document.querySelector(".group-avatar");
    expect(composite.classList.contains("n3")).toBe(true);
    expect(composite.querySelectorAll("img")).toHaveLength(3);
  });

  it("a member nobody names here still has an avatar (the service makes one)", async () => {
    const ghost = "00000000-0000-4000-8000-0000000000b9";
    await openApp({ sync: () => syncOf([group(G1, { lastSeq: 1, readSeq: 1 })], [wire(G1, 1, ghost, "我走了")]) });
    await click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
    expect(document.querySelector(".main-col .msg img").getAttribute("src")).toBe(`/api/principals/${ghost}/avatar`);
  });

  it("the prototype's avatar atlas is not used for people", () => {
    expect(source("src/ui/primitives.jsx")).not.toContain("identities.png");
    expect(source("src/data/identities.js")).not.toContain("CELL");
  });
});

describe("blocked people", () => {
  const social = () => ({ ...emptySocial(), blocked: [PEOPLE[DORA], PEOPLE[ANN]] });

  it("lists the people I blocked, each with 解除拉黑", async () => {
    await openApp({ sync: baseSync, social: social() });
    await goSettings();
    await click(settingsRow("拉黑"));
    const names = [...inMain().getAllByRole("listitem")].map((li) => li.querySelector("strong").textContent);
    expect(names.sort()).toEqual(["小安", "朵拉"].sort());
    expect(inMain().getAllByRole("button", { name: "解除拉黑" })).toHaveLength(2);
    expect(mainText()).not.toContain("阿波");
  });

  it("a blocked Agent is shown as an Agent: tagged, with its account name, among the people I blocked", async () => {
    const agent = { id: "00000000-0000-4000-8000-0000000000f1", handle: "kai.helper", displayName: "小帮手", avatarVersion: 0, kind: "agent" };
    await openApp({ sync: baseSync, social: { ...emptySocial(), blocked: [PEOPLE[DORA], agent] } });
    await goSettings();
    await click(settingsRow("拉黑"));
    const rows = [...inMain().getAllByRole("listitem")];
    const row = rows.find((li) => li.textContent.includes("小帮手"));
    expect(row.querySelector("strong").textContent).toBe("小帮手 Agent");
    expect(row.textContent).toContain("@kai.helper");
    expect(rows.find((li) => li.textContent.includes("朵拉")).querySelector(".tag")).toBeNull();
  });

  it("asks first; cancel changes nothing; confirming lifts only that block", async () => {
    let current = social();
    const unblockPrincipal = vi.fn(async (id) => {
      current = { ...current, blocked: current.blocked.filter((p) => p.id !== id) };
      return { ok: true };
    });
    const app = await openApp({ sync: baseSync, social: social(), api: { unblockPrincipal } });
    app.env.social = current;
    await goSettings();
    await click(settingsRow("拉黑"));
    const row = inMain().getByText("朵拉", { selector: "strong" }).closest("li");
    await click(within(row).getByRole("button", { name: "解除拉黑" }));
    expect(dialog().textContent).toContain("解除拉黑朵拉");
    await click(dialogButton("取消"));
    expect(unblockPrincipal).not.toHaveBeenCalled();
    await click(within(row).getByRole("button", { name: "解除拉黑" }));
    app.env.social = { ...emptySocial(), blocked: [PEOPLE[ANN]] };
    await click(dialogButton("解除拉黑"));
    expect(unblockPrincipal).toHaveBeenCalledWith(DORA);
    expect(dialog()).toBeNull();
    expect([...inMain().getAllByRole("listitem")].map((li) => li.querySelector("strong").textContent)).toEqual(["小安"]);
  });

  it("says so when nobody is blocked", async () => {
    await openApp({ sync: baseSync });
    await goSettings();
    await click(settingsRow("拉黑"));
    expect(mainText()).toContain("你没有拉黑任何人或 Agent。");
  });
});

describe("the Agent entry", () => {
  it("opens my Agent list; without any it says how to start", async () => {
    await openApp({ sync: baseSync });
    fireEvent.click(rail(/^Agent/));
    await flush();
    expect(document.querySelector(".list-col h1").textContent).toBe("我的 Agent");
    expect(document.querySelector(".list-col .start-here .start-line").textContent).toBe("还没有 Agent");
    expect(document.querySelector(".main-col .start-here .start-line").textContent).toBe("还没有 Agent");
    // (The one row there is leads to 「定时任务」.)
    expect([...document.querySelectorAll(".list-col .row .row-name")].map((n) => n.textContent)).toEqual(["定时任务"]);
  });
});

describe("empty states", () => {
  it("a list without any conversation says how to start one", async () => {
    await openApp({ sync: () => syncOf([]) });
    // (Its two next steps, pages/StartHere.jsx: tests/start-here.test.jsx.)
    expect(document.querySelector(".list-col .start-here .start-line").textContent).toBe("还没有会话");
    expect([...document.querySelectorAll(".list-col .start-here button")].map((b) => b.textContent)).toEqual(["创建我的第一个 Agent", "找朋友"]);
  });
});

describe("carried fixes", () => {
  it("the add-friend dialog opens with the account-name field focused", async () => {
    await openApp({ sync: baseSync });
    await goContacts();
    await click(button("添加好友"));
    expect(document.activeElement).toBe(within(dialog()).getByLabelText("对方的账号名"));
  });

  it("the add-member dialog opens with the search field focused", async () => {
    const sync = () => syncOf([group(G1, { lastSeq: 1, readSeq: 1 })], [wire(G1, 1, ANN, "大家好")]);
    await openApp({ sync, social: { ...emptySocial(), friends: [PEOPLE[ANN], PEOPLE[BO], PEOPLE[DORA]] } });
    await click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
    await click(button("群资料"));
    await click(button("添加成员"));
    expect(document.activeElement).toBe(within(dialog()).getByLabelText("搜索好友或我的 Agent"));
  });

  it("lifting my block says what mine did, and promises no talk: the other may have blocked me too, and I am not told", async () => {
    const sync = () => syncOf([direct(D1, ANN, { lastSeq: 1, readSeq: 1, canSend: { ok: false, reason: "blocked" } })], [wire(D1, 1, ANN, "早")]);
    await openApp({ sync, social: { ...emptySocial(), blocked: [PEOPLE[ANN]] } });
    await click(screen.getByText("小安", { selector: ".list-col .row-name" }));
    fireEvent.click(button("会话资料"));
    await flush();
    await click(within(document.querySelector(".side-col")).getByRole("button", { name: "解除拉黑" }));
    expect(dialog().querySelector("p").textContent).toBe("解除后，你不再拒收小安的消息和好友申请。");
  });
});

describe("the application chunk", () => {
  it("is imported lazily: nothing in App.jsx loads the pages up front", () => {
    const app = source("src/App.jsx");
    expect(app).not.toMatch(/from "\.\/(AppShell|pages\/)/);
    expect(app).toContain('import("./AppShell.jsx")');
  });

  it("index.html carries no inline script (the page runs under script-src 'self')", () => {
    const html = source("index.html");
    for (const tag of html.match(/<script[^>]*>/g) ?? []) expect(tag).toContain("src=");
    expect(html).not.toMatch(/<script[^>]*>\s*[^<\s]/);
  });
});

describe("the adjust dialog and the page it belongs to", () => {
  it("is closed when the layout stops drawing the page (a wide window narrowed while it was open)", async () => {
    await openApp({ sync: baseSync });
    await goSettings();
    await choose(png());
    expect(dialog()).not.toBeNull();
    const rects = vi.spyOn(Element.prototype, "getClientRects");
    rects.mockReturnValue([]); // the page beside the list is no longer drawn
    await act(async () => {
      window.dispatchEvent(new Event("resize"));
    });
    expect(dialog()).toBeNull();
  });
});

describe("下载我的数据 (the profile page)", () => {
  const open = async (mayDownloadMyData) => {
    const pressed = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function () {
      pressed.push([this.getAttribute("href"), this.getAttribute("download")]);
    });
    await openApp({ sync: baseSync, api: { mayDownloadMyData } });
    await goSettings();
    return pressed;
  };
  const tap = () => click(inMain().getByRole("button", { name: "下载我的数据" }));

  it("one tap: asked whether it may start, then saved under the name the service gives it; nothing is asked of the person", async () => {
    const pressed = await open(async () => ({ ok: true }));
    expect(mainText()).toContain("你的资料、记忆和聊天都在一个文件里，解开后不联网也能看。图片和文件只列名字，已经退出的群不在里面。");
    await tap();
    expect(dialog()).toBeNull();
    expect(pressed).toEqual([["/api/me/data.zip", ""]]);
    expect(toastText()).toBe("开始下载了，聊天多的话要等一会儿");
  });

  it("where it may not start, nothing is saved and the reason says when to tap again", async () => {
    let refusal = apiError(409, "download_running");
    const pressed = await open(async () => { throw refusal; });
    await tap();
    expect(toastText()).toBe("上一次的还在下载，等它下完再点");
    refusal = apiError(503, "busy");
    await tap();
    expect(toastText()).toBe("现在有别人在下载，过一两分钟再点");
    expect(pressed).toEqual([]);
  });

  it("while it is being asked a second tap asks nothing", async () => {
    const pending = deferred();
    const ask = vi.fn(() => pending.promise);
    const pressed = await open(ask);
    await tap();
    const waiting = inMain().getByRole("button", { name: "准备中…" });
    expect(waiting.disabled).toBe(true);
    fireEvent.click(waiting);
    await act(async () => pending.resolve({ ok: true }));
    await flush();
    expect(ask).toHaveBeenCalledTimes(1);
    expect(pressed).toHaveLength(1);
  });
});

describe("删除账号 (the profile page)", () => {
  const open = async (deleteAccount) => {
    const { transport } = await openApp({ sync: baseSync, api: { deleteAccount } });
    await goSettings();
    fireEvent.click(inMain().getByRole("button", { name: "删除账号" }));
    await flush();
    return transport;
  };

  it("explains what goes, what stays and what stops immediately before it asks for the password; nothing is sent without one", async () => {
    const deleteAccount = vi.fn();
    await open(deleteAccount);
    const box = within(dialog());
    expect(box.getByText(/都会被删除/)).toBeTruthy();
    expect(box.getByText(/名字显示为“已注销用户”/)).toBeTruthy();
    expect(box.getByText(/所有设备立刻退出登录/)).toBeTruthy();
    expect(box.getByText(/14 天内用原来的邮箱和密码登录，就会取消删除/)).toBeTruthy();
    expect(dialog().textContent).not.toContain("一切照旧");
    expect(dialog().textContent).toMatch(/托办.*回复.*立即停止/);
    expect(dialog().textContent).toMatch(/恢复账号.*重新发起/);
    expect(dialogButton("删除账号").disabled).toBe(true);
    fireEvent.click(dialogButton("取消"));
    await flush();
    expect(deleteAccount).not.toHaveBeenCalled();
  });

  it("a session close before the deletion response leaves the receipt on the signed-out page", async () => {
    const pending = deferred();
    const transport = await open(() => pending.promise);
    fireEvent.change(within(dialog()).getByLabelText("密码"), { target: { value: "right-password" } });
    fireEvent.click(dialogButton("删除账号"));
    await act(async () => transport.socket.drop(4001));
    await flush();
    expect(Boolean(screen.queryByText(/登录已失效/))).toBe(false);
    expect(screen.queryByText(/已申请删除账号/)).toBeNull();
    const finalAt = "2026-12-30T09:00:00.000Z";
    await act(async () => pending.resolve({ ok: true, finalAt }));
    await flush();
    expect(globalThis.location.pathname).toBe("/signin");
    expect(screen.getByText(/已申请删除账号/)).toBeTruthy();
    expect(document.body.textContent).toContain(dateTimeText(finalAt));
    expect(document.body.textContent).toMatch(/登录.*取消删除/);
    expect(Boolean(screen.queryByText(/登录已失效/))).toBe(false);
  });

  it("a lost response after revocation neither claims success nor asks the person to sign in", async () => {
    const pending = deferred();
    const transport = await open(() => pending.promise);
    fireEvent.change(within(dialog()).getByLabelText("密码"), { target: { value: "right-password" } });
    fireEvent.click(dialogButton("删除账号"));
    await act(async () => transport.socket.drop(4001));
    await act(async () => pending.reject(apiError(0, "network")));
    await flush();
    expect(screen.getByText(/请查看邮件/)).toBeTruthy();
    expect(screen.queryByText(/登录已失效|已申请删除账号/)).toBeNull();
  });

  it("a refused deletion leaves a later expiry visible", async () => {
    const transport = await open(async () => { throw apiError(403, "wrong_password"); });
    fireEvent.change(within(dialog()).getByLabelText("密码"), { target: { value: "wrong" } });
    fireEvent.click(dialogButton("删除账号"));
    await flush();
    await act(async () => transport.socket.drop(4001));
    await flush();
    expect(screen.getByText(/登录已失效/)).toBeTruthy();
    expect(screen.queryByText(/已申请删除账号/)).toBeNull();
  });

  it("a wrong password is said under the box; the right one ends with the date a sign-in still brings it back", async () => {
    const deleteAccount = vi.fn(async (password) => {
      if (password !== "right-password") throw apiError(403, "wrong_password");
      return { ok: true, finalAt: "2026-12-30T09:00:00.000Z" };
    });
    await open(deleteAccount);
    fireEvent.change(within(dialog()).getByLabelText("密码"), { target: { value: "wrong" } });
    fireEvent.click(dialogButton("删除账号"));
    await flush();
    expect(within(dialog()).getByText("密码不对，请再试一次。")).toBeTruthy();
    fireEvent.change(within(dialog()).getByLabelText("密码"), { target: { value: "right-password" } });
    fireEvent.click(dialogButton("删除账号"));
    await flush();
    expect(deleteAccount).toHaveBeenLastCalledWith("right-password");
    expect(globalThis.location.pathname).toBe("/signin");
    expect(screen.getByText(/已申请删除账号/)).toBeTruthy();
    expect(screen.queryByText(/登录已失效/)).toBeNull();
    expect(document.body.textContent).toContain(dateTimeText("2026-12-30T09:00:00.000Z"));
    expect(document.body.textContent).toMatch(/取消删除.*恢复账号.*重新发起/);
  });
});
