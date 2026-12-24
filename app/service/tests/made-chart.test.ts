import { describe, expect, it } from "vitest";
import { tableFact } from "../src/agents/replay.ts";
import { chartOf, chartSeen, CHART_BY, CHART_COLUMNS, CHART_NAMES, CHART_POINTS, CHART_SHAPE, isChart, type Chart, type ChartOutcome } from "../src/attachments/making/chart.ts";
import { checkTable, readWritten, type Table } from "../src/attachments/making/table.ts";
import { make, type MakeJob, type MakeReply } from "../src/attachments/making/worker.ts";

/**
 * A chart of a table an Agent makes (design 2026-12-23; attachments/making/chart.ts): every number drawn comes from the checked table,
 * worked out exactly, and what is not drawn as asked is one sentence for the model. No database.
 */

const tableOf = (sheets: unknown): Table => {
  const out = checkTable(readWritten(JSON.stringify(sheets)));
  if (!out.ok) throw new Error(`not a table: ${JSON.stringify(out.problems)}`);
  return out.checked.table;
};
const sheet = (columns: unknown[], rows: unknown[][], name = "表") => ({ name, columns, rows });
const DATE = { title: "日期", type: "date" };
const SPENT = { title: "支出", type: "money", unit: "元", total: "sum" };
const KIND = { title: "类别", type: "text" };
const draw = (sheets: unknown, asked: unknown): ChartOutcome => chartOf(asked, tableOf(sheets));
const drawn = (sheets: unknown, asked: unknown): Chart => {
  const { chart, said } = draw(sheets, asked);
  if (chart === null) throw new Error(`nothing drawn: ${said.why}`);
  expect(isChart(JSON.parse(JSON.stringify(chart)))).toBe(true);
  return chart;
};
/** A share of what is told: each name with its number, as the model reads it. */
const told = (o: ChartOutcome) => o.said.numbers![0]!;

const EXPENSES = [
  sheet(
    [DATE, { title: "项目", type: "text" }, SPENT],
    [
      ["2026-11-02", "房租", "2100"],
      ["2026-09-03", "午饭", "28.50"],
      ["2026-10-11", "鞋", "399"],
      ["2026-09-21", "打车", "41.20"],
      ["2026-10-30", "药", "0.30"],
    ],
  ),
];

describe("months come from dates", () => {
  it("groups single dated expenses by month, adds them up exactly, in the order of time, and says so under the chart", () => {
    const out = draw(EXPENSES, { kind: "bar", labels: "日期", values: ["支出"], by: "month" });
    expect(out.chart).toEqual({
      kind: "bar",
      names: "日期",
      labels: ["9月", "10月", "11月"],
      series: [{ title: "支出（元）", unit: "元", values: ["69.70", "399.30", "2,100.00"], exact: [69.7, 399.3, 2100], total: "2,569.00" }],
      note: "按月合计，共 5 行",
    });
    expect(out.said).toEqual({
      drawn: "bar",
      labels: "日期",
      by: "month",
      numbers: [{ title: "支出（元）", values: ["9月 69.70", "10月 399.30", "11月 2,100.00"], highest: "11月 2,100.00", lowest: "9月 69.70", total: "2,569.00" }],
      note: "按月合计，共 5 行",
    });
  });

  it("names the year too as soon as two years are in it, in the table's language; the page's own words stay Chinese", () => {
    const over = (columns: unknown[], a: string, name?: string) => [sheet(columns, [["2026-01-05", a, "3"], ["2025-12-05", a, "4"], ["2025-12-09", a, "5"]], name)];
    const ask = (title: string, value: string) => ({ kind: "line", labels: title, values: [value], by: "month" });
    expect(drawn(over([DATE, KIND, SPENT], "饭"), ask("日期", "支出"))).toMatchObject({ labels: ["2025年12月", "2026年1月"], at: ["2025-12-01", "2026-01-01"], series: [{ values: ["9", "3"] }] });
    const ja = [{ title: "日付", type: "date" }, { title: "店", type: "text" }, { title: "支出", type: "money", unit: "円", total: "sum" }];
    expect(drawn(over(ja, "スーパー"), ask("日付", "支出"))).toMatchObject({ labels: ["2025年12月", "2026年1月"], note: "按月合计，共 3 行" });
    const en = [{ title: "Date", type: "date" }, { title: "Item", type: "text" }, { title: "Spent", type: "money", unit: "USD", total: "sum" }];
    expect(drawn(over(en, "food", "Spending"), ask("Date", "Spent"))).toMatchObject({ labels: ["Dec 2025", "Jan 2026"], series: [{ title: "Spent (USD)" }], note: "按月合计，共 3 行" });
  });

  it("asks for a date column, for `month` alone, and for a column that may be added", () => {
    expect(draw([sheet([KIND, SPENT], [["9月", "1"]])], { kind: "bar", labels: "类别", values: ["支出"], by: "month" })).toEqual({ chart: null, said: { drawn: null, why: 'by 写 "month" 时 labels 要是日期列（type 是 date），「类别」不是，图没有画。' } });
    expect(draw(EXPENSES, { kind: "bar", labels: "日期", values: ["支出"], by: "week" }).said.why).toBe(CHART_BY);
    const weights = [sheet([DATE, { title: "体重", type: "number", unit: "kg" }, SPENT], [["2026-09-01", "60.5", "1"], ["2026-09-02", "60.1", "2"]])];
    // What to do about it can be done: the table with `total`, in the place of this one; or no months.
    expect(draw(weights, { kind: "line", labels: "日期", values: ["体重"], by: "month" }).said.why).toBe(
      '「体重（kg）」没有写 total，同一个月的几行不能合在一起，图没有画。这些数能合在一起，就在这一列写 total（要加起来写 "sum"，要平均写 "avg"），sheets 里只写要改的列、不写 rows，和 chart 一起再发一次，from 写这个文件的编号。不能合在一起，就去掉 by，一行一行画。',
    );
    expect(draw(weights, { kind: "line", labels: "日期", values: ["体重"] }).chart!.kind).toBe("line");
    const both = draw(weights, { kind: "bar", labels: "日期", values: ["体重", "支出"], by: "month" });
    expect(both.chart!.series.map((s) => s.title)).toEqual(["支出（元）"]);
    expect(both.said.why).toBe("「体重（kg）」没有写 total，同一个月的几行不能合在一起，没有画这一列。");
  });
});

