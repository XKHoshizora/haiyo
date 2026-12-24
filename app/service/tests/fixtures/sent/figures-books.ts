import { book } from "./book.ts";
import { bar, pie, line, calc, cum, r2, sumBy, csv, D, type Figure } from "./figures.ts";

/** Workbooks and lists of a household, a school, a shop and an office. (tests/sent-figures.test.ts) */
const cases: Figure[] = [];

// ---- B1 household book, zh, xlsx: title, empty row, a refund as negative spending, 合计 by formula
type H = { d: string; cat: string; what: string; inn: number | null; out: number | null };
const home: H[] = [
  { d: "2026-09-01", cat: "工资", what: "九月工资", inn: 12000, out: null },
  { d: "2026-09-02", cat: "餐饮", what: "买菜", inn: null, out: 86.5 },
  { d: "2026-09-03", cat: "交通", what: "地铁卡", inn: null, out: 100 },
  { d: "2026-09-05", cat: "餐饮", what: "聚餐", inn: null, out: 320 },
  { d: "2026-09-10", cat: "居住", what: "房租", inn: null, out: 4500 },
  { d: "2026-09-12", cat: "餐饮", what: "买菜", inn: null, out: 64 },
  { d: "2026-09-15", cat: "购物", what: "退货", inn: null, out: -120 },
  { d: "2026-09-20", cat: "购物", what: "衣服", inn: null, out: 599 },
];
const homeBook = book({
  name: "9月",
  rows: [["2026年9月家庭收支"], [], ["日期", "类别", "项目", "收入", "支出", "备注"], ...home.map((h) => [D(h.d), h.cat, h.what, h.inn, h.out, null]), ["合计", null, null, { f: "SUM(D4:D11)", v: 12000 }, { f: "SUM(E4:E11)", v: 5549.5 }]],
  merges: ["A1:F1"],
});
cases.push(
  { id: "B1a-home-pie-cat", file: homeBook, ask: { chart: pie("类别", ["支出"]) }, want: { chart: sumBy(home, (h) => h.cat, (h) => h.out), totals: { 支出: 5549.5 } } },
  { id: "B1b-home-running", file: homeBook, ask: { sheets: calc("累计支出", "累计([支出])") }, want: { col: { 累计支出: cum(home.map((h) => h.out)) }, rows: 8 } },
  { id: "B1c-home-balance", file: homeBook, ask: { sheets: calc("结余", "累计([收入]-[支出])") }, want: { col: { 结余: cum(home.map((h) => (h.inn ?? 0) - (h.out ?? 0))) } } },
  { id: "B1d-home-running-line", file: homeBook, ask: { sheets: calc("累计支出", "累计([支出])"), chart: line("日期", ["累计支出"]) }, want: { chart: Object.fromEntries(home.map((h, i) => [h.d, [cum(home.map((x) => x.out))[i]!]])) } },
  { id: "B1e-home-spend-positive", file: homeBook, ask: { chart: bar("项目", ["支出"]), only: { 支出: ["正数"] } }, want: { chart: { 买菜: [150.5], 地铁卡: [100], 聚餐: [320], 房租: [4500], 衣服: [599] } } },
);

// ---- B2 kakeibo, ja, xlsx: days shown as 9月1日, yen formats, 合計
const kk = [
  ["2026-09-01", "給料", "9月分", 280000, null],
  ["2026-09-03", "食費", "スーパー", null, 3480],
  ["2026-09-05", "交通費", "定期券", null, 12000],
  ["2026-09-12", "食費", "外食", null, 5200],
  ["2026-10-01", "給料", "10月分", 280000, null],
  ["2026-10-04", "食費", "スーパー", null, 4100],
  ["2026-10-09", "日用品", "返品", null, -1980],
  ["2026-10-20", "日用品", "洗剤など", null, 2640],
] as const;
const yen = (n: number | null) => (n === null ? null : { n, as: "¥#,##0" });
let bal = 50000;
const kkBook = book({
  name: "家計簿",
  rows: [["日付", "費目", "内容", "収入", "支出", "残高"], ...kk.map(([d, c, w, i, o]) => [D(d, 'm"月"d"日"'), c, w, yen(i), yen(o), yen((bal += (i ?? 0) - (o ?? 0)))]), ["合計", null, null, { f: "SUM(D2:D9)", v: 560000, as: "¥#,##0" }, { f: "SUM(E2:E9)", v: 25440, as: "¥#,##0" }, null]],
});
cases.push(
  { id: "B2a-kakeibo-bar-himoku", file: kkBook, ask: { chart: bar("費目", ["支出"]) }, want: { chart: sumBy(kk, (k) => k[1], (k) => k[4]) } },
  { id: "B2b-kakeibo-month", file: kkBook, ask: { chart: line("日付", ["収入", "支出"], { by: "month" }) }, want: { chart: { "9月": [280000, 20680], "10月": [280000, 4760] } } },
  { id: "B2c-kakeibo-running", file: kkBook, ask: { sheets: calc("累計支出", "累計([支出])") }, want: { col: { 累計支出: cum(kk.map((k) => k[4])) } } },
  { id: "B2d-kakeibo-only-oct", file: kkBook, ask: { chart: bar("内容", ["支出"]), only: { 日付: ["10月"] } }, want: { chart: { "10月分": [null], スーパー: [4100], 返品: [-1980], 洗剤など: [2640] } } },
);

