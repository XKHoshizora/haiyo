import { describe, expect, it } from "vitest";
import { Emitter } from "../src/attachments/reading/scan.ts";
import { readXlsx } from "../src/attachments/reading/xlsx.ts";
import { readZip } from "../src/attachments/reading/zip.ts";
import { xlsx } from "./fixtures/reading/make.ts";

/**
 * What a workbook's numbers say (attachments/reading/number-format.ts): what the sheet shows, not what the file stores. Excel stores a
 * double with up to 17 significant digits (19.989999999999998 for a typed 19.99) and shows at most 15 of them through the cell's number
 * format. The stored values here are written as Excel writes them; the formats are the ones real files hold (Excel's own lists for
 * Chinese, Japanese and English, and what people type).
 */

/** Each `[format, stored]` as one cell of one sheet, read by the reader: the format a built-in number or a code of the file's own. */
async function shown(cases: ReadonlyArray<readonly [format: number | string, stored: string]>): Promise<string[]> {
  const formats: Record<number, string> = {};
  const xfs = cases.map(([format], k) => {
    if (typeof format === "number") return format;
    formats[164 + k] = format;
    return 164 + k;
  });
  // A cell after each, so that a number shown as nothing keeps its row.
  const rows = cases.map(([, stored], k) => `<row r="${k + 1}"><c r="A${k + 1}" s="${k}"><v>${stored}</v></c><c r="B${k + 1}" t="str"><v>.</v></c></row>`).join("");
  const out = new Emitter(0, 1_000_000);
  await readXlsx(readZip(xlsx({ xfs, formats, sheets: [{ name: "S", xml: `<sheetData>${rows}</sheetData>` }] })), out);
  return out.page
    .split("\n")
    .slice(1, -1)
    .map((line) => line.split("\t")[1]!);
}
/** Every case at once, as a table: what differs is seen with its format beside it. */
async function same(cases: ReadonlyArray<readonly [format: number | string, stored: string, shown: string]>): Promise<void> {
  const got = await shown(cases.map(([format, stored]) => [format, stored]));
  expect(cases.map(([format, stored], k) => [format, stored, got[k]])).toEqual(cases.map((c) => [...c]));
}

describe("a number without a format of its own (General)", () => {
  it("at most 15 significant digits, in plain digits: never the digits a double adds, never an exponent for a number Excel writes out", () =>
    same([
      [0, "19.989999999999998", "19.99"],
      [0, "1.1000000000000001", "1.1"],
      [0, "4.0999999999999996", "4.1"],
      [0, "0.30000000000000004", "0.3"],
      [0, "3.1415926535897931", "3.14159265358979"],
      [0, "-19.989999999999998", "-19.99"],
      [0, "12000", "12000"],
      [0, "0", "0"],
      [0, "1E-4", "0.0001"],
      [0, "1.0000000000000001E-5", "0.00001"],
      [0, "1.2E-7", "0.00000012"],
      [0, "1.2345678901234E+18", "1234567890123400000"],
      [0, "13800138000", "13800138000"],
    ]));

  it("a whole number written out in the file is said whole: an order number a program wrote is not rounded to 15 digits", () =>
    same([
      [0, "110101199003078888", "110101199003078888"],
      [1, "110101199003078888", "110101199003078888"],
      [0, "9007199254740993", "9007199254740993"],
    ]));

  it("only a number no sheet writes out has an exponent, as Excel writes one", () =>
    same([
      [0, "1.2300000000000001E-15", "1.23E-15"],
      [0, "6.0221407599999999E+23", "6.02214076E+23"],
      [0, "-1E+100", "-1E+100"],
    ]));

  it("General with words around it, General by its sections, a number in a cell formatted as text", () =>
    same([
      ["General", "19.989999999999998", "19.99"],
      ['General"元"', "19.989999999999998", "19.99元"],
      ["General;[Red]-General", "-1.1000000000000001", "-1.1"],
      [49, "19.989999999999998", "19.99"],
      ["@", "0.14999999999999999", "0.15"],
      ['"第"@"号"', "7", "第7号"],
    ]));
});

