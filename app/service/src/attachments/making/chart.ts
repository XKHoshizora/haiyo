import { isRecord } from "../../record.ts";
import { add, decimalText, div, exactScale, fifteen, fixed, HUNDRED, mul, rat, roundHalfAway, roundHalfEven, shortestDecimal, sub, toNumber, ZERO, type Rat } from "./decimal.ts";
import { DECIMALS_DEFAULT, formatsOf, isRunning, key, languageOf, nameKey, PREVIEW_CELL_MAX, shortenCell, shownExact, shownValue, titleShown, wordsOf, type Column, type Format, type Sheet, type Table } from "./table.ts";

/**
 * A chart of a table an Agent makes (design 2026-12-23, docs/design/2026-12-23-charts.md). The model says a kind and names columns;
 * every number comes from the CHECKED table, and every sum, average and percent is worked out here, exactly. Nothing is guessed: a
 * title that matches no column, or two, means no chart, and what is not drawn as asked is said in one sentence to the model, never to
 * the person. The chart never fails the file.
 *
 * What comes out is only what is shown: the names and the numbers as text, the way the file shows them, with the numbers themselves
 * beside them, which every length is drawn from (`preview.chart`), and the short summary the model is told now and reads again later
 * (`made.chart`). Both are held to the place's guard before anything is stored (`chartSeen`), for a sum can say what no cell says.
 *
 * Pure: no database, no clock, no I/O. Runs in the making worker. Erasable TypeScript only.
 */

export const CHART_KINDS = ["bar", "line", "pie"] as const;
export type ChartKind = (typeof CHART_KINDS)[number];
/** The most names bars and shares draw by themselves; the others are put together in one last row (never one alone: it has its name). */
export const CHART_NAMES = 12;
/** The most points a line has: a year of days, about 11 KB in the message for one column. */
export const CHART_POINTS = 366;
/** The most number columns one chart draws, one under the other: more is a table to read, not a picture. */
export const CHART_COLUMNS = 4;
/** The most values of one column the model is told (one more is no reason to leave one out). */
export const CHART_SAID = 12;

/** One number column as it is drawn: its title as the file shows it, and each name's number as text ("" where there is none). */
export interface ChartSeries {
  title: string;
  /** Columns with the same unit are drawn to one scale. */
  unit?: string;
  values: string[];
  /**
   * The same numbers before they are rounded for the eye: what a length and a piece of the ring are drawn from. Null where there is none,
   * or none to draw (the rest of a column that is not added).
   */
  exact: Array<number | null>;
  /** Each name's percent of the whole, over all rows (a share only; a percent column's values are their own shares). */
  shares?: string[];
  /** The sum of all rows, drawn or put together, where the column may be added. */
  total?: string;
}
/** A chart as a chat draws it. */
export interface Chart {
  kind: ChartKind;
  /** The title of the names' column. */
  names: string;
  labels: string[];
  /** The day each month of a line begins (`YYYY-MM-DD`): it is drawn at their true distance. (A line over days has them as its names.) */
  at?: string[];
  /** The last name stands for all those not drawn by themselves. */
  rest?: true;
  series: ChartSeries[];
  /** What was put together: 「按月合计，共 46 行」. */
  note?: string;
}
/** What the model is told of a chart, now and in a later reply. */
export interface ChartSaid {
  /** What was drawn, or null for no chart. */
  drawn: ChartKind | null;
  labels?: string;
  by?: "month";
  numbers?: Array<{ title: string; values: string[]; points?: number; highest?: string; lowest?: string; total?: string }>;
  note?: string;
  /** What was not drawn as asked, and why. */
  why?: string;
}
export interface ChartOutcome {
  chart: Chart | null;
  said: ChartSaid;
  /**
   * Of a chart that is drawn: every name with its numbers, the largest twelve or not, as a table of its own — what is kept of a table too
   * large to be written again (sent.ts). Where those are more cells than the caller's `max`, only the names drawn by themselves, and the rest.
   */
  rows?: { columns: Column[]; rows: Array<Array<string | null>> };
  /** Rows of one name were put together. */
  combined?: true;
  /** Of these, the names that are not written alike (`25mm`, `25 mm`), as they stand in the cells. */
  alike?: string[][];
}

