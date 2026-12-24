// @vitest-environment jsdom
// 「你被移出了「…」」 over the chat list (pages/TakenOut.jsx): what the sync and a pushed `gone` say of it, until 知道了.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { ANN, D1, G1, apiError, deferred, direct, group, syncOf, wire } from "./fixtures.js";
import { click, flush, installBrowser, openApp, push, rowNames, toastText } from "./harness.jsx";

beforeEach(installBrowser);
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const G2 = "00000000-0000-4000-8000-0000000000c4";
const lines = () => [...document.querySelectorAll(".rows .taken-out")].map((x) => x.textContent);
const chats = () => syncOf([direct(D1, ANN, { lastSeq: 1, readSeq: 1 }), group(G1, { lastSeq: 1, readSeq: 1 })], [wire(D1, 1, ANN, "早"), wire(G1, 1, ANN, "大家好")]);
const alone = (takenOut) => ({ ...syncOf([direct(D1, ANN, { lastSeq: 1, readSeq: 1 })], [wire(D1, 1, ANN, "早")]), ...(takenOut ? { takenOut } : {}) });

it("is said once when it happens with the group open: over the list, first, and no toast beside it", async () => {
  const { transport } = await openApp({ sync: chats });
  await click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
  await push(transport, { type: "gone", id: G1, takenOut: { title: "周末小组" } });
  await flush();
  expect(rowNames()).toEqual(["小安"]);
  expect(lines()).toEqual(["你被移出了「周末小组」知道了"]);
  expect(document.querySelector(".rows").firstElementChild.className).toContain("taken-out");
  expect(toastText()).toBeNull();
});

it("is there for somebody who was away, one line for each group, and 知道了 takes away its own", async () => {
  const answer = deferred();
  const seenTakenOut = vi.fn(() => answer.promise);
  await openApp({ sync: () => alone([{ conversationId: G1, title: "周末小组" }, { conversationId: G2, title: null }]), api: { seenTakenOut } });
  expect(lines()).toEqual(["你被移出了「周末小组」知道了", "你被移出了一个群聊知道了"]);
  const know = screen.getAllByRole("button", { name: "知道了" })[0];
  fireEvent.click(know);
  fireEvent.click(know);
  expect(seenTakenOut).toHaveBeenCalledTimes(1);
  expect(seenTakenOut).toHaveBeenCalledWith(G1);
  await act(async () => answer.resolve({ ok: true }));
  await flush();
  expect(lines()).toEqual(["你被移出了一个群聊知道了"]);
});

it("stays, with the reason, when 知道了 did not get through; goes when another of my pages said it, or I was asked back", async () => {
  const env = { sync: () => alone([{ conversationId: G1, title: "周末小组" }]) };
  const { transport } = await openApp({ sync: () => env.sync(), api: { seenTakenOut: vi.fn(async () => { throw apiError(503, "busy"); }) } });
  await click(screen.getByRole("button", { name: "知道了" }));
  expect(lines()).toHaveLength(1);
  expect(toastText()).toBeTruthy();
  await push(transport, { type: "gone", id: G1 });
  expect(lines()).toEqual([]);

  await push(transport, { type: "gone", id: G1, takenOut: { title: "周末小组" } });
  expect(lines()).toHaveLength(1);
  env.sync = chats;
  await push(transport, { type: "conversation", id: G1 });
  await flush();
  expect(lines()).toEqual([]);
  expect(rowNames()).toContain("周末小组");
});

it("is not among what a search finds", async () => {
  await openApp({ sync: () => alone([{ conversationId: G1, title: "周末小组" }]), api: { searchAll: vi.fn(async () => ({ messages: [], principals: [], nextBefore: null })) } });
  fireEvent.change(document.querySelector(".search input"), { target: { value: "小" } });
  expect(lines()).toEqual([]);
  fireEvent.change(document.querySelector(".search input"), { target: { value: "" } });
  expect(lines()).toHaveLength(1);
});
