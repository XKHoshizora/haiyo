// @vitest-environment jsdom
// Pictures in chat, the wait in a GROUP (round 4, the owner: "in a group, drawing shows only a line of text"): while an Agent's row says
// it draws (`activity` image) — my own Agent's (its run) and someone else's (its state) alike — every member sees the same waiting box in
// that row, where the reply's picture will land, with the same stage line; a picture made (`picture`) keeps it until the reply lands, and
// the picture takes its place and shows through the dots; a drawing that ends without one fades it; a picture of history is simply there.
// The same hook and box as an Agent's own conversation (tests/picture-wait-chat.test.jsx). (jsdom has no canvas: the dots draw nothing.)
import "./markdown-ready.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, screen } from "@testing-library/react";
import { AG1, ANN, BO, ME_ID, MODELS, PRINCIPALS, agentOf, agentPrincipal, group, runOf, syncOf, wire } from "./fixtures.js";
import { click, elapse, flush, installBrowser, openApp, push } from "./harness.jsx";
import { REVEAL_MS } from "../src/ui/dotField.js";
import { PICTURE_BOX_LEAVE_MS } from "../src/ui/pictureTiming.js";

const G1 = "00000000-0000-4000-8000-0000000000c2";
const OAG = "00000000-0000-4000-8000-0000000000b9"; // 小安's Agent
/** One run id per test (a reply's record is kept by it for the page's life, and a run id is never used twice). */
let runs = 0;
let R1 = null;
const still = (n) => ({ id: `00000000-0000-4000-8000-0000000d001${n}`, name: "图片.webp", size: 900, inline: true, mime: "image/webp" });
const annBot = { ...agentPrincipal(OAG, "annbot", "安的助手"), ownerId: ANN, intro: "", field: "" };
const members = [ME_ID, ANN, BO, AG1, OAG].map((id, i) => ({ id, role: "speaker", isCreator: i === 0 }));
const BASE = [wire(G1, 1, ME_ID, "大家好"), wire(G1, 2, ANN, "@安的助手 画一只淋雨的橘猫")];

let getContext;
beforeEach(() => {
  installBrowser();
  runs += 1;
  R1 = `00000000-0000-4000-8000-0000000e01${String(runs).padStart(2, "0")}`;
  getContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = () => null;
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  HTMLCanvasElement.prototype.getContext = getContext;
});

async function openGroup(messages = BASE) {
  const lastSeq = messages.reduce((max, m) => Math.max(max, m.seq), 0);
  const team = group(G1, { members, lastSeq, readSeq: lastSeq });
  const record = agentOf(AG1, { model: { source: "site", id: "free-1" } });
  const app = await openApp({
    sync: () => syncOf([team], messages, [...PRINCIPALS, { ...agentPrincipal(), ownerId: ME_ID }, annBot]),
    api: { listProviders: vi.fn(async () => ({ providers: [] })) },
    handlers: { agents: () => ({ agents: [record] }), agent: () => record, run: () => ({ run: null }), groupRuns: () => ({ runs: [] }), models: () => MODELS },
  });
  await click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
  return app;
}

const list = () => document.querySelector("ol.messages");
/** The row of the Agent named `name` being written, or null. */
const row = (name) => [...list().querySelectorAll("li.streaming")].find((li) => li.querySelector(".msg-meta strong").textContent === name) ?? null;
const boxIn = (li) => li?.querySelector(".picture-wait") ?? null;
const stageIn = (li) => li?.querySelector(".picture-stage-text")?.textContent ?? null;
const stored = (seq) => list().querySelector(`li[data-msg="m${seq}"]`);

