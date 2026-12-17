// @vitest-environment jsdom
// Pictures made from source (design 2026-12-10, slice 2; ui/DiagramBlock.jsx, ui/diagramSource.js, ui/mermaidRender.js): a closed
// `svg` or `mermaid` fence — in an Agent's text and in a person's — and an `.svg` file are shown as pictures, always through an <img>
// whose source is a blob of SVG, never as markup in the page; 看代码 and 复制 under them; a source that is not drawn stays code with
// one quiet line; a fence still being written is code; Mermaid is loaded only when a message needs it. jsdom draws nothing: Mermaid is
// a stand-in here (its real API: tests/diagrams-mermaid.test.js), and a picture's load or failure is an event the test fires.
import "./markdown-ready.js";
import React from "react";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { AgentText, StreamingAgentText } from "../src/ui/AgentText.jsx";
import { DIAGRAM_FAILED, DiagramBlock, SvgFile, TextWithDiagrams } from "../src/ui/DiagramBlock.jsx";
import { DIAGRAM_BOX, MERMAID_MAX_CHARS, SVG_MAX_BYTES, diagramBox, diagramKind, diagramParts, mermaidPicture, svgPicture, svgRoot } from "../src/ui/diagramSource.js";
import { MERMAID_FAILED, mermaidConfig, renderMermaid, setMermaidImport } from "../src/ui/mermaidRender.js";
import { themeState } from "../src/ui/theme.js";
import { settle, useWorkers } from "./markdown-worker.js";

const SVG_NS = "http://www.w3.org/2000/svg";
const DRAWING = `<svg xmlns="${SVG_NS}" width="200" height="100" viewBox="0 0 200 100"><rect width="200" height="100" fill="#e66"/><text x="10" y="50">图</text></svg>`;
/**
 * What Mermaid hands over, as the page's HTML serializer writes it: a width of 100%, `&nbsp;`, a `<br>` in a label's HTML — not XML as it
 * stands (`fill` stands for the theme's colours).
 */
const mermaidOut = (fill = "#eee") =>
  `<svg id="haiyo-diagram-1" width="100%" xmlns="${SVG_NS}" xmlns:xlink="http://www.w3.org/1999/xlink" style="max-width: 240px;" viewBox="-8 -8 240 120" role="graphics-document document"><style>#haiyo-diagram-1 .node rect{fill:${fill};}</style><g><text x="0" y="20">开始&nbsp;A</text><foreignObject width="40" height="20"><div xmlns="http://www.w3.org/1999/xhtml">一<br>二</div></foreignObject><use xlink:href="#m"/></g></svg>`;
const MERMAID_OUT = mermaidOut();
const FLOW = "graph TD\n  A[开始] --> B[结束]";

/** Mermaid as the client calls it; `fail`: what its drawing throws; `parsed`: its own parse of the diagram. */
function fakeMermaid({ svg = null, fail = null, parsed = { db: {} }, parseFails = null } = {}) {
  let theme = "default";
  return {
    initialize: vi.fn((config) => {
      theme = config.themeVariables.darkMode ? "dark" : "light";
    }),
    render: vi.fn(async () => {
      if (fail) throw fail;
      return { svg: svg ?? mermaidOut(theme === "dark" ? "#333" : "#eee"), diagramType: "flowchart-v2" };
    }),
    mermaidAPI: {
      getDiagramFromText: vi.fn(async () => {
        if (parseFails) throw parseFails;
        return parsed;
      }),
    },
  };
}

let mermaid;
let loads;
let blobs;
let revoked;
let markup;
beforeEach(() => {
  useWorkers();
  mermaid = fakeMermaid();
  loads = vi.fn(async () => ({ default: mermaid }));
  setMermaidImport(loads);
  blobs = [];
  revoked = [];
  URL.createObjectURL = vi.fn((blob) => `blob:http://localhost/${blobs.push(blob)}`);
  URL.revokeObjectURL = vi.fn((url) => revoked.push(url));
  // Whatever writes markup into a page: never called for these pictures.
  markup = [
    vi.spyOn(Element.prototype, "innerHTML", "set"),
    vi.spyOn(Element.prototype, "outerHTML", "set"),
    vi.spyOn(Element.prototype, "insertAdjacentHTML"),
    vi.spyOn(Range.prototype, "createContextualFragment"),
    vi.spyOn(document, "write"),
  ];
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  setMermaidImport(null);
  delete URL.createObjectURL;
  delete URL.revokeObjectURL;
});

