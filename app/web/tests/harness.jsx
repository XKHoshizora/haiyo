// The whole App over a real data layer with the fake transport and a fake route API, for the contact and group pages.
import React from "react";
import { vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { App } from "../src/App.jsx";
import { createDataLayer } from "../src/data/store.jsx";
import { ANN, BO, ME, ME_ID, apiError, at, emptySocial, fakeTimers, fakeTransport, principal, syncOf } from "./fixtures.js";

export const NOW = new Date(2026, 10, 16, 12, 0).getTime();
export const DORA = "00000000-0000-4000-8000-0000000000a4";
export const CY = "00000000-0000-4000-8000-0000000000a5";
export const EVE = "00000000-0000-4000-8000-0000000000a6";
export const D2 = "00000000-0000-4000-8000-0000000000c3";
export const pub = (id, handle, displayName) => ({ id, handle, displayName });
export const PEOPLE = {
  [ANN]: pub(ANN, "ann", "小安"),
  [BO]: pub(BO, "bo", "阿波"),
  [DORA]: pub(DORA, "dora", "朵拉"),
  [CY]: pub(CY, "chen", "小陈"),
  [EVE]: pub(EVE, "eve", "伊芙"),
};
export const request = (id, who, extra = {}) => ({
  id,
  principal: who,
  createdAt: new Date(NOW - 5 * 60 * 1000).toISOString(),
  expiresAt: new Date(NOW + 24 * 60 * 60 * 1000 - 5 * 60 * 1000).toISOString(),
  ...extra,
});

/** Lets pending promises and zero-delay timers run. */
export const flush = () =>
  act(async () => {
    // At least 6 turns; then on while the work is still moving (timers scheduled or cleared), at most 60 in all.
    let before = -1;
    for (let i = 0; i < 60; i += 1) {
      await vi.advanceTimersByTimeAsync(0);
      const count = vi.getTimerCount();
      if (i >= 5 && count === before) break;
      before = count;
    }
  });
/** Moves the fake clock forward, running what falls due. */
export const elapse = (ms) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
export const toastText = () => document.querySelector(".toast")?.textContent ?? null;
export const push = (transport, event) => act(() => transport.socket.emit(event));

/** Fake timers and browser stubs the pages need; call from beforeEach, and vi.useRealTimers() in afterEach. */
export function installBrowser() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "setImmediate", "clearImmediate", "Date"] });
  vi.setSystemTime(NOW);
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.spyOn(Element.prototype, "getClientRects").mockImplementation(() => [{ top: 0 }]);
  Element.prototype.scrollIntoView = () => {};
  history.replaceState(null, "", "/");
}

/**
 * @param {object} options
 * @param {() => object} options.sync the /api/sync answer (called again on every refetch)
 * @param {object} options.social the live /api/social answer; the fake routes change it, tests may too
 * @param {object} options.api route fakes replacing the defaults
 * @param {object} options.handlers the sync engine's other answers (fakeTransport handlers: agents, agent, run, models…)
 * @param {() => object} options.site the answer of `GET /api/site` (none: the route is not there)
 * @param {object} options.session the sign-in gate's other routes (signOut, registerWebPush…)
 */
export async function openApp({ sync, social = emptySocial(), api = {}, handlers = {}, site, session = {} } = {}) {
  const env = { social, sync: sync ?? (() => syncOf([])) };
  const transport = fakeTransport({
    sync: () => env.sync(),
    social: () => structuredClone(env.social),
    conversation: (id) => {
      const found = env.sync().conversations.find((c) => c.id === id);
      if (!found) throw apiError(404, "not_found");
      return structuredClone(found);
    },
    ...handlers,
  });
  if (site) transport.getSite = async () => site();
  const calls = {
    markRead: vi.fn(async (_id, seq) => ({ readSeq: seq })),
    listMessages: vi.fn(async () => ({ messages: [], nextBefore: null })),
    sendMessage: vi.fn(() => new Promise(() => {})),
    sentByTxn: vi.fn(async () => Promise.reject(apiError(404, "not_found"))),
    lookupPrincipal: vi.fn(async (handle) => {
      const found = Object.values(PEOPLE).find((p) => p.handle === handle);
      if (!found) throw apiError(404, "not_found");
      return found;
    }),
    ...api,
  };
  let n = 0;
  // (The data layer's own timers: a reconnect's backoff runs only when the test advances them.)
  const timers = fakeTimers();
  const layer = createDataLayer({ transport, api: calls, timers, now: () => NOW, random: () => 0.5, uuid: () => `tx-${++n}` });
  render(<App api={{ getMe: async () => ME, ...session }} createLayer={() => layer} />);
  await flush();
  return { env, layer, transport, api: calls, timers };
}

