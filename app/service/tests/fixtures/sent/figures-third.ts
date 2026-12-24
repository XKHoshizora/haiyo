import { bar, calc, type Ask, type Figure } from "./figures.ts";
import { book } from "./book.ts";

/**
 * What the change before this one broke, or said that was not so, as the same reader found it: the reader's own cells. Small sheets, invented; each
 * is wrong, or says what is not so, without the change it stands for; but `beside Han`, which holds what has to stay.
 */
const rows = (text: string): string => text.split(" · ").join("\n");
const sum = (...titles: string[]): Ask => ({ sheets: [{ columns: titles.map((title) => ({ title, type: "number", total: "sum" })) }] });
const monthly = (labels: string, value: string): Ask => ({ chart: bar(labels, [value], { by: "month" }) });
const cases: Figure[] = [];
const add = (id: string, file: Figure["file"], ask: Ask, want: Figure["want"], more: Pick<Figure, "next" | "says" | "never"> = {}): void => void cases.push({ id, file, ask, want, ...more });

// ---- 1. white space between two letters of an alphabet is part of a name
add("T1 two people, not added", rows("Member,In,Out · Ann A,45,5 · Anna,48,21 · Bo,21,10"), { sheets: calc("Net", "[In]-[Out]"), chart: bar("Member", ["Net"]) }, { chart: { "Ann A": [40], Anna: [27], Bo: [11] } }, { never: /算作一种/ });
add("T1 two people, one of them twice", rows("Member,Paid · Ann A,35 · Anna,40 · Ben,15 · Ann A,5"), { chart: bar("Member", ["Paid"]) }, { chart: { "Ann A": [40], Anna: [40], Ben: [15] } }, { never: /算作一种/ });
add("T1 a filter takes one of them", rows("Member,Paid · Ann A,35 · Anna,40 · Ben,15 · Ann A,5"), { ...sum("Paid"), only: { Member: ["ann a"] } }, { totals: { Paid: 40 } }, { says: /另外还有（第 3、4 行）：Anna 1 行/ });
add("T1 Greek and Cyrillic", rows("Name,Paid · Άννα Α,1 · Άνναα,2 · Анна А,4 · Аннаа,8"), { chart: bar("Name", ["Paid"]) }, { chart: { "Άννα Α": [1], Άνναα: [2], "Анна А": [4], Аннаа: [8] } });
add("T1 beside Han, kana and digits a space is nothing", rows("品,数 · 北京 站,1 · 北京站,2 · りんご A,4 · りんごA,8 · M8 x,16 · M8x,32"), { chart: bar("品", ["数"]) }, { chart: { "北京 站": [3], "りんご A": [12], "M8 x": [48] } });
const six = ["1", "2", "3", "4", "5", "6"].map((n) => `${n} mm,1 · ${n}mm,2`).join(" · ");
add("T1 the sixth pair is told", rows(`Size,Bags · ${six}`), { chart: bar("Size", ["Bags"]) }, { chart: Object.fromEntries(["1", "2", "3", "4", "5", "6"].map((n) => [`${n} mm`, [3]])) }, { says: /「6 mm」和「6mm」，每一组算作一种。/ });

// ---- 2. the last day of a month, by the days as they are written
add("T2 a month alone beside days", rows("Date,Balance · 2026-01,90 · 2026-02-26,200 · 2026-02-02,100 · 2026-03,250"), monthly("Date", "Balance"), { chart: { Jan: [90], Feb: [200], Mar: [250] } });
add("T2 without the month after", rows("Date,Balance · 2026-01,90 · 2026-02-26,200 · 2026-02-02,100"), monthly("Date", "Balance"), { chart: { Jan: [90], Feb: [200] } });
add("T2 a month alone is before its first day", rows("Date,Balance · 2026-02-01,200 · 2026-02,100 · 2026-01,90 · 2026-03,7"), monthly("Date", "Balance"), { chart: { Jan: [90], Feb: [200], Mar: [7] } });
add("T2 a row without a day among them", rows("Date,Balance · TBD,7 · 2026-02-26,200 · 2026-02-02,100 · 2026-01,90"), monthly("Date", "Balance"), { chart: { Jan: [90], Feb: [200] } });
add("T2 days without a year", rows("日期,余额 · 1月,90 · 2月26日,200 · 2月2日,100"), monthly("日期", "余额"), { chart: { "1月": [90], "2月": [200] } });
add("T2 drawn again from the file made", rows("Date,Balance · 2026-01,90 · 2026-02-26,200 · 2026-02-02,100 · 2026-03,250"), monthly("Date", "Balance"), { chart: { Jan: [90], Feb: [200], Mar: [250] } }, { next: monthly("Month", "Balance") });

// ---- 3. thousands parted by a space that does not break
for (const [name, space] of [["U+202F", "\u202F"], ["U+00A0", "\u00A0"]] as const) add(`T3 ${name}`, rows(`Item,Price · Pen,1${space}500 · Desk,240 · Bag,280`), sum("Price"), { totals: { Price: 2020 } }, { never: /不是数/ });

