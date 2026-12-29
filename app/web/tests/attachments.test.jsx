// @vitest-environment jsdom
// Attachments in the chat pages: picking, paste, drop, progress, cancel, failures, retry, and how files and images are shown.
import { setupChatBrowser, flush } from "./chat-browser.js";
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { App } from "../src/App.jsx";
import { createDataLayer } from "../src/data/store.jsx";
import { A1, AG1, ANN, ATT, D1, G1, ME, ME_ID, MODELS, PRINCIPALS, agentConv, agentOf, agentPrincipal, apiError, direct, emptySocial, fakeFile, fakeTimers, fakeTransport, fakeUploads, group, range, syncOf, wire } from "./fixtures.js";
import { album } from "./albums.js";

const NOW = new Date(2026, 10, 16, 12, 0).getTime();
const IMG_ID = "00000000-0000-4000-8000-00000000e001";
const FILE_ID = "00000000-0000-4000-8000-00000000e002";
// (An archive: a card that only downloads. One that opens in the app is tests/file-card.test.jsx's.)
const EVIL = "<img src=x onerror=alert(1)>.zip";

const baseSync = () =>
  syncOf(
    [direct(D1, ANN, { lastSeq: 3, readSeq: 3 }), group(G1, { lastSeq: 40, readSeq: 40 })],
    [
      ...range(D1, 1, 2),
      wire(D1, 3, ANN, "看看这个", { kind: "file", attachment: { id: IMG_ID, name: "咖啡馆.png", size: 245760, inline: true } }),
      ...range(G1, 11, 38, [ANN]),
      wire(G1, 39, ANN, "", { kind: "file", attachment: { id: FILE_ID, name: EVIL, size: 1536, inline: false } }),
      wire(G1, 40, ANN, "收到"),
    ],
  );

let uploads;
function chatApi(over = {}) {
  uploads = fakeUploads();
  return {
    sendMessage: vi.fn(() => new Promise(() => {})),
    sentByTxn: vi.fn(async () => Promise.reject(apiError(404, "not_found"))),
    markRead: vi.fn(async (_id, seq) => ({ readSeq: seq })),
    listMessages: vi.fn(async () => ({ messages: [], nextBefore: null })),
    uploadAttachment: uploads.uploadAttachment,
    ...over,
  };
}

setupChatBrowser({ visible: true });
const toastText = () => document.querySelector(".toast")?.textContent ?? null;

async function openApp({ sync = baseSync, api = {}, handlers = {}, attachmentMaxBytes } = {}) {
  const transport = fakeTransport({ sync, social: emptySocial, ...handlers });
  transport.getSite = async () => ({ attachmentMaxBytes });
  const calls = chatApi(api);
  let n = 0;
  const timers = fakeTimers();
  const layer = createDataLayer({ transport, api: calls, timers, now: () => NOW, random: () => 0.5, uuid: () => `tx-${++n}` });
  render(<App api={{ getMe: async () => ME }} createLayer={() => layer} />);
  await flush();
  return { layer, transport, api: calls, timers };
}
const openChat = async (name) => {
  fireEvent.click(screen.getByText(name, { selector: ".list-col .row-name" }));
  await flush();
};
const pickFiles = async (files, label = "选择文件") => {
  fireEvent.change(screen.getByLabelText(label), { target: { files } });
  await flush();
};
const timeline = () => document.querySelector("ol.messages");
const items = () => [...timeline().querySelectorAll("li.msg")];
const mine = () => items().filter((li) => li.classList.contains("mine"));
/** The staged chips over the composer (design 2026-12-01 §5), and how a screen reader names chip `i`. */
const chips = () => [...document.querySelectorAll(".composer ul.staging-chips > li")];
const chipName = (i) => chips()[i].querySelector(".sr-only").textContent;

