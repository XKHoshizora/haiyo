import { book, type Cell } from "./book.ts";
import { bar, calc, cum, csv, D, pie, r2, type Ask, type Figure } from "./figures.ts";

/**
 * Seven causes of a wrong figure that nothing in the answer showed (tests/sent-figures.test.ts). `R…`: the sheets the reviewer of round 4
 * found, under their numbers. `M…`: sheets made to break the seven rules that came of them. What is right is worked out here from the rows.
 */
const cases: Figure[] = [];
type Row = Cell[];
const text = (rows: Row[], sep = ","): string => csv(rows as Array<Array<string | number | null>>, sep);
const sheet = (name: string, rows: Row[]): Buffer => book({ name, rows });
const total = (...titles: string[]): Ask => ({ sheets: [{ columns: titles.map((title) => ({ title, type: "number", total: "sum" })) }] });
const only = (column: string, ...words: string[]): Ask => ({ only: { column, words } });
/** What the numbers of a column come to, of the rows that `are` wanted. */
const sum = (rows: readonly Row[], c: number, are: (r: Row) => boolean = () => true): number => r2(rows.filter(are).reduce((n, r) => n + Number(r[c] ?? 0), 0));
const add = (id: string, file: Figure["file"], ask: Ask, want: Figure["want"], more: Pick<Figure, "next" | "says"> = {}): void => void cases.push({ id, file, ask, want, ...more });

// ---- 1. what a filter compares
const starts: Row[] = [["令和8年12月24日 09:00", 14], ["令和8年12月24日 17:00", 8], ["令和8年12月24日 09:00", 6], ["令和8年12月25日 09:00", 9]];
add("R27 a day with its time", text([["開始", "参加者数"], ...starts]), { ...total("参加者数"), ...only("開始", "令和8年12月24日 09:00") }, { totals: { 参加者数: sum(starts, 1, (r) => r[0] === "令和8年12月24日 09:00") } });
const tickets: Row[] = [["港澳", "HK$50", 12], ["内地", "50元", 31], ["华北", "50元", 28], ["海外", "$50", 4]];
add("R32 a price with its currency", text([["区域", "门票", "人数"], ...tickets]), { ...total("人数"), ...only("门票", "50元") }, { totals: { 人数: sum(tickets, 2, (r) => r[1] === "50元") } });
const classes: Row[] = [["赤", "1-2", 31], ["青", "01-02", 15], ["緑", "1-2", 19], ["橙", "1-1", 17]];
add("R33 a class", text([["会場", "クラス", "人数"], ...classes]), { ...total("人数"), ...only("クラス", "1-2") }, { totals: { 人数: sum(classes, 2, (r) => r[1] === "1-2") } }, { says: /01-02 1 行/ });
const bands: Row[] = [["Goose", "1", 7], ["Duck", "1.0", 14], ["Swan", "1", 3], ["Ibis", "2", 22]];
add("R41 a band kept as text", sheet("Birds", [["Species", "Band", "Tagged"], ...bands]), { ...total("Tagged"), ...only("Band", "1") }, { totals: { Tagged: sum(bands, 2, (r) => r[1] === "1") } }, { says: /1\.0 1 行/ });
const gates: Row[] = [["East", "3-4", 8], ["West", "3/4", 9], ["North", "3-4", 17], ["South", "4-5", 20]];
add("R107 a band with a hyphen", text([["Gate", "Band", "Check-ins"], ...gates]), { ...total("Check-ins"), ...only("Band", "3-4") }, { totals: { "Check-ins": sum(gates, 2, (r) => r[1] === "3-4") } }, { says: /3\/4 1 行/ });
const plans: Row[] = [["North", "2.0", 250], ["West", "2.00", 125], ["East", "2.0", 450], ["South", "3.0", 195]];
add("R108 a version", sheet("Plans", [["Region", "Plan", "Installs"], ...plans]), { ...total("Installs"), ...only("Plan", "2.0") }, { totals: { Installs: sum(plans, 2, (r) => r[1] === "2.0") } }, { says: /2\.00 1 行/ });
const vouchers: Row[] = [["Hill", "12-04", 23], ["Park", "12/04", 7], ["Pine", "12-04", 9], ["Lake", "12-05", 19]];
add("R119 a voucher code", sheet("Vouchers", [["Studio", "Voucher code", "Redeemed"], ...vouchers]), { ...total("Redeemed"), ...only("Voucher code", "12-04") }, { totals: { Redeemed: sum(vouchers, 2, (r) => r[1] === "12-04") } }, { says: /12\/04 1 行/ });

