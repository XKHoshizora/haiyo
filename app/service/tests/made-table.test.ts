import { describe, expect, it } from "vitest";
import { formulaLike, protectDelimited } from "../src/attachments/making/delimited.ts";
import {
  CELL_MAX_CHARS,
  changesSince,
  checkTable,
  citedFiles,
  dateSerial,
  guardForms,
  modelView,
  previewOf,
  problemLines,
  readDate,
  readNumber,
  sizeSaid,
  sourceMisses,
  totalsSaid,
  withFileNames,
  withhold,
  type Checked,
  type Table,
} from "../src/attachments/making/table.ts";

/**
 * A table an Agent makes (design 2026-12-16 §1; attachments/making/table.ts): what the model writes is checked and calculated by us,
 * and every problem is one plain fact it can fix in the same reply. No database.
 */

const QUOTES = [
  {
    name: "报价",
    columns: [
      { title: "供应商", type: "text" },
      { title: "单价（元）", type: "money" },
      { title: "运费（元）", type: "money" },
      { title: "含运费（元）", type: "money", calc: "[单价（元）]+[运费（元）]", total: "min" },
      { title: "出处", type: "source" },
    ],
    rows: [
      ["A公司", 12000, 1500, null, "f1 第4行"],
      ["B公司", "12,300", 0, null, "f2 第2页"],
      ["C公司", "¥１２，５００", "800", null, "f3"],
    ],
  },
];

const ok = (input: unknown): Checked => {
  const out = checkTable(input);
  if (!out.ok) throw new Error(`not ok: ${JSON.stringify(out.problems)}`);
  return out.checked;
};
const problems = (input: unknown): string[] => {
  const out = checkTable(input);
  if (out.ok) throw new Error("it was taken");
  return out.problems.map((p) => p.text);
};
const sheet = (columns: unknown[], rows: unknown[][], name = "表") => [{ name, columns, rows }];

describe("what the model writes, read as people write it", () => {
  it("numbers with separators, currency signs and full-width digits; a percent with its sign; nothing else", () => {
    expect([readNumber("12,300"), readNumber("¥12,300"), readNumber("１２３００"), readNumber("-3.5"), readNumber("12000元"), readNumber("$7")]).toEqual([12300, 12300, 12300, -3.5, 12000, 7]);
    expect([readNumber("15%", true), readNumber("15%"), readNumber("约一千二"), readNumber("1.2万"), readNumber(""), readNumber("1e400")]).toEqual([15, null, null, null, null, null]);
  });

  it("dates in the forms people write, checked to be real days from 1900 on", () => {
    expect([readDate("2026-12-16"), readDate("2026/1/5"), readDate("2026年1月5日"), readDate("2026.12.16")]).toEqual(["2026-12-16", "2026-01-05", "2026-01-05", "2026-12-16"]);
    expect([readDate("2026-02-30"), readDate("下周"), readDate("1899-12-31"), readDate(20261216)]).toEqual([null, null, null, null]);
  });

  it("a day's Excel serial follows the 1900 system, with its 29 February 1900 that never was", () => {
    expect([dateSerial("1900-01-01"), dateSerial("1900-02-28"), dateSerial("1900-03-01"), dateSerial("2026-12-16")]).toEqual([1, 59, 61, 46372]);
  });
});