/** Lets the worker's answers, Mermaid's turns (a zero timer each) and React's updates all run. */
async function drain() {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await settle();
  }
}
const inBubble = (node) => <div className="bubble">{node}</div>;
async function showAgent(text) {
  const { container } = render(inBubble(<AgentText text={text} />));
  await drain();
  return container.firstChild;
}
const fence = (lang, body) => `\`\`\`${lang}\n${body}\n\`\`\``;
const pictureOf = (root) => root.querySelector(".diagram-open img");
const blobText = (i) => blobs[i].text();

/**
 * A drawn picture as the page holds it: one <img> whose source is a blob: address of an `image/svg+xml` blob, alone in its box; no inline
 * SVG, object, embed, iframe, script or style anywhere under `root`, and nothing ever written into the page as markup.
 */
function expectPictureOnly(root) {
  const imgs = [...root.querySelectorAll("img")];
  expect(imgs.length).toBeGreaterThan(0);
  for (const img of imgs) {
    expect(img.getAttribute("src")).toMatch(/^blob:/);
    expect(img.parentElement.matches("button.diagram-open")).toBe(true);
    expect(img.parentElement.children).toHaveLength(1);
  }
  for (const blob of blobs) expect(blob.type).toBe("image/svg+xml");
  expect(root.querySelector("svg, object, embed, iframe, frame, script, style, foreignObject, math, template")).toBeNull();
  for (const el of root.querySelectorAll("*")) for (const attr of el.attributes) expect(attr.name.startsWith("on"), `${el.tagName} ${attr.name}`).toBe(false);
  for (const spy of markup) expect(spy).not.toHaveBeenCalled();
}

describe("an svg fence", () => {
  it("in an Agent's text is the drawing: an <img> of a blob of the SVG, in a box of its own shape", async () => {
    const bubble = await showAgent(`看这个：\n\n${fence("svg", DRAWING)}\n\n好看吗`);
    const img = pictureOf(bubble);
    expect(img.getAttribute("alt")).toBe("SVG 图");
    expect(await blobText(0)).toBe(`${DRAWING}\n`);
    const box = img.parentElement;
    expect(box.style.width).toBe("200px");
    expect(box.style.aspectRatio).toBe("200 / 100");
    // (The text around it is Markdown as ever.)
    expect(bubble.querySelectorAll(".md p")).toHaveLength(2);
    expectPictureOnly(bubble);
  });

  it("看代码 shows its source as code and 看图 the picture again; 复制 copies the source", async () => {
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const bubble = await showAgent(fence("svg", DRAWING));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "看代码" })));
    expect(pictureOf(bubble)).toBeNull();
    expect(bubble.querySelector(".diagram pre > code").textContent).toBe(`${DRAWING}\n`);
    // (The source's 复制 is the one under it: the code block draws none of its own here.)
    expect(bubble.querySelectorAll("button.md-copy")).toHaveLength(0);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "复制" })));
    expect(writeText).toHaveBeenCalledWith(`${DRAWING}\n`);
    expect(screen.getByRole("button", { name: "已复制" })).toBeTruthy();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "看图" })));
    expect(pictureOf(bubble).getAttribute("src")).toMatch(/^blob:/);
    expectPictureOnly(bubble);
  });

  it("gets the SVG namespace (and XLink's) when it does not declare them, as a file of its own needs", async () => {
    await showAgent(fence("svg", '<svg viewBox="0 0 10 20"><use xlink:href="#a"/></svg>'));
    expect(await blobText(0)).toBe(`<svg xmlns="${SVG_NS}" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 10 20"><use xlink:href="#a"/></svg>\n`);
  });

  it.each([
    ["not an SVG", "<div>你好</div>"],
    ["a script, not an SVG", "<script>alert(1)</script>"],
    ["empty", ""],
    ["an unfinished start tag", '<svg viewBox="0 0 1 1"'],
  ])("that is %s stays code, with one quiet line", async (_, body) => {
    const bubble = await showAgent(fence("svg", body));
    expect(bubble.querySelector("img")).toBeNull();
    expect(bubble.querySelector(".diagram pre > code").textContent).toBe(body === "" ? "" : `${body}\n`);
    expect(bubble.querySelector(".diagram-note").textContent).toBe(DIAGRAM_FAILED);
    expect(bubble.querySelectorAll(".diagram-note")).toHaveLength(1);
    // (Its code block is the usual one, with its own 复制.)
    expect(bubble.querySelector(".md-code > button.md-copy")).not.toBeNull();
    expect(blobs).toHaveLength(0);
  });

  it("that the browser cannot draw (its <img> fails to load) becomes code with the quiet line, its blob given back", async () => {
    const bubble = await showAgent(fence("svg", '<svg xmlns="http://www.w3.org/2000/svg"><rect></svg>'));
    await act(async () => fireEvent.error(pictureOf(bubble)));
    expect(bubble.querySelector("img")).toBeNull();
    expect(bubble.querySelector(".diagram-note").textContent).toBe(DIAGRAM_FAILED);
    expect(revoked).toEqual(["blob:http://localhost/1"]);
  });

  it("over 512 KiB stays code (also when it is only its characters that are many bytes)", () => {
    const big = `<svg xmlns="${SVG_NS}"><desc>${"x".repeat(SVG_MAX_BYTES)}</desc></svg>`;
    const wide = `<svg xmlns="${SVG_NS}"><desc>${"图".repeat(Math.ceil(SVG_MAX_BYTES / 3) + 1)}</desc></svg>`;
    for (const source of [big, wide]) {
      const { container } = render(<DiagramBlock kind="svg" source={source} />);
      expect(container.querySelector("img")).toBeNull();
      expect(container.querySelector(".diagram-note").textContent).toBe(DIAGRAM_FAILED);
      cleanup();
    }
    expect(blobs).toHaveLength(0);
  });

  it("its blob is given back when the picture goes", async () => {
    const { unmount } = render(<DiagramBlock kind="svg" source={DRAWING} />);
    await drain();
    expect(blobs).toHaveLength(1);
    unmount();
    expect(revoked).toEqual(["blob:http://localhost/1"]);
  });

  it("an SVG that says no size holds a box until it has loaded, then takes the shape it loaded in", async () => {
    const { container } = render(<DiagramBlock kind="svg" source={`<svg xmlns="${SVG_NS}"><circle r="5"/></svg>`} />);
    await drain();
    const box = container.querySelector(".diagram-open");
    expect([box.style.width, box.style.aspectRatio]).toEqual(["280px", "3 / 2"]);
    const img = box.querySelector("img");
    Object.defineProperty(img, "naturalWidth", { value: 300 });
    Object.defineProperty(img, "naturalHeight", { value: 150 });
    await act(async () => fireEvent.load(img));
    expect([box.style.width, box.style.aspectRatio]).toEqual(["300px", "300 / 150"]);
  });
});

