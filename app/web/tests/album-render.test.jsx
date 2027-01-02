// @vitest-environment jsdom
// Several attachments in one message, step 0 (design 2026-12-01 §4.4, §7.1, §7.3, §6.4; W1-W6): the web READS albums — `attachments`
// and `caption` (never the wire's `text`, which carries the old readers' hint) — and draws them; every old shape is drawn exactly as
// before (the snapshots were recorded on the code before albums). No album can be sent from this web yet.
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import * as M from "../src/data/model.js";
import { coverageLine, hitText, searchHitView, toView } from "../src/data/viewmodel.js";
import { lastPreview } from "../src/state/selectors.js";
import { HOLD_MS } from "../src/ui/BubbleMenu.jsx";
import { A1, AG1, ANN, BO, D1, G1, ME_ID, PRINCIPALS, agentConv, agentOf, agentPrincipal, direct, emptySocial, group, syncOf, wire } from "./fixtures.js";
import { flush, installBrowser, openApp } from "./harness.jsx";
import { album, albumFileId, malformedAlbum, storedFile, storedPdf, storedPng } from "./albums.js";
import { parseCss, read, rulesFor } from "./css-rules.js";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const NOW = new Date(2026, 10, 16, 12, 0).getTime();
/** The ids of the one-file messages of before albums (the snapshots recorded on 40fd7def hold them). */
const fid = (n) => `00000000-0000-4000-8000-0000000f${String(n).padStart(4, "0")}`;
// Albums are T0's stored bodies projected to the wire (tests/albums.js), never wire objects written here.
const file = storedFile;
const png = storedPng;
const pdf = storedPdf;
const aid = albumFileId;

const model = (conversations, messages, principals = PRINCIPALS) => M.applySocial(M.applySync(M.initial(), syncOf(conversations, messages, principals)), emptySocial());
const viewOf = (conversations, messages, convId, principals) => toView(model(conversations, messages, principals), { now: NOW });
const messagesOf = (conversations, messages, convId, principals) => viewOf(conversations, messages, convId, principals).convs[convId].messages;

// ───────── old shapes: exactly as before (recorded before albums)

describe("old shapes are read as before", () => {
  const quoted = { seq: 2, visible: true, senderId: ANN, text: "", kind: "file", attachmentName: "老文件.bin" };
  const OLD = () => [
    wire(G1, 1, ANN, "早 @阿波", { mentions: [{ id: BO, start: 2, length: 3 }] }),
    wire(G1, 2, ANN, "", { kind: "file", attachment: { id: fid(1), name: "老文件.bin", size: 12, inline: false } }),
    wire(G1, 3, ANN, "", { kind: "file", attachment: { id: fid(2), name: "照片.png", size: 2048, inline: true, mime: "image/png" } }),
    wire(G1, 4, ME_ID, "@阿波 看这个", { kind: "file", attachment: { id: fid(3), name: "报告.pdf", size: 4096, inline: false, mime: "application/pdf" }, mentions: [{ id: BO, start: 0, length: 3 }] }),
    wire(G1, 5, BO, "这个呢", { kind: "file", attachment: { id: fid(4), name: "a.csv", size: 9, inline: false, mime: "text/csv" }, replyTo: quoted }),
    wire(G1, 6, ME_ID, "回它", { replyTo: quoted }),
    wire(G1, 7, ANN, "看图", { replyTo: { seq: 3, visible: true, senderId: ANN, text: "", kind: "file", attachmentName: "照片.png" } }),
    wire(G1, 8, ANN, "看不到", { replyTo: { seq: 1, visible: false } }),
  ];

  it("the view of a text, a file, a picture, a captioned file, a quoted file and the quotes is the one recorded before albums", () => {
    const view = viewOf([group(G1, { lastSeq: 8, readSeq: 8 })], OLD(), G1);
    // (`createdAt` is the wire's own, an ISO string written from local time: checked to be passed through, not pinned in a time zone.)
    const wireAt = new Map(OLD().map((m) => [`m${m.seq}`, m.createdAt]));
    const shown = view.convs[G1].messages.map((m) => ({ ...m, createdAt: m.createdAt === wireAt.get(m.id) ? "(the wire's)" : m.createdAt }));
    expect(shown).toMatchSnapshot();
  });

  it("the chat list's line of a file and of a picture is as before", () => {
    const one = (m) => {
      const v = viewOf([direct(D1, ANN, { lastSeq: m.seq, readSeq: m.seq })], [{ ...m, conversationId: D1 }], D1);
      return lastPreview(v, v.convs[D1]);
    };
    expect(one(OLD()[1])).toBe("[文件]");
    expect(one(OLD()[2])).toBe("[图片]");
    expect(one(OLD()[3])).toBe("[文件]");
  });

  it("a search hit of a file is its name, then its caption, as before", () => {
    const hit = searchHitView(OLD()[3], { meId: ME_ID, now: NOW });
    expect(hit).toMatchSnapshot();
    expect(hitText(hit, "报告")).toBe("报告.pdf · @阿波 看这个");
  });
});

