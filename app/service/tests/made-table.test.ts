import { describe, expect, it } from "vitest";
import { decimalText, parseDecimal, rat, roundHalfEven, significantDigits } from "../src/attachments/making/decimal.ts";
import { formulaLike, protectDelimited } from "../src/attachments/making/delimited.ts";
import {
  CELL_MAX_CHARS,
  changesSince,
  checkTable,
  citedFiles,
  dateSerial,
  modelView,
  previewOf,
  problemLines,
  readDate,
  readNumber,
  readWritten,
  sheetName,
  sizeSaid,
  sourceMisses,
  calculatedSaid,
  totalsSaid,
  totalWord,
  withFileNames,
  type Checked,
  type Table,
} from "../src/attachments/making/table.ts";

/**
 * A table an Agent makes (design 2026-12-16 §1; attachments/making/table.ts, decimal.ts): what the model writes is checked and
 * calculated by us, exactly — numbers in plain digits only, no guessing; every result exact or refused; totals only by declaration —
 * and every problem is one plain fact it can fix in the same reply. No database.
 */

const QUOTES = [
  {
    name: "报价",
    columns: [
      { title: "供应商", type: "text" },
      { title: "单价", type: "money", unit: "元" },
      { title: "运费", type: "money", unit: "元" },
      { title: "含运费", type: "money", unit: "元", calc: "[单价]+[运费]", total: "sum" },
      { title: "出处", type: "source" },
    ],
    rows: [
      ["A公司", 12000, 1500, null, "f1 第4行"],
      ["B公司", "12300", 0, null, "f2 第2页"],
      ["C公司", 12500, "800", null, "f3"],
    ],
  },
];

const ok = (input: unknown): Checked => {
  const out = checkTable(readWritten(JSON.stringify(input)));
  if (!out.ok) throw new Error(`not ok: ${JSON.stringify(out.problems)}`);
  return out.checked;
};
const problems = (input: unknown): string[] => {
  const out = checkTable(readWritten(JSON.stringify(input)));
  if (out.ok) throw new Error("it was taken");
  return out.problems.map((p) => p.text);
};
const sheet = (columns: unknown[], rows: unknown[][], name = "表") => [{ name, columns, rows }];

describe("exact decimals", () => {
  it("plain digits and JSON numbers are read exactly; anything else is not a number", () => {
    expect(decimalText(parseDecimal("12.50")!)).toBe("12.5");
    expect(decimalText(parseDecimal("-0.125")!)).toBe("-0.125");
    expect([parseDecimal("1,234"), parseDecimal("¥12"), parseDecimal("１２"), parseDecimal("15%"), parseDecimal(" 1"), parseDecimal("1e3"), parseDecimal(".5")]).toEqual([null, null, null, null, null, null, null]);
    expect(decimalText(readNumber(readWritten("0.1"))!)).toBe("0.1");
    expect(decimalText(readNumber(readWritten("1e-7"))!)).toBe("0.0000001");
    expect([readNumber(0.1), readNumber(123), readNumber(Number.NaN), readNumber(Infinity)]).toEqual([null, null, null, null]);
  });

  it("significant digits, and rounding half to even", () => {
    expect([significantDigits(parseDecimal("12000")!), significantDigits(parseDecimal("0.0150")!), significantDigits(parseDecimal("10000000000000.01")!)]).toEqual([2, 2, 16]);
    expect(decimalText(roundHalfEven(rat(1n, 3n), 2))).toBe("0.33");
    expect(decimalText(roundHalfEven(rat(2n, 3n), 2))).toBe("0.67");
    expect(decimalText(roundHalfEven(rat(-2n, 3n), 0))).toBe("-1");
    expect(decimalText(roundHalfEven(rat(5n, 2n), 0))).toBe("2");
  });
});

describe("what the model writes, read as it is: no guessing", () => {
  it("a number cell is a JSON number or plain digits; a date is YYYY-MM-DD", () => {
    expect([readNumber(readWritten("12300")), readNumber("12300"), readNumber("-3.5")].map((r) => decimalText(r!))).toEqual(["12300", "12300", "-3.5"]);
    expect([readNumber("12,300"), readNumber("¥12300"), readNumber("１２３００"), readNumber("15%"), readNumber("12 300"), readNumber("约一千二"), readNumber(true)]).toEqual([null, null, null, null, null, null, null]);
    expect([readDate("2026-12-16"), readDate("2026/1/5"), readDate("2026年1月5日"), readDate("2026-02-30"), readDate("1899-12-31")]).toEqual(["2026-12-16", null, null, null, null]);
  });

  it("a day's Excel serial follows the 1900 system, with its 29 February 1900 that never was", () => {
    expect([dateSerial("1900-01-01"), dateSerial("1900-02-28"), dateSerial("1900-03-01"), dateSerial("2026-12-16")]).toEqual([1, 59, 61, 46372]);
  });
});