describe("a mermaid fence", () => {
  it("is drawn by Mermaid (strict, no HTML labels, not on load, the page's theme) and shown as any picture: an <img> of a blob", async () => {
    const bubble = await showAgent(`流程：\n\n${fence("mermaid", FLOW)}`);
    expect(loads).toHaveBeenCalledTimes(1);
    const config = mermaid.initialize.mock.calls[0][0];
    expect(config).toMatchObject({ securityLevel: "strict", startOnLoad: false, htmlLabels: false, theme: "base", suppressErrorRendering: true, maxTextSize: MERMAID_MAX_CHARS });
    expect(config.secure).toEqual(expect.arrayContaining(["securityLevel", "htmlLabels", "maxTextSize", "maxEdges"]));
    expect(mermaid.mermaidAPI.getDiagramFromText).toHaveBeenCalledWith(`${FLOW}\n`);
    const [id, source, stage] = mermaid.render.mock.calls[0];
    expect(id).toMatch(/^haiyo-diagram-\d+$/);
    expect(source).toBe(`${FLOW}\n`);
    expect(stage.className).toBe("diagram-stage");
    // (The stage Mermaid drew on is gone once nothing is being drawn.)
    expect(stage.isConnected).toBe(false);
    const img = pictureOf(bubble);
    expect(img.getAttribute("alt")).toBe("Mermaid 图");
    expect(img.parentElement.style.aspectRatio).toBe("240 / 120");
    expectPictureOnly(bubble);
  });

  it("its picture is well-formed XML with its own size (Mermaid's HTML serialization read by an inert document, written back as XML)", async () => {
    await showAgent(fence("mermaid", FLOW));
    const svg = await blobText(0);
    const doc = new DOMParser().parseFromString(svg, "image/svg+xml");
    expect(doc.querySelector("parsererror")).toBeNull();
    expect(doc.documentElement.namespaceURI).toBe(SVG_NS);
    expect([doc.documentElement.getAttribute("width"), doc.documentElement.getAttribute("height")]).toEqual(["240", "120"]);
    expect(doc.querySelector("text").textContent).toBe("开始\u00a0A");
    const label = doc.querySelector("foreignObject div");
    expect(label.namespaceURI).toBe("http://www.w3.org/1999/xhtml");
    expect([...label.childNodes].map((node) => node.nodeName.toLowerCase())).toEqual(["#text", "br", "#text"]);
    expect(doc.querySelector("use").getAttributeNS("http://www.w3.org/1999/xlink", "href")).toBe("#m");
  });

  it.each([
    ["Mermaid cannot draw it", { fail: new Error("Parse error on line 2") }],
    ["Mermaid cannot parse it", { parseFails: new Error("No diagram type detected") }],
    ["it would fetch a picture while drawing (a node's img)", { parsed: { db: { getVertices: () => new Map([["A", { id: "A", img: "/api/me" }]]) } } }],
    ["it would fetch a picture while drawing (an actor's icon)", { parsed: { db: { getActors: () => new Map([["a", { properties: { icon: "/x.png" } }]]) } } }],
    ["what it draws is not an SVG", { svg: "<div>no</div>" }],
  ])("stays code with the quiet line when %s", async (_, behaviour) => {
    mermaid = fakeMermaid(behaviour);
    setMermaidImport(async () => ({ default: mermaid }));
    const bubble = await showAgent(fence("mermaid", FLOW));
    expect(bubble.querySelector("img")).toBeNull();
    expect(bubble.querySelector(".diagram pre > code").textContent).toBe(`${FLOW}\n`);
    expect(bubble.querySelector(".diagram-note").textContent).toBe(DIAGRAM_FAILED);
    if (behaviour.parsed) expect(mermaid.render).not.toHaveBeenCalled();
    expect(blobs).toHaveLength(0);
  });

  it("stays code with the quiet line when Mermaid cannot be loaded", async () => {
    setMermaidImport(async () => {
      throw new Error("Failed to fetch dynamically imported module");
    });
    const bubble = await showAgent(fence("mermaid", FLOW));
    expect(bubble.querySelector(".diagram-note").textContent).toBe(DIAGRAM_FAILED);
  });

  it(`over ${MERMAID_MAX_CHARS} characters, or empty, is not given to Mermaid at all`, async () => {
    for (const source of [`graph TD\n${"  A-->B\n".repeat(MERMAID_MAX_CHARS / 8)}`, "  \n"]) {
      const { container } = render(<DiagramBlock kind="mermaid" source={source} />);
      await drain();
      expect(container.querySelector(".diagram-note").textContent).toBe(DIAGRAM_FAILED);
      cleanup();
    }
    expect(loads).not.toHaveBeenCalled();
  });

  it("a drawing that takes too long is given up: the block stays code", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    mermaid.render.mockImplementation(() => new Promise(() => {}));
    const { container } = render(<DiagramBlock kind="mermaid" source={FLOW} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3999);
    });
    expect(container.querySelector(".diagram-note")).toBeNull();
    expect(container.querySelector(".diagram-open[data-waiting]")).not.toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2);
    });
    expect(container.querySelector(".diagram-note").textContent).toBe(DIAGRAM_FAILED);
  });

  it("is drawn once per source and theme, one at a time: the same diagram twice draws once; a picture kept is shown at once", async () => {
    render(
      <>
        <DiagramBlock kind="mermaid" source={FLOW} />
        <DiagramBlock kind="mermaid" source={FLOW} />
        <DiagramBlock kind="mermaid" source="graph LR\n  X-->Y" />
      </>,
    );
    await drain();
    expect(mermaid.render).toHaveBeenCalledTimes(2);
    expect(document.querySelectorAll(".diagram-open img")).toHaveLength(3);
    cleanup();
    render(<DiagramBlock kind="mermaid" source={FLOW} />);
    expect(document.querySelector(".diagram-open img")).not.toBeNull();
    expect(mermaid.render).toHaveBeenCalledTimes(2);
  });

  it("follows the dark theme: drawn again with Mermaid's dark theme, the light picture shown until then", async () => {
    const { container } = render(<DiagramBlock kind="mermaid" source={FLOW} />);
    await drain();
    expect(mermaid.initialize).toHaveBeenLastCalledWith(expect.objectContaining({ theme: "base", themeVariables: expect.objectContaining({ darkMode: false }) }));
    try {
      act(() => themeState().set("dark"));
      expect(container.querySelector(".diagram-open img")).not.toBeNull();
      await drain();
      expect(mermaid.initialize).toHaveBeenLastCalledWith(expect.objectContaining({ theme: "base", themeVariables: expect.objectContaining({ darkMode: true }) }));
      expect(mermaid.render).toHaveBeenCalledTimes(2);
      expect(blobs).toHaveLength(2);
    } finally {
      act(() => themeState().set("system"));
    }
  });

  it("while it is being drawn, its box is held (and 看代码 already works)", async () => {
    let finish;
    mermaid.render.mockImplementation(() => new Promise((resolve) => (finish = resolve)));
    const { container } = render(<DiagramBlock kind="mermaid" source={FLOW} />);
    await drain();
    const box = container.querySelector(".diagram-open");
    expect(box.hasAttribute("data-waiting")).toBe(true);
    expect(box.disabled).toBe(true);
    expect([box.style.width, box.style.aspectRatio]).toEqual(["280px", "3 / 2"]);
    await act(async () => finish({ svg: MERMAID_OUT }));
    await drain();
    expect(container.querySelector(".diagram-open img")).not.toBeNull();
  });
});