// The words a chart puts beside the table's own are the page's, which is Chinese; the names of months alone follow the table.
const BLANK = "（空）";
const ELSEWHERE = "在表格里";
/** The same where the file made has the drawn names alone. */
const IN_THEIRS = "在原来的表里";
/** The names of months as an English table has them. */
export const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** A name that is a time as people write one: a year, a month, a day, a quarter, a week, a weekday (zh, ja, en). */
const TIME = new RegExp(
  `^(?:${[
    String.raw`(?:19|20)\d{2}(?:\s*年度?)?`,
    String.raw`(?:\d{4}\s*[年\-/.]\s*)?\d{1,2}\s*月(?:份|\s*\d{1,2}\s*[日号]?)?`,
    String.raw`\d{4}[-/.]\d{1,2}(?:[-/.]\d{1,2})?`,
    String.raw`\d{1,2}/\d{1,2}`,
    String.raw`(?:\d{4}\s*年?\s*)?(?:q[1-4]|[1-4]q|第?[一二三四1-4]\s*(?:季度|四半期))(?:\s*\d{4})?`,
    String.raw`(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.?(?:\s+\d{1,2})?(?:,?\s*\d{4})?`,
    String.raw`(?:mon|tue(?:s)?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?|sun)(?:day)?\.?`,
    String.raw`(?:周|星期|礼拜)[一二三四五六日天]|[月火水木金土日](?:曜日?)`,
    String.raw`第\s*[一二三四五六七八九十\d]+\s*(?:周|週|天|日目?)|(?:week|day)\s*\d+`,
  ].join("|")})$`,
  "u",
);
export const isTime = (name: string): boolean => TIME.test(key(name));
/** What a column holds by its title: how much there was at a time (a balance, a running total), of which the last one of a month is the month's. */
const STATE = /余额|餘額|结余|結餘|残高|累计|累計|\b(?:balance|cumulative|ytd|to date|running total)\b/;
export const isState = ({ title, calc }: Pick<Column, "title" | "calc">): boolean => calc === undefined && STATE.test(key(title));
/** The columns a running total and nothing else is made of, as its calc names them (`累计([收入]-[支出])` → 收入-支出); null for any other column. */
function addedIn({ calc }: Column): string | null {
  const inner = /^\s*(?:累[计計]|cumulative|cumsum|running)\s*[(（](.*)[)）]\s*$/is.exec(calc ?? "")?.[1];
  return inner === undefined || /[()（）]/.test(inner.replace(/[[［][^\]］]*[\]］]/g, "")) ? null : inner.replace(/[[\]［］]/g, "").trim();
}
/** `sheet` with each of its columns `running` as what every row added to it, to be added up by name, under the title of what it is made of. */
function unsummed(sheet: Sheet, names: number, drawn: readonly number[], running: readonly number[]): Sheet {
  const rows = sheet.rows.map((row) => [names, ...drawn].map((c) => row[c]!));
  for (const c of running) {
    let before = ZERO;
    for (const r of sheet.up ? [...rows.keys()].reverse() : rows.keys()) {
      const cell = sheet.rows[r]![c];
      if (typeof cell !== "number") continue;
      const so = shortestDecimal(cell);
      rows[r]![1 + drawn.indexOf(c)] = toNumber(sub(so, before));
      before = so;
    }
  }
  const { calc: _, ...own } = sheet.columns[names]!;
  return { ...sheet, columns: [own, ...drawn.map((c): Column => (running.includes(c) ? { title: addedIn(sheet.columns[c]!)!, type: sheet.columns[c]!.type, ...(sheet.columns[c]!.unit === undefined ? {} : { unit: sheet.columns[c]!.unit! }), total: "sum" } : sheet.columns[c]!))], rows };
}

const numeric = (col: Column): boolean => col.type === "number" || col.type === "money" || col.type === "percent";
const quoted = (titles: readonly string[]): string => titles.map((t) => `「${t}」`).join("");
/** The titles a sentence names: enough to choose from, never a whole wide table. */
const listed = (cols: readonly Column[]): string => cols.slice(0, 20).map((c) => shortenCell(c.title, 20)).join("、") + (cols.length > 20 ? " 等" : "");

/** The one column `title` names in `sheet`, by its title or by its title as the file shows it, unit and all; -1 for none. */
function columnNamed(sheet: Sheet, title: string): number {
  const wanted = key(title);
  const exact = sheet.columns.findIndex((c) => key(c.title) === wanted);
  if (exact >= 0) return exact;
  const shown = sheet.columns.flatMap((c, i) => (key(titleShown(c, "zh")) === wanted || key(titleShown(c, "en")) === wanted ? [i] : []));
  return shown.length === 1 ? shown[0]! : -1;
}

