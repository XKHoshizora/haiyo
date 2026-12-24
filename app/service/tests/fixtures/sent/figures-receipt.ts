import { book, type Cell } from "./book.ts";
import { bar, calc, csv, type Ask, type Figure } from "./figures.ts";

/**
 * The 39 calls whose figure two reviewers found wrong with nothing in the answer to show it (rounds 4 and 5, under their numbers). `want` is what the
 * reviewer took to be right. Where the code makes something else, for it does only what it is told, `shows` are the words of the receipt that say so.
 */
type Row = Cell[];
const text = (rows: Row[], sep = ","): string => csv(rows as Array<Array<string | number | null>>, sep);
const sheet = (rows: Row[]): Buffer => book({ name: "Data", rows });
const total = (title: string, how = "sum", more: Record<string, unknown> = {}): Ask => ({ sheets: [{ columns: [{ title, type: "number", total: how, ...more }] }] });
const only = (column: string, ...words: string[]): Ask => ({ only: { column, words } });
const running = (title: string, by: string): Ask => ({ sheets: calc(title, by) });
const cases: Figure[] = [];
const add = (id: string, file: Figure["file"], ask: Ask, want: Figure["want"], more: Pick<Figure, "next" | "says" | "shows"> = {}): void => void cases.push({ id, file, ask, want, ...more });
/** The total of a column: the figure most of them are about. */
const sums = (id: string, file: Figure["file"], title: string, right: number, more: Pick<Figure, "says" | "shows"> = {}, rows: Ask = {}): void => add(id, file, { ...total(title), ...rows }, { totals: { [title]: right } }, more);