describe("Mermaid is loaded only when a message needs it", () => {
  it("not for texts without a diagram (code of other languages, a person's text, a plain Agent text)", async () => {
    await showAgent(`# 标题\n\n${fence("js", "const a = 1;")}\n\n${fence("svg", DRAWING)}`);
    render(inBubble(<TextWithDiagrams text={`普通的话\n${fence("python", "print(1)")}`} mentions={[]} />));
    await drain();
    expect(loads).not.toHaveBeenCalled();
  });

  it("the first Mermaid block loads it, once for the page", async () => {
    await showAgent(fence("mermaid", FLOW));
    await showAgent(fence("mermaid", "graph LR\n  X-->Y"));
    expect(loads).toHaveBeenCalledTimes(1);
  });

  it("its import is its own: nothing outside ui/mermaidRender.js imports Mermaid, and that only by import()", () => {
    const own = readFileSync("src/ui/mermaidRender.js", "utf8");
    expect(own).toMatch(/import\("mermaid"\)/);
    expect(own).not.toMatch(/^import[^;]*from\s*"mermaid"/m);
  });
});

describe("a reply being written", () => {
  it("shows a mermaid fence still open as code, and the picture once the fence is closed", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const step = async (ms = 400) => {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
      await settle();
    };
    const open = `看图：\n\n\`\`\`mermaid\n${FLOW}`;
    const { container, rerender } = render(inBubble(<StreamingAgentText text={open} />));
    await step();
    expect(container.querySelector(".md pre > code").textContent).toContain("graph TD");
    expect(container.querySelector(".diagram, img")).toBeNull();
    rerender(inBubble(<StreamingAgentText text={`${open}\n\`\`\``} />));
    await step();
    await step();
    expect(loads).toHaveBeenCalledTimes(1);
    expect(pictureOf(container)).not.toBeNull();
    // (More text after it does not draw it again.)
    rerender(inBubble(<StreamingAgentText text={`${open}\n\`\`\`\n\n完`} />));
    await step();
    await step();
    expect(mermaid.render).toHaveBeenCalledTimes(1);
    expect(pictureOf(container)).not.toBeNull();
  });

  it("an svg fence still open is code, never a picture", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { container } = render(inBubble(<StreamingAgentText text={`\`\`\`svg\n${DRAWING}`} />));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    await settle();
    expect(container.querySelector(".md pre > code").textContent).toContain("<svg");
    expect(container.querySelector("img, .diagram")).toBeNull();
    expect(blobs).toHaveLength(0);
  });
});

