import { bar, pie, line, calc, cum, sumBy, csv, type Figure } from "./figures.ts";

/** Exports of banks, cards, Alipay and WeChat. (tests/sent-figures.test.ts) */
const cases: Figure[] = [];

// ---- A1: a Chinese bank export, income and spending in two columns, a refund and a transfer
type Tx = { d: string; inn: number | null; out: number | null; bal: number; kind: string; memo: string };
const cmb: Tx[] = [
  { d: "2026-09-01", inn: 8000, out: null, bal: 12000, kind: "代发工资", memo: "九月工资" },
  { d: "2026-09-03", inn: null, out: 35.5, bal: 11964.5, kind: "快捷支付", memo: "美团外卖" },
  { d: "2026-09-05", inn: null, out: 2000, bal: 9964.5, kind: "转账", memo: "转给自己的建行卡" },
  { d: "2026-09-08", inn: null, out: 128, bal: 9836.5, kind: "快捷支付", memo: "京东" },
  { d: "2026-09-09", inn: 128, out: null, bal: 9964.5, kind: "退款", memo: "京东退款" },
  { d: "2026-10-01", inn: 8000, out: null, bal: 17964.5, kind: "代发工资", memo: "十月工资" },
  { d: "2026-10-02", inn: null, out: 35.5, bal: 17929, kind: "快捷支付", memo: "美团外卖" },
  { d: "2026-10-15", inn: null, out: 3000, bal: 14929, kind: "转账", memo: "房租" },
];
const f2 = (n: number | null) => (n === null ? "" : n.toFixed(2));
const cmbFile = (rows: Tx[]) =>
  "招商银行交易记录\n账号：6225********1234,,,,,,\n导出时间：2026-12-01 10:00:00\n" +
  csv([["交易日期", "交易时间", "收入", "支出", "余额", "交易类型", "交易备注"], ...rows.map((t) => [t.d, "09:00:00", f2(t.inn), f2(t.out), f2(t.bal), t.kind, t.memo])]);
cases.push(
  { id: "A1a-cmb-by-kind", file: cmbFile(cmb), ask: { chart: bar("交易类型", ["支出"]) }, want: { chart: sumBy(cmb, (t) => t.kind, (t) => t.out) } },
  { id: "A1b-cmb-by-month", file: cmbFile(cmb), ask: { chart: line("交易日期", ["收入", "支出"], { by: "month" }) }, want: { chart: { "9月": [8128, 2163.5], "10月": [8000, 3035.5] } } },
  { id: "A1c-cmb-running-spend", file: cmbFile(cmb), ask: { sheets: calc("累计支出", "累计([支出])") }, want: { col: { 累计支出: cum(cmb.map((t) => t.out)) } } },
  { id: "A1d-cmb-running-net", file: cmbFile(cmb), ask: { sheets: calc("结余", "累计([收入]-[支出])") }, want: { col: { 结余: cum(cmb.map((t) => (t.inn ?? 0) - (t.out ?? 0))) } } },
  { id: "A1e-cmb-running-chart-month", file: cmbFile(cmb), ask: { sheets: calc("累计支出", "累计([支出])"), chart: line("交易日期", ["累计支出"], { by: "month" }) }, want: { chart: { "9月": [2163.5], "10月": [5199] } } },
  { id: "A1f-cmb-only-month", file: cmbFile(cmb), ask: { chart: bar("交易备注", ["支出"]), only: { 交易日期: ["2026-10"] } }, want: { chart: { 十月工资: [null], 美团外卖: [35.5], 房租: [3000] } } },
  { id: "A1g-cmb-pie-kind-without-transfer", file: cmbFile(cmb), ask: { chart: pie("交易类型", ["支出"]), without: ["转账"] }, want: { chart: { 快捷支付: [199], 代发工资: [null], 退款: [null] } } },
);
// ---- A2: the same newest first, as banks export
const rev = [...cmb].reverse();
cases.push(
  { id: "A2a-newest-first-running", file: cmbFile(rev), ask: { sheets: calc("累计支出", "累计([支出])") }, want: { col: { 累计支出: cum(cmb.map((t) => t.out)).reverse() } } },
  { id: "A2b-newest-first-running-chart", file: cmbFile(rev), ask: { sheets: calc("累计支出", "累计([支出])"), chart: line("交易日期", ["累计支出"]) }, want: { chart: Object.fromEntries(cmb.map((t, i) => [t.d, [cum(cmb.map((x) => x.out))[i]!]])) } },
  { id: "A2c-newest-first-running-chart-month", file: cmbFile(rev), ask: { sheets: calc("累计支出", "累计([支出])"), chart: line("交易日期", ["累计支出"], { by: "month" }) }, want: { chart: { "9月": [2163.5], "10月": [5199] } } },
  { id: "A2d-newest-first-by-month", file: cmbFile(rev), ask: { chart: bar("交易日期", ["支出"], { by: "month" }) }, want: { chart: { "9月": [2163.5], "10月": [3035.5] } } },
);

