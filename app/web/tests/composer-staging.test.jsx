// @vitest-environment jsdom
// The composer's staged files (design 2026-12-01 §5; T8): every picked, pasted or dropped file waits as a chip above the text box
// until 发送, a single one too; the chips and the quote stay with their conversation; 发送 waits for the uploads and says why; one chip
// goes by today's route with today's body, two or more by the album route once the site allows it. Over the real data layer (T7's
// staging) with the fake transport and fake routes, as a person drives the page.
import React from "react";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { App } from "../src/App.jsx";
import { createDataLayer } from "../src/data/store.jsx";
import { AG1, AG2, ANN, ATT, D1, G1, ME, ME_ID, PRINCIPALS, agentPrincipal, apiError, direct, emptySocial, fakeFile, fakeTimers, fakeTransport, fakeUploads, group, range, syncOf, wire } from "./fixtures.js";
import { album } from "./albums.js";
import { parseCss, read, rulesFor } from "./css-rules.js";

const NOW = new Date(2026, 11, 3, 12, 0).getTime();
const FILE_MAX = 32 * 1024 ** 2;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.setSystemTime(NOW);
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.spyOn(Element.prototype, "getClientRects").mockImplementation(() => [{ top: 0 }]);
  Element.prototype.scrollIntoView = () => {};
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
  history.replaceState(null, "", "/");
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const flush = () =>
  act(async () => {
    for (let i = 0; i < 8; i += 1) await vi.advanceTimersByTimeAsync(0);
  });

const baseSync = () => syncOf([direct(D1, ANN, { lastSeq: 3, readSeq: 3 }), group(G1, { lastSeq: 12, readSeq: 12 })], [...range(D1, 1, 3), ...range(G1, 11, 12)]);

/** The app, signed in, its site allowing `perMessage` files a message (1: as shipped; 10: albums on). */
async function openApp({ perMessage = 1, sync = baseSync, api = {} } = {}) {
  const uploads = fakeUploads();
  const transport = fakeTransport({ sync, social: emptySocial });
  transport.getSite = async () => ({ attachmentsPerMessage: perMessage, attachmentMaxBytes: FILE_MAX });
  const calls = {
    sendMessage: vi.fn(() => new Promise(() => {})),
    sendAlbum: vi.fn(() => new Promise(() => {})),
    sentByTxn: vi.fn(async () => {
      throw apiError(404, "not_found");
    }),
    getSite: vi.fn(async () => ({ attachmentsPerMessage: perMessage })),
    markRead: vi.fn(async (_id, seq) => ({ readSeq: seq })),
    listMessages: vi.fn(async () => ({ messages: [], nextBefore: null })),
    uploadAttachment: uploads.uploadAttachment,
    ...api,
  };
  let n = 0;
  const layer = createDataLayer({ transport, api: calls, timers: fakeTimers(), now: () => NOW, random: () => 0.5, uuid: () => `tx-${++n}` });
  render(<App api={{ getMe: async () => ME }} createLayer={() => layer} />);
  await flush();
  return { layer, transport, api: calls, uploads };
}

const openChat = async (name) => {
  fireEvent.click(screen.getByText(name, { selector: ".list-col .row-name" }));
  await flush();
};
const pick = async (files, label = "选择文件") => {
  fireEvent.change(screen.getByLabelText(label), { target: { files } });
  await flush();
};
const box = () => screen.getByLabelText("消息内容");
const type = async (text) => {
  fireEvent.change(box(), { target: { value: text } });
  await flush();
};
const chipRow = () => document.querySelector(".composer ul.staging-chips");
const chips = () => [...(chipRow()?.querySelectorAll(":scope > li") ?? [])];
/** Each chip as a screen reader names it. */
const chipNames = () => chips().map((li) => li.querySelector(".sr-only").textContent);
const sendButton = () => screen.getByRole("button", { name: "发送" });
const said = () => document.querySelector(".composer p.sr-only[aria-live]").textContent;
const hints = () => [...document.querySelectorAll(".composer .composer-hint")].map((p) => p.textContent);
const timeline = () => document.querySelector("ol.messages");
const mine = () => [...timeline().querySelectorAll("li.msg.mine")];