const twice: Row[] = [["2026-09-03", "茶", 11], ["2026/9/3", "糖", 5], ["2026-09-03", "米", 20], ["2026-09-04", "油", 40]];
add("M1 one day in two spellings: the one asked for, and the other told", text([["日期", "品名", "数量"], ...twice]), { ...total("数量"), ...only("日期", "2026-09-03") }, { totals: { 数量: sum(twice, 2, (r) => r[0] === "2026-09-03") } }, { says: /2026\/9\/3 1 行.*words/ });
add("M2 both spellings asked for", text([["日期", "品名", "数量"], ...twice]), { ...total("数量"), ...only("日期", "2026-09-03", "2026/9/3") }, { totals: { 数量: sum(twice, 2, (r) => r[0] !== "2026-09-04") } });
const slots: Row[] = [["2026/12/24 9:00", 5], ["2026/12/24 17:00", 70], ["2026/12/24 9:00", 6], ["2026/12/25 9:00", 90]];
add("M3 a time spelled in a way no cell has it", text([["时段", "人数"], ...slots]), { ...total("人数"), ...only("时段", "2026-12-24 09:00") }, { totals: { 人数: sum(slots, 1, (r) => r[0] === "2026/12/24 9:00") } }, { says: /2026\/12\/24 9:00 2 行/ });
const nights: Row[] = [["2026/12/24 0:00", 3], ["2026/12/24 8:00", 50], ["2026/12/24 0:00", 4]];
add("M4 midnight is a time", text([["时段", "人数"], ...nights]), { ...total("人数"), ...only("时段", "2026-12-24 00:00") }, { totals: { 人数: sum(nights, 1, (r) => String(r[0]).endsWith(" 0:00")) } });
const prices: Row[] = [["甲", "50元", 3], ["乙", "HK$50", 40], ["丙", "50 元", 8], ["丁", "50", 100]];
add("M5 a price written with another sign for the same money", text([["店", "票价", "张数"], ...prices]), { ...total("张数"), ...only("票价", "RMB50") }, { totals: { 张数: sum(prices, 2, (r) => /元/.test(String(r[1]))) } });
add("M6 `without` one class, and the like told", text([["会場", "クラス", "人数"], ...classes]), { ...total("人数"), without: ["1-2"] }, { totals: { 人数: sum(classes, 2, (r) => r[1] !== "1-2") } }, { says: /01-02 1 行/ });
const era: Row[] = [["令和8年9月3日", 12], ["令和8年9月4日", 30], ["令和8年9月5日", 7]];
add("M7 `without` a day no cell spells so", text([["日付", "数"], ...era]), { ...total("数"), without: ["2026-09-04"] }, { totals: { 数: sum(era, 1, (r) => r[0] !== "令和8年9月4日") } }, { says: /去掉了 1 行（第 3 行）/ });

// ---- 2. a separator that could be either
add("R25 three decimals between semicolons", text([["Batch", "Yield (kg)"], ["Oil", "2.125"], ["Meal", "10.375"], ["Hull", "3.250"]], ";"), total("Yield (kg)"), { totals: { "Yield (kg)": 2.125 + 10.375 + 3.25 } });
add("R101 the head speaks of decimals", text([["Aid", "Mass (kg to 3 decimals)"], ["Soap", "1.250"], ["Flour", "4.750"], ["Pasta", "2.500"]], ";"), total("Mass (kg to 3 decimals)"), { totals: { "Mass (kg to 3 decimals)": 1.25 + 4.75 + 2.5 } });
add("M8 小数 in the head", text([["批次", "重量（kg，保留三位小数）"], ["一", "1.125"], ["二", "20.250"]], ";"), total("重量（kg，保留三位小数）"), { totals: { "重量（kg，保留三位小数）": 1.125 + 20.25 } });
add("M9 a decimal comma under a head that speaks of decimals", text([["Charge", "Gewicht (3 decimals)"], ["A", "1,125"], ["B", "2,250"]], ";"), total("Gewicht (3 decimals)"), { totals: { "Gewicht (3 decimals)": 1.125 + 2.25 } });
add("M10 inhabitants with a point for the thousands", text([["Stadt", "Einwohner"], ["Ulm", "126.949"], ["Trier", "112.195"]]), total("Einwohner"), { totals: { Einwohner: 126949 + 112195 } });

