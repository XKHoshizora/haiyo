import { book, type Cell } from "./book.ts";
import { bar, calc, csv, line, type Ask, type Figure } from "./figures.ts";

/**
 * What went wrong without a word when three real models used the receipt, and what a third reader found in it (under that reader's numbers). Small
 * sheets, invented; each one is wrong, or says what is not so, without the change it stands for.
 */
type Row = Cell[];
const text = (rows: Row[], sep = ","): string => csv(rows as Array<Array<string | number | null>>, sep);
const sheet = (rows: Row[]): Buffer => book({ name: "Data", rows });
const total = (title: string, how = "sum"): Ask => ({ sheets: [{ columns: [{ title, type: "number", total: how }] }] });
const only = (column: string, ...words: string[]): Ask => ({ only: { column, words } });
const cases: Figure[] = [];
const add = (id: string, file: Figure["file"], ask: Ask, want: Figure["want"], more: Pick<Figure, "next" | "says" | "never"> = {}): void => void cases.push({ id, file, ask, want, ...more });
const sums = (id: string, file: Figure["file"], title: string, right: number, more: Pick<Figure, "says" | "never"> = {}, rows: Ask = {}): void => add(id, file, { ...total(title), ...rows }, { totals: { [title]: right } }, more);

// ---- a month is a month
const periods: Row[] = [["登记期", "户数"], ["2026年1月", 5], ["2026年2月", 7], ["2026年3月3日", 2], ["2026年3月17日", 4], ["2026/1", 3]];
add("S1 whole months among days", text(periods), { chart: line("登记期", ["户数"], { by: "month" }) }, { chart: { "1月": [8], "2月": [7], "3月": [6] }, rows: 5 }, { says: /「登记期」有 3 格只写了月份（如「2026年1月」），算在那个月里。新文件里多了「月份」一列/, never: /不是完整的日期/ });
add("S1 a month without the others' year", text([["日期", "件数"], ["2026年2月3日", 4], ["1月", 6], ["2月", 1]]), { chart: bar("日期", ["件数"], { by: "month" }) }, { chart: { "1月": [6], "2月": [5] } }, { says: /没有写年份的「1月」算作 2026 年/ });
add("S1 one month written two ways", text([["Month", "Bags"], ["Jan 2026", 4], ["2026-01", 6], ["Feb 2026", 1]]), { chart: bar("Month", ["Bags"], { by: "month" }) }, { chart: { Jan: [10], Feb: [1] } });
add("S1 a row that is on no month", text([["日期", "件数"], ["2026-03-03", 4], ["待定", 9], ["2026-03-17", 5], ["2026-04-02", 1]]), { chart: bar("日期", ["件数"], { by: "month" }) }, { chart: { "3月": [9], "4月": [1] } }, { says: /第 3 行没有日期，图里没有算[^]*算在一起的有 3 行/, never: /算在一起的有 4 行/ });
// ---- a price per something is averaged
const priced = (title: string): string => text([["Farm", title], ["Elms", 11], ["Elms", 13], ["Oak", 9]]);
add("S2 per bale", priced("Price per bale ($)"), { chart: bar("Farm", ["Price per bale ($)"]) }, { chart: { Elms: [12], Oak: [9] } }, { says: /是算的平均/ });
add("S2 a rate in brackets", priced("ガソリン（円/L）"), { chart: bar("Farm", ["ガソリン（円/L）"]) }, { chart: { Elms: [12], Oak: [9] } }, { says: /是算的平均/ });
add("S2 yuan a jin", priced("收购(元/斤)"), { chart: bar("Farm", ["收购(元/斤)"]) }, { chart: { Elms: [12], Oak: [9] } }, { says: /是算的平均/ });
// ---- names that differ in white space alone
const sizes: Row[] = [["规格", "数量"], ["25mm", 4], ["25 mm", 6], ["30mm", 5], ["1 25", 1], ["125", 2]];
add("S3 bars", text(sizes), { chart: bar("规格", ["数量"]) }, { chart: { "25mm": [10], "30mm": [5], "1 25": [1], "125": [2] } }, { says: /「25mm」和「25 mm」算作一种。/ });
sums("S3 only", text(sizes), "数量", 10, { says: /「25mm」和「25 mm」算作一种。/ }, only("规格", "25mm"));
sums("S3 without", text(sizes), "数量", 8, { says: /「25mm」和「25 mm」算作一种。/ }, { without: ["25mm"] });
// ---- two columns beside each other, and a running sum taken for a total
add("S4 two columns", text([["馆", "周五人次", "周六人次"], ["东", 3, 4], ["西", 5, 6]]), { chart: bar("馆", ["周五人次", "周六人次"]) }, { chart: { 东: [3, 4], 西: [5, 6] } }, { says: /图上「周五人次」「周六人次」是分开画的，没有相加；要合在一起，加一列 calc: "\[周五人次\]\+\[周六人次\]"，画这一列。/ });
add("S5 a running sum", text([["店", "9月", "10月"], ["东", 50, 70], ["西", 200, 340]]), { sheets: calc("合计", "累计([9月])+累计([10月])") }, { col: { 合计: [120, 660] } }, { says: /「合计」是从上往下一行一行累加的（第一行 120，最后一行 660）；一行里几列相加写 "\[9月\]\+\[10月\]"，同名的行相加不写 calc，chart 会加。/ });
// ---- the refusals that help
const cards = text([["番組名", "はがき"], ["朝", 3], ["夜", 5], ["朝", 4]]);
const NO_NAMES = /calc 是一行一行算的，没有按名字合计。要每个「番組名」一个合计：不写 calc，chart 写 labels: "番組名" 和 values，名字相同的行会加在一起。/;
add("S6 a sum in a calc", cards, { sheets: calc("計", "合计([はがき])"), chart: bar("番組名", ["計"]) }, { none: true }, { says: NO_NAMES });
add("S6 SUM", cards, { sheets: calc("計", "SUM([はがき])"), chart: bar("番組名", ["計"]) }, { none: true }, { says: NO_NAMES });
add("S6 a column that names itself", cards, { sheets: calc("はがき", "[はがき]"), chart: bar("番組名", ["はがき"]) }, { none: true }, { says: NO_NAMES, never: /互相用到对方/ });