describe("titles are matched, never guessed", () => {
  it("takes a title written with its unit, another width or case; the plain title wins over the one with a unit", () => {
    const table = [sheet([{ title: "Name", type: "text" }, { title: "ＡＢＣ　x", type: "number" }, SPENT], [["a", "1", "2"]])];
    expect(drawn(table, { kind: "bar", labels: "name", values: ["abc x", "支出(元)"] }).series.map((s) => s.values)).toEqual([["1"], ["2"]]);
    const twins = [sheet([KIND, SPENT, { title: "支出(元)", type: "number" }], [["a", "1", "2"]])];
    expect(drawn(twins, { kind: "bar", labels: "类别", values: ["支出（元）"] }).series[0]!.values).toEqual(["2"]);
  });

  it("no match: no chart, and the sentence names what did not match and the titles there are", () => {
    expect(draw(EXPENSES, { kind: "bar", labels: "月份", values: ["费用"] })).toEqual({ chart: null, said: { drawn: null, why: "没有对上「月份」「费用」这几列，图没有画。有的列：日期、项目、支出。" } });
  });

  it("a text column as values: no chart, and which columns hold numbers", () => {
    expect(draw(EXPENSES, { kind: "bar", labels: "日期", values: ["支出", "项目"] }).said).toEqual({ drawn: null, why: "「项目」不是数字列，图没有画。数字列有：支出。" });
    expect(draw([sheet([KIND], [["a"]])], { kind: "bar", labels: "类别", values: ["类别"] }).said.why).toBe("「类别」不是数字列，图没有画。这张表没有数字列：要画的数，那一列的 type 写成 number 或 money，sheets 里只写要改的列、不写 rows，和 chart 一起再发一次，from 写这个文件的编号。");
  });

  it("across sheets: the one sheet that has them all; two such sheets, or titles spread over two, are no chart", () => {
    const a = sheet([KIND, SPENT], [["饭", "1"]], "一月");
    const b = sheet([KIND, SPENT], [["饭", "2"]], "二月");
    const c = sheet([KIND, { title: "预算", type: "money", unit: "元" }], [["饭", "9"]], "预算");
    expect(drawn([a, c], { kind: "bar", labels: "类别", values: ["预算"] }).series[0]!.values).toEqual(["9"]);
    expect(draw([a, b], { kind: "bar", labels: "类别", values: ["支出"] }).said.why).toBe("「类别」「支出」在「一月」「二月」几张表里都有，不知道画哪一张，图没有画。要画的那张，列名改得和别的表不一样，把改好的 sheets 和 chart 一起再发一次，from 写这个文件的编号。");
    expect(draw([a, c], { kind: "bar", labels: "类别", values: ["支出", "预算"] }).said.why).toBe("「类别」「支出」「预算」不在同一张表里，图没有画。有的列：「一月」表 类别、支出；「预算」表 类别、预算。要画在一起，就把它们放进同一张表，把改好的 sheets 和 chart 一起再发一次，from 写这个文件的编号。");
  });

  it("a chart that is not written whole is said to be so; nothing it holds can throw", () => {
    for (const asked of [null, "bar", [], {}, { kind: "radar", labels: "类别", values: ["支出"] }, { kind: "bar", labels: 3, values: ["支出"] }, { kind: "bar", labels: "类别", values: [] }, { kind: "bar", labels: "类别", values: [1] }, { kind: "bar", labels: "类别" }]) {
      expect(draw([sheet([KIND, SPENT], [["饭", "1"]])], asked), JSON.stringify(asked)).toEqual({ chart: null, said: { drawn: null, why: CHART_SHAPE } });
    }
    // One title alone is a list of one.
    expect(drawn([sheet([KIND, SPENT], [["饭", "1"]])], { kind: "bar", labels: "类别", values: "支出" }).labels).toEqual(["饭"]);
  });
});

