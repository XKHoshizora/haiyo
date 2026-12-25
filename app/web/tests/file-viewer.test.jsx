// @vitest-environment jsdom
// Opening a file inside the app (design 2026-12-22): which cards open, what the view shows, how it closes, and what it says when it cannot
// (src/ui/FileViewer.jsx). The chat is the real one; the service's answer is the test's, and pdf.js is a stand-in (tests/pdf-document.test.js
// draws with the real one, e2e/file-viewer.spec.mjs in a browser).
import "./markdown-ready.js";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, within } from "@testing-library/react";
import { album } from "./albums.js";
import { A1, AG1, ME_ID, wire } from "./fixtures.js";
import { flush, installBrowser } from "./harness.jsx";
import { openReplyChat as openChat, row } from "./message-chat.js";
import { SLOW_TEXT_NOTE } from "../src/ui/slowTexts.jsx";

const pdf = vi.hoisted(() => ({ openPdf: null }));
vi.mock("../src/ui/pdfDocument.js", () => ({ openPdf: (...args) => pdf.openPdf(...args) }));

const GOES_ON = "后面还有内容，下载后查看完整文件。";
const BOOK_GOES_ON = "只显示了前一部分，后面的行和工作表下载后查看。";
const NO_PICTURES = "图片和图表在这里不显示，下载后查看。";
const CANNOT_OPEN = "现在打不开，稍后再试，或者下载后查看。";
const NOT_HERE = "这个文件在这里打不开，下载后查看。";
const LOCKED = "这个文件设了密码，下载后打开。";
const idOf = (n) => `00000000-0000-4000-8000-0000000f${String(n).padStart(4, "0")}`;
const file = (n, name, mime, preview) => ({ id: idOf(n), name, size: 1200, inline: false, mime, ...(preview ? { preview } : {}) });
const OFFICE = "application/octet-stream";
const book = (n) => file(n, "报价.xlsx", OFFICE, { columns: ["名称"], rows: [["苹果"]] });
const note = (n) => file(n, "草案.docx", OFFICE, { title: "草案", lines: ["第一段"] });
const contract = (n) => file(n, "合同.pdf", "application/pdf");
const SAMPLES = JSON.parse(readFileSync("../shared/fixtures/reader-texts.json", "utf8"));

/** A Word file somebody sent, as the service's own tests have it: its Markdown, and what the page draws of it. */
const WORD = JSON.parse(readFileSync("../shared/fixtures/word-view.json", "utf8")).samples;