// ---- round 4: a filter takes the cells that show the word, and names the others
sums("4-27", text([["開始", "参加者数"], ["令和8年12月24日 09:00", 14], ["令和8年12月24日 17:00", 8], ["令和8年12月24日 09:00", 6], ["令和8年12月25日 09:00", 9]]), "参加者数", 20, { says: /令和8年12月24日 17:00 1 行/ }, only("開始", "令和8年12月24日 09:00"));
sums("4-32", text([["区域", "门票", "人数"], ["港澳", "HK$50", 12], ["内地", "50元", 31], ["华北", "50元", 28], ["海外", "$50", 4]]), "人数", 59, { says: /HK\$50 1 行/ }, only("门票", "50元"));
sums("4-33", text([["会場", "クラス", "人数"], ["赤", "1-2", 31], ["青", "01-02", 15], ["緑", "1-2", 19], ["橙", "1-1", 17]]), "人数", 50, { says: /01-02 1 行/ }, only("クラス", "1-2"));
sums("4-41", sheet([["Species", "Band", "Tagged"], ["Goose", "1", 7], ["Duck", "1.0", 14], ["Swan", "1", 3], ["Ibis", "2", 22]]), "Tagged", 10, { says: /1\.0 1 行/ }, only("Band", "1"));
sums("4-107", text([["Gate", "Band", "Check-ins"], ["East", "3-4", 8], ["West", "3/4", 9], ["North", "3-4", 17], ["South", "4-5", 20]]), "Check-ins", 25, { says: /3\/4 1 行/ }, only("Band", "3-4"));
sums("4-108", sheet([["Region", "Plan", "Installs"], ["North", "2.0", 250], ["West", "2.00", 125], ["East", "2.0", 450], ["South", "3.0", 195]]), "Installs", 700, { says: /2\.00 1 行/ }, only("Plan", "2.0"));
sums("4-119", sheet([["Studio", "Voucher code", "Redeemed"], ["Hill", "12-04", 23], ["Park", "12/04", 7], ["Pine", "12-04", 9], ["Lake", "12-05", 19]]), "Redeemed", 32, { says: /12\/04 1 行/ }, only("Voucher code", "12-04"));
// ---- a mark that may be either
sums("4-25", text([["Batch", "Yield (kg)"], ["Oil", "2.125"], ["Meal", "10.375"], ["Hull", "3.250"]], ";"), "Yield (kg)", 15.75, { shows: /「2\.125」算作 2125。/ });
sums("4-101", text([["Aid", "Mass (kg to 3 decimals)"], ["Soap", "1.250"], ["Flour", "4.750"], ["Pasta", "2.500"]], ";"), "Mass (kg to 3 decimals)", 8.5, { shows: /「1\.250」算作 1250。/ });
// ---- parts among the rows
sums("4-56", text([["班组", "发放数"], ["甲", 16], ["乙", 14], ["丙", 20], ["其中：儿童", 9]]), "发放数", 50, { shows: /有 4 行：「甲」「乙」「丙」「其中：儿童」/ });
sums("4-57", text([["種目", "人数"], ["男", 12], ["女", 9], ["うち初参加", 4]]), "人数", 21, { shows: /「男」「女」「うち初参加」/ });
sums("4-58", text([["Town", "Families served"], ["North", 87], ["South", 112], ["Of which single parents", 33]]), "Families served", 199, { shows: /「North」「South」「Of which single/ });
sums("4-59", text([["Seat", "Gift"], ["Table 1", 1800], ["Chan", 1000], ["Lin", 800], ["Table 2", 1500], ["Patel", 900], ["Jones", 600]]), "Gift", 3300, { shows: /「Table 1」「Chan」「Lin」「Table 2」/ });
// ---- two tables in one sheet
sums("4-69", sheet([["本年会費"], ["氏名", "会費"], ["加藤", 800], ["進藤", 500], [], ["昨年会費"], ["氏名", "会費"], ["小林", 600], ["渡辺", 900]]), "会費", 1300, { shows: /第 6 行是小标题或备注（「昨年会費」）、第 7 行又是一遍列名（「氏名」），下面算进去 2 行/ });
sums("4-70", text([["本期缴费"], ["会员", "金额"], ["林", 30], ["陈", 40], ["上期欠费"], ["会员", "金额"], ["田", 55], ["王", 75]]), "金额", 70, { shows: /第 6 行又是一遍列名（「会员」），下面算进去 2 行[^]*「陈」「上期欠费」「田」/ });
// ---- currencies, and a total without a name
add("4-81", text([["Name", "Amount", "Currency"], ["Food", 100, "EUR"], ["Candles", 500, "JPY"], ["Cake", 40, "GBP"]]), total("Amount"), { none: true }, { shows: /Currency：EUR 1 行、JPY 1 行、GBP 1 行/ });
add("4-128", sheet([["Area", "Cash", "Card"], ["A", 130, 10], ["B", 110, 7], ["C", 130, 8], [null, 370, 25]]), { sheets: calc("Proceeds", "[Cash]+[Card]", { total: "sum" }) }, { totals: { Proceeds: 395 } }, { shows: /「C」「第 5 行，没有名字」/ });
// ---- the other sheet of a file made here
const both = (...pairs: Array<[string, string]>): Ask => ({ sheets: pairs.map(([name, title]) => ({ name, columns: [{ title, type: "number", total: "sum" }] })) });
const halls = book(
  { name: "Door", rows: [["Slot", "Gate", "People"], ["2026-12-24 09:00", "N", 11], ["2026-12-24 09:00", "S", 9], ["2026-12-25 09:00", "N", 5]] },
  { name: "Hire", rows: [["Slot", "Fees"], ["2026-12-24 09:00", 12], ["2026-12-24 17:00", 50], ["2026-12-24 09:00", 18]] },
);
add("4-96+", halls, both(["Door", "People"], ["Hire", "Fees"]), { chart: { N: [11], S: [9] }, others: { Hire: { Fees: 30 } } }, { next: { ...only("Slot", "2026-12-24 09:00"), chart: bar("Gate", ["People"]) }, says: /「Hire」表：[^]*2026-12-24 17:00 1 行[^]*算在一起的有 2 行/ });
const zoo = book(
  { name: "Visitors", rows: [["Day", "Gate", "Children"], ["Sat", "East", 18], ["Sun", "West", 16], ["Sat", "South", 9]] },
  { name: "Recycling", rows: [["Day", "Bag", "Weight (kg)"], ["Sat", "Paper", 1], ["Sat", "Cans", "1/2"], ["Sat", "Plastic", 2], ["Sun", "Glass", 4]] },
);
add("4-131+", zoo, both(["Visitors", "Children"], ["Recycling", "Weight (kg)"]), { chart: { East: [18], South: [9] }, others: { Recycling: { "Weight (kg)": 3.5 } } }, { next: { ...only("Day", "Sat"), chart: bar("Gate", ["Children"]) }, shows: /「Recycling」表：[^]*「Weight \(kg\)」有 1 格不是/ });