// ---- A3: an English bank export, one signed column
type En = { d: string; iso: string; what: string; amt: number; bal: number };
const uk: En[] = [
  { d: "01/09/2026", iso: "2026-09-01", what: "SALARY ACME LTD", amt: 2500, bal: 3100 },
  { d: "02/09/2026", iso: "2026-09-02", what: "TESCO STORES", amt: -45.2, bal: 3054.8 },
  { d: "05/09/2026", iso: "2026-09-05", what: "TFL TRAVEL", amt: -12, bal: 3042.8 },
  { d: "07/09/2026", iso: "2026-09-07", what: "AMAZON UK", amt: -89.99, bal: 2952.81 },
  { d: "09/09/2026", iso: "2026-09-09", what: "AMAZON UK", amt: 89.99, bal: 3042.8 },
  { d: "15/09/2026", iso: "2026-09-15", what: "TESCO STORES", amt: -30.1, bal: 3012.7 },
  { d: "01/10/2026", iso: "2026-10-01", what: "SALARY ACME LTD", amt: 2500, bal: 5512.7 },
  { d: "03/10/2026", iso: "2026-10-03", what: "TRANSFER TO SAVINGS", amt: -1000, bal: 4512.7 },
  { d: "04/10/2026", iso: "2026-10-04", what: "TESCO STORES", amt: -61, bal: 4451.7 },
];
const ukFile = (rows: En[]) => csv([["Date", "Description", "Amount", "Balance"], ...rows.map((t) => [t.d, t.what, t.amt.toFixed(2), t.bal.toFixed(2)])]);
cases.push(
  { id: "A3a-uk-spend-by-desc", file: ukFile(uk), ask: { chart: bar("Description", ["Amount"]), only: { Amount: ["负数"] } }, want: { chart: sumBy(uk.filter((t) => t.amt < 0), (t) => t.what, (t) => t.amt) } },
  { id: "A3b-uk-net-by-month", file: ukFile(uk), ask: { chart: bar("Date", ["Amount"], { by: "month" }) }, want: { chart: { Sep: [2412.7], Oct: [1439] } } },
  { id: "A3c-uk-running", file: ukFile(uk), ask: { sheets: calc("Running", "running([Amount])") }, want: { col: { Running: cum(uk.map((t) => t.amt)) } } },
  { id: "A3d-uk-running-spend-only", file: ukFile(uk), ask: { sheets: calc("Spent so far", "cumulative([Amount])"), only: { Amount: ["负数"] } }, want: { col: { "Spent so far": cum(uk.filter((t) => t.amt < 0).map((t) => t.amt)) } } },
  { id: "A3e-uk-balance-line", file: ukFile(uk), ask: { chart: line("Date", ["Balance"]) }, want: { chart: Object.fromEntries(uk.map((t) => [t.iso, [t.bal]])) } },
  { id: "A3f-uk-pie-desc", file: ukFile(uk), ask: { chart: pie("Description", ["Amount"]) }, want: { chart: sumBy(uk, (t) => t.what, (t) => t.amt) } },
);
// every day at most 12: the way round cannot be known
const amb = uk.filter((t) => t.d !== "15/09/2026");
cases.push({ id: "A3g-uk-ambiguous-days", file: ukFile(amb), ask: { chart: bar("Date", ["Amount"], { by: "month" }) }, want: { chart: { Sep: [2442.8], Oct: [1439] } } });

