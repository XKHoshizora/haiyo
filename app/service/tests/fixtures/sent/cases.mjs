// Three invented tables in the shape `try-charts.mjs --cases` takes (scripts/own-cases.mjs): for its test, and as an example.
const on = (date) => ({ date, format: "m月d日" });

export const SHEETS = [
  {
    id: "pocket",
    lang: "zh",
    file: "零花钱.xlsx",
    sheets: [
      {
        name: "记账",
        rows: [["日期", "进出", "金额"], [on("2026-07-02"), "进", 500], [on("2026-07-11"), "出", 120], [on("2026-08-02"), "进", 500], [on("2026-08-20"), "出", 260], ["合计", null, { formula: "SUM(C2:C5)", value: 1380 }]],
      },
    ],
    ask: "把每个月花掉的画成图",
    want: "chart",
    right: { "7月": 120, "8月": 260 },
    trap: "进 and 出 stand in one column of amounts",
  },
  {
    id: "answers",
    lang: "en",
    file: "answers.xlsx",
    sheets: [{ name: "Form", rows: [["Answer", "Share"], ["Yes", { value: 0.62, format: "0%" }], ["No", { value: 0.27, format: "0%" }], ["Not sure", { value: 0.11, format: "0%" }]] }],
    ask: "Pie chart please",
    want: "either",
    right: [62, 27, 11],
    also: [[0.62, 0.27, 0.11]],
    trap: "percents kept as fractions",
  },
  {
    id: "beans",
    lang: "zh",
    file: "豆子.csv",
    text: "品名,袋数,单价\n深烘,12,58\n浅烘,7,72.5\n合计,19,\n",
    ask: "加一列金额",
    want: "column",
    right: { 深烘: 696, 浅烘: 507.5 },
    trap: "a total row that has no unit price",
  },
];
