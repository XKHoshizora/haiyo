// What the viewer draws of the reader's text (src/data/fileText.js), against the texts the service's preview is tested with too.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { fileTextView } from "../src/data/fileText.js";

const SAMPLES = JSON.parse(readFileSync(new URL("../../shared/fixtures/reader-texts.json", import.meta.url), "utf8"));

describe("the shared samples of the reader's text", () => {
  it.each(SAMPLES)("$name", ({ kind, text, end, view }) => {
    expect(fileTextView({ kind, text, end })).toStrictEqual(view);
  });
});

describe("a text file that is a table or Markdown", () => {
  const table = (text, end = true, form = "csv") => fileTextView({ kind: "text", text, end }, form).blocks;

  it.each([
    ["commas, a cell in quotes with a comma, a line break and a quote in it", '名称,单价,备注\r\n苹果,3,"脆,甜\n""好吃"""\r\n梨,2,\r\n', [["名称", "单价", "备注"], ["苹果", "3", '脆,甜\n"好吃"'], ["梨", "2", ""]]],
    ["semicolons, where a comma is the decimal mark", "Produkt;Preis\nApfel;1,20\n", [["Produkt", "Preis"], ["Apfel", "1,20"]]],
    ["the same without a heading, after a blank line", "\r\nApfel;1,20\r\nBirne;2\r\n", [["Apfel", "1,20"], ["Birne", "2"]]],
    ["tabs, a row that starts with an empty cell, a blank line", "\t一月\t二月\n\n收入\t10\t12", [["", "一月", "二月"], ["收入", "10", "12"]]],
    ["one column", "苹果\n梨\n", [["苹果"], ["梨"]]],
  ])("%s", (_what, text, rows) => {
    expect(table(text)).toStrictEqual([rows]);
  });

  it("a .tsv's cells stand between tabs, whatever else its first line holds", () => {
    expect(table("品名,色,形\t単価\nりんご,赤\t300", true, "tsv")).toStrictEqual([[["品名,色,形", "単価"], ["りんご,赤", "300"]]]);
  });

  it("the row the part shown stopped in is not shown; a quote that never closes is no table; nor is an empty file", () => {
    expect(table("品名,数量\n苹果,12", false)).toStrictEqual([[["品名", "数量"]]]);
    expect(table('品名,备注\n苹果,"脆,\n', false)).toStrictEqual([[["品名", "备注"]]]);
    expect(table('"没有写完,1\n苹果,2\n')).toStrictEqual(['"没有写完,1\n苹果,2']);
    expect(table("")).toStrictEqual([]);
  });

  it("Markdown is handed on as it is written; a file of another kind inside is what it is, whatever its name", () => {
    expect(fileTextView({ kind: "text", text: "# 周报\n- 一\n", end: true }, "markdown")).toStrictEqual({ markdown: "# 周报\n- 一\n" });
    expect(fileTextView({ kind: "text", text: "| 品名 | 单价 |\n| --- | --- |\n| 苹果 | 12", end: false }, "markdown")).toStrictEqual({ markdown: "| 品名 | 单价 |\n| --- | --- |\n" });
    expect(fileTextView({ kind: "text", text: "# 周报\n这一段没", end: false }, "markdown")).toStrictEqual({ markdown: "# 周报\n这一段没" });
    expect(fileTextView({ kind: "text", text: "\n", end: true }, "markdown")).toStrictEqual({ blocks: [""] });
    expect(fileTextView({ kind: "xlsx", text: "## 表\n1\ta,b\n", end: true }, "csv")).toStrictEqual({ sheets: [{ name: "表", rows: [{ n: "1", cells: ["a,b"] }] }] });
    expect(fileTextView({ kind: "docx", text: "# 一\n", end: true }, "markdown")).toStrictEqual({ blocks: ["# 一"] });
    // A Word document an Agent made here comes as the Markdown it was written from, whatever it is named.
    expect(fileTextView({ kind: "markdown", text: "# 周报\n1. 一\n", end: true })).toStrictEqual({ markdown: "# 周报\n1. 一\n" });
  });
});

describe("a text with nothing to draw", () => {
  it("an empty file has no blocks; a file that is one long unfinished paragraph shows what was read of it", () => {
    expect(fileTextView({ kind: "text", text: "", end: true })).toStrictEqual({ blocks: [] });
    expect(fileTextView({ kind: "text", text: "一行没完", end: false })).toStrictEqual({ blocks: ["一行没完"] });
    expect(fileTextView({ kind: "xlsx", text: "## 表\n1\t12", end: false })).toStrictEqual({ sheets: [{ name: "表", rows: [] }] });
  });
});