/** One name of the chart: how it is written, the day it stands for, and each value column's number over its rows, exactly. */
interface Name {
  label: string;
  at: string | null;
  blank: boolean;
  rows: number[];
  values: Array<Rat | null>;
}

const none = (why: string): ChartOutcome => ({ chart: null, said: { drawn: null, why } });
/** `r` further from zero than `s`. */
const larger = (r: Rat, s: Rat): number => {
  const [a, b] = [r, s].map((x) => ({ p: x.p < 0n ? -x.p : x.p, q: x.q }));
  const d = b!.p * a!.q - a!.p * b!.q;
  return d > 0n ? 1 : d < 0n ? -1 : 0;
};
const sumOf = (values: ReadonlyArray<Rat | null>): Rat => values.reduce<Rat>((n, v) => (v === null ? n : add(n, v)), ZERO);

/**
 * Draws what `asked` names of a checked `table`. `clean` takes the run's mark out of the titles, as it was taken out of the table. `max`:
 * the most cells of `ChartOutcome.rows`, where those are all the file made will hold.
 */
export function chartOf(asked: unknown, table: Table, clean: (text: string) => string = (text) => text, max = Number.MAX_SAFE_INTEGER): ChartOutcome {
  if (!isRecord(asked)) return none(CHART_SHAPE);
  const kind = CHART_KINDS.find((k) => k === asked.kind);
  const values = (Array.isArray(asked.values) ? asked.values : [asked.values]).map((v) => (typeof v === "string" ? clean(v).trim() : ""));
  const label = typeof asked.labels === "string" ? clean(asked.labels).trim() : "";
  if (kind === undefined || label === "" || values.length === 0 || values.includes("")) return none(CHART_SHAPE);
  const byMonth = asked.by === "month";
  if (!byMonth && asked.by !== undefined && asked.by !== null && asked.by !== "") return none(CHART_BY);

  // The one sheet that has every title named.
  const wanted = [label, ...values];
  const found = table.sheets.map((sheet) => ({ sheet, at: wanted.map((t) => columnNamed(sheet, t)) }));
  const whole = found.filter((f) => f.at.every((c) => c >= 0));
  if (whole.length !== 1) return none(unmatched(table, wanted, found.map((f) => f.at), whole.map((f) => f.sheet.name)));
  const { sheet, at } = whole[0]!;
  const language = languageOf(wordsOf(table));
  const titleOf = (c: number): string => shortenCell(titleShown(sheet.columns[c]!, language).replace(/\n/g, " "), PREVIEW_CELL_MAX);
  const names = at[0]!;
  let drawn = [...new Set(at.slice(1))];
  const wrong = drawn.filter((c) => !numeric(sheet.columns[c]!));
  if (wrong.length > 0) {
    const others = sheet.columns.filter(numeric);
    return none(`${quoted(wrong.map(titleOf))}不是数字列，图没有画。${others.length === 0 ? table.sent ? "这张表里没有一列是数字，没有什么可画的，告诉对方。" : `这张表没有数字列：要画的数，那一列的 type 写成 number 或 money，${COLUMN_AGAIN}` : `数字列有：${listed(others)}。`}`);
  }
  const dated = sheet.columns[names]!.type === "date";
  if (byMonth && !dated) return none(`by 写 "month" 时 labels 要是日期列（type 是 date），「${titleOf(names)}」不是，图没有画。`);
  const numberAt = (r: number, c: number): Rat | null => (typeof sheet.rows[r]![c] === "number" ? shortestDecimal(sheet.rows[r]![c] as number) : null);
  const empty = drawn.filter((c) => sheet.rows.every((_, r) => numberAt(r, c) === null));
  if (empty.length > 0) return none(`${quoted(empty.map(titleOf))}里一个数都没有，图没有画。换一列有数的。`);

  // The names, and the rows of each: a date by its day or its month, a text by the form titles are compared in.
  const why: string[] = [];
  if (drawn.length > CHART_COLUMNS) {
    drawn = drawn.slice(0, CHART_COLUMNS);
    why.push(`一张图最多画 ${CHART_COLUMNS} 列数，只画了${quoted(drawn.map(titleOf))}。`);
  }
  const formats = formatsOf(sheet);
  const nameFormat = formats[names]!;
  const groups = new Map<string, Name>();
  const nameOf = (r: number): Name => {
    const cell = sheet.rows[r]![names] ?? null;
    if (cell === null) return { label: BLANK, at: null, blank: true, rows: [], values: [] };
    if (dated) return { label: String(cell), at: byMonth ? `${String(cell).slice(0, 7)}-01` : String(cell), blank: false, rows: [], values: [] };
    return { label: shortenCell(shownValue(nameFormat, cell).replace(/\n/g, " "), PREVIEW_CELL_MAX), at: null, blank: false, rows: [], values: [] };
  };
  const idOf = (r: number, name: Name): string => (name.blank ? "" : name.at ?? nameKey(shownValue(nameFormat, sheet.rows[r]![names] ?? null)));
  const written = new Map<string, Set<string>>();
  for (const r of sheet.rows.keys()) {
    const name = nameOf(r);
    const id = idOf(r, name);
    if (!dated && !name.blank) written.set(id, (written.get(id) ?? new Set<string>()).add(name.label.trim()));
    const before = groups.get(id);
    if (before) before.rows.push(r);
    else groups.set(id, { ...name, rows: [r] });
  }
  const repeated = [...groups.values()].some((g) => g.rows.length > 1);
  const timely = dated || [...groups.values()].every((n) => n.blank || isTime(n.label));
  // A running total goes along days, or rows. By names that come back it is what was added to it under each.
  const parts = repeated && !timely ? drawn.filter((c) => addedIn(sheet.columns[c]!) !== null) : [];
  if (parts.length > 0) {
    const plain = unsummed(sheet, names, drawn, parts);
    const got = chartOf({ ...asked, labels: plain.columns[0]!.title, values: plain.columns.slice(1).map((c) => c.title) }, { ...table, sheets: [plain] }, (text) => text, max);
    const what = `${quoted(parts.map(titleOf))}是一行一行累加的，按「${titleOf(names)}」分开看没有意义，画的是每个名字的${quoted(parts.map((c) => shortenCell(addedIn(sheet.columns[c]!)!, 20)))}合计。`;
    return { ...got, said: { ...got.said, why: `${what}${got.said.why ?? ""}` } };
  }
  // (Of a running total, or a balance, the last row of a month says how far it had come.)
  const running = new Set(drawn.filter((c) => isRunning(sheet.columns[c]!) || (timely && sheet.columns[c]!.total === undefined && isState(sheet.columns[c]!))));
  const alone = drawn.filter((c) => sheet.columns[c]!.total === undefined && !running.has(c));
  let list: Name[] = [...groups.values()];
  if (repeated && alone.length > 0) {
    if (byMonth) {
      // Rows of one month cannot stand apart, and a column nobody said may be added is not added.
      drawn = drawn.filter((c) => !alone.includes(c));
      const which = `${quoted(alone.map(titleOf))}没有写 total，同一个月的几行不能合在一起，`;
      if (drawn.length === 0) return none(`${which}图没有画。这些数能合在一起，就在这一列写 total（要加起来写 "sum"，要平均写 "avg"），${COLUMN_AGAIN}不能合在一起，就去掉 by，一行一行画。`);
      why.push(`${which}没有画${alone.length > 1 ? "这几列" : "这一列"}。`);
    } else {
      list = [...groups.values()].flatMap((g) => g.rows.map((r) => ({ ...g, rows: [r] }))).sort((a, b) => a.rows[0]! - b.rows[0]!);
      why.push(`${quoted(alone.map(titleOf))}没有写 total，名字相同的行没有合在一起，是一行一行画的。`);
    }
  }
  const joined = repeated && list.length === groups.size;
  /** Row `r` after row `s` in time: by their days, else by where they stand. */
  const later = (r: number, s: number): boolean => {
    const [a, b] = [r, s].map((x) => String(sheet.rows[x]![names]));
    return dated && a !== b ? a! > b! : r > s !== (sheet.up === true);
  };
  for (const name of list) {
    name.values = drawn.map((c) => {
      const there = name.rows.filter((r) => numberAt(r, c) !== null);
      const own = there.map((r) => numberAt(r, c)!);
      if (own.length === 0) return null;
      if (running.has(c)) return numberAt(there.reduce((r, s) => (later(s, r) ? s : r)), c);
      return sheet.columns[c]!.total === "avg" ? div(sumOf(own), rat(BigInt(own.length))) : sumOf(own);
    });
  }

  // Times stand in the order of time. A date column is put in it; names written as times are left in the order the table has.
  if (dated) list = list.map((n, i) => ({ n, i })).sort((a, b) => (a.n.blank !== b.n.blank ? (a.n.blank ? 1 : -1) : a.n.at! < b.n.at! ? -1 : a.n.at! > b.n.at! ? 1 : a.i - b.i)).map(({ n }) => n);
  if (byMonth) {
    const years = new Set(list.flatMap((n) => (n.at === null ? [] : [n.at.slice(0, 4)])));
    for (const n of list) if (n.at !== null) n.label = monthName(n.at, years.size > 1, language);
  }
  const timed = dated || list.every((n) => n.blank || isTime(n.label));

  let as: ChartKind = kind;
  let undated = 0;
  // (A line has no place for a row without its day; nor has a month, where the rows are somebody's own: a budget below them is of none.)
  if (dated && (as === "line" || (byMonth && table.sent)) && list.some((n) => n.blank)) {
    undated = list.reduce((n, x) => n + (x.blank ? x.rows.length : 0), 0);
    list = list.filter((n) => !n.blank);
    if (list.length === 0) return none(`「${titleOf(names)}」里一个日期都没有，线画不了，图没有画。labels 换一列日期，或者画柱状图（bar）。`);
    const pointless = drawn.filter((_, i) => list.every((n) => n.values[i] === null));
    if (pointless.length > 0) return none(`${quoted(pointless.map(titleOf))}在有日期的行里一个数都没有，图没有画。换一列有数的。`);
    why.push(`有 ${undated} 行没有日期，没有画在${as === "line" ? "线上" : "图里"}。`);
  }
  // (Rows that are on no picture were not put together on it.)
  const combined = joined && list.some((n) => n.rows.length > 1);
  if (as === "line") {
    if (list.length > CHART_POINTS) {
      // (Of a file somebody sent, a column put together by the month is added up without being asked to be.)
      const monthly = dated && !byMonth && (table.sent === true || drawn.some((c) => sheet.columns[c]!.total !== undefined));
      return none(`一共 ${list.length} 个点，一条线最多画 ${CHART_POINTS} 个，图没有画。${monthly ? '写 by: "month" 就按月合在一起画。' : `要画其中一段，就在 sheets 里只写那一段，${WITH_SHEETS}`}`);
    }
    if (list.length === 1) {
      as = "bar";
      why.push("只有一个点，画成了条形图。");
    }
  }
  // A share is of the whole: only what may be added has one, and nothing below zero is a part of it.
  const summed = (i: number): boolean => sheet.columns[drawn[i]!]!.total === "sum";
  const hundred = (i: number): boolean => !combined && sheet.columns[drawn[i]!]!.type === "percent" && same(sumOf(list.map((n) => n.values[i]!)), HUNDRED);
  if (as === "pie") {
    for (const i of drawn.keys()) {
      const all = list.map((n) => n.values[i]!);
      const reason = all.some((v) => v !== null && v.p < 0n) ? "有负数" : !summed(i) && !hundred(i) ? "不能相加（没有写 total: \"sum\"，百分比加起来也不是 100）" : sumOf(all).p === 0n ? "全是 0" : null;
      if (reason === null) continue;
      as = "bar";
      why.push(`「${titleOf(drawn[i]!)}」${reason}，算不了占比，画成了条形图。`);
      break;
    }
  }

  // (In a person's own table a name without a number is a heading, or not known: no part of a whole.)
  const bare = as === "pie" && table.sent ? list.filter((n) => n.values.every((v) => v === null)) : [];
  if (bare.length > 0) {
    list = list.filter((n) => !bare.includes(n));
    why.push(`${quoted(bare.slice(0, 5).map((n) => n.label))}${bare.length > 5 ? `等 ${bare.length} 个` : ""}没有数，没有画。`);
  }

  // More names than a chat shows: the largest by the first column (its sign aside), the rest in one row.
  const everyone = list;
  let rest: Name[] = [];
  const bySize = (a: Name, b: Name): number => (a.values[0] === null || b.values[0] === null ? Number(a.values[0] === null) - Number(b.values[0] === null) : larger(a.values[0]!, b.values[0]!));
  if (as !== "line") {
    const sorted = list.map((n, i) => ({ n, i })).sort((a, b) => bySize(a.n, b.n) || a.i - b.i).map(({ n }) => n);
    if (list.length > CHART_NAMES + 1) {
      const kept = new Set(sorted.slice(0, CHART_NAMES));
      rest = list.filter((n) => !kept.has(n));
      list = timed ? list.filter((n) => kept.has(n)) : sorted.slice(0, CHART_NAMES);
    } else if (as === "pie" && !timed) list = sorted;
  }

  /** Every name is in the table the picture stands beside. */
  const everywhere = everyone.length * (drawn.length + 1) <= max;
  const labels = [...list.map((n) => n.label), ...(rest.length > 0 ? [`其余 ${rest.length} 项`] : [])];
  const said: NonNullable<ChartSaid["numbers"]> = [];
  const numbersOf: Array<Array<string | null>> = [];
  const series = drawn.map((c, i): ChartSeries => {
    const col = sheet.columns[c]!;
    const adds = summed(i) || (as === "pie" && hundred(i));
    const whole = adds ? sumOf(everyone.map((n) => n.values[i]!)) : null;
    const total = summed(i) && undated === 0 && everyone.length > 1 ? whole : null;
    // (An average is printed rounded as the table's own total is: table.ts `calculate`.)
    const places = col.decimals ?? Math.max(DECIMALS_DEFAULT, formats[c]!.decimals);
    const printed = ({ rows, values }: Name): Rat | null => (values[i] !== null && col.total === "avg" && rows.length > 1 ? roundHalfAway(values[i]!, places) : values[i]!);
    const format = shownAs(formats[c]!, col, [...everyone.map(printed), total]);
    const text = (v: Rat | null): string => (v === null ? "" : shownExact(format, v));
    const shareOf = (v: Rat | null): string | undefined => (as !== "pie" || col.type === "percent" ? undefined : v === null ? "" : percentOf(v, whole!));
    const rowOf = (n: Name): Row => ({ label: n.label, value: text(printed(n)), exact: n.values[i]!, share: shareOf(n.values[i]!) });
    const rows = list.map(rowOf);
    if (rest.length > 0) {
      const others = adds ? sumOf(rest.map((n) => n.values[i]!)) : null;
      rows.push({ label: labels.at(-1)!, value: others !== null ? text(others) : everywhere ? ELSEWHERE : IN_THEIRS, exact: others, share: shareOf(others) });
    }
    const plain = (v: Rat | null): string | null => (v === null ? null : decimalText(fifteen(exactScale(v) === null ? roundHalfAway(v, places) : v)));
    numbersOf.push(everywhere ? everyone.map((n) => plain(printed(n))) : [...list.map((n) => plain(printed(n))), ...(rest.length > 0 ? [plain(adds ? sumOf(rest.map((n) => n.values[i]!)) : null)] : [])]);
    const title = titleOf(c);
    const unit = col.type === "percent" ? "%" : col.unit;
    const ends = extremes(everyone.filter((n) => n.values[i] !== null), i).map(rowOf);
    said.push(saidOf(title, rows, ends, total === null ? undefined : text(total)));
    return {
      title,
      ...(unit === undefined ? {} : { unit }),
      values: rows.map((r) => r.value),
      // (An average without an exact decimal: two places more than are printed, which no eye can tell from it.)
      exact: rows.map(({ exact: v }) => (v === null ? null : toNumber(exactScale(v) === null ? roundHalfEven(v, places + 2) : v))),
      ...(rows[0]!.share === undefined ? {} : { shares: rows.map((r) => r.share!) }),
      ...(total === null ? {} : { total: text(total) }),
    };
  });
  const put = drawn.map((c) => (running.has(c) ? (dated ? "取最后一天" : "取最后一行") : sheet.columns[c]!.total === "sum" ? "合计" : "平均"));
  const how = new Set(put).size === 1 ? put[0]! : `：${drawn.map((c, i) => `${titleOf(c)}${put[i]}`).join("，")}`;
  // (A row without a number in any column drawn went into nothing that is seen.)
  const counted = everyone.flatMap((n) => n.rows).filter((r) => drawn.some((c) => numberAt(r, c) !== null)).length;
  const note = !combined && !(byMonth && alone.length === 0) ? undefined : `按${byMonth ? "月" : `「${titleOf(names)}」`}${how}，共 ${counted} 行`;
  const chart: Chart = {
    kind: as,
    names: titleOf(names),
    labels,
    ...(byMonth && as === "line" ? { at: list.map((n) => n.at!) } : {}),
    ...(rest.length > 0 ? { rest: true as const } : {}),
    series,
    ...(note === undefined ? {} : { note }),
  };
  // (Days stay days: the names of a chart by the day.)
  const days = dated && !byMonth && rest.length === 0 && everyone.every((n) => !n.blank);
  const columns: Column[] = [{ title: sheet.columns[names]!.title, type: days ? "date" : "text" }, ...drawn.map((c): Column => {
    const { title, type, unit, decimals, total } = sheet.columns[c]!;
    return { title, type, ...(unit === undefined ? {} : { unit }), ...(decimals === undefined ? {} : { decimals }), ...(total === "sum" ? { total } : {}) };
  })];
  const rows = { columns, rows: (everywhere ? everyone.map((n) => n.label) : labels).map((label, i) => [label, ...numbersOf.map((n) => n[i]!)]) };
  const alike = combined ? [...written.values()].filter((names) => names.size > 1).map((names) => [...names]) : [];
  return { chart, rows, ...(combined ? { combined } : {}), ...(alike.length > 0 ? { alike } : {}), said: { drawn: as, labels: chart.names, ...(byMonth ? { by: "month" as const } : {}), numbers: said, ...(note === undefined ? {} : { note }), ...(why.length === 0 ? {} : { why: why.join("") }) } };
}