describe("a person's text", () => {
  it("draws its closed diagram fences, the rest plain as ever (no Markdown), its mentions outside them still tags", async () => {
    const text = `@小安 你看 **这个**\n\`\`\`mermaid\n${FLOW}\n\`\`\`\n然后\n\`\`\`svg\n${DRAWING}\n\`\`\`\n完`;
    const { container } = render(inBubble(<TextWithDiagrams text={text} mentions={[{ id: "00000000-0000-4000-8000-0000000000a2", start: 0, length: 3 }]} />));
    await drain();
    const bubble = container.firstChild;
    expect(bubble.querySelectorAll(".diagram-open img")).toHaveLength(2);
    expect(bubble.querySelector(".mention [aria-hidden]").textContent).toBe("@小安");
    // (The line breaks on either side of a fence are the picture's edges, not blank lines.)
    const words = bubble.cloneNode(true);
    for (const el of words.querySelectorAll(".sr-only, .diagram")) el.remove();
    expect(words.textContent).toBe("@小安 你看 **这个**然后完");
    expect(bubble.querySelector("strong")).toBeNull();
    expect(mermaid.render.mock.calls[0][1]).toBe(FLOW);
    expect(await blobText(blobs.length - 1)).toBeTruthy();
    expectPictureOnly(bubble);
  });

  it("a fence still open, or a diagram's opening inside another fence, is text", async () => {
    for (const text of [`\`\`\`mermaid\n${FLOW}`, `\`\`\`\`text\n\`\`\`svg\n${DRAWING}\n\`\`\`\n\`\`\`\``]) {
      const { container } = render(inBubble(<TextWithDiagrams text={text} mentions={[]} />));
      await drain();
      expect(container.textContent).toBe(text);
      expect(container.querySelector(".diagram")).toBeNull();
      cleanup();
    }
    expect(loads).not.toHaveBeenCalled();
  });
});

