import { book, type Cell } from "./book.ts";
import { bar, calc, cum, csv, pie, r2, type Ask, type Figure } from "./figures.ts";

/**
 * Sheets made to break seven rules that once guessed which rows count, which title says what a comma is and which words are one currency
 * (tests/sent-figures.test.ts). The rules are gone; the sheets stay. What is right is worked out here from the rows; where the code makes something
 * else, for it does only what it is told, `shows` are the words of the receipt that say so.
 */
const cases: Figure[] = [];
type Row = Cell[];
const text = (rows: Row[], sep = ","): string => csv(rows as Array<Array<string | number | null>>, sep);
const sheet = (name: string, rows: Row[]): Buffer => book({ name, rows });
const total = (...titles: string[]): Ask => ({ sheets: [{ columns: titles.map((title) => ({ title, type: "number", total: "sum" })) }] });
const only = (column: string, ...words: string[]): Ask => ({ only: { column, words } });
/** What the numbers of a column come to, of the rows that `are` wanted. */
const sum = (rows: readonly Row[], c: number, are: (r: Row) => boolean = () => true): number => r2(rows.filter(are).reduce((n, r) => n + Number(r[c] ?? 0), 0));
const add = (id: string, file: Figure["file"], ask: Ask, want: Figure["want"], more: Pick<Figure, "next" | "says" | "shows"> = {}): void => void cases.push({ id, file, ask, want, ...more });

// ---- 1. what a filter compares
const twice: Row[] = [["2026-09-03", "茶", 11], ["2026/9/3", "糖", 5], ["2026-09-03", "米", 20], ["2026-09-04", "油", 40]];
add("M1 one day in two spellings: the one asked for, and the other told", text([["日期", "品名", "数量"], ...twice]), { ...total("数量"), ...only("日期", "2026-09-03") }, { totals: { 数量: sum(twice, 2, (r) => r[0] === "2026-09-03") } }, { says: /另外还有.*2026\/9\/3 1 行/ });
add("M2 both spellings asked for", text([["日期", "品名", "数量"], ...twice]), { ...total("数量"), ...only("日期", "2026-09-03", "2026/9/3") }, { totals: { 数量: sum(twice, 2, (r) => r[0] !== "2026-09-04") } }, { says: /取到的写法：2026-09-03 2 行、2026\/9\/3 1 行/ });
const slots: Row[] = [["2026/12/24 9:00", 5], ["2026/12/24 17:00", 70], ["2026/12/24 9:00", 6], ["2026/12/25 9:00", 90]];
add("M3 a time spelled in a way no cell has it", text([["时段", "人数"], ...slots]), { ...total("人数"), ...only("时段", "2026-12-24 09:00") }, { totals: { 人数: sum(slots, 1, (r) => r[0] === "2026/12/24 9:00") } }, { says: /另外还有.*2026\/12\/24 17:00 1 行/ });
const nights: Row[] = [["2026/12/24 0:00", 3], ["2026/12/24 8:00", 50], ["2026/12/24 0:00", 4]];
add("M4 midnight, spelled in a way no cell has it, is the whole day", text([["时段", "人数"], ...nights]), { ...total("人数"), ...only("时段", "2026-12-24 00:00") }, { totals: { 人数: sum(nights, 1, (r) => String(r[0]).endsWith(" 0:00")) } }, { shows: /取到的写法：.*2026\/12\/24 8:00 1 行/ });
const prices: Row[] = [["甲", "50元", 3], ["乙", "HK$50", 40], ["丙", "50 元", 8], ["丁", "50", 100]];
add("M5 a price written with another sign for the same money", text([["店", "票价", "张数"], ...prices]), { ...total("张数"), ...only("票价", "RMB50") }, { totals: { 张数: sum(prices, 2, (r) => /元/.test(String(r[1]))) } }, { says: /取到的写法：50元 1 行、50 元 1 行.*HK\$50 1 行/ });
const classes: Row[] = [["赤", "1-2", 31], ["青", "01-02", 15], ["緑", "1-2", 19], ["橙", "1-1", 17]];
add("M6 `without` one class, and the like told", text([["会場", "クラス", "人数"], ...classes]), { ...total("人数"), without: ["1-2"] }, { totals: { 人数: sum(classes, 2, (r) => r[1] !== "1-2") } }, { says: /「クラス」另外还有.*01-02 1 行/ });
const era: Row[] = [["令和8年9月3日", 12], ["令和8年9月4日", 30], ["令和8年9月5日", 7]];
add("M7 `without` a day no cell spells so", text([["日付", "数"], ...era]), { ...total("数"), without: ["2026-09-04"] }, { totals: { 数: sum(era, 1, (r) => r[0] !== "令和8年9月4日") } }, { says: /去掉了 1 行（第 3 行）/ });

