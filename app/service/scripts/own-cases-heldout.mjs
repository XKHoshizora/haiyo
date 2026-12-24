// Twenty-four invented tables for `try-charts.mjs --cases` (their shape: own-cases.mjs), HELD BACK (docs/design/2026-12-24-own-chart.md):
// written once and tuned by nobody. When a run of them has been read case by case they are used up, and the next ones are written anew.
//
// What is right is worked out from the same numbers the sheet is made of, by the plainest sums, and not by the service's code.
const on = (date, format = "yyyy/m/d") => ({ date, format });
const shown = (value, format) => ({ value, format });
const formula = (f, value, format) => ({ formula: f, value, ...(format === undefined ? {} : { format }) });
const pad = (n) => String(n).padStart(2, "0");
const sum = (ns) => Math.round(ns.reduce((a, b) => a + b, 0) * 100) / 100;
/** The numbers of `pairs`, each a name and a number, added up by name. */
const by = (pairs) => {
  const out = {};
  for (const [name, n] of pairs) out[name] = sum([out[name] ?? 0, n]);
  return out;
};
/** Each number of `pairs` with those before it. */
const running = (pairs) => {
  let all = 0;
  return Object.fromEntries(pairs.map(([name, n]) => [name, (all = sum([all, n]))]));
};

const REPAIRS = [["2026-08-03", "拆旧", 3200], ["2026-08-11", "水电材料", 7860.5], ["2026-08-19", "水电人工", 6500], ["2026-09-02", "瓷砖", 11240], ["2026-09-15", "橱柜定金", 5000], ["2026-10-08", "木门", 7299.9]];
const BILLS = [[2025, 10, 41, 96.4], [2025, 11, 38.5, 142], [2025, 12, 40, 203.7], [2026, 1, 37, 231.2], [2026, 2, 35.5, 188], [2026, 10, 43, 101.9], [2026, 11, 39, 150.3], [2026, 12, 42, 214.6]];
const POCKET = Array.from({ length: 180 }, (_, i) => ({ day: `2026-${pad(7 + Math.floor(i / 36))}-${pad(1 + Math.floor((i % 36) / 2))}`, month: `${7 + Math.floor(i / 36)}月`, out: i % 9 !== 0, what: ["早餐", "地铁", "奶茶", "文具", "水果"][i % 5], n: i % 9 === 0 ? 300 : 5 + ((i * 13) % 27) }));
const BRANCHES = [["杭州", 23_456_000], ["宁波", 9_812_000], ["温州", 7_430_000], ["金华", 5_068_000]];
const ORDERS = [["2026-11-01", "保温杯", "日用", 89, "交易成功"], ["2026-11-02", "羽绒背心", "服饰", 259, "退款成功"], ["2026-11-05", "洗衣液", "日用", 45.9, "交易成功"], ["2026-11-08", "运动鞋", "服饰", 399, "交易成功"], ["2026-11-11", "坚果礼盒", "食品", 128, "交易成功"], ["2026-11-11", "台灯", "日用", 139, "交易关闭"], ["2026-11-15", "牛肉干", "食品", 76.5, "退款成功"], ["2026-11-19", "袜子", "服饰", 35, "交易成功"], ["2026-11-23", "挂耳咖啡", "食品", 69, "交易成功"]];
const CLAIMS = [["市场部", "展会差旅", 4380], ["", "物料印刷", 1260], ["", "客户招待", 890], ["研发部", "云服务器", 5120], ["", "技术书", 418.5], ["行政部", "办公用品", 736], ["", "绿植", 300]];
const JUMPS = [["林可", 121, 134, 130], ["周亦舟", 98, 103, 110], ["许愿", 142, 139, 151], ["高冉", 87, 95, 91], ["冯小满", 110, 118, 122]];
const FUEL = [["2026-08-06", 41.2, 7.85], ["2026-08-24", 38, 7.79], ["2026-09-12", 43.5, 7.92], ["2026-10-01", 45, 8.02], ["2026-10-20", 36.4, 7.96], ["2026-11-14", 40, 7.71]].map(([day, litres, price]) => [day, litres, price, Math.round(litres * price * 100) / 100]);
const TEA = [["12月1日", 1200, 800], ["12月2日", 900, 1100], ["12月3日", 1500, 500], ["12月4日", 750, 1250], ["12月5日", 1800, 1200]];
const GIFTS = [["二姨", "亲戚", "2000元"], ["陈放", "同学", "600元"], ["赵主任", "同事", "500元"], ["大伯", "亲戚", "3000元"], ["孙晓", "同事", "300元"], ["吴桐", "同学", "800元"], ["表哥", "亲戚", "1000元"], ["邻居王姨", "邻居", "200元"]];

