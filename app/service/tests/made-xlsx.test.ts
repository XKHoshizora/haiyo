import { describe, expect, it } from "vitest";
import { Emitter } from "../src/attachments/reading/scan.ts";
import { readXlsx } from "../src/attachments/reading/xlsx.ts";
import { readZip } from "../src/attachments/reading/zip.ts";
import { makeFile, MAKING_WAITING_MAX } from "../src/attachments/making/run.ts";
import { checkTable, sheetName, type Checked } from "../src/attachments/making/table.ts";
import type { MakeQuestion, MakeReply } from "../src/attachments/making/worker.ts";
import { displayWidth, escapeUnderscores, expectedText, workbookOf, writeXlsx, xlsxParts, type Workbook } from "../src/attachments/making/xlsx.ts";
import { checkWorkbook, type XmlNode } from "./helpers/ooxml.ts";

/**
 * The Excel writer (design 2026-12-16 §1, §5; attachments/making/xlsx.ts) and the worker it runs in (run.ts, worker.ts). There is no
 * Excel here: every file is held to a strict reading of ECMA-376 (helpers/ooxml.ts `checkWorkbook`) and read back with our own reader
 * (attachments/reading/xlsx.ts), as people's workbooks are read.
 */

const checked = (sheets: unknown): Checked => {
  const out = checkTable(sheets);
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
      { title: "含运费（元）", type: "money", calc: "[单价（元）]+[运费（元）]", total: "min" },
      { title: "税率", type: "percent" },
      { title: "报价日", type: "date" },
      { title: "网址", type: "link" },
      { title: "出处", type: "source" },
    ],
    rows: [
      ["A公司", 12000, 1500, null, 13, "2026-12-01", "https://a.example/报价?x=1&y=2", "A公司报价.xlsx 第4行"],
      ["B公司", 12300.5, 0, null, 6.5, "2026/12/03", null, "B公司.pdf 第2页"],
      ["C公司", 12500, 800, null, 0, "1900-02-28", "http://c.example", null],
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
      ["D5", "MIN(D2:D4)", "12300.5"],
    ]);
    // The totals row names its kind where the first column is text.
    expect(child(cellAt(ws, "A5")!, "v").text).toBeDefined();
    const xfs = child(styles, "cellXfs").children;
    const formatOf = (ref: string) => xfs[Number(cellAt(ws, ref)!.attrs.get("s"))]!.attrs.get("numFmtId");
    // Text 49, money with separators (decimals here: one value is not whole), percent with one decimal, a day yyyy-mm-dd.
    expect([formatOf("A2"), formatOf("B2"), formatOf("E2"), formatOf("F2"), formatOf("H2")]).toEqual(["49", "4", "165", "164", "49"]);
    const cols = child(ws, "cols").children;
    expect(xfs[Number(cols[0]!.attrs.get("style"))]!.attrs.get("numFmtId")).toBe("49");
    const formats = child(styles, "numFmts").children.map((f) => [f.attrs.get("numFmtId"), f.attrs.get("formatCode")]);
    expect(formats).toEqual([["164", "yyyy-mm-dd"], ["165", "0.0%"]]);
    // The header bold, frozen, filtered; the link a real hyperlink.
    expect(child(child(ws, "sheetViews").children[0]!, "pane").attrs.get("state")).toBe("frozen");
    expect(child(ws, "autoFilter").attrs.get("ref")).toBe("A1:H4");
    expect(child(ws, "hyperlinks").children.map((h) => h.attrs.get("ref"))).toEqual(["G2", "G4"]);
  });

  it("read back by our own reader exactly as the layout says: values as last saved, the day as its date (the 1900 system's quirk included)", async () => {
    const book = workbookOf(checked(ZH));
    const text = await readBack(writeXlsx(book));
    expect(text).toBe(expectedText(book));
    expect(text.split("\n").slice(0, 5)).toEqual([
      "## 报价",
      "1\t供应商\t单价（元）\t运费（元）\t含运费（元）\t税率\t报价日\t网址\t出处",
      "2\tA公司\t12000\t1500\t13500\t0.13\t2026-12-01\thttps://a.example/报价?x=1&y=2\tA公司报价.xlsx 第4行",
      "3\tB公司\t12300.5\t0\t12300.5\t0.065\t2026-12-03\t\tB公司.pdf 第2页",
      "4\tC公司\t12500\t800\t13300\t0\t1900-02-28\thttp://c.example",
    ]);
    expect(text.split("\n")[5]).toBe("5\t最小值\t\t\t12300.5");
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
    const long = sheetName(`${"表".repeat(30)}😀😀`, 6, taken);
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

  it("whole money without decimals, a percent with as many decimals as it needs, a count's total plain", () => {
    const book = workbookOf(
      checked([
        {
          name: "s",
          columns: [
            { title: "名", type: "text", total: "count" },
            { title: "円", type: "money", total: "sum" },
            { title: "率", type: "percent", total: "average" },
          ],
          rows: [["a", 1000, 10], ["b", 2000, 20]],
        },
      ]),
    );
    const { sheets, styles } = checkWorkbook(writeXlsx(book));
    const xfs = child(styles, "cellXfs").children;
    const formatOf = (ref: string) => xfs[Number(cellAt(sheets[0]!.xml, ref)!.attrs.get("s"))]!.attrs.get("numFmtId");
    expect([formatOf("B2"), formatOf("C2"), formatOf("A4"), formatOf("B4"), formatOf("C4")]).toEqual(["3", "9", "0", "3", "9"]);
    expect(child(cellAt(sheets[0]!.xml, "A4")!, "f").text).toBe("COUNTA(A2:A3)");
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
  return q.kind === "table" ? { kind: "table", withheld: [], names: {}, read: {} } : { kind: "document", pictures: [] };
};
const job = (sheets: unknown = ZH, maxBytes = 10_000_000) => ({ kind: "xlsx" as const, sheets, earlier: null, maxBytes });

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
    expect(made).toEqual({ ok: false, why: "problems", problems: [{ check: "value", text: "「a」第 1 行是「x」，不是数字。说明放进文字列，数字列只写数。" }] });
    expect(asked).toEqual([]);
  });

  it("(9) what a short input expands to is laid out in the worker, under its deadline: never on the service's thread", async () => {
    const columns = Array.from({ length: 60 }, (_, i) => ({ title: `c${i}`, type: "number", calc: i === 0 ? undefined : `[c${i - 1}]+1` }));
    const rows = Array.from({ length: 200 }, () => [1]);
    expect(await makeFile(job([{ columns, rows }]), new AbortController().signal, answer, 1)).toEqual({ ok: false, why: "timeout" });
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

  it("a place the guard refuses is left out of the file and said; a title it refuses keeps the whole file from being made", async () => {
    const withheld = async (q: MakeQuestion): Promise<MakeReply> => {
      if (q.kind !== "table") throw new Error("a table");
      return { kind: "table", withheld: q.forms.flatMap((f, i) => (f.includes("12000") ? [i] : [])), names: {}, read: {} };
    };
    const made = await makeFile(job(), new AbortController().signal, withheld);
    if (!made.ok) throw new Error(made.why);
    expect(await readBack(made.bytes)).not.toContain("12000");
    expect(JSON.stringify(made.made)).not.toContain("12000");
    expect(JSON.stringify(made.preview)).not.toMatch(/12,?000/);
    expect(made.said.left_out).toMatch(/^这些格子的内容这里不能发，文件里空着：「单价（元）」第 1 行/);
    const title = async (q: MakeQuestion): Promise<MakeReply> => ({ kind: "table", withheld: q.kind === "table" ? [1] : [], names: {}, read: {} });
    expect(await makeFile(job(), new AbortController().signal, title)).toEqual({ ok: false, why: "vault" });
  });

  it("one at a time in a process: a few calls wait their turn, and one more is answered busy at once", async () => {
    const calls = Array.from({ length: MAKING_WAITING_MAX + 2 }, () => makeFile(job(), new AbortController().signal, answer));
    const outcomes = await Promise.all(calls);
    expect(outcomes.map((o) => (o.ok ? "ok" : o.why))).toEqual([...Array.from({ length: MAKING_WAITING_MAX + 1 }, () => "ok"), "busy"]);
  });
});