const same = (a: Rat, b: Rat): boolean => a.p * b.q === b.p * a.q;

/** A month as people name it, with its year where the chart holds more than one. */
function monthName(at: string, years: boolean, language: "zh" | "ja" | "en"): string {
  const [year, month] = [at.slice(0, 4), Number(at.slice(5, 7))];
  if (language === "en") return `${MONTHS[month - 1]}${years ? ` ${year}` : ""}`;
  return `${years ? `${year}年` : ""}${month}月`;
}

/** The column's own format, with as many decimals as the numbers worked out here need where the column states none. */
function shownAs(format: Format, col: Column, values: ReadonlyArray<Rat | null>): Format {
  if (col.decimals !== undefined) return format;
  const most = values.reduce((n, v) => (v === null ? n : Math.max(n, exactScale(v)!)), format.decimals);
  return { ...format, decimals: col.type === "money" && most > 0 ? Math.max(2, most) : most };
}

/** `v` as a percent of `whole` to one decimal; what is there but rounds to nothing says so. */
function percentOf(v: Rat, whole: Rat): string {
  const exact = mul(div(v, whole), HUNDRED);
  const rounded = roundHalfEven(exact, 1);
  return rounded.p === 0n && exact.p !== 0n ? "<0.1%" : `${fixed(rounded, 1, false)}%`;
}