const rail = (name) => within(screen.getByRole("navigation", { name: "主导航" })).getByRole("button", { name });
export const goContacts = async () => {
  fireEvent.click(rail(/^通讯录/));
  await flush();
};
export const goChats = async () => {
  fireEvent.click(rail(/^消息/));
  await flush();
};
export const click = async (target) => {
  fireEvent.click(typeof target === "string" ? screen.getByText(target) : target);
  await flush();
};
/**
 * Presses `line`, 300 px down in the list (700 px high) of a chat, for what it opens, which then ends `ends` px down in a list of 1200 (jsdom has
 * no layout): how far the list goes. By default it would end under the writing box, and 112 brings it into sight with a little room. Everything has
 * a box of its own: the line is 20 px high, what it opens begins under it (`pushed`: stands over it and pushes it down), what holds both reaches from
 * the first to that end, and a message goes on for 40 px more.
 */
export const openInChat = async (line, ends = 800, pushed = false) => {
  const list = document.querySelector("ol.messages");
  const from = list.scrollTop;
  const holders = new Set();
  for (let node = line.parentElement; node; node = node.parentElement) holders.add(node);
  const boxOf = (node) => {
    if (node === line || line.contains(node)) return pushed ? [ends - 20, ends] : [300, 320];
    if (node.matches("ol.messages > .msg")) return holders.has(node) ? [260, ends + 40] : [0, 260];
    if (holders.has(node)) return [300, ends];
    if (line.compareDocumentPosition(node) === Node.DOCUMENT_POSITION_PRECEDING) return pushed ? [300, ends - 20] : [280, 300];
    return [320, ends];
  };
  Object.defineProperties(list, { clientHeight: { configurable: true, value: 700 }, scrollHeight: { configurable: true, value: 1200 }, scrollTop: { configurable: true, writable: true, value: from } });
  const measured = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function rect() {
    const gone = list.scrollTop - from;
    const [top, bottom] = this === list ? [0, 700] : boxOf(this).map((y) => y - gone);
    return { top, bottom };
  });
  await click(line);
  measured.mockRestore();
  return list.scrollTop - from;
};
export const button = (name) => screen.getByRole("button", { name });
export const inMain = () => within(document.querySelector(".main-col"));
export const dialog = () => document.querySelector('[role="dialog"]');
export const rowNames = () => [...document.querySelectorAll(".list-col .rows .row-name")].map((x) => x.textContent);
export const mainText = () => document.querySelector(".main-col").textContent;
/** The panel about the open chat: 会话资料, or a group's 群资料. */
export const inSide = () => within(document.querySelector(".side-col"));
export const sideText = () => document.querySelector(".side-col").textContent;
/** The dialog on top, where one opened another. */
export const topDialog = () => [...document.querySelectorAll('[role="dialog"]')].at(-1) ?? null;
/** Everybody in the open group: 群资料's 查看全部, a dialog. */
export const openEverybody = () => click(inSide().getByRole("button", { name: /^查看全部 \d+ 位成员$/ }));
/** …opened to take somebody out: 群资料's 移出. */
export const openTakeOut = () => click(inSide().getByRole("button", { name: "移出成员" }));
/** A member's line in that dialog. */
export const memberRow = (name) => within(document.querySelector(".member-list")).getByText(name, { selector: "strong" }).closest("li");
/** The names on the faces of 群资料, and one of them as the button it is. */
export const faceNames = () => [...document.querySelectorAll(".side-col .member-grid .tile-name")].map((x) => x.textContent);
export const faceOf = (name) => [...document.querySelectorAll(".side-col .member-grid li")].find((li) => li.querySelector(".tile-name").textContent === name);

export { ANN, BO, ME, ME_ID, at, principal };
