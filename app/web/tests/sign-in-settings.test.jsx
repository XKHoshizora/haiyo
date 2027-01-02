// @vitest-environment jsdom
// How I sign in, in 我的资料 (src/pages/SignInSettings.jsx): 更换邮箱, and 登录的设备.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { ANN, D1, ME, apiError, deferred, direct, syncOf, wire } from "./fixtures.js";
import { NOW, click, dialog, flush, inMain, installBrowser, openApp, toastText } from "./harness.jsx";

beforeEach(() => installBrowser());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const openProfile = async (api) => {
  const app = await openApp({
    sync: () => syncOf([direct(D1, ANN, { lastSeq: 1, readSeq: 1 })], [wire(D1, 1, ANN, "早")]),
    api: { getMe: async () => ({ ...ME, emailChangeable: true }), listDevices: async () => ({ devices: [] }), ...api },
  });
  fireEvent.click(within(screen.getByRole("navigation", { name: "主导航" })).getByRole("button", { name: /^设置/ }));
  await flush();
  return app;
};
/** A press as a keyboard's: what is pressed has the focus. */
const press = async (el) => {
  el.focus();
  await click(el);
};

describe("更换邮箱", () => {
  const opener = () => inMain().queryByRole("button", { name: "更换邮箱" });
  const box = (label) => within(dialog()).getByLabelText(label);
  const type = (label, value) => fireEvent.change(box(label), { target: { value } });
  const inDialog = (name) => within(dialog()).getByRole("button", { name });
  const shownAddress = () => document.querySelector(".kv dd").textContent;
  /** The dialog, its first step filled in and sent. */
  const asked = async (api, email = "new@example.test") => {
    await openProfile(api);
    await press(opener());
    type("新邮箱", email);
    type("当前密码", "my-password");
    await click(inDialog("发送验证码"));
  };

  it("the address and the password, then the digits of the mail: my page has the new address at once", async () => {
    const askEmailChange = vi.fn(async () => ({ ok: true }));
    const confirmEmailChange = vi.fn(async () => ({ email: "new@example.test" }));
    await openProfile({ askEmailChange, confirmEmailChange });
    expect(document.body.textContent).not.toContain("邮箱不能修改");
    await press(opener());
    expect(document.activeElement).toBe(box("新邮箱"));
    expect([box("新邮箱"), box("当前密码")].map((el) => el.getAttribute("autocomplete"))).toEqual(["email", "current-password"]);
    expect(inDialog("发送验证码").disabled).toBe(true);
    type("新邮箱", " new@example.test ");
    type("当前密码", "my-password");
    await click(inDialog("发送验证码"));
    expect(askEmailChange.mock.calls).toEqual([["new@example.test", "my-password"]]);
    expect(dialog().textContent).toContain("我们给 new@example.test 寄了一封信");
    expect(shownAddress()).toContain("me@example.test");
    expect(document.activeElement).toBe(box("验证码"));
    expect([box("验证码").getAttribute("autocomplete"), box("验证码").getAttribute("inputmode")]).toEqual(["one-time-code", "numeric"]);
    type("验证码", "12 34");
    expect(inDialog("更换").disabled).toBe(true);
    type("验证码", "123 456");
    expect(box("验证码").value).toBe("123456");
    await click(inDialog("更换"));
    expect(confirmEmailChange.mock.calls).toEqual([["123456"]]);
    expect(dialog()).toBeNull();
    expect(shownAddress()).toContain("new@example.test");
    expect(toastText()).toBe("登录邮箱已更换");
    expect(document.activeElement).toBe(opener());
  });

  it("Enter in a box sends the step it is in", async () => {
    const askEmailChange = vi.fn(async () => ({ ok: true }));
    const confirmEmailChange = vi.fn(async () => ({ email: "new@example.test" }));
    await openProfile({ askEmailChange, confirmEmailChange });
    await press(opener());
    // (A form with two boxes is sent by Enter only if it has a submit button, and a disabled one sends nothing: the step's own.)
    expect([inDialog("发送验证码").type, inDialog("发送验证码").form]).toEqual(["submit", box("新邮箱").form]);
    fireEvent.submit(box("新邮箱").form);
    await flush();
    expect(askEmailChange).not.toHaveBeenCalled();
    type("新邮箱", "new@example.test");
    type("当前密码", "my-password");
    fireEvent.submit(box("新邮箱").form);
    await flush();
    type("验证码", "123456");
    fireEvent.submit(box("验证码").form);
    await flush();
    expect(confirmEmailChange).toHaveBeenCalledTimes(1);
  });

  it("one that was changed on another device is the one shown as the page opens", async () => {
    await openProfile({ getMe: async () => ({ ...ME, email: "elsewhere@example.test", emailChangeable: true }) });
    expect(shownAddress()).toContain("elsewhere@example.test");
  });

  it("where the e-mail cannot be changed, and until the service has said that it can, there is no 更换", async () => {
    for (const getMe of [async () => ({ ...ME, emailChangeable: false }), async () => ME, () => new Promise(() => {})]) {
      await openProfile({ getMe });
      expect(shownAddress()).toBe("me@example.test");
      expect(opener()).toBeNull();
      cleanup();
    }
  });

  it.each([
    ["wrong_password", 403, "当前密码", "密码不对，请再试一次。"],
    ["same_email", 400, "新邮箱", "这就是你现在的登录邮箱，换一个别的。"],
    ["invalid_request", 400, "新邮箱", "邮箱格式不正确"],
    ["rate_limited", 429, "当前密码", "试的次数太多了，过一会儿再试，最多等一小时。"],
    ["network_error", 0, "当前密码", "连不上服务，请检查网络后重试。"],
  ])("the first step refused with %s stays, what was typed in it and the reason under its box", async (code, status, label, text) => {
    await asked({ askEmailChange: async () => Promise.reject(apiError(status, code)) });
    expect(box(label).closest(".field").textContent).toContain(text);
    expect([box("新邮箱").value, box("当前密码").value]).toEqual(["new@example.test", "my-password"]);
    expect(toastText()).toBeNull();
    type(label, "something else");
    expect(dialog().textContent).not.toContain(text);
  });

  it("an address that is none is said so before anything is sent", async () => {
    const askEmailChange = vi.fn();
    await asked({ askEmailChange }, "not an address");
    expect(box("新邮箱").closest(".field").textContent).toContain("邮箱格式不正确");
    expect(askEmailChange).not.toHaveBeenCalled();
  });

  it("wrong digits are said under their box, and a new mail can be asked for; the digits typed before are gone then", async () => {
    const askEmailChange = vi.fn(async () => ({ ok: true }));
    const confirmEmailChange = vi.fn(async () => Promise.reject(apiError(400, "wrong_code")));
    await asked({ askEmailChange, confirmEmailChange });
    type("验证码", "111111");
    await click(inDialog("更换"));
    expect(box("验证码").closest(".field").textContent).toContain("就点「重新发送」");
    expect(shownAddress()).toContain("me@example.test");
    await click(inDialog("重新发送"));
    expect(askEmailChange.mock.calls).toEqual([["new@example.test", "my-password"], ["new@example.test", "my-password"]]);
    expect(box("验证码").value).toBe("");
    expect(dialog().textContent).not.toContain("就点「重新发送」");
    expect(toastText()).toBe("已重新发送，请填最近收到的那封信里的数字");
  });

  it("a mail asked for again and refused: under the digits, or back at the box it is about", async () => {
    const askEmailChange = vi.fn(async () => Promise.reject(apiError(403, "wrong_password"))).mockResolvedValueOnce({ ok: true }).mockRejectedValueOnce(apiError(429, "rate_limited"));
    await asked({ askEmailChange });
    await click(inDialog("重新发送"));
    expect(box("验证码").closest(".field").textContent).toContain("最多等一小时");
    await click(inDialog("重新发送"));
    expect(box("当前密码").closest(".field").textContent).toContain("密码不对，请再试一次。");
  });

  it("换个邮箱 goes back to the first step, what was typed still there, the focus in its first box", async () => {
    await asked({ askEmailChange: async () => ({ ok: true }) });
    await press(inDialog("换个邮箱"));
    expect([box("新邮箱").value, box("当前密码").value]).toEqual(["new@example.test", "my-password"]);
    expect(document.activeElement).toBe(box("新邮箱"));
  });

  it("is not left while something is being sent; closed and opened again it starts anew, the password gone", async () => {
    const pending = deferred();
    await asked({ askEmailChange: () => pending.promise });
    fireEvent.click(inDialog("关闭"));
    expect(inDialog("正在发送…").disabled).toBe(true);
    pending.resolve({ ok: true });
    await flush();
    await click(inDialog("取消"));
    expect(dialog()).toBeNull();
    await press(opener());
    expect([box("新邮箱").value, box("当前密码").value]).toEqual(["", ""]);
  });
});

