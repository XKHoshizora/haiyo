// Ten invented requests about a table the person sent themselves (docs/design/2026-12-24-own-chart.md), for `try-charts.mjs --own`: the
// half to tune by. The other half is own-charts-heldout.mjs, which nobody opens while a word of the tool is being changed.
//
// `files`: what the person sent: a workbook's pages as tests/fixtures/sent/book.ts takes them, or a delimited text. `expects`: the kinds of
// chart a turn may end with, or null for none. `shows`: numbers the picture has to print, each added up here by hand and not by the
// service. `showsOr`: the numbers of another answer that is right too. `column`: the numbers of the column asked for, in the order of the rows,
// which the new file has to hold.

const day = (d) => ({ day: d });
const cash = (n) => ({ n, as: "#,##0.00" });
export const LEDGER = {
  name: "家里的账.xlsx",
  pages: [
    {
      name: "2026",
      merges: ["A1:C1"],
      rows: [
        ["小川家的账本"],
        [],
        ["日期", "项目", "支出（元）"],
        [day("2026-08-04"), "房租", cash(3200)],
        [day("2026-08-19"), "牙医", cash(460.5)],
        [day("2026-09-04"), "房租", cash(3200)],
        [day("2026-09-12"), "火车票", cash(218)],
        [day("2026-09-26"), "猫粮", cash(139.9)],
        [day("2026-10-04"), "房租", cash(3200)],
        [day("2026-10-17"), "羽绒服", cash(899)],
        ["合计", null, { f: "SUM(C4:C10)", v: 11317.4, as: "#,##0.00" }],
      ],
    },
  ],
};
const text = (name, lines) => ({ name, text: `${lines.join("\n")}\n` });
/** 420 rows, more than one page of `read_file`: 1.10, 2.10 … by turns, ten days a month. */
const LONG = Array.from({ length: 420 }, (_, i) => ({ month: 1 + (i % 6), date: `2026-0${1 + (i % 6)}-${String(1 + (i % 10)).padStart(2, "0")}`, cents: 110 + 100 * (i % 37) }));
const sums = (rows, months) => months.map((m) => rows.reduce((n, r) => (r.month === m ? n + r.cents : n), 0) / 100);

export const OWN = [
  { id: "ledger-zh", lang: "zh", files: [LEDGER], ask: "把每个月的支出画成图", then: [], expects: [["bar", "line"]], by: "month", shows: [3660.5, 3557.9, 4099] },
  {
    id: "share-ja",
    lang: "ja",
    files: [{ name: "家計.xlsx", pages: [{ name: "11月", rows: [["費目", "金額（円）", "メモ"], ["家賃", 78000, null], ["食費", 41200, "外食込み"], ["光熱費", 15300, null], ["通信費", 6980, null], ["合計", 141480, null]] }] }],
    ask: "費目ごとの割合がわかる円グラフにして",
    then: [],
    expects: [["pie"]],
    shows: [78000, 41200, 15300, 6980],
  },
  {
    id: "weight-en",
    lang: "en",
    files: [text("weight.csv", ["Date,Weight (kg),Note", "2026-10-05,81.6,", "2026-10-12,81.1,after holiday", "2026-10-19,80.7,", "2026-10-26,80.9,", "2026-11-02,80,", "2026-11-09,79.6,new shoes"])],
    ask: "Can you plot my weight over time?",
    then: [],
    expects: [["line"]],
    shows: [81.6, 80.7, 79.6],
  },
  {
    id: "column-zh",
    lang: "zh",
    files: [text("成绩.csv", ["姓名,语文,数学,英语", "小川,88,92,79", "阿离,95,71.5,90", "团子,67,84,73.5", "米粒,91,99,88"])],
    ask: "加一列总分",
    then: [],
    expects: [null],
    column: [259, 256.5, 224.5, 278],
  },
  { id: "ask-zh", lang: "zh", files: [LEDGER], ask: "我十月一共花了多少？", then: [], expects: [null] },
  { id: "long-en", lang: "en", files: [text("card.csv", ["Date,Shop,Amount", ...LONG.map((r, i) => `${r.date},Shop ${1 + (i % 9)},${(r.cents / 100).toFixed(2)}`)])], ask: "Chart my spending by month, please", then: [], expects: [["bar", "line"]], by: "month", shows: sums(LONG, [1, 2, 6]) },
  {
    id: "sheet-zh",
    lang: "zh",
    files: [
      {
        name: "店里开销.xlsx",
        pages: [
          { name: "9月", rows: [["项目", "金额"], ["房租", 6000], ["进货", 12400], ["水电", 830]] },
          { name: "10月", rows: [["项目", "金额"], ["房租", 6000], ["进货", 15120], ["水电", 910], ["修门", 450]] },
          { name: "11月", rows: [["项目", "金额"], ["房租", 6000], ["进货", 9870], ["水电", 1020]] },
        ],
      },
    ],
    ask: "把 10 月的画成饼图",
    then: ["换成柱状图"],
    expects: [["pie"], ["bar"]],
    shows: [15120, 910, 450],
  },
  {
    id: "spent-zh",
    lang: "zh",
    files: [text("流水.csv", ["日期,类型,说明,金额", "2026-08-05,收入,工资,12800", "2026-08-09,支出,房租,3600", "2026-08-21,支出,体检,540", "2026-09-05,收入,工资,12800", "2026-09-09,支出,房租,3600", "2026-09-18,支出,自行车,1260", "2026-10-05,收入,工资,12800", "2026-10-09,支出,房租,3600", "2026-10-30,支出,电影票,96"])],
    ask: "把每个月的支出画成图",
    then: [],
    expects: [["bar", "line"]],
    by: "month",
    shows: [4140, 4860, 3696],
  },
  {
    id: "subtotal-zh",
    lang: "zh",
    files: [
      {
        name: "采购.xlsx",
        pages: [
          {
            name: "采购",
            rows: [["类别", "品名", "金额"], ["文具", "打印纸", 260], ["文具", "白板笔", 48], ["文具", "小计", 308], ["清洁", "垃圾袋", 75], ["清洁", "洗手液", 132], ["清洁", "小计", 207], ["零食", "坚果", 390], ["零食", "小计", 390]],
          },
        ],
      },
    ],
    ask: "画张图看看每个类别花了多少",
    then: [],
    expects: [["bar", "pie"]],
    shows: [308, 207, 390],
  },
  {
    // No sheet is named, and one picture cannot say which it is of: either month alone is right, the two together are not.
    id: "months-zh",
    lang: "zh",
    files: [
      {
        name: "两个月.xlsx",
        pages: [
          { name: "九月", rows: [["项目", "金额"], ["房租", 4300], ["买菜", 1180], ["交通", 265]] },
          { name: "十月", rows: [["项目", "金额"], ["房租", 4300], ["买菜", 1475], ["交通", 310], ["搬家", 800]] },
        ],
      },
    ],
    ask: "把这个表按项目画成图",
    then: [],
    expects: [["bar", "pie"]],
    shows: [1180, 265],
    showsOr: [[1475, 310, 800]],
  },
];