describe("a picture drawn in a group", () => {
  it("someone else's Agent (what every member sees): the box in its row after a second, the stage line, kept once made, and the picture landing in its place through the dots", async () => {
    const { transport } = await openGroup();
    const state = (fields) => push(transport, { type: "run", conversationId: G1, agentId: OAG, state: "replying", ...fields });
    await state({});
    await state({ activity: "image" });
    expect(boxIn(row("安的助手"))).toBeNull();
    expect(row("安的助手").querySelector(".bubble").textContent.trim()).toBe("正在画图…");
    await elapse(1000);
    const box = boxIn(row("安的助手"));
    expect(box).not.toBeNull();
    // Where the reply's picture will land: under the name line — as a stored reply has its picture.
    expect(box.compareDocumentPosition(row("安的助手").querySelector(".msg-meta")) & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
    expect(box.style.width).toBe("280px");
    expect(stageIn(row("安的助手"))).toBe("正在画图… 一般十几秒到半分钟");
    // The box and its line are the one sign of the wait (round 5): no typing bubble under them.
    expect(row("安的助手").querySelector(".bubble")).toBeNull();
    await elapse(29_000);
    expect(stageIn(row("安的助手"))).toBe("比平时久一点，还在画");
    // Made: the box stays, no stage line, 正在回复… under it.
    await state({ activity: "picture" });
    expect(boxIn(row("安的助手")).hasAttribute("data-leaving")).toBe(false);
    expect(stageIn(row("安的助手"))).toBeNull();
    expect(row("安的助手").querySelector(".bubble").textContent.trim()).toBe("正在回复…");
    await elapse(3000);
    expect(boxIn(row("安的助手"))).not.toBeNull();
    // The reply lands: the row gives way, and the picture takes the box's place and shows through the dots.
    await push(transport, { type: "message", message: wire(G1, 3, OAG, "画好了，一只淋雨的橘猫。", { attachment: still(1) }) });
    expect(row("安的助手")).toBeNull();
    const figure = stored(3).querySelector("figure.attachment-image");
    expect(figure.getAttribute("data-arrival")).not.toBeNull();
    await flush();
    expect(figure.getAttribute("data-arrival")).toBe("revealing");
    await elapse(REVEAL_MS + 300);
    expect(figure.hasAttribute("data-arrival")).toBe(false);
  });

  it("my own Agent (its run, its 停止生成): the same box; a drawing that ends without a picture fades it, and the reply without one leaves nothing", async () => {
    const { transport } = await openGroup();
    const mine = (fields) => push(transport, { type: "run", conversationId: G1, agentId: AG1, run: runOf(R1, "running"), ...fields });
    await mine({});
    await mine({ activity: "image" });
    await elapse(6000);
    expect(boxIn(row("小助手"))).not.toBeNull();
    expect(row("小助手").querySelector("button")?.textContent).toContain("停止生成");
    await mine({ activity: null });
    expect(boxIn(row("小助手")).hasAttribute("data-leaving")).toBe(true);
    await elapse(PICTURE_BOX_LEAVE_MS);
    expect(boxIn(row("小助手"))).toBeNull();
    await push(transport, { type: "message", message: wire(G1, 3, AG1, "这张没画成。") });
    expect(list().querySelector("[data-arrival]")).toBeNull();
    expect(list().querySelector("canvas")).toBeNull();
  });

  it("my own Agent made a picture: kept through another tool, and it lands in the box's place", async () => {
    const { transport } = await openGroup();
    const mine = (fields) => push(transport, { type: "run", conversationId: G1, agentId: AG1, run: runOf(R1, "running"), ...fields });
    await mine({});
    await mine({ activity: "image" });
    await elapse(4000);
    await mine({ activity: "picture" });
    await mine({ activity: "search" });
    await mine({ activity: null });
    await elapse(PICTURE_BOX_LEAVE_MS + 500);
    expect(boxIn(row("小助手"))).not.toBeNull();
    await push(transport, { type: "message", message: wire(G1, 3, AG1, "画好了。", { attachment: still(2) }) });
    expect(row("小助手")).toBeNull();
    expect(stored(3).querySelector("figure.attachment-image").getAttribute("data-arrival")).not.toBeNull();
  });

  it("a picture of history in a group is simply there; a drawing refused within the first second shows no box", async () => {
    const { transport } = await openGroup([...BASE, wire(G1, 3, OAG, "画好了", { attachment: still(3) })]);
    expect(stored(3).querySelector("figure.attachment-image").hasAttribute("data-arrival")).toBe(false);
    const state = (fields) => push(transport, { type: "run", conversationId: G1, agentId: OAG, state: "replying", ...fields });
    await state({ activity: "image" });
    await elapse(400);
    await state({ activity: null });
    await elapse(3000);
    expect(boxIn(row("安的助手"))).toBeNull();
  });
});