/** One row of a column as it is drawn and told: a name, its number as text and as it is, and its percent where there is one. */
interface Row {
  label: string;
  value: string;
  exact: Rat | null;
  share: string | undefined;
}
/** The highest and the lowest of all `names` in value column `i`, drawn by themselves or not; nothing of one alone. */
function extremes(names: readonly Name[], i: number): Name[] {
  if (names.length < 2) return [];
  const less = (a: Name, b: Name): boolean => a.values[i]!.p * b.values[i]!.q < b.values[i]!.p * a.values[i]!.q;
  return [names.reduce((x, y) => (less(x, y) ? y : x)), names.reduce((x, y) => (less(y, x) ? y : x))];
}
/** One column's numbers as the model is told them: at most `CHART_SAID` (a longer line: its first and its latest), then what stands out. */
function saidOf(title: string, rows: readonly Row[], ends: readonly Row[], total: string | undefined): NonNullable<ChartSaid["numbers"]>[number] {
  const line = ({ label, value, share }: Row): string => `${label} ${value === "" ? "—" : value}${share ? `（${share}）` : ""}`;
  const [highest, lowest] = ends.map(line);
  const all = rows.map(line);
  const long = all.length > CHART_SAID + 1;
  return {
    title,
    values: long ? [all[0]!, ...all.slice(-(CHART_SAID - 1))] : all,
    ...(long ? { points: all.length } : {}),
    ...(highest === undefined ? {} : { highest, lowest: lowest! }),
    ...(total === undefined ? {} : { total }),
  };
}