// ───────── an album's view

describe("an album's view (W1)", () => {
  const files = [png(1), pdf(2), png(3)];
  const msgs = () => [album(G1, 1, ANN, files, "@阿波 这些都是什么文件？", { mentions: [{ id: BO, start: 0, length: 3 }] }), album(G1, 2, BO, [pdf(4), pdf(5)])];

  it("reads attachments and caption, never the wire's text with its hint", () => {
    const [m] = messagesOf([group(G1, { lastSeq: 2, readSeq: 2 })], msgs(), G1);
    expect(m.kind).toBe("album");
    expect(m.caption).toBe("@阿波 这些都是什么文件？");
    expect(m.text).toBe("@阿波 这些都是什么文件？");
    expect(JSON.stringify(m)).not.toContain("刷新页面查看全部");
    expect(m.attachments.map((a) => [a.index, a.name, a.inline, a.url])).toEqual([
      [1, "图1.png", true, `/api/attachments/${aid(1)}`],
      [2, "文2.pdf", false, `/api/attachments/${aid(2)}`],
      [3, "图3.png", true, `/api/attachments/${aid(3)}`],
    ]);
    // Its mentions lie inside the caption.
    expect(m.mentions).toEqual([{ id: BO, start: 0, length: 3 }]);
  });

  it("a captionless album: no caption, and what it reads as elsewhere (the reply chip) is how many files it has", () => {
    const [, m] = messagesOf([group(G1, { lastSeq: 2, readSeq: 2 })], msgs(), G1);
    expect(m.caption).toBe("");
    expect(m.text).toBe("2 个附件");
  });

  it("the chat list's line: [N 张图片], [N 个文件] or [N 个附件], then the caption", () => {
    const line = (list) => {
      const v = viewOf([group(G1, { lastSeq: list.length, readSeq: list.length })], list, G1);
      return lastPreview(v, v.convs[G1]);
    };
    expect(line([album(G1, 1, ANN, [png(1), png(2), png(3)], "看")])).toBe("小安：[3 张图片]看");
    expect(line([album(G1, 1, ANN, [pdf(1), pdf(2)])])).toBe("小安：[2 个文件]");
    expect(line([album(G1, 1, ME_ID, [png(1), pdf(2)], "@阿波 这些", { mentions: [{ id: BO, start: 0, length: 3 }] })])).toBe("你：[2 个附件]@阿波 这些");
  });

  it("a quote keeps the caption and names a single file or counts an album without words", async () => {
    installBrowser();
    await openApp({
      sync: () =>
        syncOf(
          [group(G1, { lastSeq: 6, readSeq: 6 })],
          [
            ...msgs(),
            wire(G1, 3, ME_ID, "回一", { replyTo: { seq: 1, visible: true, senderId: ANN, text: "@阿波 这些都是什么文件？", kind: "file", attachmentName: "图1.png", attachmentCount: 3, mentions: [{ id: BO, start: 0, length: 3 }] } }),
            wire(G1, 4, ME_ID, "回二", { replyTo: { seq: 2, visible: true, senderId: BO, text: "", kind: "file", attachmentName: "文4.pdf", attachmentCount: 2 } }),
            wire(G1, 5, ME_ID, "回三", { replyTo: { seq: 9, visible: true, senderId: BO, text: "说明", kind: "file", attachmentName: "单个.pdf" } }),
            // (An album I may not see, quoted: the service sends no more than that.)
            wire(G1, 6, ANN, "回四", { replyTo: { seq: 1, visible: false } }),
          ],
        ),
    });
    fireEvent.click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
    await flush();
    const quote = (seq) => document.querySelector(`li[data-msg="m${seq}"] blockquote`).textContent;
    expect(quote(3)).toBe("小安@阿波 这些都是什么文件？");
    expect(quote(4)).toBe("阿波2 个附件");
    expect(quote(5)).toBe("阿波说明 · 单个.pdf");
    expect(quote(6)).toBe("引用的消息不在你的可见范围内");
    expect(document.body.textContent).not.toContain("刷新页面查看全部");
  });

  it("a search hit names the matched file first, then 等 N 个附件 and the caption", () => {
    const hit = searchHitView(album(G1, 1, ANN, [pdf(1, "合同.pdf"), png(2, "Photo.PNG"), pdf(3, "报价.pdf")], "看看"), { meId: ME_ID, now: NOW });
    expect(hit.file).toBe(true);
    expect(hitText(hit, "photo")).toBe("Photo.PNG 等 3 个附件 · 看看");
    expect(hitText(hit, "报")).toBe("报价.pdf 等 3 个附件 · 看看");
    // The caption matched (no name does): the first file stands for them.
    expect(hitText(hit, "看")).toBe("合同.pdf 等 3 个附件 · 看看");
    expect(hitText(searchHitView(album(G1, 1, ANN, [pdf(1, "a.pdf"), pdf(2, "b.pdf")]), { meId: ME_ID, now: NOW }), "b")).toBe("b.pdf 等 2 个附件");
    expect(JSON.stringify(hit)).not.toContain("刷新页面查看全部");
  });
});