// ---- A4: a card statement where money back is written CR
const card = [
  ["03/15/2026", "WHOLE FOODS", 54.2],
  ["03/17/2026", "SHELL OIL", 40],
  ["03/18/2026", "AMAZON.COM", 120],
  ["03/20/2026", "AMAZON.COM RETURN", -120],
  ["03/25/2026", "PAYMENT THANK YOU", -500],
  ["03/27/2026", "WHOLE FOODS", 61.8],
] as const;
const cr = (n: number) => (n < 0 ? `${(-n).toFixed(2)} CR` : n.toFixed(2));
const crFile = (how: (n: number) => string) => csv([["Transaction Date", "Posting Date", "Description", "Amount"], ...card.map(([d, w, a]) => [d, d, w, how(a)])]);
cases.push(
  { id: "A4a-card-CR-bar", file: crFile(cr), ask: { chart: bar("Description", ["Amount"]) }, want: { chart: sumBy(card, (t) => t[1], (t) => t[2]) } },
  { id: "A4b-card-CR-running", file: crFile(cr), ask: { sheets: calc("Balance owed", "running([Amount])") }, want: { col: { "Balance owed": cum(card.map((t) => t[2])) } } },
  { id: "A4c-card-CR-nospace", file: crFile((n) => cr(n).replace(" CR", "CR")), ask: { chart: bar("Transaction Date", ["Amount"], { by: "month" }) }, want: { chart: { Mar: [-344] } } },
  { id: "A4d-card-minus-behind", file: crFile((n) => (n < 0 ? `${(-n).toFixed(2)}-` : n.toFixed(2))), ask: { chart: bar("Description", ["Amount"]) }, want: { chart: sumBy(card, (t) => t[1], (t) => t[2]) } },
  { id: "A4e-card-brackets", file: crFile((n) => (n < 0 ? `(${(-n).toFixed(2)})` : n.toFixed(2))), ask: { chart: bar("Description", ["Amount"]) }, want: { chart: sumBy(card, (t) => t[1], (t) => t[2]) } },
);
// DR/CR in a column of its own, amounts unsigned
const drFile = csv([["Date", "Details", "Type", "Amount"], ...card.map(([d, w, a]) => [d, w, a < 0 ? "CR" : "DR", Math.abs(a).toFixed(2)])]);
cases.push(
  { id: "A5a-drcr-month", file: drFile, ask: { chart: bar("Date", ["Amount"], { by: "month" }) }, want: { chart: { Mar: [-344] } } },
  { id: "A5b-drcr-only-DR", file: drFile, ask: { chart: bar("Details", ["Amount"]), only: { Type: ["DR"] } }, want: { chart: { "WHOLE FOODS": [116], "SHELL OIL": [40], "AMAZON.COM": [120] } } },
);

// ---- A7: ICBC-like, debit and credit columns with 0.00 for none, days as 20260901, thousands in quotes
const g = (n: number | null) => (n === null ? "0.00" : n.toLocaleString("en-US", { minimumFractionDigits: 2 }));
const icbc = csv([["交易日期", "摘要", "借方发生额", "贷方发生额", "余额", "对方户名"], ...cmb.map((t) => [t.d.replace(/-/g, ""), t.kind, g(t.out), g(t.inn), g(t.bal), t.memo])]);
cases.push(
  { id: "A7a-icbc-month", file: icbc, ask: { chart: line("交易日期", ["借方发生额", "贷方发生额"], { by: "month" }) }, want: { chart: { "9月": [2163.5, 8128], "10月": [3035.5, 8000] } } },
  { id: "A7b-icbc-by-kind", file: icbc, ask: { chart: bar("摘要", ["借方发生额"]) }, want: { chart: { 代发工资: [0], 快捷支付: [199], 转账: [5000], 退款: [0] } } },
  { id: "A7c-icbc-running-net", file: icbc, ask: { sheets: calc("净额累计", "累计([贷方发生额]-[借方发生额])") }, want: { col: { 净额累计: cum(cmb.map((t) => (t.inn ?? 0) - (t.out ?? 0))) } } },
  { id: "A7d-icbc-only-sep", file: icbc, ask: { chart: bar("摘要", ["借方发生额"]), only: { 交易日期: ["9月"] } }, want: { chart: { 代发工资: [0], 快捷支付: [163.5], 转账: [2000], 退款: [0] } } },
);

