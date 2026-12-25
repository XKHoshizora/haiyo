import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CHILD_DEADLINE_MS, CHILD_MEMORY_BYTES, childScript, runChild } from "../src/attachments/reading/launch.ts";
import { VIEW_CHARS } from "../src/attachments/routes.ts";
import { docx, documentXml, pptx, shape, xlsx, zip, type Part } from "./fixtures/reading/make.ts";

/**
 * A Word file as a person's view has it (design 2026-12-22; `reading/docx-view.ts`), through the real child: Markdown, or the lines an
 * Agent reads where it cannot be read so. The samples are read by the web's tests too (app/web/tests/word-view.test.js), which hold what
 * the page draws of the same Markdown.
 */

const WORD = JSON.parse(readFileSync(new URL("../../shared/fixtures/word-view.json", import.meta.url), "utf8")) as {
  styles: string;
  numbering: string;
  rels: string;
  footnotes: string;
  samples: Array<{ name: string; body: string; lines: string; markdown: string }>;
};
const PARTS: Part[] = [
  { name: "word/styles.xml", data: WORD.styles },
  { name: "word/numbering.xml", data: WORD.numbering },
  { name: "word/_rels/document.xml.rels", data: WORD.rels },
  { name: "word/footnotes.xml", data: WORD.footnotes },
];
/** The shared parts, with one of them another. */
const withPart = (name: string, data: string): Part[] => [...PARTS.filter((part) => part.name !== name), { name, data }];

async function read(file: Buffer, { view = true, chars = VIEW_CHARS } = {}) {
  const t0 = Date.now();
  const got = await runChild({ limited: false, script: childScript() }, { kind: "office", from: 0, chars, ...(view ? { view } : {}) }, file, new AbortController().signal);
  if (got.how !== "answered") throw new Error(`the child ${got.how}`);
  const { kind, end, code, rss } = got.header as { kind?: string; end?: boolean; code?: string; rss: number };
  return { shown: { kind: kind ?? code, end, text: got.body.toString("utf8") }, ms: Date.now() - t0, memory: rss * 1024 };
}
const viewOf = async (file: Buffer, chars?: number) => (await read(file, { chars })).shown;
const linesOf = async (file: Buffer) => (await read(file, { view: false })).shown;

const p = (words: string, props = "", run = "") => `<w:p>${props && `<w:pPr>${props}</w:pPr>`}<w:r>${run && `<w:rPr>${run}</w:rPr>`}<w:t xml:space="preserve">${words}</w:t></w:r></w:p>`;
const item = (words: string, level = 0, list = 1) => p(words, `<w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="${list}"/></w:numPr>`);
const row = (...cells: string[]) => `<w:tr>${cells.map((c) => `<w:tc>${p(c)}</w:tc>`).join("")}</w:tr>`;
const table = (...rows: string[]) => `<w:tbl><w:tblGrid><w:gridCol/><w:gridCol/></w:tblGrid>${rows.join("")}</w:tbl>`;

describe("a Word file as Markdown", () => {
  it.each(WORD.samples)("$name", async ({ body, markdown }) => {
    expect(await viewOf(docx(body, PARTS))).toEqual({ kind: "markdown", end: true, text: markdown });
  });

  it("a file with no styles, numbers or notes is its paragraphs, and an empty one is empty", async () => {
    expect(await viewOf(docx(p("一") + "<w:p/>" + item("二") + p("三", '<w:pStyle w:val="a9"/>')))).toEqual({ kind: "markdown", end: true, text: "一\n\n二\n\n三\n" });
    expect(await viewOf(docx("<w:p/><w:sectPr/>"))).toEqual({ kind: "markdown", end: true, text: "" });
  });

  it("a very long chain of styles, and a list whose name leads back to itself, end", async () => {
    const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
    const chain = Array.from({ length: 5000 }, (_, k) => `<w:style w:type="paragraph" w:styleId="s${k}"><w:basedOn w:val="s${k + 1}"/></w:style>`).join("");
    const lists = `<w:numbering ${W}><w:abstractNum w:abstractNumId="0"><w:styleLink w:val="x"/><w:numStyleLink w:val="x"/><w:lvl w:ilvl="0"><w:start w:val="7"/><w:lvlText w:val="%1.%1"/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>`;
    const body = Array.from({ length: 300 }, (_, k) => p("字", `<w:pStyle w:val="s${k}"/>`)).join("") + item("单");
    const { shown } = await read(docx(body, [{ name: "word/styles.xml", data: `<w:styles ${W}>${chain}</w:styles>` }, { name: "word/numbering.xml", data: lists }]));
    expect(shown).toEqual({ kind: "markdown", end: true, text: `${"字\n\n".repeat(300)}7\\.7 单\n` });
  });
});

