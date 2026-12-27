// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://app.invalid/"}
// Pictures in chat, T1 — the web's readers (design 2026-12-07 §10): an Agent's TEXT reply that carries one picture (`attachment`, an
// inline still) is drawn inside the normal reply — the picture, its words under it —, steps with the conversation's other pictures in
// the viewer, keeps both 复制 (the words) and 保存图片 (the picture), and reads 「[图片] {words}」 in the list, a quote and a search hit.
import "./markdown-ready.js";
import { openReplyChat as openChat, row } from "./message-chat.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { A1, AG1, ME_ID, PRINCIPALS, agentConv, agentOf, agentPrincipal, syncOf, wire } from "./fixtures.js";
import { click, elapse, flush, installBrowser, push, toastText } from "./harness.jsx";
import { createHash } from "node:crypto";
import { PICK_HELLO, installShell } from "./shell-fake.js";
import { album, storedPdf, storedPng } from "./albums.js";
import { refreshHello, startShell, stopShell } from "../src/shell/bridge.js";
import { messageActions } from "../src/pages/messageActions.js";
import { viewerImages } from "../src/ui/ImageViewer.jsx";
import { PICTURE_LABEL, searchHitView, toView } from "../src/data/viewmodel.js";
import * as M from "../src/data/model.js";

beforeEach(() => installBrowser());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const idOf = (n) => `00000000-0000-4000-8000-0000000d${String(n).padStart(4, "0")}`;
const still = (n) => ({ id: idOf(n), name: "图片.webp", size: 900, inline: true, mime: "image/webp" });
/** An Agent's reply with a picture, as the service sends it: kind `text`, its words, its `attachment`. */
const drawn = (seq, text, n, extra = {}) => wire(A1, seq, AG1, text, { attachment: still(n), ...extra });
const VIA = { model: { source: "site", id: "free-1", label: "小模型" }, reasoning: "none", points: "1.2" };