describe("checking and calculating a table", () => {
  it("the design's example: its calc and declared total calculated by us, exactly; the unit on the column", () => {
    const c = ok(QUOTES);
    expect(c.table.sheets[0]!.rows.map((r) => r.slice(1, 4))).toEqual([[12000, 1500, 13500], [12300, 0, 12300], [12500, 800, 13300]]);
    expect(c.file[0]!.map((r) => r[3])).toEqual([{ v: "13500", f: "B2+C2" }, { v: "12300", f: "B3+C3" }, { v: "13300", f: "B4+C4" }]);
    expect(c.totals[0]![3]).toEqual({ v: "39100", f: "SUM(D2:D4)" });
    expect(totalsSaid(c.table)).toEqual([{ column: "含运费", total: "sum", value: 39100 }]);
    // Each row's calculated cell too: what the model says of it is the file's number, never its own arithmetic.
    expect(calculatedSaid(c.table)).toEqual([{ column: "含运费", rows: c.table.sheets[0]!.rows.map((r) => ({ row: r[0], value: r[3] })) }]);
    expect(sizeSaid(c.table)).toBe("「报价」3 行 · 5 列");
    expect(previewOf(c.table).columns).toEqual(["供应商", "单价（元）", "运费（元）", "含运费（元）", "出处"]);
  });

  it("a calc cell is ours: what the model wrote there is not read, and a row may leave out calc columns at its end", () => {
    const c = ok(sheet([{ title: "a", type: "number" }, { title: "b", type: "number", calc: "[a]*2" }], [[1, 999], [2]]));
    expect(c.table.sheets[0]!.rows).toEqual([[1, 2], [2, 4]]);
  });

  it("a calc whose cell it uses is empty leaves its own cell empty: never a number made of the others alone", () => {
    const c = ok(sheet([{ title: "价", type: "money" }, { title: "运费", type: "money" }, { title: "合", type: "money", calc: "[价]+[运费]" }], [[100, null], [200, 5]]));
    expect(c.table.sheets[0]!.rows.map((r) => r[2])).toEqual([null, 205]);
  });

  it("a percent holds its number of percent and is a fraction in the file and in a calc", () => {
    const c = ok(sheet([{ title: "价", type: "money" }, { title: "折扣", type: "percent" }, { title: "实付", type: "money", calc: "[价]*(1-[折扣])" }], [[200, 15], [100, "5"]]));
    expect(c.table.sheets[0]!.rows.map((r) => [r[1], r[2]])).toEqual([[15, 170], [5, 95]]);
    expect(c.file[0]![0]![1]).toEqual({ v: "0.15" });
  });

  it("exact where floating point is not: 0.1 + 0.2 is 0.3, and a division without an exact decimal is rounded to the column's decimals with ROUND", () => {
    const c = ok(sheet([{ title: "a", type: "number" }, { title: "b", type: "number" }, { title: "和", type: "number", calc: "[a]+[b]" }, { title: "三分之一", type: "money", calc: "[a]/3", decimals: 2 }], [[0.1, 0.2]]));
    expect(c.table.sheets[0]!.rows[0]).toEqual([0.1, 0.2, 0.3, 0.03]);
    expect(c.file[0]![0]![3]).toEqual({ v: "0.03", f: "ROUND(A2/3,2)" });
    // Every division is rounded to its column's decimals, one exactly halfway as Excel's ROUND does it: the file does not change when Excel opens it.
    expect(ok(sheet([{ title: "a", type: "number" }, { title: "b", type: "number", calc: "[a]/8", decimals: 3 }], [[1]])).table.sheets[0]!.rows[0]).toEqual([1, 0.125]);
    const halves = ok(sheet([{ title: "a", type: "number", total: "avg" }, { title: "b", type: "number", calc: "[a]/8" }], [[1.25], [1]]));
    expect(halves.file[0]!.map((r) => r[1])).toEqual([{ v: "0.16", f: "ROUND(A2/8,2)" }, { v: "0.13", f: "ROUND(A3/8,2)" }]);
    expect(halves.totals[0]![0]).toEqual({ v: "1.13", f: "ROUND(AVERAGE(A2:A3),2)" });
  });

  it("a running total: the sum from the first row to this one, an empty cell adding nothing; its formula in the file; no total of its own", () => {
    const paid = [{ title: "日", type: "text" }, { title: "收入", type: "money" }, { title: "支出", type: "money" }];
    const rows = [["一", 100, 30.1], ["二", null, 0.2], ["三", 50, null]];
    const c = ok(sheet([...paid, { title: "累计", type: "money", calc: "累计([支出])", total: "sum" }, { title: "余额", type: "money", calc: "20+累计([收入]-[支出])*1" }], rows));
    expect(c.table.sheets[0]!.rows.map((r) => r.slice(3))).toEqual([[30.1, 89.9], [30.3, 89.7], [30.3, 139.7]]);
    expect(c.file[0]!.map((r) => r[3]!.f)).toEqual(["SUM(C$2:C2)", "SUM(C$2:C3)", "SUM(C$2:C4)"]);
    expect(c.file[0]![1]![4]!.f).toBe("20+(SUM(B$2:B3)-SUM(C$2:C3))*1");
    expect(c.table.sheets[0]!).not.toHaveProperty("totals");
    // As three languages and other widths write it, of a column that is calculated itself.
    for (const calc of ["累計（［支出］）", "Cumulative([支出])", "running ([支出])"]) expect(ok(sheet([...paid, { title: "x", type: "money", calc }], rows)).table.sheets[0]!.rows.map((r) => r[3])).toEqual([30.1, 30.3, 30.3]);
    const twice = ok(sheet([{ title: "a", type: "number" }, { title: "b", type: "number", calc: "[a]*2" }, { title: "c", type: "number", calc: "累计([b])" }], [[1], [2], [3]]));
    expect(twice.table.sheets[0]!.rows.map((r) => r[2])).toEqual([2, 6, 12]);
    // A sum of products is no product of sums, days are not added up, and a column is not made of itself.
    expect(problems(sheet([...paid, { title: "x", type: "money", calc: "累计([收入]*[支出])" }], rows))).toEqual([expect.stringMatching(/写不通：.*累计\(\[列名\]\)/)]);
    expect(problems(sheet([{ title: "天", type: "date" }, { title: "x", type: "number", calc: "累计([天])" }], [["2026-12-01"]]))).toEqual(["「x」的 calc 用到的 [天] 不是数字列，算不了。"]);
    expect(problems(sheet([{ title: "a", type: "number" }, { title: "x", type: "number", calc: "[a]+累计([x])" }], [[1]]))).toHaveLength(1);
  });

  it("each problem is one plain fact the model can fix in the same reply, at most ten, then how many more", () => {
    expect(problems(sheet([{ title: "单价", type: "money" }], [[1], ["约一千二"]]))).toEqual(["「单价」第 2 行是「约一千二」：数字列的格子只写数，比如 1234.5；千分位、货币、单位和 % 都不写进格子，单位写在这一列的 unit 上。"]);
    expect(problems(sheet([{ title: "a", type: "text" }, { title: "b", type: "text" }], [["x", "y", "z"]]))).toEqual(["第 1 行有 3 格，表有 2 列（calc 列也占一格，写 null）。"]);
    expect(problems(sheet([{ title: "到期日", type: "date" }], [["下周"]]))).toEqual(["「到期日」第 1 行是「下周」：日期写成 2026-12-16 这样。"]);
    expect(problems(sheet([{ title: "网址", type: "link" }], [["javascript:alert(1)"]]))).toEqual(["「网址」第 1 行不是 http:// 或 https:// 开头的网址。"]);
    expect(problems(sheet([{ title: "编号", type: "number" }], [["12345678901234567"]]))).toEqual(["「编号」第 1 行的 12345678901234567 超过 15 位有效数字，Excel 存不准；编号这类写进 text 列，加引号写成文字。"]);
    expect(problems(sheet([{ title: "a", type: "currency" }], [[1]]))).toEqual(["「a」的 type 只能是 text、number、money、percent、date、link、source 之一。"]);
    expect(problems(sheet([{ title: "单价", type: "money" }, { title: "单价", type: "money" }], [[1, 2]]))).toEqual(["有两列都叫「单价」，列名要不一样。"]);
    expect(problems(sheet([{ title: "备注", type: "text" }], [["字".repeat(CELL_MAX_CHARS + 1)]]))).toEqual([`「备注」第 1 行有 ${CELL_MAX_CHARS + 1} 个字，Excel 一格最多 ${CELL_MAX_CHARS} 个字。`]);
    expect(problems(sheet([{ title: "价", type: "money", decimals: 2 }], [[1.234]]))).toEqual(["「价」第 1 行的 1.234 有 3 位小数，这一列的 decimals 是 2。"]);
    expect(problems(sheet([{ title: "名", type: "text", unit: "元" }], [["x"]]))).toEqual(["「名」不是数字或金额列，不写 unit。"]);
    const many = checkTable(sheet([{ title: "n", type: "number" }], Array.from({ length: 13 }, () => ["x"])));
    if (many.ok) throw new Error("it was taken");
    expect(problemLines(many.problems)).toHaveLength(11);
    expect(problemLines(many.problems).at(-1)).toBe("还有 3 处。");
  });

  it("an empty table, a table of nothing but empty cells, or no sheets at all is not made", () => {
    expect(problems([])).toEqual(["sheets 是空的：至少要有一张表，每张表写 columns 和 rows。"]);
    expect(problems(sheet([{ title: "a", type: "text" }], []))).toEqual(["表是空的，没有发：rows 里没有内容。"]);
    expect(problems([{ columns: [{ title: "a", type: "text" }], rows: [[null], [""]] }])).toEqual(["表是空的，没有发：rows 里没有内容。"]);
  });

  it("formulas that point nowhere: an unknown title, a text column, a loop, division by zero, a bad calc, a number not in plain digits", () => {
    expect(problems(sheet([{ title: "价", type: "money" }, { title: "合", type: "money", calc: "[价]+[运费]" }], [[1]]))).toEqual(["「合」的 calc 里的 [运费] 没有这一列。有的列：价、合。"]);
    expect(problems(sheet([{ title: "名", type: "text" }, { title: "合", type: "money", calc: "[名]*2" }], [["x"]]))).toEqual(["「合」的 calc 用到的 [名] 不是数字列，算不了。"]);
    expect(problems(sheet([{ title: "a", type: "number", calc: "[b]+1" }, { title: "b", type: "number", calc: "[a]+1" }, { title: "c", type: "number" }], [[null, null, 1]]))).toEqual(["「a」和「b」的 calc 互相用到对方，算不出来。"]);
    expect(problems(sheet([{ title: "a", type: "number" }, { title: "b", type: "number" }, { title: "c", type: "number", calc: "[a]/[b]" }], [[1, 2], [1, 0]]))).toEqual(["「c」第 2 行要除以 0，算不出来。"]);
    expect(problems(sheet([{ title: "a", type: "number" }, { title: "c", type: "number", calc: "SUM([a])" }], [[1]]))).toEqual(["「c」的 calc 算不了：calc 是一行一行算的，没有按名字合计。要每个「名字」一个合计：不写 calc，chart 写 labels: \"名字\" 和 values，名字相同的行会加在一起。只要整列一个合计，在那一列写 total: \"sum\"。"]);
    // The names' column by its own title, where there is one; and the same words for a column whose calc names itself.
    const people = [{ title: "番組名", type: "text" }, { title: "はがき", type: "number" }];
    for (const [title, calc] of [["計", "合計([はがき])"], ["計", "合计([はがき])"], ["計", "[計]+[はがき]"]] as const) expect(problems(sheet([...people, { title, type: "number", calc }], [["朝", 3], ["夜", 5]]))).toEqual([expect.stringContaining('要每个「番組名」一个合计：不写 calc，chart 写 labels: "番組名" 和 values')]);
    expect(problems(sheet([{ title: "a", type: "number" }, { title: "c", type: "number", calc: "[a]*１．５" }], [[1]]))).toHaveLength(1);
  });

  it("text is stored as written: what looks like a formula stays text; control characters and lone surrogates go, an emoji stays", () => {
    const c = ok(sheet([{ title: "t", type: "text" }], [["=HYPERLINK(\"http://x\")"], ["＝1+1"], ["\t=1+1"], ["\n+1"], ["@SUM(A1)"], ["a\u0000b\u0007c\uD800d😀"]]));
    expect(c.table.sheets[0]!.rows.map((r) => r[0])).toEqual(["=HYPERLINK(\"http://x\")", "＝1+1", "\t=1+1", "\n+1", "@SUM(A1)", "abcd😀"]);
  });
});