describe("adding up", () => {
  const rows = [["吃饭", "10.10", "20"], ["交通", "3", "50"], ["吃饭", "0.20", "25"], [" 吃 饭", "7", "1"]];
  it("rows with one name are added, or averaged, the way the column's own total says", () => {
    const out = drawn([sheet([KIND, SPENT, { title: "满意", type: "percent", total: "avg" }], rows)], { kind: "bar", labels: "类别", values: ["支出", "满意"] });
    // (A name is one with another whatever the white space in it: `nameKey`.)
    expect(out.labels).toEqual(["吃饭", "交通"]);
    expect(out.series.map((s) => s.values)).toEqual([["17.30", "3.00"], ["15.33%", "50.00%"]]);
    expect(out.note).toBe("按「类别」：支出（元）合计，满意平均，共 4 行");
  });

  it("the number of rows it says is of those that went into it: one without a number in any column drawn is not counted", () => {
    const bill = [["2026-09-01", "饭", "10", null], ["2026-09-02", "饭", null, "3"], ["2026-10-01", "车", "5", null], ["2026-10-02", "车", null, null], [null, "饭", "7", null]];
    const of = (values: string[], asked: object) => drawn([sheet([DATE, KIND, SPENT, { title: "次数", type: "number", total: "sum" }], bill)], { kind: "bar", values, ...asked }).note;
    expect(of(["支出"], { labels: "类别" })).toBe("按「类别」合计，共 3 行");
    expect(of(["支出", "次数"], { labels: "类别" })).toBe("按「类别」合计，共 4 行");
    // A line leaves out the row without its day as well.
    expect(of(["支出"], { labels: "日期", by: "month", kind: "line" })).toBe("按月合计，共 2 行");
  });

  it("a column nobody said may be added is never added: its rows are drawn one by one, and the model is told", () => {
    const out = draw([sheet([KIND, { title: "单价", type: "money", unit: "元" }], [["梨", "4"], ["苹果", "9"], ["梨", "5"]])], { kind: "bar", labels: "类别", values: ["单价"] });
    expect(out.chart).toEqual({ kind: "bar", names: "类别", labels: ["梨", "苹果", "梨"], series: [{ title: "单价（元）", unit: "元", values: ["4", "9", "5"], exact: [4, 9, 5] }] });
    expect(out.said.why).toBe("「单价（元）」没有写 total，名字相同的行没有合在一起，是一行一行画的。");
  });

  it("against whole cents, for random tables: every month's sum, the total, the share and the largest twelve are exact", () => {
    let seed = 20261223;
    const next = (n: number): number => {
      seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
      return seed % n;
    };
    const money = (cents: number): string => {
      const s = String(Math.abs(cents)).padStart(3, "0");
      return `${cents < 0 ? "-" : ""}${s.slice(0, -2).replace(/\B(?=(\d{3})+$)/g, ",")}.${s.slice(-2)}`;
    };
    for (let round = 0; round < 40; round++) {
      const byMonth = new Map<string, number>();
      const byShop = new Map<string, number>();
      const data = Array.from({ length: 20 + next(200) }, (_, i) => {
        const month = 1 + next(12);
        // (One value has cents: the column then shows two decimals, as the file does.)
        const cents = i === 0 ? 101 : 1 + next(9_000_000);
        const shop = `店${String.fromCharCode(0x4e00 + next(30))}`;
        byMonth.set(`${month}月`, (byMonth.get(`${month}月`) ?? 0) + cents);
        byShop.set(shop, (byShop.get(shop) ?? 0) + cents);
        return [`2026-${String(month).padStart(2, "0")}-${String(1 + next(28)).padStart(2, "0")}`, shop, `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, "0")}`];
      });
      const table = [sheet([DATE, { title: "店", type: "text" }, SPENT], data)];
      const all = [...byMonth.values()].reduce((a, b) => a + b, 0);
      const months = drawn(table, { kind: "line", labels: "日期", values: ["支出"], by: "month" });
      expect(Object.fromEntries(months.labels.map((l, i) => [l, months.series[0]!.values[i]]))).toEqual(Object.fromEntries([...byMonth].map(([m, c]) => [m, money(c)])));
      expect(months.series[0]!.total ?? money(all)).toBe(money(all));
      const shops = drawn(table, { kind: "pie", labels: "店", values: ["支出"] });
      const largest = [...byShop.values()].sort((a, b) => b - a);
      const kept = largest.slice(0, largest.length > CHART_NAMES + 1 ? CHART_NAMES : largest.length);
      const others = largest.slice(kept.length);
      const amounts = [...kept, ...(others.length > 0 ? [others.reduce((a, b) => a + b, 0)] : [])];
      expect(shops.series[0]!.values).toEqual(amounts.map(money));
      expect(shops.series[0]!.exact).toEqual(amounts.map((cents) => cents / 100));
      // (Half to even, in whole numbers: a thousandth of the whole is the unit.)
      const share = (cents: number): string => {
        const [q, r] = [(BigInt(cents) * 1000n) / BigInt(all), ((BigInt(cents) * 1000n) % BigInt(all)) * 2n];
        const units = q + (r > BigInt(all) || (r === BigInt(all) && q % 2n === 1n) ? 1n : 0n);
        return units === 0n ? "<0.1%" : `${units / 10n}.${units % 10n}%`;
      };
      expect(shops.series[0]!.shares).toEqual(amounts.map(share));
      expect(shops.labels.at(-1)).toBe(others.length > 0 ? `其余 ${others.length} 项` : shops.labels.at(-1));
    }
  });
});

