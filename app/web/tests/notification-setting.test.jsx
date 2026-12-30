// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { ANN, D1, ME, apiError, direct, syncOf, wire } from "./fixtures.js";
import { flush, installBrowser, openApp } from "./harness.jsx";
import { installShell } from "./shell-fake.js";

/**
 * 设置 → 通知 → 通知里显示什么 (the owner's rule, 2026-12-07): one question, three answers saying what the notification shows, saved at
 * once (no save button: the account's settings beside it have none), the account's own (`GET`/`PATCH /api/me` `notificationDetail`),
 * read again when the list is drawn — so a reload keeps it. In the iOS app; in a browser that notifies, under its own line
 * (tests/browser-notifications.test.jsx).
 */
let shell;
beforeEach(() => {
  installBrowser();
  shell = installShell();
});
afterEach(() => {
  cleanup();
  shell.remove();
  vi.restoreAllMocks();
});

const baseSync = () => syncOf([direct(D1, ANN, { lastSeq: 1, readSeq: 1 })], [wire(D1, 1, ANN, "早")]);
const goSettings = async () => {
  fireEvent.click(within(screen.getByRole("navigation", { name: "主导航" })).getByRole("button", { name: /^设置/ }));
  await flush();
};
const group = () => screen.getByRole("radiogroup", { name: "通知里显示什么" });
const radio = (name) => within(group()).getByRole("radio", { name });
const OPTIONS = ["谁发的，和消息内容", "只显示是谁发的", "只提示有新消息"];
/** A service that keeps what it is sent: `GET /api/me` says what `PATCH` saved. */
function service(initial) {
  const held = { detail: initial };
  return {
    held,
    getMe: vi.fn(async () => ({ ...ME, ...(held.detail === undefined ? {} : { notificationDetail: held.detail }) })),
    updateNotificationDetail: vi.fn(async (detail) => {
      held.detail = detail;
      return { id: ME.id, handle: ME.handle, displayName: ME.displayName, avatarVersion: 0 };
    }),
  };
}

