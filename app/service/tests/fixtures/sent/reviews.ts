import { book, type Sample } from "./book.ts";

/**
 * The sheets two reviews of the first round brought (design 2026-12-24), as they were invented there: each gave a wrong figure, most of them
 * without a word. `right`: read right by itself. `told`: the rows are the model's to choose, so what is drawn first is told for what it
 * is, and the same sheet asked for with `only` or `without` is right.
 */
const bar = (labels: string, values: string[], more: Record<string, unknown> = {}) => ({ kind: "bar", labels, values, ...more });
const monthly = (labels: string, ...values: string[]) => bar(labels, values, { by: "month" });
const calc = (title: string, by: string, more: Record<string, unknown> = {}) => [{ columns: [{ title, type: "number", calc: by, ...more }] }];

const DAY = "日期,项目,金额\n2026-08-03,买菜,100\n2026-08-20,房租,2000\n2026-08-31,本月合计,2100\n2026-09-04,买菜,300\n2026-09-30,本月合计,300\n";
const BOTH = "日期,类型,金额\n2026-08-01,收入,9000\n2026-08-05,支出,2000\n2026-08-20,支出,1000\n2026-09-02,支出,400\n";
const BUDGET = "日期,项目,金额\n2026-08-03,买菜,100\n2026-09-04,买菜,2000\n,合计,2100\n,预算,5000\n,剩余,2900\n";
const PUPILS = "姓名,语文\n小川,88\n阿离,95\n团子,60\n";

const SIGNED = "Date,Amount\n2026-09-01,8000\n2026-09-05,-3000\n2026-10-01,8000\n2026-10-05,-2500\n";

