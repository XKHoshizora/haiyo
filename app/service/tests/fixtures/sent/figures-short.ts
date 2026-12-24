import { book, type Cell, type Page } from "./book.ts";
import { csv, type Ask, type Figure } from "./figures.ts";

/** Short sheets, each for one way of writing (tests/sent-figures.test.ts). */
type Row = Array<Cell | undefined>;
type Opt = { sep?: string; gbk?: boolean; name?: string; merges?: string[]; hidden?: number[]; more?: Page[]; next?: Ask };
const cases: Figure[] = [];

const comma: Opt = { sep: "," };
const tabs: Opt = { sep: "\t" };
const semi: Opt = { sep: ";" };
const n = (value: number, as: string) => ({ n: value, as });
const day = (iso: string) => ({ day: iso });
const f = (formula: string, v?: number | string) => ({ f: formula, ...(v === undefined ? {} : { v }) });
const only = (column: string, ...words: string[]): Ask => ({ only: { column, words } });
const wo = (...without: string[]): Ask => ({ without });
const col = (title: string, total = "sum", type = "number") => ({ title, type, total });
const calc = (title: string, by: string, type = "number", more: Record<string, unknown> = {}) => ({ title, calc: by, type, ...more });
const sh = (...columns: unknown[]): Ask => ({ sheets: [{ columns }] });
const bar = (labels: string, value: string, by = false): Ask => ({ chart: { kind: "bar", labels, values: [value], ...(by ? { by: "month" } : {}) } });

const sum = (xs: readonly number[]): number => xs.reduce((a, x) => a + x, 0);
const running = (xs: readonly number[]): number[] => xs.map((_, i) => sum(xs.slice(0, i + 1)));
const round = (x: number): number => (Math.sign(x) * Math.round((Math.abs(x) + 1e-10) * 100)) / 100;
const avg = (xs: readonly number[]): number => round(sum(xs) / xs.length);

function made(id: string, rows: Row[], ask: Ask, { warn, ...want }: Figure["want"] & { warn?: RegExp }, { sep, gbk, next, name = "Data", more = [], ...page }: Opt = {}): void {
  const text = sep === undefined ? "" : csv(rows.map((r) => r.map((c) => c as string | number | null)), sep, "\r\n");
  const file = sep === undefined ? book({ name, rows: rows.map((r) => r.map((c) => c ?? null)), ...page }, ...more) : gbk ? { gbk: text } : text;
  cases.push({ id, file, ask, ...(next === undefined ? {} : { next }), want, ...(warn === undefined ? {} : { says: warn }) });
}
function total(id: string, rows: Row[], title: string, numbers: number[], opt: Opt = {}, more: Ask = {}, how = "sum", type = "number"): void {
  made(id, rows, { ...sh(col(title, how, type)), ...more }, { totals: { [title]: how === "avg" ? avg(numbers) : sum(numbers) } }, opt);
}
function drawn(id: string, rows: Row[], labels: string, value: string, pairs: Array<[string, number]>, opt: Opt = {}, more: Ask = {}, by = false, how = "sum"): void {
  const chart: Record<string, [number]> = {};
  for (const [name] of pairs) chart[name] ??= [(how === "avg" ? avg : sum)(pairs.filter((p) => p[0] === name).map((p) => p[1]))];
  made(id, rows, { ...bar(labels, value, by), ...more }, { chart }, opt);
}