describe("totals: only by declaration", () => {
  const cols = [{ title: "项目", type: "text" }, { title: "金额", type: "money" }];
  it("sum on numbers and money, avg on a percentage; nothing else", () => {
    const c = ok(sheet([{ title: "项", type: "text" }, { title: "金额", type: "money", total: "sum" }, { title: "税率", type: "percent", total: "avg" }], [["a", 100, 15], ["b", 200, 20]]));
    expect(c.table.sheets[0]!.totals).toEqual({ 金额: 300, 税率: 17.5 });
    expect(c.totals[0]).toEqual([undefined, { v: "300", f: "SUM(B2:B3)" }, { v: "0.175", f: "ROUND(AVERAGE(C2:C3),4)" }]);
    expect(problems(sheet([{ title: "税率", type: "percent", total: "sum" }], [[15]]))).toEqual(['「税率」的 total：要加起来写 "sum"（数字和金额列），要平均写 "avg"（数字、金额和百分比列），别的列不写。']);
    expect(problems(sheet([{ title: "名", type: "text", total: "count" }], [["x"]]))).toHaveLength(1);
    expect(problems(sheet([{ title: "金额", type: "money", total: "min" }], [[1]]))).toHaveLength(1);
  });

  it("an average with no exact decimal is rounded to the column's decimals, its formula carrying ROUND", () => {
    const c = ok(sheet([{ title: "名", type: "text" }, { title: "率", type: "percent", total: "avg", decimals: 1 }], [["a", 10], ["b", 10], ["c", 20]]));
    expect(c.table.sheets[0]!.totals).toEqual({ 率: 13.3 });
    expect(c.totals[0]![1]).toEqual({ v: "0.133", f: "ROUND(AVERAGE(B2:B4),3)" });
  });

  it("a row labelled as a total is refused even with brackets and units", () => {
    const said = (row: number) => `第 ${row} 行是合计行：合计由系统算，不要自己写。删掉这一行，在要合计的列上写 total（要加起来写 "sum"，要平均写 "avg"）。`;
    expect(problems(sheet(cols, [["房租", 3000], ["水电", 400], ["合计（元）", 3400]]))).toEqual([said(3)]);
    expect(problems(sheet(cols, [["房租", 3000], ["水电", 400], ["Grand Total", 1]]))).toEqual([said(3)]);
    // By its words only: a row with no words is a row (1, 2, 3, zeros are data).
    expect(ok(sheet(cols, [["房租", 3000], ["水电", 400], [null, 3400]])).table.sheets[0]!.rows).toHaveLength(3);
    expect(problems(sheet(cols, [["房租", 3000], ["合計", 3000], ["水电", 400]]))).toEqual([said(2)]);
    expect([totalWord("小計"), totalWord("計"), totalWord("計："), totalWord("SUBTOTAL"), totalWord("設計費"), totalWord("会計"), totalWord("summary"), totalWord("Summer"), totalWord("Total includes tax")]).toEqual([true, true, true, true, false, false, false, false, false]);
    // A real row is not a total because a number in it happens to equal the rows above: a label, or fewer than two rows above, is none.
    expect(ok(sheet(cols, [["A", 1], ["B", 2], ["C", 3]])).table.sheets[0]!.rows).toHaveLength(3);
    expect(ok(sheet(cols, [["A", 100], [null, 100]])).table.sheets[0]!.rows).toHaveLength(2);
  });
});

