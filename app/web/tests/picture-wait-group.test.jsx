// @vitest-environment jsdom
// Pictures in chat, the wait in a GROUP (round 4, the owner: "in a group, drawing shows only a line of text"): while an Agent's row says
// it draws (`activity` image) — my own Agent's (its run) and someone else's (its state) alike — every member sees the same waiting box in
// that row, where the reply's picture will land, with the same stage line; a picture made (`picture`) keeps it until the reply lands, and
// the picture takes its place and develops in the same loader; a drawing that ends without one fails its loader and the box stays, the
// failed card, which the stored reply carries on for every member (`pictureFailed`) — the owner alone told why; a picture
// of history is simply there. The same hook and box as an Agent's own conversation (tests/picture-wait-chat.test.jsx). (The loader and
// the status line are the stand-ins of tests/hoshizora-fake.js.)
import "./markdown-ready.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, screen } from "@testing-library/react";
import { AG1, ANN, BO, ME_ID, MODELS, PRINCIPALS, agentOf, agentPrincipal, group, runOf, syncOf, wire } from "./fixtures.js";
import { click, elapse, flush, installBrowser, openApp, push } from "./harness.jsx";
import { loaders } from "./hoshizora-fake.js";

const G1 = "00000000-0000-4000-8000-0000000000c2";
const OAG = "00000000-0000-4000-8000-0000000000b9"; // 小安's Agent
/** One run id per test (a reply's record is kept by it for the page's life, and a run id is never used twice). */
let runs = 0;
let R1 = null;
const still = (n) => ({ id: `00000000-0000-4000-8000-0000000d001${n}`, name: "图片.webp", size: 900, inline: true, mime: "image/webp" });
const annBot = { ...agentPrincipal(OAG, "annbot", "安的助手"), ownerId: ANN, intro: "", field: "" };
const members = [ME_ID, ANN, BO, AG1, OAG].map((id, i) => ({ id, role: "speaker", isCreator: i === 0 }));
const BASE = [wire(G1, 1, ME_ID, "大家好"), wire(G1, 2, ANN, "@安的助手 画一只淋雨的橘猫")];