// ---- 2. a separator that could be either: read as before, and always told
add("M8 小数 in the head", text([["批次", "重量（kg，保留三位小数）"], ["一", "1.125"], ["二", "20.250"]], ";"), total("重量（kg，保留三位小数）"), { totals: { "重量（kg，保留三位小数）": 1.125 + 20.25 } }, { shows: /「1\.125」算作 1125。/ });
add("M9 a decimal comma under a head that speaks of decimals", text([["Charge", "Gewicht (3 decimals)"], ["A", "1,125"], ["B", "2,250"]], ";"), total("Gewicht (3 decimals)"), { totals: { "Gewicht (3 decimals)": 1.125 + 2.25 } }, { shows: /「1,125」算作 1125。/ });
add("M10 inhabitants with a point for the thousands", text([["Stadt", "Einwohner"], ["Ulm", "126.949"], ["Trier", "112.195"]]), total("Einwohner"), { totals: { Einwohner: 126949 + 112195 } }, { shows: /「126\.949」算作 126\.949。/ });

// ---- 3. a part of the row above, and a total before its parts: named among what went in
const visits: Row[] = [["体检", 30], ["其中一次", 5], ["其中一项活动", 7], ["复查", 12]];
add("M11 其中一次 is a name", text([["项目", "人次"], ...visits]), total("人次"), { totals: { 人次: sum(visits, 1) } });
const names: Row[] = [["内田", 3], ["うちわ", 8], ["内科", 6], ["うちだ", 2]];
add("M12 内 and うち at the start of a name", text([["名前", "個数"], ...names]), total("個数"), { totals: { 個数: sum(names, 1) } });
const guests: Row[] = [["甲村", 16], ["其中：儿童", 9], ["成人", 7], ["乙村", 14]];
add("M13 the part after 其中： has no word of its own", text([["村", "人数"], ...guests]), total("人数"), { totals: { 人数: sum(guests, 1, (r) => String(r[0]).endsWith("村")) } }, { shows: /「甲村」「其中：儿童」「成人」「乙村」/ });
const bare: Row[] = [["东区", 50], ["西区", 41], ["其中：", null], ["老人", 13], ["儿童", 8]];
add("M14 其中： alone above its parts", text([["区", "人数"], ...bare]), total("人数"), { totals: { 人数: sum(bare, 1, (r) => String(r[0]).endsWith("区")) } }, { shows: /「其中：」「老人」「儿童」/ });
const staff: Row[] = [["本社", 40], ["（うち女性）", 18], ["支社", 25], ["（うち女性）", 11]];
add("M15 （うち女性） under each", text([["所属", "人数"], ...staff]), total("人数"), { totals: { 人数: sum(staff, 1, (r) => String(r[0]).endsWith("社")) } }, { shows: /「本社」「（うち女性）」「支社」「（うち女性）」/ });
const above: Row[] = [["小计", 30], ["笔", 10], ["纸", 20], ["小计", 50], ["车票", 20], ["住宿", 30]];
add("M16 小计 above its parts", text([["项目", "金额"], ...above]), total("金额"), { totals: { 金额: sum(above, 1, (r) => r[0] !== "小计") } });
const topped: Row[] = [["合计", 66], ["笔", 11], ["纸", 20], ["灯", 35]];
add("M17 合计 on top of everything", text([["项目", "金额"], ...topped]), { ...total("金额"), chart: pie("项目", ["金额"]) }, { totals: { 金额: sum(topped, 1, (r) => r[0] !== "合计") }, chart: { 笔: [11], 纸: [20], 灯: [35] } });
const depts: Row[] = [["行政", 30, 9], ["甲", 10, 4], ["乙", 20, 5], ["销售", 55, 13], ["丙", 25, 6], ["丁", 30, 7]];
add("M18 groups before their people, in two columns", text([["名称", "报销", "天数"], ...depts]), total("报销", "天数"), { totals: { 报销: sum(depts, 1, (r) => /[甲乙丙丁]/.test(String(r[0]))), 天数: sum(depts, 2, (r) => /[甲乙丙丁]/.test(String(r[0]))) } }, { shows: /「行政」「甲」「乙」「销售」「丙」「丁」/ });