describe("what people and the model are shown of a table", () => {
  it("the preview: the first five rows of six columns of the first sheet, as the file shows them, and its size", () => {
    const rows = Array.from({ length: 8 }, (_, i) => [`第${i}`, 1000 * i, 12.5, 15, "2026-12-16", "x", "y"]);
    const columns = [
      { title: "名", type: "text" },
      { title: "金额", type: "money" },
      { title: "单价", type: "money" },
      { title: "税", type: "percent" },
      { title: "日", type: "date" },
      { title: "备", type: "text" },
      { title: "第七列", type: "text" },
    ];
    const p = previewOf(ok(sheet(columns, rows)).table);
    expect(p.columns).toEqual(["名", "金额", "单价", "税", "日", "备"]);
    expect(p.rows).toHaveLength(5);
    expect(p.rows[2]).toEqual(["第2", "2,000", "12.50", "15%", "2026-12-16", "x"]);
    expect([p.rowCount, p.columnCount]).toEqual([8, 7]);
  });

  it("the model's view: the stored structure, calc cells and totals in it, in its own terms", () => {
    const view = modelView(ok(QUOTES).table);
    expect(view.sheets[0]!.rows[0]).toEqual(["A公司", 12000, 1500, 13500, "f1 第4行"]);
    expect(view.sheets[0]!.totals).toEqual({ 含运费: 39100 });
  });

  it("source cells name files by their names; numbers it cannot place stay as written", () => {
    const c = ok(QUOTES);
    expect(citedFiles(c.table)).toEqual(["f1", "f2", "f3"]);
    const named = withFileNames(c.table, (f) => ({ f1: "A公司报价.xlsx", f2: "B公司.pdf" })[f] ?? null);
    expect(named.sheets[0]!.rows.map((r) => r[4])).toEqual(["A公司报价.xlsx 第4行", "B公司.pdf 第2页", "f3"]);
  });

  it("the source check: a number in a row citing a file read in this reply, not found in what it read, is counted", () => {
    const read: Record<string, string> = { f1: "A公司 单价 ¥12,000 运费 1,500", f2: "B公司报价：单价 12,800，免运费 0 元" };
    expect(sourceMisses(ok(QUOTES).table, (f) => read[f] ?? null)).toBe(1);
  });

  it("the source check reads a workbook as it shows: 12.50, 1,200.00 and 6.50% are 12.5, 1200 and 6.5; 12.505 is another number", () => {
    const columns = [{ title: "价", type: "money" }, { title: "量", type: "number" }, { title: "税", type: "percent" }, { title: "出处", type: "source" }];
    const table = ok(sheet(columns, [[12.5, 1200, 6.5, "f1"]])).table;
    expect(sourceMisses(table, () => "## 报价\n2\t12.50\t1,200.00\t6.50%")).toBe(0);
    expect(sourceMisses(table, () => "## 报价\n2\t12.505\t1,200.00\t6.50%")).toBe(1);
  });
});