describe("an .svg file", () => {
  const URL_OF = "/api/attachments/00000000-0000-4000-8000-00000000f001";
  const fetched = (text, ok = true) => vi.spyOn(globalThis, "fetch").mockImplementation(async () => ({ ok, text: async () => text }));

  it("is fetched (it is served as a download) and shown as the drawing, with its name and 下载 under it", async () => {
    const fetches = fetched(DRAWING);
    const { container } = render(<SvgFile name="流程.svg" size={DRAWING.length} url={URL_OF} mime="application/octet-stream" />);
    await drain();
    expect(fetches).toHaveBeenCalledWith(URL_OF, expect.objectContaining({ credentials: "same-origin" }));
    const img = pictureOf(container);
    expect(img.getAttribute("alt")).toBe("流程.svg");
    expect(await blobText(0)).toBe(DRAWING);
    expect(container.querySelector(".diagram-name").textContent).toBe("流程.svg");
    const save = screen.getByRole("link", { name: /^下载 流程\.svg/ });
    expect(save.getAttribute("href")).toBe(URL_OF);
    expect(save.getAttribute("download")).toBe("流程.svg");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "看代码" })));
    expect(container.querySelector("pre > code").textContent).toBe(DRAWING);
    expect(container.querySelector(".file-card")).toBeNull();
    for (const spy of markup) expect(spy).not.toHaveBeenCalled();
  });

  it.each([
    ["is not an SVG inside", () => fetched("PNG\u0000\u0001")],
    ["cannot be fetched", () => fetched("", false)],
    ["fails on the way", () => vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("offline"))],
  ])("that %s is its file card", async (_, setUp) => {
    setUp();
    const { container } = render(<SvgFile name="x.svg" size={10} url={URL_OF} />);
    await drain();
    expect(container.querySelector("a.file-card-link")).not.toBeNull();
    expect(container.querySelector("img")).toBeNull();
  });

  it("that the browser cannot draw is its file card", async () => {
    fetched(DRAWING);
    const { container } = render(<SvgFile name="x.svg" size={10} url={URL_OF} />);
    await drain();
    await act(async () => fireEvent.error(pictureOf(container)));
    expect(container.querySelector("a.file-card-link")).not.toBeNull();
  });

  it("over 512 KiB, still being sent, or not named .svg is its file card, and nothing is fetched", async () => {
    const fetches = fetched(DRAWING);
    for (const props of [{ name: "big.svg", size: SVG_MAX_BYTES + 1, url: URL_OF }, { name: "x.svg", size: 10, url: null, upload: { progress: 0.5 } }, { name: "x.svg.txt", size: 10, url: URL_OF }]) {
      const { container } = render(<SvgFile {...props} />);
      await drain();
      expect(container.querySelector(".file-card")).not.toBeNull();
      cleanup();
    }
    expect(fetches).not.toHaveBeenCalled();
  });
});