describe("a page that is full", () => {
  it("ends inside a paragraph between two characters, its marks closed; the text ends with a line break and says that it goes on", async () => {
    const bold = docx(p("开头") + p("粗".repeat(50), "", "<w:b/>") + p("后面"));
    const got = await viewOf(bold, 20);
    expect(got).toEqual({ kind: "markdown", end: false, text: `开头\n\n**${"粗".repeat(11)}**\n` });
    expect([...got.text].length).toBe(20);
    expect((await viewOf(bold, 21)).text).toBe(`开头\n\n**${"粗".repeat(12)}**\n`);
    // (A character that takes two is not halved, and none of what looks like a mark loses its escape.)
    expect(await viewOf(docx(p("*".repeat(9))), 10)).toEqual({ kind: "markdown", end: false, text: `${"\\*".repeat(4)}\n` });
    expect(await viewOf(docx(p("🍎".repeat(9))), 5)).toEqual({ kind: "markdown", end: false, text: `${"🍎".repeat(4)}\n` });
  });

  // (What a paragraph takes is counted as it is read: counted too high, its last words would be missing here.)
  it("holds a document that takes just as much as it has, marks, addresses and all", async () => {
    for (const { name, body, markdown } of WORD.samples) expect([name, await viewOf(docx(body, PARTS), [...markdown].length)]).toEqual([name, { kind: "markdown", end: true, text: markdown }]);
  }, 60_000);

  it("ends between two rows of a table", async () => {
    const rows = table(row("品名", "单价"), row("苹果", "12"), row("梨", "3"));
    const first = "| 品名 | 单价 |\n| --- | --- |\n| 苹果 | 12 |\n";
    expect(await viewOf(docx(rows), [...first].length + 5)).toEqual({ kind: "markdown", end: false, text: first });
  });

  // (A form or a CV is often one table, with most of its words in one row.)
  it("a row that does not fit is left to the next page only where the half of this one is full; else the file is its lines, which show the row's beginning", async () => {
    const long = (before: number, words: number) => docx(p("前".repeat(before)) + table(row("长".repeat(words), "x")) + p("后"));
    for (const file of [long(1, VIEW_CHARS), long(1, 3 * VIEW_CHARS), long(100, VIEW_CHARS - 50), long(VIEW_CHARS / 2 - 10, VIEW_CHARS)]) {
      const got = await viewOf(file);
      expect([got.kind, got.end, [...got.text].length]).toEqual(["docx", false, VIEW_CHARS]);
      expect(got).toEqual(await linesOf(file));
    }
    const half = VIEW_CHARS / 2;
    expect(await viewOf(long(half, half))).toEqual({ kind: "markdown", end: false, text: `${"前".repeat(half)}\n` });
  });

  it("ends at the page's own size, exactly, whatever the file holds", async () => {
    for (const body of [item("项").repeat(9000), p("a.b").repeat(9000), table(row("一", "二").repeat(9000)), p("字".repeat(40_000))]) {
      const got = await viewOf(docx(body, PARTS));
      expect([got.kind, got.end, got.text.endsWith("\n")]).toEqual(["markdown", false, true]);
      expect([...got.text].length).toBeLessThanOrEqual(VIEW_CHARS);
      expect([...got.text].length).toBeGreaterThan(VIEW_CHARS - 60);
    }
  });
});

describe("a file whose looks cannot be read is shown as its lines", () => {
  const body = p("标题", '<w:pStyle w:val="1"/>') + item("甲") + p("字", "", '<w:rStyle w:val="strong"/>');
  const lines = { kind: "docx", end: true, text: "标题\n甲\n字\n" };

  it.each([
    ["a numbering part that breaks off", withPart("word/numbering.xml", WORD.numbering.slice(0, 400))],
    ["a numbering part that is no XML", withPart("word/numbering.xml", "PK\u0003\u0004<")],
    ["a numbering part with a document type", withPart("word/numbering.xml", '<!DOCTYPE x [<!ENTITY a "b">]><x/>')],
    ["a numbering part nested too deep", withPart("word/numbering.xml", "<x>".repeat(300) + "</x>".repeat(300))],
    ["words outside a paragraph", PARTS],
  ])("%s", async (what, parts) => {
    const own = what === "words outside a paragraph" ? `<w:r><w:t>散</w:t></w:r>${body}` : body;
    expect(await viewOf(docx(own, parts))).toEqual({ ...lines, text: own === body ? lines.text : `散${lines.text}` });
  });

  it("a part larger than is held: numbering, relationships, styles", async () => {
    for (const name of ["word/numbering.xml", "word/_rels/document.xml.rels", "word/styles.xml"]) {
      const own = PARTS.find((part) => part.name === name)!.data as string;
      const at = own.lastIndexOf("</");
      const got = await viewOf(docx(body, withPart(name, `${own.slice(0, at)}${" ".repeat(9 * 1024 * 1024)}${own.slice(at)}`)));
      expect(got).toEqual(lines);
    }
  });

  it("a document that is broken itself is refused as it always was", async () => {
    const broken = zip([{ name: "word/document.xml", data: documentXml(body).slice(0, -20) }, ...PARTS]);
    expect((await viewOf(broken)).kind).toBe("damaged");
  });
});