describe("the reply's bubble", () => {
  it("draws the picture inside the reply with its words under it, and keeps what an owner is shown of a reply", async () => {
    await openChat([wire(A1, 1, ME_ID, "画一只淋雨的橘猫"), drawn(2, "画好了，一只淋雨的橘猫。", 1, { via: VIA, reasoning: "想了想", stopped: true })]);
    const li = row(2);
    const button = within(li).getByRole("button", { name: "图片.webp" });
    expect(button.querySelector("img").getAttribute("src")).toBe(`/api/attachments/${idOf(1)}`);
    expect(li.querySelector(".bubble").textContent).toContain("画好了，一只淋雨的橘猫。");
    // The picture comes before the words.
    expect(button.compareDocumentPosition(li.querySelector(".bubble")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(li.querySelector(".msg-via").textContent).toContain("小模型");
    expect(li.textContent).toContain("已停止");
  });

  it("a picture alone draws no empty bubble", async () => {
    await openChat([wire(A1, 1, ME_ID, "再来一张"), drawn(2, "", 2)]);
    const li = row(2);
    expect(within(li).getByRole("button", { name: "图片.webp" })).toBeTruthy();
    expect(li.querySelector(".bubble")).toBeNull();
  });

  it("a picture with a persona proposal and no words (review finding 12): the picture — the owner was charged for it — and the proposal's card, no empty bubble", async () => {
    const proposal = { id: "00000000-0000-4000-8000-0000000f0001", status: "open", persona: "你是一位喜欢画猫的画家。" };
    await openChat([wire(A1, 1, ME_ID, "画一只猫，顺便帮我改改设定"), drawn(2, "", 3, { proposal, via: { ...VIA, picture: { points: "6" } } })]);
    const li = row(2);
    expect(within(li).getByRole("button", { name: "图片.webp" })).toBeTruthy();
    expect(li.querySelector(".proposal-card").textContent).toContain("你是一位喜欢画猫的画家。");
    expect(li.querySelector(".msg-via").textContent).toMatch(/ · 画图 · 6 点$/);
    expect(li.querySelector(".bubble")).toBeNull();
  });

  it("opens in the viewer, which steps through it with the conversation's other pictures", async () => {
    const photo = wire(A1, 1, ME_ID, "", { kind: "file", attachment: { id: idOf(9), name: "照片.png", size: 10, inline: true } });
    await openChat([photo, drawn(2, "画好了", 1), drawn(3, "", 2)]);
    fireEvent.click(within(row(2)).getByRole("button", { name: "图片.webp" }));
    await flush();
    const viewer = document.querySelector(".viewer");
    expect(viewer).not.toBeNull();
    expect(viewer.querySelector(".viewer-img").getAttribute("src")).toBe(`/api/attachments/${idOf(1)}`);
    expect(document.querySelector(".viewer-count").textContent).toMatch(/2\s*\/\s*3/);
  });
});

describe("the views built from the wire", () => {
  const model = (messages) =>
    M.applyAgents(M.applySync(M.initial(), syncOf([agentConv(A1, AG1, { lastSeq: 3, readSeq: 3 })], messages, [...PRINCIPALS, agentPrincipal()])), [agentOf(AG1)]);

  it("a reply with a picture stays kind `text` with `picture`; a reply without one, and a picture that is no inline still, have none", () => {
    const view = toView(model([drawn(1, "画好了", 1), wire(A1, 2, AG1, "只有字"), wire(A1, 3, AG1, "附件", { attachment: { ...still(3), inline: false } })]), { now: Date.now() });
    const [a, b, c] = view.convs[A1].messages;
    expect(a.kind).toBe("text");
    expect(a.picture).toEqual({ id: idOf(1), name: "图片.webp", size: 900, inline: true, url: `/api/attachments/${idOf(1)}`, mime: "image/webp" });
    expect("picture" in b).toBe(false);
    expect("picture" in c).toBe(false);
    expect(viewerImages(view.convs[A1].messages).map((m) => [m.id, m.src, m.text])).toEqual([["m1", `/api/attachments/${idOf(1)}`, "图片.webp"]]);
  });

  it("its menu keeps 复制 for the words and 保存图片 for the picture; a picture alone offers no 复制", () => {
    const view = toView(model([drawn(1, "画好了", 1), drawn(2, "", 2)]), { now: Date.now() });
    const state = { people: {}, agents: { [AG1]: { name: "小助手" } }, account: { id: ME_ID } };
    const [a, b] = view.convs[A1].messages;
    expect(messageActions({ state, dispatch: () => {}, msg: a, onReply: () => {} }).map((x) => x.id)).toEqual(["reply", "copy", "pick", "save"]);
    expect(messageActions({ state, dispatch: () => {}, msg: b, onReply: () => {} }).map((x) => x.id)).toEqual(["reply", "save"]);
  });

  it("a search hit and a quote of it say 「[图片]」 before its words", async () => {
    expect(PICTURE_LABEL).toBe("[图片]");
    expect(searchHitView(drawn(4, "一只橘猫", 1), { meId: ME_ID, now: Date.now() })).toMatchObject({ text: "一只橘猫", picture: true, file: false });
    await openChat([
      drawn(1, "一只橘猫", 1),
      drawn(2, "", 2),
      wire(A1, 3, ME_ID, "好看", { replyTo: { seq: 1, visible: true, senderId: AG1, text: "一只橘猫", kind: "text", attachmentName: "图片.webp" } }),
      wire(A1, 4, ME_ID, "这张呢", { replyTo: { seq: 2, visible: true, senderId: AG1, text: "", kind: "text", attachmentName: "图片.webp" } }),
    ]);
    expect(row(3).querySelector("blockquote").textContent).toContain("[图片] 一只橘猫");
    expect(row(4).querySelector("blockquote").textContent).toMatch(/\[图片\]$/);
  });

  it("my reply to a picture says 「[图片]」 in its quote while it is being sent, as the sent one does (review finding 17)", async () => {
    const { api } = await openChat([drawn(1, "一只橘猫", 1), drawn(2, "", 2)]);
    const input = () => screen.getByLabelText("消息内容");
    for (const [seq, said] of [
      [2, /\[图片\]$/],
      [1, /\[图片\] 一只橘猫$/],
    ]) {
      fireEvent.click(within(row(seq)).getByRole("button", { name: /回复/ }));
      fireEvent.change(input(), { target: { value: `回 ${seq}` } });
      fireEvent.keyDown(input(), { key: "Enter" });
      await flush();
      const pending = screen.getByText(`回 ${seq}`, { selector: ".bubble" }).closest("li");
      expect(pending.textContent).toContain("发送中");
      expect(pending.querySelector("blockquote").textContent).toMatch(said);
    }
    expect(api.sendMessage).toHaveBeenCalledTimes(2);
  });

  it("the quote of a sending reply carries what the sent one's carries: the picture, its name, its words", () => {
    let m = M.applyAgents(M.applySync(M.initial(), syncOf([agentConv(A1, AG1, { lastSeq: 2, readSeq: 2 })], [drawn(1, "一只橘猫", 1), drawn(2, "", 2)], [...PRINCIPALS, agentPrincipal()])), [agentOf(AG1)]);
    m = M.markSending(m, { clientTxn: "t1", conversationId: A1, text: "好看", replyToSeq: 2, at: Date.now() });
    m = M.markSending(m, { clientTxn: "t2", conversationId: A1, text: "这张呢", replyToSeq: 1, at: Date.now() });
    // Sent ones quoting the same replies, as the service quotes a reply that carries a picture (other words: not taken for the two above).
    m = M.applySync(m, syncOf([agentConv(A1, AG1, { lastSeq: 4, readSeq: 4 })], [
      drawn(1, "一只橘猫", 1),
      drawn(2, "", 2),
      wire(A1, 3, ME_ID, "早先说的", { replyTo: { seq: 2, visible: true, senderId: AG1, text: "", kind: "text", attachmentName: "图片.webp" } }),
      wire(A1, 4, ME_ID, "也是早先说的", { replyTo: { seq: 1, visible: true, senderId: AG1, text: "一只橘猫", kind: "text", attachmentName: "图片.webp" } }),
    ], [...PRINCIPALS, agentPrincipal()]));
    const view = toView(m, { now: Date.now() }).convs[A1].messages;
    const sending = (txn) => view.find((x) => x.clientTxn === txn).quote;
    const sent = (seq) => view.find((x) => x.seq === seq).quote;
    const shape = ({ text, kind, attachmentName, picture }) => ({ text, kind, attachmentName, picture });
    expect(shape(sending("t1"))).toEqual(shape(sent(3)));
    expect(shape(sending("t2"))).toEqual(shape(sent(4)));
    expect(sending("t1").picture).toBe(true);
  });

  it("the chat list's line says 「[图片] {words}」", async () => {
    await openChat([wire(A1, 1, ME_ID, "画"), drawn(2, "画好了，**一只**橘猫", 1)]);
    expect(document.querySelector(".list-col").textContent).toContain("[图片] 画好了，一只橘猫");
  });
});

// ───────── T6: what the owner is shown of a picture's cost, of one that was not made, and of the drawing itself

import { activityLine } from "../src/pages/AgentChatBits.jsx";
import { pictureNoteLine } from "../src/data/viewmodel.js";
import { applyModels } from "../src/data/model.js";
import { usageOf } from "./fixtures.js";

describe("the owner-facing lines", () => {
  it("while the picture is made the status says 正在画图…", () => {
    expect(activityLine("image")).toBe("正在画图…");
  });

  it("the reply's via line adds 「· 画图 · 6 点」 — the picture's own cost, whatever the reply's points show", async () => {
    await openChat([wire(A1, 1, ME_ID, "画一只猫"), drawn(2, "画好了", 1, { via: { ...VIA, picture: { points: "6" } } })]);
    expect(row(2).querySelector(".msg-via").textContent).toMatch(/ · 画图 · 6 点$/);
    cleanup();
    await openChat([wire(A1, 1, ME_ID, "画一只猫"), drawn(2, "画好了", 1, { via: VIA })]);
    expect(row(2).querySelector(".msg-via").textContent).not.toContain("画图");
  });

  it("a picture that was not made: one quiet line under the reply, the fact only", () => {
    const now = Date.parse("2026-11-16T03:00:00.000Z");
    expect(pictureNoteLine({ status: "vault" }, now)).toBe("没发出：含锁起来的笔记");
    expect(pictureNoteLine({ status: "refused", category: "色情" }, now)).toBe("服务商拒绝（色情）");
    expect(pictureNoteLine({ status: "refused" }, now)).toBe("服务商拒绝");
    expect(pictureNoteLine({ status: "unavailable" }, now)).toBe("画图暂时不可用");
    // (A picture not made is said by the reply's failed card — `pictureFailed` — never again in a line: tests/picture-wait-chat.test.jsx.)
    expect(pictureNoteLine({ status: "not_made" }, now)).toBeNull();
    expect(pictureNoteLine({ status: "no_points", quote: "6", freeLeft: "4.5", balance: "0", resetsAt: "2026-11-16T16:00:00.000Z" }, now, "Asia/Shanghai")).toBe("约 6 点：今日免费剩 4.5、余额 0，明天 00:00重置");
    // The line stays in the history: once that day is over it is no longer today's, and nothing is promised.
    expect(pictureNoteLine({ status: "no_points", quote: "6", freeLeft: "4.5", balance: "0", resetsAt: "2026-11-16T02:00:00.000Z" }, now, "Asia/Shanghai")).toBe("约 6 点：当时免费剩 4.5、余额 0");
    // Anything else says nothing.
    for (const junk of [null, undefined, {}, { status: "drawn" }, { status: "no_points", quote: 6 }, "vault"]) expect(pictureNoteLine(junk, now)).toBeNull();
  });

  it("is drawn under my own Agent's reply, with the way to 用量 for a shortage of points", async () => {
    await openChat([
      wire(A1, 1, ME_ID, "画一只猫"),
      wire(A1, 2, AG1, "今天的额度不够了。", { via: VIA, pictureNote: { status: "no_points", quote: "6", freeLeft: "4.5", balance: "0", resetsAt: "2026-11-16T16:00:00.000Z" } }),
      wire(A1, 3, ME_ID, "那画个别的"),
      wire(A1, 4, AG1, "这个画不了。", { via: VIA, pictureNote: { status: "vault" } }),
    ]);
    const short = row(2).querySelector(".msg-picture-note");
    expect(short.textContent).toMatch(/^约 6 点：今日免费剩 4\.5、余额 0，.+重置 · 用量$/);
    expect(within(short).getByRole("link", { name: "用量" })).toBeTruthy();
    expect(row(4).querySelector(".msg-picture-note").textContent).toBe("没发出：含锁起来的笔记");
    expect(row(1).querySelector(".msg-picture-note")).toBeNull();
  });

  it("the models' answer says whether the site draws, at about how many points, with which model and vendor; anything else is no", () => {
    const base = { siteModels: [], providerDefaults: { contextTokens: 1, maxOutputTokens: 1 } };
    const on = applyModels(M.initial(), { ...base, picturesAvailable: true, picturePoints: "6", pictureModel: "gpt-image-2.6-sunburst", pictureVendor: "OpenAI" });
    expect([on.picturesAvailable, on.picturePoints, on.pictureModel, on.pictureVendor]).toEqual([true, "6", "gpt-image-2.6-sunburst", "OpenAI"]);
    const off = applyModels(M.initial(), base);
    expect([off.picturesAvailable, off.picturePoints, off.pictureModel, off.pictureVendor]).toEqual([false, null, null, null]);
    expect(applyModels(M.initial(), { ...base, picturesAvailable: true, picturePoints: 6 }).picturePoints).toBeNull();
    // The size every picture is asked for (the waiting box's shape): whole pixels, only while the site draws; anything else is not said.
    expect(applyModels(M.initial(), { ...base, picturesAvailable: true, pictureSize: { width: 1536, height: 1024 } }).pictureSize).toEqual({ width: 1536, height: 1024 });
    expect(applyModels(M.initial(), { ...base, pictureSize: { width: 1536, height: 1024 } }).pictureSize).toBeNull();
    for (const junk of [null, "1536x1024", { width: 0, height: 1024 }, { width: 1.5, height: 2 }]) {
      expect(applyModels(M.initial(), { ...base, picturesAvailable: true, pictureSize: junk }).pictureSize).toBeNull();
    }
  });

  it("the usage view keeps the days' pictures, a line of their own per Agent", () => {
    // (The model's own reader of the usage answer, called as the app calls it — never skipped: review, test that proved nothing.)
    const state = M.applyUsage(M.initial(), usageOf({ recentPictures: [{ agentId: AG1, pictures: 2, points: "12" }, { agentId: AG1, pictures: 0, points: "0" }, "junk"] }));
    expect(toView(state, { now: Date.now() }).usage.recentPictures).toEqual([{ agentId: AG1, pictures: 2, pointsText: "12" }]);
  });
});

// ───────── round 6: the picture as the vendor made it (「下载原图」; the service's wire: `attachment.original`, GET /api/pictures/:id/original)

import { G1, group } from "./fixtures.js";

describe("the pictures a drawing was made from", () => {
  const from = [{ id: idOf(21), name: "人.png" }, { id: idOf(22), name: "衣服.png" }];
  const viewOf = (messages) => toView(M.applyAgents(M.applySync(M.initial(), syncOf([agentConv(A1, AG1, { lastSeq: 9, readSeq: 9 })], messages, [...PRINCIPALS, agentPrincipal()])), [agentOf(AG1)]), { now: Date.now() }).convs[A1].messages;

  it("the view carries them in order, each with where it is fetched — only for a reply's picture that names some, and only well-formed ones", () => {
    const [a, b, c] = viewOf([
      wire(A1, 1, AG1, "换好了", { attachment: { ...still(1), from } }),
      drawn(2, "从文字画的", 2),
      wire(A1, 3, AG1, "换好了", { attachment: { ...still(3), from: [{ id: 5 }, null, { id: idOf(23), name: "只这张.png" }] } }),
    ]);
    expect(a.picture.from).toEqual([
      { id: idOf(21), name: "人.png", url: `/api/attachments/${idOf(21)}` },
      { id: idOf(22), name: "衣服.png", url: `/api/attachments/${idOf(22)}` },
    ]);
    expect("from" in b.picture).toBe(false);
    expect(c.picture.from).toEqual([{ id: idOf(23), name: "只这张.png", url: `/api/attachments/${idOf(23)}` }]);
    expect(viewOf([wire(A1, 1, AG1, "换好了", { attachment: { ...still(1), from: [] } })])[0].picture.from).toBeUndefined();
  });

  it("a recall and an operator removal each drop only their own source thumbnail and name", async () => {
    const sources = from.map((source, i) => ({ ...source, seq: i + 1 }));
    const { transport } = await openChat([
      wire(A1, 1, ME_ID, "", { kind: "file", attachment: { ...still(21), name: from[0].name } }),
      wire(A1, 2, ME_ID, "", { kind: "file", attachment: { ...still(22), name: from[1].name } }),
      drawn(3, "", 3, { attachment: { ...still(3), from: sources } }),
    ]);
    const names = () => [...row(3).querySelectorAll(".picture-sources img")].map(img => img.alt);
    expect(names()).toEqual(from.map(f => f.name));
    await push(transport, { type: "removed", conversationId: A1, seq: 1, recalled: true });
    expect(names()).toEqual([from[1].name]);
    await push(transport, { type: "removed", conversationId: A1, seq: 2 });
    expect(row(3).querySelector(".picture-sources")).toBeNull();
    const picture = within(row(3)).getByRole("button", { name: still(3).name });
    expect(picture.querySelector("img").getAttribute("src")).toBe(`/api/attachments/${idOf(3)}`);
  });

  it("a source outside loaded history also disappears from detached drawings and late responses", () => {
    const drawing = drawn(50, "", 3, { attachment: { ...still(3), from: [{ ...from[0], seq: 1 }] } });
    const snapshot = syncOf([agentConv(A1, AG1, { lastSeq: 50 })], [drawing]);
    const state = M.applySync(M.initial(), snapshot);
    const detached = { ...state, windows: { [A1]: { messages: [drawing] } } };
    for (const recalled of [true, false]) {
      const removed = M.applyRemoved(detached, A1, 1, recalled);
      expect(removed.windows[A1].messages[0].attachment.from).toBeUndefined();
      expect(M.applyMessageUpdate(removed, drawing).messages[A1][0].attachment.from).toBeUndefined();
    }
  });

  it("a reconnect refreshes the sources of a detached drawing even when the original is outside history", () => {
    const drawing = drawn(50, "", 3, { attachment: { ...still(3), from: [{ ...from[0], seq: 1 }] } });
    const room = agentConv(A1, AG1, { lastSeq: 50 });
    const state = M.applySync(M.initial(), syncOf([room], [drawing]));
    const detached = { ...state, windows: { [A1]: { messages: [drawing] } } };
    const next = M.applySync(detached, syncOf([room], [drawn(50, "", 3)]));
    expect(next.windows[A1].messages[0].attachment.from).toBeUndefined();
  });

  it("a loaded album supplies the IDs for drawings from before source message numbers", () => {
    const album = wire(A1, 1, ME_ID, "", { kind: "file", attachments: [still(21), still(22)] });
    const drawing = drawn(2, "", 3, { attachment: { ...still(3), from } });
    const state = M.applySync(M.initial(), syncOf([agentConv(A1, AG1, { lastSeq: 2 })], [album, drawing]));
    expect(M.applyRemoved(state, A1, 1, true).messages[A1][1].attachment.from).toBeUndefined();
  });

  it("the card shows them small under the picture, in order; a drawing from words shows none; one that does not load leaves the row", async () => {
    await openChat([wire(A1, 1, ME_ID, "把这件衣服换到她身上"), wire(A1, 2, AG1, "换好了。", { attachment: { ...still(1), from } }), wire(A1, 3, ME_ID, "再画一只猫"), drawn(4, "画好了。", 2)]);
    const list = within(row(2)).getByRole("list", { name: "用到的图片" });
    const thumbs = [...list.querySelectorAll("img")];
    expect(thumbs.map((img) => [img.getAttribute("src"), img.getAttribute("alt")])).toEqual([
      [`/api/attachments/${idOf(21)}`, "人.png"],
      [`/api/attachments/${idOf(22)}`, "衣服.png"],
    ]);
    // Under the picture, before the words.
    const picture = within(row(2)).getByRole("button", { name: "图片.webp" });
    expect(picture.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(list.compareDocumentPosition(row(2).querySelector(".bubble")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(row(4).querySelector(".picture-sources")).toBeNull();
    fireEvent.error(thumbs[0]);
    await flush();
    expect([...row(2).querySelectorAll(".picture-sources img")].map((img) => img.getAttribute("alt"))).toEqual(["衣服.png"]);
    fireEvent.error(row(2).querySelector(".picture-sources img"));
    await flush();
    expect(row(2).querySelector(".picture-sources")).toBeNull();
  });
});

describe("the picture's original, as the vendor made it", () => {
  const ORIGINAL = { size: 3_250_000, type: "image/png" };
  const withOriginal = (seq, n, original = ORIGINAL, conversationId = A1, sender = AG1) =>
    wire(conversationId, seq, sender, "画好了", { attachment: { ...still(n), original } });

  describe("saving a picture to Photos", () => {
    const offering = { ...PICK_HELLO, calls: ["photo.pick", "photo.save"] };
    const original = { url: `/api/pictures/${idOf(1)}/original`, name: "图片原图.png", type: "image/png" };
    const small = { url: `/api/attachments/${idOf(1)}`, name: "图片.webp", type: "image/webp" };
    const menu = () => fireEvent.contextMenu(row(1).querySelector(".attachment-image"));
    const viewer = () => click(row(1).querySelector(".attachment-image button"));
    const item = (label) => [...document.querySelectorAll(".bubble-menu button")].find((b) => b.textContent === label);
    const buttons = () => [...document.querySelectorAll(".viewer-actions > :not([data-autofocus])")];
    const links = [];
    let fetchPicture, shell;
    beforeEach(() => {
      links.length = 0;
      vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function () {
        links.push([this.getAttribute("href"), this.download, this.rel, this.isConnected]);
      });
      fetchPicture = vi.fn();
      vi.stubGlobal("fetch", fetchPicture);
    });
    afterEach(() => {
      stopShell();
      shell?.remove();
      shell = null;
      vi.unstubAllGlobals();
    });

    async function open(hello = offering) {
      if (hello) {
        shell = installShell({ hello });
        await startShell();
      }
      await openChat([withOriginal(1, 1)]);
    }

    it.each([["a browser", null], ["a shell with only the picker", PICK_HELLO]])("in %s the menu presses the same links and the viewer leaves both downloads to the browser, without a toast", async (_, hello) => {
      await open(hello);
      const markup = [];
      for (const label of ["保存图片", "下载原图"]) {
        menu();
        const button = item(label);
        markup.push(button.outerHTML);
        fireEvent.click(button);
        expect(document.querySelector(".bubble-menu")).toBeNull();
      }
      expect(links).toEqual([small, original].map((p) => [p.url, p.name, "noopener", true]));
      await viewer();
      // Take the two links as drawn, icons and all. Cancel the navigation only after React has had its turn: a handler which took
      // over a tap in a browser (or an older shell's share sheet) would already have prevented it by then.
      const prevented = [];
      for (const link of buttons()) {
        markup.push(link.outerHTML);
        window.addEventListener("click", (e) => {
          prevented.push(e.defaultPrevented);
          e.preventDefault();
        }, { once: true });
        fireEvent.click(link);
      }
      await flush();
      expect(prevented).toEqual([false, false]);
      // The four controls before photo.save, byte for byte, without copying the icons' paths into the test.
      expect(createHash("sha256").update(markup.join("")).digest("hex")).toMatchInlineSnapshot(`"ee540f79f2298985860764f3a8f503c9a64d7e5ac22377afed8ad6c194e2035e"`);
      expect(fetchPicture).not.toHaveBeenCalled();
      expect(shell?.named("photo.save").length ?? 0).toBe(0);
      expect(toastText()).toBeNull();
    });

    for (const [where, show, control] of [
      ["viewer", viewer, (i) => buttons()[i]],
      ["menu", menu, (i) => item(i ? "下载原图" : "保存图片")],
    ]) {
      for (const [i, picture] of [small, original].entries()) {
        it(`the ${where} saves the ${i ? "original" : "picture"} once, showing the wait from the first tap until Photos answers`, async () => {
          await open();
          let answer;
          shell.replies["photo.save"] = () => new Promise((done) => { answer = done; });
          await show();
          const button = control(i);
          fireEvent.click(button);
          expect(button.disabled).toBe(true);
          expect(button.getAttribute("aria-busy")).toBe("true");
          expect(button.textContent.includes("保存中") || !!button.querySelector(".viewer-spinner")).toBe(true);
          fireEvent.click(button);
          await flush();
          expect(fetchPicture).not.toHaveBeenCalled();
          expect(button.disabled).toBe(true);
          expect(toastText()).toBeNull();
          fireEvent.click(button);
          expect(shell.named("photo.save")).toHaveLength(1);
          const sent = shell.named("photo.save")[0].args;
          expect(Object.keys(sent).length === 3 && sent.url === window.location.origin + picture.url && sent.type === picture.type && sent.name === picture.name).toBe(true);
          answer({ saved: true });
          await flush();
          expect(toastText()).toBe("已保存到相册");
          expect(document.querySelector(".bubble-menu")).toBeNull();
          if (where === "viewer") expect(control(i).disabled).toBe(false);
          expect(links).toHaveLength(0);
        });
      }

      it(`the ${where} says when Photos refused permission and when a save failed, without a dialog or a download`, async () => {
        await open();
        for (const [reply, text] of [
          [{ denied: true }, "没有相册权限，请在系统设置里允许 Haiyo 添加照片"],
          [{ error: "failed" }, "没能保存，再试一次"],
          [{ saved: true, denied: true }, "没能保存，再试一次"],
        ]) {
          shell.replies["photo.save"] = reply;
          if (!document.querySelector(".viewer")) await show();
          await click(control(1));
          expect(toastText()).toBe(text);
          expect(document.querySelectorAll('[role="dialog"]').length).toBe(where === "viewer" ? 1 : 0);
        }
        expect(shell.named("photo.save")).toHaveLength(3);
        expect(links).toHaveLength(0);
      });
    }

    it("the viewer learns of saving even while open, and a failed download in the shell leaves the button ready to try again", async () => {
      await open(PICK_HELLO);
      await viewer();
      expect(buttons()[0].tagName).toBe("A");
      shell.replies.hello = offering;
      await act(async () => { await refreshHello(); });
      await flush();
      for (const error of ["download", "unreadable"]) {
        shell.replies["photo.save"] = { error };
        await click(buttons()[0]);
        expect(toastText()).toBe("没能保存，再试一次");
        expect(buttons()[0].disabled).toBe(false);
      }
      expect(shell.named("photo.save")).toHaveLength(2);
      expect(fetchPicture).not.toHaveBeenCalled();
      expect(links).toHaveLength(0);
    });

    it("closing the menu and opening the viewer while a save is under way does not offer the same save again", async () => {
      await open();
      let answer;
      shell.replies["photo.save"] = () => new Promise((done) => { answer = done; });
      menu();
      await click(item("保存图片"));
      fireEvent.pointerDown(document.body);
      await viewer();
      expect(buttons()[0].disabled).toBe(true);
      fireEvent.click(buttons()[0]);
      answer({ saved: true });
      await flush();
      expect(buttons()[0].disabled).toBe(false);
      expect(shell.named("photo.save")).toHaveLength(1);
      expect(toastText()).toBe("已保存到相册");
    });

    it("saves a person's picture from either place with the type the service found, even when the file name suggests another", async () => {
      const attachment = { ...still(1), mime: "image/jpeg" };
      shell = installShell({ hello: offering });
      shell.replies["photo.save"] = { saved: true };
      await startShell();
      await openChat([wire(A1, 1, ME_ID, "", { kind: "file", attachment })]);
      menu();
      await click(item("保存图片"));
      await viewer();
      await click(buttons()[0]);
      expect(shell.named("photo.save")).toHaveLength(2);
      for (const { args } of shell.named("photo.save")) {
        expect(args.url === window.location.origin + small.url && args.name === attachment.name && args.type === attachment.mime).toBe(true);
      }
      expect(fetchPicture).not.toHaveBeenCalled();
      expect(toastText()).toBe("已保存到相册");
    });

    it("a picture of an album goes to Photos from its menu, once while it is on its way; the album's other files are downloads still", async () => {
      const [png, pdf] = [storedPng(1), storedPdf(2)];
      shell = installShell({ hello: offering });
      let answer;
      shell.replies["photo.save"] = () => new Promise((done) => { answer = done; });
      await startShell();
      await openChat([album(A1, 1, ME_ID, [png, pdf])]);
      const albumMenu = () => fireEvent.contextMenu(row(1).querySelector(".album-cell"));
      albumMenu();
      const button = item(`下载 ${png.name}`);
      fireEvent.click(button);
      fireEvent.click(button);
      expect(button.disabled).toBe(true);
      const url = `${window.location.origin}/api/attachments/${png.id}`;
      expect(shell.named("photo.save").map((call) => call.args)).toEqual([{ url, name: png.name, type: png.mime }]);
      answer({ saved: true });
      await flush();
      expect(toastText()).toBe("已保存到相册");
      expect(links).toEqual([]);
      albumMenu();
      await click(item(`下载 ${pdf.name}`));
      expect(links).toEqual([[`/api/attachments/${pdf.id}`, pdf.name, "noopener", true]]);
      expect(shell.named("photo.save")).toHaveLength(1);
    });

    it("for a picture sent before messages kept the type, asks only for the headers and leaves the file to the shell", async () => {
      const attachment = { ...still(1) };
      delete attachment.mime;
      shell = installShell({ hello: offering });
      shell.replies["photo.save"] = { saved: true };
      await startShell();
      await openChat([wire(A1, 1, ME_ID, "", { kind: "file", attachment })]);
      await viewer();
      fetchPicture.mockResolvedValueOnce(new Response(null, { headers: { "Content-Type": "image/png" } }));
      await click(buttons()[0]);
      expect(fetchPicture).toHaveBeenCalledTimes(1);
      const [url, init] = fetchPicture.mock.calls[0];
      expect(url === window.location.origin + small.url && init.method === "HEAD" && init.redirect === "error" && init.mode === "same-origin").toBe(true);
      expect(shell.named("photo.save")).toHaveLength(1);
      const sent = shell.named("photo.save")[0].args;
      expect(sent.url === url && sent.type === "image/png" && sent.name === attachment.name).toBe(true);
      expect(toastText()).toBe("已保存到相册");
      fetchPicture.mockResolvedValueOnce(new Response(null, { headers: { "Content-Type": "text/html" } })).mockRejectedValueOnce(new Error());
      for (let i = 0; i < 2; i += 1) {
        await click(buttons()[0]);
        expect(toastText()).toBe("没能保存，再试一次");
        expect(buttons()[0].disabled).toBe(false);
      }
      expect(shell.named("photo.save")).toHaveLength(1);
      expect(links).toHaveLength(0);
    });

    it("saves the picture the viewer stepped to in an album with that picture's own type", async () => {
      const second = { ...still(2), mime: "image/gif" };
      shell = installShell({ hello: offering });
      shell.replies["photo.save"] = { saved: true };
      await startShell();
      await openChat([wire(A1, 1, ME_ID, "", { kind: "file", attachments: [still(1), second], caption: "" })]);
      await click(row(1).querySelectorAll(".album-cell")[1]);
      await click(buttons()[0]);
      expect(shell.named("photo.save")).toHaveLength(1);
      const sent = shell.named("photo.save")[0].args;
      expect(sent.url === window.location.origin + "/api/attachments/" + second.id && sent.type === second.mime && sent.name === second.name).toBe(true);
      expect(fetchPicture).not.toHaveBeenCalled();
    });

    it("a large original goes straight to the shell and a missing answer frees the viewer without another download", async () => {
      shell = installShell({ hello: offering });
      let answer;
      shell.replies["photo.save"] = () => new Promise((done) => { answer = done; });
      await startShell();
      await openChat([withOriginal(1, 1, { ...ORIGINAL, size: 90_000_000 })]);
      await viewer();
      await click(buttons()[1]);
      expect(shell.named("photo.save")).toHaveLength(1);
      expect(fetchPicture).not.toHaveBeenCalled();
      await elapse(10 * 60_000 - 1);
      expect(buttons()[1].disabled).toBe(true);
      expect(buttons()[0].disabled).toBe(false);
      await elapse(1);
      expect(buttons()[1].disabled).toBe(false);
      expect(toastText()).toBe("没能保存，再试一次");
      answer({ saved: true });
      await flush();
      expect(toastText()).toBe("没能保存，再试一次");
      expect(links).toHaveLength(0);
      expect(shell.named("photo.save")).toHaveLength(1);
    });
  });
  const viewOf = (messages) => toView(M.applyAgents(M.applySync(M.initial(), syncOf([agentConv(A1, AG1, { lastSeq: 9, readSeq: 9 })], messages, [...PRINCIPALS, agentPrincipal()])), [agentOf(AG1)]), { now: Date.now() }).convs[A1].messages;

  it("the view carries it — its size, its type, where it is downloaded and under what name — only for a reply's picture that has one", () => {
    const [a, b, c, d] = viewOf([
      withOriginal(1, 1),
      drawn(2, "旧的一张", 2),
      withOriginal(3, 3, { size: "3 MB", type: "text/html" }),
      wire(A1, 4, ME_ID, "", { kind: "file", attachment: { id: idOf(4), name: "照片.png", size: 10, inline: true, original: ORIGINAL } }),
    ]);
    expect(a.picture.original).toEqual({ size: 3_250_000, type: "image/png", url: `/api/pictures/${idOf(1)}/original`, name: "图片原图.png" });
    expect("original" in b.picture).toBe(false);
    expect("original" in c.picture).toBe(false);
    // An upload never has one, whatever it carries.
    expect(d.original).toBeUndefined();
    expect(d.picture).toBeUndefined();
    for (const [type, ext] of [["image/jpeg", "jpg"], ["image/webp", "webp"], ["image/gif", "gif"]]) {
      expect(viewOf([withOriginal(1, 1, { size: 5, type })])[0].picture.original.name).toBe(`图片原图.${ext}`);
    }
  });

  it("the message's menu offers 下载原图 after 保存图片 for a picture that has one; one without offers what it did", () => {
    const state = { people: {}, agents: { [AG1]: { name: "小助手" } }, account: { id: ME_ID } };
    const [a, b] = viewOf([withOriginal(1, 1), drawn(2, "旧的一张", 2)]);
    const actions = messageActions({ state, dispatch: () => {}, msg: a, onReply: () => {} });
    expect(actions.map((x) => x.id)).toEqual(["reply", "copy", "pick", "save", "original"]);
    expect(actions.at(-1).label).toBe("下载原图");
    expect(messageActions({ state, dispatch: () => {}, msg: b, onReply: () => {} }).map((x) => x.id)).toEqual(["reply", "copy", "pick", "save"]);
    // It is the browser's own download: a same-origin link to the route, with `download`, pressed — nothing fetched into memory.
    const pressed = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function press() {
      pressed.push({ href: this.getAttribute("href"), download: this.getAttribute("download") });
    });
    actions.at(-1).run();
    expect(pressed).toEqual([{ href: `/api/pictures/${idOf(1)}/original`, download: "图片原图.png" }]);
  });

  it("the viewer shows 下载原图 beside 下载 for that picture — a link to the route, reachable as its neighbours — and nothing for one without", async () => {
    await openChat([wire(A1, 1, ME_ID, "画两张"), withOriginal(2, 1), drawn(3, "旧的一张", 2)]);
    fireEvent.click(within(row(2)).getByRole("button", { name: "图片.webp" }));
    await flush();
    const link = within(document.querySelector(".viewer")).getByRole("link", { name: /^下载原图 / });
    // It says what it is and how large, in words: an icon beside 下载's icon told nobody which was which.
    expect(link.textContent).toMatch(/^原图 \d/);
    expect(link.getAttribute("href")).toBe(`/api/pictures/${idOf(1)}/original`);
    expect(link.getAttribute("download")).toBe("图片原图.png");
    expect(link.getAttribute("title")).toBe("下载原图");
    // The picture's name (always 图片.webp) names the dialog and is not shown.
    expect(document.querySelector(".viewer .viewer-name")).toBeNull();
    expect(document.querySelector(".viewer .viewer-meta .sr-only").textContent).toBe("图片.webp");
    fireEvent.keyDown(document.querySelector(".viewer"), { key: "ArrowRight" });
    await flush();
    expect(within(document.querySelector(".viewer")).queryByRole("link", { name: /^下载原图/ })).toBeNull();
    expect(within(document.querySelector(".viewer")).getByRole("link", { name: /^下载 / })).toBeTruthy();
  });

  it("in a group, every reader the original is sent to gets it: someone else's Agent's picture too", () => {
    const OAG = "00000000-0000-4000-8000-0000000000b9";
    const annBot = { ...agentPrincipal(OAG, "annbot", "安的助手"), ownerId: "00000000-0000-4000-8000-0000000000a1" };
    const model = M.applySync(M.initial(), syncOf([group(G1, { lastSeq: 1, readSeq: 1, members: [{ id: ME_ID, role: "speaker", isCreator: true }, { id: OAG, role: "speaker", isCreator: false }] })], [withOriginal(1, 5, ORIGINAL, G1, OAG)], [...PRINCIPALS, annBot]));
    const [m] = toView(model, { now: Date.now() }).convs[G1].messages;
    expect(m.picture.original.url).toBe(`/api/pictures/${idOf(5)}/original`);
    const state = { people: {}, agents: {}, account: { id: ME_ID } };
    expect(messageActions({ state, dispatch: () => {}, msg: m, onReply: () => {} }).map((x) => x.id)).toContain("original");
  });
});
