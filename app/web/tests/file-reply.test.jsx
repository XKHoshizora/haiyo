// @vitest-environment jsdom
// An Agent can hand over a file (design 2026-12-10) — the web's reader: an Agent's TEXT reply that carries files it wrote (`files`,
// downloads) is drawn as the normal reply with a file card for each under its words, each card the one link that downloads it; files
// alone draw no empty bubble; the list's line for such a reply is 「[文件]」.
import "./markdown-ready.js";
import { openReplyChat as openChat, row } from "./message-chat.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, screen } from "@testing-library/react";
import { album } from "./albums.js";
import { A1, AG1, ME_ID, PRINCIPALS, agentConv, agentOf, agentPrincipal, syncOf, wire } from "./fixtures.js";
import { installBrowser } from "./harness.jsx";
import { toView } from "../src/data/viewmodel.js";
import * as M from "../src/data/model.js";

beforeEach(() => installBrowser());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const idOf = (n) => `00000000-0000-4000-8000-0000000e${String(n).padStart(4, "0")}`;
const file = (n, name, mime) => ({ id: idOf(n), name, size: 1200, inline: false, mime });
const still = (n) => ({ id: idOf(n), name: "图片.webp", size: 900, inline: true, mime: "image/webp" });

describe("the reply's bubble", () => {
  it("draws a file card for each file under the reply's words, each a link that downloads it under its own name", async () => {
    await openChat([wire(A1, 1, ME_ID, "周报和名单都发我"), wire(A1, 2, AG1, "两个文件都在这里。", { files: [file(1, "周报.md", "text/markdown"), file(2, "名单.csv", "text/csv")] })]);
    const li = row(2);
    const cards = [...li.querySelectorAll("a.file-card-link")];
    expect(cards.map((a) => [a.getAttribute("href"), a.getAttribute("download")])).toEqual([
      [`/api/attachments/${idOf(1)}`, "周报.md"],
      [`/api/attachments/${idOf(2)}`, "名单.csv"],
    ]);
    expect(li.querySelector(".bubble").textContent).toContain("两个文件都在这里。");
    // The words come before the cards.
    expect(li.querySelector(".bubble").compareDocumentPosition(cards[0]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("files alone draw no empty bubble; beside a picture, the picture, then the card", async () => {
    await openChat([
      wire(A1, 1, ME_ID, "发我名单"),
      wire(A1, 2, AG1, "", { files: [file(3, "名单.csv", "text/csv")] }),
      wire(A1, 3, AG1, "", { attachment: still(4), files: [file(5, "说明.txt", "text/plain")] }),
    ]);
    expect(row(2).querySelectorAll("a.file-card-link")).toHaveLength(1);
    expect(row(2).querySelector(".bubble")).toBeNull();
    const picture = row(3).querySelector("img");
    const card = row(3).querySelector("a.file-card-link");
    expect(picture.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(row(3).querySelector(".bubble")).toBeNull();
  });
});

describe("an .svg it wrote", () => {
  it("is shown as its picture with 下载 under it, not as a card", async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 40"><rect width="80" height="40"/></svg>';
    URL.createObjectURL = vi.fn(() => "blob:http://localhost/1");
    URL.revokeObjectURL = vi.fn();
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => ({ ok: true, text: async () => svg }));
    try {
      await openChat([wire(A1, 1, ME_ID, "发我动画"), wire(A1, 2, AG1, "做好了", { files: [file(1, "太阳系.svg", "application/octet-stream")] })]);
      await vi.waitFor(() => expect(row(2).querySelector(".diagram-open img")?.getAttribute("alt")).toBe("太阳系.svg"));
      expect(row(2).querySelector(".file-card")).toBeNull();
      expect(row(2).querySelector('a[download="太阳系.svg"]')).not.toBeNull();
    } finally {
      cleanup();
      delete URL.createObjectURL;
      delete URL.revokeObjectURL;
    }
  });
});

describe("the views built from the wire", () => {
  const model = (messages) =>
    M.applyAgents(M.applySync(M.initial(), syncOf([agentConv(A1, AG1, { lastSeq: 3, readSeq: 3 })], messages, [...PRINCIPALS, agentPrincipal()])), [agentOf(AG1)]);

  it("a person's file keeps a valid opening and drops malformed lines, cells or counts", () => {
    const preview = { title: "草案", lines: ["第一段"] };
    const table = { columns: ["名称"], rows: [["苹果"]] };
    const attached = (n, p) => ({ ...file(n, "文档", "application/octet-stream"), preview: p });
    const messages = [
      wire(A1, 1, ME_ID, "", { kind: "file", attachment: attached(1, preview) }),
      album(A1, 2, ME_ID, [
        attached(2, table),
        attached(3, { ...preview, lines: [null] }),
        attached(4, { ...table, rows: [[42]] }),
        attached(5, { ...table, columnCount: -1 }),
        attached(6, { ...table, rowCount: null }),
      ]),
    ];
    const [one, many] = toView(model(messages), { now: Date.now() }).convs[A1].messages;
    expect(one.attachment.preview).toStrictEqual(preview);
    expect(many.attachments[0].preview).toStrictEqual(table);
    for (const item of many.attachments.slice(1)) expect(item).not.toHaveProperty("preview");
  });

  it("a reply with files stays kind `text` with `files` (downloads only, as many as a message carries: no count of their own); a reply without any has no such key", () => {
    const many = [1, 2, 3, 4, 5].map((n) => file(n, `第${n}份.txt`, "text/plain"));
    const view = toView(model([wire(A1, 1, AG1, "写好了", { files: [file(1, "周报.md", "text/markdown"), still(2), { id: 7 }] }), wire(A1, 2, AG1, "只有字"), wire(A1, 3, AG1, "很多", { files: many })]), { now: Date.now() });
    const [a, b, c] = view.convs[A1].messages;
    expect(a.kind).toBe("text");
    expect(a.files).toEqual([{ id: idOf(1), name: "周报.md", size: 1200, inline: false, url: `/api/attachments/${idOf(1)}`, mime: "text/markdown" }]);
    expect("picture" in a).toBe(false);
    expect("files" in b).toBe(false);
    expect(c.files.map((f) => f.name)).toEqual(["第1份.txt", "第2份.txt", "第3份.txt", "第4份.txt", "第5份.txt"]);
  });
});

describe("previews under sent files", () => {
  it("the same opening appears once under a single file, an album file and an Agent's file", async () => {
    const preview = { title: "草案", lines: ["第一段"] };
    const note = (n) => ({ ...file(n, "草案.docx", "application/octet-stream"), preview });
    await openChat([
      wire(A1, 1, ME_ID, "看一下", { kind: "file", attachment: note(1) }),
      album(A1, 2, ME_ID, [file(2, "合同.pdf", "application/pdf"), note(3)]),
      wire(A1, 3, AG1, "写好了", { files: [note(4)] }),
    ]);
    const opening = row(1).querySelector(".doc-preview");
    expect(opening.querySelector("strong").textContent).toBe(preview.title);
    for (const seq of [1, 2, 3]) {
      const li = row(seq);
      expect(li.querySelectorAll(".doc-preview")).toHaveLength(1);
      const card = li.querySelector('a[download="草案.docx"]');
      const shown = li.querySelector(".doc-preview");
      expect(card.compareDocumentPosition(shown) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(shown.outerHTML).toBe(opening.outerHTML);
    }
    expect(row(2).querySelector(".album-files li:first-child .doc-preview")).toBeNull();
  });

  it("a workbook without both counts shows the table alone, even when it is the album's first file", async () => {
    const preview = { columns: ["报价", ""], rows: [["A", "0.15"]] };
    const book = { ...file(1, "报价.xlsx", "application/octet-stream"), preview };
    await openChat([
      album(A1, 1, ME_ID, [book, file(2, "合同.pdf", "application/pdf")]),
      wire(A1, 2, ME_ID, "", { kind: "file", attachment: { ...book, id: idOf(3), preview: { ...preview, rowCount: 1 } } }),
    ]);
    for (const seq of [1, 2]) {
      expect(row(seq).querySelectorAll(".table-preview")).toHaveLength(1);
      expect(row(seq).querySelector(".table-preview td.cell-num").textContent).toBe("0.15");
      expect(row(seq).querySelector(".table-preview figcaption")).toBeNull();
    }
  });
});

// An Agent makes a real Excel file (design 2026-12-16 §3): the first rows of the table under its card, small, scrolling sideways inside
// itself; and while it is made, the reply's status says 正在做表格….
describe("a table an Agent's reply made", () => {
  const preview = {
    columns: ["供应商", "单价（元）", "运费（元）", "含运费（元）"],
    rows: [["A公司", "12,000", "1,500", "13,500"], ["B公司", "12,300", "0", "12,300"]],
    rowCount: 3,
    columnCount: 4,
  };
  const xlsx = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

  it("shows its first rows under its card — titles, cells as the file shows them, numbers to the right — and how big it is", async () => {
    await openChat([wire(A1, 1, ME_ID, "把三家报价做成表"), wire(A1, 2, AG1, "做好了。", { files: [{ ...file(1, "三家报价对比.xlsx", xlsx), preview }] })]);
    const li = row(2);
    const table = li.querySelector(".table-preview table");
    expect([...table.querySelectorAll("th")].map((th) => th.textContent)).toEqual(preview.columns);
    expect([...table.querySelectorAll("tbody tr")].map((tr) => [...tr.querySelectorAll("td")].map((td) => td.textContent))).toEqual(preview.rows);
    expect([...table.querySelectorAll("tbody td")].map((td) => td.className)).toEqual(["", "cell-num", "cell-num", "cell-num", "", "cell-num", "cell-num", "cell-num"]);
    expect([...table.querySelectorAll("th")].map((th) => th.className)).toEqual(["", "cell-num", "cell-num", "cell-num"]);
    expect(li.querySelector(".table-preview figcaption").textContent).toBe("共 3 行 · 4 列");
    // It scrolls by itself, named for a screen reader; the card above it has the one link that downloads the file.
    expect(li.querySelector(".table-preview-scroll").getAttribute("aria-label")).toBe("三家报价对比.xlsx 的前几行");
    expect(li.querySelectorAll(".file-card a[download]")).toHaveLength(1);
    expect(li.querySelector(".file-card").compareDocumentPosition(table) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("a preview that is not one the service sends is not drawn; a file without one is the card alone", async () => {
    const model = M.applyAgents(M.applySync(M.initial(), syncOf([agentConv(A1, AG1, { lastSeq: 2, readSeq: 2 })], [
      wire(A1, 1, AG1, "a", { files: [{ ...file(1, "a.xlsx", xlsx), preview: { columns: "x", rows: [], rowCount: 1, columnCount: 1 } }, file(2, "b.md", "text/markdown")] }),
      wire(A1, 2, AG1, "b", { files: [{ ...file(3, "c.xlsx", xlsx), preview: { ...preview, columns: [...preview.columns, "5", "6", "7"], rows: [...preview.rows, ...preview.rows, ...preview.rows] } }] }),
    ], [...PRINCIPALS, agentPrincipal()])), [agentOf(AG1)]);
    const [a, b] = toView(model, { now: Date.now() }).convs[A1].messages;
    expect(a.files.map((f) => "preview" in f)).toEqual([false, false]);
    // At most six columns of five rows, whatever comes.
    expect([b.files[0].preview.columns.length, b.files[0].preview.rows.length, b.files[0].preview.rows[0].length]).toEqual([6, 5, 6]);
  });

  it("while it is made, the status line says 正在做表格…", async () => {
    const { activityLine } = await import("../src/pages/AgentChatBits.jsx");
    expect(activityLine("table")).toBe("正在做表格…");
  });
});

describe("a Word file or a PDF an Agent's reply made", () => {
  const docx = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  it("shows its title and first lines under its card, and a PDF its pages; nothing else of the page changes", async () => {
    const preview = { title: "出張報告書", lines: ["2026年12月の大阪出張の報告です。", "• 12月1日：移動"], pages: 2 };
    await openChat([
      wire(A1, 1, ME_ID, "报告做成 PDF"),
      wire(A1, 2, AG1, "好了。", { files: [{ ...file(1, "出張報告書.pdf", "application/pdf"), preview }] }),
      wire(A1, 3, AG1, "Word 版。", { files: [{ ...file(2, "出張報告書.docx", docx), preview: { title: "出張報告書", lines: ["一行目"] } }] }),
    ]);
    const pdf = row(2).querySelector(".doc-preview");
    expect(pdf.querySelector(".doc-preview-title").textContent).toBe("出張報告書");
    expect([...pdf.querySelectorAll("p")].map((p) => p.textContent)).toEqual(preview.lines);
    expect(pdf.querySelector("figcaption").textContent).toBe("共 2 页");
    expect(row(3).querySelector(".doc-preview figcaption")).toBeNull();
    expect(row(3).querySelector(".table-preview")).toBeNull();
    expect(row(2).querySelectorAll(".file-card a[download]")).toHaveLength(1);
  });

  it("while it is made, the status says 正在写文档… or 正在排 PDF…", async () => {
    const { activityLine } = await import("../src/pages/AgentChatBits.jsx");
    expect([activityLine("document"), activityLine("pdf")]).toEqual(["正在写文档…", "正在排 PDF…"]);
  });
});