/** How a chart is asked for again where a column has to change: the column alone is written, and the rows stay (sent.ts `laidOver`). */
const COLUMN_AGAIN = "sheets 里只写要改的列、不写 rows，和 chart 一起再发一次，from 写这个文件的编号。";
/** The same where it is the table that has to change: its rows are written once more, in the place of the file before. */
const WITH_SHEETS = "把改好的 sheets 和 chart 一起再发一次，from 写这个文件的编号。";
export const CHART_SHAPE = "chart 没有写全，图没有画：kind 写 bar、line 或 pie，labels 写一个列名，values 写列名的列表。";
export const CHART_BY = 'chart 的 by 只能写 "month"，图没有画。';
/** `chart` with a file that is not a workbook: the file goes out as it is. */
export const CHART_ONLY_TABLES = "chart 只能配 .xlsx，这个文件没有图。";

/** Why the titles asked for name no one sheet's columns, and which titles there are. */
function unmatched(table: Table, wanted: readonly string[], found: ReadonlyArray<readonly number[]>, whole: readonly string[]): string {
  const names = [...new Set(wanted)].map((t) => shortenCell(t, 20));
  if (whole.length > 1) return `${quoted(names)}在${quoted(whole.slice(0, 5))}几张表里都有，不知道画哪一张，图没有画。要画的那张，列名改得和别的表不一样，${WITH_SHEETS}`;
  const missing = [...new Set(wanted.filter((_, i) => found.every((at) => at[i]! < 0)))].map((t) => shortenCell(t, 20));
  const there = table.sheets.slice(0, 5).map((s) => `${table.sheets.length > 1 ? `「${s.name}」表 ` : ""}${listed(s.columns)}`).join("；");
  if (missing.length > 0) return `没有对上${quoted(missing)}这${missing.length > 1 ? "几" : "一"}列，图没有画。有的列：${there}。`;
  return `${quoted(names)}不在同一张表里，图没有画。有的列：${there}。要画在一起，就把它们放进同一张表，${WITH_SHEETS}`;
}