// ---- B3 ja csv: 令和, ¥1,200, ▲ for money back, 円
const jp = "日付,摘要,金額\n令和8年9月3日,書籍,\"¥1,200\"\n令和8年9月10日,文具,¥480\n令和8年9月12日,書籍 返金,\"▲1,200\"\n令和8年10月2日,交通,\"¥2,360\"\n令和8年10月8日,文具,300円\n";
cases.push(
  { id: "B3a-reiwa-month", file: jp, ask: { chart: bar("日付", ["金額"], { by: "month" }) }, want: { chart: { "9月": [480], "10月": [2660] } } },
  { id: "B3b-reiwa-running", file: jp, ask: { sheets: calc("累計", "累計([金額])") }, want: { col: { 累計: [1200, 1680, 480, 2840, 3140] } } },
);

// ---- B4 marks zh xlsx: 总分 by formula across, 平均分 and 最高分 rows, 缺考
const marks = [
  ["张伟", 88, 92, 79],
  ["王芳", 95, 87, 91],
  ["李娜", 72, null, 85],
  ["刘洋", 60, 58, 66],
] as const;
const marksBook = book({
  name: "成绩",
  rows: [
    ["三年二班期中成绩"],
    ["姓名", "语文", "数学", "英语", "总分"],
    ...marks.map(([n, a, b, c], i) => [n, a, b ?? "缺考", c, { f: `SUM(B${i + 3}:D${i + 3})`, v: a + (b ?? 0) + c }]),
    ["平均分", { f: "AVERAGE(B3:B6)", v: 78.75 }, { f: "AVERAGE(C3:C6)", v: 79 }, { f: "AVERAGE(D3:D6)", v: 80.25 }, { f: "AVERAGE(E3:E6)", v: 218.25 }],
    ["最高分", { f: "MAX(B3:B6)", v: 95 }, { f: "MAX(C3:C6)", v: 92 }, { f: "MAX(D3:D6)", v: 91 }, { f: "MAX(E3:E6)", v: 273 }],
  ],
  merges: ["A1:E1"],
});
cases.push(
  { id: "B4a-marks-total-bar", file: marksBook, ask: { chart: bar("姓名", ["总分"]) }, want: { chart: { 张伟: [259], 王芳: [273], 李娜: [157], 刘洋: [184] }, rows: 4 } },
  { id: "B4b-marks-three", file: marksBook, ask: { chart: bar("姓名", ["语文", "数学", "英语"]) }, want: { chart: { 张伟: [88, 92, 79], 王芳: [95, 87, 91], 李娜: [72, null, 85], 刘洋: [60, 58, 66] } } },
  { id: "B4c-marks-avg-calc", file: marksBook, ask: { sheets: calc("平均", "([语文]+[数学]+[英语])/3", { decimals: 2 }) }, want: { col: { 平均: [86.33, 91, null, 61.33] } } },
);
// ---- B5 marks en csv
const en5 = "Name,Maths,English,Science\nAmy,78,82,90\nBen,65,abs,70\nCara,91,88,95\nClass average,78,85,85\n";
cases.push(
  { id: "B5a-marks-en", file: en5, ask: { chart: bar("Name", ["Maths", "English"]) }, want: { chart: { Amy: [78, 82], Ben: [65, null], Cara: [91, 88] } } },
  { id: "B5b-marks-en-total", file: en5, ask: { sheets: calc("Total", "[Maths]+[English]+[Science]") }, want: { col: { Total: [250, null, 274] }, rows: 3 } },
);

// ---- B6 shift plan: hours a day, 休 for none
const shifts = [
  ["小陈", 8, 8, "休", 8, 8, 4, "休"],
  ["小林", "休", 8, 8, 8, "休", 8, 8],
  ["老赵", 4, 4, 4, "休", "休", 8, 8],
] as const;
const days = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];
const hours = (s: readonly (string | number)[]) => s.slice(1).reduce<number>((n, x) => n + (typeof x === "number" ? x : 0), 0);
const shiftBook = book({ name: "排班", rows: [["第36周排班表（小时）"], ["姓名", ...days, "合计工时"], ...shifts.map((s, i) => [...s, { f: `SUM(B${i + 3}:H${i + 3})`, v: hours(s) }]), ["合计", ...days.map((_, k) => ({ f: `SUM(${"BCDEFGH"[k]}3:${"BCDEFGH"[k]}5)`, v: shifts.reduce<number>((n, s) => n + (typeof s[k + 1] === "number" ? (s[k + 1] as number) : 0), 0) })), { f: "SUM(I3:I5)", v: 104 }]] });
cases.push(
  { id: "B6a-shift-total", file: shiftBook, ask: { chart: bar("姓名", ["合计工时"]) }, want: { chart: { 小陈: [36], 小林: [40], 老赵: [28] } } },
  { id: "B6b-shift-weekend-calc", file: shiftBook, ask: { sheets: calc("周末工时", "[周六]+[周日]") }, want: { col: { 周末工时: [4, 16, 16] } } },
);