describe("the order of names, and more of them than a chat shows", () => {
  const many = (n: number, column: unknown = SPENT) => [sheet([KIND, column, { title: "次数", type: "number" }], Array.from({ length: n }, (_, i) => [`名${i + 1}`, String((i * 7) % n), String(i)]))];
  it("twelve bars keep the table's order; a share of them goes from large to small", () => {
    expect(drawn(many(12), { kind: "bar", labels: "类别", values: ["支出"] }).labels[1]).toBe("名2");
    const share = drawn(many(12), { kind: "pie", labels: "类别", values: ["支出"] });
    expect(share.series[0]!.values).toEqual(["11", "10", "9", "8", "7", "6", "5", "4", "3", "2", "1", "0"]);
  });

  it("of 200 the twelve largest by the first column, then one row with the sum of the rest, or where to find it", () => {
    const out = draw(many(200), { kind: "bar", labels: "类别", values: ["支出", "次数"] });
    expect(out.chart!.labels).toHaveLength(13);
    expect(out.chart!.labels.at(-1)).toBe("其余 188 项");
    expect(out.chart!.rest).toBe(true);
    const [spent, times] = out.chart!.series;
    expect(spent!.values).toEqual(["199", "198", "197", "196", "195", "194", "193", "192", "191", "190", "189", "188", String((187 * 188) / 2).replace(/\B(?=(\d{3})+$)/g, ",")]);
    expect(spent!.total).toBe("19,900");
    // One order for both columns: the second has the numbers of the same names, and is not added.
    expect(times!.values.at(-1)).toBe("在表格里");
    expect(times!.values[0]).toBe(String(Array.from({ length: 200 }, (_, i) => (i * 7) % 200).indexOf(199)));
    // The lowest of all is among the rest, and is told all the same.
    expect(told(out)).toMatchObject({ highest: expect.stringContaining(" 199"), lowest: "名1 0", total: "19,900" });
    // The rest of a column that is not added has a place to look, and nothing to draw.
    expect([spent!.exact.at(-1), times!.exact.at(-1)]).toEqual([(187 * 188) / 2, null]);
  });

  it("the thirteenth name is shown by itself: 「其余」 stands for two at least", () => {
    const asked = { kind: "bar", labels: "类别", values: ["支出"] };
    const thirteen = draw(many(13), asked);
    expect(thirteen.chart!.labels).toEqual(Array.from({ length: 13 }, (_, i) => `名${i + 1}`));
    expect(thirteen.chart).not.toHaveProperty("rest");
    expect(told(thirteen).values).toHaveLength(13);
    expect(told(thirteen)).not.toHaveProperty("points");
    expect(drawn(many(13), { ...asked, kind: "pie" }).labels).toHaveLength(13);
    expect(drawn(many(14), asked).labels.at(-1)).toBe("其余 2 项");
  });

  it("the highest and the lowest the model is told are those of every name, drawn by itself or not", () => {
    // Thirty shops; the one with the smallest revenue has by far the largest cost.
    const shops = Array.from({ length: 30 }, (_, i) => [`店${i + 1}`, String(1000 - i), i === 29 ? "10000" : String(i + 1)]);
    const out = draw([sheet([{ title: "店", type: "text" }, { title: "收入", type: "money", total: "sum" }, { title: "成本", type: "money", total: "sum" }], shops)], { kind: "bar", labels: "店", values: ["收入", "成本"] });
    expect(out.chart!.labels).not.toContain("店30");
    expect(out.said.numbers!.map((n) => [n.highest, n.lowest])).toEqual([["店1 1,000", "店30 971"], ["店30 10,000", "店1 1"]]);
  });

  it("the largest are the largest whatever their sign: spending written as negative numbers", () => {
    const out = drawn([sheet([KIND, SPENT], Array.from({ length: 14 }, (_, i) => [`名${i}`, String(-(i + 1))]))], { kind: "bar", labels: "类别", values: ["支出"] });
    expect(out.series[0]!.values.slice(0, 2)).toEqual(["-14", "-13"]);
    expect(out.series[0]!.values.at(-1)).toBe("-3");
  });

  it("names that are times keep the order of time, typed as text or not", () => {
    const text = [sheet([{ title: "月份", type: "text" }, SPENT], Array.from({ length: 14 }, (_, i) => [`${2025 + Math.floor(i / 12)}年${(i % 12) + 1}月`, String(((i * 5) % 14) + 1)]))];
    const out = drawn(text, { kind: "bar", labels: "月份", values: ["支出"] });
    expect(out.labels.slice(0, 3)).toEqual(["2025年2月", "2025年3月", "2025年5月"]);
    expect(out.labels.at(-1)).toBe("其余 2 项");
    const share = drawn([sheet([{ title: "季度", type: "text" }, SPENT], [["Q1", "1"], ["Q2", "9"], ["Q3", "3"]])], { kind: "pie", labels: "季度", values: ["支出"] });
    expect(share.labels).toEqual(["Q1", "Q2", "Q3"]);
    for (const names of [["周一", "周二"], ["Mon", "Tuesday"], ["2024", "2025"], ["第1周", "第2周"], ["January", "Feb"], ["1/3", "2/3"], ["火曜日", "水曜日"]]) {
      expect(drawn([sheet([KIND, SPENT], names.map((n, i) => [n, String(i + 1)]))], { kind: "pie", labels: "类别", values: ["支出"] }).labels, names.join()).toEqual(names);
    }
    // Names that only begin like a time are names.
    expect(drawn([sheet([KIND, SPENT], [["Marketing", "1"], ["Decor", "2"]])], { kind: "pie", labels: "类别", values: ["支出"] }).labels).toEqual(["Decor", "Marketing"]);
  });
});