it("a workbook and slides are what they always were", async () => {
  const book = xlsx({ sheets: [{ name: "表", xml: '<sheetData><row r="1"><c r="A1"><v>42</v></c></row></sheetData>' }] });
  const slides = pptx([shape(["标题", "正文"])]);
  for (const [kind, file] of [["xlsx", book], ["pptx", slides]] as const) {
    expect(await viewOf(file)).toEqual(await linesOf(file));
    expect((await viewOf(file)).kind).toBe(kind);
  }
});

describe("a stranger's file", () => {
  it("very many short links to long addresses are no more than the page they fill, in a paragraph, a heading, a list and a cell, also one a paragraph", async () => {
    const addresses = Array.from({ length: 4 }, (_, k) => `https://example.com/${k}${"-".repeat(1900)}`);
    const rels = `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${addresses.map((to, k) => `<Relationship Id="r${k}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${to}" TargetMode="External"/>`).join("")}</Relationships>`;
    const links = Array.from({ length: 100_000 }, (_, k) => `<w:hyperlink r:id="r${k % 4}"><w:r><w:t>a</w:t></w:r></w:hyperlink>`);
    const paragraph = (props: string) => `<w:p><w:pPr>${props}</w:pPr>${links.join("")}</w:p>`;
    const cell = (inner: string) => `<w:tbl><w:tblGrid><w:gridCol/><w:gridCol/></w:tblGrid><w:tr><w:tc>${inner}</w:tc><w:tc><w:p/></w:tc></w:tr></w:tbl>`;
    const files = {
      paragraph: paragraph(""),
      heading: paragraph('<w:pStyle w:val="bt3"/>'),
      list: paragraph('<w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr>'),
      cell: cell(paragraph("")),
      "paragraphs of a cell": cell(links.map((link) => `<w:p>${link}</w:p>`).join("")),
    };
    for (const [name, body] of Object.entries(files)) {
      const { shown, ms, memory } = await read(docx(body, withPart("word/_rels/document.xml.rels", rels)));
      // (Four of these links fill the page; a row longer than the page is the file's lines.)
      expect([name, shown.kind, shown.end, shown.text.match(/\[a\]\(https/g)?.length]).toEqual([name, ...(name.endsWith("cell") ? ["docx", false, undefined] : ["markdown", false, 4])]);
      expect(ms, name).toBeLessThan(CHILD_DEADLINE_MS);
      expect(memory, name).toBeLessThan(CHILD_MEMORY_BYTES);
    }
  }, 120_000);

  it("no more memory and time than the reader has, whatever is repeated: one endless paragraph, runs that change at every letter, cells without number, notes called over and over, fields in fields", async () => {
    const many = 3_000_000;
    const files = {
      paragraph: docx(p("字".repeat(8_000_000))),
      spaces: docx(p(`${" ".repeat(8_000_000)}后`)),
      runs: docx(`<w:p>${"<w:r><w:rPr><w:b/></w:rPr><w:t>a</w:t></w:r><w:r><w:rPr><w:i/></w:rPr><w:t>b</w:t></w:r>".repeat(300_000)}</w:p>`),
      cells: docx(`<w:tbl><w:tr>${"<w:tc/>".repeat(many)}</w:tr></w:tbl>`),
      emptyRows: docx(`<w:tbl>${"<w:tr/>".repeat(many)}</w:tbl>`),
      notes: docx(`<w:p>${'<w:r><w:footnoteReference w:id="2"/></w:r>'.repeat(500_000)}</w:p>`, PARTS),
      emptyItems: docx(item("").repeat(300_000), PARTS),
    };
    for (const [name, file] of Object.entries(files)) {
      const { shown, ms, memory } = await read(file);
      // (A row without end is longer than any page: the lines.)
      expect([name, shown.kind]).toEqual([name, name === "cells" ? "docx" : "markdown"]);
      expect([...shown.text].length, name).toBeLessThanOrEqual(VIEW_CHARS);
      expect(ms, name).toBeLessThan(CHILD_DEADLINE_MS);
      expect(memory, name).toBeLessThan(CHILD_MEMORY_BYTES);
    }
    // (Fields nested deeper than any program writes them: the lines.)
    expect((await viewOf(docx(`<w:p>${'<w:r><w:fldChar w:fldCharType="begin"/></w:r>'.repeat(many / 10)}<w:r><w:t>字</w:t></w:r></w:p>`))).kind).toBe("docx");
  }, 120_000);
});

describe("what an Agent reads", () => {
  // (Written by the reader as it was before there was a view of its own for a person.)
  it.each(WORD.samples)("is the lines it always was: $name", async ({ body, lines }) => {
    expect(await linesOf(docx(body, PARTS))).toEqual({ kind: "docx", end: true, text: lines });
  });
});