export const RIGHT: Sample[] = [
  {
    name: "A1: two tables side by side: the names are of the table the prices are in",
    file: "Item,Cost,,Item,Price\nPencil,2,,Hat,15\nBook,4,,Coat,25\n",
    chart: bar("Item", ["Price"]),
    drawn: { labels: ["Hat", "Coat"], values: [["15", "25"]] },
    columns: ["Item", "Price"],
  },
  {
    name: "A2: 收入(实际) is a column of its own, and 收入(预算) stays",
    file: "地区,收入(预算),数量,单价\n北,50,2,10\n南,80,3,8\n",
    sheets: calc("收入(实际)", "[数量]*[单价]"),
    columns: ["地区", "收入(预算)", "数量", "单价", "收入(实际)"],
    cells: { 0: ["北", 50, 2, 10, 20], 1: ["南", 80, 3, 8, 24] },
  },
  {
    name: "A3: 小計 beside its date, in the second column",
    file: "日付,費目,金額\n2026-02-01,朝食,20\n2026-02-01,昼食,30\n2026-02-01,小計,50\n2026-02-02,朝食,10\n2026-02-02,昼食,15\n2026-02-02,小計,25\n",
    chart: monthly("日付", "金額"),
    drawn: { labels: ["2月"], values: [["75"]] },
    says: ["第 4、7 行是合计"],
  },
  {
    name: "A4: yuan and yen, and ¥ beside both: never one sum",
    file: "类别,金额\n餐饮,¥500\n餐饮,200元\n餐饮,1000円\n餐饮,40元\n",
    chart: bar("类别", ["金额"]),
    drawn: { labels: ["餐饮"], values: [["240"]] },
    says: ["有 2 格不是元的数"],
  },
  {
    name: "A5: a sum under one column says nothing of the average under the next",
    file: book({ name: "s", rows: [["日期", "项目", "支出", "气温"], [{ day: "2026-01-01" }, "餐饮", 120, 8], [{ day: "2026-01-02" }, "交通", 40, 12], [{ day: "2026-02-01" }, "零食", 30, 10], ["合计", null, { f: "SUM(C2:C4)", v: 190 }, { f: "AVERAGE(D2:D4)", v: 10 }]] }),
    chart: monthly("日期", "支出"),
    drawn: { labels: ["1月", "2月"], values: [["160", "30"]] },
    totals: { 支出: 190, 气温: 10 },
  },
  {
    name: "A6: percents below zero shown in brackets",
    file: book({ name: "s", rows: [["店", "同比"], ["甲", { n: -0.12, as: "0%;(0%)" }], ["乙", { n: -0.2, as: "0%;(0%)" }]] }),
    chart: bar("店", ["同比"]),
    drawn: { labels: ["甲", "乙"], values: [["-12%", "-20%"]] },
  },
  {
    name: "A7: a merged amount with its unit counts once",
    file: book({ name: "s", merges: ["C2:C3"], rows: [["日期", "商品", "数量"], [{ day: "2026-01-01" }, "饼干", "45 kg"], [null, "果汁", null], [{ day: "2026-02-03" }, "面包", "8 kg"]] }),
    chart: monthly("日期", "数量"),
    drawn: { labels: ["1月", "2月"], values: [["45", "8"]] },
  },
  ...(["", undefined, 30] as const).map(
    (saved): Sample => ({
      name: `A8: a formula saved with ${saved === "" ? "an empty value" : saved === undefined ? "none" : "its value"}`,
      file: book({ name: "s", rows: [["Item", "Cost", "Paid"], ["Desk", { f: "6*5", ...(saved === undefined ? {} : { v: saved }) }, 9], ["Lamp", 20, 5]] }),
      sheets: calc("Due", "[Cost]-[Paid]"),
      cells: { 0: ["Desk", saved === 30 ? 30 : null, 9, saved === 30 ? 21 : null], 1: ["Lamp", 20, 5, 15] },
      ...(saved === 30 ? { never: ["公式"] } : { says: ["「Cost」有 1 格是公式，文件里没有存算出来的数（第 2 行）"] }),
    }),
  ),
  {
    name: "A9: the last row has its day: it is a row, whatever its numbers add up to",
    file: "日期,材料,人工\n2026-01-01,10,3\n2026-01-02,20,6\n2026-02-01,30,9\n",
    sheets: calc("合计", "[材料]+[人工]"),
    cells: { 0: ["2026-01-01", 10, 3, 13], 1: ["2026-01-02", 20, 6, 26], 2: ["2026-02-01", 30, 9, 39] },
    rows: 3,
  },
  {
    name: "A10: 14/09 says which way round 03/09 is",
    file: "Date,Cost\n14/09,20\n03/09,7\n21/10,11\n",
    chart: monthly("Date", "Cost"),
    drawn: { labels: ["Sep", "Oct"], values: [["27", "11"]] },
    says: ["没有写年份"],
  },
  {
    name: "A10: some days with their year: no month of two years is one, and those without are told",
    file: "日期,金额\n2025-01-05,10\n2026-01-03,20\n1月9日,5\n2026-02-01,7\n",
    chart: monthly("日期", "金额"),
    drawn: { labels: ["2025年1月", "2026年1月", "2026年2月"], values: [["10", "20", "7"]] },
    says: ["第 4 行", "1月9日"],
    never: ["没有写年份"],
  },
  {
    name: "A12: a column on a sheet too large to be written again is refused, with a chart beside it too",
    file: `Category,Price,Count,Note\n${Array.from({ length: 12_501 }, (_, i) => `C${i % 3},${i % 9},2,n`).join("\n")}\n`,
    sheets: calc("Expense", "[Price]*[Count]"),
    chart: bar("Category", ["Price"]),
    refused: ["太大了"],
  },
  {
    name: "quarters whose last is the sum of the others",
    file: "季度,销售额\nQ1,150\nQ2,100\nQ3,250\nQ4,500\n",
    chart: bar("季度", ["销售额"]),
    drawn: { labels: ["Q1", "Q2", "Q3", "Q4"], values: [["150", "100", "250", "500"]] },
    says: ["第 4、5 行（「Q3」「Q4」）的「销售额」正好是上面几行加起来的数"],
  },
  { name: "O1: 本月合计 in the second column", file: DAY, chart: monthly("日期", "金额"), drawn: { labels: ["8月", "9月"], values: [["2100", "300"]] }, says: ["第 4、6 行是合计"] },
  {
    name: "O1: a ledger with 本月合计 and 本年累计 among its entries",
    file: "日期,凭证号,摘要,借方,贷方,余额\n2026-08-05,1,收货款,5000,0,5000\n2026-08-31,,本月合计,5000,0,5000\n2026-08-31,,本年累计,5000,0,5000\n2026-09-02,2,收货款,6000,0,11000\n2026-09-10,3,收货款,2000,0,13000\n2026-09-30,,本月合计,8000,0,13000\n2026-09-30,,本年累计,13000,0,13000\n",
    chart: monthly("日期", "借方"),
    drawn: { labels: ["8月", "9月"], values: [["5000", "8000"]] },
  },
  {
    name: "O1: 小计 under the products, the region beside it",
    file: "地区,产品,销售额\n华东,甲,100\n华东,乙,50\n华东,小计,150\n华南,甲,240\n华南,小计,240\n",
    chart: bar("地区", ["销售额"]),
    drawn: { labels: ["华东", "华南"], values: [["150", "240"]] },
  },
  {
    name: "O1: 合计 beside a year",
    file: "年份,性别,人数\n2024,男,30\n2024,女,20\n2024,合计,50\n2025,男,33\n2025,女,27\n2025,合计,60\n",
    chart: bar("年份", ["人数"]),
    drawn: { labels: ["2024", "2025"], values: [["50", "60"]] },
    rows: 4,
  },
  {
    name: "O1: Total under Item, beside its day",
    file: "Date,Item,Cost\n2026-08-03,Bread,4\n2026-08-20,Rent,900\n2026-08-31,Total,904\n2026-09-04,Bread,5\n2026-09-30,Total,5\n",
    chart: monthly("Date", "Cost"),
    drawn: { labels: ["Aug", "Sep"], values: [["904", "5"]] },
  },
  {
    name: "O1: a sum over a month with one entry",
    file: book({ name: "s", rows: [["日期", "项目", "金额"], [{ day: "2026-08-03" }, "买菜", 100], [{ day: "2026-08-20" }, "房租", 2000], [{ day: "2026-08-31" }, "八月的", { f: "SUM(C2:C3)", v: 2100 }], [{ day: "2026-09-04" }, "买菜", 300], [{ day: "2026-09-30" }, "九月的", { f: "SUM(C5:C5)", v: 300 }]] }),
    chart: monthly("日期", "金额"),
    drawn: { labels: ["8月", "9月"], values: [["2100", "300"]] },
  },
  {
    name: "O1: 日計 and 月計",
    file: "日付,品名,売上\n2026-08-01,パン,300\n2026-08-01,茶,200\n2026-08-01,日計,500\n2026-08-02,パン,250\n2026-08-02,日計,250\n2026-08-02,8月計,750\n",
    chart: monthly("日付", "売上"),
    drawn: { labels: ["8月"], values: [["750"]] },
  },
  {
    name: "O1: 三人合计 among the remarks is no total",
    file: "日期,数量,备注,金额\n2026-08-01,3,三人合计,300\n2026-08-02,1,,45\n",
    chart: monthly("日期", "金额"),
    drawn: { labels: ["8月"], values: [["345"]] },
  },
  { name: "O3: 1.2w beside bare numbers", file: "视频,播放量\n甲,1.2w\n乙,8000\n丙,3.5w\n", chart: bar("视频", ["播放量"]), drawn: { labels: ["甲", "乙", "丙"], values: [["12000", "8000", "35000"]] }, says: ["1.2w 是按 12,000 读的"] },
  { name: "O3: 1.2k beside bare numbers", file: "Post,Views\nA,1.2k\nB,800\nC,3.4k\n", chart: bar("Post", ["Views"]), drawn: { labels: ["A", "B", "C"], values: [["1200", "800", "3400"]] } },
  { name: "O3: dollars and k", file: 'Deal,Value\nA,$12.5k\nB,$900\nC,$1.2k\n', chart: bar("Deal", ["Value"]), drawn: { labels: ["A", "B", "C"], values: [["12,500", "900", "1,200"]] } },
  { name: "O3: $1.2M alone, and 1.2万 beside 8000", file: "Firm,Value\nA,$1.2M\nB,$3M\n", chart: bar("Firm", ["Value"]), drawn: { labels: ["A", "B"], values: [["1,200,000", "3,000,000"]] } },
  { name: "O3: lamps all in W are watts", file: "灯,功率\n客厅,60W\n书房,40W\n", chart: bar("灯", ["功率"]), drawn: { labels: ["客厅", "书房"], values: [["60", "40"]] }, columns: ["灯", "功率"] },
  { name: "O4: 预算 and 剩余 below the total are counted, and named with the total they make wrong", file: BUDGET, chart: monthly("日期", "金额"), drawn: { labels: ["8月", "9月"], values: [["100", "9900"]] }, says: ["「金额」写的是 2,100，一行一行加起来是 10,000", "「预算」「剩余」"] },
  {
    name: "O4: a summary below an empty row",
    file: "日期,项目,收入,支出\n2026-08-03,工资,9000,\n2026-08-20,房租,,3000\n2026-09-03,工资,7900,\n2026-09-20,房租,,3000\n\n,总收入,16900,\n,总支出,,6000\n,结余,10900,\n",
    chart: monthly("日期", "收入"),
    drawn: { labels: ["8月", "9月"], values: [["9000", "7900"]] },
  },
  {
    name: "O5: 平均分, 最高分, 最低分 and 及格率 below the pupils",
    file: `${PUPILS}平均分,81\n最高分,95\n最低分,60\n及格率,100%\n`,
    chart: bar("姓名", ["语文"]),
    drawn: { labels: ["小川", "阿离", "团子"], values: [["88", "95", "60"]] },
  },
  {
    name: "O5: Class average, Highest and Max below the pupils; Std dev is no total's word, and named",
    file: "Name,Score\nAnn,88\nBob,95\nMax,60\nClass average,81\nHighest,95\nMax,95\nStd dev,18.5\n",
    chart: bar("Name", ["Score"]),
    drawn: { labels: ["Ann", "Bob", "Max", "Std dev"], values: [["88.00", "95.00", "60.00", "18.50"]] },
    says: ["第 5、6、7 行是合计或平均", "「Ann」「Bob」「Max」「Std dev」"],
  },
  {
    name: "O5: 平均点 and 最高点",
    file: "名前,国語\n小川,88\n阿部,95\n平均点,91.5\n最高点,95\n",
    chart: bar("名前", ["国語"]),
    drawn: { labels: ["小川", "阿部"], values: [["88.0", "95.0"]] },
  },
  {
    name: "O5: 总支出 with a remark beside it",
    file: "日期,项目,支出,备注\n2026-08-03,房租,3900,\n2026-09-04,买菜,200,\n,总支出,4100,含房租\n",
    chart: monthly("日期", "支出"),
    drawn: { labels: ["8月", "9月"], values: [["3900", "200"]] },
    totals: { 支出: 4100 },
  },
  { name: "O5: Total hours", file: "Day,Hours\n2026-08-03,3\n2026-08-04,5\nTotal hours,8\n", chart: monthly("Day", "Hours"), drawn: { labels: ["Aug"], values: [["8"]] } },
  {
    name: "O5: 总收入 and 总支出 above 结余 are left out as totals, and that is told; the model may want them",
    file: "项目,金额\n总收入,9000\n总支出,7000\n结余,2000\n",
    chart: bar("项目", ["金额"]),
    drawn: { labels: ["结余"], values: [["2000"]] },
    says: ["第 2、3 行是合计或平均（「总收入」「总支出」）"],
  },
  {
    name: "O5: the same, wanted",
    file: "项目,金额\n总收入,9000\n总支出,7000\n结余,2000\n",
    chart: bar("项目", ["金额"]),
    only: { 项目: ["总收入", "总支出", "结余"] },
    drawn: { labels: ["总收入", "总支出", "结余"], values: [["9000", "7000", "2000"]] },
  },
  { name: "O6: 8/3/26 under Chinese titles", file: "日期,金额\n8/3/26,10\n8/9/26,20\n9/2/26,5\n", chart: monthly("日期", "金额"), drawn: { labels: ["8月", "9月"], values: [["30", "5"]] }, says: ["8/3/26 是按 2026-08-03 读的"] },
  { name: "O6: 26/09/03 under Chinese titles", file: "日期,金额\n26/09/03,10\n26/09/17,20\n26/10/02,5\n", chart: monthly("日期", "金额"), drawn: { labels: ["9月", "10月"], values: [["30", "5"]] } },
  {
    name: "O7: days, part numbers and amounts nobody asked about are copied as they stand",
    file: "Date,Part,Version,Paid,Qty,Price\n03/09/2026,10-12-15,1.2.10,\"1,200.50\",2,3\n05/09/2026,11-02-09,1.3.1,$40,1,8\n",
    sheets: calc("Amount", "[Qty]*[Price]"),
    cells: { 0: ["03/09/2026", "10-12-15", "1.2.10", "1,200.50", 2, 3, 6], 1: ["05/09/2026", "11-02-09", "1.3.1", "$40", 1, 8, 8] },
  },
  {
    name: "O9: days shown as months are months, not one midnight",
    file: book({ name: "s", rows: [["月", "金额"], [{ day: "2026-01-01", as: 'm"月"' }, 5], [{ day: "2026-02-01", as: 'm"月"' }, 7], [{ day: "2026-03-01", as: "mmm" }, 9]] }),
    chart: monthly("月", "金额"),
    drawn: { labels: ["1月", "2月", "3月"], values: [["5", "7", "9"]] },
  },
  {
    name: "O9: days shown as months are titles",
    file: book({ name: "s", rows: [["店", { day: "2026-01-01", as: "mmm" }, { day: "2026-02-01", as: "mmm" }], ["甲", 5, 6], ["乙", 7, 8]] }),
    chart: bar("店", ["2026-02-01"]),
    drawn: { labels: ["甲", "乙"], values: [["6", "8"]] },
  },
  { name: "O10: a last pupil with the sum of the others", file: "姓名,金额\n小川,200\n阿离,200\n团子,200\n米粒,600\n", chart: bar("姓名", ["金额"]), drawn: { labels: ["小川", "阿离", "团子", "米粒"], values: [["200", "200", "200", "600"]] } },
  { name: "O10: a last month with the sum of the others", file: "月份,金额\n1月,10\n2月,20\n3月,30\n4月,60\n", chart: bar("月份", ["金额"]), drawn: { labels: ["1月", "2月", "3月", "4月"], values: [["10", "20", "30", "60"]] } },
  { name: "O11: no rows written is no rows", file: "店,一月,二月\n甲,3,4\n乙,5,6\n", sheets: [{ columns: [{ title: "合计", type: "number", calc: "[一月]+[二月]" }], rows: [] }], cells: { 0: ["甲", 3, 4, 7], 1: ["乙", 5, 6, 11] } },
  {
    name: "O12: few cells and very many words: only what the picture is made of is written again",
    file: `日期,说明,金额\n${Array.from({ length: 1_500 }, (_, i) => `2026-0${1 + (i % 9)}-01,${"很长的说明".repeat(300)},2`).join("\n")}\n`,
    chart: monthly("日期", "金额"),
    rows: 9,
    columns: ["日期", "金额"],
    says: ["太大"],
  },
];