// ---- 4. a second table in the same sheet: counted as before, and told where it begins
const paid: Row[] = [["林", 30], ["陈", 40]];
const pages: Row[] = [["甲", 10], ["乙", 25], ["丙", 31], ["丁", 4]];
add("M19 第 2 页 above the header of the next page", text([["姓名", "金额"], pages[0]!, pages[1]!, ["第 2 页"], ["姓名", "金额"], pages[2]!, pages[3]!]), total("金额"), { totals: { 金额: sum(pages, 1) } });
add("M20 the title once more on the next page", sheet("出库", [["九月出库单"], ["姓名", "金额"], pages[0]!, pages[1]!, ["九月出库单（续）"], ["姓名", "金额"], pages[2]!, pages[3]!]), total("金额"), { totals: { 金额: sum(pages, 1) } });
add("M21 two tables of one header and no title: added, and told", text([["姓名", "金额"], pages[0]!, pages[1]!, [null, null], ["姓名", "金额"], pages[2]!, pages[3]!]), total("金额"), { totals: { 金额: sum(pages, 1) } }, { says: /第 5 行又是一遍列名（「姓名」），下面算进去 2 行/ });
add("M22 three years, each with its title", sheet("年费", [["2026 年"], ["会员", "年费"], ["甲", 70], ["乙", 80], ["2025 年"], ["会员", "年费"], ["甲", 60], ["2024 年"], ["会员", "年费"], ["甲", 50], ["丙", 55], ["丁", 58]]), total("年费"), { totals: { 年费: 70 + 80 } }, { shows: /第 6 行又是一遍列名（「会员」），下面算进去 2 行；第 9 行又是一遍列名（「会员」），下面算进去 3 行[^]*「2025 年」「甲」「2024 年」「甲」/ });
add("M23 the table below calls its numbers something else", text([["本期缴费"], ["会员", "金额"], ...paid, ["上期欠费"], ["会员", "欠额"], ["田", 55], ["王", 75]]), total("金额"), { totals: { 金额: sum(paid, 1) } }, { shows: /「上期欠费」「会员」「田」/ });
add("M24 an empty row between the title below and its header", sheet("s", [["会员", "金额"], ...paid, [], ["上期欠费"], [], ["会员", "金额"], ["田", 55]]), { chart: bar("会员", ["金额"]) }, { chart: { 林: [30], 陈: [40] } }, { shows: /第 5 行是小标题或备注（「上期欠费」）、第 7 行又是一遍列名（「会员」），下面算进去 1 行/ });

// ---- 5. currencies and units in a column of their own: named, never judged
const trip: Row[] = [["Food", 100, "EUR"], ["Candles", 500, "JPY"], ["Cake", 40, "GBP"]];
add("M25 one of them asked for", text([["Name", "Amount", "Currency"], ...trip]), { ...total("Amount"), ...only("Currency", "JPY") }, { totals: { Amount: 500 } });
const spent: Row[] = [["饭", 100, "CNY"], ["票", 30, "USD"], ["茶", 50, "人民币"], ["书", 12, "美元"], ["灯", 8, "USD"]];
add("M26 a bar for each currency, and a total of them all", text([["项目", "金额", "币种"], ...spent]), { chart: bar("币种", ["金额"]), ...total("金额") }, { chart: { CNY: [100], USD: [38], 人民币: [50], 美元: [12] }, totals: { 金额: undefined } }, { shows: /算在一起的有 5 行：「CNY」「USD」「人民币」「美元」「USD」/ });
add("M27 a pie of two currencies", text([["项目", "金额", "币种"], ...spent.slice(0, 2)]), { chart: pie("项目", ["金额"]) }, { none: true }, { shows: /币种：CNY 1 行、USD 1 行/ });
add("M28 how many were bought, whatever they were paid in", text([["Item", "Qty", "Price", "Currency"], ["Pen", 3, 2, "EUR"], ["Cup", 4, 700, "JPY"]]), total("Qty"), { totals: { Qty: 3 + 4 } });
const rates: Row[] = [["Food", 100, "EUR", 1.1], ["Tea", 500, "JPY", 0.01], ["Cake", 40, "GBP", 1.25]];
add("M29 counted over into one currency", text([["Name", "Amount", "Currency", "FX rate"], ...rates]), { sheets: calc("In USD", "[Amount]*[FX rate]", { total: "sum" }) }, { totals: { "In USD": r2(rates.reduce((n, r) => n + Number(r[1]) * Number(r[3]), 0)) } });
add("M30 a running total over two currencies", text([["Date", "Amount", "Currency"], ["2026-09-01", 10, "THB"], ["2026-09-02", 20, "MYR"]]), { sheets: calc("So far", "running([Amount])") }, { none: true }, { shows: /「THB」「MYR」/ });
add("M31 kg and g in a column", text([["货", "数量", "单位"], ["米", 2, "kg"], ["盐", 500, "g"]]), total("数量"), { totals: { 数量: 2.5 } }, { shows: /单位：kg 1 行、g 1 行/ });