describe("a share", () => {
  const share = (column: unknown, rows: unknown[][]) => draw([sheet([KIND, column], rows)], { kind: "pie", labels: "类别", values: [(column as { title: string }).title] });
  it("is of the whole, with its amount, its percent and the total", () => {
    const out = share(SPENT, [["饭", "1000"], ["车", "2000"], ["房", "4000"], ["糖", "1"], ["空", null]]);
    expect(out.chart).toEqual({ kind: "pie", names: "类别", labels: ["房", "车", "饭", "糖", "空"], series: [{ title: "支出（元）", unit: "元", values: ["4,000", "2,000", "1,000", "1", ""], exact: [4000, 2000, 1000, 1, null], shares: ["57.1%", "28.6%", "14.3%", "<0.1%", ""], total: "7,001" }] });
    expect(told(out)).toEqual({ title: "支出（元）", values: ["房 4,000（57.1%）", "车 2,000（28.6%）", "饭 1,000（14.3%）", "糖 1（<0.1%）", "空 —"], highest: "房 4,000（57.1%）", lowest: "糖 1（<0.1%）", total: "7,001" });
  });

  it("is drawn from the numbers before they are rounded: 1.49 and 1.51 are half each, whatever they are printed as", () => {
    const rounded = [sheet([KIND, { title: "单价", type: "number" }, { title: "含税", type: "number", decimals: 0, calc: "[单价]*1.02", total: "sum" }], [["甲", "1.46", null], ["乙", "1.48", null]])];
    const [series] = drawn(rounded, { kind: "pie", labels: "类别", values: ["含税"] }).series;
    expect(series).toMatchObject({ values: ["2", "1"], exact: [1.5096, 1.4892], shares: ["50.3%", "49.7%"] });
    // An average that never ends is sent as near as an eye can tell.
    const thirds = drawn([sheet([KIND, { title: "满意", type: "percent", decimals: 0, total: "avg" }], [["一", "33"], ["一", "33"], ["一", "34"], ["二", "33"]])], { kind: "bar", labels: "类别", values: ["满意"] });
    expect(thirds.series[0]).toMatchObject({ values: ["33%", "33%"], exact: [33.33, 33] });
  });

  it("of what may not be added, of negative numbers or of nothing: bars, and why", () => {
    const why = (o: ChartOutcome) => [o.chart!.kind, o.said.why];
    expect(why(share({ title: "单价", type: "money" }, [["饭", "1"], ["车", "2"]]))).toEqual(["bar", '「单价」不能相加（没有写 total: "sum"，百分比加起来也不是 100），算不了占比，画成了条形图。']);
    expect(why(share(SPENT, [["饭", "5"], ["车", "-2"]]))).toEqual(["bar", "「支出（元）」有负数，算不了占比，画成了条形图。"]);
    expect(why(share(SPENT, [["饭", "0"], ["车", "0"]]))).toEqual(["bar", "「支出（元）」全是 0，算不了占比，画成了条形图。"]);
  });

  it("percents that come to exactly 100 are parts of a whole already; others are not", () => {
    const parts = { title: "占比", type: "percent" };
    expect(share(parts, [["房租", "40"], ["饭", "35.5"], ["车", "24.5"]]).chart).toEqual({ kind: "pie", names: "类别", labels: ["房租", "饭", "车"], series: [{ title: "占比", unit: "%", values: ["40.0%", "35.5%", "24.5%"], exact: [40, 35.5, 24.5] }] });
    expect(share(parts, [["一班", "40"], ["二班", "61"]]).chart!.kind).toBe("bar");
  });
});