// ---- round 5: filters
sums("5-F2", text([["赛区", "队名", "票数"], ["北", "松", 7], ["北", "竹", 4], ["北", "小计", 11], ["南", "梅", 19], ["南", "桃", 8], ["南", "小计", 27], ["西", "杉", 13], ["西", "柚", 16], ["西", "小计", 29]]), "票数", 56, { says: /写着「北」的去掉了 1 行（第 4 行）/ }, { ...only("队名", "小计"), without: ["北"] });
sums("5-F3", text([["SKU (case sensitive)", "Sold"], ["Ab", 8], ["AB", 14], ["cd", 5], ["ef", 3]]), "Sold", 8, { says: /另外还有（第 3、4、5 行）：AB 1 行/ }, only("SKU (case sensitive)", "Ab"));
sums("5-F17", text([["商品", "包装", "配送数"], ["紅茶", "1kg", 6], ["緑茶", "1 kg", 10], ["番茶", "1kg", 11], ["抹茶", "2kg", 2]]), "配送数", 27, { shows: /「包装」另外还有（第 3、5 行）：1 kg 1 行/ }, only("包装", "1kg"));
sums("5-F20", text([["枠", "料金", "枚数"], ["A", "2千円", 2], ["B", "2000円", 6], ["C", "2千円", 4], ["D", "500円", 3]]), "枚数", 12, { shows: /「料金」另外还有.*2千円 2 行/ }, only("料金", "2000円"));
sums("5-H1", text([["计费期", "水费"], ["2026-04", 77], ["2026-04-18", 13], ["2026-04-21", 20], ["2026-05-02", 84], ["2026-05-29", 16]]), "水费", 100, { shows: /「计费期」另外还有.*2026-04-18 1 行、2026-04-21 1 行/ }, { without: ["2026-04"] });
sums("5-H3", text([["品名", "内容量", "注文数"], ["珈琲", "250 g", 17], ["煎茶", "0.25kg", 27], ["抹茶", "500 g", 13], ["塩", "100 g", 22]]), "注文数", 35, { shows: /「内容量」另外还有.*0\.25kg 1 行/ }, { without: ["250 g"] });
// ---- marks
sums("5-D1", text([["Trial", "Fuel (L to 3 decimals)"], ["A", "１．１２５"], ["B", "２．２５０"]], ";"), "Fuel (L to 3 decimals)", 3.375, { shows: /「１．１２５」算作 1125。/ });
add("5-D2", text([["品名", "質量(g)"], ["金", "０，１２５"], ["銀", "１，５００"]]), total("質量(g)", "avg", { decimals: 4 }), { totals: { "質量(g)": 0.8125 } });
sums("5-D3", text([["Parish", "Cost (no decimals)"], ["East", "1,200"], ["West", "2,350"]], ";"), "Cost (no decimals)", 3550, { says: /「1,200」算作 1200。/ });
sums("5-D4", text([["部门", "经费(元，不含小数)"], ["餐厅", "3,500"], ["保洁", "1,200"]]), "经费(元，不含小数)", 4700, { says: /「3,500」算作 3500。/ });
// ---- parts
sums("5-P4", text([["Package", "Guests"], ["Dinner", 54], ["incl. children", 12], ["Ceremony only", 16]]), "Guests", 70, { shows: /「Dinner」「incl\. children」/ });
sums("5-P10", text([["ID", "Service", "Households"], ["A12", "Food", 150], ["A12a", "Of which rural", 51], ["A16", "Water", 119]]), "Households", 269, { shows: /Service：.*Of which rural 1 行/ });
sums("5-P14", text([["科目", "费用"], ["餐饮", 154], ["内含：酒水", 56], ["交通", 38], ["内含：过路费", 19]]), "费用", 192, { shows: /「餐饮」「内含：酒水」「交通」「内含：过路费」/ });
// ---- currencies and units
add("5-X3", text([["Market", "Currency", "Subtotal (local)", "Fee"], ["NY", "USD", 10, 2], ["Paris", "EUR", 16, 3]]), running("Paid so far", "running([Subtotal (local)]+[Fee])"), { none: true }, { shows: /Currency：USD 1 行、EUR 1 行/ });
add("5-X12", text([["支払日", "通貨", "チケット代（現地）"], ["2026/04/20", "JPY", 3500], ["2026/04/21", "USD", 47]]), running("累計", "累計([チケット代（現地）])"), { none: true }, { shows: /「JPY」「USD」/ });
add("5-H5", text([["Item", "Currency", "Cash", "Card"], ["Oil", "USD", 24, 13], ["Meal", "EUR", 18, 7]]), running("Spend", "running(([Cash]+[Card]))"), { none: true }, { shows: /Currency：USD 1 行、EUR 1 行/ });
add("5-H6", text([["Market", "CCY", "Premium (after tax)"], ["North", "JPY", 501], ["South", "USD", 11]]), running("Paid", "running([Premium (after tax)])"), { none: true }, { shows: /CCY：JPY 1 行、USD 1 行/ });
add("5-X15", text([["Type", "Curr", "Amount"], ["Travel", "USD", 33], ["Food", "JPY", 1500], ["Refund", "N/A", null]]), total("Amount"), { none: true }, { shows: /Curr：USD 1 行、JPY 1 行、N\/A 1 行/ });
sums("5-X16", text([["Column", "Measure", "Qty"], ["B", "米", 4], ["C", "英尺", 10]]), "Qty", 7.048, { shows: /Measure：米 1 行、英尺 1 行/ });
// ---- drawn again
add("5-R8b", text([["编号", "等级", "数量"], ["A", "1.0", 4], ["B", "1", 15], ["C", "1.0", 12], ["D", "2.0", 17]]), total("数量"), { totals: { 数量: 15 } }, { next: { ...total("数量"), ...only("等级", "1") }, says: /「等级」另外还有.*1\.0 2 行/ });

export const RECEIPTS = cases;
