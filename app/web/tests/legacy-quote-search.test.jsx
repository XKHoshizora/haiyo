// @vitest-environment jsdom
// Several attachments in one message (design 2026-12-01 §4.4): a caption's mentions are drawn as @name in a pending reply's quote of an
// ALBUM and in an album's search hits — and nowhere else. A legacy message (a text, a one-file message) quoted by a reply being sent, and
// a legacy search hit in either search, read byte for byte as on the code before albums (40fd7def). This file uses only what existed
// there (fixtures.js, harness.jsx, no albums.js), so that it passes on 40fd7def as it passes now.
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { ANN, BO, G1, group, syncOf, wire } from "./fixtures.js";
import { flush, installBrowser, openApp } from "./harness.jsx";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const typed = "@bo 这些";
const mention = [{ id: BO, start: 0, length: 3 }];
const TEXT = (seq = 1) => wire(G1, seq, ANN, typed, { mentions: mention });
const ONE_FILE = (seq = 1) =>
  wire(G1, seq, ANN, typed, { kind: "file", attachment: { id: "00000000-0000-4000-8000-0000000f0001", name: "单个.pdf", size: 4096, inline: false, mime: "application/pdf" }, mentions: mention });
const IN_CHAT = (list) => () => syncOf([group(G1, { lastSeq: list.length, readSeq: list.length })], list);

async function quoteOfPendingReplyTo(m) {
  installBrowser();
  const sendMessage = vi.fn(() => new Promise(() => {}));
  await openApp({ sync: IN_CHAT([m]), api: { sendMessage } });
  fireEvent.click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
  await flush();
  fireEvent.click(within(document.querySelector('li[data-msg="m1"] .msg-foot')).getByRole("button", { name: /回复/ }));
  await flush();
  const input = screen.getByLabelText("消息内容");
  fireEvent.change(input, { target: { value: "收到" } });
  fireEvent.keyDown(input, { key: "Enter" });
  await flush();
  expect(sendMessage).toHaveBeenCalledWith(G1, expect.objectContaining({ text: "收到", replyToSeq: 1 }));
  return document.querySelector('li[data-msg^="tx:"] blockquote').textContent;
}

async function globalHitRow(m, q) {
  installBrowser();
  await openApp({ sync: IN_CHAT([]), api: { searchAll: vi.fn(async () => ({ messages: [m], nextBefore: null, principals: {} })) } });
  fireEvent.change(screen.getByLabelText("搜索联系人、群聊"), { target: { value: q } });
  await act(async () => vi.advanceTimersByTimeAsync(300));
  await flush();
  return document.querySelector(".list-col .row-preview mark").closest(".row-preview").innerHTML;
}

async function chatHitRow(m, q) {
  installBrowser();
  await openApp({ sync: IN_CHAT([]), api: { searchConversation: vi.fn(async () => ({ messages: [m], nextBefore: null, principals: {} })) } });
  fireEvent.click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
  await flush();
  fireEvent.click(screen.getByRole("button", { name: "搜索本会话" }));
  await flush();
  fireEvent.change(screen.getByLabelText("在本会话中搜索"), { target: { value: q } });
  await act(async () => vi.advanceTimersByTimeAsync(300));
  await flush();
  return document.querySelector(".search-hits .row-preview").innerHTML;
}

describe("a pending reply's quote of a legacy message reads as before albums", () => {
  it("a text: its words as typed (the handle, not @name), after the sender", async () => {
    expect(await quoteOfPendingReplyTo(TEXT())).toBe("小安@bo 这些");
  });

  it("a one-file message: the file's name", async () => {
    expect(await quoteOfPendingReplyTo(ONE_FILE())).toBe("小安单个.pdf");
  });
});

describe("a legacy search hit's row reads as before albums", () => {
  it("the global search, a text", async () => {
    expect(await globalHitRow(TEXT(7), "这些")).toBe("小安：@阿波 <mark>这些</mark>");
  });

  it("the global search, a one-file message: its name, then its caption as typed", async () => {
    expect(await globalHitRow(ONE_FILE(7), "单个")).toBe("小安：<mark>单个</mark>.pdf · @bo 这些");
  });

  it("the search inside a chat, a text", async () => {
    expect(await chatHitRow(TEXT(7), "这些")).toBe("@阿波 <mark>这些</mark>");
  });

  it("the search inside a chat, a one-file message", async () => {
    expect(await chatHitRow(ONE_FILE(7), "单个")).toBe("<mark>单个</mark>.pdf · @bo 这些");
  });
});