describe("what changed since an earlier table", () => {
  const t = (rows: unknown[][]) => ok(sheet([{ title: "名", type: "text" }, { title: "价", type: "money" }], rows)).table;
  it("a new column, every row still there, nothing else changed: said so", () => {
    const earlier: Table = { kind: "xlsx", sheets: [{ name: "报价", columns: [{ title: "供应商", type: "text" }, { title: "单价", type: "money" }], rows: [["A", 1], ["B", 2], ["C", 3]] }] };
    const next: Table = { kind: "xlsx", sheets: [{ ...earlier.sheets[0]!, columns: [...earlier.sheets[0]!.columns, { title: "保修", type: "text" }], rows: [["A", 1, "1年"], ["B", 2, null], ["C", 3, "2年"]] }] };
    expect(changesSince(earlier, next)).toEqual(["多了「保修」一列", "原来的 3 行都在", "其他格子没变"]);
  });
  it("every row removed, added and changed is named; the order said", () => {
    expect(changesSince(t([["a", 1], ["b", 2], ["c", 3]]), t([["a", 1], ["b", 5], ["d", 4]]))).toEqual(["多了 1 行：「d」", "少了 1 行：「c」", "改了 1 行：「b」的「价」2 → 5"]);
    expect(changesSince(t([["a", 1], ["b", 2], ["c", 3]]), t([["c", 3], ["b", 2], ["a", 1]]))).toEqual(["原来的 3 行都在", "其他格子没变", "行的顺序变了"]);
  });
});

