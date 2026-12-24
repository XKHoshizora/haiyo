import { book } from "./book.ts";
import { bar, pie, line, calc, cum, r2, D, type Figure } from "./figures.ts";

/** Lists with sums of their own, and columns that go together. (tests/sent-figures.test.ts) */
const cases: Figure[] = [];

// ---- C1 the person's own running total, by formula =SUM(C$2:C2)
const own = [
  ["2026-09-01", "早餐", 12],
  ["2026-09-02", "午餐", 28],
  ["2026-09-03", "打车", 35.5],
  ["2026-09-04", "午餐", 30],
] as const;
const ownSum = cum(own.map((o) => o[2]));
const ownBook = book({ name: "账", rows: [["日期", "项目", "支出", "累计"], ...own.map(([d, w, n], i) => [D(d), w, n, { f: `SUM(C$2:C${i + 2})`, v: ownSum[i]! }])] });
cases.push(
  { id: "C1a-own-running-line", file: ownBook, ask: { chart: line("日期", ["累计"]) }, want: { chart: Object.fromEntries(own.map((o, i) => [o[0], [ownSum[i]!]])), rows: 4 } },
  { id: "C1b-own-running-other", file: ownBook, ask: { chart: bar("项目", ["支出"]) }, want: { chart: { 早餐: [12], 午餐: [58], 打车: [35.5] }, rows: 4 } },
  { id: "C1c-own-running-calc", file: ownBook, ask: { sheets: calc("还剩", "500-[累计]") }, want: { col: { 还剩: ownSum.map((s) => r2(500 - s)) }, rows: 4 } },
);
// ---- C2 their own balance by formula =D2+B3-C3
const balRows = [
  ["2026-09-01", 8000, null],
  ["2026-09-03", null, 120],
  ["2026-09-08", null, 3500],
  ["2026-09-12", 200, null],
] as const;
const bals = cum(balRows.map((b) => (b[1] ?? 0) - (b[2] ?? 0))).map((x) => x + 1000);
const balBook = book({ name: "流水", rows: [["日期", "收入", "支出", "余额"], ...balRows.map(([d, i, o], k) => [D(d), i, o, k === 0 ? { f: "1000+B2-C2", v: bals[0]! } : { f: `D${k + 1}+B${k + 2}-C${k + 2}`, v: bals[k]! }])] });
cases.push(
  { id: "C2a-own-balance-line", file: balBook, ask: { chart: line("日期", ["余额"]) }, want: { chart: Object.fromEntries(balRows.map((b, i) => [b[0], [bals[i]!]])), rows: 4 } },
  { id: "C2b-own-balance-spend", file: balBook, ask: { chart: bar("日期", ["支出"], { by: "month" }) }, want: { chart: { "9月": [3620] } } },
);

// ---- C3 a pie of names each there once, income and spending and a transfer beside them
const once = "类型,类别,金额\n收入,工资,9000\n支出,房租,3500\n支出,餐饮,800\n转账,理财赎回,5000\n";
cases.push(
  { id: "C3a-pie-once-mixed", file: once, ask: { chart: pie("类别", ["金额"]) }, want: { chart: { 房租: [3500], 餐饮: [800] } } },
  { id: "C3b-bar-once-mixed", file: once, ask: { chart: bar("类别", ["金额"]) }, want: { chart: { 工资: [9000], 房租: [3500], 餐饮: [800], 理财赎回: [5000] } } },
);

// ---- C4 income at the left, spending at the right
const sides = "收入项目,金额,,支出项目,金额\n工资,9000,,房租,3500\n奖金,1500,,餐饮,1260.5\n,,,交通,300\n合计,10500,,合计,5060.5\n";
cases.push(
  { id: "C4a-side-by-side-spend", file: sides, ask: { chart: pie("支出项目", ["金额"]) }, want: { chart: { 房租: [3500], 餐饮: [1260.5], 交通: [300] }, totals: { 金额: 5060.5 } } },
  { id: "C4b-side-by-side-income", file: sides, ask: { chart: pie("收入项目", ["金额"]) }, want: { chart: { 工资: [9000], 奖金: [1500] }, totals: { 金额: 10500 } } },
);

// ---- C5 income above, spending below, in the same two columns; 结余 at the end
const stacked = "项目,金额\n收入,\n工资,9000\n奖金,1500\n收入合计,10500\n支出,\n房租,3500\n餐饮,1260.5\n交通,300\n支出合计,5060.5\n结余,5439.5\n";
cases.push(
  { id: "C5a-stacked-pie", file: stacked, ask: { chart: pie("项目", ["金额"]) }, want: { chart: { 房租: [3500], 餐饮: [1260.5], 交通: [300] } } },
  { id: "C5b-stacked-without", file: stacked, ask: { chart: pie("项目", ["金额"]), without: ["工资", "奖金", "结余"] }, want: { chart: { 房租: [3500], 餐饮: [1260.5], 交通: [300] } } },
  { id: "C5c-stacked-running", file: stacked, ask: { sheets: calc("累计", "累计([金额])") }, want: { col: { 累计: [3500, 4760.5, 5060.5] } } },
);