export const TOLD: Sample[] = [
  { name: "money in and out in one column, by its sign: added, and told", file: SIGNED, chart: monthly("Date", "Amount"), drawn: { labels: ["Sep", "Oct"], values: [["5000", "5500"]] }, says: ["2 行是正数、2 行是负数", '["负数"]'] },
  { name: "money out alone, by its sign", file: SIGNED, only: { Amount: ["负数"] }, chart: monthly("Date", "Amount"), drawn: { labels: ["Sep", "Oct"], values: [["-3000", "-2500"]] }, says: ["是「负数」的 2 行"], never: ["行是正数"] },
  {
    name: "two months' tables one under the other, each with its header: added, and the second header told",
    file: "九月,\n项目,金额\n房租,3000\n买菜,900\n合计,3900\n,\n十月,\n项目,金额\n房租,3000\n买菜,1100\n合计,4100\n",
    chart: bar("项目", ["金额"]),
    drawn: { labels: ["房租", "买菜"], values: [["6000", "2000"]] },
    says: ["第 7 行是小标题或备注（「十月」）、第 8 行又是一遍列名（「项目」），下面算进去 2 行", "名字相同的行合在一起了"],
  },
  {
    name: "the last row has no name: it is nobody else's, and that it adds up is told",
    file: "地区,销量\n东,11\n西,20\n南,35\n,66\n",
    chart: bar("地区", ["销量"]),
    drawn: { labels: ["东", "西", "南", "（空）"], values: [["11", "20", "35", "66"]] },
    says: ["第 5 行", "正好是上面几行加起来的数"],
  },
  {
    name: "two tables side by side with the same titles and nothing between: the first, and the others are told",
    file: "项目,金额,项目,金额\n工资,100,房租,40\n奖金,20,吃饭,30\n",
    chart: bar("项目", ["金额"]),
    drawn: { labels: ["工资", "奖金"], values: [["100", "20"]] },
    says: ["「金额」对上了 2 列", "「金额 (2)」"],
  },
  {
    name: "8折 is a part of a price, not eight of anything",
    file: "商品,原价,折扣\n甲,200,8折\n乙,100,95折\n",
    sheets: calc("现价", "[原价]*[折扣]"),
    refused: ["[折扣] 不是数字列"],
  },
  {
    name: "O2: income and spending together: what was added is told",
    file: BOTH,
    chart: monthly("日期", "金额"),
    drawn: { labels: ["8月", "9月"], values: [["12000", "400"]] },
    says: ["算在一起的有 4 行：「收入」「支出」「支出」「支出」", "只留要的", "without", '"avg"'],
  },
  { name: "O2: the spending alone", file: BOTH, only: { column: "类型", words: ["支出"] }, chart: monthly("日期", "金额"), drawn: { labels: ["8月", "9月"], values: [["3000", "400"]] }, says: ["「类型」是「支出」的 3 行"] },
  { name: "O2: the same as a column and its words", file: BOTH, only: { 类型: ["支出"] }, chart: monthly("日期", "金额"), drawn: { labels: ["8月", "9月"], values: [["3000", "400"]] } },
  {
    name: "O2: a payment app's export: money taken out and a purchase paid back are none of the spending",
    file: "交易时间,交易类型,商品,收/支,金额(元),当前状态\n2026-09-03 08:15:02,商户消费,车票,支出,¥6.00,支付成功\n2026-09-05 12:01:33,商户消费,午饭,支出,¥22.50,支付成功\n2026-09-08 10:00:00,零钱提现,/,/,¥13900.00,提现已到账\n2026-09-10 19:30:00,商户消费,耳机,支出,¥100.00,已全额退款\n",
    only: { column: "收/支", words: ["支出"] },
    without: ["已全额退款"],
    chart: monthly("交易时间", "金额"),
    drawn: { labels: ["9月"], values: [["28.50"]] },
    says: ["去掉了 1 行（第 5 行）"],
  },
  { name: "O2: 種別", file: "日付,種別,金額\n2026-08-01,収入,9000\n2026-08-05,支出,2000\n", chart: monthly("日付", "金額"), says: ["算在一起的有 2 行：「収入」「支出」"] },
  {
    name: "O2: a word the column does not have: nothing is drawn, and its words are told",
    file: BOTH,
    only: { column: "类型", words: ["花费"] },
    chart: monthly("日期", "金额"),
    refused: ["「类型」里没有「花费」", "支出 3 行、收入 1 行"],
  },
  { name: "the model may want the rows the code would leave out", file: DAY, only: { column: "项目", words: ["本月合计"] }, chart: monthly("日期", "金额"), drawn: { labels: ["8月", "9月"], values: [["2100", "300"]] }, never: ["行是合计"] },
  {
    name: "O8: prices added up: that they were is told, and how to have the average",
    file: "日期,收盘价\n2026-08-03,1000\n2026-08-04,1010\n2026-09-01,990\n",
    chart: monthly("日期", "收盘价"),
    says: ["「收盘价」", "加起来", '"avg"'],
  },
  {
    name: "O8: the average, asked for",
    file: "日期,血糖\n2026-08-03,5\n2026-08-04,6\n2026-09-01,7\n",
    sheets: [{ columns: [{ title: "血糖", type: "number", total: "avg" }] }],
    chart: monthly("日期", "血糖"),
    drawn: { labels: ["8月", "9月"], values: [["5.5", "7.0"]] },
    never: ['"avg"'],
  },
];
