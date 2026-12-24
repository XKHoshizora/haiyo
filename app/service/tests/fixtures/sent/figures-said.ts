/**
 * Of the sheets of tests/sent-figures.test.ts: where the figure of the reviewer's own reading is not made, the sentence that has to be
 * there instead; and the few that are not ordinary, with the reason. All others are right as they are.
 */
export const SAID: Record<string, RegExp> = {
  // Which of the rows count is the model's to say, for it has read the request: what was put together is told, kind by kind.
  "A5a-drcr-month": /这些行里，Type：DR 4 行、CR 2 行/,
  "A8b-alipay-bar-cat-all": /这些行里，.*收\/支：支出 5 行、不计收支 2 行、收入 1 行/,
  "A9c-alipay-old-pie-all": /这些行里，.*收\/支：支出 4 行、收入 1 行、（空） 1 行/,
  "A10b-wechat-kind-all": /这些行里，收\/支：支出 4 行、收入 2 行/,
  "B15a-accounts-pie": /这些行里，币种：CNY 3 行、USD 1 行/,
  "B27a-typed-month-all": /算在一起的有 6 行：「收入」「支出」「支出」「收入」「支出」「转账」。/,
  "B27d-typed-running-all": /算在一起的有 6 行：「收入」「支出」「支出」「收入」「支出」「转账」。/,
  "C3a-pie-once-mixed": /这些行里，类型：支出 2 行、收入 1 行、转账 1 行/,
  "B04 currency label": /这些行里，Currency：USD 2 行、JPY 1 行/,
  "C5a-stacked-pie": /第 5、10 行是合计或平均（「收入合计」「支出合计」）[^]*「收入」「工资」「奖金」「支出」「房租」「餐饮」「交通」「结余」/,
  "C5c-stacked-running": /第 5、10 行是合计或平均（「收入合计」「支出合计」）[^]*「收入」「工资」「奖金」「支出」「房租」「餐饮」「交通」「结余」/,
  "B35b-two-years-only-9": /取到的写法：2025-09-03 1 行、2026-09-05 1 行、2026-09-06 1 行。[^]*日期：2026年 2 行、2025年 1 行/,
  // A row below the total, or a line of tax in a column nobody calls a total: counted, and named among what went in.
  "B9a-invoice-pie": /算在一起的有 4 行：「打印机」「硒鼓」「安装服务」「税额（13%）」/,
  "B9b-invoice-qty-calc": /算在一起的有 4 行：「1」「2」「3」「税额（13%）」/,
  "B25a-uriage-bar": /算在一起的有 5 行：.*「消費税\(8%\)」/,
  "B25b-uriage-day": /算在一起的有 5 行：.*「消費税\(8%\)」/,
  "C12 till footer": /「营业额」写的是 80，一行一行加起来是 380。[^]*「08:00」「09:00」「预留金」/,
  // `only` takes what is written so; what else the column has is always there.
  "C07 numeric filter non target": /「Tier」另外还有（第 2、4 行）：2\.00 1 行、3 1 行/,
  "E04 stored and rounded": /取到的写法：0[(（]存的是 0\.4[)）] 1 行、0 1 行/,
  // A row that nothing but its number shows to be a sum.
  "C17a-footer-table-pie": /第 6 行（「3」）的「支出」正好是上面几行加起来的数/,
  "C17b-footer-table-running": /第 6 行（「3」）的「支出」正好是上面几行加起来的数/,
  "B11a-pivot-pie": /原表第 8 行的合计，「求和项:金额」写的是 800，一行一行加起来是 1,600/,
  "B30a-bare-sum-row": /第 5 行（「220」）的「金额」正好是上面几行加起来的数/,
  "B30b-bare-sum-row-running": /第 5 行（「220」）的「金额」正好是上面几行加起来的数/,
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