beforeEach(() => {
  installBrowser();
  runs += 1;
  R1 = `00000000-0000-4000-8000-0000000e01${String(runs).padStart(2, "0")}`;
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function openGroup(messages = BASE, runs = []) {
  const lastSeq = messages.reduce((max, m) => Math.max(max, m.seq), 0);
  const team = group(G1, { members, lastSeq, readSeq: lastSeq });
  const record = agentOf(AG1, { model: { source: "site", id: "free-1" } });
  const app = await openApp({
    sync: () => syncOf([team], messages, [...PRINCIPALS, { ...agentPrincipal(), ownerId: ME_ID }, annBot]),
    api: { listProviders: vi.fn(async () => ({ providers: [] })) },
    handlers: { agents: () => ({ agents: [record] }), agent: () => record, run: () => ({ run: null }), groupRuns: () => ({ runs }), models: () => MODELS },
  });
  await click(screen.getByText("周末小组", { selector: ".list-col .row-name" }));
  return app;
}

const list = () => document.querySelector("ol.messages");
/** The row of the Agent named `name` being written, or null. */
const row = (name) => [...list().querySelectorAll("li.streaming")].find((li) => li.querySelector(".msg-meta strong").textContent === name) ?? null;
const boxIn = (li) => li?.querySelector(".picture-wait") ?? null;
const stageIn = (li) => li?.querySelector(".picture-stage .sr-only")?.textContent ?? null;
const told = (loader) => loader.calls.map(([kind]) => kind);
const stored = (seq) => list().querySelector(`li[data-msg="m${seq}"]`);

describe("a picture drawn in a group", () => {
  it("someone else's Agent (what every member sees): the box in its row after a second, the stage line, kept once made, and the picture landing in its place, developed in the same loader", async () => {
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
    expect(loaders).toHaveLength(1);
    const [drawing] = loaders;
    expect(box.querySelector(".picture-loader").contains(drawing.root)).toBe(true);
    expect(stageIn(row("安的助手"))).toBe("正在画图… 一般十几秒到半分钟");
    // The box and its line are the one sign of the wait (round 5): no typing bubble under them.
    expect(row("安的助手").querySelector(".bubble")).toBeNull();
    await elapse(29_000);
    expect(stageIn(row("安的助手"))).toBe("比平时久一点，还在画");
    // Made: the box stays, no stage line, 正在回复… under it.
    await state({ activity: "picture" });
    expect(boxIn(row("安的助手")).hasAttribute("data-failed")).toBe(false);
    expect(stageIn(row("安的助手"))).toBeNull();
    expect(row("安的助手").querySelector(".bubble").textContent.trim()).toBe("正在回复…");
    expect(row("安的助手").querySelector(".bubble .ati-root").dataset.icon).toBe("write");
    await elapse(3000);
    expect(boxIn(row("安的助手"))).not.toBeNull();
    // The reply lands: the row gives way, and the picture takes the box's place — the same loader, moved — and develops in it.
    await push(transport, { type: "message", message: wire(G1, 3, OAG, "画好了，一只淋雨的橘猫。", { attachment: still(1) }) });
    expect(row("安的助手")).toBeNull();
    const figure = stored(3).querySelector("figure.attachment-image");
    expect(figure.getAttribute("data-arrival")).not.toBeNull();
    expect(loaders).toHaveLength(1);
    expect(figure.querySelector(".picture-loader").contains(drawing.root)).toBe(true);
    await flush();
    expect(figure.getAttribute("data-arrival")).toBe("revealing");
    expect(drawing.calls).toEqual([["start"], ["resolve", figure.querySelector("img")]]);
    await act(() => drawing.finish());
    expect(figure.hasAttribute("data-arrival")).toBe(false);
    expect(drawing.destroyed).toBe(true);
  });

  it("my own Agent (its run, its 停止生成): the same box; a drawing that ends without a picture leaves the failed card, which its stored reply carries on", async () => {
    const { transport } = await openGroup();
    const mine = (fields) => push(transport, { type: "run", conversationId: G1, agentId: AG1, run: runOf(R1, "running"), ...fields });
    await mine({});
    await mine({ activity: "image" });
    await elapse(6000);
    expect(boxIn(row("小助手"))).not.toBeNull();
    expect(row("小助手").querySelector("button")?.textContent).toContain("停止生成");
    await mine({ activity: null });
    expect(told(loaders[0])).toEqual(["start"]);
    await mine({ activity: "picture_failed" });
    expect(told(loaders[0])).toEqual(["start", "fail"]);
    await elapse(30_000);
    expect(boxIn(row("小助手")).hasAttribute("data-failed")).toBe(true);
    // The row says what follows again; the card stays above it.
    expect(row("小助手").querySelector(".bubble").textContent.trim()).toBe("正在回复…");
    await push(transport, { type: "message", message: wire(G1, 3, AG1, "这张图创作失败。", { pictureNote: { status: "not_made" }, pictureFailed: true, pictureFor: 1 }) });
    expect(row("小助手")).toBeNull();
    const card = stored(3).querySelector("figure.picture-wait[data-failed]");
    expect(card.querySelector(".picture-loader").contains(loaders[0].root)).toBe(true);
    expect(loaders).toHaveLength(1);
    // (创作失败 is said by the card, not again under the reply.)
    expect(stored(3).querySelector(".msg-picture-note")).toBeNull();
  });

  it("someone else's Agent's picture that did not come: every member sees its failed card — told only that, never why (the note is its owner's)", async () => {
    await openGroup([...BASE, wire(G1, 3, OAG, "这张图创作失败。", { pictureFailed: true })]);
    const card = stored(3).querySelector("figure.picture-wait[data-failed]");
    expect(card).not.toBeNull();
    expect(card.querySelector(".picture-loader").getAttribute("aria-hidden")).toBeNull();
    expect(stored(3).querySelector(".msg-picture-note")).toBeNull();
    expect(told(loaders[0])).toEqual(["start", "fail"]);
    // Not mine to ask again: no 重新生成 (the component shows it only when given one).
    expect(loaders[0].options.onRetry).toBeUndefined();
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
    await elapse(700);
    expect(boxIn(row("小助手"))).not.toBeNull();
    expect(boxIn(row("小助手")).hasAttribute("data-failed")).toBe(false);
    await push(transport, { type: "message", message: wire(G1, 3, AG1, "画好了。", { attachment: still(2) }) });
    expect(row("小助手")).toBeNull();
    const figure = stored(3).querySelector("figure.attachment-image");
    expect(figure.getAttribute("data-arrival")).not.toBeNull();
    expect(loaders).toHaveLength(1);
    expect(told(loaders[0])).toEqual(["start", "resolve"]);
    expect(figure.querySelector(".picture-loader").contains(loaders[0].root)).toBe(true);
  });

  it("someone else's Agent drawing while this page connects again: its box stays (the read says only replying), and the picture lands in it", async () => {
    const { transport, layer } = await openGroup();
    const state = (fields) => push(transport, { type: "run", conversationId: G1, agentId: OAG, state: "replying", ...fields });
    await state({ activity: "image" });
    await elapse(3000);
    expect(boxIn(row("安的助手"))).not.toBeNull();
    // The connection comes back: the read of the group's replies knows the Agent is replying, nothing of its drawing.
    transport.handlers.groupRuns = vi.fn(() => ({ runs: [{ agentId: OAG, state: "replying" }] }));
    await act(() => layer.pause());
    await act(() => layer.resume());
    await flush();
    expect(transport.handlers.groupRuns).toHaveBeenCalled();
    expect(boxIn(row("安的助手"))).not.toBeNull();
    expect(boxIn(row("安的助手")).hasAttribute("data-failed")).toBe(false);
    // Made, and then the reply: still the one box, and its picture lands in it.
    await state({ activity: "picture" });
    expect(boxIn(row("安的助手"))).not.toBeNull();
    await push(transport, { type: "message", message: wire(G1, 3, OAG, "画好了。", { attachment: still(4) }) });
    expect(row("安的助手")).toBeNull();
    const figure = stored(3).querySelector("figure.attachment-image");
    expect(figure.getAttribute("data-arrival")).not.toBeNull();
    expect(loaders).toHaveLength(1);
    expect(figure.querySelector(".picture-loader").contains(loaders[0].root)).toBe(true);
  });

  it("a page loaded while an Agent draws: the read says so (activity image) and the box shows after a second — someone else's Agent's and my own", async () => {
    await openGroup(BASE, [
      { agentId: AG1, state: "replying", run: runOf(R1, "running"), activity: "image" },
      { agentId: OAG, state: "replying", activity: "image" },
    ]);
    await elapse(1000);
    expect(boxIn(row("安的助手"))).not.toBeNull();
    expect(boxIn(row("小助手"))).not.toBeNull();
    expect(stageIn(row("安的助手"))).toBe("正在画图… 一般十几秒到半分钟");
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