// ---- 3. a part of the row above, and a total before its parts
const teams: Row[] = [["甲", 16], ["乙", 14], ["丙", 20]];
add("R56 其中：", text([["班组", "发放数"], ...teams, ["其中：儿童", 9]]), total("发放数"), { totals: { 发放数: sum(teams, 1) } }, { says: /第 5 行.*其中:?：?儿童/ });
const sexes: Row[] = [["男", 12], ["女", 9]];
add("R57 うち", text([["種目", "人数"], ...sexes, ["うち初参加", 4]]), total("人数"), { totals: { 人数: sum(sexes, 1) } }, { says: /うち初参加/ });
const towns: Row[] = [["North", 87], ["South", 112]];
add("R58 of which", text([["Town", "Families served"], ...towns, ["Of which single parents", 33]]), total("Families served"), { totals: { "Families served": sum(towns, 1) } }, { says: /Of which single par/ });
const gifts: Row[] = [["Table 1", 1800], ["Chan", 1000], ["Lin", 800], ["Table 2", 1500], ["Patel", 900], ["Jones", 600]];
add("R59 a table's gifts before each guest's", text([["Seat", "Gift"], ...gifts]), total("Gift"), { totals: { Gift: sum(gifts, 1, (r) => !String(r[0]).startsWith("Table")) } });

const visits: Row[] = [["体检", 30], ["其中一次", 5], ["其中一项活动", 7], ["复查", 12]];
add("M11 其中一次 is a name", text([["项目", "人次"], ...visits]), total("人次"), { totals: { 人次: sum(visits, 1) } });
const names: Row[] = [["内田", 3], ["うちわ", 8], ["内科", 6], ["うちだ", 2]];
add("M12 内 and うち at the start of a name", text([["名前", "個数"], ...names]), total("個数"), { totals: { 個数: sum(names, 1) } });
const guests: Row[] = [["甲村", 16], ["其中：儿童", 9], ["成人", 7], ["乙村", 14]];
add("M13 the part after 其中： has no word of its own", text([["村", "人数"], ...guests]), total("人数"), { totals: { 人数: sum(guests, 1, (r) => String(r[0]).endsWith("村")) } }, { says: /第 3、4 行/ });
const bare: Row[] = [["东区", 50], ["西区", 41], ["其中：", null], ["老人", 13], ["儿童", 8]];
add("M14 其中： alone above its parts", text([["区", "人数"], ...bare]), total("人数"), { totals: { 人数: sum(bare, 1, (r) => String(r[0]).endsWith("区")) } }, { says: /「老人」|第 4、5、6 行/ });
const staff: Row[] = [["本社", 40], ["（うち女性）", 18], ["支社", 25], ["（うち女性）", 11]];
add("M15 （うち女性） under each", text([["所属", "人数"], ...staff]), total("人数"), { totals: { 人数: sum(staff, 1, (r) => String(r[0]).endsWith("社")) } });
const above: Row[] = [["小计", 30], ["笔", 10], ["纸", 20], ["小计", 50], ["车票", 20], ["住宿", 30]];
add("M16 小计 above its parts", text([["项目", "金额"], ...above]), total("金额"), { totals: { 金额: sum(above, 1, (r) => r[0] !== "小计") } });
const topped: Row[] = [["合计", 66], ["笔", 11], ["纸", 20], ["灯", 35]];
add("M17 合计 on top of everything", text([["项目", "金额"], ...topped]), { ...total("金额"), chart: pie("项目", ["金额"]) }, { totals: { 金额: sum(topped, 1, (r) => r[0] !== "合计") }, chart: { 笔: [11], 纸: [20], 灯: [35] } });
const depts: Row[] = [["行政", 30, 9], ["甲", 10, 4], ["乙", 20, 5], ["销售", 55, 13], ["丙", 25, 6], ["丁", 30, 7]];
add("M18 groups before their people, in two columns", text([["名称", "报销", "天数"], ...depts]), total("报销", "天数"), { totals: { 报销: sum(depts, 1, (r) => /[甲乙丙丁]/.test(String(r[0]))), 天数: sum(depts, 2, (r) => /[甲乙丙丁]/.test(String(r[0]))) } });

// ---- 4. a second table in the same sheet
const fees: Row[] = [["加藤", 800], ["進藤", 500]];
add("R69 last year's fees below an empty row", sheet("会費", [["本年会費"], ["氏名", "会費"], ...fees, [], ["昨年会費"], ["氏名", "会費"], ["小林", 600], ["渡辺", 900]]), total("会費"), { totals: { 会費: sum(fees, 1) } }, { says: /「昨年会費」.*2 行/ });
const paid: Row[] = [["林", 30], ["陈", 40]];
add("R70 what is owed right below what was paid", text([["本期缴费"], ["会员", "金额"], ...paid, ["上期欠费"], ["会员", "金额"], ["田", 55], ["王", 75]]), total("金额"), { totals: { 金额: sum(paid, 1) } }, { says: /「上期欠费」.*2 行/ });

