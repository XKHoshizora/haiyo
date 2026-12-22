import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PREVIEW_CELL_MAX, PREVIEW_COLUMNS, PREVIEW_ROWS } from "../src/attachments/making/table.ts";
import { isPreview } from "../src/attachments/making/store.ts";
import { previewFromText } from "../src/attachments/reading/preview.ts";

/** The reader's texts the web's viewer is tested with too (app/web/tests/file-text.test.js), so the preview and the view read the same words alike. */
const SAMPLES = JSON.parse(readFileSync(new URL("../../shared/fixtures/reader-texts.json", import.meta.url), "utf8")) as Array<{
  name: string;
  kind: "xlsx" | "docx" | "pptx" | "text";
  text: string;
  end: boolean;
  preview: unknown;
}>;
describe("the opening of each shared sample", () => {
  it.each(SAMPLES)("$name", ({ kind, text, end, preview }) => {
    expect(previewFromText(kind, text, end)).toStrictEqual(preview);
  });
});

describe("the opening of a workbook", () => {
  it("the first non-empty row is padded to the widest kept row and the next sheet never contributes", () => {
    const page = "## 价格\n1\t\t \n3\t报价\n4\tA\\tB\tC\\nD\tE\\\\F\t\\\\n\t0.15\t6\t7\n5\t苹果\n## 其他\n1\t另一张表";
    const preview = previewFromText("xlsx", page);
    expect(preview).toStrictEqual({
      columns: ["报价", "", "", "", "", ""],
      rows: [["A\tB", "C\nD", "E\\F", "\\n", "0.15", "6"], ["苹果"]],
    });
    expect(isPreview(preview)).toBe(true);
    expect(isPreview({ ...preview, rowCount: -1 })).toBe(false);
    expect(isPreview({ ...preview, columnCount: "6" })).toBe(false);
  });

  it("a table that starts in column B or further is shown from there; a title over its left edge keeps the columns as they are", () => {
    const wide = "\t甲\t乙\t丙\t丁\t戊\t己\t庚";
    expect(previewFromText("xlsx", `## S\n2\t${wide}\n3\t\t1\t2\t3\t4\t5\t6\t7`)).toStrictEqual({
      columns: ["甲", "乙", "丙", "丁", "戊", "己"],
      rows: [["1", "2", "3", "4", "5", "6"]],
    });
    expect(previewFromText("xlsx", "## S\n1\t\t\t名称\t单价\n2\t\t\t苹果\t3")).toStrictEqual({ columns: ["名称", "单价"], rows: [["苹果", "3"]] });
    expect(previewFromText("xlsx", "## S\n1\t报价单\n2\t\t名称\n3\t\t苹果")).toStrictEqual({ columns: ["报价单", ""], rows: [["", "名称"], ["", "苹果"]] });
  });

  it("a partial page has no counts and a wider row beyond the preview does not widen its titles", () => {
    const long = "🍐".repeat(PREVIEW_CELL_MAX + 1);
    const rows = Array.from({ length: PREVIEW_ROWS }, (_, i) => (i + 2) + "\t" + long + "\t" + i);
    const page = ["## Sheet", "1\t" + long, ...rows, "7\t" + "x\t".repeat(PREVIEW_COLUMNS)].join("\n");
    const cut = "🍐".repeat(PREVIEW_CELL_MAX - 1) + "…";
    expect(previewFromText("xlsx", page)).toStrictEqual({ columns: [cut, ""], rows: rows.map((_, i) => [cut, String(i)]) });
    expect(previewFromText("xlsx", "## Sheet\n1\tA")).toStrictEqual({ columns: ["A"], rows: [] });
  });

  it("a page that stopped before the file did loses its last line: half a cell is never shown as the whole of it", () => {
    const page = "## S\n1\tAmount\tNote\n2\t12";
    expect(previewFromText("xlsx", page, false)).toStrictEqual({ columns: ["Amount", "Note"], rows: [] });
    expect(previewFromText("xlsx", page, true)).toStrictEqual({ columns: ["Amount", "Note"], rows: [["12"]] });
    expect(previewFromText("docx", "标题\n第一行\n第二行只读到一", false)).toStrictEqual({ title: "标题", lines: ["第一行"] });
    expect(previewFromText("text", "只有半行", false)).toBeNull();
  });

  it("an empty first sheet or a page with no cells gives no preview", () => {
    for (const page of ["", "## A\n## B\n1\tB", "## A\n1\t\t\n2\t ", "## Sheet\n12"]) expect(previewFromText("xlsx", page)).toBeNull();
  });
});

describe("the opening of a document", () => {
  it.each(["docx", "pptx", "text"] as const)("%s shows its first four non-empty lines, cut to length, without page counts", (kind) => {
    const long = "🌏".repeat(61);
    const text = "\r\n " + long + "\n \n第一行\n" + long + "\r最后一行\n更多";
    const cut = "🌏".repeat(59) + "…";
    expect(previewFromText(kind, text)).toStrictEqual({ title: cut, lines: ["第一行", cut, "最后一行"] });
    expect(previewFromText(kind, " \n\t")).toBeNull();
    expect(previewFromText(kind, "## 标题")).toStrictEqual({ title: "## 标题", lines: [] });
  });

  it("only slides lose the reader's own 「## 第 N 页」 headings: in a Word or a text file that line is the person's", () => {
    const text = "## 第 1 页\n封面\n## 第 2 页\n目录";
    expect(previewFromText("pptx", text)).toStrictEqual({ title: "封面", lines: ["目录"] });
    expect(previewFromText("pptx", "## 第 1 页\n \n")).toBeNull();
    for (const kind of ["docx", "text"] as const) expect(previewFromText(kind, text)).toStrictEqual({ title: "## 第 1 页", lines: ["封面", "## 第 2 页", "目录"] });
  });
});