describe("a line", () => {
  const curve = (n: number, total = false) => [sheet([DATE, { title: "体重", type: "number", unit: "kg", ...(total ? { total: "sum" } : {}) }], Array.from({ length: n }, (_, i) => [new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10), String(60 + ((i * 3) % 10) / 10)]))];
  it("goes over dates in their order and keeps each day, with a gap where a cell is empty", () => {
    const out = drawn([sheet([DATE, { title: "体重", type: "number", unit: "kg" }], [["2026-03-09", "60"], ["2026-03-01", "61.5"], ["2026-03-02", null]])], { kind: "line", labels: "日期", values: ["体重"] });
    expect(out).toEqual({ kind: "line", names: "日期", labels: ["2026-03-01", "2026-03-02", "2026-03-09"], series: [{ title: "体重（kg）", unit: "kg", values: ["61.5", "", "60.0"], exact: [61.5, null, 60] }] });
  });

  it("without a single point it is no chart: the rows that have a date have no number", () => {
    const rows = [["2026-03-01", null, "1"], ["2026-03-02", null, "2"], [null, "123", "3"]];
    const sheets = [sheet([DATE, { title: "体重", type: "number", unit: "kg" }, SPENT], rows)];
    expect(draw(sheets, { kind: "line", labels: "日期", values: ["体重"] })).toEqual({ chart: null, said: { drawn: null, why: "「体重（kg）」在有日期的行里一个数都没有，图没有画。换一列有数的。" } });
    expect(draw(sheets, { kind: "line", labels: "日期", values: ["支出", "体重"] }).chart).toBeNull();
    expect(drawn(sheets, { kind: "bar", labels: "日期", values: ["体重"] }).labels.at(-1)).toBe("（空）");
  });

  it("the model is told the first and the latest eleven of a long one, with the highest and the lowest", () => {
    const out = draw(curve(200), { kind: "line", labels: "日期", values: ["体重"] });
    expect(out.chart!.labels).toHaveLength(200);
    expect(told(out).points).toBe(200);
    expect(told(out).values).toHaveLength(12);
    expect(told(out).values[0]).toBe("2025-01-01 60.0");
    expect(told(out).values.at(-1)).toMatch(/^2025-07-19 /);
    expect(told(out)).toMatchObject({ highest: "2025-01-04 60.9", lowest: "2025-01-01 60.0" });
    expect(JSON.stringify(out.said).length).toBeLessThan(700);
  });

  it("over a year of days it is not drawn: by month where it may be added, a part of it where not", () => {
    expect(drawn(curve(CHART_POINTS), { kind: "line", labels: "日期", values: ["体重"] }).labels).toHaveLength(CHART_POINTS);
    expect(draw(curve(400), { kind: "line", labels: "日期", values: ["体重"] }).said.why).toBe("一共 400 个点，一条线最多画 366 个，图没有画。要画其中一段，就在 sheets 里只写那一段，把改好的 sheets 和 chart 一起再发一次，from 写这个文件的编号。");
    expect(draw(curve(400, true), { kind: "line", labels: "日期", values: ["体重"] }).said.why).toBe('一共 400 个点，一条线最多画 366 个，图没有画。写 by: "month" 就按月合在一起画。');
    expect(drawn(curve(400, true), { kind: "line", labels: "日期", values: ["体重"], by: "month" }).labels).toHaveLength(14);
  });

  it("one point is one bar; rows without a date are not on it, and then no total is said", () => {
    expect(draw([sheet([DATE, SPENT], [["2026-01-01", "3"]])], { kind: "line", labels: "日期", values: ["支出"] })).toMatchObject({ chart: { kind: "bar" }, said: { why: "只有一个点，画成了条形图。" } });
    const out = draw([sheet([DATE, SPENT], [["2026-01-01", "3"], [null, "5"], ["2026-01-02", "4"]])], { kind: "line", labels: "日期", values: ["支出"] });
    expect(out.chart!.labels).toEqual(["2026-01-01", "2026-01-02"]);
    expect(out.chart!.series[0]).not.toHaveProperty("total");
    expect(out.said.why).toBe("有 1 行没有日期，没有画在线上。");
    // As bars they have a row of their own.
    expect(drawn([sheet([DATE, SPENT], [["2026-01-01", "3"], [null, "5"]])], { kind: "bar", labels: "日期", values: ["支出"] }).labels).toEqual(["2026-01-01", "（空）"]);
  });
});

