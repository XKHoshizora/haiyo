// @vitest-environment jsdom
// What a new account meets (pages/StartHere.jsx; the owner's ruling, 2026-12-16): on the chats page and in 通讯录, one short line and two real
// next steps, 创建我的第一个 Agent and 找朋友 — in the list, and in the main pane instead of 「选择一个会话开始聊天」 / 「选择一位联系人」 when there
// is nothing to choose. Over the real data layer (fake transport and route API).
import React from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, screen, within } from "@testing-library/react";
import { A1, AG1, ANN, D1, PRINCIPALS, agentConv, agentPrincipal, direct, emptySocial, syncOf, wire } from "./fixtures.js";
import { PEOPLE, click, flush, goContacts, installBrowser, openApp, push, request } from "./harness.jsx";

beforeEach(installBrowser);
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const startIn = (part) => document.querySelector(`${part} .start-here`);
const buttonsOf = (node) => [...node.querySelectorAll(".start-actions button")].map((b) => b.textContent);

describe("a new account", () => {
  it("sees on the chats page one line and the two next steps, in the list and in the main pane", async () => {
    await openApp();
    for (const part of [".list-col", ".main-col"]) {
      expect(startIn(part).querySelector(".start-line").textContent).toBe("还没有会话");
      expect(buttonsOf(startIn(part))).toEqual(["创建我的第一个 Agent", "找朋友"]);
    }
    expect(document.querySelector(".main-col").textContent).not.toContain("选择一个会话开始聊天");
    expect(document.querySelector(".list-col").textContent).not.toContain("右上角");
  });

  it("创建我的第一个 Agent opens the form that makes one", async () => {
    await openApp();
    await click(within(startIn(".main-col")).getByRole("button", { name: "创建我的第一个 Agent" }));
    expect(window.location.pathname).toBe("/agents/new");
  });

  it("找朋友 opens the dialog that finds a friend", async () => {
    await openApp();
    await click(within(startIn(".main-col")).getByRole("button", { name: "找朋友" }));
    expect(screen.getByRole("dialog", { name: "添加好友" })).toBeTruthy();
  });

  it("an incoming request does not close an open 找朋友, on the chats page or in 通讯录", async () => {
    for (const where of ["chats", "contacts"]) {
      const { env, transport } = await openApp();
      if (where === "contacts") await goContacts();
      await click(within(startIn(".list-col")).getByRole("button", { name: "找朋友" }));
      expect(screen.getByRole("dialog", { name: "添加好友" })).toBeTruthy();
      env.social = { ...emptySocial(), incoming: [request("r1", PEOPLE[ANN])] };
      await push(transport, { type: "social" });
      await flush();
      // (The list changed under it: the request's row is there, the empty block gone.)
      if (where === "contacts") expect(document.querySelector(".list-col .start-here")).toBeNull();
      expect(screen.getByRole("dialog", { name: "添加好友" })).toBeTruthy();
      cleanup();
    }
  });

  it("whose earlier Agents are all deleted is offered 创建 Agent, not a first one", async () => {
    // (Its conversation stays readable in the chats list: the empty address book is where the two steps show.)
    await openApp({ sync: () => syncOf([agentConv(A1, AG1, { agent: { paused: false, deleted: true } })], [], [...PRINCIPALS, agentPrincipal(AG1)]) });
    await goContacts();
    expect(buttonsOf(startIn(".main-col"))).toEqual(["创建 Agent", "找朋友"]);
  });

  it("sees the same in 通讯录, in the list and in the main pane instead of 「选择一位联系人」", async () => {
    await openApp();
    await goContacts();
    for (const part of [".list-col", ".main-col"]) {
      expect(startIn(part).querySelector(".start-line").textContent).toBe("还没有联系人");
      expect(buttonsOf(startIn(part))).toEqual(["创建我的第一个 Agent", "找朋友"]);
    }
  });

  it("once there is someone to choose, the main panes say so again, and the lists list", async () => {
    await openApp({ sync: () => syncOf([direct(D1, ANN, { lastSeq: 1, readSeq: 1 })], [wire(D1, 1, ANN, "早")]), social: { ...emptySocial(), friends: [PEOPLE[ANN]] } });
    expect(document.querySelector(".main-col").textContent).toBe("选择一个会话开始聊天");
    expect(document.querySelector(".start-here")).toBeNull();
    await goContacts();
    expect(document.querySelector(".main-col").textContent).toBe("选择一位联系人");
    expect(document.querySelector(".start-here")).toBeNull();
  });
});