// ---- 4. nothing is said that is not so
const fees = { name: "Fees", rows: [["Club", "Paid"], ["Swim", 25], ["Run", 38], ["Swim", 51]] };
const shifts = { name: "Shifts", rows: [["Tutor", "Hours"], ["May", 7], ["Jun", 5], ["Bea", 8]] };
const both = ([["Fees", "Paid"], ["Shifts", "Hours"]] as const).map(([name, title]) => ({ name, columns: [{ title, type: "number", total: "sum" }] }));
const clubs: Ask = { chart: bar("Club", ["Paid"]) };
const ONCE = /名字相同的行合在一起了[^]*名字相同的行合在一起了/;
const drawn = { chart: { Swim: [76], Run: [38] } };
add("T4 two sheets, one drawn", book(fees, shifts), { sheets: both, ...clubs }, drawn, { says: /名字相同的行合在一起了/, never: ONCE });
add("T4 two sheets, the other first", book(shifts, fees), { sheets: [...both].reverse(), ...clubs }, drawn, { says: /名字相同的行合在一起了/, never: ONCE });
add("T4 two sheets, the made file again", book(fees, shifts), { sheets: both }, drawn, { next: { sheets: both, ...clubs }, says: /名字相同的行合在一起了/, never: ONCE });
add("T4 only rows on no month share one", rows("Date,Sales · 2026-01-02,15 · 2026-02-09,13 · 2026-03-05,10 · TBD,8 · pending,6"), monthly("Date", "Sales"), { chart: { Jan: [15], Feb: [13], Mar: [10] } }, { says: /第 5、6 行没有日期，图里没有算，新表最下面的合计里算了。/, never: /合在一起了/ });
add("T4 no day and no number", rows("Period,Fee · 2026-01,3 · 2026-02-19,5 · 2026-02-23,6 · TBD,N/A"), monthly("Period", "Fee"), { chart: { Jan: [3], Feb: [11] }, totals: { Fee: 14 } }, { says: /第 5 行没有日期，图里没有算。/, never: /合计里算了/ });
add("T4 no day, and one of them with a number", rows("Period,Fee · 2026-01,3 · 2026-02-19,5 · TBD,N/A · later,4"), monthly("Period", "Fee"), { chart: { Jan: [3], Feb: [5] }, totals: { Fee: 12 } }, { says: /第 4、5 行没有日期，图里没有算，其中第 5 行新表最下面的合计里算了。/ });
add("T4 a running sum in a quotient", rows("Shift,Sales,Staff · AM,50,0 · Mid,42,4 · PM,23,1 · Late,21,0"), { sheets: calc("Per shift", "累计([Sales])/[Staff]") }, { col: { "Per shift": [null, 23, 115, null] } }, { never: /一行一行累加/ });
add("T4 a running sum with an opening balance", rows("Shift,Sales · AM,50 · Mid,42"), { sheets: calc("So far", "20+累计([Sales])") }, { col: { "So far": [70, 112] } }, { never: /一行一行累加/ });
const clubsJa = rows("部活,学年,人数 · 陸上,一,9 · 水泳,二,12 · 陸上,一,11 · 水泳,三,5");
add("T4 two filters, each by its own column", clubsJa, { ...sum("人数"), only: { 部活: ["陸上"], 学年: ["一", "二"] } }, { totals: { 人数: 20 } }, { says: /「学年」是「一」「二」的有 3 行。[^]*「学年」另外还有（第 5 行）：三 1 行。[^]*全都对得上的 2 行/, never: /里没有「二」|没有别的词了/ });
add("T4 two filters no row has both of", clubsJa, { ...sum("人数"), only: { 部活: ["陸上"], 学年: ["三"] } }, { none: true }, { says: /分开看都有，没有一行全都对得上/ });
add("T4 a word taken out after a filter", rows("Shop,Kind,Sum · A,sale,5 · A,refund,1 · B,gift,9"), { ...sum("Sum"), only: { Shop: ["A"] }, without: ["refund"] }, { totals: { Sum: 5 } }, { says: /「Kind」另外还有（第 2、4 行）/ });
const fuel = rows("Station,Type,Litres · Town,Diesel,23 · Gate,Petrol,12 · Park,Diesel,32 · West,Petrol,45");
add("T4 in other capitals", fuel, { ...sum("Litres"), without: ["diesel"] }, { totals: { Litres: 57 } }, { says: /没有写着「diesel」的，去掉了 2 行（第 2、4 行）：「Diesel」2 行。/, never: /^写着「diesel」|取了/m });

// ---- 5. what is true of several columns is one sentence
const branches = Array.from({ length: 60 }, (_, c) => `Branch ${c + 1}`);
const month = Array.from({ length: 24 }, (_, r) => [`2026-10-${String(r + 1).padStart(2, "0")}`, ...branches.map((_, c) => ((r + c) % 2 === 0 ? "" : 100 + r + c))].join(","));
export const WIDE = { file: [["Date", ...branches].join(","), ...month].join("\n"), ask: sum(...branches), titles: branches };
add("T5 sixty columns", WIDE.file, WIDE.ask, { rows: 24 }, { says: /「Branch 1」「Branch 3」[^\n]*等 30 列，每一列有 12 行没有数（第 2 行「2026-10-01」/ });

export const THIRD = cases;