// ---- 6. a calculated column is told of as any other
const areas: Row[] = [["A", 130, 10], ["B", 110, 7], ["C", 130, 8]];
const taken = areas.map((r) => Number(r[1]) + Number(r[2]));
const crews: Row[] = [["Red", 31, 4], ["Blue", 40, 9], ["Gold", 22, 8]];
add("M32 the row of sums has a name no list knows", text([["Team", "Adults", "Children"], ...crews, ["All teams", sum(crews, 1), sum(crews, 2)]]), { sheets: calc("Heads", "[Adults]+[Children]", { total: "sum" }) }, { totals: { Heads: sum(crews, 1) + sum(crews, 2) } }, { shows: /「Red」「Blue」「Gold」「All teams」/ });
add("M33 a running total ends above the row of sums", sheet("Takings", [["Area", "Cash", "Card"], ...areas, [null, 370, 25]]), { sheets: calc("So far", "running([Cash]+[Card])") }, { col: { "So far": cum(taken) } }, { shows: /「C」「第 5 行，没有名字」/ });
add("M34 worked out of one column alone: told", text([["Item", "Net"], ["Tea", 10], ["Rice", 25], ["Everything", 35]]), { sheets: calc("Gross", "[Net]*2", { total: "sum" }) }, { totals: { Gross: 70 } }, { shows: /「Tea」「Rice」「Everything」/ });
const grown: Row[] = [["小川", 8, 160], ["阿离", 4, 80], ["团子", 12, 240]];
add("M35 one who worked as long as the two before is a person", text([["姓名", "工时", "工资"], ...grown]), { sheets: calc("实发", "[工资]-[工时]", { total: "sum" }) }, { totals: { 实发: sum(grown, 2) - sum(grown, 1) } });

// ---- 7. a filter is for every sheet that has its column, and each is told
const door: Row[] = [["2026-12-24 09:00", "N", 11], ["2026-12-24 09:00", "S", 9], ["2026-12-25 09:00", "N", 5]];
const hire: Row[] = [["2026-12-24 09:00", 12], ["2026-12-24 17:00", 50], ["2026-12-24 09:00", 18]];
const both = book({ name: "Door", rows: [["Slot", "Gate", "People"], ...door] }, { name: "Hire", rows: [["Slot", "Fees"], ...hire] });
const named = (...pairs: Array<[string, string]>): Ask => ({ sheets: pairs.map(([name, title]) => ({ name, columns: [{ title, type: "number", total: "sum" }] })) });
add("M36 `without` over two sheets", both, named(["Door", "People"], ["Hire", "Fees"]), { chart: { N: [5] }, others: { Hire: { Fees: 50 } } }, { next: { without: ["2026-12-24 09:00"], chart: bar("Gate", ["People"]) }, says: /「Door」表：[^]*去掉了 2 行（第 1、2 行）[^]*「Hire」表：[^]*去掉了 2 行（第 1、3 行）/ });
add("M37 a filter two sheets have, and neither drawn", both, named(["Door", "People"], ["Hire", "Fees"]), { totals: { People: 11 + 9 }, others: { Hire: { Fees: 12 + 18 } } }, { next: only("Slot", "2026-12-24 09:00"), says: /「Door」表：[^]*算在一起的有 2 行[^]*「Hire」表：[^]*算在一起的有 2 行/ });
const british: Row[] = [["03/04/2026", 15], ["04/03/2026", 40], ["17/04/2026", 33]];
add("M38 days that begin with the day still do when drawn again", text([["Day", "Fare"], ...british]), total("Fare"), { totals: { Fare: sum(british, 1, (r) => String(r[0]).slice(3, 5) === "04") } }, { next: { ...only("Day", "2026-04"), ...total("Fare") } });

