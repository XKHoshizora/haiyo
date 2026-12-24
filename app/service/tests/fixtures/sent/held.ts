import { book, type Sample } from "./book.ts";

/**
 * The half of the untidy sheets that was written down before sent.ts first ran and not looked at while it was mended: what it makes of a
 * sheet nobody had in mind. (Once run, a sheet that failed is a sheet that was looked at: a new one has to be held back in its place.)
 * Their first run: eight of nine held; the temperatures were right, and written here without the decimal their column shows. The one put in
 * its place (部活会計) found a last row named by another word than any for a total, the one after that (春游) the same again: since then a
 * formula that adds up the rows above, and a last row that is their exact sum, tell a total whatever it is called. The eight at the end
 * (`LATE`) were written after that and run once: five held; of a payroll the line for signatures came as a name; of a till 980円 beside
 * ¥1,280 was left out as another money, and that said; an app's export was right but for the decimals it is shown with. All three are mended.
 */
export const HELD: Sample[] = [
  {
    name: "ja: subtotals between the shops, and a percent beside the amounts",
    file: book({
      name: "売上",
      rows: [
        ["地区", "店舗", "売上（円）", "前年比"],
        ["東日本", "札幌", { n: 1200000, as: "#,##0" }, { n: 1.04, as: "0%" }],
        ["東日本", "仙台", { n: 860000, as: "#,##0" }, { n: 0.97, as: "0%" }],
        ["東日本 小計", null, { n: 2060000, as: "#,##0" }, null],
        ["西日本", "大阪", { n: 2140000, as: "#,##0" }, { n: 1.12, as: "0%" }],
        ["西日本", "福岡", { n: 990000, as: "#,##0" }, { n: 1.01, as: "0%" }],
        ["西日本 小計", null, { n: 3130000, as: "#,##0" }, null],
        ["総合計", null, { n: 5190000, as: "#,##0" }, null],
      ],
    }),
    chart: { kind: "bar", labels: "店舗", values: ["売上"] },
    drawn: { labels: ["札幌", "仙台", "大阪", "福岡"], values: [["1,200,000", "860,000", "2,140,000", "990,000"]] },
    rows: 4,
    cells: { 0: ["東日本", "札幌", 1200000, 104] },
    says: ["第 4、7、8 行是合计"],
    never: ["写的是"],
  },
  {
    name: "en: a bank's delimited text, refunds in brackets, quoted fields, TOTAL below",
    file: 'Date,Description,Amount\n9/3/2026,"Groceries, weekly","$1,200.00"\n9/17/2026,Refund,($300.00)\n10/2/2026,"Desk ""oak""",$89.90\n10/30/2026,Groceries,$410.10\n,TOTAL,"$1,400.00"\n',
    chart: { kind: "bar", labels: "Date", values: ["Amount"], by: "month" },
    drawn: { labels: ["Sep", "Oct"], values: [["900.00", "500.00"]] },
    rows: 4,
    cells: { 1: ["2026-09-17", "Refund", -300], 2: ["2026-10-02", 'Desk "oak"', 89.9] },
    never: ["写的是"],
  },
  {
    name: "zh: no header at all, the columns by their letters",
    file: "苹果,12\n梨,7\n香蕉,20\n",
    chart: { kind: "bar", labels: "A", values: ["B"] },
    drawn: { labels: ["苹果", "梨", "香蕉"], values: [["12", "7", "20"]] },
    rows: 3,
    says: ["没有列名"],
  },
  {
    name: "zh: days as eight digits, 1.2万, 待定 and a dash",
    file: book({
      name: "Sheet1",
      rows: [
        ["编号", "日期", "费用"],
        ["001", 20260805, "1.2万"],
        ["002", 20260820, 3500],
        ["003", 20260911, "待定"],
        ["004", 20260912, "-"],
        ["005", 20260930, "800元"],
      ],
    }),
    chart: { kind: "bar", labels: "日期", values: ["费用"], by: "month" },
    drawn: { labels: ["8月", "9月"], values: [["15,500", "800"]] },
    rows: 5,
    cells: { 0: ["001", "2026-08-05", 12000] },
    says: ["有 1 格不是", "待定"],
  },
  {
    name: "zh: a sheet a month, the second asked for by its name",
    file: book(
      { name: "1月", rows: [["项目", "金额"], ["房租", 3000], ["吃饭", 900]] },
      { name: "2月", rows: [["项目", "金额"], ["房租", 3000], ["吃饭", 1130], ["看病", 260]] },
      { name: "3月", rows: [["项目", "金额"], ["房租", 3000]] },
    ),
    sheets: [{ name: "2月" }],
    chart: { kind: "pie", labels: "项目", values: ["金额"] },
    drawn: { labels: ["房租", "吃饭", "看病"], values: [["3000", "1130", "260"]] },
    rows: 3,
    says: ["用的是「2月」表", "「1月」「3月」"],
  },
  {
    name: "en: temperatures of days, put together by month: an average, never a sum",
    file: "Date,Temp (°C),Rain (mm)\n2026-06-01,20.5,0\n2026-06-02,21.5,3\n2026-07-01,27,0\n2026-07-02,28,1\n2026-07-03,29,0\n",
    chart: { kind: "line", labels: "Date", values: ["Temp"], by: "month" },
    drawn: { labels: ["Jun", "Jul"], values: [["21.0", "28.0"]] },
    rows: 5,
  },
  {
    name: "ja: quarters above, months below, the shop's title over both rows, 全体 at the end",
    file: book({
      name: "来客数",
      merges: ["A2:A3", "B2:C2", "D2:E2"],
      rows: [
        ["2026年度 来客数"],
        ["店舗", "第1四半期", null, "第2四半期", null],
        [null, "4月", "5月", "7月", "8月"],
        ["本店", 410, 395, 502, 610],
        ["駅前店", 220, 240, 260, 281],
        ["全体", 630, 635, 762, 891],
      ],
    }),
    // (全体 is no word the code knows for certain: drawn first, and told to be the sum of those above; the model leaves it out.)
    chart: { kind: "bar", labels: "店舗", values: ["7月", "8月"] },
    without: ["全体"],
    drawn: { labels: ["本店", "駅前店"], values: [["502", "260"], ["610", "281"]] },
    rows: 2,
    columns: ["店舗", "4月", "5月", "7月", "8月"],
    says: ["写着「全体」的去掉了 1 行（第 6 行）"],
  },
  {
    name: "zh: a table beside another with an empty column between, shares that make a hundred",
    file: book({
      name: "占比",
      rows: [
        ["来源", "比例", null, "负责人", "电话"],
        ["搜索", { n: 0.42, as: "0%" }, null, "小川", "138-0000-0000"],
        ["朋友介绍", { n: 0.33, as: "0%" }, null, "阿离", "139-0000-0000"],
        ["广告", { n: 0.25, as: "0%" }, null, "团子", "137-0000-0000"],
      ],
    }),
    chart: { kind: "pie", labels: "来源", values: ["比例"] },
    drawn: { labels: ["搜索", "朋友介绍", "广告"], values: [["42%", "33%", "25%"]] },
    rows: 3,
    columns: ["来源", "比例"],
  },
  {
    name: "zh: a balance by month is that of its latest day, not added up, and that is told",
    file: book({
      name: "账户",
      rows: [
        ["日期", "支出", "余额"],
        [{ day: "2026-09-01" }, 100, 900],
        [{ day: "2026-09-09" }, 50, 850],
        [{ day: "2026-10-02" }, 200, 650],
      ],
    }),
    chart: { kind: "line", labels: "日期", values: ["余额"], by: "month" },
    drawn: { labels: ["9月", "10月"], values: [["850", "650"]] },
    says: ["按月取最后一天"],
  },
  {
    name: "ja: an empty column at the left, days of 令和, a loss with ▲, full-width digits, a note in the middle and one at the end",
    file: book({
      name: "部活会計",
      merges: ["B1:E1"],
      rows: [
        [null, "吹奏楽部　会計報告"],
        [],
        [null, "日付", "内容", "収支（円）", "担当"],
        [null, "令和8年4月10日", "部費", "４８，０００", "小川"],
        [null, "令和8年4月22日", "楽譜", "▲6,500", "阿部"],
        [null, "※5月分から担当が変わりました"],
        [null, "令和8年5月3日", "弦の修理", "▲12,300", "森"],
        [null, "令和8年5月20日", "寄付", "10,000", "森"],
        [null, "差引残高", null, "39,200"],
        [],
        [null, "注）領収書は顧問が保管"],
      ],
    }),
    chart: { kind: "bar", labels: "日付", values: ["収支"], by: "month" },
    // (What is left, 差引残高, stands in no month. It stays in the new table, and is told.)
    drawn: { labels: ["4月", "5月"], values: [["41,500", "-2,300"]] },
    rows: 5,
    says: ["第 9 行，如「差引残高」", "第 9 行（「差引残高」）的「収支（円）」正好是上面几行加起来的数"],
    columns: ["日付", "内容", "収支（円）", "担当"],
    cells: { 1: ["2026-04-22", "楽譜", -6500, "阿部"] },
  },
  {
    name: "zh: a class trip split over two blocks, the header repeated, a price and a count and an amount worked out by formulas, one without a value",
    file: book({
      name: "春游",
      merges: ["A1:D1"],
      rows: [
        ["三班春游采购（初稿）"],
        ["东西", "单价", "数量", "小计（元）"],
        ["矿泉水", { n: 1.5, as: "0.00" }, 48, { f: "B3*C3", v: 72, as: "0.00" }],
        ["面包", { n: 4, as: "0.00" }, 45, { f: "B4*C4", v: 180, as: "0.00" }],
        ["防晒霜", { n: 39.9, as: "0.00" }, 2, { f: "B5*C5", as: "0.00" }],
        [],
        ["东西", "单价", "数量", "小计（元）"],
        ["门票", { n: 20, as: "0.00" }, 45, { f: "B8*C8", v: 900, as: "0.00" }],
        ["大巴", { n: 1200, as: "#,##0.00" }, 1, { f: "B9*C9", v: 1200, as: "#,##0.00" }],
        ["总共", null, null, { f: "SUM(D3:D9)", v: 2431.8, as: "#,##0.00" }],
      ],
    }),
    chart: { kind: "bar", labels: "东西", values: ["小计"] },
    drawn: { labels: ["矿泉水", "面包", "防晒霜", "门票", "大巴"], values: [["72.00", "180.00", "", "900.00", "1,200.00"]] },
    rows: 5,
    cells: { 3: ["门票", 20, 45, 900] },
    says: ["有 1 格是公式", "第 10 行是合计"],
  },
];