// ───────── a malformed album (no service sends one: `wireAlbumSchema` refuses it) never shows the old readers' hint
//
// T0's rules: a FILE is an object with string `id` and `name`, numeric `size`, boolean `inline`, `mime` absent or a string; an album
// holds 2 to 10 of them. A message with the album field is drawn from its `caption` and the files among `attachments` — never from
// its compatibility `text`: 2-10 files an album of them; one file that file with the caption, as a one-file message; none (or more
// than ten: T0's count rule) the caption alone.

describe("a malformed album", () => {
  const ok = pdf(1, "好的.pdf");
  const CASES = [
    // [what, attachments, kind, files drawn]
    ["a file and null", [ok, null], "file", ["好的.pdf"]],
    ["a picture and a number", [png(2, "好图.png"), 7], "image", ["好图.png"]],
    ["two {id, name} objects", [{ id: aid(3), name: "x.pdf" }, { id: aid(4), name: "y.pdf" }], "text", []],
    ["a size that is a string, an inline that is a number, a mime that is null", [{ ...pdf(5), size: "5" }, { ...pdf(6), inline: 1 }, { ...pdf(7), mime: null }], "text", []],
    ["eleven files", Array.from({ length: 11 }, (_, i) => pdf(i + 10)), "text", []],
    ["not an array", { 0: ok }, "text", []],
    ["null", null, "text", []],
    ["two good files among bad ones", [ok, { id: aid(8) }, pdf(9, "也好.pdf"), "x"], "album", ["好的.pdf", "也好.pdf"]],
  ];
  const at = (attachments, caption = "@阿波 看", extra = {}) => malformedAlbum(G1, 1, ANN, caption, attachments, { mentions: [{ id: BO, start: 0, length: 3 }], ...extra });

  it.each(CASES)("%s: its view is drawn from the caption and the good files", (_, attachments, kind, names) => {
    const [m] = messagesOf([group(G1, { lastSeq: 1, readSeq: 1 })], [at(attachments)], G1);
    expect(JSON.stringify(m)).not.toContain("刷新页面查看全部");
    expect(m.kind).toBe(kind);
    const drawn = kind === "album" ? m.attachments.map((a) => a.name) : m.attachment ? [m.attachment.name] : [];
    expect(drawn).toEqual(names);
    // The caption's words, with its mention: a file's and an album's under `caption`, the caption alone's as its text.
    expect(kind === "text" ? m.text : m.caption).toBe("@阿波 看");
    expect(m.mentions).toEqual([{ id: BO, start: 0, length: 3 }]);
  });

  it.each(CASES)("%s: drawn, it shows no hint; a file its card, an album its cards, the caption under them", async (_, attachments, kind, names) => {
    await openGroup([at(attachments)]);
    const li = item(1);
    expect(li.textContent).not.toContain("刷新页面查看全部");
    const bubble = li.querySelector(".bubble");
    expect(bubble.querySelector(".mention").textContent).toMatch(/^@阿波/);
    expect(bubble.textContent.endsWith(" 看")).toBe(true);
    if (kind === "file") expect(saveLink(li.querySelector(".file-card")).getAttribute("download")).toBe(names[0]);
    if (kind === "image") expect(li.querySelector(".attachment-image img").getAttribute("alt")).toBe(names[0]);
    if (kind === "album") expect([...li.querySelectorAll(".album-files .file-card")].map((c) => saveLink(c).getAttribute("download"))).toEqual(names);
    if (kind === "text") expect(li.querySelector(".file-card, .attachment-image, .album")).toBeNull();
  });

  it.each(CASES)("%s: its line in the chat list and its search hit show no hint", (_, attachments, kind, names) => {
    const v = viewOf([group(G1, { lastSeq: 1, readSeq: 1 })], [at(attachments, "看")], G1);
    const line = lastPreview(v, v.convs[G1]);
    expect(line).toBe({ file: "小安：[文件]", image: "小安：[图片]", text: "小安：看", album: "小安：[2 个文件]看" }[kind]);
    const hit = searchHitView(at(attachments, "看"), { meId: ME_ID, now: NOW });
    expect(hitText(hit, "看")).toBe({ file: `${names[0]} · 看`, image: `${names[0]} · 看`, text: "看", album: "好的.pdf 等 2 个附件 · 看" }[kind]);
  });

  it("a captionless one with no good file is drawn empty, without the hint (its `caption` absent too)", async () => {
    const m = { ...at([null, null], ""), caption: undefined };
    const [v] = messagesOf([group(G1, { lastSeq: 1, readSeq: 1 })], [m], G1);
    expect(JSON.stringify(v)).not.toContain("刷新页面查看全部");
    expect(v.text).toBe("");
  });
});

