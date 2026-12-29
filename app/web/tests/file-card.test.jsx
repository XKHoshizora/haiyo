// @vitest-environment jsdom
// The file card (src/ui/FileCard.jsx): an icon by kind, the name with its middle elided and its end kept, the size and the
// visibility line, one link for the whole card.
import React from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { FileCard, FileName } from "../src/ui/FileCard.jsx";

afterEach(cleanup);

const URL_OF = "/api/attachments/00000000-0000-4000-8000-0000000000aa";

describe("the card", () => {
  it("is one link that downloads: the name, the size, the visibility line, the secondary button as its look, one tab stop", () => {
    const { container } = render(<FileCard name="季度报告.pdf" size={2048} url={URL_OF} />);
    const card = container.firstElementChild;
    expect(card.tagName).toBe("A");
    expect(card.getAttribute("href")).toBe(URL_OF);
    expect(card.getAttribute("download")).toBe("季度报告.pdf");
    expect(card.getAttribute("aria-label")).toBe("下载 季度报告.pdf，2 KB");
    expect(card.querySelector("strong").textContent).toBe("季度报告.pdf");
    // (Who can see it is not said: whoever is in the chat can send it on.)
    expect(card.querySelector(".file-card-meta").textContent).toBe("2 KB");
    const look = card.querySelector(".btn.btn-ghost.btn-sm");
    expect(look.tagName).toBe("SPAN");
    expect(look.getAttribute("aria-hidden")).toBe("true");
    expect(container.querySelectorAll("a, button, input, [tabindex]")).toHaveLength(1);
    expect(card.querySelector("svg").getAttribute("aria-hidden")).toBe("true");
  });

  it("of a file that opens in the app is two controls: its body opens, 下载 downloads and opens nothing", () => {
    const onOpen = vi.fn();
    const { container } = render(<FileCard name="季度报告.pdf" size={2048} url={URL_OF} onOpen={onOpen} />);
    const card = container.firstElementChild;
    expect(card.tagName).toBe("DIV");
    expect(card.dataset.kind).toBe("pdf");
    const [body, save, ...more] = container.querySelectorAll("a, button, input, [tabindex]");
    expect(more).toEqual([]);
    expect([body.tagName, body.getAttribute("aria-label"), body.getAttribute("aria-haspopup")]).toEqual(["BUTTON", "打开 季度报告.pdf，2 KB", "dialog"]);
    expect(body.querySelector(".file-card-meta").textContent).toBe("2 KB");
    expect([save.tagName, save.getAttribute("href"), save.getAttribute("download"), save.getAttribute("aria-label")]).toEqual(["A", URL_OF, "季度报告.pdf", "下载 季度报告.pdf，2 KB"]);
    save.addEventListener("click", (e) => e.preventDefault()); // (jsdom would try to go there)
    fireEvent.click(save);
    expect(onOpen).not.toHaveBeenCalled();
    fireEvent.click(body);
    expect(onOpen.mock.calls).toEqual([[body]]);
  });

  it("while it is being sent it is not a link: the progress, no download", () => {
    const { container } = render(<FileCard name="a.zip" size={10} upload={{ progress: 0.37 }} />);
    const card = container.firstElementChild;
    expect(card.tagName).toBe("DIV");
    expect(container.querySelector("a")).toBeNull();
    expect(container.querySelector(".btn")).toBeNull();
    expect(container.querySelector("progress").value).toBe(37);
  });

  it.each([
    ["报告.pdf", null, "pdf"],
    ["a.docx", null, "document"],
    ["表.xlsx", null, "spreadsheet"],
    ["a.pptx", null, "slides"],
    ["a.zip", null, "archive"],
    ["歌.mp3", null, "audio"],
    ["a.mp4", null, "video"],
    ["main.py", null, "code"],
    ["photo.heic", null, "image"],
    ["a.exe", null, "other"],
    ["noext", "application/pdf", "pdf"],
    ["x", "image/svg+xml", "image"],
  ])("%s (%s) gets the %s icon", (name, mime, kind) => {
    const { container } = render(<FileCard name={name} size={1} mime={mime} url={URL_OF} />);
    expect(container.firstElementChild.dataset.kind).toBe(kind);
    expect(container.querySelector(`svg.file-icon-${kind}`)).not.toBeNull();
  });
});