// ---- B7 till report en: dd/mm/yyyy, £ in cells, TOTAL row
const till = [
  ["28/09/2026", 412.5, 1280.4, 25],
  ["29/09/2026", 380, 1105.75, 0],
  ["30/09/2026", 455.2, 1420, 12.99],
  ["01/10/2026", 298.3, 990.1, 0],
  ["02/10/2026", 510, 1602.35, 45.5],
] as const;
const gbp = (n: number) => `£${n.toLocaleString("en-GB", { minimumFractionDigits: 2 })}`;
const tillCsv = "Daily takings - High St branch\n\n" + csv([["Date", "Cash", "Card", "Refunds", "Net"], ...till.map(([d, a, b, c]) => [d, gbp(a), gbp(b), gbp(c), gbp(r2(a + b - c))]), ["TOTAL", gbp(2056), gbp(6398.6), gbp(83.49), gbp(8371.11)]]);
cases.push(
  { id: "B7a-till-line", file: tillCsv, ask: { chart: line("Date", ["Cash", "Card"]) }, want: { chart: { "2026-09-28": [412.5, 1280.4], "2026-09-29": [380, 1105.75], "2026-09-30": [455.2, 1420], "2026-10-01": [298.3, 990.1], "2026-10-02": [510, 1602.35] } } },
  { id: "B7b-till-net-calc", file: tillCsv, ask: { sheets: calc("Net check", "[Cash]+[Card]-[Refunds]") }, want: { col: { "Net check": till.map(([, a, b, c]) => r2(a + b - c)) }, rows: 5 } },
  { id: "B7c-till-month", file: tillCsv, ask: { chart: bar("Date", ["Net"], { by: "month" }) }, want: { chart: { Sep: [5015.86], Oct: [3355.25] } } },
  { id: "B7d-till-running", file: tillCsv, ask: { sheets: calc("Takings to date", "running([Net])") }, want: { col: { "Takings to date": cum(till.map(([, a, b, c]) => r2(a + b - c))) } } },
);

// ---- B8 stock list: units in heads and in cells
const stock = "品名,规格,库存（件）,单价（元）\nA4纸,500张/包,120,22.5\n签字笔,黑 0.5mm,300 件,1.8\n订书机,标准,15,35\n文件夹,A4,0,6.5\n";
cases.push(
  { id: "B8a-stock-value", file: stock, ask: { sheets: calc("金额", "[库存]*[单价]"), chart: bar("品名", ["金额"]) }, want: { chart: { A4纸: [2700], 签字笔: [540], 订书机: [525], 文件夹: [0] } } },
  { id: "B8b-stock-pie", file: stock, ask: { chart: pie("品名", ["库存（件）"]) }, want: { chart: { A4纸: [120], 签字笔: [300], 订书机: [15], 文件夹: [0] }, totals: { "库存（件）": 435 } } },
);

// ---- B9 invoice xlsx: lines, then 小计, 税额, 价税合计
const inv = [
  ["打印机", 2, 1200],
  ["硒鼓", 5, 260],
  ["安装服务", 1, 300],
] as const;
const invBook = book({
  name: "报价单",
  rows: [["报价单"], ["客户：某某公司", null, null, "日期：2026-09-18"], ["序号", "品名", "数量", "单价", "金额"], ...inv.map(([n, q, p], i) => [i + 1, n, q, p, { f: `C${i + 4}*D${i + 4}`, v: q * p }]), ["小计", null, null, null, { f: "SUM(E4:E6)", v: 4000 }], ["税额（13%）", null, null, null, { f: "E7*0.13", v: 520 }], ["价税合计", null, null, null, { f: "E7+E8", v: 4520 }], ["备注：报价30天内有效"]],
  merges: ["A1:E1", "A7:D7", "A8:D8", "A9:D9"],
});
cases.push(
  { id: "B9a-invoice-pie", file: invBook, ask: { chart: pie("品名", ["金额"]) }, want: { chart: { 打印机: [2400], 硒鼓: [1300], 安装服务: [300] }, rows: 3 } },
  { id: "B9b-invoice-qty-calc", file: invBook, ask: { sheets: calc("含税金额", "[金额]*1.13") }, want: { col: { 含税金额: [2712, 1469, 339] }, rows: 3 } },
);