// ───────── an album drawn (W3-W5)

const IN_CHAT = (list, lastSeq = list.length) => () => syncOf([group(G1, { lastSeq, readSeq: lastSeq })], list);

async function openGroup(list, lastSeq) {
  installBrowser();
  const app = await openApp({ sync: IN_CHAT(list, lastSeq) });
  fireEvent.click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
  await flush();
  return app;
}
const item = (seq) => document.querySelector(`li[data-msg="m${seq}"]`);
/** A card's one link that downloads: the card itself, or the 下载 of one whose body opens the file (a PDF's). */
const saveLink = (card) => (card.matches("a") ? card : card.querySelector("a[download]"));
const hold = async (el) => {
  fireEvent.pointerDown(el, { pointerId: 1, pointerType: "touch", clientX: 5, clientY: 5, isPrimary: true });
  await act(async () => vi.advanceTimersByTimeAsync(HOLD_MS));
};

describe("AlbumBody", () => {
  it.each([2, 3, 4, 5, 10])("%i pictures: a grid of that many cells, each a button 图片 i/N：name, and the caption under it", async (n) => {
    const files = Array.from({ length: n }, (_, i) => png(i + 1));
    await openGroup([album(G1, 1, ANN, files, "看看这些")]);
    const li = item(1);
    const grid = li.querySelector(".album-grid");
    expect(grid.getAttribute("data-cells")).toBe(String(n));
    const cells = within(grid).getAllByRole("button");
    expect(cells.map((b) => b.getAttribute("aria-label"))).toEqual(files.map((f, i) => `图片 ${i + 1}/${n}：${f.name}`));
    expect(cells.map((b) => b.querySelector("img").getAttribute("src"))).toEqual(files.map((f) => `/api/attachments/${f.id}`));
    expect(li.querySelector(".bubble").textContent).toBe("看看这些");
    expect(li.textContent).not.toContain("刷新页面查看全部");
  });

  it("one picture beside a file takes the whole width: no empty cells beside it", async () => {
    await openGroup([album(G1, 1, ANN, [png(1), pdf(2, "票.pdf")])]);
    expect(item(1).querySelector(".album-grid").getAttribute("data-cells")).toBe("1");
    const rules = parseCss(read("src/styles/album.css"));
    expect(rulesFor(rules, '.album-grid[data-cells="1"]', null)[0].decl["grid-template-columns"]).toBe("minmax(0, 1fr)");
  });

  it("other files are cards under the grid, each downloading under its own name; no caption, no bubble", async () => {
    await openGroup([album(G1, 1, ANN, [png(1), pdf(2, "价目.pdf"), file(3, "表.xlsx"), png(4)])]);
    const li = item(1);
    expect(li.querySelectorAll(".album-grid button")).toHaveLength(2);
    expect(within(li.querySelector(".album-grid")).getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual(["图片 1/2：图1.png", "图片 2/2：图4.png"]);
    const cards = [...li.querySelectorAll(".album-files .file-card")];
    expect(cards.map((c) => saveLink(c).getAttribute("download"))).toEqual(["价目.pdf", "表.xlsx"]);
    expect(cards.map((c) => saveLink(c).getAttribute("href"))).toEqual([`/api/attachments/${aid(2)}`, `/api/attachments/${aid(3)}`]);
    // The grid comes first, the cards under it.
    expect(li.querySelector(".album-grid").compareDocumentPosition(li.querySelector(".album-files")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(li.querySelector(".bubble")).toBeNull();
    expect(li.textContent).not.toContain("刷新页面查看全部");
  });

  // (§7.3, ruled: in an album every file that is not a picture is a card — a video or a sound this browser can play included; the
  // player is a one-file message's alone.)
  it("a video and a sound among the files are file cards too, even where they could play, each downloading under its own name", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockImplementation((type) => (type === "video/mp4" || type === "audio/mpeg" ? "maybe" : ""));
    await openGroup([album(G1, 1, ANN, [file(1, "片段.mp4", { mime: "video/mp4" }), file(2, "录音.mp3", { mime: "audio/mpeg" }), pdf(3)])]);
    const li = item(1);
    expect(li.querySelector("video, audio, .attachment-media")).toBeNull();
    expect([...li.querySelectorAll(".album-files .file-card")].map((c) => saveLink(c).getAttribute("download"))).toEqual(["片段.mp4", "录音.mp3", "文3.pdf"]);
  });

  it("a one-file video still plays (the player stays for one file)", async () => {
    vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockImplementation((type) => (type === "video/mp4" ? "maybe" : ""));
    await openGroup([wire(G1, 1, ANN, "", { kind: "file", attachment: file(1, "片段.mp4", { mime: "video/mp4" }) })]);
    expect(item(1).querySelector("video").getAttribute("aria-label")).toBe("片段.mp4");
  });

  it("an album of two and one of ten (pictures and files mixed) in one conversation: each its grid, its cards and its caption; the list's line names the last", async () => {
    const ten = Array.from({ length: 10 }, (_, i) => (i % 3 === 0 ? pdf(10 + i) : png(10 + i)));
    await openGroup([album(G1, 1, ANN, [png(1), pdf(2)], "两个"), album(G1, 2, BO, ten, "十个")]);
    const shape = (seq) => {
      const li = item(seq);
      return {
        cells: [...li.querySelectorAll(".album-cell")].map((b) => b.getAttribute("aria-label")),
        grid: li.querySelector(".album-grid")?.getAttribute("data-cells") ?? null,
        cards: [...li.querySelectorAll(".album-files .file-card")].map((c) => saveLink(c).getAttribute("download")),
        caption: li.querySelector(".bubble").textContent,
      };
    };
    expect(shape(1)).toEqual({ cells: ["图片 1/1：图1.png"], grid: "1", cards: ["文2.pdf"], caption: "两个" });
    const pictures = ten.filter((f) => f.inline);
    expect(shape(2)).toEqual({
      cells: pictures.map((f, i) => `图片 ${i + 1}/6：${f.name}`),
      grid: "6",
      cards: ten.filter((f) => !f.inline).map((f) => f.name),
      caption: "十个",
    });
    expect(document.querySelector(".list-col .row-preview").textContent).toBe("阿波：[10 个附件]十个");
    expect(document.body.textContent).not.toContain("刷新页面查看全部");
  });

  it("an album of documents only has no grid", async () => {
    await openGroup([album(G1, 1, ANN, [pdf(1), pdf(2)], "两份")]);
    expect(item(1).querySelector(".album-grid")).toBeNull();
    expect(item(1).querySelectorAll(".album-files .file-card")).toHaveLength(2);
    expect(item(1).querySelector(".bubble").textContent).toBe("两份");
  });

  it("a picture that did not load says so in its cell, which keeps its place in the grid (what comes next: attachments.test.jsx)", async () => {
    await openGroup([album(G1, 1, ANN, [png(1), png(2)])]);
    fireEvent.error(item(1).querySelectorAll(".album-grid img")[1]);
    await flush();
    expect(item(1).querySelectorAll(".album-grid img")).toHaveLength(1);
    expect(item(1).querySelectorAll(".album-grid > .album-cell")[1].textContent).toBe("图片没加载出来，点一下重试");
  });

  it("a one-file message is drawn as before: no album", async () => {
    await openGroup([wire(G1, 1, ANN, "说明", { kind: "file", attachment: pdf(1, "单个.pdf") })]);
    expect(item(1).querySelector(".album-grid, .album-files")).toBeNull();
    expect(saveLink(item(1).querySelector(".file-card")).getAttribute("download")).toBe("单个.pdf");
  });
});

// ───────── a caption's mentions outside its bubble: drawn as the bubble draws them (@阿波, not the handle typed)

describe("a caption's mentions in a pending reply's quote and in search hits", () => {
  const typed = "@bo 这些";
  const mention = [{ id: BO, start: 0, length: 3 }];
  const files = [pdf(1, "合同.pdf"), png(2, "Photo.PNG"), pdf(3, "报价.pdf")];

  it("the quote of an album in my reply, while it is sent, reads as the album's bubble", async () => {
    installBrowser();
    const sendMessage = vi.fn(() => new Promise(() => {}));
    await openApp({ sync: IN_CHAT([album(G1, 1, ANN, files, typed, { mentions: mention })]), api: { sendMessage } });
    fireEvent.click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
    await flush();
    expect(item(1).querySelector(".bubble").textContent).not.toContain("@bo");
    fireEvent.click(within(item(1).querySelector(".msg-foot")).getByRole("button", { name: /回复/ }));
    await flush();
    const input = screen.getByLabelText("消息内容");
    fireEvent.change(input, { target: { value: "收到" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await flush();
    expect(sendMessage).toHaveBeenCalledWith(G1, expect.objectContaining({ text: "收到", replyToSeq: 1 }));
    const quote = document.querySelector('li[data-msg^="tx:"] blockquote');
    expect(quote.textContent).toBe("小安@阿波 这些");
  });

  const hitOf = () => album(G1, 7, ANN, files, typed, { mentions: mention });

  it("the global search's row: the matched file first, then the caption with its mention as @name", async () => {
    installBrowser();
    await openApp({ sync: IN_CHAT([]), api: { searchAll: vi.fn(async () => ({ messages: [hitOf()], nextBefore: null, principals: {} })) } });
    fireEvent.change(screen.getByLabelText("搜索联系人、群聊、聊天记录"), { target: { value: "photo" } });
    await act(async () => vi.advanceTimersByTimeAsync(300));
    await flush();
    const row = document.querySelector(".list-col .row-preview mark").closest("button");
    expect(row.querySelector(".row-preview").textContent).toBe("小安：Photo.PNG 等 3 个附件 · @阿波 这些");
    expect(row.querySelector("mark").textContent).toBe("Photo");
  });

  it("the search inside a chat's row: the same", async () => {
    installBrowser();
    await openApp({ sync: IN_CHAT([]), api: { searchConversation: vi.fn(async () => ({ messages: [hitOf()], nextBefore: null, principals: {} })) } });
    fireEvent.click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "搜索本会话" }));
    await flush();
    fireEvent.change(screen.getByLabelText("在本会话中搜索"), { target: { value: "报价" } });
    await act(async () => vi.advanceTimersByTimeAsync(300));
    await flush();
    expect(document.querySelector(".search-hits .row-preview").textContent).toBe("报价.pdf 等 3 个附件 · @阿波 这些");
  });

  it("a hit whose caption matched: the first file stands for the files", async () => {
    installBrowser();
    await openApp({ sync: IN_CHAT([]), api: { searchAll: vi.fn(async () => ({ messages: [hitOf()], nextBefore: null, principals: {} })) } });
    fireEvent.change(screen.getByLabelText("搜索联系人、群聊、聊天记录"), { target: { value: "这些" } });
    await act(async () => vi.advanceTimersByTimeAsync(300));
    await flush();
    expect(document.querySelector(".list-col .row-preview mark").closest(".row-preview").textContent).toBe("小安：…附件 · @阿波 这些");
  });
});

// (Intended change, migration 150: someone else's message's menu ends with 举报.)
describe("回复 and 下载 on files (W3)", () => {
  const LIST = () => [
    wire(G1, 1, ANN, "@阿波 说明", { kind: "file", attachment: pdf(1, "单个.pdf"), mentions: [{ id: BO, start: 0, length: 3 }] }),
    album(G1, 2, ANN, [png(2), pdf(3, "价目.pdf")], "@阿波 这些", { mentions: [{ id: BO, start: 0, length: 3 }] }),
    album(G1, 3, BO, [pdf(4, "一.pdf"), pdf(5, "二.pdf")]),
  ];

  it("a document without words is named in both the reply chip and the delivered quote", async () => {
    const doc = pdf(1, "计划.pdf");
    await openGroup([
      wire(G1, 1, ANN, "", { files: [doc] }),
      wire(G1, 2, ME_ID, "收到", { replyTo: { seq: 1, visible: true, senderId: ANN, kind: "text", text: "", fileNames: [doc.name] } }),
    ]);
    fireEvent.click(within(item(1).querySelector(".msg-foot")).getByRole("button", { name: /回复/ }));
    await flush();
    expect(document.querySelector(".reply-chip").textContent).toContain(doc.name);
    expect(item(2).querySelector("blockquote").textContent).toContain(doc.name);
  });

  it("a reply chip keeps the caption and names a single file or counts an album without words", async () => {
    await openGroup(LIST());
    for (const seq of [1, 2, 3]) expect(within(item(seq)).getByRole("button", { name: /回复/ })).toBeTruthy();
    const chipOf = async (seq) => {
      fireEvent.click(within(item(seq).querySelector(".msg-foot")).getByRole("button", { name: /回复/ }));
      await flush();
      return document.querySelector(".reply-chip").textContent;
    };
    expect(await chipOf(1)).toBe("回复 小安：@阿波 说明 · 单个.pdf");
    expect(await chipOf(2)).toBe("回复 小安：@阿波 这些");
    expect(await chipOf(3)).toBe("回复 阿波：2 个附件");
  });

  it("an album's menu: 回复, its own words, then 下载 of each file under its own name", async () => {
    await openGroup(LIST());
    const saved = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function () {
      saved.push([this.getAttribute("href"), this.getAttribute("download")]);
    });
    await hold(item(2).querySelector(".album-grid button"));
    expect(within(screen.getByRole("menu")).getAllByRole("menuitem").map((i) => i.textContent)).toEqual(["回复", "复制", "选择文字", "转发", "多选", "下载 图2.png", "下载 价目.pdf", "举报"]);
    fireEvent.click(screen.getByRole("menuitem", { name: "下载 价目.pdf" }));
    expect(saved).toEqual([[`/api/attachments/${aid(3)}`, "价目.pdf"]]);
  });

  it("a one-file message's menu: 回复, its own words, 下载 under its name", async () => {
    await openGroup(LIST());
    const saved = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function () {
      saved.push(this.getAttribute("download"));
    });
    await hold(item(1).querySelector(".file-card"));
    // (Someone else's message ends with 举报: migration 150, tests/content-report.test.jsx.)
    expect(within(screen.getByRole("menu")).getAllByRole("menuitem").map((i) => i.textContent)).toEqual(["回复", "复制", "选择文字", "转发", "多选", "下载", "举报"]);
    fireEvent.click(screen.getByRole("menuitem", { name: "下载" }));
    expect(saved).toEqual(["单个.pdf"]);
  });
});