// ---- the reader's: 1. one row has one number
const maps: Row[] = [["Map", "Season", "Tag", "Shots"], ["Red", "Off", "Lock", 8], ["Teal", "In", "New", 26], ["Rose", "Off", "Lock", 18], ["Pink", "In", "New", 13], ["Blue", "In", "New", 39]];
add("R7 a made file filtered", sheet(maps), total("Shots"), { totals: { Shots: 78 } }, { next: { ...total("Shots"), without: ["Off"] }, says: /第 1、3 行[^]*第 5 行（「Blue」）/, never: /第 3 行（「Blue」）/ });
// 2. the same unit, the same time, the same mark
add("F01 a metre is no centimetre", text([["架号", "裁剪长度", "在库"], ["青", "1 cm", 18], ["白", "1 cm", 26], ["紅", "2 cm", 59]]), { ...total("在库"), ...only("裁剪长度", "1m") }, { none: true }, { says: /「裁剪长度」里没有「1m」。/ });
sums("Y2 of another hall", text([["展馆", "规格", "订货"], ["新馆", "1 cm", 8], ["新馆", "1 cm", 24], ["新馆", "5 cm", 17], ["新馆", "9 cm", 21], ["旧馆", "1 m", 12]]), "订货", 70, {}, { ...only("展馆", "新馆"), without: ["1 m"] });
sums("F05 watts", text([["机型", "功率", "台数"], ["轻便", "2kW", 6], ["家庭", "2kW", 15], ["工程", "4kW", 17], ["重型", "7kW", 22]]), "台数", 60, {}, { without: ["2W"] });
sums("Y1 credit and debit", text([["支店", "明細", "ポイント"], ["本店", "15 CR", 19], ["本店", "15 CR", 8], ["本店", "12 CR", 11], ["本店", "17 CR", 3], ["支所", "15 DR", 5]]), "ポイント", 41, {}, { ...only("支店", "本店"), without: ["15 DR"] });
const rides: Row[] = [["Hub", "Date", "Riders"], ["Red", "2026/12/05 08:00", 6], ["Red", "2026/12/05 08:00", 9], ["Red", "2026/12/06 08:00", 7], ["Red", "2026/12/07 08:00", 18], ["Blue", "2026-12-05 00:00", 8]];
sums("Y3 midnight", text(rides), "Riders", 40, {}, { ...only("Hub", "Red"), without: ["2026-12-05 00:00"] });
sums("S-way what was taken is said", text([["Tin", "Net", "Sold"], ["Tea", "1.0 kg", 5], ["Rice", "1.0 kg", 6], ["Oats", "2.0 kg", 9]]), "Sold", 11, { says: /没有写着「1kg」的，按数取了「1\.0 kg」2 行。/ }, only("Net", "1kg"));
// 3. a sign is itself
sums("F07 a square is no two", text([["Row", "Pin", "Pairs"], ["Loft", "B²", 15], ["Shed", "B2", 21], ["Ground", "D4", 31], ["Wing", "F6", 7]]), "Pairs", 59, {}, { without: ["B²"] });
sums("Y5 a circled one", text([["Shelf", "Bin", "Count"], ["a", "①", 12], ["b", "1", 15], ["c", "①", 16], ["d", "2", 9]]), "Count", 28, {}, only("Bin", "①"));
// 4. an empty cell is no word
sums("V1 nothing in it", text([["区域", "物品", "备注", "领用"], ["（空）", "白纸", "自提", 5], ["北区", "粉笔", null, 21], ["西区", "彩笔", "寄送", 11], ["东区", "墨水", "待寄", 7]]), "领用", 39, {}, { without: ["（空）"] });
// 6. what else there is
sums("B5 a word already out", text([["受付", "処理時間"], ["昼", 8], ["朝", 13], ["昼", 4], ["朝", 9], ["夜", 6]]), "処理時間", 34, { says: /剩下的 4 行里没有一行写着「夜」。/ }, { ...only("受付", "昼", "朝"), without: ["夜"] });
sums("B7 a word of the total", text([["工房", "窓口", "個数"], ["笹", "通常", 15], ["松", "通常", 19], ["合計", "全窓口", 34]]), "個数", 34, { says: /「窓口」另外还有（第 4 行）：全窓口 1 行。/, never: /没有别的词/ }, only("窓口", "通常"));
sums("B6 rows and not cells", text([["Route", "From", "To", "Bags"], ["Lark", "New Town", "New Town", 9], ["Jet", "Cape", "City", 11], ["Fly", "Cape", "Hills", 10]]), "Bags", 30, { says: /New Town 1 行/, never: /New Town 2 行/ }, { without: ["Town"] });
// 7. rows without a number
add("B1 a blank", text([["工段", "冷却秒数"], ["冲压", 11], ["弯曲", null], ["抛光", 19]]), total("冷却秒数", "avg"), { totals: { 冷却秒数: 15 } }, { says: /其中 1 行没有数（第 3 行「弯曲」），没有算。/ });
add("B4 a row of nothing", sheet([["件数"], [11], ["N/A"], [19]]), total("件数"), { totals: { 件数: 30 }, rows: 2 }, { says: /数据 2 行[^]*算在一起的有 2 行/, never: /有 3 行|数据 3 行/ });
// 8. what the chart did
add("A19 bars that stand apart", text([["Group", "Good", "Bad"], ["A", 17, 3], ["B", 8, 1], ["A", 9, 2]]), { sheets: calc("Net", "[Good]-[Bad]"), chart: bar("Group", ["Net"]) }, { col: { Net: [14, 7, 7] } }, { says: /名字相同的行没有合在一起/, never: /名字相同的行合在一起了/ });
add("A23 months with one row each", text([["Day", "Bags"], ["2026-01-05", 4], ["2026-02-05", 6], ["2026-03-05", 1]]), { chart: bar("Day", ["Bags"], { by: "month" }) }, { chart: { Jan: [4], Feb: [6], Mar: [1] } }, { never: /(?:名字相同|同一个月)的行合在一起了/ });
// 9. the first cell that was taken
add("A8 the first one is of another unit", text([["Bowl", "Net (kg)"], ["Char", "1.234 lb"], ["Brim", "2.125 kg"], ["Perch", "1.625 kg"]], ";"), total("Net (kg)"), {}, { says: /「2\.125 kg」算作 2125。/ });
// 10. what tells two rows apart
sums("Dcut the end of a long name", text([["Works", "Loads"], ["Broadway extension phase 1", 81], ["Broadway extension phase 2", 49], ["Broadway extension phase 2 (included: paving)", 12]]), "Loads", 142, { says: /「Broadway ext…ded: paving\)」/ });
sums("D9 a second word", text([["工单", "范围", "米数"], ...Array.from({ length: 9 }, (_, i): Row => (i === 5 ? ["工6", "内含：保温层", 8] : [`工${i + 1}`, `管段${i + 1}`, 25 + i]))]), "米数", 239, { says: /「工6 · 内含：保温层」/ });
add("Dlarge the last rows", text([["场次", "类别", "观众"], ...Array.from({ length: 41 }, (_, i): Row => (i === 39 ? ["其中免票", "户外", 2] : [`场${i + 1}`, i % 2 === 0 ? "室内" : "户外", 9]))]), { chart: bar("类别", ["观众"]) }, { chart: { 室内: [189], 户外: [173] } }, { says: /类别：室内 21 行、户外 20 行。最后几行：第 40 行[^。]*第 41 行「户外」2、第 42 行/ });
sums("H6 the sixth remark", text([["Media", "Spots"], ["Audio", 23], ["Print", 12], ...["one", "two", "three", "four", "five", "Forecast only"].map((w): Row => [`Note: ${w}`, null]), ["Digital", 9], ["Radio", 13]]), "Spots", 57, { says: /Forecast only/ });
// 11. a filter that took nothing away
sums("V10 their own total", text([["材质", "预订件数"], ["梨木", 38], ["松木", 6], ["铁杉", 12], ["合计", 65]]), "预订件数", 56, { says: /原表第 5 行的合计，「预订件数」写的是 65，一行一行加起来是 56。/ }, { without: ["已退订"] });
// A1, A3. a line with an amount is no header
sums("A1 the first line", text([["标记", "物料", "净重"], [null, "棉线", "2 kg"], ["A", "毛线", "3 kg"], ["B", "麻线", "6 kg"]]), "净重", 11, { says: /列名在第 1 行/ });
sums("A3 every line", text([["Flags", "Crop", "Yield"], [null, "Wheat", "6 t"], [null, "Rye", "8 t"], [null, "Barley", "13 t"]]), "Yield", 27);

export const SECOND = cases;