/** Written when everything was thought to be done, and run once. */
export const LATE: Sample[] = [
  {
    name: "zh: a payment app's own export: lines of words above and below, spaces around every field, a minus nobody wrote, times with seconds",
    file:
      "支付记录明细查询\n账号:[xiaochuan@example.com]\n起始日期:[2026-08-01 00:00:00]    终止日期:[2026-09-30 23:59:59]\n---------------------------------交易记录明细列表------------------------------------\n" +
      "交易创建时间         ,交易对方      ,商品名称      ,金额（元）,收/支 ,交易状态 ,\n" +
      "2026-09-21 12:01:33 ,面馆        ,午饭        ,28.50 ,支出 ,交易成功 ,\n2026-09-03 08:15:02 ,地铁        ,车票        ,6.00 ,支出 ,交易成功 ,\n2026-08-30 20:44:10 ,书店        ,书          ,113.20 ,支出 ,交易成功 ,\n2026-08-02 09:00:00 ,超市        ,米和油      ,1240.00 ,支出 ,交易成功 ,\n" +
      "------------------------------------------------------------------------------------\n共4笔记录\n导出时间:[2026-10-01 10:00:00]    用户:小川\n",
    chart: { kind: "bar", labels: "交易创建时间", values: ["金额"], by: "month" },
    drawn: { labels: ["8月", "9月"], values: [["1353.20", "34.50"]] },
    rows: 4,
  },
  {
    name: "en: times with a.m. and p.m., dollars as text, a column without a title, Grand Total",
    file: 'Timestamp,Name,,Paid\n9/3/2026 2:05:22 PM,Ann,x,$12.50\n9/14/2026 9:12:00 AM,Bob,,"$1,030.00"\n10/1/2026 8:00:00 AM,Cy,x,$7.25\nGrand Total,,,"$1,049.75"\n',
    chart: { kind: "line", labels: "Timestamp", values: ["Paid"], by: "month" },
    drawn: { labels: ["Sep", "Oct"], values: [["1,042.50", "7.25"]] },
    rows: 3,
    never: ["写的是"],
  },
  {
    name: "ja: a household's year, a column a month and one of totals: the totals' column is what is asked for",
    file: book({
      name: "家計簿",
      rows: [
        ["費目", "1月", "2月", "3月", "合計"],
        ["家賃", 82000, 82000, 82000, { f: "SUM(B2:D2)", v: 246000 }],
        ["食費", 41200, 38900, 44050, { f: "SUM(B3:D3)", v: 124150 }],
        ["光熱費", 15300, 16800, 12100, { f: "SUM(B4:D4)", v: 44200 }],
        ["合計", { f: "SUM(B2:B4)", v: 138500 }, { f: "SUM(C2:C4)", v: 137700 }, { f: "SUM(D2:D4)", v: 138150 }, { f: "SUM(E2:E4)", v: 414350 }],
      ],
    }),
    chart: { kind: "pie", labels: "費目", values: ["合計"] },
    drawn: { labels: ["家賃", "食費", "光熱費"], values: [["246000", "124150", "44200"]] },
    rows: 3,
    cells: { 1: ["食費", 41200, 38900, 44050, 124150] },
  },
  {
    name: "zh: a pivot table put out as values: 行标签, 求和项, (空白) and 总计",
    file: book({
      name: "Sheet2",
      rows: [[], [], ["行标签", "求和项:金额", "计数项:单号"], ["华东", { n: 32100.5, as: "#,##0.00" }, 12], ["华南", { n: 9800, as: "#,##0.00" }, 5], ["(空白)", { n: 120, as: "#,##0.00" }, 1], ["总计", { n: 42020.5, as: "#,##0.00" }, 18]],
    }),
    chart: { kind: "bar", labels: "行标签", values: ["求和项:金额"] },
    drawn: { labels: ["华东", "华南", "(空白)"], values: [["32,100.50", "9,800.00", "120.00"]] },
    rows: 3,
  },
  {
    name: "en: answers of a survey, shares as text, two questions one under the other: the second is asked for",
    file: book({
      name: "Results",
      rows: [["Q1. How did you hear of us?"], ["Answer", "People", "Share"], ["Friend", 30, "60%"], ["Search", 20, "40%"], ["Total", 50, "100%"], [], ["Q2. Would you come again?"], ["Reply", "Votes", "Part"], ["Yes", 41, "82%"], ["No", 3, "6%"], ["Not sure", 6, "12%"], ["Total", 50, "100%"]],
    }),
    chart: { kind: "pie", labels: "Reply", values: ["Part"] },
    drawn: { labels: ["Yes", "Not sure", "No"], values: [["82%", "12%", "6%"]] },
    rows: 3,
  },
  {
    name: "zh: a payroll, two rows of titles, the department in merged cells at the left, what is paid at the right",
    file: book({
      name: "9月工资",
      merges: ["A1:F1", "A2:A3", "B2:B3", "C2:D2", "E2:E3", "A4:A5", "A6:A8"],
      rows: [
        ["2026年9月工资表"],
        ["部门", "姓名", "应发", null, "实发"],
        [null, null, "基本", "加班", null],
        ["行政", "小川", 6000, 300, { n: 5880.4, as: "#,##0.00" }],
        [null, "阿离", 6200, null, { n: 5790, as: "#,##0.00" }],
        ["技术", "团子", 11000, 1200, { n: 10890.55, as: "#,##0.00" }],
        [null, "米粒", 9800, 0, { n: 8954, as: "#,##0.00" }],
        [null, "豆包", 10400, 600, { n: 9905.05, as: "#,##0.00" }],
        ["合计", null, 43400, 2100, { n: 41420, as: "#,##0.00" }],
        ["制表：财务", null, null, null, "审核："],
      ],
    }),
    chart: { kind: "bar", labels: "部门", values: ["实发"] },
    drawn: { labels: ["行政", "技术"], values: [["11,670.40", "29,749.60"]] },
    rows: 5,
    cells: { 4: ["技术", "豆包", 10400, 600, 9905.05] },
  },
  {
    name: "ja: a CSV of a shop's till, yen signs and 円, a cancelled one in minus, days as 2026年9月3日(木)",
    file: "売上日,品名,点数,金額\n2026年9月3日(木),クッキー,2,\"¥1,280\"\n2026年9月5日(土),紅茶,1,980円\n2026年10月1日(木),クッキー,-1,-¥640\n2026年10月2日(金),詰め合わせ,3,\"¥9,600\"\n",
    chart: { kind: "line", labels: "売上日", values: ["金額"], by: "month" },
    drawn: { labels: ["9月", "10月"], values: [["2,260", "8,960"]] },
    rows: 4,
    cells: { 2: ["2026-10-01", "クッキー", -1, -640] },
  },
  {
    name: "en: a running log with weights: rows of one day apart, units in every cell, a remark that is no number",
    file: "Day,Weight,Run\nMon 3 Aug 2026,71.2 kg,5 km\nWed 5 Aug 2026,70.9 kg,rest\nFri 7 Aug 2026,71 kg,8.5 km\nSun 6 Sep 2026,69.8 kg,12 km\n",
    chart: { kind: "bar", labels: "Day", values: ["Run"], by: "month" },
    drawn: { labels: ["Aug", "Sep"], values: [["13.5", "12.0"]] },
    rows: 4,
    says: ["有 1 格不是", "rest"],
  },
];