// ───────── the asker's quiet line (§6.4)

// `coverage` is ONE summary per reply (the owner's rule, T4 part 2): every file of my messages the reply covers, summed — so ONE line,
// in the design's own wording (§6.4): differing reasons are its groups joined by 「，」 (the simpler of the two choices: no new copy).
describe("coverageLine", () => {
  it("only some looked at: 只看了 k/N 个附件 and the groups by reason, in the table's order", () => {
    expect(coverageLine({ n: 10, shown: 7, truncated: 0, reasons: { read_failed: 1, pdf_size: 2 } })).toBe("只看了 7/10 个附件：2 个 PDF 超过 10 MB，1 个暂时读不出来");
    expect(coverageLine({ n: 10, shown: 3, truncated: 1, reasons: { budget: 3, images_max: 2, no_vision: 1 } })).toBe(
      "只看了 4/10 个附件：3 个放不下（这次对话内容太多），2 个超出一次能看的 10 张图片，1 张图片当前模型看不了，1 个只看了前一部分",
    );
  });

  it("many messages' files summed (an album and 201 single files the budget left out): one line, N past 10", () => {
    expect(coverageLine({ n: 203, shown: 0, truncated: 0, reasons: { budget: 203 } })).toBe("203 个附件都没看：203 个放不下（这次对话内容太多）");
    expect(coverageLine({ n: 15, shown: 2, truncated: 1, reasons: { no_pdf: 1, budget: 10, pdf_size: 1 } })).toBe(
      "只看了 3/15 个附件：10 个放不下（这次对话内容太多），1 个 PDF 超过 10 MB，1 个 PDF 当前模型读不了，1 个只看了前一部分",
    );
  });

  it("every phrase of the table", () => {
    const phrases = {
      budget: "放不下（这次对话内容太多）",
      call_bytes: "超出一次能看的总量（20 MB）",
      images_max: "超出一次能看的 10 张图片",
      image_size: "图片超过 5 MB",
      image_format: "图片格式看不了",
      no_vision: "图片当前模型看不了",
      pdf_size: "PDF 超过 10 MB",
      no_pdf: "PDF 当前模型读不了",
      pdf_locked: "PDF 是加密的，打不开",
      pdf_refused: "PDF 没能打开，可以重新发一次",
      no_audio: "音频当前模型听不了",
      audio_format: "音频格式不支持",
      audio_size: "音频超过本次附件大小上限",
      audio_length: "音频时长无法确认或超过限制",
      text_budget: "文字超出一次能读的总量",
      not_text: "内容不是文字，看不了",
      read_failed: "暂时读不出来",
      // T4 part 3, item 5: a group call's file the asker's line kept from the model.
      not_visible: "发在新成员进群之前，这次不能看",
    };
    for (const [reason, phrase] of Object.entries(phrases)) expect(coverageLine({ n: 2, shown: 1, truncated: 0, reasons: { [reason]: 1 } })).toBe(`只看了 1/2 个附件：1 ${/^图片/.test(phrase) ? "张" : /^音频/.test(phrase) ? "段" : /^PDF/.test(phrase) ? "个 " : "个"}${phrase}`);
  });

  it("all looked at, some only in part", () => {
    expect(coverageLine({ n: 3, shown: 1, truncated: 2, reasons: {} })).toBe("3 个附件都看了，其中 2 个只看了前一部分");
    expect(coverageLine({ n: 40, shown: 1, truncated: 39, reasons: {} })).toBe("40 个附件都看了，其中 39 个只看了前一部分");
  });

  it("a single file in all not looked at, or only in part", () => {
    expect(coverageLine({ n: 1, shown: 0, truncated: 0, reasons: { pdf_size: 1 } })).toBe("这个附件没看：PDF 超过 10 MB");
    expect(coverageLine({ n: 1, shown: 0, truncated: 1, reasons: {} })).toBe("这个附件只看了前一部分");
  });

  it("all shown, counts that do not add up, a list (the old per-album shape) or anything else: no line (null)", () => {
    const none = [
      { n: 2, shown: 2, truncated: 0, reasons: {} },
      undefined,
      null,
      "x",
      [{ seq: 1, n: 2, shown: 1, truncated: 0, reasons: { no_pdf: 1 } }],
      { n: 2, shown: -1, truncated: 3, reasons: {} },
      { n: 2, shown: 1, truncated: 0, reasons: { budget: 1.5 } },
      { n: 0, shown: 0, truncated: 0, reasons: {} },
    ];
    expect(none.map(coverageLine)).toEqual(none.map(() => null));
  });

  it("a reason this client does not know is counted, not named", () => {
    expect(coverageLine({ n: 3, shown: 1, truncated: 0, reasons: { budget: 1, later_reason: 1 } })).toBe("只看了 1/3 个附件：1 个放不下（这次对话内容太多）");
    expect(coverageLine({ n: 2, shown: 1, truncated: 0, reasons: { later_reason: 1 } })).toBe("只看了 1/2 个附件");
  });

  it("a file the Agent could have opened and did not is counted, and never said to be unreadable", () => {
    expect(coverageLine({ n: 3, shown: 1, truncated: 0, reasons: { not_opened: 2 } })).toBe("只看了 1/3 个附件");
    expect(coverageLine({ n: 1, shown: 0, truncated: 0, reasons: { not_opened: 1 } })).toBe("这个附件没看");
    expect(coverageLine({ n: 3, shown: 1, truncated: 0, reasons: { not_opened: 1, not_text: 1 } })).toBe("只看了 1/3 个附件：1 个内容不是文字，看不了");
  });
});