const pages: Row[] = [["甲", 10], ["乙", 25], ["丙", 31], ["丁", 4]];
add("M19 第 2 页 above the header of the next page", text([["姓名", "金额"], pages[0]!, pages[1]!, ["第 2 页"], ["姓名", "金额"], pages[2]!, pages[3]!]), total("金额"), { totals: { 金额: sum(pages, 1) } });
add("M20 the title once more on the next page", sheet("出库", [["九月出库单"], ["姓名", "金额"], pages[0]!, pages[1]!, ["九月出库单（续）"], ["姓名", "金额"], pages[2]!, pages[3]!]), total("金额"), { totals: { 金额: sum(pages, 1) } });
add("M21 two tables of one header and no title: added, and told", text([["姓名", "金额"], pages[0]!, pages[1]!, [null, null], ["姓名", "金额"], pages[2]!, pages[3]!]), total("金额"), { totals: { 金额: sum(pages, 1) } }, { says: /第 5 行又是一遍列名.*2 行/ });
add("M22 three years, each with its title", sheet("年费", [["2026 年"], ["会员", "年费"], ["甲", 70], ["乙", 80], ["2025 年"], ["会员", "年费"], ["甲", 60], ["2024 年"], ["会员", "年费"], ["甲", 50], ["丙", 55], ["丁", 58]]), total("年费"), { totals: { 年费: 70 + 80 } }, { says: /「2025 年」.*1 行.*「2024 年」.*3 行/ });
add("M23 the table below calls its numbers something else", text([["本期缴费"], ["会员", "金额"], ...paid, ["上期欠费"], ["会员", "欠额"], ["田", 55], ["王", 75]]), total("金额"), { totals: { 金额: sum(paid, 1) } }, { says: /「上期欠费」/ });
add("M24 an empty row between the title below and its header", sheet("s", [["会员", "金额"], ...paid, [], ["上期欠费"], [], ["会员", "金额"], ["田", 55]]), { chart: bar("会员", ["金额"]) }, { chart: { 林: [30], 陈: [40] } }, { says: /「上期欠费」.*1 行/ });

// ---- 5. currencies and units in a column of their own
const trip: Row[] = [["Food", 100, "EUR"], ["Candles", 500, "JPY"], ["Cake", 40, "GBP"]];
add("R81 three currencies, each once", text([["Name", "Amount", "Currency"], ...trip]), total("Amount"), { none: true }, { says: /不是同一种钱.*EUR 1 行、JPY 1 行、GBP 1 行.*only/ });
add("M25 one of them asked for", text([["Name", "Amount", "Currency"], ...trip]), { ...total("Amount"), ...only("Currency", "JPY") }, { totals: { Amount: 500 } });
const spent: Row[] = [["饭", 100, "CNY"], ["票", 30, "USD"], ["茶", 50, "人民币"], ["书", 12, "美元"], ["灯", 8, "USD"]];
add("M26 a bar for each currency, and no total of them all", text([["项目", "金额", "币种"], ...spent]), { chart: bar("币种", ["金额"]), ...total("金额") }, { chart: { CNY: [100], USD: [38], 人民币: [50], 美元: [12] }, totals: { 金额: undefined } });
add("M27 a pie of two currencies", text([["项目", "金额", "币种"], ...spent.slice(0, 2)]), { chart: pie("项目", ["金额"]) }, { none: true }, { says: /不是同一种钱.*labels/ });
add("M28 how many were bought, whatever they were paid in", text([["Item", "Qty", "Price", "Currency"], ["Pen", 3, 2, "EUR"], ["Cup", 4, 700, "JPY"]]), total("Qty"), { totals: { Qty: 3 + 4 } });
const rates: Row[] = [["Food", 100, "EUR", 1.1], ["Tea", 500, "JPY", 0.01], ["Cake", 40, "GBP", 1.25]];
add("M29 counted over into one currency", text([["Name", "Amount", "Currency", "FX rate"], ...rates]), { sheets: calc("In USD", "[Amount]*[FX rate]", { total: "sum" }) }, { totals: { "In USD": r2(rates.reduce((n, r) => n + Number(r[1]) * Number(r[3]), 0)) } });
add("M30 a running total over two currencies", text([["Date", "Amount", "Currency"], ["2026-09-01", 10, "THB"], ["2026-09-02", 20, "MYR"]]), { sheets: calc("So far", "running([Amount])") }, { none: true }, { says: /不是同一种钱.*THB 1 行、MYR 1 行/ });
add("M31 kg and g in a column", text([["货", "数量", "单位"], ["米", 2, "kg"], ["盐", 500, "g"]]), total("数量"), { totals: { 数量: 2.5 } });