const gbTitle: string[] = "交易时间,交易分类,交易对方,商品说明,收支,交易金额,交易状态".split(",")
const gbData: Row[] = [gbTitle, ["2026-09-01 08:34","餐饮美食","早餐店","豆浆油条","支出","12.50","交易成功"], ["2026-09-02 14:30","交通出行","城市交通","公交车乘车码","支出","2.00","交易成功"], ["2026-09-03 17:00","工资收入","银行转账","工资发放","收入","3,080.00","交易成功"]]
total("A01 Alipay GBK", gbData,"交易金额", [1250, 200].map(a=>a/100), {...semi, gbk: true}, only("收支","支出"))
drawn("A02 WeChat GBK", [["微信支付账单明细"], ["交易类型","交易对方","收/支","金额(元)","支付方式","当前状态"], ["商户消费","超市","支出","￥51.20","零钱","支付成功"], ["商户消费","超市","支出","￥25.00","零钱","已全额退款"], ["商户消费","书店","支出","￥46.80","银行卡","支付成功"], ["商户消费","超市","支出","￥10.80","零钱","支付成功"]],"交易对方","金额(元)", [["超市", 51.2], ["书店", 46.8], ["超市", 10.8]], {...tabs, gbk: true}, wo("已全额退款"))
drawn("A03 UK debit", [["Account activity"], ["Date","Payee","Debit"], ["18/01/2026","Train","£31.25"], ["03/01/2026","Taxi","£8.40"], ["05/02/2026","Store","£11.95"]],"Date","Debit", [["Jan", 31.25], ["Jan", 8.40], ["Feb", 11.95]], comma, {}, true)
drawn("A04 JP card", [["ご利用明細書"], ["利用日","利用店","ご利用金額"], ["令和8年9月1日","駅","1,200円"], ["R8.9.3","駅","△200円"], ["2026/10/12(月)","茶","980円"]],"利用日","ご利用金額", [["9月", 1200], ["9月", -200], ["10月", 980]], {}, {}, true)
total("A05 cashbook", [["Item","Amount"], ["Tea","($18.20)"], ["Beans","$83.10"], ["Refund","12.00-"], ["Total", 52.9], ["Note: card only"]],"Amount", [-18.2, 83.1, -12], comma)
total("A06 marks", [["学号","姓名","分数"], ["01","小林", 90], ["02","赵", 84], ["03","李", null], ["04","周", 0], ["平均分", null, 58]],"分数", [90, 84, 0], {}, {},"avg")
made("A07 invoice", [["Invoice 17"], ["Item","Qty","Unit price"], ["Paper", 3, 2.15], ["Pen", 5, 1.2]], sh(calc("Line","[Qty]*[Unit price]","money", {total:"sum"})), {col: {Line: [3*2.15, 5*1.2]}, totals: {Line: sum([3*2.15, 5*1.2])}})
made("A08 balance", [["日付","入金","出金"], ["4月1日", 5000, null], ["4月2日", null, 350], ["4月4日", null, 273]], sh(calc("残高","累計([入金]-[出金])")), {col: {残高: running([5000, -350, -273])}, formulas: ["(SUM(B$2:B4)-SUM(C$2:C4))"]})
made("A09 spend only", [["分类","收支","金额"], ["超市","支出", 40], ["兼职","收入", 750], ["零食","支出", 15], ["餐饮","支出", 37], ["合计", null, 842]], {...sh(calc("累计支出","累计([金额])")), ...only("收支","支出")}, {col: {累计支出: running([40, 15, 37])}, formulas: ["SUM(C$2:C2)","SUM(C$2:C3)","SUM(C$2:C4)"]}, comma)
drawn("A10 shifts", [["担当","曜日","時間"], ["山田","月", 8], [null,"火", 6], ["林","水", 5]],"担当","時間", [["山田", 8], ["山田", 6], ["林", 5]], {merges: ["A2:A3"]})
total("A11 merged negative", [["品名","支払額"], ["紙", -230], ["ペン", null], ["傘", 120]],"支払額", [-230], {merges: ["B2:B3"]}, only("支払額","负数"))
total("A12 merged refund", [["状态","商品","金额"], ["已退款","洗衣液", 88], [null,"水", 12], ["支付完成","水果", 34]],"金额", [34], {merges: ["A2:A3"]}, wo("已退款"))
drawn("A13 stock pivot", [["Inventory report"], ["SKU","On hand"], ["AB01", 18], ["AB02", 23], ["Grand Total", 41], [], ["Source: WMS"]],"SKU","On hand", [["AB01", 18], ["AB02", 23]])
total("A14 tills", [["门店","流水"], ["南", 105], ["南", 15], ["小计", f("SUM(B2:B3)", 120)], ["北", 64], ["北", 23], ["合计", f("SUM(B2:B3,B5:B6)", 207)], ["平均", 51.75]],"流水", [105, 15, 64, 23])
total("A15 mileage", [["Route","Mileage (km)"], ["A to B","21.5 km"], ["B to C","9.8 km"], [], ["C to D","34.2 km"]],"Mileage (km)", [21.5, 9.8, 34.2], tabs)
total("A16 hidden", [["Day","Revenue"], [day("2026-05-01"), 78], [day("2026-05-02"), 245], [day("2026-05-03"), 120]],"Revenue", [78, 120], {hidden: [3]})
made("A17 select sheet", [["课目","得点"], ["英語", 65], ["数学", 77]], {sheets: [{name:"二学期", columns: [col("得点","avg")]}]}, {totals: {得点: avg([80, 95])}}, {name:"一学期", more: [{name:"二学期", rows: [["课目","得点"], ["英語", 80], ["数学", 95]]}]})
drawn("A18 year split", [["年","月","支出"], [2025, 9, 16], [2026, 9, 24], [2026, 10, 56]],"月","支出", [["2025年9月", 16], ["2026年9月", 24], ["2026年10月", 56]])
drawn("A19 timestamps", [["Date","Sales"], ["2026-10-02T10:15:00+09:00", 33], ["2026-10-02 21:00:00", 25], ["2026-10-03", 35]],"Date","Sales", [["2026-10-02", 33], ["2026-10-02", 25], ["2026-10-03", 35]], comma)
drawn("A20 compact", [["日期","流水"], [20260101, 70], [20260131, 22], [20261001, 200], [20261101, 42]],"日期","流水", [["2026-01-01", 70], ["2026-01-31", 22]], {}, only("日期","2026-1"))
total("A21 decimal comma", [["Art","Betrag"], ["Out","1.234"], ["In","2.345,67"]],"Betrag", [1234], semi, only("Art","Out"))
drawn("A22 ten thousands", [["地区","营业额（万元）"], ["江南","1.2万元"], ["西","8500元"], ["北","0.4万元"]],"地区","营业额（万元）", [["江南", 12000/1e4], ["西", 8500/1e4], ["北", 4000/1e4]])
total("A23 zero dash", [["Store","Orders"], ["Main", n(0,"0;-0;\"-\"")], ["Mall", 12]],"Orders", [0, 12], {}, {},"avg")
drawn("A24 grades percent", [["Class","Pass rate"], ["A", n(.86,"0%")], ["A", n(.95,"0%")], ["B", n(.8,"0%")]],"Class","Pass rate", [["A", 86], ["A", 95], ["B", 80]], {}, {}, false,"avg")
total("A25 quotes", [["Name","Note","USD"], ["Ali","Tea, \"coffee\"\nfor 2","1,310.50"], ["Teresa","return", -90.5]],"USD", [1310.5, -90.5], comma)
made("A26 travel", [["Shop","Paid"], ["Tokyo","500円"], ["Osaka","800円"], ["Bus","$10"]], sh(col("Paid")), {totals: {Paid: sum([500, 800])}, warn:/\$10/})
total("B01 card CR", [["Merchant","Amount"], ["Fuel", 85], ["Return","20.00 CR"], ["Cafe", 12]],"Amount", [85, -20, 12], comma)
total("B02 bank DR", [["Transaction","Balance change"], ["Cash out","130 DR"], ["Cash in","185 CR"], ["Rebate","3 CR"]],"Balance change", [-130, 185, 3], tabs)
total("B03 card mixed", [["店","金額"], ["交通","¥1,100"], ["本","￥900"], ["返品","▲200円"]],"金額", [1100, 900, -200], comma)
total("B04 currency label", [["Payee","Currency","Amount"], ["Store","USD", 10], ["Hotel","JPY", 5800], ["Cafe","USD", 15]],"Amount", [10, 15])
total("B05 USD title", [["Account","Amount (USD)"], ["Cash", 35], ["Travel","€20"], ["Card", 50]],"Amount (USD)", [35, 50], comma)
drawn("B06 USD K", [["Team","Sales ($k)"], ["Red","$12,000"], ["Blue","$8,000"]],"Team","Sales ($k)", [["Red", 12000/1000], ["Blue", 8000/1000]], comma)
drawn("B07 件", [["品目","销量（万件）"], ["口罩","1.5万件"], ["手套","8000件"]],"品目","销量（万件）", [["口罩", 1.5], ["手套", 8000/10000]])
drawn("B08 km", [["Leg","Distance (km)"], ["Road", 2.5], ["Path","500 m"], ["Trail", 1.2]],"Leg","Distance (km)", [["Road", 2.5], ["Path", 500/1000], ["Trail", 1.2]], comma)
drawn("B09 thousands label", [["Office","Revenue ($000)"], ["East","$1.2M"], ["West","$650K"]],"Office","Revenue ($000)", [["East", 1200000/1000], ["West", 650000/1000]])
total("B10 unit row", [["型号","出货量"], [null,"（万件）"], ["标准","3万件"], ["加强","2000件"]],"出货量", [3, 2000/1e4])
drawn("B11 unit global", [["单位：万元"], ["地区","收入"], ["东","9000元"], ["西","1.2万元"]],"地区","收入", [["东", 9000/1e4], ["西", 1.2]])
total("B12 Arabic zeros", [["Item","Units"], ["Pens","005"], ["Paper","012"], ["Erasers","100"]],"Units", [5, 12, 100], comma)
total("B13 formula empty", [["Item","Charge"], ["Service", 200], ["Fees", f("IF(A3=\"Fees\",\"\",10)","")], ["Tax", 20]],"Charge", [200, 20])
made("B14 rate head", [["Product","Price","Discount (%)"], ["Book", 80, 10], ["Cup", 40, 25]], sh(calc("Net","[Price]*(1-[Discount (%)])","money")), {col: {Net: ([[80, 10], [40, 25]] as Array<[number, number]>).map(([p, d]) => p*(1-d/100))}}, comma)
made("B15 tax", [["商品","原价","税率"], ["A", 10,"13%"], ["B", 90,"9%"]], sh(calc("含税","[原价]*(1+[税率])","money")), {col: {含税: ([[10, 13], [90, 9]] as Array<[number, number]>).map(([p, r]) => p*(1+r/100))}})
made("B16 service fee", [["Client","Fee","Paid"], ["Ng", 40, 10], ["Fox", f("10*3"), 9], ["Li", 100, 40]], sh(calc("Due","[Fee]-[Paid]"), calc("Due with shipping","[Due]+5")), {col: {Due: [40-10, null, 100-40],"Due with shipping": [40-10+5, null, 100-40+5]}})
total("B17 dates comma", [["日期","数量(kg)"], ["25.12.2025","1.234"], ["26.12.2025","0.75"]],"数量(kg)", [1.234, .75], semi)
total("B18 GBK thousands", [["消费分类","交易对方","交易金额"], ["交通出行","加油服务站","1,200"], ["餐饮美食","酒店餐饮消费","2,350"], ["日常购物","综合大型超市","500"]],"交易金额", [1200, 2350, 500], {...semi, gbk: true})
total("B19 numbers format", [["店铺","收入（万元）"], ["淘宝", n(12345000,"0!.0,")], ["京东", n(5432000,"0!.0,")]],"收入（万元）", [12345000/10000, 5432000/10000])
total("B20 Excel zero blank", [["Student","Score"], ["Alice", n(0,"0;-0;;@")], ["Ben", n(80,"0;-0;;@")]],"Score", [0, 80], {}, {},"avg")
total("B21 average integer pct", [["Area","Rate"], ["A","0%"], ["B","1%"]],"Rate", [0, 1], comma, {},"avg","percent")
total("B22 weights", [["Package","Weight (kg)"], ["Box A","1,25 kg"], ["Box B","2,375 kg"], ["Box C","3 kg"]],"Weight (kg)", [1.25, 2.375, 3], semi)
total("B23 balance scale", [["部門","利益（千円）"], ["北", n(1456000,"#,##0,")], ["南", n(-212000,"#,##0,")]],"利益（千円）", [1456000/1000, -212000/1000])
drawn("B24 elapsed", [["担当","勤務時間"], ["A", n(8/24,"[h]:mm")], ["B", n(7.5/24,"[h]:mm")]],"担当","勤務時間", [["A", 8], ["B", 7.5]])
drawn("B25 amount W", [["班组","用电功率(W)"], ["A","100W"], ["B", 250]],"班组","用电功率(W)", [["A", 100], ["B", 250]], comma)
drawn("B26 scaled amounts", [["地域","売上（万円）"], ["北", n(12,"0\"万円\"")], ["南", n(9,"0\"万円\"")]],"地域","売上（万円）", [["北", 12], ["南", 9]])
total("B27 date-like amounts", [["月份","金额"], ["九月", 10.25], ["十月", 10.5], ["十一月", 11.30]],"金额", [10.25, 10.5, 11.30], comma)
total("B28 sign amounts", [["店","金额"], ["A","(1,000.00)"], ["B","-￥35.00"], ["C","−28"], ["D", 0], ["E","100.00"]],"金额", [-1000, -35, -28], comma, only("金额","负数"))
drawn("B29 kilo head", [["Store","Sales ($)"], ["West","1.5K"], ["East","2K"]],"Store","Sales ($)", [["West", 1.5*1000], ["East", 2*1000]], comma)
drawn("B30 different scales", [["店","销售（万元）"], ["东", 2], ["西","3000元"], ["北","0.8万元"]],"店","销售（万元）", [["东", 2], ["西", 3000/10000], ["北", .8]], comma)
total("C01 UK date exact", [["Date","Fare"], ["17/04/2026", 50], ["03/04/2026", 15], ["04/03/2026", 40]],"Fare", [15], comma, only("Date","03/04/2026"))
total("C02 UK day and month", [["Date","Miles"], ["17/04", 10], ["03/04", 7], ["04/03", 13]],"Miles", [7], comma, only("Date","03/04"))
total("C03 numeric date target", [["日付","売上"], ["2026年9月1日", 40], ["2026年9月2日", 80], ["2026年10月3日", 140]],"売上", [40, 80], {}, only("日付","2026-9"))
total("C04 merged year", [["年","月","金额"], [2025, 1, 7], [null, 2, 11], [2026, 1, 50], [null, 2, 63]],"金额", [63], {merges: ["A2:A3","A4:A5"]}, only("月","2026-02"))
total("C05 memo status", [["商品","状态","金额"], ["书","未退款", 68], ["笔","退款", 12], ["灯","支付成功", 49]],"金额", [68, 49], comma, wo("退款"))
total("C06 sign only", [["Account","Change","Tax"], ["Cash", -10, 1], ["Bank", 0, 8], ["Check", 15, 5]],"Tax", [5], {}, only("Change","正数"))
total("C07 numeric filter non target", [["Order","Tier","Charge"], ["Q", n(2,"0.00"), 20], ["P", 2, 12], ["S", 3, 10]],"Charge", [20, 12], {}, only("Tier","2"))
total("C08 division subtotal", [["Department","Sales"], ["A", 80], ["B", 120], ["Subtotal", 200], ["C", 20], ["D", 60], ["Subtotal", 80], ["Grand total", 280]],"Sales", [80, 120, 20, 60])
total("C09 amount first", [["Amount","Category"], [50,"Rent"], [25,"Fuel"], [75,"Grand Total"]],"Amount", [50, 25], comma)
total("C10 Japanese subtotal", [["日付","内容","金額"], ["2026/04/01","パン", 240], ["2026/04/02","お茶", 120], [null,"4月分計", 360]],"金額", [240, 120])
total("C11 school summary", [["Class","Student","Math"], ["3B","Lee", 98], ["3B","Sam", 72], ["3B","Median", 85], ["3B","Max", 98], ["3B","Min", 72]],"Math", [98, 72], {}, {},"avg")
total("C12 till footer", [["时间","营业额"], ["08:00", 30], ["09:00", 50], ["本日合计：", 80], ["预留金", 300]],"营业额", [30, 50])
total("C13 duplicated title", [["Day","Income"], ["Mon", 45], ["Tue", 30], [], ["Day","Income"], ["Wed", 50]],"Income", [45, 30, 50], comma)
total("C14 invoice Excel", [["Item","Amount"], ["Paper", 15], ["Ink", 35], ["", f("ROUND(SUM(B2:B3),2)", 50)]],"Amount", [15, 35])
total("C15 fees followed subtotal", [["Item","Amount"], ["Water", 12], ["Power", 48], ["Subtotal", 60], ["VAT", 6], ["Total due", 66]],"Amount", [12, 48, 6], comma)
total("C16 tax note", [["Project","Paid"], ["A", 50], ["B", 70], ["Note: including VAT", 20]],"Paid", [50, 70], comma)
drawn("C17 grouped grades", [["科目","点数"], ["数学", 75], ["数学", 98], ["英語", 70], ["英語", 80]],"科目","点数", [["数学", 75], ["数学", 98], ["英語", 70], ["英語", 80]], {}, sh(col("点数","avg")), false,"avg")
drawn("C18 months numeric", [["Year","Month","Tickets"], [2025, 1, 10], [2025, 2, 30], [2026, 1, 50]],"Month","Tickets", [["Jan 2025", 10], ["Feb 2025", 30], ["Jan 2026", 50]], comma, {}, true)
drawn("C19 year beside days", [["Year","Day","Amount"], [2025,"1/4", 2], [2025,"1/6", 10], [2026,"1/4", 50]],"Day","Amount", [["Jan 2025", 2], ["Jan 2025", 10], ["Jan 2026", 50]], comma, {}, true)
drawn("C20 mixed dates", [["Date","Cost"], ["Aug 3rd, 2026", 12], ["5-Aug-26", 23], ["2026.09.22", 11], ["2026/09/18", 7]],"Date","Cost", [["Aug", 12], ["Aug", 23], ["Sep", 11], ["Sep", 7]], comma, {}, true)
drawn("C21 merged days", [["日期","商品","销售"], [day("2026-08-03"),"糖", 7], [null,"茶", 3], [day("2026-08-04"),"油", 9]],"日期","销售", [["2026-08-03", 7], ["2026-08-03", 3], ["2026-08-04", 9]], {merges: ["A2:A3"]})
drawn("C22 multi headings", [["商品","一月", null,"二月", null], [null,"收入","支出","收入","支出"], ["纸", 60, 20, 80, 30], ["笔", 90, 35, 260, 82]],"商品","二月 支出", [["纸", 30], ["笔", 82]], {merges: ["A1:A2","B1:C1","D1:E1"]})
drawn("C23 dates DMY", [["Date","Sales"], ["05.04.2026", 12], ["23.04.2026", 17], ["09.12.2026", 45]],"Date","Sales", [["Apr", 12], ["Apr", 17], ["Dec", 45]], semi, {}, true)
drawn("C24 date-like SKU", [["SKU","Qty"], ["01-02", 10], ["1-2", 3], ["03-04", 20]],"SKU","Qty", [["01-02", 10], ["1-2", 3], ["03-04", 20]], comma)
drawn("C25 no-year JP", [["日付","客数"], ["9月2日", 50], ["9月9日", 12], ["10月12日", 5]],"日付","客数", [["9月", 50], ["9月", 12], ["10月", 5]], {}, {}, true)
drawn("C26 month order", [["Year","Month","Sales"], [2025,"Mar", 60], [2026,"Mar", 30], [2026,"May", 90]],"Month","Sales", [["Mar 2025", 60], ["Mar 2026", 30], ["May 2026", 90]], {}, {}, true)
total("C27 date in without", [["Date","Fare"], ["2026-01-01", 45], ["2026-10-01", 47], ["2026-11-01", 31]],"Fare", [47, 31], comma, wo("2026-1"))
total("C28 GB total ID", [["Order","Charge","Type"], ["T-01", 60,"Sale"], ["T-02", 40,"Sale"], [null, 100,"Total"]],"Charge", [60, 40])
drawn("C29 pivot group", [["Region","Store","Revenue"], ["West","A", 100], [null,"B", 80], ["West Total", null, 180], ["East","C", 20], ["East Total", null, 20], ["Grand Total", null, 200]],"Region","Revenue", [["West", 100], ["West", 80], ["East", 20]])
total("C30 separate totals", [["区分","売上"], ["第1課", 120], ["第2課", 180], ["合計", 300], ["平均", 150]],"売上", [120, 180])
made("D01 cumulative empty", [["Date","Sales"], ["2026-01-01", 10], ["2026-01-02", f("5+5")], ["2026-01-03", 20]], sh(calc("YTD","cumulative([Sales])")), {col: {YTD: [10, null, null]}})
made("D02 running returns", [["日期","销售额","退货额"], ["9月1日", 10, 2], ["9月2日", 20, 3], ["9月3日", 30, 10]], sh(calc("净额","[销售额]-[退货额]"), calc("累计净额","running([净额])")), {col: {净额: [10-2, 20-3, 30-10], 累计净额: running([10-2, 20-3, 30-10])}, formulas: ["SUM(D$2:D4)"]})
made("D03 shift blanks", [["员工","周一","周二","周三"], ["陈", 8, null, 5], ["张", 0, 6, 5], ["李", 7, 0, 6]], sh(calc("工时","[周一]+[周二]+[周三]","number", {total:"sum"})), {col: {工时: [8+5, 6+5, 7+6]}, totals: {工时: sum([8, 5, 6, 5, 7, 6])}})
made("D04 unpriced invoice", [["Item","Qty","Price","Paid"], ["Book", 2, 30, 20], ["Bag", 3,"Pending", 14], ["Cap", 2, 10, 8]], sh(calc("Subtotal","[Qty]*[Price]"), calc("Remainder","[Subtotal]-[Paid]")), {col: {Subtotal: [60, null, 20], Remainder: [60-20, null, 20-8]}})
made("D05 wages", [["Employee","Hours","Pay"], ["A", 8, 160], ["B", 0, 25], ["C", 7, 210]], sh(calc("Rate","[Pay]/[Hours]"), calc("Adjusted","[Rate]+1")), {col: {Rate: [160/8, null, 210/7], Adjusted: [160/8+1, null, 210/7+1]}})
made("D06 sheet again missing", [["Account","Cost","Paid"], ["Office", 25, 8], ["Car", f("10+9"), 9]], sh(calc("Due","[Cost]-[Paid]")), {col: {Due: [25-8, null]}}, {next: bar("Account","Due")})
made("D07 made date filter", [["Date","Bank","Debit"], ["03/04/2026","NW", 15], ["04/03/2026","BoA", 40], ["17/04/2026","NW", 33]], bar("Date","Debit"), {totals: {Debit: sum([15, 33])}}, {next: {...only("Date","2026-04"), ...sh(col("Debit"))}})
made("D08 repeated headers units", [["Product","Sales (USD)","Sales (EUR)"], ["Pen", 100, 89], ["Notebook", 20, 16], ["Ruler", 34, 30]], sh(col("Sales (EUR)"), col("Sales (USD)")), {totals: {"Sales (USD)": sum([20])}}, {next: {...only("Sales (EUR)","16"), ...sh(col("Sales (USD)"))}})
made("D09 status mixed", [["类型","金额"], ["支出", 30], ["收入", 120], ["收入", 80]], sh(col("金额")), {totals: {金额: sum([30, 120, 80])}, warn:/支出.*收入|收入.*支出/})
made("D10 two years", [["Date","Amount"], ["2025-09-10", 30], ["2026-09-20", 40]], sh(col("Amount")), {totals: {Amount: sum([30, 40])}, warn:/2025.*2026|2026.*2025/})
made("D11 year omission", [["年","品名","売上"], [2025,"豆", 19], [2026,"豆", 28]], bar("品名","売上"), {chart: Object.fromEntries(([["豆", 19+28]] as Array<[string, number]>).map(([k, v]) => [k, [v]])), warn:/2025.*2026|2026.*2025/})
made("D12 alternate currencies", [["Shop","Cost"], ["Store","$20"], ["Cafe","€12"], ["Gym","€50"]], {...only("Shop","Store"), ...sh(col("Cost"))}, {totals: {Cost: sum([20])}})
made("D13 unit header percent", [["Product","Price","Discount (%)"], ["Book", 80, 10], ["Cup", 40, 25]], sh({title:"Discount (%)", type:"percent"}, calc("Net","[Price]*(1-[Discount (%)])","money")), {col: {Net: ([[80, 10], [40, 25]] as Array<[number, number]>).map(([p, d]) => p*(1-d/100))}}, comma)
made("D14 time pay", [["日","時給","時間"], ["金", 1200, n(8/24,"[h]:mm")], ["土", 1500, n(7.5/24,"[h]:mm")]], sh(calc("給与","[時給]*[時間]*24")), {col: {給与: [1200*8, 1500*7.5]}})
made("D15 year code", [["班组","月份","出库"], [2001, 1, 20], [2002, 1, 40], [2002, 2, 80]], bar("月份","出库"), {chart: Object.fromEntries(([["1", 20+40], ["2", 80]] as Array<[string, number]>).map(([k, v]) => [k, [v]]))})
made("D16 multi-rate calc", [["Mileage","Rate","Employee"], ["301.5", 0.45,"A"], ["100", 0.45,"B"]], sh(calc("Reimburse","[Mileage]*[Rate]","money", {total:"sum"})), {col: {Reimburse: [301.5*.45, 100*.45]}, totals: {Reimburse: (301.5+100)*.45}}, comma)
made("D17 accumulated graph", [["日付","金額"], ["2026/4/1", 1200], ["2026/4/8", 200], ["2026/5/1", 500]], {...sh(calc("累計","累計([金額])")), ...bar("日付","累計", true)}, {chart: Object.fromEntries(([["4月", 1200+200], ["5月", 1200+200+500]] as Array<[string, number]>).map(([k, v]) => [k, [v]])), col: {累計: running([1200, 200, 500])}})
made("D18 aggregate of dates", [["Check in","Check out"], [day("2026-01-01"), day("2026-01-10")], [day("2026-02-25"), day("2026-03-01")]], sh(calc("Nights","[Check out]-[Check in]","number", {total:"sum"})), {col: {Nights: [9, 4]}, totals: {Nights: sum([9, 4])}})
made("D19 workbook filter", [["类别","金额"], ["支出", 8], ["收入", 10], ["支出", 11]], sh(calc("累计","累计([金额])")), {col: {累计: running([8, 11])}}, {next: {...only("类别","支出"), ...bar("类别","累计")}})
made("D20 tiny fee", [["Item","Annual price"], ["Check", 0.01], ["Charge", 12]], sh(calc("Monthly","[Annual price]/12","money")), {col: {Monthly: [round(.01/12), round(12/12)]}})
made("E01 exact redraw", [["Item","Sales (USD)","Sales (EUR)"], ["Hat", 20, 18], ["Belt", 22, 20], ["Scarf", 35, 31]], sh(col("Sales (USD)"), col("Sales (EUR)")), {totals: {"Sales (USD)": sum([22])}}, {next: {...only("Sales (EUR)","20"), ...sh(col("Sales (USD)"))}})
made("E02 cumulative redo", [["Item","Amount"], ["Tea", 12], ["Book", f("8*10")], ["Pen", 3]], sh(calc("Cumulative","running([Amount])")), {col: {Cumulative: [12, null, null]}}, {next: bar("Item","Cumulative")})
total("E03 exam report", [["Name","Math"], ["Lee", 98], ["Sam", 72], ["Pat", 76], ["Median", 76], ["Max", 98], ["Min", 72]],"Math", [98, 72, 76], {}, {},"avg")
total("E04 stored and rounded", [["Meal","Tip","Bill"], ["Dinner", n(.4,"0"), 100], ["Lunch", 0, 20], ["Snack", 1, 10]],"Bill", [20], {}, {...only("Tip","0"), ...sh(col("Bill"), {title:"Tip", type:"number"})})
total("E05 hidden sign", [["Site","Profit"], ["A", n(-60,"0;;0")], ["B", n(90,"0;;0")]],"Profit", [-60, 90])
total("E06 JPY semi", [["利用店","利用金額（円）"], ["書店","1,200円"], ["ホテル","9,850円"], ["バス","350円"]],"利用金額（円）", [1200, 9850, 350], semi)
total("E07 quantities", [["Region","Orders (thousands)"], ["North", n(150,"0,")], ["South", n(320,"0,")]],"Orders (thousands)", [150/1000, 320/1000])
drawn("E08 pivot years", [["Department", 2025, 2026], ["Engineering", 25, 31], ["Support", 14, 18], ["Total", 39, 49]],"Department","2026", [["Engineering", 31], ["Support", 18]])
total("E09 cost splits", [["SKU","Cost","Qty"], ["A","€1,25", 15], ["B","€1,00", 12], ["C","€1,25", 3]],"Qty", [15, 3], semi, only("Cost","€1,25"))
made("E10 duplicate schema", [["Code","Group","Cost"], ["01","A", 80], ["02","B", 65], ["03","A", 33]], {sheets: [{name:"April", columns: [col("Cost")]}], ...only("Group","A")}, {totals: {Cost: sum([80, 33])}}, {name:"April", more: [{name:"May", rows: [["Code","Group","Cost"], ["04","A", 900]]}]})
made("E11 replay FX", [["Station","Cost"], ["London","£15"], ["Paris","€50"], ["York","£23"]], sh(col("Cost")), {totals: {Cost: sum([15, 23])}, warn:/€50|Paris|不同|没有算|未计|未算/}, {next: sh(col("Cost"))})
made("E12 plain missing", [["Product","Revenue","Tax"], ["Tea", 48, 8], ["Pie", null, 4], ["Milk", 30, 5]], sh(calc("Net","[Revenue]-[Tax]")), {col: {Net: [48-8, 0-4, 30-5]}, warn:/空/})
drawn("E13 positive pie", [["Category","Sales"], ["Books", 30], ["Art", 12], ["Books", 6], ["Total", 48]],"Category","Sales", [["Books", 30], ["Art", 12], ["Books", 6]], comma, {chart: {kind:"pie", labels:"Category", values: ["Sales"]}})
made("E14 daily totals", [["Month","Sales"], ["Jan", 32], ["Feb", 40], ["Mar", 8], ["Quarter", f("SUM(B2:B4)", 80)]], sh(calc("YTD","cumulative([Sales])")), {col: {YTD: running([32, 40, 8])}, formulas: ["SUM(B$2:B4)"]})
total("F01 marks limits", [["Student","Math"], ["Amy", 98], ["Liam", 72], ["Mia", 76], ["Noah", 80], ["Max", 98], ["Min", 72]],"Math", [98, 72, 76, 80], comma, {},"avg")
made("F02 amounts trailing", [["Item","Amount","Line kind"], ["Rice", 8,"Sale"], ["Soap", 11,"Sale"], [null, 19,"Subtotal"], ["Bag", 2,"Sale"]], sh(calc("Cumulative","running([Amount])")), {col: {Cumulative: running([8, 11, 2])}})
total("F03 month yearless", [["Date","Amount"], ["13/04", 10], ["06/04", 20], ["01/06", 30]],"Amount", [10, 20], comma, only("Date","April"))
total("F04 grouping", [["金额","月份"], [140,"1月"], [180,"2月"], [320,"合计"]],"金额", [140, 180], comma, wo("合计"))
made("F05 stock percent", [["Part","Qty","Scrap %"], ["A", 160,"5%"], ["B", 80,"10%"]], sh(calc("Good units","[Qty]*(1-[Scrap %])")), {col: {"Good units": [160*.95, 80*.9]}}, tabs)
total("F06 preamble", [["2026年4月家計簿"], ["単位：円"], [], ["日付","項目","金額"], ["4月1日","水道", 7000], ["4月2日","食費", 5440], [], ["備考：レシートなし"]],"金額", [7000, 5440])
made("F07 month date formats", [["Date","Purchases"], ["15/01/2026", 10], ["03/02/2026", 12], ["11/02/2026", 20], ["01/03/2026", 40]], {...only("Date","2026-02"), ...sh(calc("Running","running([Purchases])"))}, {col: {Running: running([12, 20])}, formulas: ["SUM(B$2:B3)"]}, comma)
made("F08 typed as percent", [["Task","Progress (%)"], ["Design", 25], ["Develop", 80]], sh(col("Progress (%)","avg","percent")), {totals: {"Progress (%)": avg([25, 80])}}, comma)

export const SHORT = cases;