describe("what a source is (ui/diagramSource.js)", () => {
  it("a fence is a picture by its language, whatever its case", () => {
    expect(diagramKind(["language-mermaid"])).toBe("mermaid");
    expect(diagramKind(["hljs", "language-SVG"])).toBe("svg");
    expect(diagramKind(["language-xml"])).toBeNull();
    expect(diagramKind(undefined)).toBeNull();
  });

  it("the root tag is found after a prolog, comments and a doctype, or not at all", () => {
    const prolog = `<?xml version="1.0"?>\n<!-- a > b -->\n<!DOCTYPE svg [<!ENTITY a "b>">]>\n<svg width='3' height="4" viewBox="0 0 3 4">`;
    expect(Object.fromEntries(svgRoot(prolog).attrs)).toEqual({ width: "3", height: "4", viewBox: "0 0 3 4" });
    expect(svgRoot("<svgx/>")).toBeNull();
    expect(svgRoot("<html><svg/></html>")).toBeNull();
    expect(svgRoot('<svg a="1')).toBeNull();
    expect(svgRoot("<!-- never ends <svg/>")).toBeNull();
  });

  it("its size: width and height in pixels, else from the viewBox (scaled by the one length given), else none", () => {
    const size = (tag) => {
      const p = svgPicture(`${tag}</svg>`);
      return p && [p.width, p.height];
    };
    expect(size('<svg width="20px" height="10">')).toEqual([20, 10]);
    expect(size('<svg viewBox="0,0,30,15">')).toEqual([30, 15]);
    expect(size('<svg width="60" viewBox="0 0 30 15">')).toEqual([60, 30]);
    expect(size('<svg width="100%" viewBox="0 0 30 15">')).toEqual([30, 15]);
    expect(size('<svg width="10cm">')).toEqual([null, null]);
    expect(svgPicture("\uFEFF  \n<svg/>").svg).toBe(`<svg xmlns="${SVG_NS}"/>`);
  });

  it("its box: its own size, at most 400 tall, never cut; a tiny one not shrunk below its own width", () => {
    expect(diagramBox({ width: 200, height: 100 })).toEqual({ width: 200, ratio: "200 / 100" });
    expect(diagramBox({ width: 100, height: 800 })).toEqual({ width: 96, ratio: "100 / 800" });
    expect(diagramBox({ width: 1000, height: 800 })).toEqual({ width: 500, ratio: "1000 / 800" });
    expect(diagramBox({ width: 40, height: 4000 }).width).toBe(40);
    expect(DIAGRAM_BOX.maxHeight).toBe(400);
    expect(diagramBox({ width: 0, height: 1 })).toBeNull();
  });

  it("Mermaid's output that is not one SVG root is no picture", () => {
    expect(mermaidPicture("<div><svg/></div>")).toBeNull();
    expect(mermaidPicture("")).toBeNull();
    expect(mermaidPicture(`<svg xmlns="${SVG_NS}" viewBox="0 0 5 5"></svg>`).width).toBe(5);
  });

  it("a person's fences, by Markdown's rule: tildes, a longer closing, indentation taken off, a closing with words is not one", () => {
    expect(diagramParts("plain")).toBeNull();
    expect(diagramParts("```js\nx\n```")).toBeNull();
    expect(diagramParts("a\n~~~~ SVG extra\n  <svg/>\n~~~\n~~~~~\nb")).toEqual([
      { start: 0, text: "a" },
      { start: 2, kind: "svg", source: "  <svg/>\n~~~" },
      { start: 36, text: "b" },
    ]);
    expect(diagramParts("  ```mermaid\n   A\n  B\n  ```")).toEqual([{ start: 0, kind: "mermaid", source: " A\nB" }]);
    expect(diagramParts("```mermaid\nA\n``` not a close")).toBeNull();
    expect(diagramParts("```mer`maid\nA\n```")).toBeNull();
    expect(diagramParts("x\r\n```svg\r\n<svg/>\r\n```\r\ny")).toEqual([
      { start: 0, text: "x\r" },
      { start: 3, kind: "svg", source: "<svg/>" },
      { start: 24, text: "y" },
    ]);
  });

  it("Mermaid's settings: strict, not on load, no HTML labels (secured), text in the journey and timeline as SVG text, the theme", () => {
    for (const theme of ["light", "dark"]) {
      const config = mermaidConfig(theme);
      expect(config).toMatchObject({ securityLevel: "strict", startOnLoad: false, htmlLabels: false, theme: "base", themeVariables: { darkMode: theme === "dark" }, layout: "dagre" });
      expect(config.secure).toContain("htmlLabels");
      expect(config.journey.textPlacement).toBe("tspan");
      expect(config.timeline.textPlacement).toBe("tspan");
    }
  });

  it("an empty or oversized Mermaid source is refused without loading Mermaid", async () => {
    expect(await renderMermaid("", "light")).toBe(MERMAID_FAILED);
    expect(await renderMermaid("x".repeat(MERMAID_MAX_CHARS + 1), "light")).toBe(MERMAID_FAILED);
    expect(loads).not.toHaveBeenCalled();
  });
});