// ---- 6. a calculated column is judged as any other
const areas: Row[] = [["A", 130, 10], ["B", 110, 7], ["C", 130, 8]];
const taken = areas.map((r) => Number(r[1]) + Number(r[2]));
add("R128 the row of sums has no name", sheet("Takings", [["Area", "Cash", "Card"], ...areas, [null, 370, 25]]), { sheets: calc("Proceeds", "[Cash]+[Card]", { total: "sum" }) }, { totals: { Proceeds: taken.reduce((a, b) => a + b, 0) }, col: { Proceeds: taken } });
const crews: Row[] = [["Red", 31, 4], ["Blue", 40, 9], ["Gold", 22, 8]];
add("M32 the row of sums has a name no list knows", text([["Team", "Adults", "Children"], ...crews, ["All teams", sum(crews, 1), sum(crews, 2)]]), { sheets: calc("Heads", "[Adults]+[Children]", { total: "sum" }) }, { totals: { Heads: sum(crews, 1) + sum(crews, 2) } }, { says: /「All teams」/ });
add("M33 a running total ends above the row of sums", sheet("Takings", [["Area", "Cash", "Card"], ...areas, [null, 370, 25]]), { sheets: calc("So far", "running([Cash]+[Card])") }, { col: { "So far": cum(taken) } });
add("M34 worked out of one column alone: told", text([["Item", "Net"], ["Tea", 10], ["Rice", 25], ["Everything", 35]]), { sheets: calc("Gross", "[Net]*2", { total: "sum" }) }, { totals: { Gross: 70 } });
const grown: Row[] = [["小川", 8, 160], ["阿离", 4, 80], ["团子", 12, 240]];
add("M35 one who worked as long as the two before is a person", text([["姓名", "工时", "工资"], ...grown]), { sheets: calc("实发", "[工资]-[工时]", { total: "sum" }) }, { totals: { 实发: sum(grown, 2) - sum(grown, 1) } });

// ---- 7. a filter is for the sheet it is about
const door: Row[] = [["2026-12-24 09:00", "N", 11], ["2026-12-24 09:00", "S", 9], ["2026-12-25 09:00", "N", 5]];
const hire: Row[] = [["2026-12-24 09:00", 12], ["2026-12-24 17:00", 50], ["2026-12-24 09:00", 18]];
const both = book({ name: "Door", rows: [["Slot", "Gate", "People"], ...door] }, { name: "Hire", rows: [["Slot", "Fees"], ...hire] });
const named = (...pairs: Array<[string, string]>): Ask => ({ sheets: pairs.map(([name, title]) => ({ name, columns: [{ title, type: "number", total: "sum" }] })) });
add("R96+ the other sheet stays as it was", both, named(["Door", "People"], ["Hire", "Fees"]), { chart: { N: [11], S: [9] }, others: { Hire: { Fees: sum(hire, 1) } } }, { next: { ...only("Slot", "2026-12-24 09:00"), chart: bar("Gate", ["People"]) }, says: /只挑了「Door」表的行，别的表没有动/ });
const zoo: Row[] = [["Sat", "East", 18], ["Sun", "West", 16], ["Sat", "South", 9]];
const waste: Row[] = [["Sat", "Paper", 1], ["Sat", "Cans", "1/2"], ["Sat", "Plastic", 2], ["Sun", "Glass", 4]];
add("R131+ what was left out of the other sheet is told again", book({ name: "Visitors", rows: [["Day", "Gate", "Children"], ...zoo] }, { name: "Recycling", rows: [["Day", "Bag", "Weight (kg)"], ...waste] }), named(["Visitors", "Children"], ["Recycling", "Weight (kg)"]), { chart: { East: [18], South: [9] }, others: { Recycling: { "Weight (kg)": 1 + 2 + 4 } } }, { next: { ...only("Day", "Sat"), chart: bar("Gate", ["Children"]) }, says: /「Recycling」表：「Weight \(kg\)」有 1 格不是/ });
add("M36 `without` for the sheet that is drawn alone", both, named(["Door", "People"], ["Hire", "Fees"]), { chart: { N: [5] }, others: { Hire: { Fees: sum(hire, 1) } } }, { next: { without: ["2026-12-24 09:00"], chart: bar("Gate", ["People"]) } });
add("M37 a filter two sheets could have, and neither named", both, named(["Door", "People"], ["Hire", "Fees"]), { none: true }, { next: only("Slot", "2026-12-24 09:00"), says: /2 张表.*Door、Hire.*name/ });
const british: Row[] = [["03/04/2026", 15], ["04/03/2026", 40], ["17/04/2026", 33]];
add("M38 days that begin with the day still do when drawn again", text([["Day", "Fare"], ...british]), total("Fare"), { totals: { Fare: sum(british, 1, (r) => String(r[0]).slice(3, 5) === "04") } }, { next: { ...only("Day", "2026-04"), ...total("Fare") } });

