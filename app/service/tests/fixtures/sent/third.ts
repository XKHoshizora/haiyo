import { book, type Sample } from "./book.ts";

/**
 * The sheets two reviews of the second round brought (design 2026-12-24), as they were invented there or like them: in each a cell was filtered,
 * filled down or added up before it was known what its column says. Each is a whole sheet, for the order in which one is read is what went wrong.
 */
const bar = (labels: string, values: string[], more: Record<string, unknown> = {}) => ({ kind: "bar", labels, values, ...more });
const calc = (title: string, by: string, more: Record<string, unknown> = {}) => [{ columns: [{ title, type: "number", calc: by, ...more }] }];

const WAN = "0!.0,";
const TWO_YEARS = "日期,项目,支出\n2025-09-03,买菜,100\n2025-10-03,买菜,40\n2026-09-05,买菜,300\n2026-09-06,打车,20\n";

export const ORDER: Sample[] = [
  {
    name: "shown in 万 under a title that says so: what is shown is the number, with all its digits",
    file: book({ name: "营收", rows: [["门店", "营收（万元）"], ["甲", { n: 12_345_000, as: WAN }], ["乙", { n: 8_001_234, as: WAN }], ["丙", { n: 0, as: WAN }]] }),
    chart: bar("门店", ["营收（万元）"]),
    drawn: { labels: ["甲", "乙", "丙"], values: [["1234.5", "800.1", "0.0"]] },
    cells: { 0: ["甲", 1234.5], 1: ["乙", 800.1234], 2: ["丙", 0] },
  },
  {
    name: "shown in thousands, one of them too small to show: it has the scale of its column",
    file: book({ name: "s", rows: [["Shop", "Sales ($k)"], ["A", { n: 45_600, as: "#,##0," }], ["B", { n: 300, as: "#,##0," }], ["C", { n: 1_200_000, as: "#,##0," }]] }),
    sheets: calc("Twice", "[Sales ($k)]*2"),
    cells: { 0: ["A", 45.6, 91.2], 1: ["B", 0.3, 0.6], 2: ["C", 1200, 2400] },
  },
  {
    name: "a cell that says 万 itself holds what it says, and under a title in 万元 is counted in 万元",
    file: "项目,金额（万元）\n装修,1.2万元\n家具,0.5万元\n灯,5000元\n押金,3\n",
    chart: bar("项目", ["金额"]),
    drawn: { labels: ["装修", "家具", "灯", "押金"], values: [["1.20", "0.50", "0.50", "3.00"]] },
  },
  {
    name: "a row under the titles that says the unit: it is the column's, in the file as well",
    file: "门店,营收,客数\n,（万元）,（人）\n甲,12.5,300\n乙,9,210\n",
    chart: bar("门店", ["营收"]),
    drawn: { labels: ["甲", "乙"], values: [["12.5", "9.0"]] },
    units: { 营收: "万元" },
  },
  {
    name: "单位：万元 above the titles: the money's unit, not the count's, and that is said",
    file: "2026年各店\n,,单位：万元\n门店,营收,客数\n甲,12.5,300\n乙,1.2万元,210\n",
    chart: bar("门店", ["营收", "客数"]),
    drawn: { labels: ["甲", "乙"], values: [["12.5", "1.2"], ["300", "210"]] },
    units: { 营收: "万元", 客数: undefined },
    says: ["表上面写着单位是万元，算作「营收」的单位"],
  },
  {
    name: "words under the titles that are no unit are left out by their row",
    file: "门店,营收,客数\n,含税和运费在内,按票\n甲,12.5,300\n乙,9,210\n",
    chart: bar("门店", ["营收"]),
    drawn: { labels: ["甲", "乙"], values: [["12.5", "9.0"]] },
    says: ["第 2 行是小标题或备注（「含税和运费在内」）"],
  },
  {
    name: "a year beside a month makes one name of the two",
    file: "年,月,支出\n2025,1,100\n2025,2,200\n2026,1,30\n2026,2,40\n",
    chart: bar("月", ["支出"]),
    drawn: { labels: ["2025年1月", "2025年2月", "2026年1月", "2026年2月"], values: [["100", "200", "30", "40"]] },
    says: ["「月」和「年」合成了一个名字，如「2025年1月」"],
  },
  {
    name: "the year written once above its months, or merged over them; and by month when it is asked for",
    file: book({ name: "s", merges: ["A2:A4", "A5:A6"], rows: [["年度", "月份", "支出"], ["2025年", "11月", 5], [null, "11月", 6], [null, "12月", 7], ["2026年", "11月", 8], [null, "12月", 9]] }),
    chart: bar("月份", ["支出"], { by: "month" }),
    drawn: { labels: ["2025年11月", "2025年12月", "2026年11月", "2026年12月"], values: [["11", "7", "8", "9"]] },
  },
  {
    name: "days without their year beside a column of years are days of that year",
    file: "Year,Date,Spent\n2025,Sep 3,10\n2025,Sep 9,20\n2026,Sep 4,5\n",
    chart: bar("Date", ["Spent"], { by: "month" }),
    drawn: { labels: ["Sep 2025", "Sep 2026"], values: [["30", "5"]] },
  },
  {
    name: "one year chosen leaves the months their names, and a month asked for with its year is that one",
    file: "年,月,支出\n2025,1,100\n2025,2,200\n2026,1,30\n2026,2,40\n",
    chart: bar("月", ["支出"]),
    only: { 年: ["2026"] },
    drawn: { labels: ["1", "2"], values: [["30", "40"]] },
  },
  {
    name: "a month with its year, asked for of months whose year stands beside them",
    file: "年,月,项目,支出\n2025,1月,水,100\n2026,1月,电,30\n2026,2月,水,40\n",
    chart: bar("项目", ["支出"]),
    only: { 月: ["2026-01"] },
    drawn: { labels: ["电"], values: [["30"]] },
  },
  {
    name: "a month of two years in one figure: the years are named",
    file: TWO_YEARS,
    chart: bar("项目", ["支出"]),
    only: { 日期: ["9月"] },
    drawn: { labels: ["买菜", "打车"], values: [["400", "20"]] },
    says: ["取到的写法：2025-09-03 1 行、2026-09-05 1 行、2026-09-06 1 行", "日期：2026年 2 行、2025年 1 行"],
  },
  {
    name: "two years added together because nobody said which: the years are named",
    file: TWO_YEARS,
    chart: bar("项目", ["支出"]),
    says: ["日期：2025年 2 行、2026年 2 行"],
  },
  {
    name: "a type that is a number tells rows apart as a word does",
    file: "项目,编码,金额\n甲,1,100\n甲,2,900\n乙,1,30\n乙,1,50\n",
    chart: bar("项目", ["金额"]),
    says: ["编码：1 3 行、2 1 行"],
  },
  {
    name: "columns that say the same in every row are no mixture, and none that differs is left unsaid",
    file: "日期,账本,币种,成员,账户,类型,类别,商家,地点,方式,金额\n9月1日,日常,人民币,我,现金,收入,工资,公司,南,转账,900\n9月1日,日常,人民币,我,现金,支出,餐饮,小馆,北,现付,30\n9月2日,日常,人民币,我,现金,支出,交通,地铁,东,刷卡,5\n",
    chart: bar("日期", ["金额"]),
    drawn: { labels: ["9月1日", "9月2日"], values: [["930", "5"]] },
    says: ["类型：支出 2 行、收入 1 行", "「方式」也不全一样"],
    never: ["日常 3 行", "人民币"],
  },
  {
    name: "`only` and `without` with nothing in them are not there",
    file: "项目,金额\n甲,1\n乙,2\n",
    chart: bar("项目", ["金额"]),
    only: {},
    without: [],
    drawn: { labels: ["甲", "乙"], values: [["1", "2"]] },
    never: ["只用了", "没有一行"],
  },
  {
    name: "the total above the average is the column's",
    file: "项目,金额\n甲,10\n乙,30\n合计,40\n平均,20\n",
    chart: bar("项目", ["金额"]),
    drawn: { labels: ["甲", "乙"], values: [["10", "30"]] },
    totals: { 金额: 40 },
  },
  {
    name: "an average is rounded as Excel rounds, in the picture and in the file",
    file: "店,评分\n甲,1.25\n甲,1.00\n乙,2.00\n",
    chart: bar("店", ["评分"]),
    drawn: { labels: ["甲", "乙"], values: [["1.13", "2.00"]] },
  },
  {
    name: "a remark longer than a cell may be, in a column nobody asked for, refuses nothing",
    file: `项目,金额,备注\n甲,1,${"很长".repeat(17_000)}\n乙,2,短\n`,
    chart: bar("项目", ["金额"]),
    drawn: { labels: ["甲", "乙"], values: [["1", "2"]] },
    says: ["「备注」有 1 格太长"],
  },
  {
    name: "the decimal comma is the column's, whichever rows are wanted",
    file: "类型,项目,金额\n支出,房租,1.234\n收入,工资,\"2.345,67\"\n",
    chart: bar("项目", ["金额"]),
    only: { 类型: ["支出"] },
    drawn: { labels: ["房租"], values: [["1,234"]] },
  },
  {
    name: "a zero that is shown as a dash is a zero",
    file: book({ name: "s", rows: [["班", "得分"], ["一", { n: 0, as: '0;-0;"-"' }], ["一", 10], ["二", 4]] }),
    chart: bar("班", ["得分"]),
    drawn: { labels: ["一", "二"], values: [["5.00", "4.00"]] },
  },
  {
    name: "an amount merged over two rows is there once, with its sign asked for too",
    file: book({ name: "s", merges: ["B2:B3"], rows: [["项目", "金额"], ["桌", -60], ["椅", null], ["工资", 900], ["饭", -5]] }),
    chart: bar("项目", ["金额"]),
    only: { 金额: ["负数"] },
    drawn: { labels: ["桌", "饭"], values: [["-60", "-5"]] },
  },
  {
    name: "the same in a column chosen by, not drawn",
    file: book({ name: "s", merges: ["C2:C3"], rows: [["项目", "数量", "收支"], ["桌", 1, -60], ["椅", 2, null], ["工资", 1, 900]] }),
    chart: bar("项目", ["数量"]),
    only: { 收支: ["负数"] },
    drawn: { labels: ["桌"], values: [["1"]] },
  },
  {
    name: "a word merged over two rows is every one's, for `without` as well",
    file: book({ name: "s", merges: ["C2:C3"], rows: [["项目", "金额", "状态"], ["桌", 100, "已退款"], ["椅", 50, null], ["灯", 80, "已付"]] }),
    chart: bar("项目", ["金额"]),
    without: ["已退款"],
    drawn: { labels: ["灯"], values: [["80"]] },
    says: ["去掉了 2 行（第 2、3 行）"],
  },
  {
    name: "the first month of a year is not its tenth",
    file: "日期,项目,金额\n2026-01-03,甲,1\n2026-10-03,乙,2\n2026-11-03,丙,3\n",
    chart: bar("项目", ["金额"]),
    only: { 日期: ["2026-1"] },
    drawn: { labels: ["甲"], values: [["1"]] },
  },
  {
    name: "正数 holds no zero",
    file: "项目,金额\n甲,5\n乙,0\n丙,-3\n",
    chart: bar("项目", ["金额"]),
    only: { 金额: ["正数"] },
    drawn: { labels: ["甲"], values: [["5"]] },
  },
  {
    name: "what stands in the table below has no say in how this one is read",
    file: "项目,金额\n甲,1.234\n乙,2.5\n\n品名,价格\n丙,\"1.000,50\"\n丁,\"2.000,50\"\n戊,\"3.000,50\"\n",
    chart: bar("项目", ["金额"]),
    drawn: { labels: ["甲", "乙"], values: [["1.234", "2.500"]] },
  },
];
