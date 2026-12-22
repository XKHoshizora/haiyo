import { describe, expect, it } from "vitest";
import { Emitter } from "../src/attachments/reading/scan.ts";
import { previewFromText } from "../src/attachments/reading/preview.ts";
import { readXlsx } from "../src/attachments/reading/xlsx.ts";
import { readZip } from "../src/attachments/reading/zip.ts";
import { makeFile, MAKING_WAITING_MAX } from "../src/attachments/making/run.ts";
import { checkTable, previewOf, readWritten, sheetName, type Checked } from "../src/attachments/making/table.ts";
import type { MakeQuestion, MakeReply } from "../src/attachments/making/worker.ts";
import { displayWidth, escapeUnderscores, expectedText, workbookOf, writeXlsx, xlsxParts, type Workbook } from "../src/attachments/making/xlsx.ts";
import { checkWorkbook, type XmlNode } from "./helpers/ooxml.ts";

/**
 * The Excel writer (design 2026-12-16 §1, §5; attachments/making/xlsx.ts) and the worker it runs in (run.ts, worker.ts). There is no
 * Excel here: every file is held to a strict reading of ECMA-376 (helpers/ooxml.ts `checkWorkbook`) and read back with our own reader
 * (attachments/reading/xlsx.ts), as people's workbooks are read.
 */

const checked = (sheets: unknown): Checked => {
  const out = checkTable(readWritten(JSON.stringify(sheets)));
  if (!out.ok) throw new Error(JSON.stringify(out.problems));
  return out.checked;
};
async function readBack(bytes: Buffer): Promise<string> {
  const out = new Emitter(0, Number.MAX_SAFE_INTEGER);
  await readXlsx(readZip(bytes), out);
  return out.page;
}
const child = (node: XmlNode, name: string): XmlNode => node.children.find((c) => c.name === name)!;
const cells = (sheet: XmlNode): XmlNode[] => child(sheet, "sheetData").children.flatMap((r) => r.children);
const cellAt = (sheet: XmlNode, ref: string): XmlNode | undefined => cells(sheet).find((c) => c.attrs.get("r") === ref);

const ZH = [
  {
    name: "报价",
    columns: [
      { title: "供应商", type: "text" },
      { title: "单价（元）", type: "money" },
      { title: "运费（元）", type: "money" },
      { title: "含运费（元）", type: "money", calc: "[单价（元）]+[运费（元）]", total: "sum" },
      { title: "税率", type: "percent" },
      { title: "报价日", type: "date" },
      { title: "网址", type: "link" },
      { title: "出处", type: "source" },
    ],
    rows: [
      ["A公司", 12000, 1500, null, 13, "2026-12-01", "https://a.example/报价?x=1&y=2", "A公司报价.xlsx 第4行"],
      ["B公司", 12300.5, 0, null, 6.5, "2026-12-03", null, "B公司.pdf 第2页"],
      ["C公司", 12500, 800, null, 0, "1900-03-01", "http://c.example", null],
    ],
  },
];

