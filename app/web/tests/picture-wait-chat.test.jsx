// @vitest-environment jsdom
// Pictures in chat, the wait, over the real data layer with the fake transport: while my Agent's reply draws (`activity` image) its
// waiting box shows in the bubble — after a second of drawing, the drawing's loader started in it, its stage line under it —; once the
// run says the picture is made (`picture`) the box stays until the reply lands in it, and the picture develops in the same loader; a
// drawing that ends without one (the run's push says no tool runs) tells the loader it failed and fades the box away; a quick refusal
// never shows a box, a picture not made leaves nothing of it, and a picture of history is simply there. (The loader and the status line
// are the stand-ins of tests/hoshizora-fake.js — what they are told is read here; the real ones: tests/hoshizora-components.test.jsx.)
import "./markdown-ready.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, screen } from "@testing-library/react";
import { A1, AG1, ME_ID, MODELS, PRINCIPALS, agentConv, agentOf, agentPrincipal, runOf, syncOf, wire } from "./fixtures.js";
import { click, elapse, flush, goChats, goContacts, installBrowser, openApp, push } from "./harness.jsx";
import { activityLine, forgetRevealed } from "../src/pages/AgentChatBits.jsx";
import * as M from "../src/data/model.js";
import { PICTURE_BOX_LEAVE_MS } from "../src/ui/pictureTiming.js";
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

async function openChat(messages = BASE) {
  const lastSeq = messages.reduce((max, m) => Math.max(max, m.seq), 0);
  const record = agentOf(AG1, { model: { source: "site", id: "free-1" } });
  const app = await openApp({
    sync: () => syncOf([agentConv(A1, AG1, { lastSeq, readSeq: lastSeq })], messages, [...PRINCIPALS, agentPrincipal()]),
    handlers: { agents: () => ({ agents: [record] }), agent: () => record, run: () => ({ run: null }), models: () => MODELS },
    api: { listProviders: vi.fn(async () => ({ providers: [] })) },
  });
  await click(screen.getByText("小助手", { selector: ".list-col .row-name" }));
  return app;
}

const list = () => document.querySelector("ol.messages");
const bubble = () => list().querySelector("li.streaming");
const box = () => list().querySelector(".picture-wait");
const stage = () => list().querySelector(".picture-stage")?.textContent ?? null;
/** What a loader was told, by kind (`resolve`'s picture as its element). */
const told = (loader) => loader.calls.map(([kind]) => kind);
const stored = (seq) => list().querySelector(`li[data-msg="m${seq}"]`);
const runPush = (transport, fields = {}) => push(transport, { type: "run", conversationId: A1, run: runOf(R1, "running"), ...fields });