describe("no markup is ever put into the page for a picture", () => {
  /** The code of a module without its comments (they say what is never done, in words). */
  const code = (file) => readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
  it.each(["src/ui/DiagramBlock.jsx", "src/ui/diagramSource.js", "src/ui/mermaidRender.js"])("%s uses none of the ways markup reaches a page", (file) => {
    const source = code(file);
    for (const banned of [/dangerouslySetInnerHTML/, /\.innerHTML/, /\.outerHTML/, /insertAdjacentHTML/, /createContextualFragment/, /document\.write/, /<object/i, /<embed/i, /<iframe/i, /<svg[\s>]/, /createElementNS/, /createElement\(\s*["'`](?:iframe|object|embed|svg|script)/]) {
      expect(source, `${file}: ${banned}`).not.toMatch(banned);
    }
  });

  it("an Agent's text with every kind of picture holds only <img>s of blobs (and its buttons)", async () => {
    const bubble = await showAgent([fence("svg", DRAWING), fence("mermaid", FLOW), fence("svg", '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(2)</script><image href="https://evil.example/x.png"/></svg>')].join("\n\n"));
    expect(bubble.querySelectorAll(".diagram-open img")).toHaveLength(3);
    // (The script and the outside picture are inside the third blob: inert there, by the browser's rules for a picture.)
    const texts = await Promise.all(blobs.map((blob) => blob.text()));
    expect(texts.filter((text) => text.includes("<script>alert(2)</script>"))).toHaveLength(1);
    expectPictureOnly(bubble);
  });
});

describe("display cards", () => {
  it("shows every rating as selectable words with an opinion and a decorative bar", async () => {
    const bubble = await showAgent(fence("ratings", "湖边|很高|近\n长街｜较高\n西山|中等\n展馆|较低\n山顶|很低"));
    const list = screen.getByRole("list", { name: "评分" });
    expect(screen.getAllByRole("listitem")).toHaveLength(5);
    expect(list.textContent).toContain("湖边很高近");
    expect([...list.querySelectorAll('[aria-hidden="true"] i')].map((bar) => bar.style.width)).toEqual(["100%", "80%", "60%", "40%", "20%"]);
    expect(bubble.textContent).toContain("这是 Agent 的看法");
    expect(bubble.querySelector("img, a, pre, button")).toBeNull();
  });

  it("a person's layers have named main rows and inert text, and a written note replaces the default", () => {
    const url = "https://example.test/a";
    const text = [fence("layers", "上|旁\n* 后厨：出菜 [备菜,炒菜]\n" + url), fence("ratings", "甲|很高\n注：我觉得")].join("\n");
    const { container } = render(<TextWithDiagrams text={text} />);
    expect(screen.getByRole("list", { name: "分层图" })).toBeTruthy();
    expect(screen.getByRole("group", { name: "第 2 层，主要层" }).textContent).toBe("后厨出菜备菜炒菜");
    expect(screen.getByText(url)).toBeTruthy();
    expect(container.querySelector("a, img, input, pre")).toBeNull();
    expect(container.textContent).toContain("我觉得");
    expect(container.textContent).not.toContain("这是 Agent 的看法");
  });

  it.each([["ratings", "甲|很高\n乙|6"], ["layers", "上\n下|"]])("leaves the whole invalid %s fence as ordinary code", async (kind, body) => {
    const bubble = await showAgent(fence(kind, body));
    expect(bubble.querySelector("pre > code").textContent.trim()).toBe(body);
    expect(bubble.querySelector("ul, ol, img")).toBeNull();
    expect(loads).not.toHaveBeenCalled();
  });

  it.each([["ratings", "甲|很高", "评分"], ["layers", "上\n下", "分层图"]])("waits for a closing %s fence and keeps the card through the handover", async (kind, body, name) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const text = fence(kind, body);
    const { container, rerender } = render(<StreamingAgentText text={text.slice(0, -4)} />);
    const step = async () => {
      await act(async () => { await vi.advanceTimersByTimeAsync(700); });
      await settle();
    };
    await step();
    expect(container.querySelector("pre code").textContent.trim()).toBe(body);
    expect(screen.queryByRole("list", { name })).toBeNull();
    rerender(<StreamingAgentText text={text} />);
    await step();
    const list = () => screen.getByRole("list", { name });
    if (kind === "ratings") expect(list().hasAttribute("data-grow")).toBe(true);
    rerender(<AgentText text={text + "\n\n补充"} id="posted" />);
    // Before a worker or frame can answer, the same card still occupies the bubble.
    expect(list().textContent).toContain(body[0]);
    expect(list().hasAttribute("data-grow")).toBe(false);
    await step();
    expect(list().hasAttribute("data-grow")).toBe(false);
    expect(container.textContent).toContain("补充");
  });
});