describe("登录的设备", () => {
  const HERE = { id: "s1", current: true, system: "windows", browser: "chrome", app: false, inUse: true, lastUsedAt: new Date(NOW).toISOString() };
  const DAY = 24 * 60 * 60 * 1000;
  const device = (id, over) => ({ ...HERE, id, current: false, inUse: false, lastUsedAt: new Date(NOW - 20 * DAY).toISOString(), ...over });
  const PHONE = device("s2", { system: "iphone", browser: null, app: true, inUse: true });
  const TABLET = device("s3", { system: "android", browser: "firefox", lastUsedAt: new Date(NOW).toISOString() });
  const OTHER = device("s4", { system: null, browser: null });
  const section = () => inMain().getByRole("region", { name: "登录的设备" });
  const lines = () => [...section().querySelectorAll("li")].map((li) => [li.querySelector("strong").textContent, li.querySelector("p").textContent]);
  const all = () => within(section()).queryByRole("button", { name: "退出其他所有设备" });
  const open = (devices, api) => openProfile({ listDevices: async () => ({ devices }), ...api });

  it("names each and the day it was last used, this one first and without a 退出", async () => {
    await open([HERE, PHONE, TABLET, OTHER]);
    expect(lines()).toEqual([
      ["Windows 电脑 · Chrome", "这台设备"],
      ["iPhone · Haiyo 应用", "正在使用"],
      ["安卓设备 · Firefox", "今天用过"],
      ["其他设备", "10月27日用过"],
    ]);
    expect(within(section()).getAllByRole("button").map((b) => b.getAttribute("aria-label") ?? b.textContent)).toEqual(["退出 iPhone · Haiyo 应用", "退出 安卓设备 · Firefox", "退出 其他设备", "退出其他所有设备"]);
  });

  it("many are folded to the first five; 查看全部 brings the rest, the focus on the first of them; 退出其他所有设备 is in sight either way", async () => {
    await open([HERE, PHONE, ...Array.from({ length: 38 }, (_, i) => device(`m${i}`, {}))]);
    expect(lines()).toHaveLength(5);
    expect(all()).toBeTruthy();
    await press(within(section()).getByRole("button", { name: "查看全部 40 台设备" }));
    expect(lines()).toHaveLength(40);
    expect(document.activeElement).toBe(section().querySelectorAll("li")[5].querySelector("button"));
    expect(within(section()).queryByRole("button", { name: /^查看全部/ })).toBeNull();
  });

  it("six are shown as they are", async () => {
    await open([HERE, PHONE, TABLET, OTHER, device("s5", {}), device("s6", {})]);
    expect(lines()).toHaveLength(6);
  });

  it("signed in only here: nothing to sign out", async () => {
    await open([HERE]);
    expect(lines()).toHaveLength(1);
    expect(within(section()).queryAllByRole("button")).toEqual([]);
  });

  it("退出 signs that one out without asking; the focus goes on to the next one's, at the end to the heading", async () => {
    const endDevice = vi.fn(async () => ({ ok: true }));
    await open([HERE, PHONE, TABLET, OTHER], { endDevice });
    await press(within(section()).getByRole("button", { name: "退出 iPhone · Haiyo 应用" }));
    expect(dialog()).toBeNull();
    expect(toastText()).toBe("iPhone · Haiyo 应用 已退出登录");
    expect(document.activeElement).toBe(within(section()).getByRole("button", { name: "退出 安卓设备 · Firefox" }));
    await press(within(section()).getByRole("button", { name: "退出 其他设备" }));
    expect(document.activeElement).toBe(within(section()).getByRole("button", { name: "退出 安卓设备 · Firefox" }));
    await press(document.activeElement);
    expect(endDevice.mock.calls).toEqual([["s2"], ["s4"], ["s3"]]);
    expect(lines()).toEqual([["Windows 电脑 · Chrome", "这台设备"]]);
    expect(all()).toBeNull();
    expect(document.activeElement).toBe(within(section()).getByRole("heading", { name: "登录的设备" }));
  });

  it("退出其他所有设备 leaves this one", async () => {
    const endOtherDevices = vi.fn(async () => ({ ok: true }));
    await open([HERE, PHONE, TABLET], { endOtherDevices });
    await press(all());
    expect(endOtherDevices).toHaveBeenCalledTimes(1);
    expect(lines()).toEqual([["Windows 电脑 · Chrome", "这台设备"]]);
    expect(toastText()).toBe("其他设备都已退出登录");
    expect(document.activeElement).toBe(within(section()).getByRole("heading", { name: "登录的设备" }));
  });

  it("one that had signed out by itself goes from the list; any other failure leaves it there and says so", async () => {
    const endDevice = vi.fn(async () => Promise.reject(apiError(0, "network_error"))).mockRejectedValueOnce(apiError(404, "not_found"));
    await open([HERE, PHONE, TABLET], { endDevice });
    await press(within(section()).getByRole("button", { name: "退出 iPhone · Haiyo 应用" }));
    expect(lines().map(([name]) => name)).toEqual(["Windows 电脑 · Chrome", "安卓设备 · Firefox"]);
    const still = within(section()).getByRole("button", { name: "退出 安卓设备 · Firefox" });
    await press(still);
    expect(lines()).toHaveLength(2);
    expect(toastText()).toBe("连不上服务，请检查网络后重试。");
    expect(document.activeElement).toBe(still);
  });

  it("a list that could not be read says so and is read again on request", async () => {
    const listDevices = vi.fn(async () => ({ devices: [HERE] })).mockRejectedValueOnce(apiError(0, "network_error"));
    await openProfile({ listDevices });
    expect(section().textContent).toContain("暂时读不到你在哪些设备上登录。");
    await click(within(section()).getByRole("button", { name: "重试" }));
    expect(lines()).toHaveLength(1);
  });
});