// ---- C6 a percent in a calc
const tax = "商品,金额,税率\n打印机,2400,13%\n图书,300,9%\n服务,1000,6%\n";
const taxBook = book({ name: "税", rows: [["商品", "金额", "税率"], ["打印机", 2400, { n: 0.13, as: "0%" }], ["图书", 300, { n: 0.09, as: "0%" }], ["服务", 1000, { n: 0.06, as: "0%" }]] });
cases.push(
  { id: "C6a-percent-calc-csv", file: tax, ask: { sheets: calc("税额", "[金额]*[税率]") }, want: { col: { 税额: [312, 27, 60] } } },
  { id: "C6b-percent-calc-xlsx", file: taxBook, ask: { sheets: calc("含税", "[金额]*(1+[税率])") }, want: { col: { 含税: [2712, 327, 1060] } } },
  { id: "C6c-growth", file: "门店,去年,今年\n甲,200,250\n乙,400,380\n", ask: { sheets: [{ columns: [{ title: "增长率", type: "percent", calc: "([今年]-[去年])/[去年]" }] }], chart: bar("门店", ["增长率"]) }, want: { chart: { 甲: [25], 乙: [-5] } } },
);

// ---- C7 a running total drawn by a name that is there several times; C8 days out of order
const led = "日期,类别,支出\n2026-09-01,餐饮,100\n2026-09-02,交通,50\n2026-09-03,餐饮,70\n2026-09-04,购物,300\n2026-09-05,交通,30\n";
cases.push({ id: "C7-running-by-category", file: led, ask: { sheets: calc("累计支出", "累计([支出])"), chart: bar("类别", ["累计支出"]) }, want: { chart: { 餐饮: [170], 交通: [80], 购物: [300] } } });
const mess = "日期,项目,支出\n2026-09-05,聚餐,320\n2026-09-01,早餐,12\n2026-09-03,打车,35\n2026-09-02,午餐,28\n";
cases.push({ id: "C8-running-unsorted-line", file: mess, ask: { sheets: calc("累计", "累计([支出])"), chart: line("日期", ["累计"]) }, want: { chart: { "2026-09-01": [12], "2026-09-02": [40], "2026-09-03": [75], "2026-09-05": [395] } } });

// ---- C9 opening and closing balance as rows
const open = "Date,Description,Money In,Money Out,Balance\n,Balance brought forward,,,600.00\n01/09/2026,Salary,2500.00,,3100.00\n14/09/2026,Rent,,950.00,2150.00\n20/09/2026,Tesco,,61.20,2088.80\n,Balance carried forward,,,2088.80\n";
cases.push(
  { id: "C9a-brought-forward-pie", file: open, ask: { chart: pie("Description", ["Money Out"]) }, want: { chart: { Rent: [950], Tesco: [61.2], Salary: [null], "Balance brought forward": [null], "Balance carried forward": [null] } } },
  { id: "C9b-brought-forward-net", file: open, ask: { sheets: calc("Net", "running([Money In]-[Money Out])") }, want: { col: { Net: [0, 2500, 1550, 1488.8, 1488.8] } } },
);

// ---- C10 DR and CR behind every amount
const drcr = "Date,Details,Amount\n01/09/2026,SALARY,2500.00 CR\n14/09/2026,RENT,950.00 DR\n20/09/2026,TESCO,61.20 DR\n22/09/2026,TESCO REFUND,10.00 CR\n";
cases.push({ id: "C10-dr-cr-both", file: drcr, ask: { chart: bar("Details", ["Amount"]) }, want: { chart: { SALARY: [2500], RENT: [-950], TESCO: [-61.2], "TESCO REFUND": [10] } } });

// ---- C11 a refund said in the amount cell
const said = "日期,商户,金额\n2026-09-01,京东,299.00\n2026-09-03,京东,-299.00(退款)\n2026-09-05,美团,45.00\n2026-09-06,美团,退款45.00\n";
cases.push({ id: "C11-refund-in-cell", file: said, ask: { chart: bar("商户", ["金额"]) }, want: { chart: { 京东: [0], 美团: [0] } } });

// ---- C12 their own typed running total, drawn by month
const typed = "日期,支出,累计支出\n2026-09-01,100,100\n2026-09-15,50,150\n2026-10-02,70,220\n2026-10-20,30,250\n";
cases.push({ id: "C12-their-running-by-month", file: typed, ask: { chart: line("日期", ["累计支出"], { by: "month" }) }, want: { chart: { "9月": [150], "10月": [250] } } });