// ---- B10 mileage en
const miles = [
  ["3 Sep 2026", "Leeds", "York", 26.4],
  ["9 Sep 2026", "Leeds", "Hull", 61],
  ["22 Sep 2026", "Leeds", "York", 26.4],
  ["2 Oct 2026", "Leeds", "Manchester", 44.1],
  ["15 Oct 2026", "Leeds", "York", 26.4],
] as const;
const milesCsv = csv([["Date", "From", "To", "Miles", "Rate", "Amount"], ...miles.map(([d, f, t, m]) => [d, f, t, m, "£0.45", `£${(m * 0.45).toFixed(2)}`]), ["Total", "", "", 184.3, "", "£82.94"]]);
cases.push(
  { id: "B10a-miles-month", file: milesCsv, ask: { chart: bar("Date", ["Miles"], { by: "month" }) }, want: { chart: { Sep: [113.8], Oct: [70.5] } } },
  { id: "B10b-miles-to", file: milesCsv, ask: { chart: pie("To", ["Amount"]) }, want: { chart: { York: [35.64], Hull: [27.45], Manchester: [19.85] } } },
  { id: "B10c-miles-running", file: milesCsv, ask: { sheets: calc("Miles so far", "running([Miles])") }, want: { col: { "Miles so far": cum(miles.map((m) => m[3])) }, rows: 5 } },
);

// ---- B11 a pivot table, compact: a group's own row holds its sum, above its parts
const pivot = book({ name: "Sheet2", rows: [["行标签", "求和项:金额"], ["餐饮", 500], ["  早餐", 100], ["  午餐", 400], ["交通", 300], ["  地铁", 100], ["  打车", 200], ["总计", 800]] });
cases.push(
  { id: "B11a-pivot-pie", file: pivot, ask: { chart: pie("行标签", ["求和项:金额"]) }, want: { chart: { 餐饮: [500], 交通: [300] }, totals: { "求和项:金额": 800 } } },
  { id: "B11b-pivot-without-groups", file: pivot, ask: { chart: pie("行标签", ["求和项:金额"]), without: ["餐饮", "交通"] }, want: { chart: { 早餐: [100], 午餐: [400], 地铁: [100], 打车: [200] } } },
);
// ---- B12 a pivot table with months across and 总计 both ways
const wide = book({ name: "透视", rows: [["求和项:金额", "列标签"], ["行标签", "1月", "2月", "3月", "总计"], ["房租", 4500, 4500, 4500, 13500], ["餐饮", 1800, 1650.5, 2010, 5460.5], ["交通", 320, 280, 410, 1010], ["总计", 6620, 6430.5, 6920, 19970.5]] });
cases.push(
  { id: "B12a-pivot-wide", file: wide, ask: { chart: bar("行标签", ["1月", "2月", "3月"]) }, want: { chart: { 房租: [4500, 4500, 4500], 餐饮: [1800, 1650.5, 2010], 交通: [320, 280, 410] } } },
  { id: "B12b-pivot-wide-pie-total", file: wide, ask: { chart: pie("行标签", ["总计"]) }, want: { chart: { 房租: [13500], 餐饮: [5460.5], 交通: [1010] }, totals: { 总计: 19970.5 } } },
);

// ---- B13 merged month cells, 小计 after each month
const merged = book({
  name: "支出",
  rows: [["月份", "项目", "金额"], ["9月", "房租", 4500], [null, "水电", 230.5], [null, "网费", 100], ["9月小计", null, { f: "SUM(C2:C4)", v: 4830.5 }], ["10月", "房租", 4500], [null, "水电", 198], ["10月小计", null, { f: "SUM(C6:C7)", v: 4698 }], ["总计", null, { f: "C5+C8", v: 9528.5 }]],
  merges: ["A2:A4", "A6:A7"],
});
cases.push(
  { id: "B13a-merged-month", file: merged, ask: { chart: bar("月份", ["金额"]) }, want: { chart: { "9月": [4830.5], "10月": [4698] }, totals: { 金额: 9528.5 } } },
  { id: "B13b-merged-item", file: merged, ask: { chart: bar("项目", ["金额"]) }, want: { chart: { 房租: [9000], 水电: [428.5], 网费: [100] } } },
  { id: "B13c-merged-running", file: merged, ask: { sheets: calc("累计", "累计([金额])") }, want: { col: { 累计: [4500, 4730.5, 4830.5, 9330.5, 9528.5] } } },
);

// ---- B14 days of every shape in one column
const shapes = "日期,金额\n2026/9/3,100\n2026.09.07,20\n2026年9月12日,30\n9月20日,40\n2026-10-01,500\n10/5,60\n";
cases.push({ id: "B14-date-shapes-month", file: shapes, ask: { chart: bar("日期", ["金额"], { by: "month" }) }, want: { chart: { "9月": [190], "10月": [560] } } });