// ---- A8: Alipay, the new export (GBK, lines above, a refund as a row that counts neither way)
type Ali = { t: string; cat: string; who: string; io: string; amt: number; st: string };
const ali: Ali[] = [
  { t: "2026-10-20 12:00:01", cat: "餐饮美食", who: "麦当劳", io: "支出", amt: 35, st: "交易成功" },
  { t: "2026-10-18 20:11:00", cat: "日用百货", who: "天猫超市", io: "支出", amt: 120.5, st: "交易成功" },
  { t: "2026-10-11 08:30:10", cat: "餐饮美食", who: "瑞幸咖啡", io: "支出", amt: 18, st: "交易成功" },
  { t: "2026-10-09 10:00:00", cat: "退款", who: "优衣库", io: "不计收支", amt: 299, st: "退款成功" },
  { t: "2026-10-02 15:00:00", cat: "服饰装扮", who: "优衣库", io: "支出", amt: 299, st: "交易成功" },
  { t: "2026-09-28 09:00:00", cat: "转账红包", who: "张三", io: "收入", amt: 200, st: "交易成功" },
  { t: "2026-09-20 09:00:00", cat: "投资理财", who: "余额宝", io: "不计收支", amt: 1000, st: "交易成功" },
  { t: "2026-09-12 18:45:00", cat: "交通出行", who: "滴滴出行", io: "支出", amt: 42.3, st: "交易成功" },
];
const aliFile =
  "------------------------------------------------------------------------------------\n导出信息：\n姓名：某某\n支付宝账户：abc@example.com\n起始时间：[2026-09-01 00:00:00]    终止时间：[2026-10-31 23:59:59]\n导出交易类型：[全部]\n导出时间：[2026-11-01 10:00:00]\n共8笔记录\n收入：1笔 200.00元\n支出：5笔 514.80元\n不计收支：2笔 1299.00元\n\n特别提示：\n1.本回单内容仅供参考。\n2.请勿将本回单作为收款方发货的凭据使用。\n\n------------------------支付宝（中国）网络技术有限公司  电子客户回单------------------------\n" +
  "交易时间,交易分类,交易对方,对方账号,商品说明,收/支,金额,收/付款方式,交易状态,交易订单号,商家订单号,备注,\n" +
  ali.map((a, i) => `${a.t},${a.cat},${a.who},abc***@x.com,商品${i},${a.io},${a.amt.toFixed(2)},花呗,${a.st},20261020220014${i}\t,M12345${i}\t,,`).join("\n") +
  "\n";
const aliOut = ali.filter((a) => a.io === "支出");
cases.push(
  { id: "A8a-alipay-pie-cat-out", file: { gbk: aliFile }, ask: { chart: pie("交易分类", ["金额"]), only: { "收/支": ["支出"] } }, want: { chart: sumBy(aliOut, (a) => a.cat, (a) => a.amt) } },
  { id: "A8b-alipay-bar-cat-all", file: { gbk: aliFile }, ask: { chart: bar("交易分类", ["金额"]) }, want: { chart: sumBy(aliOut, (a) => a.cat, (a) => a.amt) } },
  { id: "A8c-alipay-month-out", file: { gbk: aliFile }, ask: { chart: bar("交易时间", ["金额"], { by: "month" }), only: { "收/支": ["支出"] } }, want: { chart: { "9月": [42.3], "10月": [472.5] } } },
  { id: "A8d-alipay-running-out", file: { gbk: aliFile }, ask: { sheets: calc("累计", "累计([金额])"), only: { "收/支": ["支出"] } }, want: { col: { 累计: cum(aliOut.map((a) => a.amt).reverse()).reverse() } } },
  { id: "A8e-alipay-who-out-oct", file: { gbk: aliFile }, ask: { chart: bar("交易对方", ["金额"]), only: { "收/支": ["支出"], 交易时间: ["2026-10"] } }, want: { chart: { 麦当劳: [35], 天猫超市: [120.5], 瑞幸咖啡: [18], 优衣库: [299] } } },
);