// ---- and once more, where they meet
const autumn: Row[] = [["2026-09-01", 10, "EUR"], ["2026-09-02", 20, "JPY"], ["2026-10-01", 5, "EUR"]];
add("M39 a month of two currencies", text([["Date", "Amount", "Currency"], ...autumn]), { chart: bar("Date", ["Amount"], { by: "month" }) }, { none: true }, { shows: /「EUR」「JPY」「EUR」/ });
const byMoney = { chart: bar("币种", ["金额"]) };
add("M40 bars by currency, then a pie of them", text([["项目", "金额", "币种"], ...spent]), byMoney, { none: true }, { next: { chart: pie("币种", ["金额"]) }, shows: /算在一起的有 5 行：「CNY」「USD」「人民币」「美元」「USD」/ });
add("M41 bars by currency, then one of them added up", text([["项目", "金额", "币种"], ...spent]), byMoney, { totals: { 金额: sum(spent, 1, (r) => r[2] === "USD") } }, { next: { ...only("币种", "USD"), ...total("金额") } });
add("M42 a picture of a calculated column, above a row of sums without a name", sheet("Takings", [["Area", "Cash", "Card"], ...areas, [null, 370, 25]]), { sheets: calc("Proceeds", "[Cash]+[Card]"), chart: bar("Area", ["Proceeds"]) }, { chart: Object.fromEntries(areas.map((r, i) => [String(r[0]), [taken[i]!]])) }, { shows: /第 5 行（「370」）的「Cash」「Card」 2 列，每一列正好是上面几行加起来的数/ });
add("M43 the part itself asked for", text([["班组", "发放数"], ["甲", 16], ["乙", 14], ["丙", 20], ["其中：儿童", 9]]), { ...total("发放数"), ...only("班组", "其中：儿童") }, { totals: { 发放数: 9 } });
const small: Row[] = [["甲", 1, 2], ["乙", 2, 1], ["丙", 3, 3], ["丁", 4, 1]];
add("M44 one who has as many as two others is a person", text([["姓名", "进球", "助攻"], ...small]), total("进球", "助攻"), { totals: { 进球: sum(small, 1), 助攻: sum(small, 2) } });
add("M46 worked out of two currencies, and no rate", text([["Name", "Amount", "Currency"], ...trip]), { sheets: calc("With tip", "[Amount]*1.1", { total: "sum" }) }, { none: true }, { shows: /Currency：EUR 1 行、JPY 1 行、GBP 1 行/ });
add("M47 counted over, then one currency alone", text([["Name", "Amount", "Currency", "FX rate"], ...rates]), { sheets: calc("In USD", "[Amount]*[FX rate]", { total: "sum" }) }, { totals: { "In USD": r2(100 * 1.1) } }, { next: only("Currency", "EUR") });
const offices: Row[] = [["本社", 40], ["内訳：男", 22], ["内訳：女", 18], ["支社", 25]];
add("M48 内訳： under an office", text([["所属", "人数"], ...offices]), total("人数"), { totals: { 人数: sum(offices, 1, (r) => String(r[0]).endsWith("社")) } }, { shows: /「本社」「内訳：男」「内訳：女」「支社」/ });
add("M49 only the table below has a title", text([["会员", "金额"], ...paid, ["去年"], ["会员", "金额"], ["田", 55]]), total("金额"), { totals: { 金额: sum(paid, 1) } }, { shows: /「林」「陈」「去年」「田」/ });

// ---- where a figure once went past the receipt
const trips: Row[] = [["甲", 1, 1, 50], ["乙", 2, 1, 70], ["丙", 2, 0, 42]];
add("G7 bars along a column we work out", text([["订单", "Adults", "Children", "Fare"], ...trips]), { sheets: calc("Size", "[Adults]+[Children]"), chart: bar("Size", ["Fare"]) }, { chart: { 2: [50 + 42], 3: [70] } }, { shows: /「Fare」没有写 total，名字相同的行没有合在一起/ });
const loans: Row[] = [["A", 40, 2], ["B", 15, 1], ["A", 31, 1]];
add("G15 a running total drawn by names that come back", text([["门店", "进件", "退件"], ...loans]), { sheets: calc("累计", "累计([进件]-[退件])"), chart: bar("门店", ["累计"]) }, { chart: { A: [68], B: [14] } }, { says: /名字相同的行合在一起了[^]*「A」「B」「A」/ });

export const CAUSES = cases;