describe("picking, pasting and dropping stage chips; nothing is sent before 发送", () => {
  it("each picked file is a chip, in order, uploading at once; no message is made; 已添加 N 个附件 is said", async () => {
    const { api, uploads } = await openApp();
    await openChat("小安");
    await pick([fakeFile("一.txt", 100), fakeFile("二.txt", 100)]);
    expect(chipRow().getAttribute("aria-label")).toBe("待发送的附件，共 2 个");
    expect(chips().map((li) => li.querySelector(".staging-name").textContent)).toEqual(["一.txt", "二.txt"]);
    expect(uploads.calls.map((c) => c.file.name)).toEqual(["一.txt", "二.txt"]);
    expect(mine()).toHaveLength(0);
    expect(api.sendMessage).not.toHaveBeenCalled();
    expect(said()).toBe("已添加 2 个附件");
  });

  it("a chip's name says what it is, its size and where its upload is: queued, uploading with its percent, uploaded, failed with why", async () => {
    const { uploads } = await openApp();
    await openChat("小安");
    await pick([fakeFile("photo.jpg", 2.1 * 1024 * 1024, "image/jpeg"), fakeFile("a.pdf", 2048, "application/pdf"), fakeFile("b.txt", 10), fakeFile("c.txt", 10)], "选择图片或视频");
    expect(chipNames()).toEqual(["图片 photo.jpg，2.1 MB，上传中 0%", "文件 a.pdf，2 KB，上传中 0%", "文件 b.txt，10 B，上传中 0%", "文件 c.txt，10 B，等待上传"]);
    act(() => uploads.progress(0, 0.4));
    await act(async () => uploads.finish(1));
    await act(async () => uploads.fail(2, apiError(429, "rate_limited")));
    await flush();
    expect(chipNames().slice(0, 3)).toEqual(["图片 photo.jpg，2.1 MB，上传中 40%", "文件 a.pdf，2 KB，已上传", "文件 b.txt，10 B，上传失败：上传太频繁，稍后重试"]);
    expect(chips()[2].classList.contains("failed")).toBe(true);
  });

  it("a file over the site's limit fails without upload or retry while one at the limit uploads", async () => {
    const { uploads } = await openApp();
    await openChat("小安");
    await pick([fakeFile("巨大.iso", FILE_MAX + 1), fakeFile("刚好.bin", FILE_MAX)]);
    expect(chipNames()).toEqual(["文件 巨大.iso，32 MB，上传失败：超过 32 MB", "文件 刚好.bin，32 MB，上传中 0%"]);
    expect(uploads.calls.map((c) => c.file.name)).toEqual(["刚好.bin"]);
    expect(within(chips()[0]).queryByRole("button", { name: /重试/ })).toBeNull();
    expect(within(chips()[0]).getByRole("button", { name: "移除 巨大.iso" })).toBeTruthy();
  });

  it("two picks one after the other, each of one file: each is said, the second as a new line of the live region", async () => {
    await openApp();
    await openChat("小安");
    const region = () => document.querySelector(".composer p.sr-only[aria-live]");
    await pick([fakeFile("a.txt", 5)]);
    expect(said()).toBe("已添加 1 个附件");
    const first = region().firstChild;
    await pick([fakeFile("b.txt", 5)]);
    expect(said()).toBe("已添加 1 个附件");
    expect(region().firstChild).not.toBe(first);
  });

  it("past 10 the rest are not staged, and a line says so (and is said)", async () => {
    await openApp();
    await openChat("小安");
    await pick(Array.from({ length: 12 }, (_, i) => fakeFile(`f${i + 1}.txt`, 5)));
    expect(chips()).toHaveLength(10);
    expect(hints()).toContain("一条消息最多 10 个附件，已忽略 2 个");
    expect(said()).toContain("一条消息最多 10 个附件，已忽略 2 个");
  });

  it("pasting any file stages it (a PDF too); a paste that also holds text lets the text paste", async () => {
    await openApp();
    await openChat("小安");
    const onlyFile = fireEvent.paste(box(), { clipboardData: { files: [fakeFile("报告.pdf", 5, "application/pdf")], getData: () => "" } });
    expect(onlyFile).toBe(false);
    const withText = fireEvent.paste(box(), { clipboardData: { files: [fakeFile("图.png", 5, "image/png")], getData: () => "网页上的文字" } });
    expect(withText).toBe(true);
    const plain = fireEvent.paste(box(), { clipboardData: { files: [], getData: () => "纯文字" } });
    expect(plain).toBe(true);
    await flush();
    expect(chips().map((li) => li.querySelector(".staging-name").textContent)).toEqual(["报告.pdf", "图.png"]);
  });

  it("a dropped empty untyped file is staged (the service takes 0 bytes); what the browser says is a folder is not", async () => {
    await openApp();
    await openChat("小安");
    const chat = document.querySelector("section.chat");
    fireEvent.drop(chat, { dataTransfer: { types: ["Files"], files: [fakeFile("空", 0, ""), fakeFile("a.txt", 5, "text/plain")] } });
    await flush();
    const entry = (isDirectory) => ({ kind: "file", webkitGetAsEntry: () => ({ isDirectory }) });
    fireEvent.drop(chat, { dataTransfer: { types: ["Files"], files: [fakeFile("相册", 0, ""), fakeFile("b.txt", 5, "text/plain")], items: [entry(true), entry(false)] } });
    await flush();
    expect(chips().map((li) => li.querySelector(".staging-name").textContent)).toEqual(["空", "a.txt", "b.txt"]);
  });
});