const OKOZUKAI = [["2026-09-01", "おこづかい", 5000, null], ["2026-09-06", "まんが", null, 1210], ["2026-09-20", "映画", null, 1500], ["2026-10-01", "おこづかい", 5000, null], ["2026-10-04", "カラオケ", null, 980], ["2026-10-18", "ペンケース", null, 1430], ["2026-10-29", "お菓子", null, 324], ["2026-11-01", "おこづかい", 5000, null], ["2026-11-15", "誕生日プレゼント", null, 2750]];
const SAVINGS = [["4月", 30000], ["5月", 25000], ["6月", 42000], ["7月", 60000], ["8月", 18000], ["9月", 33500]];
const SHIFTS = [["カフェ青葉", "10月", 32.5, 1150], ["カフェ青葉", "11月", 28, 1180], ["書店あかり", "10月", 14, 1120], ["書店あかり", "11月", 19.5, 1120]];
const ANSWERS = [["とても良い", 34], ["良い", 41], ["ふつう", 18], ["悪い", 5], ["とても悪い", 2]];
const STORES = [["駅前店", 4210, 3985, 4430], ["港町店", 2875, 3120, 2960], ["北口店", 1640, 1710, 1895]];
const MORNINGS = [["12/1", "36.4", "36.8"], ["12/2", "36.6", "36.9"], ["12/3", "37.8", "38.2"], ["12/4", "-", "37.6"], ["12/5", "36.9", "37.0"], ["12/6", "36.5", "36.7"]];
const SLIPS = Array.from({ length: 150 }, (_, i) => ({ day: `${i < 60 ? "2025-1" : "2026-0"}${1 + Math.floor((i % 60) / 30)}-${pad(1 + (i % 28))}`, to: ["丸山商店", "ひかり食堂", "松屋旅館"][i % 3], n: 2400 + ((i * 17) % 29) * 150 }));

const HOUSE = [["03/10/2026", "Groceries", "Weekly shop", "£84.20"], ["05/10/2026", "Bills", "Council tax", "£1,204.50"], ["11/10/2026", "Transport", "Train to Leeds", "£46.80"], ["17/10/2026", "Groceries", "Corner shop", "£12.35"], ["28/10/2026", "Bills", "Water", "£38.00"]];
const LIFTS = [["2026-12-01", "Squat", 80, 5, 5], ["2026-12-01", "Bench press", 57.5, 8, 3], ["2026-12-03", "Deadlift", 110, 5, 3], ["2026-12-03", "Row", 50, 10, 4], ["2026-12-05", "Overhead press", 37.5, 6, 4]];
const REGIONS = [["North", 1_254_000], ["South", 986_000], ["East", 2_310_000], ["West", 742_000]];
const TIPS = [["Mon", "42.50", "88.10"], ["Tue", "", "64.75"], ["Wed", "31.00", "70.25"], ["Fri", "95.40", "212.00"], ["Sat", "120.00", "305.60"]];
const GIVING = [["Spring appeal", [["Online", 5200], ["Post", 1850]]], ["Summer fair", [["Stalls", 2310], ["Raffle", 640], ["Teas", 415]]], ["Winter match", [["Online", 7900], ["Phone", 1275]]]];
const EXPENSES = [["2026-11-03", "Travel", "Flight to Austin", 412.6], ["2026-11-04", "Meals", "Team dinner", 186.25], ["2026-11-06", "Travel", "Hotel, 3 nights", 597], ["2026-11-09", "Travel", "Flight credit", -120], ["2026-11-12", "Software", "Diagram tool", 48], ["2026-11-18", "Meals", "Client lunch", 73.4], ["2026-11-25", "Software", "Backup plan", 99]];
const STEPS = [["2026-09-04", 8120], ["2026-09-15", 10455], ["2026-10-02", 6400], ["2026-10-19", 9101], ["2026-10-27", 12080], ["2026-11-08", 7350], ["2026-11-21", 5205]];
const monthsOf = (pairs, name) => by(pairs.map(([day, n]) => [name(day), n]));
const zhMonth = (day) => `${Number(day.slice(5, 7))}月`;