// ---- B15 two currencies
const accts = "账户,币种,余额\n招商银行,CNY,12000\n建设银行,CNY,3000\nWise,USD,500\n现金,CNY,800\n";
const mixed = "项目,金额\n机票,$420\n酒店,¥2100\n餐饮,¥650\n门票,$35\n";
cases.push(
  { id: "B15a-accounts-pie", file: accts, ask: { chart: pie("账户", ["余额"]) }, want: { chart: { 招商银行: [12000], 建设银行: [3000], 现金: [800] } } },
  { id: "B15b-accounts-by-currency", file: accts, ask: { chart: bar("币种", ["余额"]) }, want: { chart: { CNY: [15800], USD: [500] } } },
  { id: "B15c-cells-two-currencies", file: mixed, ask: { chart: pie("项目", ["金额"]) }, want: { chart: { 酒店: [2100], 餐饮: [650], 机票: [null], 门票: [null] } } },
);

// ---- B16 units in heads
const units = "产品,销量(万件),销售额（万元）\n甲,12.5,380\n乙,8,256.4\n丙,0.6,31.2\n";
cases.push({ id: "B16-units-price", file: units, ask: { sheets: calc("单价", "[销售额]/[销量]", { decimals: 2 }), chart: bar("产品", ["单价"]) }, want: { chart: { 甲: [30.4], 乙: [32.05], 丙: [52] } } });

// ---- B17 percentages: held as 0.85, shown 85%; one name twice
const pct = (n: number) => ({ n, as: "0%" });
const rate = book({ name: "完成率", rows: [["部门", "季度", "目标", "完成", "完成率"], ["销售一部", "Q1", 200, 170, pct(0.85)], ["销售二部", "Q1", 150, 165, pct(1.1)], ["销售一部", "Q2", 200, 230, pct(1.15)], ["销售二部", "Q2", 150, 120, pct(0.8)]] });
cases.push(
  { id: "B17a-rate-bar-dept", file: rate, ask: { chart: bar("部门", ["完成率"]) }, want: { chart: { 销售一部: [100], 销售二部: [95] } } },
  { id: "B17b-rate-calc", file: rate, ask: { sheets: calc("差额", "[完成]-[目标]") }, want: { col: { 差额: [-30, 15, 30, -30] } } },
);

// ---- B18 hidden rows (a filter on)
const hid = book({ name: "订单", rows: [["订单号", "客户", "状态", "金额"], ["A001", "甲", "已完成", 300], ["A002", "乙", "已取消", 999], ["A003", "甲", "已完成", 120], ["A004", "丙", "已取消", 50], ["A005", "乙", "已完成", 80]], hidden: [3, 5] });
cases.push({ id: "B18-hidden-rows", file: hid, ask: { chart: bar("客户", ["金额"]) }, want: { chart: { 甲: [420], 乙: [80] } } });

// ---- B19 several sheets of one shape
const two = book({ name: "9月", rows: [["项目", "金额"], ["房租", 4500], ["餐饮", 1800]] }, { name: "10月", rows: [["项目", "金额"], ["房租", 4500], ["餐饮", 2100], ["旅游", 3200]] }, { name: "说明", rows: [["这是家里的账"]] });
cases.push(
  { id: "B19a-two-sheets-unnamed", file: two, ask: { chart: bar("项目", ["金额"]) }, want: { chart: {} } },
  { id: "B19b-two-sheets-named", file: two, ask: { sheets: [{ name: "10月" }], chart: bar("项目", ["金额"]) }, want: { chart: { 房租: [4500], 餐饮: [2100], 旅游: [3200] } } },
);

// ---- B20 GBK, semicolons, decimal commas; B21 GBK, tabs
const semi = "日期;项目;类型;金额\n03.09.2026;工资;收入;8.500,00\n05.09.2026;房租;支出;3.200,00\n07.09.2026;买菜;支出;86,5\n15.09.2026;买菜;支出;1.234\n20.09.2026;理财到账;收入;120,35\n";
cases.push(
  { id: "B20a-gbk-semicolon", file: { gbk: semi }, ask: { chart: bar("项目", ["金额"]), only: { 类型: ["支出"] } }, want: { chart: { 房租: [3200], 买菜: [1320.5] } } },
  { id: "B20b-gbk-semicolon-type", file: { gbk: semi }, ask: { chart: pie("类型", ["金额"]) }, want: { chart: { 收入: [8620.35], 支出: [4520.5] } } },
);
const tabbed = "名称\t数量\t单价\t金额\n苹果\t12\t3.5\t42\n香蕉\t30\t2\t60\n橙子\t8\t4.25\t34\n合计\t50\t\t136\n";
cases.push({ id: "B21-gbk-tab", file: { gbk: tabbed }, ask: { chart: pie("名称", ["金额"]) }, want: { chart: { 苹果: [42], 香蕉: [60], 橙子: [34] }, totals: { 金额: 136 } } });

// ---- B22 a running total over holes: -, empty, a word
const holes = "日期,项目,支出\n2026-09-01,早餐,12\n2026-09-02,午餐,-\n2026-09-03,晚餐,35\n2026-09-04,零食,\n2026-09-05,聚餐,待报销\n2026-09-06,咖啡,18\n";
cases.push({ id: "B22-running-holes", file: holes, ask: { sheets: calc("累计", "累计([支出])") }, want: { col: { 累计: [12, 12, 47, 47, 47, 65] } } });