describe("in a group of Agents, as in any other", () => {
  const ROOM = "00000000-0000-4000-8000-000000003001";
  const room = (myRole) => () => ({
    ...syncOf([{
      id: ROOM, type: "agent_social", title: "大家聊聊", creatorId: ANN, myRole, closed: false, canSend: { ok: true }, lastSeq: 2, readSeq: 2, unread: 0,
      social: { kind: "group", agents: [{ id: AG1, ownerId: ME_ID }, { id: AG2, ownerId: ANN }], participants: [AG1, AG2], paused: [] },
      members: [{ id: AG1, role: "speaker" }, { id: AG2, role: "speaker" }, { id: ME_ID, role: myRole }, { id: ANN, role: "observer" }].map((m) => ({ ...m, isCreator: false })),
    }], [wire(ROOM, 1, AG2, "看看这张", { kind: "text" }), wire(ROOM, 2, ANN, "", { kind: "file", attachment: { id: ATT(9).id, name: "图纸.png", size: 2048, inline: true } })],
    [...PRINCIPALS, agentPrincipal(AG1), agentPrincipal(AG2, "ann.tuan", "团子")]),
    social: { enabled: true, groups: true },
  });

  it.each([["somebody in it", "speaker"], ["somebody who only watches", "observer"]])("%s sends pictures and files there: picked, pasted, dropped, several at once under a quote", async (_who, role) => {
    const { api, uploads } = await openApp({ perMessage: 10, sync: room(role) });
    await openChat("大家聊聊");
    expect(["发送图片或视频", "发送文件"].map((name) => Boolean(screen.queryByRole("button", { name })))).toEqual([true, true]);
    fireEvent.click(within(timeline().querySelector("li[data-msg='m2'] .msg-foot")).getByRole("button", { name: /回复/ }));
    await flush();
    await pick([fakeFile("a.png", 5, "image/png")], "选择图片或视频");
    expect(fireEvent.paste(box(), { clipboardData: { files: [fakeFile("b.pdf", 5, "application/pdf")], getData: () => "" } })).toBe(false);
    await flush();
    const chat = document.querySelector("section.chat");
    fireEvent.dragOver(chat, { dataTransfer: { types: ["Files"] } });
    expect(chat.classList.contains("dropping")).toBe(true);
    fireEvent.drop(chat, { dataTransfer: { types: ["Files"], files: [fakeFile("c.xlsx", 5)] } });
    await flush();
    expect(document.querySelector(".toast")).toBeNull();
    expect(chips().map((li) => li.querySelector(".staging-name").textContent)).toEqual(["a.png", "b.pdf", "c.xlsx"]);
    await act(async () => [0, 1, 2].forEach((i) => uploads.finish(i)));
    await flush();
    await type("这些都看看");
    expect(document.querySelector(".reply-chip").textContent).toContain("图纸.png");
    fireEvent.click(sendButton());
    await flush();
    expect(api.sendAlbum.mock.calls.map((c) => [c[0], c[1]])).toEqual([[ROOM, { clientTxn: "tx-1", text: "这些都看看", attachmentIds: [1, 2, 3].map((n) => ATT(n).id), replyToSeq: 2 }]]);
  });

  it("an upload that fails there says why on its card and can be tried again", async () => {
    const { uploads } = await openApp({ sync: room("observer") });
    await openChat("大家聊聊");
    await pick([fakeFile("b.txt", 10)]);
    await act(async () => uploads.fail(0, apiError(429, "rate_limited")));
    await flush();
    expect(chipNames()).toEqual(["文件 b.txt，10 B，上传失败：上传太频繁，稍后重试"]);
    fireEvent.click(within(chips()[0]).getByRole("button", { name: /重试/ }));
    await flush();
    expect(uploads.calls).toHaveLength(2);
  });
});