describe("Excel's own formats, by their numbers (1 to 49)", () => {
  it("fixed decimals, thousands, percent, scientific", () =>
    same([
      [1, "1234.5", "1235"],
      [2, "19.989999999999998", "19.99"],
      [2, "3", "3.00"],
      [3, "1234567.8899999999", "1,234,568"],
      [4, "12000", "12,000.00"],
      [4, "-1234.5", "-1,234.50"],
      [9, "0.14999999999999999", "15%"],
      [10, "0.065000000000000002", "6.50%"],
      [11, "12345.678900000001", "1.23E+04"],
      [11, "9.9939999999999994E-3", "9.99E-03"],
      // Rounding can carry it one power up.
      [11, "9.9959999999999997E-3", "1.00E-02"],
      [11, "0", "0.00E+00"],
      [48, "12345.678900000001", "12.3E+3"],
      [48, "1234567", "1.2E+6"],
      [48, "999960", "1.0E+6"],
    ]));

  it("the accounting and currency ones: brackets as they are drawn; a currency the file does not name is not made up", () =>
    same([
      [37, "-1234.4000000000001", "(1,234)"],
      [38, "1234.4000000000001", "1,234"],
      [39, "-1234.4000000000001", "(1,234.40)"],
      [40, "1234.4000000000001", "1,234.40"],
      [5, "1234.4000000000001", "1,234"],
      [6, "-1234.4000000000001", "-1,234"],
      [7, "1234.4000000000001", "1,234.40"],
      [8, "-1234.4000000000001", "-1,234.40"],
      [41, "1234.4000000000001", "1,234"],
      [43, "-1234.4000000000001", "-1,234.40"],
      [44, "0", "-"],
    ]));

  it("days and times as they were; a fraction as the number it is", () =>
    same([
      [14, "46000", "2025-12-09"],
      [22, "46000.5", "2025-12-09T12:00:00"],
      [31, "46000", "2025-12-09"],
      [20, "0.75", "18:00:00"],
      [45, "0.75", "18:00:00"],
      [12, "0.33333333333333331", "0.333333333333333"],
      [13, "1.25", "1.25"],
    ]));

  it("a cell shown as a month alone is its day, not a time; minutes stay minutes", () =>
    same([
      ['m"月"', "46266", "2026-09-01"],
      ["mmm", "46266", "2026-09-01"],
      ["mmmm", "46266", "2026-09-01"],
      ["mm:ss", "0.0104166666666667", "00:15:00"],
      ["h:mm", "0.75", "18:00:00"],
    ]));

  it("every number from 1 to 49 shows something, and none the digits a double adds", async () => {
    const got = await shown(Array.from({ length: 49 }, (_, k) => [k + 1, "19.989999999999998"]));
    expect(got).toHaveLength(49);
    expect(got.filter((s) => s === "" || /99999/.test(s))).toEqual([]);
  });
});

describe("elapsed time: a timesheet's total", () => {
  it("the whole amount in the unit in brackets, the smaller ones after it, as the code writes them", () =>
    same([
      ["[h]:mm", "1.25", "30:00"],
      ["[hh]:mm:ss", "1.25", "30:00:00"],
      [46, "1.25", "30:00:00"],
      ["[hh]:mm", "0.125", "03:00"],
      ["[h]:mm", "0", "0:00"],
      ["[m]:ss", "1.25", "1800:00"],
      ["[mm]:ss", "4.5138888888888888E-2", "65:00"],
      ["[s]", "0.5", "43200"],
      ["[h]", "1.5", "36"],
      ["[h]:mm;@", "1.25", "30:00"],
      ['[h]"小时"mm"分"', "1.2604166666666667", "30小时15分"],
    ]));

  it("rounded to the second it shows, then the smaller units dropped, as Excel does", () =>
    same([
      // 8 hours, a sum that a double misses by a hair, a hair under 24 hours.
      ["[h]:mm", "0.33333333333333331", "8:00"],
      ["[h]:mm", "0.99999999999999989", "24:00"],
      ["[h]:mm", "0.33332638888888888", "7:59"],
      ["[h]:mm", "0.33332870370370371", "8:00"],
      ["[h]:mm:ss", "1.0420196759259259", "25:00:31"],
      ["[h]:mm:ss.0", "1.0420196759259259", "25:00:30.5"],
      ["[m]:ss.00", "0.041666655092592590", "60:00.00"],
    ]));

  it("a deficit has its minus; a section that shows nothing still says nothing; a time of day stays one", () =>
    same([
      ["[h]:mm", "-1.25", "-30:00"],
      ["[h]:mm;[Red]-[h]:mm", "-1.25", "-30:00"],
      ["[h]:mm;[Red][h]:mm", "-1.25", "-30:00"],
      ["[h]:mm;;", "-1.25", ""],
      ["h:mm", "1.25", "06:00:00"],
      ["[h]:mm", "1E+300", "1E+300"],
    ]));
});

