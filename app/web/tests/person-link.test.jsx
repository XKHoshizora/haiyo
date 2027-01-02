// @vitest-environment jsdom
// A person's link `/u/<account id>`, what their QR code holds (docs/design/2027-01-02-friend-request-note-and-qr-card.md, 二): their profile
// over the chat list, with the friend request to send at once; nobody to be found is the lookup's own sentence; my own says it is mine. What
// keeps it over a sign-in is the Agent's link's (tests/auth-app.test.jsx).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, within } from "@testing-library/react";
import { ANN, D1, ME, ME_ID, apiError, deferred, direct, emptySocial, syncOf } from "./fixtures.js";
import { DORA, PEOPLE, button, click, elapse, flush, installBrowser, openApp, toastText } from "./harness.jsx";

beforeEach(installBrowser);
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const person = (who) => ({ ...who, avatarVersion: 0 });
const dialogs = () => [...document.querySelectorAll('[role="dialog"]')];
const top = () => within(dialogs().at(-1));
/** A step of the history is the browser's and takes its own time: waited for, not timed. */
const until = async (there) => {
  for (let i = 0; i < 200 && !there(); i += 1) await elapse(10);
  expect(there()).toBe(true);
};
/** The app opened at `path`. `social`: with the site's Agent social switch on, or off. */
async function openAt(path, { personCard, social = false, ...options } = {}) {
  history.replaceState(null, "", path);
  const api = {
    personCard: vi.fn(personCard ?? (async () => person(PEOPLE[DORA]))),
    searchPrincipals: vi.fn(async () => ({ circle: [], exact: null })),
    sendFriendRequest: vi.fn(async () => ({ id: "r1" })),
  };
  const sync = () => ({ ...syncOf([direct(D1, ANN)]), ...(social ? { social: { enabled: true } } : {}) });
  await openApp({ sync, api, ...options });
  return api;
}

describe("a person's link /u/<id>", () => {
  it.each([true, false])("signed in: their profile over the chat list, and a request can be sent at once (the site's Agent social switch: %s)", async (social) => {
    const api = await openAt(`/u/${DORA.toUpperCase()}`, { social });
    expect(api.personCard.mock.calls).toEqual([[DORA]]);
    expect(location.pathname).toBe("/");
    expect(dialogs()).toHaveLength(1);
    expect(top().getByRole("heading", { name: "朵拉" })).toBeTruthy();
    expect(top().getByText("@dora")).toBeTruthy();
    await click(top().getByRole("button", { name: "发送好友申请" }));
    expect(api.sendFriendRequest.mock.calls[0][0]).toBe("dora");
    expect(toastText()).toBe("好友申请已发送");
    await click(top().getByRole("button", { name: "关闭" }));
    expect(dialogs()).toHaveLength(0);
    expect(location.pathname).toBe("/");
    // (Asked for once: a look at the list again does not open it anew.)
    await flush();
    expect(api.personCard).toHaveBeenCalledTimes(1);
  });

  it("while it is read a sheet says so, and it can be closed: what comes then opens nothing", async () => {
    let answer;
    await openAt(`/u/${DORA}`, { personCard: () => new Promise((resolve) => (answer = resolve)) });
    expect(top().getByRole("status").textContent).toBe("正在读取…");
    await click(top().getByRole("button", { name: "关闭" }));
    expect(dialogs()).toHaveLength(0);
    answer(person(PEOPLE[DORA]));
    await flush();
    expect(dialogs()).toHaveLength(0);
    expect(toastText()).toBeNull();
  });

  it("a friend's, before my friends are read: the sheet still says it is reading, and no request is offered; then 发消息", async () => {
    const friends = deferred();
    await openAt(`/u/${ANN}`, { personCard: async () => person(PEOPLE[ANN]), handlers: { social: () => friends.promise } });
    expect(top().getByRole("status").textContent).toBe("正在读取…");
    expect(top().queryByRole("button", { name: "发送好友申请" })).toBeNull();
    friends.resolve({ ...emptySocial(), friends: [PEOPLE[ANN]] });
    await flush();
    expect(dialogs()).toHaveLength(1);
    expect(top().getByRole("button", { name: "发消息" })).toBeTruthy();
  });

  it("the sheet gives way to the profile, which has the one entry of the history the sheet had: Back closes it", async () => {
    let answer;
    await openAt(`/u/${DORA}`, { personCard: () => new Promise((resolve) => (answer = resolve)) });
    const entry = () => history.state;
    const [{ index }, sheet] = [entry(), entry().layers[0]];
    answer(person(PEOPLE[DORA]));
    await until(() => entry().layers.length === 1 && entry().layers[0] !== sheet);
    expect([entry().index, dialogs().length]).toEqual([index, 1]);
    expect(document.activeElement.closest('[role="dialog"]')).toBe(dialogs()[0]);
    history.back();
    await until(() => dialogs().length === 0);
    expect([location.pathname, entry().index, entry().layers]).toEqual(["/", index - 1, []]);
  });

  it("nobody to be found (no such id, an Agent's, an account stopped or erased): the lookup's own sentence, and nothing stays open", async () => {
    await openAt(`/u/${DORA}`, { personCard: async () => Promise.reject(apiError(404, "not_found")) });
    expect(toastText()).toBe("没有找到这个账号。");
    expect(dialogs()).toHaveLength(0);
  });

  it("a read that failed says so and can be tried again", async () => {
    const api = await openAt(`/u/${DORA}`, { personCard: async () => Promise.reject(apiError(429, "rate_limited")) });
    expect(toastText()).toBeNull();
    expect(top().getByRole("alert").textContent).toContain("名片暂时无法读取");
    api.personCard.mockResolvedValueOnce(person(PEOPLE[DORA]));
    await click(top().getByRole("button", { name: "重试" }));
    expect(api.personCard).toHaveBeenCalledTimes(2);
    expect(top().getByRole("button", { name: "发送好友申请" })).toBeTruthy();
  });

  it("my own: it says it is mine, and offers nothing to send; a friend's: 发消息", async () => {
    await openAt(`/u/${ME_ID}`, { social: true, personCard: async () => person({ id: ME_ID, handle: ME.handle, displayName: ME.displayName }) });
    expect(top().getByText("这是你自己的账号。")).toBeTruthy();
    expect(top().getByRole("button", { name: "发送好友申请" }).disabled).toBe(true);
    expect(top().queryByRole("button", { name: /拉黑|举报|备注/ })).toBeNull();
    cleanup();
    await openAt(`/u/${ANN}`, { personCard: async () => person(PEOPLE[ANN]), social: false });
    expect(top().getByRole("heading", { name: "小安" })).toBeTruthy();
  });

  it.each(["/u/not-an-id", `/u/${DORA}/x`, `/U/${DORA}`, `/x/${DORA}`])("%s is the chat list, and nothing is asked", async (path) => {
    const api = await openAt(path);
    expect(api.personCard).not.toHaveBeenCalled();
    expect(dialogs()).toHaveLength(0);
    expect(button(/^消息/)).toBeTruthy();
  });
});