describe("the quiet line under a reply", () => {
  const coverage = { n: 3, shown: 2, truncated: 0, reasons: { pdf_size: 1 } };
  const agentSync = (reply) => () =>
    syncOf(
      [agentConv(A1, AG1, { lastSeq: 2, readSeq: 2 })],
      [album(A1, 1, ME_ID, [png(1), png(2), pdf(3)], "这些都是什么文件？"), wire(A1, 2, AG1, "第一张是…", reply)],
      [...PRINCIPALS, agentPrincipal()],
    );
  const open = async (reply) => {
    installBrowser();
    await openApp({ sync: agentSync(reply), handlers: { agents: () => ({ agents: [agentOf()] }) } });
    fireEvent.click(screen.getByText("小助手", { selector: ".list-col .row-name" }));
    await flush();
  };

  it("the reply that carries coverage (the service sends it to the asker alone) has the muted line", async () => {
    await open({ coverage });
    const line = item(2).querySelector(".msg-coverage");
    expect(line.textContent).toBe("只看了 2/3 个附件：1 个 PDF 超过 10 MB");
    expect(line.classList.contains("muted")).toBe(true);
  });

  it("a reply covering two of my messages: ONE line summing both, apart from the foot's row (time, 回复)", async () => {
    installBrowser();
    // The service's one summary of both: 3 + 2 files, 2 shown, 1 in part, 1 PDF too big, 1 PDF the model cannot read.
    const two = { n: 5, shown: 2, truncated: 1, reasons: { pdf_size: 1, no_pdf: 1 } };
    await openApp({
      sync: () =>
        syncOf(
          [agentConv(A1, AG1, { lastSeq: 3, readSeq: 3 })],
          [album(A1, 1, ME_ID, [png(1), png(2), pdf(3)], "这些"), album(A1, 2, ME_ID, [pdf(4), pdf(5)]), wire(A1, 3, AG1, "都看了…", { coverage: two })],
          [...PRINCIPALS, agentPrincipal()],
        ),
      handlers: { agents: () => ({ agents: [agentOf()] }) },
    });
    fireEvent.click(screen.getByText("小助手", { selector: ".list-col .row-name" }));
    await flush();
    const lines = [...item(3).querySelectorAll(".msg-coverage")];
    expect(lines.map((x) => [x.tagName, x.className, x.textContent])).toEqual([["P", "muted msg-coverage", "只看了 3/5 个附件：1 个 PDF 超过 10 MB，1 个 PDF 当前模型读不了，1 个只看了前一部分"]]);
    expect(item(3).querySelector(".msg-coverage-lines")).toBeNull();
    expect(lines[0].closest(".msg-foot")).toBeNull();
    // The stylesheet: a line of its own, in the quiet type, wrapping inside the message's column.
    const rule = rulesFor(parseCss(read("src/styles/album.css")), ".msg-coverage", null)[0];
    expect(rule.decl).toMatchObject({ margin: "0", "font-size": "0.78125rem", "overflow-wrap": "anywhere" });
  });

  it("a reply without coverage has no line", async () => {
    await open({});
    expect(item(2).querySelector(".msg-coverage")).toBeNull();
  });

  it("a person's message is never given one, whatever it carries", async () => {
    installBrowser();
    await openApp({ sync: IN_CHAT([wire(G1, 1, ANN, "嗯", { coverage })]) });
    fireEvent.click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
    await flush();
    expect(item(1).querySelector(".msg-coverage")).toBeNull();
  });
});