describe("a chip's buttons", () => {
  it("× removes it and aborts its upload; the focus goes to the next ×, and after the last to the text box", async () => {
    const { uploads } = await openApp();
    await openChat("小安");
    await pick([fakeFile("a.txt", 5), fakeFile("b.txt", 5)]);
    fireEvent.click(screen.getByRole("button", { name: "移除 a.txt" }));
    await flush();
    expect(uploads.calls[0].signal.aborted).toBe(true);
    expect(chipNames()).toEqual(["文件 b.txt，5 B，上传中 0%"]);
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "移除 b.txt" }));
    fireEvent.click(screen.getByRole("button", { name: "移除 b.txt" }));
    await flush();
    expect(chipRow()).toBeNull();
    expect(document.activeElement).toBe(box());
  });

  it("重试 on a failed chip uploads it again; the others went on meanwhile", async () => {
    const { uploads } = await openApp();
    await openChat("小安");
    await pick([fakeFile("a.txt", 5), fakeFile("b.txt", 5)]);
    await act(async () => uploads.fail(0, apiError(0, "network_error")));
    await act(async () => uploads.finish(1));
    await flush();
    fireEvent.click(within(chips()[0]).getByRole("button", { name: "重试 a.txt" }));
    await flush();
    expect(uploads.calls.map((c) => c.file.name)).toEqual(["a.txt", "b.txt", "a.txt"]);
    expect(chipNames()).toEqual(["文件 a.txt，5 B，上传中 0%", "文件 b.txt，5 B，已上传"]);
  });

  it("two failed and one on its way again: what was said of the other stands", async () => {
    const { uploads } = await openApp();
    await openChat("小安");
    await pick([fakeFile("a.txt", 5), fakeFile("b.txt", 5)]);
    await act(async () => uploads.fail(0, apiError(0, "network_error")));
    await act(async () => uploads.fail(1, apiError(0, "network_error")));
    await flush();
    expect(said()).toContain("b.txt 上传失败");
    fireEvent.click(within(chips()[0]).getByRole("button", { name: "重试 a.txt" }));
    await flush();
    expect(said()).toContain("b.txt 上传失败");
  });

  it("what the live region said of a failed upload is gone once the file is on its way again", async () => {
    const { uploads } = await openApp();
    await openChat("小安");
    await pick([fakeFile("a.txt", 5)]);
    await act(async () => uploads.fail(0, apiError(0, "network_error")));
    await flush();
    expect(said()).toContain("a.txt 上传失败");
    fireEvent.click(within(chips()[0]).getByRole("button", { name: "重试 a.txt" }));
    await flush();
    expect(said()).toBe("");
    await act(async () => uploads.finish(1));
    await flush();
    expect(chipNames()).toEqual(["文件 a.txt，5 B，已上传"]);
    expect(said()).toBe("");
  });

  it("an image chip shows its picture; a file chip its kind", async () => {
    const made = [];
    URL.createObjectURL = (f) => (made.push(f.name), `blob:${f.name}`);
    URL.revokeObjectURL = () => {};
    try {
      await openApp();
      await openChat("小安");
      await pick([fakeFile("p.png", 5, "image/png"), fakeFile("q.pdf", 5, "application/pdf")], "选择图片或视频");
      expect(chips()[0].querySelector("img").getAttribute("src")).toBe("blob:p.png");
      expect(chips()[1].querySelector("img")).toBeNull();
      expect(chips()[1].querySelector(".staging-icon")).not.toBeNull();
    } finally {
      delete URL.createObjectURL;
      delete URL.revokeObjectURL;
    }
  });
});

describe("the chips' stylesheet (T8)", () => {
  /** Whether a media condition of the kinds these sheets use (`(max-width: Npx)`, `(min-width: Npx)`) holds at a viewport `width` px wide. */
  const holds = (condition, width) =>
    [...condition.matchAll(/\((max|min)-width:\s*(\d+)px\)/g)].every(([, kind, n]) => (kind === "max" ? width <= Number(n) : width >= Number(n)));
  /** `property` of `selector` at a viewport `width` px wide: the last rule in source order whose conditions all hold. */
  const at = (rules, selector, property, width) =>
    rulesFor(rules, selector)
      .filter((r) => property in r.decl && r.conditions.every((c) => holds(c, width)))
      .at(-1)?.decl[property] ?? null;

  it("a chip's thumbnail is 64 px wide and high at 400 px and over, 56 px at 399 px and under", () => {
    const rules = parseCss(read("src/styles/staging.css"));
    for (const [width, size] of [
      [320, "56px"],
      [399, "56px"],
      [400, "64px"],
      [1280, "64px"],
    ]) {
      expect([width, at(rules, ".staging-thumb", "width", width), at(rules, ".staging-thumb", "height", width)]).toEqual([width, size, size]);
    }
  });

  it("the app's own stylesheets are imported where their order is decided (main.jsx, after styles.css), never by a page", () => {
    const imports = (file) => [...read(file).matchAll(/^import\s+"([^"]+\.css)";/gm)].map((m) => m[1]);
    const sources = readdirSync(path.join(import.meta.dirname, "..", "src"), { recursive: true }).filter((f) => /\.(jsx?|mjs)$/.test(f) && !f.startsWith("vendor"));
    const elsewhere = sources
      .filter((f) => f.replaceAll("\\", "/") !== "main.jsx")
      .flatMap((f) => imports(`src/${f}`).filter((css) => !css.startsWith("katex/")).map((css) => `${f.replaceAll("\\", "/")}: ${css}`));
    expect(elsewhere).toEqual([]);
    const main = imports("src/main.jsx");
    expect(main[0]).toBe("./styles.css");
    expect(main).toEqual(expect.arrayContaining(["./styles/staging.css", "./styles/album.css"]));
  });
});

