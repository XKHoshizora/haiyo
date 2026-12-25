// @vitest-environment jsdom
// Pictures in chat, the wait, over the real data layer with the fake transport: while my Agent's reply draws (`activity` image) its
// waiting box shows in the bubble — after a second of drawing, the drawing's loader started in it, its stage line under it —; once the
// run says the picture is made (`picture`) the box stays until the reply lands in it, and the picture develops in the same loader; a
// drawing that ends without one (the run's push says no tool runs) tells the loader it failed and the box STAYS, the failed card (the
// owner's decision of 2026-12-08), carried on by the stored reply (`pictureFailed`) — after a reload too, without the note's 创作失败
// said twice; a quick refusal never shows a box, and a picture of history is simply there. (The loader and the status line are the
// stand-ins of tests/hoshizora-fake.js — what they are told is read here; the real ones: tests/hoshizora-components.test.jsx.)
import "./markdown-ready.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, screen } from "@testing-library/react";
import { A1, AG1, ME_ID, MODELS, PRINCIPALS, agentConv, agentOf, agentPrincipal, apiError, deferred, notice, runOf, syncOf, wire } from "./fixtures.js";
import { click, elapse, flush, goChats, goContacts, installBrowser, openApp, push, toastText } from "./harness.jsx";
import { activityLine, forgetRevealed } from "../src/pages/AgentChatBits.jsx";
import * as M from "../src/data/model.js";
import { loaders } from "./hoshizora-fake.js";

/** One run id per test: a reply's record (its clock, its box) is kept by run id for the page's life, and a run id is never used twice. */
let runs = 0;
let R1 = null;
const still = (n) => ({ id: `00000000-0000-4000-8000-0000000d000${n}`, name: "图片.webp", size: 900, inline: true, mime: "image/webp" });
const BASE = [wire(A1, 1, AG1, "你好，我是小助手"), wire(A1, 2, ME_ID, "画一只淋雨的橘猫")];

beforeEach(() => {
  installBrowser();
  runs += 1;
  R1 = `00000000-0000-4000-8000-0000000e00${String(runs).padStart(2, "0")}`;
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  forgetRevealed(R1);
});

/** The models answer of a site that draws pictures of `width` × `height` (`pictureSize`, the site's). */
const drawing = (width, height) => ({ ...MODELS, picturesAvailable: true, picturePoints: "6", pictureModel: "画图模型", pictureVendor: "OpenAI", pictureSize: { width, height } });

async function openChat(messages = BASE, models = MODELS, { run = null, activity, api = {}, reasoning = "none" } = {}) {
  const lastSeq = messages.reduce((max, m) => Math.max(max, m.seq), 0);
  const record = agentOf(AG1, { model: { source: "site", id: "free-1" }, reasoning });
  const app = await openApp({
    sync: () => syncOf([agentConv(A1, AG1, { lastSeq, readSeq: lastSeq })], messages, [...PRINCIPALS, agentPrincipal()]),
    handlers: { agents: () => ({ agents: [record] }), agent: () => record, run: () => ({ run, ...(activity ? { activity } : {}) }), models: () => models },
    api: { listProviders: vi.fn(async () => ({ providers: [] })), ...api },
  });
  await click(screen.getByText("小助手", { selector: ".list-col .row-name" }));
  return app;
}

const list = () => document.querySelector("ol.messages");
const bubble = () => list().querySelector("li.streaming");
const box = () => list().querySelector(".picture-wait");
/** The line under the box: its words (as read), and how long it has drawn after them (`12 秒`). */
const stage = () => list().querySelector(".picture-stage .sr-only")?.textContent ?? null;
const drawnFor = () => list().querySelector(".picture-stage .typing-after")?.textContent ?? null;
/** What a loader was told, by kind (`resolve`'s picture as its element). */
const told = (loader) => loader.calls.map(([kind]) => kind);
const stored = (seq) => list().querySelector(`li[data-msg="m${seq}"]`);
const runPush = (transport, fields = {}) => push(transport, { type: "run", conversationId: A1, run: runOf(R1, "running"), ...fields });