describe("picking files", () => {
  it("the image and file buttons open their pickers (photos and videos for the first)", async () => {
    await openApp();
    await openChat("小安");
    const image = screen.getByLabelText("选择图片或视频");
    const file = screen.getByLabelText("选择文件");
    expect(image.getAttribute("accept")).toBe("image/*,video/*");
    expect(file.getAttribute("accept")).toBeNull();
    expect(image.multiple && file.multiple).toBe(true);
    const clicked = [];
    image.click = () => clicked.push("image");
    file.click = () => clicked.push("file");
    fireEvent.click(screen.getByRole("button", { name: "发送图片或视频" }));
    fireEvent.click(screen.getByRole("button", { name: "发送文件" }));
    expect(clicked).toEqual(["image", "file"]);
  });

  it("each picked file is a chip waiting for 发送, in order; 4 files: 3 uploads in flight, the 4th waits; no message is made", async () => {
    await openApp();
    await openChat("小安");
    await pickFiles([fakeFile("一.txt", 100), fakeFile("二.txt", 100), fakeFile("三.txt", 100), fakeFile("四.txt", 100)]);
    expect(uploads.calls.map((c) => c.file.name)).toEqual(["一.txt", "二.txt", "三.txt"]);
    expect(chips().map((li) => li.querySelector(".staging-name").textContent)).toEqual(["一.txt", "二.txt", "三.txt", "四.txt"]);
    expect(chipName(3)).toBe("文件 四.txt，100 B，等待上传");
    expect(chipName(0)).toBe("文件 一.txt，100 B，上传中 0%");
    expect(mine()).toHaveLength(0);
    await act(async () => uploads.finish(1));
    await flush();
    expect(uploads.calls.map((c) => c.file.name)).toEqual(["一.txt", "二.txt", "三.txt", "四.txt"]);
    expect(chipName(3)).toBe("文件 四.txt，100 B，上传中 0%");
  });

  it("progress is shown on the chip, with a progress bar", async () => {
    await openApp();
    await openChat("小安");
    await pickFiles([fakeFile("报告.pdf", 3 * 1024 * 1024)]);
    act(() => uploads.progress(0, 0.37));
    expect(chipName(0)).toBe("文件 报告.pdf，3 MB，上传中 37%");
    expect(chips()[0].querySelector("progress").value).toBe(37);
    act(() => uploads.progress(0, 0.9));
    expect(chipName(0)).toBe("文件 报告.pdf，3 MB，上传中 90%");
  });

  it("uploaded, then 发送: the message goes by today's route and, once sent, shows a download link", async () => {
    const answer = ATT(1, { name: "报告.pdf", size: 2048 });
    const { api } = await openApp({ api: { sendMessage: vi.fn(async () => ({ message: wire(D1, 4, ME_ID, "", { kind: "file", attachment: answer }), duplicate: false })) } });
    await openChat("小安");
    await pickFiles([fakeFile("报告.pdf", 2048)]);
    await act(async () => uploads.finish(0, answer));
    await flush();
    expect(api.sendMessage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await flush();
    expect(api.sendMessage).toHaveBeenCalledWith(D1, { clientTxn: "tx-1", attachmentId: answer.id });
    const card = mine()[0].querySelector(".file-card");
    const link = card.closest("a");
    expect(link.getAttribute("href")).toBe(`/api/attachments/${answer.id}`);
    expect(link.getAttribute("download")).toBe("报告.pdf");
    expect(within(mine()[0]).getByText("已发送")).toBeTruthy();
  });

  it("× on a chip aborts its upload and removes it", async () => {
    await openApp();
    await openChat("小安");
    await pickFiles([fakeFile("a.txt", 5)]);
    expect(chips()).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "移除 a.txt" }));
    await flush();
    expect(uploads.calls[0].signal.aborted).toBe(true);
    expect(chips()).toHaveLength(0);
  });

  it("an upload goes on while another conversation is open, and its progress is there when I come back", async () => {
    await openApp();
    await openChat("小安");
    await pickFiles([fakeFile("a.txt", 5)]);
    await openChat("周末小组");
    act(() => uploads.progress(0, 0.5));
    await openChat("小安");
    expect(chipName(0)).toBe("文件 a.txt，5 B，上传中 50%");
  });

  it("refuses a file above the advertised limit before any request and accepts the exact limit", async () => {
    const max = 48 * 1024 ** 2;
    await openApp({ attachmentMaxBytes: max });
    await openChat("小安");
    await pickFiles([fakeFile("巨大.iso", max + 1)]);
    expect(uploads.uploadAttachment).not.toHaveBeenCalled();
    expect(chipName(0)).toBe("文件 巨大.iso，48 MB，上传失败：超过 48 MB");
    expect(within(chips()[0]).queryByRole("button", { name: /重试/ })).toBeNull();
    expect(mine()).toHaveLength(0);
    await pickFiles([fakeFile("刚好.bin", max)]);
    expect(uploads.uploadAttachment).toHaveBeenCalledTimes(1);
  });

  it("a picked image goes through the same queue (the image picker)", async () => {
    await openApp();
    await openChat("小安");
    await pickFiles([fakeFile("a.png", 5, "image/png")], "选择图片或视频");
    expect(uploads.calls[0].file.name).toBe("a.png");
  });
});