describe("what a later reply reads", () => {
  it("the same short summary, also of a table too long to be repeated: twelve values a column, whatever the table's length", () => {
    const rows = Array.from({ length: 1000 }, (_, i) => [`2026-${String((i % 12) + 1).padStart(2, "0")}-${String((i % 28) + 1).padStart(2, "0")}`, `第${i}笔`, "12.50"]);
    const sheets = [sheet([DATE, { title: "项目", type: "text" }, SPENT], rows)];
    const { said } = draw(sheets, { kind: "bar", labels: "日期", values: ["支出"], by: "month" });
    const fact = tableFact({ ...tableOf(sheets), chart: said });
    expect(fact).toMatchObject({ outline: [{ rows: 1000 }], chart: said, note: expect.stringContaining("只写 name、from 和 chart") });
    expect(fact).not.toHaveProperty("sheets");
    expect(told({ chart: null, said }).values).toHaveLength(12);
    expect(JSON.stringify(fact).length).toBeLessThan(1000);
    // A table nobody drew is recorded as it always was.
    expect(tableFact(tableOf(sheets))).toEqual({ outline: [{ name: "表", columns: ["日期", "项目", "支出"], rows: 1000 }], note: "表的内容在文件里，要改先用 read_file 读它" });
  });

  it("four number columns are drawn at most, and the model is told which", () => {
    const five = ["甲", "乙", "丙", "丁", "戊"];
    const out = draw([sheet([KIND, ...five.map((title) => ({ title, type: "number" }))], [["a", 1, 2, 3, 4, 5].map((v, i) => (i === 0 ? v : String(v)))])], { kind: "bar", labels: "类别", values: five });
    expect(out.chart!.series.map((s) => s.title)).toEqual(five.slice(0, CHART_COLUMNS));
    expect(out.said.why).toBe("一张图最多画 4 列数，只画了「甲」「乙」「丙」「丁」。");
  });
});