describe("checking and calculating a table", () => {
  it("the design's example: its calc and total calculated by us, the numbers it wrote as text read as numbers", () => {
    const c = ok(QUOTES);
    expect(c.table.sheets[0]!.rows.map((r) => r.slice(1, 3))).toEqual([[12000, 1500], [12300, 0], [12500, 800]]);
    expect(c.calculated[0]!.map((r) => r[3])).toEqual([13500, 12300, 13300]);
    expect(c.totals[0]![3]).toBe(12300);
    expect(totalsSaid(c.table)).toEqual([{ column: "含运费（元）", total: "min", value: 12300 }]);
    expect(sizeSaid(c.table)).toBe("「报价」3 行 · 5 列");
  });

  it("a calc cell is ours: what the model wrote there is not read, and a row may leave out calc columns at its end", () => {
    const c = ok(sheet([{ title: "a", type: "number" }, { title: "b", type: "number", calc: "[a]*2" }], [[1, 999], [2]]));
    expect(c.calculated[0]!.map((r) => r[1])).toEqual([2, 4]);
    // Stored with what we calculated in it: what is shown again is what was made (and guarded).
    expect(c.table.sheets[0]!.rows).toEqual([[1, 2], [2, 4]]);
  });

  it("a calc whose cell it uses is empty leaves its own cell empty: never a number made of the others alone", () => {
    const c = ok(sheet([{ title: "价", type: "money" }, { title: "运费", type: "money" }, { title: "合", type: "money", calc: "[价]+[运费]" }], [[100, null], [200, 5]]));
    expect(c.calculated[0]!.map((r) => r[2])).toEqual([null, 205]);
  });

  it("calc reads full-width brackets and operators, ×, ÷, parentheses and a leading minus; calc on calc in its order", () => {
    const c = ok(
      sheet(
        [
          { title: "总", type: "number", calc: "[小计]×（1+[税率]）" },
          { title: "单价", type: "money" },
          { title: "数量", type: "number" },
          { title: "小计", type: "money", calc: "［单价］＊［数量］" },
          { title: "税率", type: "percent" },
          { title: "差", type: "number", calc: "-[单价]÷2" },
        ],
        [[null, 100, 3, null, 10, null]],
      ),
    );
    expect(c.calculated[0]![0]).toEqual([330, undefined, undefined, 300, undefined, -50]);
  });

  it("a percent is written as the model writes it (15 is 15 %) and calculated as a fraction", () => {
    const c = ok(sheet([{ title: "价", type: "money" }, { title: "折扣", type: "percent" }, { title: "实付", type: "money", calc: "[价]*(1-[折扣])" }], [[200, "15%"], [100, 5]]));
    expect(c.table.sheets[0]!.rows.map((r) => r[1])).toEqual([15, 5]);
    expect(c.calculated[0]!.map((r) => r[2])).toEqual([170, 95]);
  });

  it("totals of each kind, count of any column; a total of nothing, or of text, is said", () => {
    const c = ok(
      sheet(
        [
          { title: "名", type: "text", total: "count" },
          { title: "a", type: "number", total: "sum" },
          { title: "b", type: "number", total: "average" },
          { title: "c", type: "number", total: "max" },
        ],
        [["x", 1, 2, 3], ["y", 2, 3, null], ["z", null, 4, 9]],
      ),
    );
    expect(c.totals[0]).toEqual([3, 3, 3, 9]);
    expect(problems(sheet([{ title: "名", type: "text", total: "sum" }], [["x"]]))).toEqual(["「名」不是数字列，total 只能写 count。"]);
    expect(problems(sheet([{ title: "名", type: "text" }, { title: "a", type: "number", total: "sum" }], [["x", null]]))).toEqual(["「a」列没有数，算不了 total。"]);
  });

  it("each problem is one plain fact the model can fix in the same reply, at most ten, then how many more", () => {
    expect(problems(sheet([{ title: "单价（元）", type: "money" }], [[1], [2], ["约一千二"]]))).toEqual(["「单价（元）」第 3 行是「约一千二」，不是数字。说明放进文字列，数字列只写数。"]);
    expect(problems(sheet([{ title: "a", type: "text" }, { title: "b", type: "text" }], [["x", "y", "z"]]))).toEqual(["第 1 行有 3 格，表有 2 列（calc 列也占一格，写 null）。"]);
    expect(problems(sheet([{ title: "到期日", type: "date" }], [["下周"]]))).toEqual(["「到期日」第 1 行是「下周」，不是日期（写成 2026-12-16 这样）。"]);
    expect(problems(sheet([{ title: "网址", type: "link" }], [["javascript:alert(1)"]]))).toEqual(["「网址」第 1 行不是 http:// 或 https:// 开头的网址。"]);
    expect(problems(sheet([{ title: "编号", type: "number" }], [["12345678901234567"]]))).toEqual(["「编号」第 1 行的 12345678901234567 超过 15 位有效数字，Excel 存不准；编号这类写进 text 列，加引号写成文字。"]);
    expect(problems(sheet([{ title: "a", type: "currency" }], [[1]]))).toEqual(["「a」的 type 只能是 text、number、money、percent、date、link、source 之一。"]);
    expect(problems(sheet([{ title: "单价", type: "money" }, { title: "单价", type: "money" }], [[1, 2]]))).toEqual(["有两列都叫「单价」，列名要不一样。"]);
    expect(problems(sheet([{ title: "备注", type: "text" }], [["字".repeat(CELL_MAX_CHARS + 1)]]))).toEqual([`「备注」第 1 行有 ${CELL_MAX_CHARS + 1} 个字，Excel 一格最多 ${CELL_MAX_CHARS} 个字。`]);
    const many = checkTable(sheet([{ title: "n", type: "number" }], Array.from({ length: 13 }, () => ["x"])));
    if (many.ok) throw new Error("it was taken");
    expect(problemLines(many.problems)).toHaveLength(11);
    expect(problemLines(many.problems).at(-1)).toBe("还有 3 处。");
  });

  it("12000 and 0.5 are no trouble; trailing zeros of a whole number only say its size", () => {
    expect(ok(sheet([{ title: "n", type: "number" }], [[12000], ["100000000000000000000"], ["0.5"]])).table.sheets[0]!.rows).toEqual([[12000], [1e20], [0.5]]);
  });

  it("an empty table, a table of nothing but empty cells, or no sheets at all is not made", () => {
    expect(problems([])).toEqual(["sheets 是空的：至少要有一张表，每张表写 columns 和 rows。"]);
    expect(problems(sheet([{ title: "a", type: "text" }], []))).toEqual(["表是空的，没有发：rows 里没有内容。"]);
    expect(problems([...sheet([{ title: "a", type: "text" }], [["x"]]), ...sheet([{ title: "a", type: "text" }], [], "明细")])).toEqual(["「明细」表是空的：rows 里没有内容。"]);
    expect(problems([{ columns: [{ title: "a", type: "text" }], rows: [[null], [""]] }])).toEqual(["表是空的，没有发：rows 里没有内容。"]);
  });

  it("formulas that point nowhere: an unknown title (with the titles there are), a text column, a loop, division by zero, a bad calc", () => {
    expect(problems(sheet([{ title: "价", type: "money" }, { title: "合", type: "money", calc: "[价]+[运费]" }], [[1]]))).toEqual(["「合」的 calc 里的 [运费] 没有这一列。有的列：价、合。"]);
    expect(problems(sheet([{ title: "名", type: "text" }, { title: "合", type: "money", calc: "[名]*2" }], [["x"]]))).toEqual(["「合」的 calc 用到的 [名] 不是数字列，算不了。"]);
    expect(problems(sheet([{ title: "a", type: "number", calc: "[b]+1" }, { title: "b", type: "number", calc: "[a]+1" }, { title: "c", type: "number" }], [[null, null, 1]]))).toEqual([
      "「a」和「b」的 calc 互相用到对方，算不出来。",
    ]);
    expect(problems(sheet([{ title: "a", type: "number" }, { title: "b", type: "number" }, { title: "c", type: "number", calc: "[a]/[b]" }], [[1, 2], [1, 0]]))).toEqual(["「c」第 2 行要除以 0，算不出来。"]);
    expect(problems(sheet([{ title: "a", type: "number" }, { title: "c", type: "number", calc: "SUM([a])" }], [[1]]))).toEqual(["「c」的 calc 写不通：只能用 [列名]、数字、+ - * / 和括号。"]);
    expect(problems(sheet([{ title: "a", type: "number" }, { title: "c", type: "text", calc: "[a]" }], [[1]]))).toEqual(["「c」是文字列，不能有 calc；要算的列 type 写 number、money、percent 或 date。"]);
  });

  it("a total row the model wrote itself: equal to what the rows add up to, quietly a real total; otherwise both numbers are said", () => {
    const cols = [{ title: "项目", type: "text" }, { title: "金额", type: "money" }];
    const right = ok(sheet(cols, [["房租", 3000], ["水电", 400], ["合计", 3400]]));
    expect(right.table.sheets[0]!.rows).toEqual([["房租", 3000], ["水电", 400]]);
    expect(right.table.sheets[0]!.columns[1]).toEqual({ title: "金额", type: "money", total: "sum" });
    expect(right.claimed).toEqual(["你写的合计行改成了表下面算出来的合计：「金额」。"]);
    expect(problems(sheet(cols, [["房租", 3000], ["水电", 400], ["Total", 23500]]))).toEqual(["你写的合计里「金额」是 23,500，上面加起来是 3,400。合计不用自己写，在那一列写 total。"]);
  });

  it("text is stored as written: what looks like a formula stays text; control characters and lone surrogates go, an emoji stays", () => {
    const c = ok(sheet([{ title: "t", type: "text" }], [["=HYPERLINK(\"http://x\")"], ["＝1+1"], ["\t=1+1"], ["\n+1"], ["@SUM(A1)"], ["a\u0000b\u0007c\uD800d😀"]]));
    expect(c.table.sheets[0]!.rows.map((r) => r[0])).toEqual(["=HYPERLINK(\"http://x\")", "＝1+1", "\t=1+1", "\n+1", "@SUM(A1)", "abcd😀"]);
  });

  it("every string goes through the run's cleaning (its mark taken out) before it is read", () => {
    const c = checkTable(sheet([{ title: "名MARK", type: "text" }], [["xMARK"]], "表MARK"), (s) => s.replace(/MARK/g, ""));
    expect(c.ok && c.checked.table.sheets[0]).toEqual({ name: "表", columns: [{ title: "名", type: "text" }], rows: [["x"]] });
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

  it("the model's view: the stored structure with calc cells and totals filled in, in its own terms", () => {
    const c = ok(QUOTES);
    const view = modelView(c.table);
    expect(view.sheets[0]!.rows[0]).toEqual(["A公司", 12000, 1500, 13500, "f1 第4行"]);
    expect(view.sheets[0]!.totals).toEqual({ "含运费（元）": 12300 });
  });

  it("source cells name files by their names; numbers it cannot place stay as written", () => {
    const c = ok(QUOTES);
    expect(citedFiles(c.table)).toEqual(["f1", "f2", "f3"]);
    const named = withFileNames(c.table, (f) => ({ f1: "A公司报价.xlsx", f2: "B公司.pdf" })[f] ?? null);
    expect(named.sheets[0]!.rows.map((r) => r[4])).toEqual(["A公司报价.xlsx 第4行", "B公司.pdf 第2页", "f3"]);
    expect(withFileNames(c.table, () => "X").sheets[0]!.rows.map((r) => r[0])).toEqual(["A公司", "B公司", "C公司"]);
  });

  it("the source check: a number in a row citing a file read in this reply, not found in what it read, is counted (separators and ¥ aside)", () => {
    const c = ok(QUOTES);
    const read: Record<string, string> = { f1: "A公司 单价 ¥12,000 运费 1,500", f2: "B公司报价：单价 12,800，免运费 0 元" };
    // A: both found. B: 12,300 is not in its file (12,800 is), 0 is. C: its file was not read in this reply, so nothing is said of it.
    expect(sourceMisses(c.table, (f) => read[f] ?? null)).toBe(1);
  });
});

describe("what changed since an earlier table", () => {
  const earlier: Table = { kind: "xlsx", sheets: [{ name: "报价", columns: [{ title: "供应商", type: "text" }, { title: "单价", type: "money" }], rows: [["A", 1], ["B", 2], ["C", 3]] }] };
  it("a new column, every row still there, nothing else changed: said so", () => {
    const next: Table = { kind: "xlsx", sheets: [{ ...earlier.sheets[0]!, columns: [...earlier.sheets[0]!.columns, { title: "保修", type: "text" }], rows: [["A", 1, "1年"], ["B", 2, null], ["C", 3, "2年"]] }] };
    expect(changesSince(earlier, next)).toEqual(["多了「保修」一列", "原来的 3 行都在", "其他格子没变"]);
  });
  it("a row dropped, a value changed and the order changed are each counted, the rows named by their key", () => {
    const dropped: Table = { kind: "xlsx", sheets: [{ ...earlier.sheets[0]!, rows: [["A", 1], ["C", 9]] }] };
    expect(changesSince(earlier, dropped)).toEqual(["少了 1 行：「B」", "改了 1 行：「C」的「单价」3 → 9"]);
    const sorted: Table = { kind: "xlsx", sheets: [{ ...earlier.sheets[0]!, rows: [["C", 3], ["B", 2], ["A", 1]] }] };
    expect(changesSince(earlier, sorted)).toEqual(["原来的 3 行都在", "其他格子没变", "行的顺序变了"]);
  });
});

describe("a .csv or .tsv the Agent writes", () => {
  it("a cell a spreadsheet would read as a formula starts with ' — full-width, quoted, at a line's start, after a tab — and a plain number or a lone dash does not", () => {
    expect(protectDelimited("a,=1+1,b\n＝SUM(A1),\"=cmd\",-5\n+81 3,@x,-,\"-1,200\"\r\n", ",")).toEqual({
      text: "a,'=1+1,b\n'＝SUM(A1),\"'=cmd\",-5\n'+81 3,'@x,-,\"-1,200\"\r\n",
      protectedCells: 5,
    });
    expect(protectDelimited("名\t值\n小红\t=1+2\n\"\t=x\"\t-3.5%", "\t")).toEqual({ text: "名\t值\n小红\t'=1+2\n\"'\t=x\"\t-3.5%", protectedCells: 2 });
    expect(protectDelimited("姓名,分数\n小红,90\n", ",")).toEqual({ text: "姓名,分数\n小红,90\n", protectedCells: 0 });
    expect([formulaLike("-"), formulaLike("－"), formulaLike("-5"), formulaLike("+3.5"), formulaLike("-1+1"), formulaLike("@")]).toEqual([false, false, false, false, true, true]);
  });
});

/** The independent review of the first slice (2026-12-16): each case it reproduced, held here. */
describe("the review's cases", () => {
  it("(1) the guard reads every place a table shows — numbers and calculated values too, as written and as shown; a cell that holds what may not be sent is left out, with what was calculated from it", () => {
    const c = ok(sheet([{ title: "名", type: "text" }, { title: "号", type: "number" }, { title: "倍", type: "number", calc: "[号]*2", total: "sum" }], [["甲", 884212], ["乙", 5]]));
    const forms = guardForms(c.table);
    expect(forms.some((f) => f.text.includes("884212"))).toBe(true);
    expect(forms.some((f) => f.text.includes("1768424"))).toBe(true);
    expect(forms.some((f) => "total" in f.spot && f.text.includes("1768434"))).toBe(true);
    const hit = forms.filter((f) => f.text.includes("884212")).map((f) => f.spot as { s: number; r: number; c: number });
    const { checked, left } = withhold(c, hit);
    expect(checked.table.sheets[0]!.rows).toEqual([["甲", null, null], ["乙", 5, 10]]);
    expect(checked.calculated[0]![0]![2]).toBeNull();
    expect(checked.totals[0]![2]).toBeUndefined();
    expect(checked.table.sheets[0]!.columns[2]!.total).toBeUndefined();
    expect(left).toEqual(["「号」第 1 行", "「倍」的 total"]);
    expect(JSON.stringify(checked.table)).not.toContain("884212");
    expect(JSON.stringify(previewOf(checked.table))).not.toMatch(/884|1,768/);
  });

  it("(2) a decimal comma, or marks that could be read two ways, is never read one way silently: both readings are named", () => {
    expect(readNumber("€12,50")).toEqual({ readings: [1250, 12.5] });
    expect(readNumber("-1,50")).toEqual({ readings: [-150, -1.5] });
    expect(readNumber("1.234,56")).toEqual({ readings: [1234.56] });
    expect(readNumber("1.234.567")).toEqual({ readings: [1234567] });
    expect([readNumber("12,300"), readNumber("1,234,567.5"), readNumber("12.5")]).toEqual([12300, 1234567.5, 12.5]);
    expect(problems(sheet([{ title: "价", type: "money" }], [["€12,50"]]))).toEqual(["「价」第 1 行是「€12,50」，读不准是 1,250 还是 12.5；写成不带分隔符的数，小数点用「.」。"]);
  });

  it("(3) a typed total row is recognised by its label wherever it stands and held to what the rows above come to; a percentage is never summed", () => {
    const cols = [{ title: "项目", type: "text" }, { title: "金额", type: "money" }];
    // A matching total with an empty row after it: still the last row, still one total, never two.
    const trailing = ok(sheet(cols, [["服务费", 100], ["Total", 100], [null, null]]));
    expect(trailing.table.sheets[0]!.rows).toEqual([["服务费", 100]]);
    expect(trailing.totals[0]![1]).toBe(100);
    // Its label in another text column than the first.
    const second = ok(sheet([{ title: "编号", type: "text" }, ...cols], [["1", "a", 1], ["2", "b", 2], [null, "合计", 3]]));
    expect(second.table.sheets[0]!.rows).toHaveLength(2);
    // A total row with rows under it is said, not summed into anything.
    expect(problems(sheet(cols, [["a", 1], ["合计", 1], ["b", 2]]))).toEqual(["第 2 行是合计行，下面还有别的行。合计不用自己写，在列上写 total；要分组小计就分成几张表。"]);
    // 15 % and 20 % with a typed 35 %: the column gets their average, said; never 70 %.
    const pct = ok(sheet([{ title: "项", type: "text" }, { title: "税率", type: "percent" }], [["a", 15], ["b", 20], ["合计", 35]]));
    expect(pct.table.sheets[0]!.rows).toEqual([["a", 15], ["b", 20]]);
    expect(pct.table.sheets[0]!.columns[1]!.total).toBe("average");
    expect(pct.table.sheets[0]!.totals).toEqual({ 税率: 17.5 });
    expect(pct.claimed).toEqual(["「税率」是百分比，不加总；表下面算的是平均 17.5%。"]);
    expect(problems(sheet([{ title: "税率", type: "percent", total: "sum" }], [[15]]))).toEqual(["「税率」是百分比，加起来没有意义；total 可以写 average、min 或 max。"]);
  });

  it("(4) an id written as a JSON number too long to hold exactly is never stored rounded; one written as text stays exactly as given", () => {
    expect(problems(sheet([{ title: "单号", type: "text" }], [[1234567890123456789]]))).toEqual(["「单号」第 1 行写成了数字，长到存不准（成了 1234567890123456800）；编号这类加引号写成文字。"]);
    expect(ok(sheet([{ title: "单号", type: "text" }], [["1234567890123456789"]])).table.sheets[0]!.rows).toEqual([["1234567890123456789"]]);
    expect(problems(sheet([{ title: "n", type: "number" }], [[10000000000000001]]))).toHaveLength(1);
  });

  it("(5) a calculated result that is not a finite number, or too large for 15 digits to hold, is refused, never rounded", () => {
    expect(problems(sheet([{ title: "a", type: "number" }, { title: "b", type: "number", calc: "[a]*13" }], [[999999999999999]]))).toEqual(["「b」第 1 行算出来是 1.300e+16，大到 Excel 存不准；检查一下用到的数。"]);
    expect(problems(sheet([{ title: "a", type: "number" }, { title: "b", type: "number", calc: "[a]*[a]*[a]*[a]" }], [["1e100"]]))).toHaveLength(1);
    expect(problems(sheet([{ title: "a", type: "number", total: "sum" }], [[900000000000000], [900000000000000]]))).toEqual(["「a」的 total算出来是 1.800e+15，大到 Excel 存不准；检查一下用到的数。"]);
  });

  it("(6) what hides a formula's first character — a byte-order mark, a zero-width or direction mark — does not hide it from the formula guard", () => {
    expect(protectDelimited("\uFEFF=1+1,b\n", ",")).toEqual({ text: "\uFEFF'=1+1,b\n", protectedCells: 1 });
    expect([formulaLike("\u200B=1+1"), formulaLike("\u2060@x"), formulaLike(" =1"), formulaLike("\uFEFF-5")]).toEqual([true, true, true, false]);
    // In a workbook such characters never stand before a cell's first character at all.
    expect(ok(sheet([{ title: "t", type: "text" }], [["\uFEFF\u200B=1+1"]])).table.sheets[0]!.rows).toEqual([["=1+1"]]);
  });

  it("(8) sheets have their unique names before anything compares them; a row removed from one of two unnamed sheets is said", () => {
    const two = (rowsA: unknown[][]) => ok([{ columns: [{ title: "名", type: "text" }], rows: rowsA }, { columns: [{ title: "名", type: "text" }], rows: [["z"]] }]).table;
    const before = two([["a"], ["b"]]);
    expect(before.sheets.map((s) => s.name)).toEqual(["Sheet1", "Sheet2"]);
    expect(changesSince(before, two([["a"]]))).toEqual(["「Sheet1」表：少了 1 行：「b」", "「Sheet1」表：其他格子没变", "「Sheet2」表：原来的 1 行都在", "「Sheet2」表：其他格子没变"]);
    expect(ok([{ name: "表", columns: [{ title: "a", type: "text" }], rows: [["x"]] }, { name: "表", columns: [{ title: "a", type: "text" }], rows: [["y"]] }]).table.sheets.map((s) => s.name)).toEqual(["表", "表 (2)"]);
  });

  it("(8) every row removed, added and changed is named, per sheet", () => {
    const t = (rows: unknown[][]) => ok(sheet([{ title: "名", type: "text" }, { title: "价", type: "money" }], rows)).table;
    expect(changesSince(t([["a", 1], ["b", 2], ["c", 3]]), t([["a", 1], ["b", 5], ["d", 4]]))).toEqual(["多了 1 行：「d」", "少了 1 行：「c」", "改了 1 行：「b」的「价」2 → 5"]);
  });
});
