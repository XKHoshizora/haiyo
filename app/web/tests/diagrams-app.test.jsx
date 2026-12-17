// @vitest-environment jsdom
// Pictures made from source in the chat as the app shows it (design 2026-12-10, slice 2): a person's Mermaid fence and their .svg file
// are drawn in the conversation; a tap opens the picture viewer on the page's surface, with who sent it and 下载 (an .svg of the
// picture). Mermaid is a stand-in (jsdom draws nothing; its real API: tests/diagrams-mermaid.test.js).
import "./markdown-ready.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, within } from "@testing-library/react";
import { setMermaidImport } from "../src/ui/mermaidRender.js";
import { ANN, D1, ME_ID, direct, syncOf, wire } from "./fixtures.js";
import { click, dialog, flush, installBrowser, openApp, push } from "./harness.jsx";

const SVG_NS = "http://www.w3.org/2000/svg";
const FILE_ID = "00000000-0000-4000-8000-00000000f101";
const DRAWING = `<svg xmlns="${SVG_NS}" width="120" height="60"><rect width="120" height="60"/></svg>`;

let mermaid;
let blobs;
beforeEach(() => {
  installBrowser();
  mermaid = {
    initialize: vi.fn(),
    render: vi.fn(async () => ({ svg: `<svg id="d" width="100%" xmlns="${SVG_NS}" viewBox="0 0 300 150"><text>开始</text></svg>` })),
    mermaidAPI: { getDiagramFromText: vi.fn(async () => ({ db: {} })) },
  };
  setMermaidImport(async () => ({ default: mermaid }));
  blobs = [];
  URL.createObjectURL = vi.fn((blob) => `blob:http://localhost/${blobs.push(blob)}`);
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    if (url === `/api/attachments/${FILE_ID}`) return { ok: true, text: async () => DRAWING };
    throw new Error(`no network here: ${url}`);
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  setMermaidImport(null);
  delete URL.createObjectURL;
  delete URL.revokeObjectURL;
});

const chat = () =>
  syncOf(
    [direct(D1, ANN, { lastSeq: 3, readSeq: 3 })],
    [
      wire(D1, 1, ANN, "流程如下\n```mermaid\ngraph TD\n  A[开始] --> B[结束]\n```\n对吗？"),
      wire(D1, 2, ANN, "", { kind: "file", attachment: { id: FILE_ID, name: "草图.svg", size: DRAWING.length, inline: false, mime: "application/octet-stream" } }),
      wire(D1, 3, ANN, "好的"),
    ],
  );
const item = (seq) => document.querySelector(`ol.messages li.msg[data-msg="m${seq}"]`);

describe("pictures made from source in a conversation", () => {
  it("a person's Mermaid fence and their .svg file are drawn; the rest of the text is as ever", async () => {
    await openApp({ sync: chat });
    await click(screen.getByText("小安", { selector: ".list-col .row-name" }));
    await flush();
    const text = item(1);
    expect(text.querySelector(".bubble .diagram-open img").getAttribute("src")).toMatch(/^blob:/);
    expect(text.querySelector(".bubble").textContent).toContain("流程如下");
    expect(text.querySelector(".bubble").textContent).toContain("对吗？");
    expect(mermaid.render).toHaveBeenCalledTimes(1);
    const file = item(2);
    expect(file.querySelector(".diagram-open img").getAttribute("alt")).toBe("草图.svg");
    expect(file.querySelector(".file-card")).toBeNull();
    expect(globalThis.fetch).toHaveBeenCalledWith(`/api/attachments/${FILE_ID}`, expect.objectContaining({ credentials: "same-origin" }));
    for (const blob of blobs) expect(blob.type).toBe("image/svg+xml");
    expect(document.querySelector("ol.messages svg:not(.lucide)")).toBeNull();
  });

  it("my cards are readable in history, only arriving bars grow and the list and quote have labels", async () => {
    const text = "```ratings\n公园|很高\n```\n```layers\n上\n下\n```";
    const sync = () => syncOf([direct(D1, ANN, { lastSeq: 1, readSeq: 1 })], [wire(D1, 1, ME_ID, text)]);
    const { transport } = await openApp({ sync });
    await click(screen.getByText("小安", { selector: ".list-col .row-name" }));
    expect(item(1).classList.contains("mine")).toBe(true);
    expect(within(item(1)).getByRole("list", { name: "分层图" })).toBeTruthy();
    expect(item(1).querySelector("[data-grow]")).toBeNull();
    const replyTo = { visible: true, seq: 1, senderId: ME_ID, kind: "text", text };
    await push(transport, { type: "message", message: wire(D1, 2, ANN, text, { replyTo }) });
    await flush();
    expect(item(2).querySelector("blockquote span").textContent).toBe("[评分]\n[分层图]");
    expect(document.querySelector(".list-col .row-preview").textContent).toBe("[评分]\n[分层图]");
    const list = within(item(2)).getByRole("list", { name: "评分" });
    expect(list.hasAttribute("data-grow")).toBe(true);
    // React listens for the prefixed event where AnimationEvent is missing (jsdom).
    fireEvent(list.querySelector("i"), new Event("webkitAnimationEnd", { bubbles: true }));
    fireEvent.animationEnd(list.querySelector("i"));
    fireEvent.scroll(document.querySelector("ol.messages"));
    await push(transport, { type: "message", message: wire(D1, 3, ANN, "好") });
    await flush();
    expect(item(2).querySelector("[data-grow]")).toBeNull();
  });

  it("a tap opens the picture viewer: the picture on the page's surface, who sent it, and 下载 as an .svg", async () => {
    await openApp({ sync: chat });
    await click(screen.getByText("小安", { selector: ".list-col .row-name" }));
    await flush();
    const opener = item(1).querySelector(".diagram-open");
    await click(opener);
    const viewer = dialog();
    expect(viewer).not.toBeNull();
    const img = viewer.querySelector(".viewer-img");
    expect(img.getAttribute("src")).toBe(opener.querySelector("img").getAttribute("src"));
    expect(img.hasAttribute("data-surface")).toBe(true);
    expect(viewer.querySelector(".viewer-who").textContent).toBe("小安");
    const save = within(viewer).getByRole("link", { name: "下载 图.svg" });
    expect(save.getAttribute("href")).toMatch(/^blob:/);
    expect(save.getAttribute("download")).toBe("图.svg");
    await click(within(viewer).getByRole("button", { name: "关闭" }));
    expect(dialog()).toBeNull();
  });
});