describe("a stored table, drawn again", () => {
  const nobody = async (): Promise<MakeReply> => ({ kind: "table", names: {}, read: {} });
  const job = (work: object): MakeJob => ({ kind: "xlsx", sheets: null, earlier: null, name: "表.xlsx", maxBytes: 50_000_000, mark: null, notes: [], ...work }) as MakeJob;
  const again = async (sheets: unknown, chart: unknown) => {
    const start = performance.now();
    const first = await make(job({ sheets, written: JSON.stringify({ sheets }) }), nobody);
    if (!first.ok) throw new Error(JSON.stringify(first));
    const then = performance.now();
    const second = await make(job({ again: JSON.parse(JSON.stringify(first.made)), chart }), nobody);
    return { first, second, took: { first: then - start, second: performance.now() - then } };
  };

  it("keeps the decimals we gave it, also where they are more than a model may state", async () => {
    // (A division has as many as what it divides: seven here, where a model may state six.)
    const { first, second } = await again([sheet([KIND, { title: "量", type: "number" }, { title: "一半", type: "number", calc: "[量]/2" }], [["甲", "0.1234568", null], ["乙", "0.2", null]])], { kind: "bar", labels: "类别", values: ["一半"] });
    expect(first).toMatchObject({ made: { sheets: [{ columns: [{}, {}, { decimals: 7 }] }] } });
    expect(second).toMatchObject({ ok: true, made: { sheets: (first as { made: Table }).made.sheets }, preview: { chart: { series: [{ values: ["0.0617284", "0.1000000"] }] } } });
  });

  it("3,200 rows of four percent columns, averaged by name, take no longer than the table itself did", async () => {
    const percent = (title: string) => ({ title, type: "percent", total: "avg" });
    const rows = Array.from({ length: 3200 }, (_, r) => [`名${r % 1600}`, ...[1, 2, 3, 4].map((c) => `${(r * c) % 97}.${(r + c) % 10}`)]);
    const { second, took } = await again([sheet([KIND, percent("甲"), percent("乙"), percent("丙"), percent("丁")], rows)], { kind: "bar", labels: "类别", values: ["甲", "乙", "丙", "丁"] });
    expect(second).toMatchObject({ ok: true, preview: { chart: { note: "按「类别」平均，共 3200 行" } } });
    // (About a second of work; measured against the table's own, for a busy machine makes both wait.)
    expect(took.second).toBeLessThan(3 * took.first);
  }, 60_000);
});

describe("what the guard is given", () => {
  it("every string shown and told, and each row, column and the whole as they are read", () => {
    const seen = chartSeen(draw(EXPENSES, { kind: "pie", labels: "日期", values: ["支出"], by: "month" }));
    for (const text of ["支出（元）", "9月", "399.30", "15.5%", "2,569.00", "按月合计，共 5 行", "10月 399.30 15.5%", "69.70 399.30 2,100.00", "2.7% 15.5% 81.7%"]) expect(seen, text).toContain(text);
    expect(seen.some((t) => t.includes("81.7% 2,569.00 按月合计，共 5 行"))).toBe(true);
    // A chart that is not drawn still tells the model something.
    expect(chartSeen(draw(EXPENSES, { kind: "bar", labels: "x", values: ["支出"] }))).toEqual([expect.stringContaining("有的列：日期、项目、支出。")]);
  });

  it("a stored chart that is not one of these is not read as one", () => {
    const good = drawn(EXPENSES, { kind: "bar", labels: "日期", values: ["支出"], by: "month" });
    expect(isChart(good)).toBe(true);
    for (const bad of [null, {}, { ...good, kind: "radar" }, { ...good, labels: [1] }, { ...good, labels: [] }, { ...good, series: [] }, { ...good, series: [{ title: "x", values: ["1"] }] }, { ...good, series: [{ ...good.series[0]!, exact: [1] }] }, { ...good, series: [{ ...good.series[0]!, exact: ["1", "2", "3"] }] }, { ...good, at: ["2026-01-01"] }, { ...good, note: 3 }]) expect(isChart(bad), JSON.stringify(bad)).toBe(false);
  });
});