describe("a .csv or .tsv the Agent writes", () => {
  it("a cell a spreadsheet would read as a formula starts with ' — full-width, quoted, at a line's start, after a tab, behind a byte-order mark or an invisible mark — and a plain number or a lone dash does not", () => {
    expect(protectDelimited("a,=1+1,b\n＝SUM(A1),\"=cmd\",-5\n+81 3,@x,-,\"-1,200\"\r\n", ",")).toEqual({
      text: "a,'=1+1,b\n'＝SUM(A1),\"'=cmd\",-5\n'+81 3,'@x,-,\"-1,200\"\r\n",
      protectedCells: 5,
    });
    expect(protectDelimited("名\t值\n小红\t=1+2\n\"\t=x\"\t-3.5%", "\t")).toEqual({ text: "名\t值\n小红\t'=1+2\n\"'\t=x\"\t-3.5%", protectedCells: 2 });
    expect(protectDelimited("\uFEFF=1+1,b\n", ",")).toEqual({ text: "\uFEFF'=1+1,b\n", protectedCells: 1 });
    expect([formulaLike("-"), formulaLike("－"), formulaLike("-5"), formulaLike("+3.5"), formulaLike("-1+1"), formulaLike("@"), formulaLike("\u200B=1+1"), formulaLike(" =1")]).toEqual([false, false, false, false, true, true, true, true]);
  });
});