// ---- and once more, where the rules meet
const autumn: Row[] = [["2026-09-01", 10, "EUR"], ["2026-09-02", 20, "JPY"], ["2026-10-01", 5, "EUR"]];
add("M39 a month of two currencies", text([["Date", "Amount", "Currency"], ...autumn]), { chart: bar("Date", ["Amount"], { by: "month" }) }, { none: true }, { says: /不是同一种钱.*EUR 2 行、JPY 1 行/ });
const byMoney = { chart: bar("币种", ["金额"]) };
add("M40 bars by currency, then a pie of them", text([["项目", "金额", "币种"], ...spent]), byMoney, { none: true }, { next: { chart: pie("币种", ["金额"]) }, says: /不是同一种钱/ });
add("M41 bars by currency, then one of them added up", text([["项目", "金额", "币种"], ...spent]), byMoney, { totals: { 金额: sum(spent, 1, (r) => r[2] === "USD") } }, { next: { ...only("币种", "USD"), ...total("金额") } });
add("M42 a picture of a calculated column, above a row of sums without a name", sheet("Takings", [["Area", "Cash", "Card"], ...areas, [null, 370, 25]]), { sheets: calc("Proceeds", "[Cash]+[Card]"), chart: bar("Area", ["Proceeds"]) }, { chart: Object.fromEntries(areas.map((r, i) => [String(r[0]), [taken[i]!]])) });
add("M43 the part itself asked for", text([["班组", "发放数"], ...teams, ["其中：儿童", 9]]), { ...total("发放数"), ...only("班组", "其中：儿童") }, { totals: { 发放数: 9 } });
const small: Row[] = [["甲", 1, 2], ["乙", 2, 1], ["丙", 3, 3], ["丁", 4, 1]];
add("M44 one who has as many as two others: left out, and how to have the row", text([["姓名", "进球", "助攻"], ...small]), total("进球", "助攻"), { totals: { 进球: 1 + 2 + 4, 助攻: 2 + 1 + 1 } }, { says: /第 4 行（「丙」）.*当成合计.*only/ });
add("M45 and with every name written the row counts", text([["姓名", "进球", "助攻"], ...small]), { ...total("进球", "助攻"), ...only("姓名", "甲", "乙", "丙", "丁") }, { totals: { 进球: sum(small, 1), 助攻: sum(small, 2) } });
add("M46 worked out of two currencies, and no rate", text([["Name", "Amount", "Currency"], ...trip]), { sheets: calc("With tip", "[Amount]*1.1", { total: "sum" }) }, { none: true }, { says: /「With tip」不是同一种钱/ });
add("M47 counted over, then one currency alone", text([["Name", "Amount", "Currency", "FX rate"], ...rates]), { sheets: calc("In USD", "[Amount]*[FX rate]", { total: "sum" }) }, { totals: { "In USD": r2(100 * 1.1) } }, { next: only("Currency", "EUR") });
const offices: Row[] = [["本社", 40], ["内訳：男", 22], ["内訳：女", 18], ["支社", 25]];
add("M48 内訳： under an office", text([["所属", "人数"], ...offices]), total("人数"), { totals: { 人数: sum(offices, 1, (r) => String(r[0]).endsWith("社")) } }, { says: /内訳/ });
add("M49 only the table below has a title", text([["会员", "金额"], ...paid, ["去年"], ["会员", "金额"], ["田", 55]]), total("金额"), { totals: { 金额: sum(paid, 1) } }, { says: /「去年」.*1 行/ });

export const CAUSES = cases;