describe("通知里显示什么", () => {
  it("is in the settings list under 通知: the question and its three answers in that order, the default 谁发的，和消息内容 (an account that never chose)", async () => {
    const api = service(undefined);
    await openApp({ sync: baseSync, api });
    await goSettings();
    const label = [...document.querySelectorAll(".list-col .rows-label")].find((x) => x.textContent === "通知");
    expect(label).toBeTruthy();
    expect(within(group()).getAllByRole("radio").map((r) => r.closest("label").textContent)).toEqual(OPTIONS);
    expect(radio("谁发的，和消息内容").checked).toBe(true);
    expect(radio("只显示是谁发的").checked).toBe(false);
    // Saved at once: no save button in it.
    expect(within(group().closest("li")).queryByRole("button")).toBeNull();
  });

  it("in a browser that cannot notify there is neither the question nor the heading 通知", async () => {
    shell.remove();
    await openApp({ sync: baseSync, api: service("full") });
    await goSettings();
    const labels = [...document.querySelectorAll(".list-col .rows-label")].map((x) => x.textContent);
    expect(labels).toContain("关于");
    expect(labels).not.toContain("通知");
    expect(screen.queryByRole("radiogroup", { name: "通知里显示什么" })).toBeNull();
  });

  it("each answer is saved at once, sent as full | sender | none, and shown chosen", async () => {
    const api = service("full");
    await openApp({ sync: baseSync, api });
    await goSettings();
    for (const [name, value] of [["只显示是谁发的", "sender"], ["只提示有新消息", "none"], ["谁发的，和消息内容", "full"]]) {
      fireEvent.click(radio(name));
      await flush();
      expect(api.updateNotificationDetail).toHaveBeenLastCalledWith(value);
      expect(radio(name).checked).toBe(true);
    }
    expect(api.updateNotificationDetail).toHaveBeenCalledTimes(3);
  });

  it("a reload keeps it: the list reads it again from the account", async () => {
    const api = service("full");
    await openApp({ sync: baseSync, api });
    await goSettings();
    fireEvent.click(radio("只提示有新消息"));
    await flush();
    expect(api.held.detail).toBe("none");
    cleanup();
    await openApp({ sync: baseSync, api });
    await goSettings();
    expect(radio("只提示有新消息").checked).toBe(true);
    expect(radio("谁发的，和消息内容").checked).toBe(false);
  });

  it("read again when the app learns the account anew (a full sync, as on every reconnect): a choice made on another device shows", async () => {
    const api = service("none");
    // Each sync's `me` is a fresh object, as the service's parsed answer is (the fixtures share one ME object).
    const { transport, timers } = await openApp({ sync: () => ({ ...baseSync(), me: { ...ME } }), api });
    await goSettings();
    expect(radio("只提示有新消息").checked).toBe(true);
    // Another phone chose 谁发的，和消息内容; this page learns of it at its next full sync (here: the socket drops and comes back).
    api.held.detail = "full";
    await act(async () => transport.socket.drop(1006));
    await act(async () => timers.advance(60_000));
    await flush();
    expect(radio("谁发的，和消息内容").checked).toBe(true);
    expect(radio("只提示有新消息").checked).toBe(false);
  });

  it("choosing the answer already checked saves it again (a page that was stale is made true)", async () => {
    const api = service("none");
    await openApp({ sync: baseSync, api });
    await goSettings();
    // Meanwhile another device chose full, and this page has not heard of it yet.
    api.held.detail = "full";
    fireEvent.click(radio("只提示有新消息"));
    await flush();
    expect(api.updateNotificationDetail).toHaveBeenCalledTimes(1);
    expect(api.updateNotificationDetail).toHaveBeenLastCalledWith("none");
    expect(api.held.detail).toBe("none");
    expect(radio("只提示有新消息").checked).toBe(true);
  });

  it("a refusal is said under it and the answer stays as the service holds it; nothing is toasted", async () => {
    const api = service("sender");
    api.updateNotificationDetail.mockRejectedValueOnce(apiError(500, "internal"));
    await openApp({ sync: baseSync, api });
    await goSettings();
    fireEvent.click(radio("只提示有新消息"));
    await flush();
    expect(radio("只显示是谁发的").checked).toBe(true);
    expect(radio("只提示有新消息").checked).toBe(false);
    const alert = within(group().closest("li")).getByRole("alert");
    expect(alert.textContent).not.toBe("");
    expect(group().getAttribute("aria-describedby")).toBe(alert.id);
  });

  it("while it cannot be read, its answers are off and it says so, with 重试", async () => {
    const api = service("none");
    api.getMe.mockRejectedValueOnce(apiError(500, "internal"));
    await openApp({ sync: baseSync, api });
    await goSettings();
    expect(within(group()).getAllByRole("radio").every((r) => r.disabled || r.closest("fieldset").disabled)).toBe(true);
    const li = group().closest("li");
    expect(li.textContent).toContain("没能读取这项设置");
    fireEvent.click(within(li).getByRole("button", { name: "重试" }));
    await flush();
    expect(radio("只提示有新消息").checked).toBe(true);
    expect(group().disabled).toBe(false);
  });

  it("reachable by keyboard and screen reader: native radios in one named group, each named by its words; each answer a 44 px target that wraps at 360 px", () => {
    const css = readFileSync(path.join(import.meta.dirname, "..", "src", "styles.css"), "utf8");
    expect(css).toMatch(/\.rows-setting \.checks label \{[^}]*min-height: 44px/);
    expect(css).toMatch(/\n\.checks label \{[^}]*overflow-wrap: anywhere/); // (every list of answers: a name may stand in one)
  });

  it("radios are focusable and share one name (arrow keys move between them, as a radio group does)", async () => {
    const api = service("full");
    await openApp({ sync: baseSync, api });
    await goSettings();
    const radios = within(group()).getAllByRole("radio");
    expect(new Set(radios.map((r) => r.name)).size).toBe(1);
    for (const r of radios) expect(r.tabIndex).not.toBe(-1);
    radio("只显示是谁发的").focus();
    expect(document.activeElement).toBe(radio("只显示是谁发的"));
  });
});