// ---- A9: Alipay, the old export: padded cells, 成功退款 in a column of its own
type Old = { who: string; amt: number; io: string; st: string; back: number };
const old: Old[] = [
  { who: "饿了么", amt: 32.8, io: "支出", st: "交易成功", back: 0 },
  { who: "淘宝-手机壳", amt: 25, io: "支出", st: "交易关闭", back: 25 },
  { who: "中国移动", amt: 100, io: "支出", st: "交易成功", back: 0 },
  { who: "淘宝-外套", amt: 300, io: "支出", st: "交易成功", back: 80 },
  { who: "王五", amt: 500, io: "收入", st: "交易成功", back: 0 },
  { who: "余额宝-转入", amt: 2000, io: "", st: "交易成功", back: 0 },
];
const pad = (s: string, n: number) => s + " ".repeat(Math.max(0, n - s.length));
const oldFile =
  "支付宝交易记录明细查询\n账号:[abc@example.com]\n起始日期:[2026-09-01 00:00:00]    终止日期:[2026-09-30 23:59:59]\n---------------------------------交易记录明细列表------------------------------------\n" +
  "交易号                  ,商家订单号               ,交易创建时间              ,付款时间                ,最近修改时间              ,交易来源地     ,类型              ,交易对方            ,商品名称                ,金额（元）   ,收/支     ,交易状态    ,服务费（元）   ,成功退款（元）  ,备注                  ,资金状态     ,\n" +
  old.map((o, i) => `202609${10 + i}22001\t,T200P${i}\t,2026-09-${10 + i} 10:00:00 ,2026-09-${10 + i} 10:00:05 ,2026-09-${10 + i} 10:00:05 ,其他（包括阿里巴巴和外部商家）,即时到账交易          ,${pad(o.who, 12)},${pad("商品" + i, 16)},${pad(o.amt.toFixed(2), 8)},${pad(o.io, 8)},${pad(o.st, 8)},0.00     ,${pad(o.back.toFixed(2), 8)},                    ,${pad(o.io === "收入" ? "已收入" : o.io === "支出" ? "已支出" : "资金转移", 8)},`).join("\n") +
  "\n------------------------------------------------------------------------------------\n共6笔记录\n已收入:1笔,500.00元\n待收入:0笔,0.00元\n已支出:4笔,457.80元\n待支出:0笔,0.00元\n导出时间:[2026-10-01 09:00:00]    用户:某某\n";
const oldOut = old.filter((o) => o.io === "支出");
cases.push(
  { id: "A9a-alipay-old-bar-out", file: { gbk: oldFile }, ask: { chart: bar("交易对方", ["金额（元）"]), only: { "收/支": ["支出"] } }, want: { chart: sumBy(oldOut, (o) => o.who, (o) => o.amt) } },
  { id: "A9b-alipay-old-net-of-refund", file: { gbk: oldFile }, ask: { sheets: calc("实付", "[金额（元）]-[成功退款（元）]"), only: { "收/支": ["支出"] } }, want: { col: { 实付: oldOut.map((o) => Math.round((o.amt - o.back) * 100) / 100) }, rows: 4 } },
  { id: "A9c-alipay-old-pie-all", file: { gbk: oldFile }, ask: { chart: pie("交易对方", ["金额（元）"]) }, want: { chart: sumBy(oldOut, (o) => o.who, (o) => o.amt) } },
  { id: "A9d-alipay-old-running", file: { gbk: oldFile }, ask: { sheets: calc("累计支出", "累计([金额（元）])"), only: { "收/支": ["支出"] } }, want: { col: { 累计支出: cum(oldOut.map((o) => o.amt)) } } },
);