describe("a failed chip's 重试 and × are each hit 44 px, and the two hit areas never overlap (styles/staging.css)", () => {
  const css = readFileSync(path.join(import.meta.dirname, "..", "src", "styles", "staging.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  /** The declarations of the rule whose selector is exactly `selector` ("" when there is none). */
  const rule = (selector) => css.match(new RegExp(`(?:^|\\n|\\})\\s*${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{([^}]*)\\}`))?.[1] ?? "";
  /** A property's px values (null when the rule does not set it). */
  const px = (body, prop) => {
    const m = body.match(new RegExp(`(?:^|[;\\s])${prop}\\s*:\\s*([^;]+)`));
    return m ? m[1].trim().split(/\s+/).map((v) => parseFloat(v)) : null;
  };
  /** How far a box's `::after` reaches past it on each side, from its `inset` (1 to 4 values). */
  const reach = (selector) => {
    const v = px(rule(`${selector}::after`), "inset") ?? [0];
    const [top, right = top, bottom = top, left = right] = v;
    return { top: -top, right: -right, bottom: -bottom, left: -left };
  };

  /**
   * The height a control is hit over, at its smallest (`height`, else `min-height`), as a browser lays it out: every box is border-box
   * (styles.css `*`), so that height includes the borders; an absolutely placed `::after` is placed from the padding box (inside the
   * borders) and reaches `inset` past it; the hit box is the union of the button's own border box and its `::after`.
   */
  const hitHeight = (selector) => {
    const body = rule(selector);
    const global = readFileSync(path.join(import.meta.dirname, "..", "src", "styles.css"), "utf8");
    expect(global).toMatch(/(?:^|\n)\*\s*\{[^}]*box-sizing:\s*border-box/);
    const outer = px(body, "height")?.[0] ?? px(body, "min-height")?.[0] ?? 0;
    const borderValue = body.match(/(?:^|[;\s])border\s*:\s*([^;]+)/)?.[1].trim() ?? "0";
    const border = borderValue === "0" || borderValue === "none" ? 0 : parseFloat(borderValue.split(/\s+/).find((v) => /px$/.test(v)) ?? "0");
    const r = reach(selector);
    return Math.max(outer, outer - 2 * border + r.top + r.bottom);
  };

  it("×: 24 px drawn, 44 px hit; 重试: at least 24 px high, and hit at least 44 px high with its borders counted", () => {
    const x = reach(".staging-remove");
    expect(24 + x.left + x.right).toBeGreaterThanOrEqual(44);
    expect(hitHeight(".staging-remove")).toBeGreaterThanOrEqual(44);
    expect(px(rule(".staging-retry"), "min-height")?.[0]).toBeGreaterThanOrEqual(24);
    expect(hitHeight(".staging-retry")).toBeGreaterThanOrEqual(44);
  });

  it("what 重试's hit area reaches to its right and ×'s to its left fit in the space between them", () => {
    const gap = px(rule(".staging-chip"), "gap")?.[0] ?? 0;
    const margin = px(rule(".staging-retry + .staging-remove"), "margin-left")?.[0] ?? 0;
    expect(reach(".staging-retry").right + reach(".staging-remove").left).toBeLessThanOrEqual(gap + margin);
  });
});

describe("发送 and why it waits", () => {
  it("disabled while a chip uploads (附件还在上传（d/n）), and while one has failed (有 1 个附件上传失败…), the reason under it", async () => {
    const { uploads } = await openApp();
    await openChat("小安");
    await pick([fakeFile("a.txt", 5)]);
    expect(sendButton().getAttribute("aria-disabled")).toBe("true");
    expect(hints()).toContain("附件还在上传（0/1）");
    await act(async () => uploads.fail(0, apiError(429, "rate_limited")));
    await flush();
    expect(sendButton().getAttribute("aria-disabled")).toBe("true");
    expect(hints()).toContain("有 1 个附件上传失败：重试或移除后再发送");
    await type("有字也不行");
    expect(sendButton().getAttribute("aria-disabled")).toBe("true");
  });

  it("one chip, no words: 发送 sends today's body by today's route, the composer clears, and 已发送 is said once it is stored", async () => {
    const answer = ATT(1, { name: "报告.pdf", size: 2048 });
    const { api, uploads } = await openApp({ api: { sendMessage: vi.fn(async () => ({ message: wire(D1, 4, ME_ID, "", { kind: "file", attachment: answer }), duplicate: false })) } });
    await openChat("小安");
    await pick([fakeFile("报告.pdf", 2048)]);
    await act(async () => uploads.finish(0, answer));
    await flush();
    expect(sendButton().hasAttribute("aria-disabled")).toBe(false);
    fireEvent.click(sendButton());
    await flush();
    expect(api.sendMessage.mock.calls.map((c) => c[1])).toEqual([{ clientTxn: "tx-1", attachmentId: answer.id }]);
    expect(api.sendAlbum).not.toHaveBeenCalled();
    expect(chipRow()).toBeNull();
    expect(within(mine()[0]).getByText("已发送")).toBeTruthy();
    expect(said()).toBe("已发送");
  });

  it("one chip and words, by Enter: the words are its caption", async () => {
    const { api, uploads } = await openApp();
    await openChat("小安");
    await pick([fakeFile("a.txt", 5)]);
    await act(async () => uploads.finish(0));
    await flush();
    await type("看看这个");
    fireEvent.keyDown(box(), { key: "Enter" });
    await flush();
    expect(api.sendMessage.mock.calls.map((c) => c[1])).toEqual([{ clientTxn: "tx-1", attachmentId: ATT(1).id, text: "看看这个" }]);
    expect(box().value).toBe("");
  });

  it("two chips where the site allows one file a message: 发送 waits, 现在一条消息只能带 1 个附件", async () => {
    const { api, uploads } = await openApp({ perMessage: 1 });
    await openChat("小安");
    await pick([fakeFile("a.txt", 5), fakeFile("b.txt", 5)]);
    await act(async () => (uploads.finish(0), uploads.finish(1)));
    await flush();
    expect(sendButton().getAttribute("aria-disabled")).toBe("true");
    expect(hints()).toContain("现在一条消息只能带 1 个附件");
    fireEvent.keyDown(box(), { key: "Enter" });
    await flush();
    expect(api.sendMessage).not.toHaveBeenCalled();
    expect(api.sendAlbum).not.toHaveBeenCalled();
  });

  it("two chips where the site allows ten: one album, the files in the order picked, the words, the quote; the composer clears at once", async () => {
    const { api, uploads } = await openApp({ perMessage: 10 });
    await openChat("小安");
    fireEvent.click(within(timeline().querySelector("li[data-msg='m2'] .msg-foot")).getByRole("button", { name: /回复/ }));
    await flush();
    await pick([fakeFile("a.png", 5, "image/png"), fakeFile("b.pdf", 5, "application/pdf")], "选择图片或视频");
    await act(async () => (uploads.finish(1), uploads.finish(0)));
    await flush();
    await type("这些都是什么文件？");
    fireEvent.click(sendButton());
    await flush();
    expect(api.sendAlbum.mock.calls.map((c) => [c[0], c[1]])).toEqual([[D1, { clientTxn: "tx-1", text: "这些都是什么文件？", attachmentIds: [ATT(1).id, ATT(2).id], replyToSeq: 2 }]]);
    expect(chipRow()).toBeNull();
    expect(document.querySelector(".reply-chip")).toBeNull();
    expect(box().value).toBe("");
    // A paste meanwhile starts the next draft.
    fireEvent.paste(box(), { clipboardData: { files: [fakeFile("next.txt", 5)], getData: () => "" } });
    await flush();
    expect(chipNames()).toEqual(["文件 next.txt，5 B，上传中 0%"]);
  });

  it("an album refused while the next words are being typed (before they are saved): the words stay alone, the album stays failed in the list", async () => {
    let refuse;
    const sendAlbum = vi.fn(() => new Promise((_, reject) => (refuse = reject)));
    const { uploads } = await openApp({ perMessage: 10, api: { sendAlbum } });
    await openChat("小安");
    await pick([fakeFile("a.txt", 5), fakeFile("b.txt", 5)]);
    await act(async () => (uploads.finish(0), uploads.finish(1)));
    await flush();
    await type("第一条");
    fireEvent.click(sendButton());
    await flush();
    await type("下一条");
    await act(async () => refuse(apiError(409, "albums_unavailable")));
    await flush();
    expect(box().value).toBe("下一条");
    expect(chipRow()).toBeNull();
    expect(within(mine()[0]).getByText(/没发出去/)).toBeTruthy();
  });

  it("sent here, another conversation opened before it is stored: 已发送 is not said there", async () => {
    let store;
    const answer = ATT(1, { name: "a.txt", size: 5 });
    const sendMessage = vi.fn(() => new Promise((resolve) => (store = () => resolve({ message: wire(D1, 4, ME_ID, "", { kind: "file", attachment: answer }), duplicate: false }))));
    const { uploads } = await openApp({ api: { sendMessage } });
    await openChat("小安");
    await pick([fakeFile("a.txt", 5)]);
    await act(async () => uploads.finish(0, answer));
    await flush();
    fireEvent.click(sendButton());
    await flush();
    await openChat("周末小组");
    await act(async () => store());
    await flush();
    expect(said()).not.toContain("已发送");
  });

  it("Backspace in an empty box removes no chip", async () => {
    await openApp();
    await openChat("小安");
    await pick([fakeFile("a.txt", 5)]);
    fireEvent.keyDown(box(), { key: "Backspace" });
    await flush();
    expect(chips()).toHaveLength(1);
  });

  it("words alone go as before, with the quote", async () => {
    const { api } = await openApp();
    await openChat("小安");
    fireEvent.click(within(timeline().querySelector("li[data-msg='m3'] .msg-foot")).getByRole("button", { name: /回复/ }));
    await flush();
    await type("好的");
    fireEvent.click(sendButton());
    await flush();
    expect(api.sendMessage.mock.calls.map((c) => c[1])).toEqual([{ clientTxn: "tx-1", text: "好的", replyToSeq: 3 }]);
    expect(document.querySelector(".reply-chip")).toBeNull();
  });
});

describe("the chips and the quote belong to their conversation", () => {
  it("another conversation opened and this one again: the chips (still uploading), the quote and the words are as they were", async () => {
    const { uploads } = await openApp();
    await openChat("小安");
    fireEvent.click(within(timeline().querySelector("li[data-msg='m2'] .msg-foot")).getByRole("button", { name: /回复/ }));
    await flush();
    await pick([fakeFile("a.txt", 5)]);
    await type("草稿");
    await openChat("周末小组");
    expect(chipRow()).toBeNull();
    expect(document.querySelector(".reply-chip")).toBeNull();
    act(() => uploads.progress(0, 0.5));
    await openChat("小安");
    expect(chipNames()).toEqual(["文件 a.txt，5 B，上传中 50%"]);
    expect(document.querySelector(".reply-chip").textContent).toBe("回复 小安：m2");
    expect(box().value).toBe("草稿");
  });

  it("取消回复 lets the quote go; pressed by a key, the next words are for the box", async () => {
    await openApp();
    await openChat("小安");
    fireEvent.click(within(timeline().querySelector("li[data-msg='m2'] .msg-foot")).getByRole("button", { name: /回复/ }));
    await flush();
    const cancel = screen.getByRole("button", { name: "取消回复" });
    cancel.focus();
    fireEvent.click(cancel);
    await flush();
    expect(document.querySelector(".reply-chip")).toBeNull();
    expect(document.activeElement).toBe(box());
  });

  it("取消回复 pressed by a finger, the box put away: it stays away, though Chromium gives the × the focus as it is touched", async () => {
    vi.stubGlobal("matchMedia", (query) => ({ matches: query === "(pointer: coarse)", media: query, addEventListener() {}, removeEventListener() {} }));
    await openApp();
    await openChat("小安");
    fireEvent.click(within(timeline().querySelector("li[data-msg='m2'] .msg-foot")).getByRole("button", { name: /回复/ }));
    await flush();
    const cancel = screen.getByRole("button", { name: "取消回复" });
    act(() => cancel.focus());
    fireEvent.click(cancel, { detail: 1 });
    await flush();
    expect(document.querySelector(".reply-chip")).toBeNull();
    expect(document.activeElement).not.toBe(box());
  });

  it("the quote of an album: its caption, or how many files when it has none", async () => {
    const sync = () => syncOf([direct(D1, ANN, { lastSeq: 2, readSeq: 2 })], [album(D1, 1, ANN, [{ id: ATT(7).id, name: "x.pdf", size: 1, inline: false }, { id: ATT(8).id, name: "y.pdf", size: 1, inline: false }], ""), album(D1, 2, ANN, [{ id: ATT(9).id, name: "z.pdf", size: 1, inline: false }, { id: ATT(10).id, name: "w.pdf", size: 1, inline: false }], "两份")]);
    await openApp({ sync });
    await openChat("小安");
    fireEvent.click(within(timeline().querySelector("li[data-msg='m1'] .msg-foot")).getByRole("button", { name: /回复/ }));
    await flush();
    expect(document.querySelector(".reply-chip span").textContent).toBe("回复 小安：2 个附件");
    fireEvent.click(within(timeline().querySelector("li[data-msg='m2'] .msg-foot")).getByRole("button", { name: /回复/ }));
    await flush();
    expect(document.querySelector(".reply-chip span").textContent).toBe("回复 小安：两份");
  });
});

describe("a failed album's foot: why, and what it offers (design §5)", () => {
  /** Two chips uploaded and words typed, then 发送 (the site allowing ten). */
  const sendTwo = async (uploads, words = "两个") => {
    await openChat("小安");
    await pick([fakeFile("a.txt", 5), fakeFile("b.txt", 5)]);
    await act(async () => (uploads.finish(0), uploads.finish(1)));
    await flush();
    await type(words);
    fireEvent.click(sendButton());
    await flush();
  };
  const foot = () => mine()[0].querySelector(".msg-foot");
  const footButton = (name) => within(foot()).queryByRole("button", { name });

  it("attachment_unavailable with files already sent: how many, 编辑 and 删除, and no 重试 (it would send nothing)", async () => {
    const ids = [
      { id: ATT(1).id, state: "sent" },
      { id: ATT(2).id, state: "sent" },
    ];
    const sendAlbum = vi.fn(async () => Promise.reject(apiError(400, "attachment_unavailable", null, { ids })));
    const { api, uploads } = await openApp({ perMessage: 10, api: { sendAlbum } });
    await sendTwo(uploads);
    expect(foot().textContent).toContain("2 个附件已在另一条消息里发出");
    expect(footButton(/重试/)).toBeNull();
    expect(footButton("编辑").disabled).toBe(false);
    fireEvent.click(footButton("删除"));
    await flush();
    expect(mine()).toHaveLength(0);
    expect(api.sendAlbum).toHaveBeenCalledTimes(1);
  });

  it("refused (409) while the next words were typed: 编辑 waits; once the box is cleared it is offered, and the album comes back", async () => {
    let refuse;
    const sendAlbum = vi.fn(() => new Promise((_, reject) => (refuse = reject)));
    const { uploads } = await openApp({ perMessage: 10, api: { sendAlbum } });
    await sendTwo(uploads, "第一条");
    await type("下一条");
    await act(async () => refuse(apiError(409, "albums_unavailable")));
    await flush();
    expect(foot().textContent).toContain("暂时不能一次发多个附件，内容都还在");
    expect(footButton(/重试/)).toBeNull();
    expect(footButton("编辑").disabled).toBe(true);
    await type("");
    expect(footButton("编辑").disabled).toBe(false);
    fireEvent.click(footButton("编辑"));
    await flush();
    expect(chips().map((li) => li.querySelector(".staging-name").textContent)).toEqual(["a.txt", "b.txt"]);
    expect(box().value).toBe("第一条");
    expect(mine()).toHaveLength(0);
  });

  it("a lost answer the lookup did not find: 重试 (the same album again) and 删除, no 编辑", async () => {
    const sendAlbum = vi.fn().mockRejectedValueOnce(apiError(502, "unknown")).mockImplementation(() => new Promise(() => {}));
    const { uploads } = await openApp({ perMessage: 10, api: { sendAlbum } });
    await sendTwo(uploads);
    expect(footButton("编辑")).toBeNull();
    expect(footButton("删除")).not.toBeNull();
    fireEvent.click(footButton(/重试/));
    await flush();
    expect(sendAlbum.mock.calls[1][1]).toEqual(sendAlbum.mock.calls[0][1]);
  });
});

describe("the page goes while words are in the box", () => {
  /** What the browser still holds once the page is gone: nothing the page does afterwards (its unmount in this test) counts. */
  const keptWhen = (leaves) => {
    leaves();
    return { ...sessionStorage };
  };
  const loadedAgainWith = async (kept) => {
    cleanup();
    sessionStorage.clear();
    for (const [k, v] of Object.entries(kept)) sessionStorage.setItem(k, v);
    history.replaceState(null, "", "/");
    await openApp();
    await openChat("小安");
  };

  it.each([
    ["it is loaded again", () => window.dispatchEvent(new Event("pagehide"))],
    [
      "a phone puts it in the background, where it may be dropped without another word",
      () => {
        Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
        document.dispatchEvent(new Event("visibilitychange"));
        Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
      },
    ],
  ])("%s: every word typed is in the box again, the last ones too", async (_how, leaves) => {
    await openApp();
    await openChat("小安");
    await type("写了一半");
    await type("写了一半的话"); // (within the pause before a draft is written)
    await loadedAgainWith(keptWhen(leaves));
    expect(box().value).toBe("写了一半的话");
  });
});

describe("a failed album found stored after signing in again", () => {
  it("the sender's lookup is asked once the conversations have loaded again: the album becomes the message", async () => {
    const stored = album(D1, 4, ME_ID, [{ ...ATT(1), name: "a.txt", size: 5 }, { ...ATT(2), name: "b.txt", size: 5 }], "两个");
    let lookupFinds = false;
    const sentByTxn = vi.fn(async () => {
      if (lookupFinds) return { message: stored };
      throw apiError(0, "network_error");
    });
    const { layer, uploads } = await openApp({ perMessage: 10, api: { sendAlbum: vi.fn(async () => Promise.reject(apiError(502, "unknown"))), sentByTxn } });
    await openChat("小安");
    await pick([fakeFile("a.txt", 5), fakeFile("b.txt", 5)]);
    await act(async () => (uploads.finish(0), uploads.finish(1)));
    await flush();
    await type("两个");
    fireEvent.click(sendButton());
    await flush();
    expect(within(mine()[0]).getByText(/还不确定有没有发出/)).toBeTruthy();
    lookupFinds = true;
    await act(async () => {
      layer.stop();
      layer.start();
    });
    await flush();
    expect(sentByTxn.mock.calls.at(-1)).toEqual([D1, "tx-1"]);
    expect(timeline().querySelector("li[data-msg='m4']")).not.toBeNull();
    expect(timeline().querySelector("li[data-msg='tx:tx-1']")).toBeNull();
  });
});