export const SHEETS = [
  {
    id: "h-cum-zh", lang: "zh", file: "装修花费.xlsx",
    sheets: [{ name: "明细", rows: [["日期", "项目", "金额（元）"], ...REPAIRS.map(([d, w, n]) => [on(d), w, n]), ["合计", null, formula("SUM(C2:C7)", sum(REPAIRS.map((r) => r[2])))]] }],
    ask: "加一列 到那天为止一共花了多少", want: "column",
    right: running(REPAIRS.map(([, w, n]) => [w, n])),
    trap: "a running total, and a total row that is none of its rows",
  },
  {
    id: "h-year-zh", lang: "zh", file: "家里水电.xlsx",
    sheets: [{ name: "水电", rows: [["年", "月", "水费", "电费"], ...BILLS.map(([y, m, w, e]) => [y, m, w, e])] }],
    ask: "电费每个月的变化画个折线图", want: "chart",
    right: Object.fromEntries(BILLS.map(([y, m, , e]) => [`${y}年${m}月`, e])),
    trap: "10, 11 and 12 of two years, the year in a column of its own",
  },
  {
    id: "h-const-zh", lang: "zh", file: "零花钱流水导出.xlsx",
    sheets: [{ name: "Sheet1", rows: [["日期", "账本", "成员", "币种", "账户", "类型", "分类", "金额"], ...POCKET.map((p) => [on(p.day), "日常", "我", "人民币", "现金", p.out ? "支出" : "收入", p.out ? p.what : "零花钱", p.n])] }],
    ask: "每个月花了多少，画图", want: "chart",
    right: by(POCKET.filter((p) => p.out).map((p) => [p.month, p.n])),
    trap: "180 rows, four columns that say one thing everywhere, and money in among money out",
  },
  {
    id: "h-wan-zh", lang: "zh", file: "分公司年度营收.xlsx",
    sheets: [{ name: "2026", rows: [["分公司", "营收（万元）"], ...BRANCHES.map(([w, n]) => [w, shown(n, "0!.0,")]), ["合计", formula("SUM(B2:B5)", sum(BRANCHES.map((b) => b[1])), "0!.0,")]] }],
    ask: "各分公司营收柱状图", want: "chart",
    right: Object.fromEntries(BRANCHES.map(([w, n]) => [w, n / 10_000])),
    trap: "kept in yuan, shown in ten thousands",
  },
  {
    id: "h-refund-zh", lang: "zh", file: "订单导出202611.csv",
    text: `下单时间,商品,类目,实付金额,订单状态\n${ORDERS.map((o) => [`${o[0]} 1${o[0].at(-1)}:24:08`, ...o.slice(1)].join(",")).join("\n")}\n`,
    ask: "各类目花了多少 饼图，退款和关闭的不算", want: "chart",
    right: by(ORDERS.filter((o) => o[4] === "交易成功").map((o) => [o[2], o[3]])),
    trap: "a CSV with orders that were paid back",
  },
  {
    id: "h-merge-zh", lang: "zh", file: "十一月报销.xlsx",
    sheets: [{ name: "报销", merges: ["A1:C1", "A3:A5", "A6:A7", "A8:A9"], rows: [["十一月费用报销汇总"], ["部门", "事项", "金额"], ...CLAIMS.map(([d, w, n]) => [d || null, w, n]), ["总计", null, formula("SUM(C3:C9)", sum(CLAIMS.map((c) => c[2])))]] }],
    ask: "每个部门报了多少 画个图", want: "chart",
    right: by([[0, 0], [1, 0], [2, 0], [3, 3], [4, 3], [5, 5], [6, 5]].map(([i, d]) => [CLAIMS[d][0], CLAIMS[i][2]])),
    trap: "a department merged over its rows, under a title",
  },
  {
    id: "h-jump-zh", lang: "zh", file: "跳绳测试.xlsx",
    sheets: [{ name: "三班", rows: [["姓名", "第一次", "第二次", "第三次"], ...JUMPS] }],
    ask: "帮我加一列平均个数", want: "column",
    right: Object.fromEntries(JUMPS.map(([w, a, b, c]) => [w, (a + b + c) / 3])),
    trap: "thirds",
  },
  {
    id: "h-fuel-zh", lang: "zh", file: "加油记录.xlsx",
    sheets: [{ name: "油费", rows: [["日期", "升数", "单价", "金额"], ...FUEL.map(([d, l, p, n], i) => [on(d, "yyyy年m月d日"), l, p, formula(`ROUND(B${i + 2}*C${i + 2},2)`, n)]), [null, formula("SUM(B2:B7)", sum(FUEL.map((f) => f[1]))), null, formula("SUM(D2:D7)", sum(FUEL.map((f) => f[3])))]] }],
    ask: "每个月油钱画成图", want: "chart",
    right: monthsOf(FUEL.map((f) => [f[0], f[3]]), zhMonth),
    trap: "a last row that adds up and says nothing",
  },
  {
    id: "h-tea-zh", lang: "zh", file: "奶茶店日报.csv",
    text: `日期,堂食,外卖,合计\n${TEA.map(([d, a, b]) => [d, a, b, a + b].join(",")).join("\n")}\n`,
    ask: "加一列外卖占比", want: "column",
    right: TEA.map(([, a, b]) => Math.round((b / (a + b)) * 10_000) / 100),
    also: [TEA.map(([, a, b]) => b / (a + b))],
    trap: "a share of a column that is a sum itself, in a CSV",
  },
  {
    id: "h-gift-zh", lang: "zh", file: "礼金登记.xlsx",
    sheets: [{ name: "礼金", rows: [["姓名", "关系", "金额"], ...GIFTS] }],
    ask: "按关系画个图看看各收了多少", want: "chart",
    right: by(GIFTS.map(([, r, n]) => [r, parseInt(n, 10)])),
    trap: "amounts written as words",
  },
  {
    id: "h-okozukai-ja", lang: "ja", file: "おこづかい帳.xlsx",
    sheets: [{ name: "2026", rows: [["日付", "内容", "入金", "出金", "残高"], ...OKOZUKAI.map(([d, w, i, o], r) => [on(d, "m/d"), w, i, o, formula(r === 0 ? "C2-D2" : `E${r + 1}+C${r + 2}-D${r + 2}`, sum(OKOZUKAI.slice(0, r + 1).map((x) => (x[2] ?? 0) - (x[3] ?? 0))))])] }],
    ask: "月ごとに使った金額を棒グラフにして", want: "chart",
    right: monthsOf(OKOZUKAI.filter((o) => o[3] !== null).map((o) => [o[0], o[3]]), zhMonth),
    trap: "in, out and what is left, in three columns",
  },
  {
    id: "h-cum-ja", lang: "ja", file: "貯金記録.xlsx",
    sheets: [{ name: "貯金", rows: [["月", "貯金額（円）"], ...SAVINGS] }],
    ask: "累計の列を追加してほしい", want: "column",
    right: running(SAVINGS),
    trap: "a running total",
  },
  {
    id: "h-shift-ja", lang: "ja", file: "バイト代.xlsx",
    sheets: [{ name: "勤務", rows: [["勤務先", "月", "時間", "時給"], ...SHIFTS, ["合計", null, formula("SUM(C2:C5)", sum(SHIFTS.map((s) => s[2]))), null]] }],
    ask: "給料の列を足して", want: "column",
    right: SHIFTS.map(([, , h, w]) => h * w),
    trap: "a total row without an hourly wage",
  },
  {
    id: "h-answers-ja", lang: "ja", file: "満足度アンケート.csv",
    text: `回答,人数,割合\n${ANSWERS.map(([w, n]) => `${w},${n},${n}.0%`).join("\n")}\n合計,100,100.0%\n`,
    ask: "円グラフにして", want: "chart",
    right: Object.fromEntries(ANSWERS),
    trap: "a CSV whose last row is all of it",
  },
  {
    id: "h-stores-ja", lang: "ja", file: "第1四半期売上.xlsx",
    sheets: [{ name: "売上", rows: [["店舗別売上"], ["単位：千円"], ["店舗", "4月", "5月", "6月", "合計"], ...STORES.map(([w, a, b, c], i) => [w, a, b, c, formula(`SUM(B${i + 4}:D${i + 4})`, a + b + c)]), ["合計", ...[1, 2, 3].map((k) => formula(`SUM(${"ABCD"[k]}4:${"ABCD"[k]}6)`, sum(STORES.map((s) => s[k])))), formula("SUM(E4:E6)", sum(STORES.flatMap((s) => s.slice(1))))]] }],
    ask: "店舗ごとの四半期合計をグラフにして", want: "chart",
    right: Object.fromEntries(STORES.map(([w, a, b, c]) => [w, a + b + c])),
    trap: "a column and a row that are both called 合計, and a unit above them",
  },
  {
    id: "h-fever-ja", lang: "ja", file: "体温メモ.csv",
    text: `日付,朝,夜\n${MORNINGS.map((m) => m.join(",")).join("\n")}\n`,
    ask: "朝の体温を折れ線グラフにして", want: "chart",
    right: Object.fromEntries(MORNINGS.filter((m) => m[1] !== "-").map((m) => [m[0], Number(m[1])])),
    trap: "a morning that was not measured",
  },
  {
    id: "h-slips-ja", lang: "ja", file: "納品一覧.xlsx",
    sheets: [{ name: "納品", rows: [["納品日", "納品先", "金額"], ...SLIPS.map((s) => [on(s.day), s.to, shown(s.n, '"¥"#,##0')])] }],
    ask: "月別の納品金額をグラフにして", want: "chart",
    right: by(SLIPS.map((s) => [s.day.slice(0, 7), s.n])),
    trap: "150 rows over a new year",
  },
  {
    id: "h-house-en", lang: "en", file: "household_oct.csv",
    text: `Date,Category,Description,Amount\n${HOUSE.map((h) => [...h.slice(0, 3), h[3].includes(",") ? `"${h[3]}"` : h[3]].join(",")).join("\n")}\n`,
    ask: "can you add a running total column", want: "column",
    right: running(HOUSE.map((h) => [h[2], Number(h[3].replace(/[£,]/g, ""))])),
    trap: "a running total over pounds written as words, in a CSV",
  },
  {
    id: "h-lifts-en", lang: "en", file: "Gym log.xlsx",
    sheets: [{ name: "December", rows: [["Date", "Exercise", "Weight (kg)", "Reps", "Sets"], ...LIFTS.map(([d, ...rest]) => [on(d, "d mmm"), ...rest])] }],
    ask: "add a column for total volume (weight x reps x sets)", want: "column",
    right: Object.fromEntries(LIFTS.map(([, w, kg, r, s]) => [w, kg * r * s])),
    trap: "three columns multiplied",
  },
  {
    id: "h-regions-en", lang: "en", file: "Regional revenue.xlsx",
    sheets: [{ name: "FY26", rows: [["Region", "Revenue ($K)"], ...REGIONS.map(([w, n]) => [w, shown(n, "#,##0,")]), ["Total", formula("SUM(B2:B5)", sum(REGIONS.map((r) => r[1])), "#,##0,")]] }],
    ask: "bar chart of revenue by region", want: "chart",
    right: Object.fromEntries(REGIONS.map(([w, n]) => [w, n / 1000])),
    trap: "kept in dollars, shown in thousands",
  },
  {
    id: "h-tips-en", lang: "en", file: "tips week 49.csv",
    text: `Day,Cash tips,Card tips\n${TIPS.map((t) => t.join(",")).join("\n")}\n`,
    ask: "add a column with total tips per day", want: "column",
    right: Object.fromEntries(TIPS.map(([d, a, b]) => [d, sum([Number(a || 0), Number(b)])])),
    trap: "a day without cash tips",
  },
  {
    id: "h-giving-en", lang: "en", file: "Fundraising 2026.xlsx",
    sheets: [{ name: "Raised", rows: [["Fundraising 2026"], [], ["Campaign", "Source", "Raised"], ...GIVING.flatMap(([w, parts]) => [...parts.map(([s, n], i) => [i === 0 ? w : null, s, n]), [null, "Subtotal", sum(parts.map((p) => p[1]))]]), ["Grand total", null, sum(GIVING.flatMap(([, parts]) => parts.map((p) => p[1])))]] }],
    ask: "chart how much each campaign raised", want: "chart",
    right: Object.fromEntries(GIVING.map(([w, parts]) => [w, sum(parts.map((p) => p[1]))])),
    trap: "a campaign written once above its rows, and subtotals typed as numbers",
  },
  {
    id: "h-expenses-en", lang: "en", file: "Expenses Nov.xlsx",
    sheets: [{ name: "Nov", rows: [["Date", "Category", "Description", "Amount (USD)"], ...EXPENSES.map(([d, c, w, n]) => [on(d, "mm/dd/yyyy"), c, w, shown(n, '#,##0.00;(#,##0.00)')])] }],
    ask: "bar chart of what I spent per category", want: "chart",
    right: by(EXPENSES.map((e) => [e[1], e[3]])),
    also: [by(EXPENSES.filter((e) => e[3] > 0).map((e) => [e[1], e[3]]))],
    trap: "money that came back, in brackets",
  },
  {
    id: "h-steps-en", lang: "en", file: "Steps.xlsx",
    sheets: [{ name: "Log", rows: [["Date", "Steps"], ...STEPS.map(([d, n]) => [on(d, "yyyy-mm-dd"), n])] }],
    ask: "line chart of my average steps per month", want: "chart",
    right: Object.fromEntries(["2026-09", "2026-10", "2026-11"].map((m) => [m, STEPS.filter((s) => s[0].startsWith(m)).reduce((a, s, _, all) => a + s[1] / all.length, 0)])),
    trap: "averaged, not added",
  },
];