describe("a file's own formats", () => {
  it("decimals, thousands and percent as the code says, rounded as Excel rounds: half away from zero, on its 15 digits", () =>
    same([
      ["0.00", "1.0049999999999999", "1.01"],
      ["0.00", "2.6749999999999998", "2.68"],
      ["0", "-2.5", "-3"],
      ["0.0%", "0.14999999999999999", "15.0%"],
      ["0.00%", "-0.12345", "-12.35%"],
      ["0.00%", "1.5", "150.00%"],
      ["#,##0.00", "1234567.8899999999", "1,234,567.89"],
      ["0.00_ ", "19.989999999999998", "19.99"],
      ["#,##0_);(#,##0)", "-12000", "(12,000)"],
      ["0.##", "5", "5"],
      ["0.0#", "5", "5.0"],
      ["0.0#", "5.25", "5.25"],
      ["#,##0.???", "1.5", "1.5"],
      ["#,###", "0", ""],
      ["0000", "42", "0042"],
      ["0,000", "42", "0,042"],
      [".00", "12.5", "12.50"],
      ["0\\%", "15", "15%"],
    ]));

  it("currencies and the words around a number", () =>
    same([
      ["¥#,##0", "1234.5", "¥1,235"],
      ['"¥"#,##0.00', "-19.989999999999998", "-¥19.99"],
      ["[$¥-804]#,##0.00", "19.989999999999998", "¥19.99"],
      ["[$€-2]\\ #,##0.00", "19.989999999999998", "€ 19.99"],
      ["#,##0.00\\ [$USD]", "19.989999999999998", "19.99 USD"],
      ["$#,##0.00;[Red]-$#,##0.00", "1234.5", "$1,234.50"],
      ["$#,##0.00;[Red]-$#,##0.00", "-1234.5", "-$1,234.50"],
      ['0"元"', "12", "12元"],
      ["0元", "12", "12元"],
      ['"约"0.0"公斤"', "2.5499999999999998", "约2.6公斤"],
    ]));

  it("accounting formats: what fills and what aligns is no text, the dash of a zero is", () =>
    same([
      ['_ "¥"* #,##0.00_ ;_ "¥"* \\-#,##0.00_ ;_ "¥"* "-"??_ ;_ @_ ', "12000", "¥12,000.00"],
      ['_ "¥"* #,##0.00_ ;_ "¥"* \\-#,##0.00_ ;_ "¥"* "-"??_ ;_ @_ ', "-12000", "¥-12,000.00"],
      ['_ "¥"* #,##0.00_ ;_ "¥"* \\-#,##0.00_ ;_ "¥"* "-"??_ ;_ @_ ', "0", "¥-"],
      ['_($* #,##0.00_);_($* \\(#,##0.00\\);_($* "-"??_);_(@_)', "-1234.5", "$(1,234.50)"],
      ["_-* #,##0.00\\ _D_M_-;\\-* #,##0.00\\ _D_M_-", "-1234.5", "-1,234.50"],
    ]));

  it("a negative number a sheet marks by colour alone gets its minus: a text has no colour", () =>
    same([
      ["0.00;[Red]0.00", "-19.989999999999998", "-19.99"],
      ["#,##0.00_ ;[Red]#,##0.00\\ ", "-1234.5", "-1,234.50"],
      ['0"元";[Red]0"元"', "-5", "-5元"],
      ['0"元";[Red]0', "-5", "-5"],
      ["# ?/?;[Red]0", "-5", "-5"],
      // Marked in the sheet's own way: as it is there.
      ['#,##0;"△ "#,##0', "-1234", "△ 1,234"],
      ['0"盈";0"亏"', "-5", "5亏"],
      ["#,##0.00_);[Red]\\(#,##0.00\\)", "-1234.5", "(1,234.50)"],
      // A condition that numbers of both signs meet says nothing of the sign.
      ['[<100]0"元";0"元多"', "-5", "-5元"],
      ['[>=10000]0.0,"千";0', "-5", "-5"],
      ["[<0]0;0", "-5", "-5"],
      ["0.00", "-1E-3", "0.00"],
    ]));

  it("scaled by thousands, places split by text, words for a number", () =>
    same([
      ["#,##0,", "12345678", "12,346"],
      ['0.0,,"M"', "12345678", "12.3M"],
      ['0!.0,"万"', "12345", "1.2万"],
      ["000\\-0000", "1234567", "123-4567"],
      ["[<=9999999]###\\-####;\\(###\\)\\ ###\\-####", "2125551234", "(212) 555-1234"],
      ['"是";;"否"', "1", "是"],
      ['"是";;"否"', "0", "否"],
    ]));

  it("scientific: one place or three before the point, a plus only where the code asks for one", () =>
    same([
      ["0.0E+0", "12345.678900000001", "1.2E+4"],
      ["0.00E-00", "12345.678900000001", "1.23E04"],
      ["0.00E-00", "1.2344999999999999E-3", "1.23E-03"],
      ["0.00E+00", "-999999", "-1.00E+06"],
    ]));

  it("what is odd or unknown is the number itself, never a guess", () =>
    same([
      ["# ??/??", "0.14999999999999999", "0.15"],
      ["# ?/8", "1.25", "1.25"],
      ["[DBNum1][$-804]General", "19.989999999999998", "19.99"],
      ["G/通用格式", "19.989999999999998", "19.99"],
      ["0.0.0", "19.989999999999998", "19.99"],
      ["0 kg", "19.989999999999998", "19.99"],
      ["bogus", "-19.989999999999998", "-19.99"],
      [`0.${"0".repeat(300)}`, "19.989999999999998", "19.99"],
      [999, "19.989999999999998", "19.99"],
      // No section of it takes this number: Excel fills the cell with ####.
      ["[>10]0;[>5]0.0", "1.1000000000000001", "1.1"],
      // A day before Excel's first is no day.
      [14, "-1.1000000000000001", "-1.1"],
    ]));

  it("a number its section shows as nothing stays unsaid, whichever way the section says nothing", async () => {
    const got = await shown([
      ["0;;", "-987654"],
      ["0;-0;", "0"],
      [";;;", "987654"],
      ["0;[Red]_ ", "-987654"],
      ['0;" "', "-987654"],
      ["yyyy-mm-dd;;", "-987654"],
      ["#", "0"],
    ]);
    expect(got).toEqual(["", "", "", "", "", "", ""]);
  });
});