/** The reviews of the Excel slice (2026-12-16, two rounds): each story they reproduced, held here. */
describe("the reviews' stories", () => {
  it.each(["Grand Total USD", "Total incl. VAT", "Grand Total excl. tax", "合計金額（税込）", "总计（含税）"])("refuses the typed total %s before summing the column", (label) => {
    const columns = [{ title: "Item", type: "text" }, { title: "Cost", type: "money", total: "sum" }];
    expect(problems(sheet(columns, [["A", 100], ["B", 200], [label, 300]]))[0]).toMatch(/第 3 行是合计行/);
  });

  it("total words embedded in item codes stay data", () => {
    expect(["Sum1", "Total42", "SKU-Subtotal3"].map(totalWord)).toEqual([false, false, false]);
  });

  it("counts ordinary names and a note about a total as data", () => {
    const columns = [{ title: "Item", type: "text" }, { title: "Cost", type: "money", total: "sum" }];
    expect(ok(sheet(columns, [["Lump Sum", 100], ["Dim Sum", 200], ["Total includes tax", 300]])).table.sheets[0]!.totals).toEqual({ Cost: 600 });
  });

  it.each(["money", "number", "percent", "text", "source"])("asks for the original digits as text in a parsed %s cell without guessing them", (type) => {
    for (const source of ["999999999.00000001", "1234567890123456789", "1000000000000000.01", "0.10000000000000001", "1e-400"]) {
      const out = checkTable(sheet([{ title: "a", type }], [[JSON.parse(source)]]));
      expect(out.ok).toBe(false);
      if (!out.ok) {
        expect(out.problems[0]!.text).toMatch(/^「a」第 1 行.*原.*重新.*文字/);
        expect(out.problems[0]!.text.slice("「a」第 1 行".length)).not.toMatch(/[0-9]/);
      }
    }
  });

  it.each(["money", "number", "percent"])("refuses a nonzero %s input hidden by the format", (type) => {
    const cols = [{ title: "a", type }];
    expect(problems(sheet(cols, [[1e-31]]))[0]).toMatch(/看不出来/);
    expect(problems(sheet(cols, [["-0." + "0".repeat(30) + "1"]]))[0]).toMatch(/看不出来/);
    expect(problems(sheet(cols, [["0." + "0".repeat(330) + "1"]]))[0]).toMatch(/看不出来/);
    expect(ok(sheet(cols, [[1e-30], [0]])).table.sheets[0]!.rows).toEqual([[1e-30], [0]]);
  });

  it("refuses division and averages that would truncate the precision inherited from their inputs", () => {
    const col = { title: "a", type: "number" };
    expect(problems(sheet([col, { title: "b", type: "number", calc: "[a]/1" }], [[1.4e-15]]))[0]).toMatch(/小数/);
    expect(problems(sheet([{ ...col, type: "percent", total: "avg" }], [[1.4e-15], [1.4e-15]]))[0]).toMatch(/小数/);
    expect(ok(sheet([col, { title: "b", type: "number", calc: "[a]/1" }], [[1e-15]])).table.sheets[0]!.rows[0]![1]).toBe(1e-15);
  });

  it("decimal marks are never guessed: €12,50, -1,50, 0,125%, €1.234, 1.234,56 and ¥1,200 are each refused, naming the cell", () => {
    for (const v of ["€12,50", "-1,50", "0,125", "0,125%", "€1.234", "1.234,56", "¥1,200", "1,200 元", "12.300,00"]) {
      expect(problems(sheet([{ title: "价", type: v.includes("%") ? "percent" : "money" }], [[v]]))[0]).toMatch(/^「价」第 1 行是「/);
    }
  });

  it("a calculated result beyond 15 significant digits is refused, never rounded: 10,000,000,000,000 + 0.01; 999999999999999 × 0.13; × 13", () => {
    const two = (a: unknown, b: unknown, calc: string) => problems(sheet([{ title: "a", type: "number" }, { title: "b", type: "number" }, { title: "c", type: "number", calc }], [[a, b]]));
    expect(two("10000000000000", "0.01", "[a]+[b]")).toEqual(["「c」第 1 行算出来是 10000000000000.01，有 16 位有效数字，超过 Excel 能存的 15 位；不会四舍五入，检查一下用到的数。"]);
    expect(two("999999999999999", 0.13, "[a]*[b]")[0]).toMatch(/算出来是 129999999999999\.87，有 17 位有效数字/);
    expect(two("999999999999999", 13, "[a]*[b]")[0]).toMatch(/算出来是 12999999999999987/);
    expect(problems(sheet([{ title: "a", type: "money", total: "sum" }], [["10000000000000"], [0.01]]))).toEqual(["「a」的 total 算出来是 10000000000000.01，有 16 位有效数字，超过 Excel 能存的 15 位；不会四舍五入。"]);
    // An exact ¥/Rp 10^15 total is no trouble: one significant digit.
    expect(ok(sheet([{ title: "a", type: "money", total: "sum" }], [["500000000000000"], ["500000000000000"]])).table.sheets[0]!.totals).toEqual({ a: 1000000000000000 });
  });

  it("charges 100 and 200 with a typed 合计（元） 300 are never 600: the row is refused; a total typed only in a calc column is refused too", () => {
    expect(problems(sheet([{ title: "项", type: "text" }, { title: "金额", type: "money", total: "sum" }], [["a", 100], ["b", 200], ["合计（元）", 300]]))).toHaveLength(1);
    expect(problems(sheet([{ title: "项", type: "text" }, { title: "数", type: "number" }, { title: "两倍", type: "number", calc: "[数]*2" }], [["a", 1], ["b", 2], ["小计", null]]))).toHaveLength(1);
  });

  it("an id too long to hold exactly is never stored rounded; as text it stays as given", () => {
    expect(ok(sheet([{ title: "单号", type: "text" }], [["1234567890123456789"]])).table.sheets[0]!.rows).toEqual([["1234567890123456789"]]);
  });

  it("sheets A and Ａ, and two unnamed ones, get unique names before anything compares them; a row removed from one is said", () => {
    const taken = new Set<string>();
    expect([sheetName("A", 0, taken), sheetName("Ａ", 1, taken), sheetName("ａ", 2, taken), sheetName("表／一", 3, taken)]).toEqual(["A", "Ａ (2)", "ａ (3)", "表_一"]);
    const two = (first: unknown[][]) => ok([{ name: "A", columns: [{ title: "名", type: "text" }], rows: first }, { name: "Ａ", columns: [{ title: "名", type: "text" }], rows: [["z"]] }]).table;
    expect(changesSince(two([["a"], ["b"]]), two([["a"]]))).toEqual(["「A」表：少了 1 行：「b」", "「A」表：其他格子没变", "「Ａ (2)」表：原来的 1 行都在", "「Ａ (2)」表：其他格子没变"]);
  });

  it("(third review) a title holding × is itself: [A×B] is never A*B", () => {
    const c = ok(sheet([{ title: "A×B", type: "number" }, { title: "A*B", type: "number" }, { title: "两倍", type: "number", calc: "[A×B]*2" }], [[5, 90]]));
    expect(c.table.sheets[0]!.rows[0]![2]).toBe(10);
    expect(c.file[0]![0]![2]).toEqual({ v: "10", f: "A2*2" });
  });

  it("(third review) a division Excel's doubles would round the other way is refused: 8999999999999970 ÷ 11 to whole numbers", () => {
    expect(problems(sheet([{ title: "a", type: "number" }, { title: "b", type: "number", calc: "[a]/11", decimals: 0 }], [["8999999999999970"]]))).toEqual([
      "「b」第 1 行准确算是 818181818181815，Excel 打开后用它的算法（二进制小数）会显示 818181818181816，两个不一样，没有放进文件。把这一列的decimals 改大一位，或者改一下算式里的数。".replace("这一列的decimals", "这一列的 decimals"),
    ]);
  });

  it("(third and fourth reviews) totals typed as rows, by their words in any text cell: (Total), - Total, a percent's (Total), a blank SKU with Total under its description; numbers alone never", () => {
    const cols = [{ title: "项目", type: "text" }, { title: "金额", type: "money" }];
    expect(problems(sheet(cols, [["a", 100], ["b", 200], ["(Total)", 300]]))).toHaveLength(1);
    expect(problems(sheet(cols, [["a", 100], ["b", 200], ["- Total", 300]]))).toHaveLength(1);
    expect(problems(sheet([{ title: "项", type: "text" }, { title: "率", type: "percent", total: "avg" }], [["a", 15], ["b", 20], ["(Total)", 35]]))).toHaveLength(1);
    expect(problems(sheet([{ title: "SKU", type: "text" }, { title: "说明", type: "text" }, { title: "金额", type: "money", total: "sum" }], [["A1", "纸", 100], ["B2", "笔", 200], [null, "Total", 300]]))).toHaveLength(1);
    expect(ok(sheet([{ title: "金额", type: "money" }], [[100], [200], [300]])).table.sheets[0]!.rows).toHaveLength(3);
    expect(ok(sheet([{ title: "数", type: "number" }], [[1], [2], [3], [0], [0]])).table.sheets[0]!.rows).toHaveLength(5);
  });

  it("(fourth review) a calc that divides and states no decimals gets them from what it divides; nothing nonzero is shown or rounded as zero", () => {
    const c = ok(sheet([{ title: "a", type: "money" }, { title: "b", type: "number" }, { title: "每份", type: "money", calc: "[a]/[b]" }], [[10.125, 3]]));
    expect(c.table.sheets[0]!.columns[2]!.decimals).toBe(3);
    expect(c.table.sheets[0]!.rows[0]![2]).toBe(3.375);
    expect(problems(sheet([{ title: "a", type: "number" }, { title: "b", type: "number", calc: "[a]*[a]", decimals: 2 }], [[0.001]]))[0]).toMatch(/看不出来/);
    expect(ok(sheet([{ title: "a", type: "number" }, { title: "b", type: "number", calc: "[a]*[a]" }], [[0.000001]])).table.sheets[0]!.rows[0]![1]).toBe(1e-12);
    expect(previewOf(ok(sheet([{ title: "a", type: "number" }, { title: "b", type: "number", calc: "[a]*[a]" }], [[0.000001]])).table).rows[0]![1]).toBe("0.000000000001");
    expect(problems(sheet([{ title: "a", type: "number" }, { title: "b", type: "number", calc: "[a]/1000000", decimals: 2 }], [[1]]))[0]).toMatch(/取整成了 0/);
  });

  it("(third review) a memo that says Total, and dated counts 1, 2, 3 with blank notes, are rows like any other", () => {
    expect(ok(sheet([{ title: "品名", type: "text" }, { title: "金额", type: "money" }, { title: "备注", type: "text" }], [["电脑", 5000, "Total includes tax"], ["鼠标", 50, null]])).table.sheets[0]!.rows).toHaveLength(2);
    expect(ok(sheet([{ title: "日", type: "date" }, { title: "数", type: "number" }, { title: "备注", type: "text" }], [["2026-12-01", 1, null], ["2026-12-02", 2, null], ["2026-12-03", 3, null]])).table.sheets[0]!.rows).toHaveLength(3);
  });

  it("(third review) Straße and STRASSE are one title; a number with spaces around it is not a number; a long number written in quotes lays out", () => {
    expect(problems(sheet([{ title: "Straße", type: "text" }, { title: "STRASSE", type: "text" }], [["a", "b"]]))).toEqual(["有两列都叫「STRASSE」，列名要不一样。"]);
    expect(problems(sheet([{ title: "n", type: "number" }], [[" 12"]]))).toHaveLength(1);
    const c = ok(sheet([{ title: "n", type: "number" }], [["10000000000000000"]]));
    expect(previewOf(c.table).rows[0]).toEqual(["10000000000000000"]);
  });
});
