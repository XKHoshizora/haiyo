// @vitest-environment jsdom
// Pictures in chat, the wait, over the real data layer with the fake transport: while my Agent's reply draws (`activity` image) its
// waiting box shows in the bubble — after a second of drawing, its stage line under it —; once the run says the picture is made
// (`picture`) the box stays until the reply lands in it, and the picture shows through its dots; a drawing that ends without one (the
// run's push says no tool runs) fades the box away; a quick refusal never shows a box, a picture not made leaves nothing of it, and a
// picture of history is simply there. (jsdom has no canvas: the dots draw nothing here; tests/picture-wait.test.js tests them.)
import "./markdown-ready.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, screen } from "@testing-library/react";
import { A1, AG1, ME_ID, MODELS, PRINCIPALS, agentConv, agentOf, agentPrincipal, runOf, syncOf, wire } from "./fixtures.js";
import { click, elapse, flush, goChats, goContacts, installBrowser, openApp, push } from "./harness.jsx";
import { activityLine, forgetRevealed } from "../src/pages/AgentChatBits.jsx";
import * as M from "../src/data/model.js";
import { REVEAL_MS } from "../src/ui/dotField.js";
import { PICTURE_BOX_LEAVE_MS } from "../src/ui/pictureTiming.js";

/** One run id per test: a reply's record (its clock, its box) is kept by run id for the page's life, and a run id is never used twice. */
let runs = 0;
let R1 = null;
const still = (n) => ({ id: `00000000-0000-4000-8000-0000000d000${n}`, name: "图片.webp", size: 900, inline: true, mime: "image/webp" });
const BASE = [wire(A1, 1, AG1, "你好，我是小助手"), wire(A1, 2, ME_ID, "画一只淋雨的橘猫")];

let getContext;
beforeEach(() => {
  installBrowser();
  runs += 1;
  R1 = `00000000-0000-4000-8000-0000000e00${String(runs).padStart(2, "0")}`;
  // (jsdom has no canvas; it would say so on every box.)
  getContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = () => null;
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  HTMLCanvasElement.prototype.getContext = getContext;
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
const stage = () => list().querySelector(".picture-stage-text")?.textContent ?? null;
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
    expect(box().querySelector("canvas.picture-dots")).not.toBeNull();
    // A square at a picture's size, above the bubble — where the stored reply has its picture.
    expect(box().style.width).toBe("280px");
    expect(box().querySelector(".picture-frame").style.aspectRatio).toBe("280 / 280");
    expect(box().compareDocumentPosition(bubble().querySelector(".msg-foot")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(stage()).toBe("正在画图… 一般十几秒到半分钟");
    // The box and its line are the one sign of the wait (round 5, the owner): no typing bubble under them; 停止生成 stays.
    expect(bubble().querySelector(".bubble")).toBeNull();
    expect(bubble().querySelector(".msg-foot").textContent).toContain("停止生成");
    // The sheen is a copy of the words, hidden from assistive technology.
    expect(list().querySelector(".picture-sheen").getAttribute("aria-hidden")).toBe("true");
    await elapse(29_000);
    expect(stage()).toBe("比平时久一点，还在画");
    // The drawing is over and the run does not say `picture` (the run's push says no tool runs: the model writes again): no stage any
    // more, and the box leaves with a short fade — it does not wait for the reply.
    await runPush(transport, { activity: null });
    expect(stage()).toBeNull();
    expect(box().hasAttribute("data-leaving")).toBe(true);
    expect(bubble().querySelector(".bubble").textContent.trim()).toBe("正在回复…");
    await elapse(PICTURE_BOX_LEAVE_MS);
    expect(box()).toBeNull();
    // The reply lands with its picture: it takes the box's place and shape until it is decoded, then shows through the dots.
    await push(transport, { type: "message", message: wire(A1, 3, AG1, "画好了，一只淋雨的橘猫。", { attachment: still(1) }) });
    expect(bubble()).toBeNull();
    const figure = stored(3).querySelector("figure.attachment-image");
    expect(figure.getAttribute("data-arrival")).not.toBeNull();
    expect(figure.querySelector("canvas.picture-dots")).not.toBeNull();
    await flush();
    expect(figure.getAttribute("data-arrival")).toBe("revealing");
    // Settled: the dots gone, the picture as any other.
    await elapse(REVEAL_MS + 300);
    expect(figure.hasAttribute("data-arrival")).toBe(false);
    expect(figure.querySelector("canvas")).toBeNull();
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
    // The reply lands: the picture takes the box's place, as the box gives way in the same moment — and shows through the dots.
    await push(transport, { type: "message", message: wire(A1, 3, AG1, "画好了，一只淋雨的橘猫。", { attachment: still(3) }) });
    expect(box()).toBeNull();
    const figure = stored(3).querySelector("figure.attachment-image");
    expect(figure.getAttribute("data-arrival")).not.toBeNull();
    await flush();
    expect(figure.getAttribute("data-arrival")).toBe("revealing");
    await elapse(REVEAL_MS + 300);
    expect(figure.hasAttribute("data-arrival")).toBe(false);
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
    expect(list().querySelector("canvas")).toBeNull();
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
    await goChats();
    await click(screen.getByText("小助手", { selector: ".list-col .row-name" }));
    expect(bubble()).not.toBeNull();
    expect(box()).toBeNull();
  });

  it("a picture already in history is simply there", async () => {
    await openChat([...BASE, wire(A1, 3, AG1, "画好了", { attachment: still(2) })]);
    const figure = stored(3).querySelector("figure.attachment-image");
    expect(figure).not.toBeNull();
    expect(figure.hasAttribute("data-arrival")).toBe(false);
    expect(figure.querySelector("canvas")).toBeNull();
  });
});