describe("the name", () => {
  it("is two parts that read as one name, the whole of it in the title; the tail keeps the extension", () => {
    const name = "第三季度销售数据汇总报告（含各区域明细和同比环比分析）最终修订版.xlsx";
    const { container } = render(<FileName name={name} />);
    const strong = container.querySelector("strong");
    expect(strong.textContent).toBe(name);
    expect(strong.getAttribute("title")).toBe(name);
    const [head, tail] = [...strong.children];
    expect(head.className).toBe("file-name-head");
    expect(tail.className).toBe("file-name-tail");
    expect(tail.textContent.endsWith(".xlsx")).toBe(true);
    expect(head.textContent + tail.textContent).toBe(name);
    expect(head.textContent.startsWith("第三季度")).toBe(true);
  });

  it("is only text: markup in a name stays text", () => {
    const { container } = render(<FileName name="<img src=x onerror=alert(1)>.txt" />);
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("strong").textContent).toBe("<img src=x onerror=alert(1)>.txt");
  });

  it("the stylesheet cuts the head with an ellipsis and never the tail", async () => {
    const { readFileSync } = await import("node:fs");
    const css = readFileSync("src/styles.css", "utf8");
    expect(css).toMatch(/\.file-name-head \{[^}]*text-overflow: ellipsis;[^}]*white-space: nowrap;/);
    expect(css).toMatch(/\.file-name-tail \{[^}]*flex: none;/);
  });

  it("gives the card the whole name's width to size from, unseen and unread: the cut it shows never narrows the card it is cut to", async () => {
    // A bubble shrink-wraps the card. Sized from the cut name, each cut made the card narrower and the next cut shorter, until the size line
    // alone held the width (a long name read 「20…版（修订3）.pdf」 on a wide screen). The whole name, as generated content of a row of no
    // height, is what the card's width comes from (up to its max-width); the cut is made in that width.
    const name = "2026年12月杭州苏州上海三日游行程安排-最终版（修订3）.pdf";
    const { container } = render(<FileCard name={name} size={184_320} url={URL_OF} />);
    const text = container.querySelector(".file-card-text");
    expect(text.dataset.name).toBe(name);
    // (Generated content: no second copy of the name in the page's text.)
    expect(container.firstElementChild.textContent.split(name)).toHaveLength(2);
    const { readFileSync } = await import("node:fs");
    const css = readFileSync("src/styles.css", "utf8");
    const rule = /\.file-card-text::after \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toMatch(/content: attr\(data-name\);/);
    expect(rule).toMatch(/height: 0;/);
    expect(rule).toMatch(/visibility: hidden;/);
    expect(rule).toMatch(/white-space: pre;/);
  });
});

describe("FileName cut at the pixel", () => {
  afterEach(() => {
    delete globalThis.ResizeObserver;
    vi.restoreAllMocks();
  });

  it("where a box can be measured, the head ends with … against the tail, the drawn parts are hidden from a screen reader and the whole name stays in the page", () => {
    globalThis.ResizeObserver = class {
      observe() {}
      disconnect() {}
    };
    // One unit per character; the box is 20 wide.
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ font: "", measureText: (text) => ({ width: Array.from(text).length }) });
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({ width: 21, height: 10, left: 0, right: 21, top: 0, bottom: 10 });
    const name = "quarterly_report_final_version_v3.pdf";
    const { container } = render(<FileName name={name} />);
    const [head, tail, whole] = [...container.querySelector("strong").children];
    expect(head.getAttribute("aria-hidden")).toBe("true");
    expect(tail.textContent).toBe("ion_v3.pdf");
    expect(Array.from(head.textContent + tail.textContent)).toHaveLength(20);
    expect(head.textContent.endsWith("…")).toBe(true);
    expect(whole.className).toBe("sr-only");
    expect(whole.textContent).toBe(name);
    expect(container.querySelector("strong").getAttribute("title")).toBe(name);
  });

  it("a name that fits is drawn whole, as before", () => {
    globalThis.ResizeObserver = class {
      observe() {}
      disconnect() {}
    };
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ font: "", measureText: (text) => ({ width: Array.from(text).length }) });
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({ width: 200, height: 10, left: 0, right: 200, top: 0, bottom: 10 });
    const { container } = render(<FileName name="short_name.pdf" />);
    expect(container.querySelector("strong").children).toHaveLength(2);
    expect(container.querySelector("strong").textContent).toBe("short_name.pdf");
  });
});