describe("a workbook Excel opens without a repair", () => {
  it("every part with its content type, every relationship resolving, every child in its schema's order, every index and count true", async () => {
    const book = workbookOf(checked(ZH));
    const bytes = writeXlsx(book);
    const { parts, sheets, strings, styles } = checkWorkbook(bytes);
    expect([...parts.keys()]).toEqual([
      "[Content_Types].xml",
      "_rels/.rels",
      "xl/workbook.xml",
      "xl/_rels/workbook.xml.rels",
      "xl/worksheets/sheet1.xml",
      "xl/worksheets/_rels/sheet1.xml.rels",
      "xl/styles.xml",
      "xl/sharedStrings.xml",
    ]);
    expect(sheets.map((s) => s.name)).toEqual(["报价"]);
    expect(strings).toContain("A公司");
    // The font Office uses for Chinese, with its character set.
    expect(child(child(styles, "fonts").children[0]!, "name").attrs.get("val")).toBe("等线");
    expect(child(child(styles, "fonts").children[0]!, "charset").attrs.get("val")).toBe("134");
    // Asked to calculate on open, its formulas carrying our values meanwhile.
    expect(parts.get("xl/workbook.xml")!.toString()).toContain('<calcPr calcId="191029" fullCalcOnLoad="1"/>');
  });

  it("a formula only where calc or total asked for one, our value beside it; every text a shared string, in a column formatted as Text", async () => {
    const { sheets, styles } = checkWorkbook(writeXlsx(workbookOf(checked(ZH))));
    const ws = sheets[0]!.xml;
    const formulas = cells(ws).filter((c) => c.children.some((x) => x.name === "f"));
    expect(formulas.map((c) => [c.attrs.get("r"), child(c, "f").text, child(c, "v").text])).toEqual([
      ["D2", "B2+C2", "13500"],
      ["D3", "B3+C3", "12300.5"],
      ["D4", "B4+C4", "13300"],
      ["D5", "SUM(D2:D4)", "39100.5"],
    ]);
    // The totals row names its kind where the first column is text.
    expect(child(cellAt(ws, "A5")!, "v").text).toBeDefined();
    const xfs = child(styles, "cellXfs").children;
    const formatOf = (ref: string) => xfs[Number(cellAt(ws, ref)!.attrs.get("s"))]!.attrs.get("numFmtId");
    // Text 49, money with separators (decimals here: one value is not whole), percent with one decimal, a day yyyy-mm-dd.
    expect([formatOf("A2"), formatOf("B2"), formatOf("E2"), formatOf("F2"), formatOf("H2")]).toEqual(["49", "4", "164", "165", "49"]);
    const cols = child(ws, "cols").children;
    expect(xfs[Number(cols[0]!.attrs.get("style"))]!.attrs.get("numFmtId")).toBe("49");
    const formats = child(styles, "numFmts").children.map((f) => [f.attrs.get("numFmtId"), f.attrs.get("formatCode")]);
    expect(formats).toEqual([["164", "0.0%"], ["165", "yyyy-mm-dd"]]);
    // The header bold, frozen, filtered; the link a real hyperlink.
    expect(child(child(ws, "sheetViews").children[0]!, "pane").attrs.get("state")).toBe("frozen");
    expect(child(ws, "autoFilter").attrs.get("ref")).toBe("A1:H4");
    expect(child(ws, "hyperlinks").children.map((h) => h.attrs.get("ref"))).toEqual(["G2", "G4"]);
  });

  it("read back by our own reader exactly as the layout says: numbers as the sheet shows them, the day as its date (the 1900 system's quirk included)", async () => {
    const book = workbookOf(checked(ZH));
    const text = await readBack(writeXlsx(book));
    expect(text).toBe(expectedText(book));
    expect(text.split("\n").slice(0, 5)).toEqual([
      "## 报价",
      "1\t供应商\t单价（元）\t运费（元）\t含运费（元）\t税率\t报价日\t网址\t出处",
      "2\tA公司\t12,000.00\t1,500\t13,500.00\t13.0%\t2026-12-01\thttps://a.example/报价?x=1&y=2\tA公司报价.xlsx 第4行",
      "3\tB公司\t12,300.50\t0\t12,300.50\t6.5%\t2026-12-03\t\tB公司.pdf 第2页",
      "4\tC公司\t12,500.00\t800\t13,300.00\t0.0%\t1900-03-01\thttp://c.example",
    ]);
    expect(text.split("\n")[5]).toBe("5\t合计\t\t\t39,100.50");
  });

  it("the card and the opened file say the same numbers: what the reader reads of the workbook is the card's own table", async () => {
    const c = checked(ZH);
    const card = previewOf(c.table);
    const opened = previewFromText("xlsx", await readBack(writeXlsx(workbookOf(c))));
    if (opened === null || !("columns" in opened)) throw new Error("no table");
    expect(opened.columns).toEqual(card.columns);
    expect(opened.rows.slice(0, card.rows.length)).toEqual(card.rows);
  });

  it("text that looks like a formula — =, +, -, @, the full-width ＝＋－＠, a tab or a line break first — is text in the file, never a formula", async () => {
    const hostile = ["=HYPERLINK(\"http://evil\",\"x\")", "+1+1", "-1+1", "@SUM(A1)", "＝1+1", "＋1", "－1", "＠x", "\t=1", "\n=1", "=cmd|' /C calc'!A0"];
    const book = workbookOf(checked([{ name: "s", columns: [{ title: "t", type: "text" }, { title: "备注", type: "source" }], rows: hostile.map((h) => [h, h]) }]));
    const { sheets, strings } = checkWorkbook(writeXlsx(book));
    expect(cells(sheets[0]!.xml).filter((c) => c.children.some((x) => x.name === "f"))).toEqual([]);
    expect(cells(sheets[0]!.xml).every((c) => c.attrs.get("t") === "s")).toBe(true);
    for (const h of hostile) expect(strings).toContain(h);
    expect(await readBack(writeXlsx(book))).toBe(expectedText(book));
  });

  it("what XML cannot hold is taken out, a pair of surrogates kept whole, `_x0041_` kept as written, spaces at the ends kept", async () => {
    const book = workbookOf(checked([{ name: "s", columns: [{ title: "t", type: "text" }], rows: [["a\u0001b\uFFFEc\uD83D"], ["😀𠮷"], ["_x0041_ and _X0041_"], ["  两头有空格  "], ["多行\n第二行"]] }]));
    const { strings } = checkWorkbook(writeXlsx(book));
    expect(strings).toEqual(["t", "abc", "😀𠮷", escapeUnderscores("_x0041_ and _X0041_"), "  两头有空格  ", "多行\n第二行"]);
    // (Excel reads only the lower-case form as an escape.)
    expect(strings[3]).toBe("_x005F_x0041_ and _X0041_");
    expect(await readBack(writeXlsx(book))).toBe(expectedText(book));
  });

  it("Japanese and English tables get their own fonts; widths count an East Asian character twice", () => {
    const ja = workbookOf(checked([{ name: "見積", columns: [{ title: "会社", type: "text" }, { title: "金額（円）", type: "money" }], rows: [["株式会社サンプル", 120000]] }]));
    const en = workbookOf(checked([{ name: "Quotes", columns: [{ title: "Vendor", type: "text" }, { title: "Price", type: "money" }], rows: [["Acme", 120000]] }]));
    expect([ja.font.name, ja.font.charset, en.font.name]).toEqual(["游ゴシック", 128, "Calibri"]);
    expect(displayWidth("株式会社サンプル")).toBe(16);
    expect(displayWidth("Acme Ltd")).toBe(8);
    expect(ja.sheets[0]!.columns[0]!.width).toBeGreaterThan(en.sheets[0]!.columns[0]!.width);
    for (const book of [ja, en]) checkWorkbook(writeXlsx(book));
  });

  it("sheet names by Excel's rules: no \\ / ? * [ ] :, at most 31 characters without splitting a pair, not History, no quote at an end, unique", () => {
    const taken = new Set<string>();
    expect(sheetName("a/b:c*d?e[f]g\\h", 0, taken)).toBe("a_b_c_d_e_f_g_h");
    expect(sheetName("", 1, taken)).toBe("Sheet2");
    expect(sheetName("history", 2, taken)).toBe("history_");
    expect(sheetName("'引用'", 3, taken)).toBe("引用");
    expect(sheetName("引用", 4, taken)).toBe("引用 (2)");
    expect(sheetName("SHEET2", 5, taken)).toBe("SHEET2 (2)");
    expect(sheetName("ＳＨＥＥＴ２", 6, taken)).toBe("ＳＨＥＥＴ２ (3)");
    const long = sheetName(`${"表".repeat(30)}😀😀`, 7, taken);
    expect(long).toBe("表".repeat(30));
    const book = workbookOf(
      checked([
        { name: "数据", columns: [{ title: "a", type: "number" }], rows: [[1]] },
        { name: "数据", columns: [{ title: "a", type: "number" }], rows: [[2]] },
        { name: "O'Brien's", columns: [{ title: "a", type: "number" }], rows: [[3]] },
      ]),
    );
    const { sheets, parts } = checkWorkbook(writeXlsx(book));
    expect(sheets.map((s) => s.name)).toEqual(["数据", "数据 (2)", "O'Brien's"]);
    expect(parts.get("xl/workbook.xml")!.toString()).toContain("'O''Brien''s'!$A$1:$A$2");
  });

  it("whole money without decimals, a percent with as many decimals as it needs; the totals row ours, named by its kinds", () => {
    const book = workbookOf(
      checked([
        {
          name: "s",
          columns: [
            { title: "名", type: "text" },
            { title: "円", type: "money", total: "sum" },
            { title: "率", type: "percent", total: "avg" },
          ],
          rows: [["a", 1000, 10], ["b", 2000, 20]],
        },
      ]),
    );
    const { sheets, styles } = checkWorkbook(writeXlsx(book));
    const xfs = child(styles, "cellXfs").children;
    const formatOf = (ref: string) => xfs[Number(cellAt(sheets[0]!.xml, ref)!.attrs.get("s"))]!.attrs.get("numFmtId");
    expect([formatOf("B2"), formatOf("C2"), formatOf("A4"), formatOf("B4"), formatOf("C4")]).toEqual(["3", "9", "49", "3", "9"]);
    expect([child(cellAt(sheets[0]!.xml, "B4")!, "f").text, child(cellAt(sheets[0]!.xml, "C4")!, "f").text, child(cellAt(sheets[0]!.xml, "C4")!, "v").text]).toEqual(["SUM(B2:B3)", "ROUND(AVERAGE(C2:C3),4)", "0.15"]);
  });

  it("a number column's unit is in its header, never in a cell; stated decimals are its format", async () => {
    const book = workbookOf(checked([{ name: "s", columns: [{ title: "重量", type: "number", unit: "kg", decimals: 1 }, { title: "价", type: "money", unit: "元", decimals: 2 }], rows: [[1.5, 3]] }]));
    expect(book.sheets[0]!.header).toEqual(["重量（kg）", "价（元）"]);
    const { sheets, styles } = checkWorkbook(writeXlsx(book));
    const xfs = child(styles, "cellXfs").children;
    const code = (ref: string) => {
      const id = xfs[Number(cellAt(sheets[0]!.xml, ref)!.attrs.get("s"))]!.attrs.get("numFmtId");
      return child(styles, "numFmts").children.find((f) => f.attrs.get("numFmtId") === id)?.attrs.get("formatCode") ?? id;
    };
    expect([code("A2"), code("B2")]).toEqual(["0.0", "4"]);
    expect(await readBack(writeXlsx(book))).toBe(expectedText(book));
  });

  it("several sheets: each with its own part, its filter's defined name and its first sheet selected", () => {
    const book: Workbook = workbookOf(
      checked([
        { name: "一", columns: [{ title: "a", type: "text" }], rows: [["x"]] },
        { name: "二", columns: [{ title: "a", type: "text" }], rows: [["y"]] },
      ]),
    );
    const parts = xlsxParts(book).map((p) => p.name);
    expect(parts).toContain("xl/worksheets/sheet2.xml");
    const { sheets } = checkWorkbook(writeXlsx(book));
    expect(sheets.map((s) => child(s.xml, "sheetViews").children[0]!.attrs.get("tabSelected"))).toEqual(["1", undefined]);
  });
});