describe("paste and drop", () => {
  it("pasting files from the clipboard stages them, any kind of file (design §5); pasted text is left alone", async () => {
    await openApp();
    await openChat("小安");
    const box = screen.getByLabelText("消息内容");
    const text = fireEvent.paste(box, { clipboardData: { files: [], getData: () => "纯文字" } });
    expect(text).toBe(true); // not prevented: the browser pastes the text
    expect(uploads.uploadAttachment).not.toHaveBeenCalled();
    const notPrevented = fireEvent.paste(box, { clipboardData: { files: [fakeFile("image.png", 5, "image/png"), fakeFile("note.txt", 5, "text/plain")] } });
    expect(notPrevented).toBe(false);
    expect(uploads.calls.map((c) => c.file.name)).toEqual(["image.png", "note.txt"]);
  });

  it("pasting a video from the clipboard uploads it as well", async () => {
    await openApp();
    await openChat("小安");
    const box = screen.getByLabelText("消息内容");
    const notPrevented = fireEvent.paste(box, { clipboardData: { files: [fakeFile("clip.mov", 5, "video/quicktime")] } });
    expect(notPrevented).toBe(false);
    expect(uploads.calls.map((c) => c.file.name)).toEqual(["clip.mov"]);
  });

  it("dropping files on the chat uploads each, in order", async () => {
    await openApp();
    await openChat("小安");
    const chat = document.querySelector("section.chat");
    fireEvent.dragOver(chat, { dataTransfer: { types: ["Files"] } });
    expect(chat.classList.contains("dropping")).toBe(true);
    fireEvent.drop(chat, { dataTransfer: { types: ["Files"], files: [fakeFile("a.txt", 5), fakeFile("b.txt", 5)] } });
    await flush();
    expect(chat.classList.contains("dropping")).toBe(false);
    expect(uploads.calls.map((c) => c.file.name)).toEqual(["a.txt", "b.txt"]);
  });

  it("dropped folders are skipped where the browser says what each item is; elsewhere an empty untyped item is staged (design §5: a folder then fails at reading, as its chip)", async () => {
    await openApp();
    await openChat("小安");
    const chat = document.querySelector("section.chat");
    const folder = fakeFile("相册", 0, "");
    const real = fakeFile("a.txt", 5, "text/plain");
    const entry = (isDirectory) => ({ kind: "file", webkitGetAsEntry: () => ({ isDirectory }) });
    fireEvent.drop(chat, { dataTransfer: { types: ["Files"], files: [folder, real], items: [entry(true), entry(false)] } });
    await flush();
    expect(uploads.calls.map((c) => c.file.name)).toEqual(["a.txt"]);
    fireEvent.drop(chat, { dataTransfer: { types: ["Files"], files: [fakeFile("空", 0, ""), fakeFile("b.txt", 5, "text/plain")] } });
    await flush();
    expect(chips().map((li) => li.querySelector(".staging-name").textContent)).toEqual(["a.txt", "空", "b.txt"]);
    expect(mine()).toHaveLength(0);
  });

  it("a chat that cannot send shows no drop outline while files are dragged over it", async () => {
    const sync = () => syncOf([direct(D1, ANN, { lastSeq: 1, canSend: { ok: false, reason: "not_friends" } })], range(D1, 1, 1));
    await openApp({ sync });
    await openChat("小安");
    const chat = document.querySelector("section.chat");
    fireEvent.dragOver(chat, { dataTransfer: { types: ["Files"] } });
    expect(chat.classList.contains("dropping")).toBe(false);
  });

  it("pasting an image together with text uploads the image and lets the text paste", async () => {
    await openApp();
    await openChat("小安");
    const pasted = fireEvent.paste(screen.getByLabelText("消息内容"), { clipboardData: { files: [fakeFile("image.png", 5, "image/png")], getData: () => "网页上的文字" } });
    expect(pasted).toBe(true); // not prevented
    expect(uploads.calls.map((c) => c.file.name)).toEqual(["image.png"]);
  });

  it("dropping something that is not a file does nothing", async () => {
    await openApp();
    await openChat("小安");
    const chat = document.querySelector("section.chat");
    const notPrevented = fireEvent.drop(chat, { dataTransfer: { types: ["text/plain"], files: [] } });
    expect(notPrevented).toBe(true);
    expect(uploads.uploadAttachment).not.toHaveBeenCalled();
  });

  it("dropping onto a conversation where sending is held shows the hold notice and uploads nothing", async () => {
    const sync = () => syncOf([direct(D1, ANN, { lastSeq: 1, canSend: { ok: false, reason: "not_friends" } })], range(D1, 1, 1));
    await openApp({ sync });
    await openChat("小安");
    fireEvent.drop(document.querySelector("section.chat"), { dataTransfer: { types: ["Files"], files: [fakeFile("a.txt", 5)] } });
    await flush();
    expect(uploads.uploadAttachment).not.toHaveBeenCalled();
    expect(toastText()).toContain("对方已不是你的好友");
    expect(mine()).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "发送图片或视频" })).toBeNull();
    expect(screen.queryByRole("button", { name: "发送文件" })).toBeNull();
  });
});