// ---- B23 budget against actual, 合计 typed
const budget = "项目,预算,实际\n餐饮,2000,2315.5\n交通,500,420\n娱乐,800,1260\n合计,3300,3995.5\n";
cases.push(
  { id: "B23a-budget-diff", file: budget, ask: { sheets: calc("超支", "[实际]-[预算]") }, want: { col: { 超支: [315.5, -80, 460] }, rows: 3 } },
  { id: "B23b-budget-bars", file: budget, ask: { chart: bar("项目", ["预算", "实际"]) }, want: { chart: { 餐饮: [2000, 2315.5], 交通: [500, 420], 娱乐: [800, 1260] } } },
);

// ---- B24 heads in two rows, merged
const twoRow = book({ name: "年度", rows: [["月份", "收入", null, "支出", null], [null, "工资", "奖金", "房租", "餐饮"], ["1月", 12000, 0, 4500, 1800], ["2月", 12000, 5000, 4500, 2250.5], ["3月", 12500, 0, 4500, 1990]], merges: ["A1:A2", "B1:C1", "D1:E1"] });
cases.push(
  { id: "B24a-two-row-heads", file: twoRow, ask: { chart: line("月份", ["工资", "餐饮"]) }, want: { chart: { "1月": [12000, 1800], "2月": [12000, 2250.5], "3月": [12500, 1990] } } },
  { id: "B24b-two-row-heads-calc", file: twoRow, ask: { sheets: calc("结余", "[工资]+[奖金]-[房租]-[餐饮]") }, want: { col: { 结余: [5700, 10249.5, 6010] } } },
  { id: "B24c-two-row-heads-running", file: twoRow, ask: { sheets: calc("累计结余", "累计([工资]+[奖金]-[房租]-[餐饮])") }, want: { col: { 累计结余: [5700, 15949.5, 21959.5] } } },
);

// ---- B25 ja sales: 小計, 消費税, 合計 below
const uri = "日付,商品,数量,単価,金額\n2026/9/1,りんご,10,150,\"1,500\"\n2026/9/1,みかん,20,80,\"1,600\"\n2026/9/2,りんご,6,150,900\n2026/9/2,ぶどう,3,600,\"1,800\"\n小計,,,,\"5,800\"\n消費税(8%),,,,464\n合計,,,,\"6,264\"\n";
cases.push(
  { id: "B25a-uriage-bar", file: uri, ask: { chart: bar("商品", ["金額"]) }, want: { chart: { りんご: [2400], みかん: [1600], ぶどう: [1800] } } },
  { id: "B25b-uriage-day", file: uri, ask: { chart: bar("日付", ["金額"]) }, want: { chart: { "2026-09-01": [3100], "2026-09-02": [2700] } } },
  { id: "B25c-uriage-qty-price", file: uri, ask: { chart: bar("商品", ["数量", "単価"]) }, want: { chart: { りんご: [16, 150], みかん: [20, 80], ぶどう: [3, 600] } } },
);

// ---- B26 expense report en: a heading row for each group, Subtotal after it
const exp = "Expense report Q3,,\n,,\nCategory,Item,Amount\nTravel,,\n,Train to London,120.00\n,Taxi,34.50\n,Hotel,210.00\nSubtotal,,364.50\nMeals,,\n,Client lunch,86.20\n,Team dinner,154.00\nSubtotal,,240.20\nGrand Total,,604.70\n";
cases.push(
  { id: "B26a-expense-items", file: exp, ask: { chart: bar("Item", ["Amount"]) }, want: { chart: { "Train to London": [120], Taxi: [34.5], Hotel: [210], "Client lunch": [86.2], "Team dinner": [154] }, totals: { Amount: 604.7 } } },
  { id: "B26b-expense-category", file: exp, ask: { chart: pie("Category", ["Amount"]) }, want: { chart: { Travel: [364.5], Meals: [240.2] } } },
);

// ---- B27 one amount column, a type beside it; nobody says which
const typed = "日期,类型,类别,金额\n2026-09-01,收入,工资,9000\n2026-09-03,支出,餐饮,120\n2026-09-08,支出,房租,3500\n2026-09-11,收入,退款,120\n2026-09-15,支出,餐饮,88\n2026-09-20,转账,还信用卡,2000\n";
cases.push(
  { id: "B27a-typed-month-all", file: typed, ask: { chart: bar("日期", ["金额"], { by: "month" }) }, want: { chart: { "9月": [3708] } } },
  { id: "B27b-typed-cat-unique", file: typed, ask: { chart: pie("类别", ["金额"]), only: { 类型: ["支出"] } }, want: { chart: { 餐饮: [208], 房租: [3500] } } },
  { id: "B27c-typed-running-spend", file: typed, ask: { sheets: calc("累计支出", "累计([金额])"), only: { 类型: ["支出"] } }, want: { col: { 累计支出: [120, 3620, 3708] }, rows: 3 } },
  { id: "B27d-typed-running-all", file: typed, ask: { sheets: calc("累计", "累计([金额])") }, want: { col: { 累计: [9000, 8880, 5380, 5500, 5412, 3412] } } },
);