/** What the service answers a view (`{status, body}`, null: nothing yet, or by the query), and the views asked for: `[id, signal, query]`. */
let answer;
let asked;
beforeEach(() => {
  installBrowser();
  answer = { status: 200, body: { kind: "docx", text: "草案\n第一段\n", end: true } };
  asked = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init = {}) => {
    const [, id, query = ""] = /^\/api\/attachment-text\/([^?]+)(\?.*)?$/.exec(String(url)) ?? [];
    if (!id) return { ok: false, status: 404, headers: new Headers(), text: async () => '{"error":"not_found"}' };
    asked.push([id, init.signal, query]);
    const said = typeof answer === "function" ? answer(query) : answer;
    if (!said) return new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
    return { ok: said.status === 200, status: said.status, headers: new Headers(), text: async () => JSON.stringify(said.body) };
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const view = () => document.querySelector(".file-view");
const opens = (seq) => [...row(seq).querySelectorAll('button[aria-haspopup="dialog"]')];
const press = async (node) => {
  node.focus();
  fireEvent.click(node);
  await flush();
};
/** The chat with one file of mine in it, opened. */
async function openOne(attachment = note(1), got = answer) {
  answer = got;
  await openChat([wire(A1, 1, ME_ID, "", { kind: "file", attachment })]);
  await press(opens(1)[0]);
}
const text = (kind, words, end = true) => ({ status: 200, body: { kind, text: words, end } });

describe("which cards open", () => {
  it("a file with a preview or of a kind that can be read — sent alone, in an album, an Agent's — and a PDF open; an archive downloads as it always did", async () => {
    await openChat([
      wire(A1, 1, ME_ID, "", { kind: "file", attachment: note(1) }),
      album(A1, 2, ME_ID, [contract(2), book(3), file(4, "资料.zip", "application/zip")]),
      wire(A1, 3, AG1, "写好了", { files: [note(5)] }),
      wire(A1, 4, ME_ID, "", { kind: "file", attachment: contract(6) }),
      wire(A1, 5, ME_ID, "", { kind: "file", attachment: file(7, "资料.zip", "application/zip") }),
      // (Nothing was kept of their opening: an Agent's text file never has any, and the reader may be busy when a file is sent.)
      wire(A1, 6, AG1, "", { files: [file(8, "周报.md", "text/markdown"), file(9, "页面.html", OFFICE)] }),
      wire(A1, 7, ME_ID, "", { kind: "file", attachment: file(10, "名单.xlsx", OFFICE) }),
    ]);
    expect([1, 2, 3, 4, 5, 6, 7].map((seq) => opens(seq).map((b) => b.getAttribute("aria-label")))).toEqual([
      ["打开 草案.docx，1.2 KB"],
      ["打开 合同.pdf，1.2 KB", "打开 报价.xlsx，1.2 KB"],
      ["打开 草案.docx，1.2 KB"],
      ["打开 合同.pdf，1.2 KB"],
      [],
      ["打开 周报.md，1.2 KB"],
      ["打开 名单.xlsx，1.2 KB"],
    ]);
    expect([2, 5, 6].map((seq) => row(seq).querySelectorAll("a.file-card-link").length)).toEqual([1, 1, 1]);
    for (const [seq, n, name] of [[1, 1, "草案.docx"], [3, 5, "草案.docx"], [6, 8, "周报.md"]]) {
      await press(opens(seq)[0]);
      expect(screen.getByRole("dialog", { name })).toBe(view());
      expect(asked.at(-1)[0]).toBe(idOf(n));
      await press(within(view()).getByRole("button", { name: "返回" }));
      expect(view()).toBeNull();
    }
  });
});

describe("what the view is called", () => {
  // (Boxes side by side, which is what `.file-name { display: flex }` makes of the two parts: a browser reads those with a space between.)
  it("the file's own name in one piece, though a longer one is drawn in two parts", async () => {
    const boxes = document.head.appendChild(document.createElement("style"));
    boxes.textContent = ".file-name-head, .file-name-tail { display: block; }";
    try {
      const name = "三家报价对比表.docx";
      await openOne(file(1, name, OFFICE));
      expect([...view().querySelectorAll("h2 .file-name > span")].map((part) => part.textContent)).toHaveLength(2);
      expect(screen.getByRole("dialog", { name })).toBe(view());
      expect(within(view()).getByRole("heading", { name })).toBeTruthy();
    } finally {
      boxes.remove();
    }
  });
});

describe("the preview under a card", () => {
  it.each([["the table", book(1), ".table-preview td", "报价.xlsx"], ["the lines", note(1), ".doc-preview p", "草案.docx"]])("%s: a tap opens the file as its card does, and it is no second button", async (_what, attachment, part, name) => {
    await openChat([wire(A1, 1, ME_ID, "", { kind: "file", attachment })]);
    expect(opens(1)).toHaveLength(1);
    expect(row(1).querySelector(".table-preview, .doc-preview").closest("[role=button], button, a")).toBeNull();
    fireEvent.click(row(1).querySelector(part));
    await flush();
    expect(screen.getByRole("dialog", { name })).toBe(view());
    await press(within(view()).getByRole("button", { name: "返回" }));
    expect(view()).toBeNull();
    // (The card's button is what the keyboard and a screen reader have: the focus goes there.)
    expect(document.activeElement).toBe(opens(1)[0]);
  });

  it("selecting words in it with the mouse opens nothing", async () => {
    await openChat([wire(A1, 1, ME_ID, "", { kind: "file", attachment: book(1) })]);
    vi.spyOn(window, "getSelection").mockReturnValue({ toString: () => "苹果", rangeCount: 0 });
    fireEvent.click(row(1).querySelector(".table-preview td"));
    await flush();
    expect(view()).toBeNull();
  });
});

describe("closing", () => {
  const ways = {
    "←": () => fireEvent.click(within(view()).getByRole("button", { name: "返回" })),
    Esc: () => fireEvent.keyDown(document.activeElement, { key: "Escape" }),
    Back: () => window.history.back(),
  };
  it.each(Object.keys(ways))("%s closes the view alone: the chat is still there, and the focus is on the card's body again", async (way) => {
    await openOne();
    const address = window.location.pathname;
    expect(document.activeElement).toBe(within(view()).getByRole("button", { name: "返回" }));
    expect(document.querySelector("ol.messages").closest("[inert]")).not.toBeNull();
    await act(async () => {
      ways[way]();
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(view()).toBeNull();
    expect(window.location.pathname).toBe(address);
    expect(document.querySelector("ol.messages").closest("[inert]")).toBeNull();
    expect(document.activeElement).toBe(opens(1)[0]);
  });

  it("ends the request that is still running, and says nothing of it", async () => {
    await openOne(note(1), null);
    expect(view().textContent).toContain("加载中…");
    expect(asked[0][1].aborted).toBe(false);
    await press(within(view()).getByRole("button", { name: "返回" }));
    expect(asked[0][1].aborted).toBe(true);
    expect(view()).toBeNull();
  });
});

describe("what it shows", () => {
  const cells = (table) => [...table.rows].map((r) => [...r.cells].map((c) => c.textContent));

  it("a workbook: a tab for each sheet, its rows with the file's own numbers; a short row is filled to the edge", async () => {
    const { kind, text: words, end } = SAMPLES[0];
    await openOne(book(1), text(kind, words, end));
    const tabs = within(view()).getAllByRole("tab");
    expect(tabs.map((t) => [t.textContent, t.getAttribute("aria-selected")])).toEqual([["价格", "true"], ["说\\明", "false"], ["空表", "false"]]);
    const table = view().querySelector("table");
    expect(cells(table)).toEqual([["1", "名称", "单价", "备注"], ["2", "苹果", "0.15", ""], ["5", "A\tB", "C\nD", "E\\nF"]]);
    expect([...table.querySelectorAll('th[scope="row"]')].map((th) => th.textContent)).toEqual(["1", "2", "5"]);
    await press(tabs[1]);
    expect(within(view()).getByRole("tabpanel", { name: "说\\明" }).textContent).toBe("3只有第二格");
    expect(view().textContent).not.toContain(GOES_ON);
  });

  it("a Word file: its lines, and its table's rows as cells", async () => {
    const { kind, text: words, end } = SAMPLES[2];
    await openOne(note(1), text(kind, words, end));
    expect([...view().querySelectorAll(".file-view-text")].map((p) => p.textContent)).toEqual(["方案\n\n第一段", "## 第 1 页"]);
    expect(cells(view().querySelector("table"))).toEqual([["事项", "负责人"], ["方案", "小王"]]);
  });

  it("slides: 第 1 页, 第 2 页 … each with its text", async () => {
    const { kind, text: words, end } = SAMPLES[3];
    await openOne(note(1), text(kind, words, end));
    expect([...view().querySelectorAll("section")].map((s) => s.textContent)).toEqual(["第 1 页封面", "第 2 页", "第 3 页目录\n## 第 9 页AB"]);
  });

  it("markup in a file is its text, in a line and in a cell", async () => {
    const markup = "<img src=x onerror=alert(1)>";
    await openOne(note(1), text("text", `${markup}\n${markup}\t<b>1</b>\n`));
    expect(view().querySelector("img, b")).toBeNull();
    expect(view().querySelector(".file-view-text").textContent).toBe(markup);
    expect(cells(view().querySelector("table"))).toEqual([[markup, "<b>1</b>"]]);
  });

  it("a Markdown file as Markdown: its headings, lists and tables; markup in it as text, and no link of it opens anything", async () => {
    const words = "# 周末清单\n\n- 牛奶\n- <img src=x onerror=alert(1)>\n\n| 品名 | 单价 |\n| --- | --- |\n| 苹果 | 3 |\n\n看[菜谱](https://example.com/a)\n";
    await openOne(file(1, "清单.md", "text/markdown"), text("text", words));
    await flush();
    const paper = view().querySelector(".file-view-paper");
    expect(within(paper).getByRole("heading", { name: "周末清单" })).toBeTruthy();
    expect([...paper.querySelectorAll("li")].map((li) => li.textContent.trim())).toEqual(["牛奶", "<img src=x onerror=alert(1)>"]);
    expect(cells(paper.querySelector("table"))).toEqual([["品名", "单价"], ["苹果", "3"]]);
    expect(paper.querySelector("img, a")).toBeNull();
    expect(paper.textContent).toContain("菜谱 (https://example.com/a)");
  });

  it("a Word document an Agent made here: its headings, bullets and numbers, as the opening under its card has them", async () => {
    await openOne(note(1), { status: 200, body: { kind: "markdown", text: "# 周末爬山计划\n\n## 要带的东西\n\n- 水和干粮\n- 雨衣\n\n## 路线\n\n1. 地铁二号线到底\n2. 走步道上山\n", end: true, pictures: true } });
    await flush();
    const paper = view().querySelector(".file-view-paper");
    expect(within(paper).getAllByRole("heading").map((h) => h.textContent)).toEqual(["周末爬山计划", "要带的东西", "路线"]);
    expect([...paper.querySelectorAll("ul li")].map((li) => li.textContent.trim())).toEqual(["水和干粮", "雨衣"]);
    expect([...paper.querySelectorAll("ol li")].map((li) => li.textContent.trim())).toEqual(["地铁二号线到底", "走步道上山"]);
    expect(within(view()).getByText(NO_PICTURES)).toBeTruthy();
  });

  it("a Word file somebody sent: its headings, lists with their numbers, bold and tables; its links open nothing, it is asked for once, and its marks are never seen, not for a moment", async () => {
    const seen = [];
    const watch = new MutationObserver(() => seen.push(view()?.textContent ?? ""));
    watch.observe(document.body, { subtree: true, childList: true, characterData: true });
    const markdown = (what) => WORD.find(({ name }) => name.startsWith(what)).markdown;
    await openOne(note(1), text("markdown", ["numbers of headings", "numbered lists", "bold", "a table:", "links", "what looks like"].map(markdown).join("\n")));
    await flush();
    watch.disconnect();
    expect(seen.length).toBeGreaterThan(1);
    expect(seen.filter((words) => words.includes("9\\.1") || words.includes("---|"))).toEqual([]);
    const paper = view().querySelector(".file-view-paper");
    expect(within(paper).getAllByRole("heading").map((h) => [h.tagName, h.textContent]).slice(0, 2)).toEqual([["H1", "第九章 目标"], ["H2", "9.1 范围"]]);
    expect([...paper.querySelectorAll("ol")].map((ol) => ol.getAttribute("start"))).toEqual([null, "4", null, "4"]);
    expect([...paper.querySelectorAll("strong")].map((b) => b.textContent)).toContain("注意：");
    expect(cells(paper.querySelector("table"))[0]).toEqual(["季度", "", "备注"]);
    expect(paper.querySelector("img, a")).toBeNull();
    expect(paper.textContent).toContain("域 (https://example.com/wps)");
    expect(paper.textContent).toContain("<img src=x onerror=alert(1)> &amp; &#10; $$x$$ \\ | a | b |");
    expect(asked.map(([, , query]) => query)).toEqual(["?view=markdown"]);
  });

  it("a Word file whose Markdown the page cannot draw, here for its very large table: its lines, asked for in its place, and no mark of the other is seen", async () => {
    const row = (n) => `| ${n} | 单\\*价 |\n`;
    const large = `# 清单\n\n${row("品名")}| --- | --- |\n${Array.from({ length: 400 }, (_, n) => row(n)).join("")}`;
    let lines = null;
    await openOne(note(1), (query) => (query === "?view=markdown" ? text("markdown", large, false) : lines));
    expect(asked.map(([, , query]) => query)).toEqual(["?view=markdown", ""]);
    expect(view().textContent).toContain("加载中…");
    expect(view().textContent).not.toContain("---");
    // Closed meanwhile, the second request ends as the first would.
    expect(asked[1][1].aborted).toBe(false);
    await press(within(view()).getByRole("button", { name: "返回" }));
    expect(asked[1][1].aborted).toBe(true);
    lines = text("docx", "# 清单\n品名\t单*价\n1\t单*价\n", false);
    await press(opens(1)[0]);
    await flush();
    expect(view().querySelector(".file-view-text").textContent).toBe("# 清单");
    expect(cells(view().querySelector("table"))).toEqual([["品名", "单*价"], ["1", "单*价"]]);
    expect(within(view()).getByText(GOES_ON)).toBeTruthy();
    expect(view().textContent).not.toMatch(/---|\\/);
  });

  it("a Word document an Agent made whose Markdown the page cannot draw: that Markdown as a text to read, with the page's note, as before", async () => {
    const row = (n) => `| ${n} | 单价 |\n`;
    const large = `# 清单\n\n${row("品名")}| --- | --- |\n${Array.from({ length: 400 }, (_, n) => row(n)).join("")}`;
    await openOne(note(1), text("markdown", large));
    await flush();
    expect(asked.map(([, , query]) => query)).toEqual(["?view=markdown", ""]);
    const paper = view().querySelector(".file-view-paper");
    expect(paper.textContent).toBe(`${large}${SLOW_TEXT_NOTE}`);
  });

  it("a Markdown file that goes on says so at its end", async () => {
    await openOne(file(1, "清单.md", "text/markdown"), text("text", "# 周末清单\n牛", false));
    await flush();
    expect(within(view()).getByRole("heading", { name: "周末清单" })).toBeTruthy();
    expect(within(view()).getByText(GOES_ON)).toBeTruthy();
  });

  it("a .csv as its table", async () => {
    await openOne(file(1, "价格.csv", "text/csv"), text("text", '名称,单价\n"苹果,红",3\n'));
    expect(cells(view().querySelector("table"))).toEqual([["名称", "单价"], ["苹果,红", "3"]]);
  });

  it("the opening of a Markdown file under its card is without its marks; another file's stays as it is written", async () => {
    const opening = { title: "# 周末清单", lines: ["- **牛奶**", "1. 鸡蛋"] };
    await openChat([wire(A1, 1, ME_ID, "", { kind: "file", attachment: file(1, "清单.md", "text/markdown", opening) }), wire(A1, 2, ME_ID, "", { kind: "file", attachment: file(2, "清单.txt", "text/plain", opening) }), wire(A1, 3, ME_ID, "", { kind: "file", attachment: file(3, "命令.md", "text/markdown", { title: "# 命令", lines: ["```sh", "ls *.csv | sort"] }) })]);
    const lines = (seq) => [...row(seq).querySelectorAll(".doc-preview > *")].map((n) => n.textContent);
    expect(lines(1)).toEqual(["周末清单", "牛奶", "鸡蛋"]);
    expect(lines(2)).toEqual(["# 周末清单", "- **牛奶**", "1. 鸡蛋"]);
    // (With code in it a line cannot be read by itself: as it is written.)
    expect(lines(3)).toEqual(["# 命令", "```sh", "ls *.csv | sort"]);
  });

  it("a file that goes on says so at its end, beside 下载", async () => {
    await openOne(note(1), text("docx", "第一行\n品名\t半", false));
    const line = within(view()).getByText(GOES_ON).parentElement;
    expect(line.querySelector("a").getAttribute("download")).toBe("草案.docx");
    expect(view().textContent).not.toContain("半");
  });

  // (Its other sheets have no tab: nobody scrolls six hundred rows to learn that there are some.)
  it("a workbook that goes on says so once, between its tabs and its rows, on every sheet", async () => {
    await openOne(book(2), text("xlsx", "## 甲\n1\ta\n## 乙\n1\tb\n2\tc", false));
    for (const tab of within(view()).getAllByRole("tab")) {
      await press(tab);
      const line = within(view()).getByText(BOOK_GOES_ON);
      expect(tab.compareDocumentPosition(line) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(line.compareDocumentPosition(view().querySelector("table")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      // (Not in the part that scrolls: it is there at the first look, whatever the row.)
      expect(line.closest(".file-view-body")).toBeNull();
      expect(view().textContent).not.toContain(GOES_ON);
    }
    cleanup();
    await openOne(book(3), text("xlsx", "## 甲\n1\ta\n"));
    expect(view().textContent).not.toContain(BOOK_GOES_ON);
  });

  it("a file that holds pictures says they are not shown, before its first line; one that holds none says nothing of them", async () => {
    const pictured = (kind, words, end = true) => ({ status: 200, body: { kind, text: words, end, pictures: true } });
    const first = () => within(view()).getByText(NO_PICTURES, { exact: false });
    for (const [n, kind, words, content] of [[1, "docx", "说明书\n", ".file-view-text"], [2, "pptx", "## 第 1 页\n封面\n", "section"], [3, "xlsx", "## 甲\n1\ta\n", "table"]]) {
      await openOne(note(n), pictured(kind, words));
      expect(first().textContent).toBe(NO_PICTURES);
      expect(first().compareDocumentPosition(view().querySelector(content)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      cleanup();
    }
    await openOne(book(4), pictured("xlsx", "## 甲\n1\ta\n2\tb", false));
    expect(first().textContent).toBe(`${BOOK_GOES_ON}${NO_PICTURES}`);
    cleanup();
    await openOne(note(5), text("docx", "说明书\n"));
    expect(view().textContent).not.toContain(NO_PICTURES);
  });
});

describe("when it cannot be shown", () => {
  // (A file the reader can never read is not worth another try.)
  it.each([
    [404, "not_found", CANNOT_OPEN],
    [503, "busy", CANNOT_OPEN],
    [503, "timeout", CANNOT_OPEN],
    [413, "too_big", NOT_HERE],
    [422, "damaged", NOT_HERE],
    [422, "encrypted", LOCKED],
  ])("%i %s: one plain line, beside 下载", async (status, error, words) => {
    await openOne(note(1), { status, body: { error } });
    const line = within(view()).getByText(words).parentElement;
    const save = line.querySelector("a");
    expect([save.textContent.trim(), save.getAttribute("href"), save.getAttribute("download")]).toEqual(["下载", `/api/attachments/${idOf(1)}`, "草案.docx"]);
    expect(view().textContent).not.toContain(error);
  });
});

describe("a PDF", () => {
  let watchers;
  beforeEach(() => {
    watchers = [];
    vi.stubGlobal("IntersectionObserver", class {
      constructor(run, options) {
        Object.assign(this, { run, options });
      }
      observe(node) {
        this.node = node;
        watchers.push(this);
      }
      disconnect() {}
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });
  const near = (n, isIntersecting) => act(async () => watchers[n - 1].run([{ isIntersecting }]));

  it("is drawn from its download address, only the pages near the screen; a page left behind gives its drawing back, and closing ends it all", async () => {
    const stops = [vi.fn(), vi.fn(), vi.fn()];
    const draw = vi.fn((number, _box, onRatio) => {
      if (number === 2) onRatio(0.5);
      return { done: Promise.resolve(), stop: stops[number - 1] };
    });
    const close = vi.fn();
    pdf.openPdf = vi.fn(() => ({ ready: Promise.resolve({ pages: 3, ratio: 1.5, draw }), close }));
    await openOne(contract(1));
    await vi.waitFor(() => expect(within(view()).getAllByRole("img", { name: /^第 \d 页$/ })).toHaveLength(3));
    expect(pdf.openPdf).toHaveBeenCalledWith(`/api/attachments/${idOf(1)}`);
    expect(asked).toEqual([]);
    expect(draw).not.toHaveBeenCalled();
    await near(1, true);
    await near(2, true);
    expect(draw.mock.calls.map(([n]) => n)).toEqual([1, 2]);
    expect(watchers.map((w) => w.node.style.aspectRatio.replace(/\s/g, ""))).toEqual(["1/1.5", "1/0.5", "1/1.5"]);
    await near(1, false);
    expect(stops.map((s) => s.mock.calls.length)).toEqual([1, 0, 0]);
    await press(within(view()).getByRole("button", { name: "返回" }));
    expect(stops.map((s) => s.mock.calls.length)).toEqual([1, 1, 0]);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["that does not load now", "ResponseException", CANNOT_OPEN],
    ["that is no PDF inside", "InvalidPDFException", NOT_HERE],
    ["with a password", "PasswordException", LOCKED],
  ])("%s says so in one line beside 下载", async (_what, name, words) => {
    pdf.openPdf = () => ({ ready: Promise.reject(Object.assign(new Error("broken"), { name })), close: () => {} });
    await openOne(contract(1));
    await vi.waitFor(() => expect(view().textContent).toContain(words));
    expect(within(view()).getByText(words).parentElement.querySelector("a").getAttribute("download")).toBe("合同.pdf");
  });

  it("one page that cannot be drawn says so in its own place, the others stay; come back to, it is tried again", async () => {
    const NOT_THIS_PAGE = "这一页显示不出来，下载后查看。";
    let broken = true;
    const stops = [vi.fn(), vi.fn(), vi.fn()];
    const draw = vi.fn((number) => ({ done: number === 2 && broken ? Promise.reject(new Error("broken")) : Promise.resolve(), stop: stops[number - 1] }));
    const close = vi.fn();
    pdf.openPdf = () => ({ ready: Promise.resolve({ pages: 3, ratio: 1, draw }), close });
    await openOne(contract(1));
    await vi.waitFor(() => expect(watchers).toHaveLength(3));
    for (const n of [1, 2, 3]) await near(n, true);
    expect(watchers.map((w) => w.node.textContent.includes(NOT_THIS_PAGE))).toEqual([false, true, false]);
    expect(within(watchers[1].node).getByRole("link").getAttribute("download")).toBe("合同.pdf");
    expect(view().textContent).not.toContain(CANNOT_OPEN);
    expect(within(view()).getAllByRole("img").map((page) => page.getAttribute("aria-label"))).toEqual(["第 1 页", "第 3 页"]);
    expect([close, stops[0], stops[2]].map((stop) => stop.mock.calls.length)).toEqual([0, 0, 0]);
    broken = false;
    await near(2, false);
    await near(2, true);
    expect(draw.mock.calls.map(([n]) => n)).toEqual([1, 2, 3, 2]);
    expect(view().textContent).not.toContain(NOT_THIS_PAGE);
  });
});