describe("failures", () => {
  const failWith = async (error) => {
    await openApp();
    await openChat("小安");
    await pickFiles([fakeFile("a.txt", 5)]);
    await act(async () => uploads.fail(0, error));
    await flush();
    return chips()[0];
  };

  it("a server refusal without an advertised limit gives no number and offers removal only", async () => {
    const li = await failWith(apiError(413, "too_large"));
    expect(chipName(0)).toBe("文件 a.txt，5 B，上传失败：文件太大，请换个小一点的文件");
    expect(li.classList.contains("failed")).toBe(true);
    expect(within(li).queryByRole("button", { name: /重试/ })).toBeNull();
    expect(within(li).getByRole("button", { name: "移除 a.txt" })).toBeTruthy();
  });

  it("full storage offers removal and never suggests retrying the same file", async () => {
    const li = await failWith(apiError(413, "too_large", "quota"));
    expect(within(li).getByText("存附件的空间不够了，文字照常能发")).toBeTruthy();
    expect(within(li).queryByRole("button", { name: /重试/ })).toBeNull();
    expect(within(li).getByRole("button", { name: "移除 a.txt" })).toBeTruthy();
    expect(document.querySelector(".composer").textContent).not.toContain("重试");
  });

  it("rate_limited: too often, retry offered", async () => {
    const li = await failWith(apiError(429, "rate_limited"));
    expect(within(li).getByText("上传太频繁，稍后重试")).toBeTruthy();
    expect(within(li).getByRole("button", { name: "重试 a.txt" })).toBeTruthy();
  });

  it("cannot_send: the chip says so, and the hold notice appears", async () => {
    const { transport } = await openApp();
    transport.handlers.conversation = (id) => direct(id, ANN, { lastSeq: 3, canSend: { ok: false, reason: "not_friends" } });
    await openChat("小安");
    await pickFiles([fakeFile("a.txt", 5)]);
    await act(async () => uploads.fail(0, apiError(403, "cannot_send", "not_friends")));
    await flush();
    expect(document.querySelector(".notice, [class*=notice]").textContent).toContain("对方已不是你的好友");
    // Writing there again, the chip says that it goes now.
    const said = () => chips()[0].textContent;
    expect(said()).toContain("当前无法在这个会话发送新消息");
    transport.handlers.conversation = (id) => direct(id, ANN, { lastSeq: 3, canSend: { ok: true } });
    await act(async () => transport.socket.emit({ type: "conversation", id: D1 }));
    await flush();
    expect(said()).toContain("现在可以发了，点重试");
  });

  it("a network failure of the upload: retry uploads again; × removes it", async () => {
    const li = await failWith(apiError(0, "network_error"));
    expect(within(li).getByText("等网络恢复后自动上传")).toBeTruthy();
    fireEvent.click(within(li).getByRole("button", { name: "重试 a.txt" }));
    await flush();
    expect(uploads.uploadAttachment).toHaveBeenCalledTimes(2);
    expect(chipName(0)).toBe("文件 a.txt，5 B，上传中 0%");
    await act(async () => uploads.fail(1, apiError(0, "network_error")));
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "移除 a.txt" }));
    await flush();
    expect(chips()).toHaveLength(0);
  });

  it("upload ok but send failed: 重试 sends again with the same clientTxn and does not upload again", async () => {
    const answer = ATT(1, { name: "a.txt", size: 5 });
    const sendMessage = vi.fn().mockRejectedValueOnce(apiError(502, "unknown")).mockResolvedValueOnce({ message: wire(D1, 4, ME_ID, "", { kind: "file", attachment: answer }), duplicate: false });
    await openApp({ api: { sendMessage } });
    await openChat("小安");
    await pickFiles([fakeFile("a.txt", 5)]);
    await act(async () => uploads.finish(0, answer));
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await flush();
    const li = mine()[0];
    expect(within(li).getByText(/没发出去/)).toBeTruthy();
    expect(within(li).queryByRole("button", { name: "取消" })).toBeNull();
    fireEvent.click(within(li).getByRole("button", { name: /重试/ }));
    await flush();
    expect(uploads.uploadAttachment).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(sendMessage.mock.calls.map((c) => c[1])).toEqual([
      { clientTxn: "tx-1", attachmentId: answer.id },
      { clientTxn: "tx-1", attachmentId: answer.id },
    ]);
    expect(mine()[0].querySelector(".file-card")).toBeTruthy();
    expect(within(mine()[0]).getByText("已发送")).toBeTruthy();
  });
});