/** Every string a chart shows or the model is told of it: each by itself, then joined as they are read (rows, columns, the whole). */
export function chartSeen({ chart, said }: ChartOutcome): string[] {
  const joined = (texts: ReadonlyArray<string | undefined>): string => texts.filter((t) => t !== undefined && t !== "").join(" ");
  const told = [said.labels, ...(said.numbers ?? []).flatMap((n) => [n.title, ...n.values, n.highest, n.lowest, n.total]), said.note, said.why];
  const out = [...told, joined(told)];
  if (chart !== null) {
    const drawings = chart.series.map((s) => {
      const rows = chart.labels.map((label, i) => joined([label, s.values[i], s.shares?.[i]]));
      out.push(s.title, s.unit, ...s.values, ...s.exact.map((n) => (n === null ? "" : String(n))), ...(s.shares ?? []), s.total, ...rows, joined(s.values), joined(s.shares ?? []));
      return joined([chart.names, s.title, ...rows, s.total]);
    });
    out.push(chart.names, ...chart.labels, joined(chart.labels), ...drawings, joined([...drawings, chart.note]));
    // (Names beside every column's numbers, as somebody reads two drawings together.)
    out.push(...chart.labels.map((label, i) => joined([label, ...chart.series.map((s) => s.values[i])])));
  }
  return [...new Set(out.filter((t): t is string => t !== undefined && t !== ""))];
}

const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === "string");
const numbers = (v: unknown, count: number): boolean => Array.isArray(v) && v.length === count && v.every((n) => n === null || typeof n === "number");
/** Whether `v` is a chart this module makes. */
export function isChart(v: unknown): v is Chart {
  if (!isRecord(v) || !(CHART_KINDS as readonly unknown[]).includes(v.kind) || typeof v.names !== "string" || !strings(v.labels)) return false;
  const count = v.labels.length;
  const column = (x: unknown): boolean => strings(x) && x.length === count;
  return (
    count > 0 &&
    (v.at === undefined || column(v.at)) &&
    (v.rest === undefined || v.rest === true) &&
    (v.note === undefined || typeof v.note === "string") &&
    Array.isArray(v.series) &&
    v.series.length > 0 &&
    v.series.every((s) => isRecord(s) && typeof s.title === "string" && column(s.values) && numbers(s.exact, count) && (s.shares === undefined || column(s.shares)) && (s.unit === undefined || typeof s.unit === "string") && (s.total === undefined || typeof s.total === "string"))
  );
}