describe("while a picture is drawn", () => {
  it("a snapshot that already holds the acknowledgement leaves a buffered drawing in progress", () => {
    const ack = wire(A1, 3, AG1, "a", { ack: true });
    const held = M.applySync(M.initial(), syncOf([agentConv(A1, AG1, { lastSeq: 3 })], [...BASE, ack], [...PRINCIPALS, agentPrincipal()]));
    const running = M.applyRun(held, A1, runOf(R1, "running"), { since: 2, activity: "image" });
    expect(Boolean(running.runs[A1].posted)).toBe(false);
  });

  it.each(["live", "reconnected", "refreshed", "quiet"])("a reply that acknowledges, draws and thinks for a long time never shows a failed card while %s", async (way) => {
    const models = { ...MODELS, siteModels: [{ ...MODELS.siteModels[0], reasoning: ["max"] }] };
    const { transport, layer } = await openChat(BASE, models, { reasoning: "max" });
    const delta = (fields) => push(transport, { type: "delta", conversationId: A1, runId: R1, ...fields });
    // The order on the owner's socket (service tests/image-tool.test.ts). An acknowledgement replaces the draft,
    // never the reply in progress. The same bubble survives the message and the entire second round of thinking.
    await runPush(transport, { run: runOf(R1, "queued") });
    await runPush(transport);
    await delta({ text: "a" });
    const before = bubble();
    const ack = wire(A1, 3, AG1, "a", { ack: true });
    await push(transport, { type: "message", message: ack });
    expect(bubble() === before).toBe(true);
    await runPush(transport, { activity: "image" });
    await elapse(24_000);
    await runPush(transport, { activity: "image", progress: 0.5 });
    expect(stage() !== null).toBe(true);
    // A retry of the draft only drops its deltas. A run read knows nothing of live activity. A reconnect
    // deliberately forgets it, then reads the same running run again. None says the tool failed.
    const read = vi.fn(() => ({ run: runOf(R1, "running") }));
    transport.handlers.run = read;
    if (way === "reconnected") {
      transport.handlers.sync = () => syncOf([agentConv(A1, AG1, { lastSeq: 3, readSeq: 3 })], [...BASE, ack], [...PRINCIPALS, agentPrincipal()]);
      await act(() => layer.pause());
      await act(() => layer.resume());
      await flush();
      expect(transport.sockets.length).toBe(2);
      expect(read.mock.calls.length).toBe(1);
    } else if (way === "refreshed") {
      const held = transport.handlers.agent();
      transport.handlers.agent = () => ({ ...held, modelUsable: !held.modelUsable });
      await push(transport, { type: "agent", id: AG1 });
      await flush();
      expect(read.mock.calls.length).toBe(1);
      expect(stage() !== null).toBe(true);
    } else if (way === "quiet") {
      await delta({ reset: true });
      expect(stage() !== null).toBe(true);
      await runPush(transport);
      await runPush(transport, { activity: null });
    }
    expect(box().hasAttribute("data-failed")).toBe(false);
    await elapse(24_700);
    await runPush(transport, { activity: "picture" });
    await delta({ reasoning: "c" });
    await elapse(34_300);
    expect(box().hasAttribute("data-failed")).toBe(false);
    expect(told(loaders[0]).includes("fail")).toBe(false);
    await delta({ text: "b" });
    await elapse(1000);
    const message = wire(A1, 4, AG1, "b", { attachment: still(4) });
    await push(transport, { type: "message", message });
    await push(transport, { type: "message", message });
    await runPush(transport, { run: runOf(R1, "done") });
    expect(stored(4).querySelector("figure.attachment-image") !== null).toBe(true);
    expect(loaders.some((loader) => told(loader).includes("fail"))).toBe(false);
  });

  it("the box shows after a second of drawing with its stage line, says when it takes longer, stays failed when the drawing ends without `picture`, and a picture that lands anyway takes its place and develops in a loader of its own", async () => {
    const { transport } = await openChat();
    await runPush(transport);
    await runPush(transport, { activity: "image" });
    // The first second: the bubble's own line, no box yet.
    expect(box()).toBeNull();
    expect(bubble().querySelector(".bubble").textContent.trim()).toBe("正在画图…");
    await elapse(1000);
    expect(box()).not.toBeNull();
    // One loader for the drawing, started as the box shows, its card in the box.
    expect(loaders).toHaveLength(1);
    const [drawing] = loaders;
    expect(told(drawing)).toEqual(["start"]);
    expect(box().querySelector(".picture-frame .picture-loader").contains(drawing.root)).toBe(true);
    // No header (the line under it says its stage); its progress pill only when the vendor reports (below); no regenerate after a
    // picture. My own Agent's card is made with 重新生成 (the owner's), which shows only once its reply is stored (below).
    expect(drawing.options).toMatchObject({ showHeader: false, showPill: true, failStyle: "glyph" });
    expect(typeof drawing.options.onRetry).toBe("function");
    expect(drawing.options.onRegenerate).toBeUndefined();
    // Its words: the component's own Chinese (the page's language), but for the page's 创作失败 and its name 图片; it announces nothing.
    expect(drawing.options.labels).toEqual({ failed: "创作失败" });
    expect(drawing.options).toMatchObject({ alt: "图片", announce: false });
    // A square at a picture's size, above the bubble — where the stored reply has its picture; the loader takes the box's shape.
    expect(box().style.width).toBe("280px");
    expect(box().querySelector(".picture-frame").style.aspectRatio).toBe("280 / 280");
    expect(box().querySelector(".picture-loader").style.getPropertyValue("--ail-aspect")).toBe("280 / 280");
    expect(box().compareDocumentPosition(bubble().querySelector(".msg-foot")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The box is hidden from assistive technology as it always was; the line under it says the drawing's stage.
    expect(box().querySelector(".picture-loader").getAttribute("aria-hidden")).toBe("true");
    expect(stage()).toBe("正在画图… 一般十几秒到半分钟");
    // Its letters rise in turn (`wave`: the words alone, no icon — the black card above says work goes on); how long it has drawn after
    // them, the page's own count (from when the page first saw it draw), not the component's.
    const line = list().querySelector(".picture-stage .ati-root");
    expect([line.dataset.variant, line.dataset.icon]).toEqual(["wave", undefined]);
    expect(drawnFor()).toBe(" 1 秒");
    // The box and its line are the one sign of the wait (round 5, the owner): no typing bubble under them; 停止生成 stays.
    expect(bubble().querySelector(".bubble")).toBeNull();
    expect(bubble().querySelector(".msg-foot").textContent).toContain("停止生成");
    await elapse(29_000);
    expect(stage()).toBe("比平时久一点，还在画");
    expect(drawnFor()).toBe(" 30 秒");
    await elapse(35_000);
    expect(drawnFor()).toBe(" 1 分 05 秒");
    expect(list().querySelector(".picture-stage .ati-root").dataset.label).toBe("比平时久一点，还在画");
    // The tool said it ended without a picture. The loader is told it failed (its dots fall back, 创作失败)
    // and the box stays — the failed card, read in place by its own name.
    await runPush(transport, { activity: "picture_failed" });
    expect(stage()).toBeNull();
    expect(told(drawing)).toEqual(["start", "fail"]);
    expect(bubble().querySelector(".bubble").textContent.trim()).toBe("正在回复…");
    await elapse(60_000);
    expect(box()).not.toBeNull();
    expect(box().hasAttribute("data-failed")).toBe(true);
    expect(box().querySelector(".picture-loader").getAttribute("aria-hidden")).toBeNull();
    expect(box().style.width).toBe("280px");
    expect(drawing.destroyed).toBe(false);
    // The reply lands with its picture anyway: it takes the box's place and shape until it is decoded, a loader of its own over it (the
    // failed one is never handed on to a picture), then develops in it — and when that is done, the picture itself is there.
    await push(transport, { type: "message", message: wire(A1, 3, AG1, "画好了，一只淋雨的橘猫。", { attachment: still(1) }) });
    expect(bubble()).toBeNull();
    expect(drawing.destroyed).toBe(true);
    const figure = stored(3).querySelector("figure.attachment-image");
    expect(figure.getAttribute("data-arrival")).not.toBeNull();
    expect(loaders).toHaveLength(2);
    const arrival = loaders[1];
    expect(figure.querySelector(".picture-loader").contains(arrival.root)).toBe(true);
    await flush();
    expect(figure.getAttribute("data-arrival")).toBe("revealing");
    expect(arrival.calls).toEqual([["start"], ["resolve", figure.querySelector("img")]]);
    await act(() => arrival.finish());
    expect(figure.hasAttribute("data-arrival")).toBe(false);
    expect(figure.querySelector(".picture-loader")).toBeNull();
    expect(arrival.destroyed).toBe(true);
  });

  it("a picture made (the run says `picture`): the box stays, breathing, through the Agent's words and any other tool — no stage line — and the picture lands in it", async () => {
    const { transport } = await openChat();
    await runPush(transport);
    await runPush(transport, { activity: "image" });
    await elapse(12_000);
    expect(stage()).toBe("正在画图… 一般十几秒到半分钟");
    // The picture is stored, the reply not posted yet: no collapse, no fade.
    await runPush(transport, { activity: "picture" });
    expect(box()).not.toBeNull();
    expect(box().hasAttribute("data-failed")).toBe(false);
    expect(told(loaders[0])).toEqual(["start"]);
    expect(stage()).toBeNull();
    expect(bubble().querySelector(".bubble").textContent.trim()).toBe("正在回复…");
    await push(transport, { type: "delta", conversationId: A1, runId: R1, text: "画好了，一只淋雨的橘猫。" });
    await elapse(3000);
    // Another tool after it, and its end: the box keeps its place.
    await runPush(transport, { activity: "search" });
    await runPush(transport, { activity: null });
    await elapse(1200);
    expect(box()).not.toBeNull();
    expect(box().hasAttribute("data-failed")).toBe(false);
    expect(told(loaders[0])).toEqual(["start"]);
    // The reply lands: the picture takes the box's place, as the box gives way in the same moment — the same loader, its card moved
    // with its cloud from the bubble to the stored reply — and develops in it.
    const [drawing] = loaders;
    await push(transport, { type: "message", message: wire(A1, 3, AG1, "画好了，一只淋雨的橘猫。", { attachment: still(3) }) });
    expect(box()).toBeNull();
    const figure = stored(3).querySelector("figure.attachment-image");
    expect(figure.getAttribute("data-arrival")).not.toBeNull();
    expect(loaders).toHaveLength(1);
    expect(drawing.destroyed).toBe(false);
    expect(figure.querySelector(".picture-loader").contains(drawing.root)).toBe(true);
    await flush();
    expect(figure.getAttribute("data-arrival")).toBe("revealing");
    expect(drawing.calls).toEqual([["start"], ["resolve", figure.querySelector("img")]]);
    // Until it has developed, nothing else: then the picture as any other, and the loader gone.
    await elapse(5000);
    expect(figure.getAttribute("data-arrival")).toBe("revealing");
    await act(() => drawing.finish());
    expect(figure.hasAttribute("data-arrival")).toBe(false);
    expect(drawing.destroyed).toBe(true);
    expect(list().querySelector(".ail")).toBeNull();
  });

  it("`picture` is a kind the page knows, and says nothing of its own in a bubble's line (a group's row reads 正在回复… as before)", () => {
    expect(activityLine("picture")).toBeNull();
    let m = M.applySync(M.initial(), syncOf([agentConv(A1, AG1, { lastSeq: 2, readSeq: 2 })], BASE, [...PRINCIPALS, agentPrincipal()]));
    m = M.applyRun(m, A1, runOf(R1, "running"), { activity: "picture" });
    expect(m.runs[A1].activity).toBe("picture");
  });

  it("words written before the drawing stay in their bubble while the box draws (round 5): no 正在画图… line under them, and no dots", async () => {
    const { transport } = await openChat();
    await runPush(transport);
    await push(transport, { type: "delta", conversationId: A1, runId: R1, text: "好的，我来画一下。" });
    await elapse(2000);
    await runPush(transport, { activity: "image" });
    await elapse(1000);
    expect(box()).not.toBeNull();
    expect(stage()).toBe("正在画图… 一般十几秒到半分钟");
    expect(bubble().querySelector(".bubble").textContent.trim()).toBe("好的，我来画一下。");
    expect(bubble().querySelectorAll(".bubble .dots")).toHaveLength(0);
    // Made: the Agent writes on — what follows is said in the bubble again.
    await runPush(transport, { activity: "picture" });
    expect(stage()).toBeNull();
    expect(bubble().querySelector(".bubble").textContent).toContain("好的，我来画一下。");
  });

  it("a drawing refused within the first second never shows a box", async () => {
    const { transport } = await openChat();
    await runPush(transport);
    await runPush(transport, { activity: "image" });
    await elapse(400);
    await runPush(transport, { activity: null });
    await elapse(5000);
    expect(box()).toBeNull();
    expect(stage()).toBeNull();
    expect(loaders).toHaveLength(0);
    await push(transport, { type: "message", message: wire(A1, 3, AG1, "今天的额度不够了。", { pictureNote: { status: "vault" } }) });
    expect(list().querySelector("[data-arrival]")).toBeNull();
  });

  it("a picture not made: the failed card stays over the Agent's words, and the stored reply carries it on — the same card, in the same box; why (the owner's note) under the reply", async () => {
    const { transport } = await openChat();
    await runPush(transport);
    await runPush(transport, { activity: "image" });
    await elapse(8000);
    await runPush(transport, { activity: "picture_failed" });
    const [drawing] = loaders;
    // The Agent writes its words under the failed card.
    await push(transport, { type: "delta", conversationId: A1, runId: R1, text: "这张图创作失败。" });
    await elapse(2000);
    expect(box().hasAttribute("data-failed")).toBe(true);
    expect(box().compareDocumentPosition(bubble().querySelector(".bubble")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(bubble().querySelector(".bubble").textContent).toContain("这张图创作失败。");
    // Stored (the service sends `pictureFailed` to every reader, the note to the owner): the card in its place, handed on — the same
    // loader, still failed, nothing played again — above the words; the reason's line under them; and now its 重新生成 may be pressed.
    await push(transport, { type: "message", message: wire(A1, 3, AG1, "这张图创作失败。", { pictureNote: { status: "unavailable" }, pictureFailed: true, pictureFor: 2 }) });
    expect(bubble()).toBeNull();
    const card = stored(3).querySelector("figure.picture-wait");
    expect(card.hasAttribute("data-failed")).toBe(true);
    expect(card.style.width).toBe("280px");
    expect(card.querySelector(".picture-loader").contains(drawing.root)).toBe(true);
    expect(loaders).toHaveLength(1);
    expect(told(drawing)).toEqual(["start", "fail"]);
    expect(drawing.destroyed).toBe(false);
    expect(card.compareDocumentPosition(stored(3).querySelector(".bubble")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(stored(3).querySelector(".msg-picture-note").textContent).toBe("画图暂时不可用");
    expect(card.querySelector(".picture-loader").hasAttribute("inert")).toBe(false);
  });

  it("a stored reply whose picture did not come shows the failed card after a reload, started and failed at once; 创作失败 is not said again under it", async () => {
    await openChat([...BASE, wire(A1, 3, AG1, "这张图创作失败，换个说法再让我画吧。", { pictureNote: { status: "not_made" }, pictureFailed: true })]);
    const card = stored(3).querySelector("figure.picture-wait");
    expect(card).not.toBeNull();
    expect(card.querySelector(".picture-loader").getAttribute("aria-hidden")).toBeNull();
    // The waiting box's size (no picture's own shape to take), the card a loader told to fail as it was made.
    expect(card.style.width).toBe("280px");
    expect(card.querySelector(".picture-frame").style.aspectRatio).toBe("280 / 280");
    expect(loaders.map(told)).toEqual([["start", "fail"]]);
    expect(stored(3).querySelector(".msg-picture-note")).toBeNull();
    expect(stored(3).querySelector(".bubble").textContent).toContain("换个说法再让我画吧");
  });

  it("画图暂时不可用 keeps its line under the reply, with the failed card above; a held-back description or a shortage of points has its line and no card", async () => {
    await openChat([
      ...BASE,
      wire(A1, 3, AG1, "画图用不了。", { pictureNote: { status: "unavailable" }, pictureFailed: true }),
      wire(A1, 4, ME_ID, "那画个别的"),
      wire(A1, 5, AG1, "这个画不了。", { pictureNote: { status: "vault" } }),
    ]);
    expect(stored(3).querySelector("figure.picture-wait[data-failed]")).not.toBeNull();
    expect(stored(3).querySelector(".msg-picture-note").textContent).toBe("画图暂时不可用");
    expect(stored(5).querySelector("figure.picture-wait")).toBeNull();
    expect(stored(5).querySelector(".msg-picture-note").textContent).toBe("没发出：含锁起来的笔记");
  });

  it("the stored reply is announced once with its failed card: 图片创作失败 first, then its words", async () => {
    const { transport } = await openChat();
    await runPush(transport);
    await runPush(transport, { activity: "image" });
    await elapse(3000);
    await runPush(transport, { activity: null });
    await push(transport, { type: "message", message: wire(A1, 3, AG1, "这张图创作失败。", { pictureNote: { status: "not_made" }, pictureFailed: true, pictureFor: 2 }) });
    const live = [...document.querySelectorAll('[aria-live="polite"]')].map((n) => n.textContent).filter((t) => t.includes("创作失败"));
    expect(live).toEqual(["小助手：图片创作失败。这张图创作失败。"]);
  });

  it("a bubble made again after the drawing ended while the chat was not shown shows the failed card from the start", async () => {
    const { transport } = await openChat();
    await runPush(transport);
    await runPush(transport, { activity: "image" });
    await elapse(5000);
    expect(box()).not.toBeNull();
    await goContacts();
    await runPush(transport, { activity: "picture_failed" });
    // (Leaving the chat let go of the drawing's loader: nothing kept it.)
    expect(loaders[0].destroyed).toBe(true);
    await goChats();
    await click(screen.getByText("小助手", { selector: ".list-col .row-name" }));
    expect(bubble()).not.toBeNull();
    expect(box().hasAttribute("data-failed")).toBe(true);
    expect(loaders).toHaveLength(2);
    expect(told(loaders[1])).toEqual(["start", "fail"]);
  });

  it("the box takes the site's picture size from its first frame — each of the three — and the picture that lands in it moves nothing", async () => {
    // (The picture decoded at the size it was asked for: jsdom decodes nothing, so its natural size is given.)
    let natural = { width: 1024, height: 1024 };
    vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockImplementation(() => natural.width);
    vi.spyOn(HTMLImageElement.prototype, "naturalHeight", "get").mockImplementation(() => natural.height);
    const shapes = [
      [1024, 1024, "280px", "280 / 280"],
      [1536, 1024, "280px", "280 / 187"],
      [1024, 1536, "213px", "213 / 320"],
    ];
    for (const [n, [width, height, boxWidth, aspect]] of shapes.entries()) {
      natural = { width, height };
      const { transport } = await openChat(BASE, drawing(width, height));
      R1 = `00000000-0000-4000-8000-0000000e09${n}0`;
      await runPush(transport);
      await runPush(transport, { activity: "image" });
      await elapse(1000);
      expect([box().style.width, box().querySelector(".picture-frame").style.aspectRatio]).toEqual([boxWidth, aspect]);
      expect(box().querySelector(".picture-loader").style.getPropertyValue("--ail-aspect")).toBe(aspect);
      await runPush(transport, { activity: "picture" });
      // (Watched long enough for the picture to develop in it.)
      await elapse(2000);
      await push(transport, { type: "message", message: wire(A1, 3, AG1, "画好了。", { attachment: still(5) }) });
      const figure = stored(3).querySelector("figure.attachment-image");
      // Waiting for its decoding, developing, and settled: the same box all along.
      expect([figure.style.width, figure.querySelector(".image-open").style.aspectRatio]).toEqual([boxWidth, aspect]);
      await flush();
      expect(figure.getAttribute("data-arrival")).toBe("revealing");
      expect([figure.style.width, figure.querySelector(".image-open").style.aspectRatio]).toEqual([boxWidth, aspect]);
      await act(() => loaders.at(-1).finish());
      expect(figure.hasAttribute("data-arrival")).toBe(false);
      expect([figure.style.width, figure.querySelector(".image-open").style.aspectRatio]).toEqual([boxWidth, aspect]);
      cleanup();
      forgetRevealed(R1);
    }
  });

  it("a site that does not say its picture size (an older service): today's square box, and a picture of another shape takes its own", async () => {
    vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockImplementation(() => 1536);
    vi.spyOn(HTMLImageElement.prototype, "naturalHeight", "get").mockImplementation(() => 1024);
    const { transport } = await openChat();
    await runPush(transport);
    await runPush(transport, { activity: "image" });
    await elapse(1000);
    expect(box().querySelector(".picture-frame").style.aspectRatio).toBe("280 / 280");
    await runPush(transport, { activity: "picture" });
    await elapse(2000);
    await push(transport, { type: "message", message: wire(A1, 3, AG1, "画好了。", { attachment: still(6) }) });
    await flush();
    expect(stored(3).querySelector(".image-open").style.aspectRatio).toBe("280 / 187");
  });

  it("how far the vendor says the picture is: the loader's pill is told only then — rising, a late or lower value ignored; never otherwise", async () => {
    const { transport } = await openChat();
    await runPush(transport);
    await runPush(transport, { activity: "image" });
    await elapse(1000);
    const [drawing] = loaders;
    // Today's engine says nothing: no pill, no number made up.
    await elapse(5000);
    expect(drawing.calls.filter(([kind]) => kind === "setProgress")).toEqual([]);
    for (const progress of [0.25, 0.5, 0.4, Number.NaN, "0.9", 0.75]) await runPush(transport, { activity: "image", progress });
    // (A push of the drawing without it says nothing of it: the pill keeps what it was told.)
    await runPush(transport, { activity: "image" });
    expect(drawing.calls.filter(([kind]) => kind === "setProgress")).toEqual([["setProgress", 0.25], ["setProgress", 0.5], ["setProgress", 0.75]]);
    // Its options: the pill exists, and shows only once told.
    expect(drawing.options.showPill).toBe(true);
  });

  it("a page loaded while my Agent draws: the read says so (activity image), the box shows after a second with its stage line, and the picture lands in it", async () => {
    const { transport } = await openChat(BASE, MODELS, { run: runOf(R1, "running"), activity: "image" });
    await elapse(1000);
    expect(box()).not.toBeNull();
    expect(stage()).toBe("正在画图… 一般十几秒到半分钟");
    // The connection's first push of the run: the picture is made; the box keeps its place, and the reply lands in it.
    await elapse(8000);
    await runPush(transport, { activity: "picture" });
    expect(box()).not.toBeNull();
    expect(box().hasAttribute("data-failed")).toBe(false);
    await push(transport, { type: "message", message: wire(A1, 3, AG1, "画好了。", { attachment: still(5) }) });
    await runPush(transport, { run: runOf(R1, "done") });
    const figure = stored(3).querySelector("figure.attachment-image");
    expect(figure.getAttribute("data-arrival")).not.toBeNull();
    expect(figure.querySelector(".picture-loader").contains(loaders[0].root)).toBe(true);
  });

  it("a page loaded while my Agent replies without drawing: no box, as before", async () => {
    await openChat(BASE, MODELS, { run: runOf(R1, "running") });
    await elapse(3000);
    expect(box()).toBeNull();
    expect(bubble()).not.toBeNull();
  });

  it("a picture already in history is simply there", async () => {
    await openChat([...BASE, wire(A1, 3, AG1, "画好了", { attachment: still(2) })]);
    const figure = stored(3).querySelector("figure.attachment-image");
    expect(figure).not.toBeNull();
    expect(figure.hasAttribute("data-arrival")).toBe(false);
    expect(figure.querySelector(".picture-loader")).toBeNull();
    expect(loaders).toHaveLength(0);
  });
});

// ───────── 重新生成 on a failed card (docs/design/2026-12-08-picture-retry.md): the owner asks for the picture again — a new reply

describe("重新生成 on the failed card", () => {
  /** History: my message 2 and my Agent's reply 3, whose picture did not come (`note`), drawn for message 2. */
  const failedReply = (note = "not_made") => [...BASE, wire(A1, 3, AG1, "这张图创作失败。", { pictureNote: { status: note }, pictureFailed: true, pictureFor: 2 })];
  const card = () => stored(3).querySelector("figure.picture-wait");

  it("the greeting's failed picture has a card but never offers 重新生成", async () => {
    // The owner did choose a picture, but sent no message. Its greeting therefore carries no pictureFor, even on a vendor
    // failure that would let an ordinary drawing be tried again. Keep such a drawing beside it to prove the control still works.
    const greeting = wire(A1, 1, AG1, "你好。", { pictureNote: { status: "not_made" }, pictureFailed: true });
    await openChat([greeting, ...failedReply().slice(1)]);
    expect(stored(1).querySelector("figure.picture-wait")).not.toBeNull();
    expect(loaders.length).toBe(2);
    const first = loaders.find((l) => stored(1).contains(l.root));
    expect(first.options.onRetry).toBeUndefined();
    expect(first.press()).toBe(false);
    expect(typeof loaders.find((l) => card().contains(l.root)).options.onRetry).toBe("function");
  });

  it("the owner's card has it: a press turns the card back to waiting at once and asks again; the new reply's picture develops on its own, and the old card becomes one quiet line", async () => {
    const R = "00000000-0000-4000-8000-0000000e0a01";
    const redrawPicture = vi.fn(async () => ({ run: runOf(R, "queued", { redraws: 2 }) }));
    const { transport } = await openChat(failedReply(), MODELS, { api: { redrawPicture } });
    const [loader] = loaders;
    expect(told(loader)).toEqual(["start", "fail"]);
    // A real button, reachable: the component's own (its name and its pill are its Chinese: 重新生成).
    expect(card().querySelector(".picture-loader").hasAttribute("inert")).toBe(false);
    expect(card().querySelector(".picture-loader").dataset.retry).toBeUndefined();
    await act(async () => {
      expect(loader.press()).toBe(true);
    });
    await flush();
    // Waiting at once (a new task of the same card: the component's retry), and the request: this reply's seq.
    expect(told(loader)).toEqual(["start", "fail", "start"]);
    expect(redrawPicture).toHaveBeenCalledWith(A1, 3);
    // Its run held: the card keeps waiting while the new reply draws; that reply's bubble shows no box of its own.
    await push(transport, { type: "run", conversationId: A1, run: runOf(R, "running", { redraws: 2 }), activity: "image" });
    await elapse(3000);
    expect(told(loader)).toEqual(["start", "fail", "start"]);
    expect(bubble().querySelector(".picture-wait")).toBeNull();
    expect(list().querySelectorAll(".picture-wait")).toHaveLength(1);
    // The new reply lands with its picture, drawn for the same message: it develops in a loader of its own; the old card is a line.
    await push(transport, { type: "message", message: wire(A1, 4, AG1, "这次画好了。", { attachment: still(7), pictureFor: 2 }) });
    expect(card()).toBeNull();
    expect(stored(3).querySelector(".msg-picture-note").textContent).toBe("创作失败，已重新创作");
    expect(loader.destroyed).toBe(true);
    const figure = stored(4).querySelector("figure.attachment-image");
    expect(figure.getAttribute("data-arrival")).not.toBeNull();
    expect(figure.querySelector(".picture-loader").contains(loaders.at(-1).root)).toBe(true);
  });

  it("refused (the Agent paused meanwhile): the card fails again and why is said, the Agent by its name", async () => {
    const answer = deferred();
    const redrawPicture = vi.fn(() => answer.promise);
    await openChat(failedReply("unavailable"), MODELS, { api: { redrawPicture } });
    const [loader] = loaders;
    await act(async () => {
      loader.press();
    });
    await flush();
    expect(told(loader)).toEqual(["start", "fail", "start"]);
    await act(async () => answer.reject(apiError(409, "agent_paused")));
    await flush();
    expect(told(loader)).toEqual(["start", "fail", "start", "fail"]);
    expect(toastText()).toBe("小助手已暂停，恢复后才能重新生成。");
    // (Pressable again.)
    expect(card().querySelector(".picture-loader").hasAttribute("inert")).toBe(false);
  });

  it("a card stored before replies said which message they drew for (no `pictureFor`) has none: a press could not name its message", async () => {
    await openChat([...BASE, wire(A1, 3, AG1, "这张图创作失败。", { pictureNote: { status: "not_made" }, pictureFailed: true })]);
    expect(card()).not.toBeNull();
    expect(loaders[0].options.onRetry).toBeUndefined();
    expect(loaders[0].press()).toBe(false);
  });

  it("a new topic begun after the message it was for: the card stays, with nothing to press; one of the new topic has it", async () => {
    const began = notice(A1, 4, "开始了新话题", { event: "topic_reset", actorId: ME_ID });
    const { transport } = await openChat(failedReply());
    const [loader] = loaders;
    expect(typeof loader.options.onRetry).toBe("function");
    await push(transport, { type: "message", message: began });
    expect(card()).not.toBeNull();
    expect(card().querySelector(".picture-loader").hasAttribute("inert")).toBe(true);
    cleanup();
    await openChat([...failedReply(), began, wire(A1, 5, ME_ID, "再画一只"), wire(A1, 6, AG1, "这张图创作失败。", { pictureNote: { status: "not_made" }, pictureFailed: true, pictureFor: 5 })]);
    const of = (seq) => loaders.findLast((l) => stored(seq).contains(l.root));
    expect(of(3).options.onRetry).toBeUndefined();
    expect(typeof of(6).options.onRetry).toBe("function");
  });

  it("a reply that was only its picture, drawn again since, leaves its quiet line alone: no card and no empty bubble", async () => {
    await openChat([
      ...BASE,
      wire(A1, 3, AG1, "", { pictureNote: { status: "not_made" }, pictureFailed: true, pictureFor: 2 }),
      wire(A1, 4, AG1, "", { attachment: still(8), pictureFor: 2 }),
    ]);
    expect(card()).toBeNull();
    expect(stored(3).querySelector(".bubble")).toBeNull();
    expect(stored(3).querySelector(".msg-picture-note").textContent).toBe("创作失败，已重新创作");
  });

  it("an attempt after it that drew nothing (points short, a held-back description) leaves the card as it was, still to be pressed", async () => {
    for (const status of ["no_points", "vault"]) {
      const redrawPicture = vi.fn(async () => ({ run: runOf(`00000000-0000-4000-8000-0000000e0b0${status.length}`, "queued", { redraws: 2 }) }));
      await openChat([...failedReply(), wire(A1, 4, AG1, "这次没画。", { pictureNote: { status }, pictureFor: 2 })], MODELS, { api: { redrawPicture } });
      expect(stored(3).querySelector(".msg-picture-note")).toBeNull();
      const loader = loaders.at(-1);
      expect(told(loader)).toEqual(["start", "fail"]);
      expect(typeof loader.options.onRetry).toBe("function");
      await act(async () => {
        expect(loader.press()).toBe(true);
      });
      await flush();
      expect(redrawPicture).toHaveBeenCalledWith(A1, 3);
      cleanup();
    }
  });

  it("after a reload while its picture is drawn again, the card waits", async () => {
    await openChat(failedReply(), MODELS, { run: runOf("00000000-0000-4000-8000-0000000e0a02", "running", { redraws: 2 }) });
    expect(told(loaders[0])).toEqual(["start"]);
    expect(card().hasAttribute("data-failed")).toBe(false);
  });

  it("no 重新生成 after the vendor refused it; none on the card in the reply being written, until its reply is stored", async () => {
    await openChat(failedReply("refused"));
    expect(loaders[0].options.onRetry).toBeUndefined();
    expect(loaders[0].press()).toBe(false);
    cleanup();
    const { transport } = await openChat();
    await runPush(transport);
    await runPush(transport, { activity: "image" });
    await elapse(2000);
    await runPush(transport, { activity: "picture_failed" });
    // My own Agent's card: made with it (so the stored reply carries the same card on), but shut while the reply is written.
    const live = box().querySelector(".picture-loader");
    expect(typeof loaders.at(-1).options.onRetry).toBe("function");
    expect([live.hasAttribute("inert"), live.dataset.retry]).toEqual([true, "off"]);
  });
});