// ---- B28 negative shown in red without its sign (#,##0.00;[Red]#,##0.00)
const red = (n: number) => ({ n, as: "#,##0.00;[Red]#,##0.00" });
const redBook = book({ name: "流水", rows: [["日期", "摘要", "发生额", "余额"], [D("2026-09-01"), "工资", red(8000), red(9200)], [D("2026-09-02"), "超市", red(-152.3), red(9047.7)], [D("2026-09-05"), "超市退货", red(30), red(9077.7)], [D("2026-09-09"), "还款", red(-3000), red(6077.7)]] });
cases.push(
  { id: "B28a-red-negatives", file: redBook, ask: { chart: bar("摘要", ["发生额"]) }, want: { chart: { 工资: [8000], 超市: [-152.3], 超市退货: [30], 还款: [-3000] } } },
  { id: "B28b-red-running", file: redBook, ask: { sheets: calc("净额", "累计([发生额])") }, want: { col: { 净额: [8000, 7847.7, 7877.7, 4877.7] } } },
);

// ---- B29 sales with a refund column that is mostly empty
const refund = "订单号,商品,金额,退款\nS01,耳机,299,\nS02,数据线,29,29\nS03,键盘,459,\nS04,鼠标,129,30\n";
cases.push(
  { id: "B29a-refund-column-net", file: refund, ask: { sheets: calc("实收", "[金额]-[退款]") }, want: { col: { 实收: [299, 0, 459, 99] } } },
  { id: "B29b-refund-column-running", file: refund, ask: { sheets: calc("累计实收", "累计([金额]-[退款])") }, want: { col: { 累计实收: [299, 299, 758, 857] } } },
);

// ---- B30 a bottom row of sums with no word
const bare = "日期,类别,金额\n2026-09-01,餐饮,100\n2026-09-02,交通,50\n2026-09-03,餐饮,70\n,,220\n";
cases.push(
  { id: "B30a-bare-sum-row", file: bare, ask: { chart: pie("类别", ["金额"]) }, want: { chart: { 餐饮: [170], 交通: [50] } } },
  { id: "B30b-bare-sum-row-running", file: bare, ask: { sheets: calc("累计", "累计([金额])") }, want: { col: { 累计: [100, 150, 220] }, rows: 3 } },
  { id: "B30c-bare-sum-row-month", file: bare, ask: { chart: bar("日期", ["金额"], { by: "month" }) }, want: { chart: { "9月": [220] } } },
);

// ---- B31 Japanese bank: お支払金額 / お預り金額 / 差引残高, 円 in cells
const yucho = "取扱日,摘要,お支払金額,お預り金額,差引残高\n2026/09/01,給与,,\"250,000円\",\"300,000円\"\n2026/09/05,カード,\"45,200円\",,\"254,800円\"\n2026/09/10,ATM,\"20,000円\",,\"234,800円\"\n2026/09/12,返金,,\"3,980円\",\"238,780円\"\n2026/10/01,給与,,\"250,000円\",\"488,780円\"\n2026/10/05,カード,\"61,300円\",,\"427,480円\"\n";
cases.push(
  { id: "B31a-yucho-month", file: yucho, ask: { chart: bar("取扱日", ["お支払金額", "お預り金額"], { by: "month" }) }, want: { chart: { "9月": [65200, 253980], "10月": [61300, 250000] } } },
  { id: "B31b-yucho-running", file: yucho, ask: { sheets: calc("累計支出", "累計([お支払金額])") }, want: { col: { 累計支出: [0, 45200, 65200, 65200, 65200, 126500] } } },
  { id: "B31c-yucho-balance-month", file: yucho, ask: { chart: line("取扱日", ["差引残高"], { by: "month" }) }, want: { chart: { "9月": [238780], "10月": [427480] } } },
);

// ---- B32 month names with a year, English, Total row; savings and their running total
const months = "Month,Income,Expenses\nJul-26,3200,2850.40\nAug-26,3200,3010.00\nSep-26,3450,2790.15\nTotal,9850,8650.55\n";
cases.push(
  { id: "B32a-months-savings", file: months, ask: { sheets: calc("Saved", "[Income]-[Expenses]") }, want: { col: { Saved: [349.6, 190, 659.85] }, rows: 3 } },
  { id: "B32b-months-savings-running", file: months, ask: { sheets: calc("Saved to date", "running([Income]-[Expenses])"), chart: line("Month", ["Saved to date"]) }, want: { chart: { "Jul-26": [349.6], "Aug-26": [539.6], "Sep-26": [1199.45] } } },
);