// ---- C13 SUBTOTAL rows without a word
const sub = book({ name: "s", rows: [["部门", "姓名", "报销"], ["销售", "张", 300], ["销售", "李", 120.5], [null, null, { f: "SUBTOTAL(9,C2:C3)", v: 420.5 }], ["研发", "王", 80], ["研发", "赵", 45], [null, null, { f: "SUBTOTAL(9,C5:C6)", v: 125 }], [null, null, { f: "SUBTOTAL(9,C2:C7)", v: 545.5 }]] });
cases.push(
  { id: "C13a-subtotal-formula", file: sub, ask: { chart: pie("部门", ["报销"]) }, want: { chart: { 销售: [420.5], 研发: [125] }, totals: { 报销: 545.5 } } },
  { id: "C13b-subtotal-formula-running", file: sub, ask: { sheets: calc("累计", "累计([报销])") }, want: { col: { 累计: [300, 420.5, 500.5, 545.5] }, rows: 4 } },
);

// ---- C14 what is left of a budget; C15 a running total of a product
const bud = "日期,项目,支出,预算\n2026-09-01,买菜,100,2000\n2026-09-08,聚餐,450,2000\n2026-09-20,买菜,120.5,2000\n";
cases.push(
  { id: "C14-budget-left", file: bud, ask: { sheets: calc("还剩", "[预算]-累计([支出])") }, want: { col: { 还剩: [1900, 1450, 1329.5] } } },
  { id: "C15-running-product", file: "品名,数量,单价\n甲,2,10\n乙,3,5.5\n", ask: { sheets: calc("累计金额", "累计([数量]*[单价])") }, want: { col: { 累计金额: [20, 36.5] } } },
);

// ---- C16 without: 转账, where a category begins with the word
const cats = "交易分类,交易对方,收/支,金额\n餐饮美食,麦当劳,支出,35\n转账红包,张三,支出,200\n转账,自己的银行卡,不计收支,5000\n日用百货,超市,支出,120\n";
cases.push({ id: "C16-without-prefix", file: cats, ask: { chart: pie("交易分类", ["金额"]), without: ["转账"] }, want: { chart: { 餐饮美食: [35], 转账红包: [200], 日用百货: [120] } } });

// ---- C17 a footer of the export, as a small table without an empty row above it
const foot = "交易日期,摘要,收入,支出\n2026-09-01,工资,8000.00,\n2026-09-03,超市,,152.30\n2026-09-09,还款,,3000.00\n汇总,笔数,收入合计,支出合计\n,3,8000.00,3152.30\n";
cases.push(
  { id: "C17a-footer-table-pie", file: foot, ask: { chart: pie("摘要", ["支出"]) }, want: { chart: { 超市: [152.3], 还款: [3000], 工资: [null] } } },
  { id: "C17b-footer-table-running", file: foot, ask: { sheets: calc("累计支出", "累计([支出])") }, want: { col: { 累计支出: [0, 152.3, 3152.3] }, rows: 3 } },
);

// ---- C18 Rakuten-like card, ja: a refund negative, heads with ・ and a note above
const rak = "\"利用日\",\"利用店名・商品名\",\"利用者\",\"支払方法\",\"利用金額\",\"手数料/利息\",\"支払総額\"\n\"2026/09/02\",\"ｾﾌﾞﾝ-ｲﾚﾌﾞﾝ\",\"本人\",\"1回払い\",\"648\",\"0\",\"648\"\n\"2026/09/05\",\"AMAZON.CO.JP\",\"本人\",\"1回払い\",\"12800\",\"0\",\"12800\"\n\"2026/09/09\",\"AMAZON.CO.JP\",\"本人\",\"1回払い\",\"-12800\",\"0\",\"-12800\"\n\"2026/09/20\",\"ｾﾌﾞﾝ-ｲﾚﾌﾞﾝ\",\"家族\",\"1回払い\",\"1210\",\"0\",\"1210\"\n";
cases.push(
  { id: "C18a-rakuten-shop", file: rak, ask: { chart: bar("利用店名・商品名", ["利用金額"]) }, want: { chart: { "ｾﾌﾞﾝ-ｲﾚﾌﾞﾝ": [1858], "AMAZON.CO.JP": [0] } } },
  { id: "C18b-rakuten-running", file: rak, ask: { sheets: calc("累計", "累計([利用金額])") }, want: { col: { 累計: [648, 13448, 648, 1858] } } },
);

// ---- C19 thousands as the cell shows them, minus signs of several kinds, in an xlsx of texts
const texts = book({ name: "明细", rows: [["日期", "对方", "金额"], ["2026-09-01", "工资", "+8,000.00"], ["2026-09-03", "超市", "−152.30"], ["2026-09-05", "退货", "+30.00"], ["2026-09-09", "房租", "-3,000.00元"]] });
cases.push({ id: "C19-text-signs", file: texts, ask: { sheets: calc("净额", "累计([金额])"), chart: line("日期", ["净额"]) }, want: { chart: { "2026-09-01": [8000], "2026-09-03": [7847.7], "2026-09-05": [7877.7], "2026-09-09": [4877.7] } } });

export const LISTS = cases;