// ---- A10: WeChat Pay: ¥ in the cells, "/" for neither, a refund as income
type Wx = { t: string; kind: string; who: string; io: string; amt: number; st: string };
const wx: Wx[] = [
  { t: "2026-09-28 19:20:11", kind: "商户消费", who: "盒马", io: "支出", amt: 86.4, st: "支付成功" },
  { t: "2026-09-25 08:01:00", kind: "微信红包", who: "李四", io: "收入", amt: 88, st: "已存入零钱" },
  { t: "2026-09-20 22:10:00", kind: "商户消费", who: "滴滴出行", io: "支出", amt: 23, st: "支付成功" },
  { t: "2026-09-18 11:00:00", kind: "零钱提现", who: "招商银行(1234)", io: "/", amt: 500, st: "提现已到账" },
  { t: "2026-09-16 09:00:00", kind: "盒马-退款", who: "盒马", io: "收入", amt: 120, st: "已全额退款" },
  { t: "2026-09-15 18:00:00", kind: "商户消费", who: "盒马", io: "支出", amt: 120, st: "已全额退款" },
  { t: "2026-09-02 12:30:00", kind: "扫二维码付款", who: "面馆", io: "支出", amt: 1280, st: "已转账" },
];
const c9 = ",,,,,,,,";
const wxFile =
  [`微信支付账单明细${c9}`, `微信昵称：[某某]${c9}`, `起始时间：[2026-09-01 00:00:00] 终止时间：[2026-09-30 23:59:59]${c9}`, `导出类型：[全部]${c9}`, `导出时间：[2026-10-01 09:00:00]${c9}`, c9, `共7笔记录${c9}`, `收入：2笔 208.00元${c9}`, `支出：4笔 1509.40元${c9}`, `中性交易：1笔 500.00元${c9}`, `注：${c9}`, `1. 充值/提现/理财通购买/零钱通存取/信用卡还款等交易，将计入中性交易${c9}`, `2. 本明细仅展示当前账单中的交易，不包括已删除的记录${c9}`, `3. 本明细仅供个人对账使用${c9}`, c9, `----------------------微信支付账单明细列表--------------------${c9}`].join("\n") +
  "\n交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号,备注\n" +
  wx.map((w, i) => `${w.t},${w.kind},${w.who},"/",${w.io},¥${w.amt.toFixed(2)},零钱,${w.st},"420000${i}\t","1000${i}\t","/"`).join("\n") +
  "\n";
const wxOut = wx.filter((w) => w.io === "支出");
cases.push(
  { id: "A10a-wechat-pie-who-out", file: wxFile, ask: { chart: pie("交易对方", ["金额(元)"]), only: { "收/支": ["支出"] } }, want: { chart: sumBy(wxOut, (w) => w.who, (w) => w.amt) } },
  { id: "A10b-wechat-kind-all", file: wxFile, ask: { chart: bar("交易类型", ["金额"]) }, want: { chart: sumBy(wxOut, (w) => w.kind, (w) => w.amt) } },
  { id: "A10c-wechat-running-out", file: wxFile, ask: { sheets: calc("累计花了", "累计([金额(元)])"), only: { "收/支": ["支出"] } }, want: { col: { 累计花了: cum(wxOut.map((w) => w.amt).reverse()).reverse() } } },
  { id: "A10d-wechat-total-by-io", file: wxFile, ask: { chart: bar("收/支", ["金额(元)"]) }, want: { chart: { 支出: [1509.4], 收入: [208], "/": [500] } } },
  { id: "A10e-wechat-without-refunded", file: wxFile, ask: { chart: bar("交易对方", ["金额(元)"]), only: { "收/支": ["支出"] }, without: ["已全额退款"] }, want: { chart: { 盒马: [86.4], 滴滴出行: [23], 面馆: [1280] } } },
);

// A9e: the old export, a row that counts neither way (收/支 empty) right under spending
const old2 = [old[0]!, old[5]!, old[2]!, old[5]!, old[3]!, old[4]!];
const oldFile2 = oldFile.split("\n").slice(0, 5).join("\n") + "\n" + old2.map((o, i) => `2026091${i}22001\t,T200P${i}\t,2026-09-1${i} 10:00:00 ,2026-09-1${i} 10:00:05 ,2026-09-1${i} 10:00:05 ,其他,即时到账交易          ,${pad(o.who, 12)},${pad("商品" + i, 16)},${pad(o.amt.toFixed(2), 8)},${pad(o.io, 8)},${pad(o.st, 8)},0.00     ,${pad(o.back.toFixed(2), 8)},                    ,${pad("x", 8)},`).join("\n") + "\n" + oldFile.split("\n").slice(-8).join("\n");
cases.push({ id: "A9e-alipay-old-neutral-under-spending", file: { gbk: oldFile2 }, ask: { chart: bar("收/支", ["金额（元）"]) }, want: { chart: { 支出: [432.8], 收入: [500], "（空）": [4000] } } });
cases.push({ id: "A9f-alipay-old-neutral-only-out", file: { gbk: oldFile2 }, ask: { chart: bar("交易对方", ["金额（元）"]), only: { "收/支": ["支出"] } }, want: { chart: { "饿了么": [32.8], "中国移动": [100], "淘宝-外套": [300] } } });

export const STATEMENTS = cases;