describe("while a picture is drawn", () => {
  it("the box shows after a second of drawing with its stage line, says when it takes longer, leaves when the drawing ends without `picture`, and a picture that lands anyway takes its place and shows through the dots", async () => {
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
    // Only the waiting and the arrival: no header, no progress, nothing to press (no retry or regenerate is given to it).
    expect(drawing.options).toMatchObject({ showHeader: false, showPill: false });
    expect(drawing.options.onRetry).toBeUndefined();
    expect(drawing.options.onRegenerate).toBeUndefined();
    // Its words in the page's language: the one seen (its frame's, as the drawing fails) and the rest.
    expect(drawing.options.labels).toEqual({ creating: "正在画图…", waiting: "正在画图…", ready: "画好了", failed: "没画成", regenerate: "重画", again: "" });
    expect(drawing.options.alt).toBe("图片");
    // A square at a picture's size, above the bubble — where the stored reply has its picture; the loader takes the box's shape.
    expect(box().style.width).toBe("280px");
    expect(box().querySelector(".picture-frame").style.aspectRatio).toBe("280 / 280");
    expect(box().querySelector(".picture-loader").style.getPropertyValue("--ail-aspect")).toBe("280 / 280");
    expect(box().compareDocumentPosition(bubble().querySelector(".msg-foot")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The box is hidden from assistive technology as it always was; its stage is the reply's status line, with a picture being made's icon.
    expect(box().getAttribute("aria-hidden")).toBe("true");
    expect(stage()).toBe("正在画图… 一般十几秒到半分钟");
    expect(list().querySelector(".picture-stage .ati-root").dataset.icon).toBe("write");
    // The box and its line are the one sign of the wait (round 5, the owner): no typing bubble under them; 停止生成 stays.
    expect(bubble().querySelector(".bubble")).toBeNull();
    expect(bubble().querySelector(".msg-foot").textContent).toContain("停止生成");
    await elapse(29_000);
    expect(stage()).toBe("比平时久一点，还在画");
    expect(list().querySelector(".picture-stage .ati-root").dataset.label).toBe("比平时久一点，还在画");
    // The drawing is over and the run does not say `picture` (the run's push says no tool runs: the model writes again): no stage any
    // more; the loader is told it failed (its dots fall back) and the box leaves with a short fade — it does not wait for the reply.
    await runPush(transport, { activity: null });
    expect(stage()).toBeNull();
    expect(box().hasAttribute("data-leaving")).toBe(true);
    expect(told(drawing)).toEqual(["start", "fail"]);
    expect(bubble().querySelector(".bubble").textContent.trim()).toBe("正在回复…");
    await elapse(PICTURE_BOX_LEAVE_MS);
    expect(box()).toBeNull();
    expect(drawing.destroyed).toBe(true);
    // The reply lands with its picture anyway: it takes the box's place and shape until it is decoded, a loader of its own over it (the
    // failed one is never handed on), then develops in it — and when that is done, the picture itself is there.
    await push(transport, { type: "message", message: wire(A1, 3, AG1, "画好了，一只淋雨的橘猫。", { attachment: still(1) }) });
    expect(bubble()).toBeNull();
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
    expect(box().hasAttribute("data-leaving")).toBe(false);
    expect(told(loaders[0])).toEqual(["start"]);
    expect(stage()).toBeNull();
    expect(bubble().querySelector(".bubble").textContent.trim()).toBe("正在回复…");
    await push(transport, { type: "delta", conversationId: A1, runId: R1, text: "画好了，一只淋雨的橘猫。" });
    await elapse(3000);
    // Another tool after it, and its end: the box keeps its place.
    await runPush(transport, { activity: "search" });
    await runPush(transport, { activity: null });
    await elapse(PICTURE_BOX_LEAVE_MS + 1000);
    expect(box()).not.toBeNull();
    expect(box().hasAttribute("data-leaving")).toBe(false);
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

  it("a picture not made: the box leaves when the drawing ends, before the Agent's words — the quiet line of a picture not made is all", async () => {
    const { transport } = await openChat();
    await runPush(transport);
    await runPush(transport, { activity: "image" });
    await elapse(8000);
    expect(box()).not.toBeNull();
    await runPush(transport, { activity: null });
    await elapse(PICTURE_BOX_LEAVE_MS);
    // The Agent writes its words: no box over them.
    await push(transport, { type: "delta", conversationId: A1, runId: R1, text: "这张没画成。" });
    await elapse(2000);
    expect(box()).toBeNull();
    expect(bubble().querySelector(".bubble").textContent).toContain("这张没画成。");
    await push(transport, { type: "message", message: wire(A1, 3, AG1, "这张没画成。", { pictureNote: { status: "refused" } }) });
    expect(box()).toBeNull();
    expect(list().querySelector("[data-arrival]")).toBeNull();
    expect(list().querySelector(".picture-loader")).toBeNull();
    expect(loaders.map((l) => [told(l), l.destroyed])).toEqual([[["start", "fail"], true]]);
    expect(stored(3).querySelector(".msg-picture-note").textContent).toBe("服务商拒绝");
  });

  it("a bubble made again after the drawing ended while the chat was not shown has no box — not even a fading one", async () => {
    const { transport } = await openChat();
    await runPush(transport);
    await runPush(transport, { activity: "image" });
    await elapse(5000);
    expect(box()).not.toBeNull();
    await goContacts();
    await runPush(transport, { activity: null });
    // (Leaving the chat let go of the drawing's loader: nothing kept it.)
    expect(loaders[0].destroyed).toBe(true);
    await goChats();
    await click(screen.getByText("小助手", { selector: ".list-col .row-name" }));
    expect(bubble()).not.toBeNull();
    expect(box()).toBeNull();
    expect(loaders).toHaveLength(1);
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