describe("showing attachments", () => {
  it("an inline attachment is only its picture: the same-origin URL, lazy, its file name as the accessible name, no caption, a button that opens the viewer", async () => {
    await openApp();
    await openChat("小安");
    const figure = timeline().querySelector("figure.attachment-image");
    const img = figure.querySelector("img");
    expect(img.getAttribute("src")).toBe(`/api/attachments/${IMG_ID}`);
    expect(img.getAttribute("loading")).toBe("lazy");
    expect(img.getAttribute("alt")).toBe("咖啡馆.png");
    expect(figure.querySelector("figcaption")).toBeNull();
    expect(figure.textContent).toBe("");
    expect(figure.querySelector("a")).toBeNull();
    const open = within(figure).getByRole("button", { name: "咖啡馆.png" });
    expect(open.getAttribute("aria-haspopup")).toBe("dialog");
    expect(within(img.closest("li")).getByText("看看这个", { selector: ".bubble" })).toBeTruthy();
  });

  it("a picture is drawn in its own shape: the box is reserved from its natural size once it is known, and a panorama is cut to 2.5:1", async () => {
    await openApp();
    await openChat("小安");
    const figure = () => timeline().querySelector("figure.attachment-image");
    const img = figure().querySelector("img");
    // Before it is known: the placeholder (no size set).
    expect(figure().style.width).toBe("");
    expect(figure().dataset.sized).toBeUndefined();
    Object.defineProperty(img, "naturalWidth", { configurable: true, value: 3000 });
    Object.defineProperty(img, "naturalHeight", { configurable: true, value: 4000 });
    fireEvent.load(img);
    expect(figure().style.width).toBe("240px");
    expect(figure().querySelector("button").style.aspectRatio).toBe("240 / 320");
    expect(figure().dataset.sized).toBe("");
    Object.defineProperty(img, "naturalWidth", { configurable: true, value: 8000 });
    Object.defineProperty(img, "naturalHeight", { configurable: true, value: 1000 });
    fireEvent.load(img);
    expect(figure().style.width).toBe("280px");
    expect(figure().querySelector("button").style.aspectRatio).toBe("280 / 112");
  });

  describe("a picture that grows when it has loaded", () => {
    const measured = (list) => {
      let top = 0;
      Object.defineProperty(list, "scrollHeight", { configurable: true, get: () => 1000 });
      Object.defineProperty(list, "clientHeight", { configurable: true, get: () => 400 });
      Object.defineProperty(list, "scrollTop", { configurable: true, get: () => top, set: (v) => (top = v) });
      return { get top() { return top; }, set top(v) { top = v; } };
    };
    const loadIt = (img, w, h) => {
      Object.defineProperty(img, "naturalWidth", { configurable: true, value: w });
      Object.defineProperty(img, "naturalHeight", { configurable: true, value: h });
      fireEvent.load(img);
    };

    it("a chat at its newest message stays there (the list is taken to its end after the growth)", async () => {
      await openApp();
      await openChat("小安");
      const list = timeline();
      const scroll = measured(list);
      loadIt(list.querySelector("figure.attachment-image img"), 3000, 4000);
      expect(scroll.top).toBe(1000);
    });

    it("a chat scrolled up does not jump", async () => {
      await openApp();
      await openChat("小安");
      const list = timeline();
      const scroll = measured(list);
      scroll.top = 900;
      fireEvent.scroll(list);
      scroll.top = 100;
      fireEvent.scroll(list);
      loadIt(list.querySelector("figure.attachment-image img"), 3000, 4000);
      expect(scroll.top).toBe(100);
    });
  });

  describe.each([
    ["the picture of a message", D1, wire(D1, 3, ANN, "看看这个", { kind: "file", attachment: { id: IMG_ID, name: "咖啡馆.png", size: 245760, inline: true } })],
    ["a picture of an album", D1, album(D1, 3, ANN, [ATT(1, { name: "别的.png", inline: true }), { ...ATT(2, { inline: true }), id: IMG_ID, name: "咖啡馆.png" }], "看看这个")],
  ])("%s that does not load", (_what, chat, message) => {
    afterEach(() => vi.unstubAllGlobals());
    const url = `/api/attachments/${IMG_ID}`;
    const li = () => timeline().querySelector("li[data-msg='m3']");
    const picture = () => li().querySelector(`img[src="${url}"]`);
    const again = () => within(li()).queryByRole("button", { name: "咖啡馆.png：图片没加载出来，点一下重试" });
    /** The chat open with the picture failed; `there`: what the service says of the file when it is asked (null: no answer). */
    const failed = async (there) => {
      const asked = vi.fn(async (_path, init) => {
        if (init?.method !== "HEAD" || there === null) throw new TypeError("Failed to fetch");
        return new Response(null, { status: there });
      });
      vi.stubGlobal("fetch", asked);
      const env = await openApp({ sync: () => syncOf([direct(chat, ANN, { lastSeq: 3, readSeq: 3 })], [...range(chat, 1, 2), message]) });
      await openChat("小安");
      fireEvent.error(picture());
      await flush();
      return { ...env, asked };
    };

    it.each([
      ["nobody answers", null],
      ["the service has it after all", 200],
      ["the service is in trouble", 503],
    ])("%s: it says so and offers another try, which draws the picture again", async (_how, there) => {
      const { asked } = await failed(there);
      expect(asked).toHaveBeenCalledWith(url, expect.objectContaining({ method: "HEAD" }));
      expect(picture()).toBeNull();
      expect(li().textContent).not.toContain("文件不可用");
      fireEvent.click(again());
      expect(picture()).not.toBeNull();
      expect(again()).toBeNull();
    });

    it("an answer about an earlier try that comes after 重试 says nothing of the later one", async () => {
      const { asked } = await failed(200);
      let late;
      asked.mockImplementationOnce(() => new Promise((resolve) => (late = resolve)));
      fireEvent.click(again());
      fireEvent.error(picture()); // (this try's answer is slow …)
      await flush();
      fireEvent.click(again()); // (… 重试 is pressed meanwhile, and the service has the file)
      fireEvent.error(picture());
      await flush();
      late(new Response(null, { status: 404 }));
      await flush();
      expect(li().textContent).not.toContain("文件不可用");
      fireEvent.click(again());
      expect(picture()).not.toBeNull();
    });

    it("it is asked for again by itself when the connection is back", async () => {
      const { transport, timers } = await failed(null);
      expect(again()).not.toBeNull();
      act(() => transport.socket.drop(1006));
      await flush();
      expect(picture()).toBeNull();
      await act(async () => timers.advance(60_000));
      await flush();
      expect(picture()).not.toBeNull();
    });

    it("the service says it is gone: 文件不可用, with its name, and nothing to press; a new connection changes nothing", async () => {
      const { transport, timers } = await failed(404);
      expect(within(li()).getByText("文件不可用")).toBeTruthy();
      expect(within(li()).getByText("咖啡馆.png")).toBeTruthy();
      expect(again()).toBeNull();
      act(() => transport.socket.drop(1006));
      await act(async () => timers.advance(60_000));
      await flush();
      expect(within(li()).getByText("文件不可用")).toBeTruthy();
    });
  });

  it("a file is a card with its name as text, a human size and a download link; no markup from the name", async () => {
    await openApp();
    await openChat("周末小组");
    const card = [...timeline().querySelectorAll(".file-card")].find((c) => c.textContent.includes("1.5 KB"));
    expect(card.querySelector("strong").textContent).toBe(EVIL);
    expect(card.querySelector("img")).toBeNull();
    expect(timeline().querySelector("img[src=x]")).toBeNull();
    expect(card.querySelector(".file-card-meta").textContent).toBe("1.5 KB");
    // The whole card is the one link that downloads; the button in it is its look, not a second tab stop.
    expect(card.tagName).toBe("A");
    expect(card.getAttribute("href")).toBe(`/api/attachments/${FILE_ID}`);
    expect(card.getAttribute("download")).toBe(EVIL);
    expect(card.getAttribute("aria-label")).toBe(`下载 ${EVIL}，1.5 KB`);
    expect(card.querySelectorAll("a, button, [tabindex]")).toHaveLength(0);
    const look = card.querySelector(".btn.btn-ghost.btn-sm");
    expect(look.textContent).toContain("下载");
    expect(look.getAttribute("aria-hidden")).toBe("true");
    expect(card.classList.contains("text-link")).toBe(false);
  });

  describe("a reply's citation of one file of an album opens that file (design 2026-12-01 §7.1)", () => {
    const PNG = "00000000-0000-4000-8000-00000000a001";
    const PDF = "00000000-0000-4000-8000-00000000a002";
    const fileCite = (at, attachmentId) => ({ at, kind: "f", ref: { conversationId: A1, seq: 2, ...(attachmentId ? { attachmentId } : {}) } });
    const REPLY = "图在这，PDF 在这，另一个在这，旧的在这。";
    const agentSync = () =>
      syncOf(
        [agentConv(A1, AG1, { lastSeq: 3, readSeq: 3 })],
        [
          wire(A1, 1, AG1, "你好"),
          album(A1, 2, ME_ID, [{ id: PNG, name: "封面.png", size: 10, inline: true, mime: "image/png" }, { id: PDF, name: "合同.pdf", size: 20, inline: false, mime: "application/pdf" }], "看看"),
          wire(A1, 3, AG1, REPLY, { lookups: { search: 1 }, cites: [fileCite(3, PNG), fileCite(9, PDF), fileCite(15, "00000000-0000-4000-8000-00000000a0ff"), fileCite(21)] }),
        ],
        [...PRINCIPALS, { ...agentPrincipal(), ownerId: ME_ID }],
      );
    const openAgent = async () => {
      const record = agentOf(AG1, { model: null });
      await openApp({ sync: agentSync, handlers: { agents: () => ({ agents: [record] }), agent: () => record, run: () => ({ run: null }), groupRuns: () => ({ runs: [] }), models: () => MODELS } });
      await openChat("小助手");
    };
    const citeLinks = () => [...timeline().querySelectorAll("li[data-msg='m3'] sup.cite button")];
    const albumLi = () => timeline().querySelector("li[data-msg='m2']");

    it("a picture: the viewer opens at it", async () => {
      await openAgent();
      fireEvent.click(citeLinks()[0]);
      await flush();
      expect(document.querySelector(".viewer .viewer-img")?.getAttribute("alt")).toBe("封面.png");
      expect(albumLi().classList.contains("flash")).toBe(true);
    });

    it("another file: its card is scrolled into view and marked for a moment; nothing else is marked", async () => {
      const scrolled = [];
      Element.prototype.scrollIntoView = function () {
        scrolled.push(this);
      };
      await openAgent();
      fireEvent.click(citeLinks()[1]);
      await flush();
      const card = albumLi().querySelector(".album-files > li");
      expect(card.hasAttribute("data-cited")).toBe(true);
      expect(scrolled.at(-1)).toBe(card);
      expect(document.querySelector(".viewer")).toBeNull();
      expect(timeline().querySelectorAll("[data-cited]")).toHaveLength(1);
      await act(async () => vi.advanceTimersByTimeAsync(2000));
      expect(card.hasAttribute("data-cited")).toBe(false);
    });

    it("a file no longer in the message, or an old citation without a file: the message, as before", async () => {
      await openAgent();
      for (const link of [citeLinks()[2], citeLinks()[3]]) {
        fireEvent.click(link);
        await flush();
        expect(albumLi().classList.contains("flash")).toBe(true);
        expect(document.querySelector(".viewer")).toBeNull();
        expect(timeline().querySelectorAll("[data-cited]")).toHaveLength(0);
      }
    });

    it("a file's card marked, then a citation of the message alone before the moment is over: the card is no longer marked", async () => {
      await openAgent();
      fireEvent.click(citeLinks()[1]);
      await flush();
      expect(timeline().querySelectorAll("[data-cited]")).toHaveLength(1);
      fireEvent.click(citeLinks()[3]);
      await flush();
      expect(timeline().querySelectorAll("[data-cited]")).toHaveLength(0);
    });
  });

  it("a pushed image message from the other side is shown as an image", async () => {
    const { transport } = await openApp();
    await openChat("小安");
    await act(async () => transport.socket.emit({ type: "message", message: wire(D1, 4, ANN, "", { kind: "file", attachment: { id: "00000000-0000-4000-8000-00000000e003", name: "新图.jpg", size: 9, inline: true } }) }));
    await flush();
    const imgs = [...timeline().querySelectorAll("figure.attachment-image img")].map((i) => i.getAttribute("src"));
    expect(imgs).toContain("/api/attachments/00000000-0000-4000-8000-00000000e003");
  });
});
