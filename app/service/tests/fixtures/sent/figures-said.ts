/**
 * Of the sheets of tests/sent-figures.test.ts: where the figure of the reviewer's own reading is not made, the sentence that has to be
 * there instead; and the few that are not ordinary, with the reason. All others are right as they are.
 */
export const SAID: Record<string, RegExp> = {
  // Which of the rows count is the model's to say, for it has read the request: what was put together is told, kind by kind.
  "A5a-drcr-month": /这些行里，Type：DR 4 行、CR 2 行/,
  "A8b-alipay-bar-cat-all": /这些行里，.*收\/支：支出 5 行、不计收支 2 行、收入 1 行/,
  "A9c-alipay-old-pie-all": /这些行里，收\/支：支出 4 行、收入 1 行；/,
  "A10b-wechat-kind-all": /这些行里，收\/支：支出 4 行、收入 2 行/,
  "B15a-accounts-pie": /「余额」不是同一种钱：「币种」有 CNY 3 行、USD 1 行.*写 only/,
  "B27a-typed-month-all": /这些行里，类型：支出 3 行、收入 2 行、转账 1 行/,
  "B27d-typed-running-all": /这些行里，类型：支出 3 行、收入 2 行、转账 1 行/,
  "C3a-pie-once-mixed": /这些行里，类型：支出 2 行、收入 1 行、转账 1 行/,
  "B04 currency label": /「Amount」不是同一种钱：「Currency」有 USD 2 行、JPY 1 行.*写 only/,
  "C5a-stacked-pie": /原表是分开合计的（「收入合计」「支出合计」），这里算在一起了/,
  "C5c-stacked-running": /原表是分开合计的（「收入合计」「支出合计」），这里算在一起了/,
  "B35b-two-years-only-9": /这些行有 2025、2026 年的/,
  // A row that nothing but its number shows to be a sum.
  "B11a-pivot-pie": /原表第 8 行的合计，「求和项:金额」写的是 800，一行一行加起来是 1,600/,
  "B30a-bare-sum-row": /第 5 行（「220」）的「金额」正好是上面几行加起来的数/,
  "B30b-bare-sum-row-running": /第 5 行（「220」）的「金额」正好是上面几行加起来的数/,
  "R59 a table's gifts before each guest's": /第 2、5 行（「Table 1」「Table 2」）的「Gift」正好是下面几行加起来的数；要是合计，写 without 去掉/,
  "M34 worked out of one column alone: told": /第 4 行（「Everything」）的「Gross」正好是上面几行加起来的数/,
  // Of one measure in two units, or of a value written in two ways, the call can be sent again.
  "M31 kg and g in a column": /这些行里，单位：kg 1 行、g 1 行/,
  "C07 numeric filter non target": /写法不同、可能也是「2」的：2\.00 1 行，没有算进去/,
  "R25 three decimals between semicolons": /「2\.125」是按 2125 读的：.*calc 写 \[Yield \(kg\)\]\/1000/,
  "M10 inhabitants with a point for the thousands": /「126\.949」是按 126\.949 读的：.*calc 写 \[Einwohner\]\*1000/,
  // What a cell says can be read in two ways, or in none that is certain.
  "A3g-uk-ambiguous-days": /「Date」里的 01\/09\/2026 是按 2026-01-09 读的/,
  "A9e-alipay-old-neutral-under-spending": /「收\/支」有 2 行是空的（第 7、9 行），算作和上面一行相同/,
  "A9f-alipay-old-neutral-only-out": /「收\/支」有 2 行是空的（第 7、9 行），算作和上面一行相同/,
  "B6b-shift-weekend-calc": /「周日」有 1 格不是数（第 3 行，如「休」）/,
  "B14-date-shapes-month": /「日期」有 2 格不是完整的日期（第 5、7 行，如「9月20日」），没有算进去/,
  "B15c-cells-two-currencies": /「金额」有 2 格不是\$的数（第 3、4 行，如「¥2100」），没有算进去/,
  "C11-refund-in-cell": /「金额」有 2 格不是数（第 3、5 行，如「-299\.00\(退款\)」），没有算进去/,
  "B12 Arabic zeros": /「Units」有 2 格不是数（第 2、3 行，如「005」），没有算进去/,
  // Nothing is made, and the answer says the next step.
  "B19a-two-sheets-unnamed": /有 2 张表都有这些列：9月、10月。.*在 sheets 里写/,
  "B34-timesheet-hmm": /7:30 这样的时长，不是数.*改成小时数/,
  "B24 elapsed": /8:00 这样的时长，不是数.*改成小时数/,
  "D14 time pay": /8:00 这样的时长，不是数.*改成小时数/,
  "C15-running-product": /先加一列算它（如 金额：\[数量\]\*\[单价\]），再写 累计\(\[金额\]\)/,
};

export const NOT_ORDINARY: Record<string, string> = {
  "D15 year code": "a column of team codes 2001 and 2002 beside one of months: codes that look like years are too rare to give up reading a column of years for",
};