/** The service's side of the worker's one question, as it answers in its own conversation: nothing withheld, no file cited. */
const asked: MakeQuestion[] = [];
const answer = async (q: MakeQuestion): Promise<MakeReply> => {
  asked.push(q);
  return q.kind === "table" ? { kind: "table", names: {}, read: {} } : { kind: "document", pictures: [] };
};
const job = (sheets: unknown = ZH, maxBytes = 10_000_000, notes: Array<{ text: string; vault: boolean }> = [], name = "报价.xlsx") => ({ kind: "xlsx" as const, sheets, written: JSON.stringify({ sheets }), earlier: null, name, maxBytes, mark: null, notes });

describe("made in a worker of its own", () => {
  it("the model's input goes to the worker as it came: checked, calculated, laid out, written and read back there", async () => {
    asked.length = 0;
    const made = await makeFile(job(), new AbortController().signal, answer);
    expect(made.ok).toBe(true);
    if (made.ok) expect(await readBack(made.bytes)).toBe(expectedText(workbookOf(checked(ZH))));
    // Its one question: every place it shows, as the guard reads it, and what it cites.
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ kind: "table", cited: [] });
  });

  it("a problem is found in the worker and said; nothing is asked", async () => {
    asked.length = 0;
    const made = await makeFile(job([{ columns: [{ title: "a", type: "number" }], rows: [["x"]] }]), new AbortController().signal, answer);
    expect(made).toEqual({ ok: false, why: "problems", problems: [{ check: "value", text: "「a」第 1 行是「x」：数字列的格子只写数，比如 1234.5；千分位、货币、单位和 % 都不写进格子，单位写在这一列的 unit 上。" }] });
    expect(asked).toEqual([]);
  });

  it("larger than one file may be: said, with its size, and nothing handed over", async () => {
    const made = await makeFile(job(ZH, 100), new AbortController().signal, answer);
    expect(made).toMatchObject({ ok: false, why: "too_big" });
    expect((made as { size: number }).size).toBeGreaterThan(100);
  });

  it("past its deadline the worker is ended and the call answered", async () => {
    expect(await makeFile(job(), new AbortController().signal, answer, 1)).toEqual({ ok: false, why: "timeout" });
  });

  it("an aborted call rejects with its reason, and the next call is made as ever", async () => {
    const abort = new AbortController();
    const made = makeFile(job(), abort.signal, answer);
    abort.abort(new Error("stopped"));
    await expect(made).rejects.toThrow("stopped");
    expect((await makeFile(job(), new AbortController().signal, answer)).ok).toBe(true);
  });

  it("the place's guard runs in the worker over the file as written: any hit, wherever it is, and the whole file is not made — said by where only", async () => {
    const note = [{ text: "门禁密码是 884212", vault: true }];
    const made = (sheets: unknown, name = "表.xlsx") => makeFile(job(sheets, 10_000_000, note, name), new AbortController().signal, answer);
    const one = (columns: unknown[], rows: unknown[][], name = "表") => [{ name, columns, rows }];
    // A number in a cell, as written or as shown.
    expect(await made(one([{ title: "名", type: "text" }, { title: "号", type: "number" }], [["门", 884212]]))).toEqual({ ok: false, why: "vault", where: "cell" });
    expect(await made(one([{ title: "名", type: "text" }, { title: "号", type: "money" }], [["门", 884212]]))).toEqual({ ok: false, why: "vault", where: "cell" });
    // A constant in a calc: in the formula's text (the review's 884212/[n]).
    expect(await made(one([{ title: "n", type: "number" }, { title: "q", type: "number", calc: "884212/[n]" }], [[2]]))).toEqual({ ok: false, why: "vault", where: "formula" });
    // Split across two cells: the row joined.
    expect(await made(one([{ title: "a", type: "text" }, { title: "b", type: "text" }], [["884", "212"]]))).toEqual({ ok: false, why: "vault", where: "together" });
    // A sheet's name, a title, the file's name, a source cell named after a file.
    expect(await made(one([{ title: "a", type: "text" }], [["x"]], "884212"))).toEqual({ ok: false, why: "vault", where: "sheet" });
    expect(await made(one([{ title: "884212", type: "text" }], [["x"]]))).toEqual({ ok: false, why: "vault", where: "cell" });
    expect(await made(one([{ title: "a", type: "text" }], [["x"]]), "884212.xlsx")).toEqual({ ok: false, why: "vault", where: "name" });
    const named = async (q: MakeQuestion): Promise<MakeReply> => (q.kind === "table" ? { kind: "table", names: { f1: "门禁 884212.txt" }, read: {} } : { kind: "document", pictures: [] });
    expect(await makeFile(job(one([{ title: "a", type: "text" }, { title: "出处", type: "source" }], [["x", "f1"]]), 10_000_000, note), new AbortController().signal, named)).toEqual({ ok: false, why: "vault", where: "cell" });
    // A calculated value: 442106 × 2.
    expect(await made(one([{ title: "a", type: "number" }, { title: "b", type: "number", calc: "[a]*2" }], [[442106]]))).toEqual({ ok: false, why: "vault", where: "cell" });
    // Nothing of the note: made as ever.
    expect((await made(one([{ title: "a", type: "text" }], [["x"]]))).ok).toBe(true);
  });

  it("only the run mark in its own delimiters is removed, leaving amounts and identifiers intact", async () => {
    const rows = [["x123456", "11234562", "11234562"], ["〔123456 小王｜成员〕说了", "1", "a 123456 b"], ["¥123456.78", "123456", "123456"], ["〔123456〕x", "2", "〔¥123456.78〕"]];
    const marked = await makeFile(
      { ...job([{ name: "表", columns: [{ title: "名", type: "text" }, { title: "号", type: "number" }, { title: "编号", type: "text" }], rows }]), mark: "123456" },
      new AbortController().signal,
      answer,
    );
    if (!marked.ok) throw new Error(marked.why);
    expect((marked.made as { sheets: Array<{ rows: unknown[][] }> }).sheets[0]!.rows).toEqual([
      ["x123456", 11234562, "11234562"],
      ["说了", 1, "a 123456 b"],
      ["¥123456.78", 123456, "123456"],
      ["x", 2, "〔¥123456.78〕"],
    ]);
  });

  it("(fourth review) a value a format shows rounded to the secret is caught by the shown value, not the cached one: 884211.75 shown with no decimals", async () => {
    const notes = [{ text: "门禁密码是 884212", vault: true }];
    const made = await makeFile(job([{ columns: [{ title: "a", type: "number" }, { title: "b", type: "number", calc: "[a]*0.25", decimals: 0 }], rows: [[3536847]] }], 10_000_000, notes), new AbortController().signal, answer);
    expect(made).toEqual({ ok: false, why: "vault", where: "cell" });
  });

  it("one at a time in a process: a few calls wait their turn, and one more is answered busy at once", async () => {
    const calls = Array.from({ length: MAKING_WAITING_MAX + 2 }, () => makeFile(job(), new AbortController().signal, answer));
    const outcomes = await Promise.all(calls);
    expect(outcomes.map((o) => (o.ok ? "ok" : o.why))).toEqual([...Array.from({ length: MAKING_WAITING_MAX + 1 }, () => "ok"), "busy"]);
  });
});