// ---- B33 words about amounts: 约, 元, 左右
const vague = "项目,预计花费\n机票,约3000\n酒店,2400元\n门票,\"1,200\"\n吃饭,2000左右\n";
cases.push({ id: "B33-vague-amounts", file: vague, ask: { chart: pie("项目", ["预计花费"]) }, want: { chart: { 酒店: [2400], 门票: [1200], 机票: [null], 吃饭: [null] } } });

// ---- B34 time sheet: h:mm
const times = "Date,Start,End,Hours\n2026-09-01,09:00,17:30,7:30\n2026-09-02,09:00,18:00,8:00\n2026-09-03,10:00,16:15,5:15\n";
cases.push({ id: "B34-timesheet-hmm", file: times, ask: { chart: bar("Date", ["Hours"]) }, want: { chart: { "2026-09-01": [7.5], "2026-09-02": [8], "2026-09-03": [5.25] } } });

// ---- B35 a ledger of two years as Excel days; only one month
const led = book({ name: "账", rows: [["日期", "项目", "支出"], [D("2025-09-03"), "买菜", 100], [D("2025-10-03"), "买菜", 40], [D("2026-09-05"), "买菜", 300], [D("2026-09-06"), "打车", 20], [D("2026-10-11"), "打车", 55]] });
cases.push(
  { id: "B35a-two-years-month", file: led, ask: { chart: bar("日期", ["支出"], { by: "month" }) }, want: { chart: { "2025年9月": [100], "2025年10月": [40], "2026年9月": [320], "2026年10月": [55] } } },
  { id: "B35b-two-years-only-9", file: led, ask: { chart: bar("项目", ["支出"]), only: { 日期: ["9月"] } }, want: { chart: { 买菜: [300], 打车: [20] } } },
  { id: "B35c-two-years-only-2026-09", file: led, ask: { chart: bar("项目", ["支出"]), only: { 日期: ["2026-09"] } }, want: { chart: { 买菜: [300], 打车: [20] } } },
  { id: "B35d-two-years-only-year", file: led, ask: { sheets: calc("累计", "累计([支出])"), only: { 日期: ["2026"] } }, want: { col: { 累计: [300, 320, 375] } } },
);

// ---- B36 the header once more at a page break, a subtotal in the middle, then a running total
const paged = "日期,项目,金额\n2026-09-01,甲,10\n2026-09-02,乙,20\n本页小计,,30\n日期,项目,金额\n2026-09-03,丙,30\n2026-09-04,丁,40\n本页小计,,70\n合计,,100\n";
cases.push({ id: "B36-paged-running", file: paged, ask: { sheets: calc("累计", "累计([金额])") }, want: { col: { 累计: [10, 30, 60, 100] }, rows: 4 } });

// ---- B37 sep=; with a BOM; B38 a table that begins in B3
cases.push({ id: "B37-sep-line-bom", file: "\uFEFFsep=;\nName;Betrag\nMiete;1.150,00\nStrom;86,40\nInternet;39,99\n", ask: { chart: pie("Name", ["Betrag"]) }, want: { chart: { Miete: [1150], Strom: [86.4], Internet: [39.99] } } });
const off = book({ name: "Sheet1", rows: [[], [null, "2026年水电燃气"], [null, "月份", "水费", "电费", "燃气费"], [null, "7月", 45.5, 310.2, 60], [null, "8月", 52, 388.75, 58.4], [null, "9月", 48.3, 256, 61], [null, "合计", { f: "SUM(C4:C6)", v: 145.8 }, { f: "SUM(D4:D6)", v: 954.95 }, { f: "SUM(E4:E6)", v: 179.4 }]], merges: ["B2:E2"] });
cases.push(
  { id: "B38a-offset-table", file: off, ask: { chart: line("月份", ["水费", "电费", "燃气费"]) }, want: { chart: { "7月": [45.5, 310.2, 60], "8月": [52, 388.75, 58.4], "9月": [48.3, 256, 61] } } },
  { id: "B38b-offset-sum-calc", file: off, ask: { sheets: calc("合计费用", "[水费]+[电费]+[燃气费]"), chart: bar("月份", ["合计费用"]) }, want: { chart: { "7月": [415.7], "8月": [499.15], "9月": [365.3] } } },
);

// ---- B39 weights and things that are not added
const weight = "日期,体重(kg),步数\n2026-09-01,65.2kg,8000\n2026-09-08,64.8kg,10500\n2026-09-15,64.9kg,6200\n2026-10-01,64.1kg,12000\n";
cases.push({ id: "B39-weight-month", file: weight, ask: { chart: line("日期", ["体重", "步数"], { by: "month" }) }, want: { chart: { "9月": [64.9667, 24700], "10月": [64.1, 12000] } } });

// ---- B40 quantities in two units
const qty = "品名,数量\n矿泉水,3箱\n可乐,24瓶\n纸巾,2箱\n牛奶,12瓶\n";
cases.push({ id: "B40-two-units", file: qty, ask: { chart: pie("品名", ["数量"]) }, want: { chart: { 矿泉水: [3], 纸巾: [2], 可乐: [null], 牛奶: [null] } } });

export const BOOKS = cases;
