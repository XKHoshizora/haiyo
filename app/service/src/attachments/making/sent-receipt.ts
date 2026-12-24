import { isState, isTime } from "./chart.ts";
import { add, decimalText, parseDecimal, ZERO } from "./decimal.ts";
import type { Cells, Typed, Value } from "./sent.ts";
import { folded, isDay, isEmpty, isWords, undecided, type Day, type SentCell } from "./sent-cells.ts";
import { calcOf, isRunning, key, said, shortenCell, titlesIn, type Column } from "./table.ts";

/**
 * What the model is told of a figure made of more than one row of somebody's table (docs/design/2026-12-24-own-chart.md): a receipt. It has read
 * the sheet and the request, and reads this before the person sees anything; so nothing here judges a row, and no line is kept back because it
 * seems needless. Where there is too much to say each line has fewer examples, and none is missing.
 *
 * Pure: no database, no clock, no I/O. Runs in the making worker. Erasable TypeScript only.
 */

/** One line of what is told; as a function, with at most so many examples. */
export type Fact = string | ((most: number) => string);
/** A row that is no line of the table; `again`: its header once more. */
export type Note = { at: number; text: string; again?: true };
/** About how many characters all lines together may have. */
const ROOM = 1_500;
export function told(facts: readonly Fact[]): string[] {
  const lines = (most: number): string[] => facts.map((f) => (typeof f === "string" ? f : f(most))).filter((line) => line !== "");
  return [NAMED_MAX, 12, 8, 5].map(lines).find((all) => all.join("").length <= ROOM) ?? lines(3);
}

/** The most titles, sheets, rows and words that one line names. */
export const NAMED_MAX = 20;
export const FEW = 5;
/** A column with more different words than this tells no kinds of rows apart; and the most columns whose words are counted. */
const KINDS_MAX = 8;
const COLUMNS_MAX = 4;
const BLANK = "（空）";

export const cut = (s: string): string => shortenCell(s.replace(/\s+/g, " ").trim(), 20);
export const quoted = (texts: readonly string[], most = Infinity): string => texts.slice(0, most).map((t) => `「${cut(t)}」`).join("") + (texts.length > most ? "等" : "");
export const listed = (names: readonly string[], most = NAMED_MAX): string => names.slice(0, most).map(cut).join("、") + (names.length > most ? " 等" : "");
export const rowsSaid = (ats: readonly number[], most = FEW): string => `第 ${ats.slice(0, most).join("、")}${ats.length > most ? ` 等 ${ats.length}` : ""} 行`;
/** How often each of `items` is there, until there are more kinds than `max`. */
export function tally<T>(items: Iterable<T>, max = Infinity): Map<T, number> {
  const count = new Map<T, number>();
  for (const x of items) if (count.set(x, (count.get(x) ?? 0) + 1).size > max) break;
  return count;
}
export const commonest = <T>(count: ReadonlyMap<T, number>): Array<[T, number]> => [...count].sort((a, b) => b[1] - a[1]);
/** How many rows have each word: 「支出 3 行、收入 1 行」. */
export const counted = (words: ReadonlyArray<readonly [string, number]>, most = NAMED_MAX): string => words.slice(0, most).map(([w, n]) => `${cut(w)} ${n} 行`).join("、") + (words.length > most ? `，还有 ${words.length - most} 种` : "");
export const wordOf = (cell: SentCell): string => cell.text.trim() || BLANK;

/** `words` counted, those with the most characters of one that was `asked` for first: 「1 kg」 beside 「1kg」. */
export function likeFirst(words: Iterable<string>, asked: readonly string[]): Array<[string, number]> {
  const letters = (s: string): Set<string> => new Set(key(s).replace(/[^\p{L}\p{N}]/gu, ""));
  const wanted = asked.map(letters);
  const near = (word: string): number => {
    const own = letters(word);
    if (asked.some((a) => key(word).includes(key(a)))) return 1;
    return Math.max(...wanted.map((w) => [...own].filter((x) => w.has(x)).length / Math.max(own.size, w.size, 1)));
  };
  return commonest(tally(words)).map((entry) => ({ entry, near: near(entry[0]) })).sort((a, b) => b.near - a.near).map(({ entry }) => entry);
}

/** Which cells of a column went into no figure: the numbers of rows `lost`, formulas without their value, and `not`, of something else than `what`. */
export const lacks = (title: string, lost: readonly number[], not: readonly number[], what: string, such?: string): string[] => [
  ...(lost.length === 0 ? [] : [`「${cut(title)}」有 ${lost.length} 格是公式，文件里没有存算出来的数（${rowsSaid(lost)}），空着。`]),
  ...(not.length === 0 ? [] : [`「${cut(title)}」有 ${not.length} 格不是${what}（${rowsSaid(not)}${such === undefined ? "" : `，如${quoted([such])}`}），没有算进去。`]),
];
/** The rows that stand between the lines and are none: at which row, their words, and how many lines (`ats`, their numbers) between them and the next such row count. */
export function betweenSaid(notes: readonly Note[], ats: readonly number[]): Fact {
  const places: string[] = [];
  let run: Note[] = [];
  for (const [i, note] of notes.slice(0, NAMED_MAX).entries()) {
    run.push(note);
    const under = ats.filter((at) => at > note.at && at < (notes[i + 1]?.at ?? Infinity)).length;
    if (under === 0 && i < Math.min(notes.length, NAMED_MAX) - 1) continue;
    const said = [run[0]!.again === true, run[0]!.again !== true].flatMap((again) => ((those) => (those.length === 0 ? [] : [`${rowsSaid(those.map((n) => n.at), NAMED_MAX)}${again ? "又是一遍列名" : "是小标题或备注"}（${quoted(those.map((n) => n.text), FEW)}）`]))(run.filter((n) => (n.again === true) === again)));
    places.push(`${said.join("、")}，下面算进去 ${under} 行`);
    run = [];
  }
  return (most) => (notes.length === 0 ? "" : `${places.slice(0, most).join("；")}${places.length > most || notes.length > NAMED_MAX ? `；这样的一共 ${notes.length} 行` : ""}。`);
}
/** The places whose number is the sum of two or more above: of all, of all that are no such sum, or of those since the last one. */
function sumsAmong(values: readonly Value[]): number[] {
  let [all, own, part, before, n] = [ZERO, ZERO, ZERO, 0, 0];
  return values.flatMap((v, r) => {
    if (!v || v === "0") return [];
    const x = parseDecimal(v)!;
    const sum = before++ > 1 && (n > 1 ? [all, own, part] : [all, own]).some((s) => s.p === x.p && s.q === x.q);
    all = add(all, x);
    [own, part, n] = sum ? [own, ZERO, 0] : [add(own, x), add(part, x), n + 1];
    return sum ? [r] : [];
  });
}

/** What a column was chosen by: how the cells taken are written, where in more ways than one, and always what else the column has. `rest`: the numbers of those rows. */
export function choiceSaid(title: string, taken: readonly string[], left: readonly string[], rest: readonly number[], asked: readonly string[]): Fact {
  const [ways, others] = [commonest(tally(taken.map(folded))), likeFirst(left, asked)];
  return (most) => `${ways.length > 1 ? `取到的写法：${counted(ways, Math.min(most, KINDS_MAX))}。` : ""}${others.length === 0 ? `「${cut(title)}」没有别的词了。` : `「${cut(title)}」另外还有（${rowsSaid(rest)}）：${counted(others, most)}。`}`;
}

/** The rows a figure is made of. `cells`: by column and row, none for a column we work out; `parts`: the columns whose numbers go into it, each number by its place in `rows`, and whether they are added. */
type Shown = {
  titles: readonly string[];
  cells: readonly SentCell[][];
  /** The column of a chart's names. */
  names?: number | undefined;
  dayIn(c: number, r: number): Day | null;
  rows: readonly number[];
  at(r: number): number;
  parts: ReadonlyArray<{ c: number; values: readonly Value[]; adds: boolean }>;
};
/** What went in, what tells those rows apart, money in and out, and how a number was read that may be read in two ways. */
function receipt({ titles, cells, names: asked, dayIn, rows, at, parts }: Shown): Fact[] {
  const there = [...cells.keys()].filter((c) => cells[c]!.length > 0 && !parts.some((p) => p.c === c));
  // (Looked for in the first rows: ten columns of 200,000 numbers would take the time there is for the whole file.)
  const names = [asked, ...there].find((c) => c !== undefined && there.includes(c) && rows.slice(0, 2_000).some((r) => isWords(cells[c]![r]!))) ?? there.find((c) => rows.some((r) => !isEmpty(cells[c]![r]!)));
  const called = (r: number): string => {
    const c = [names, ...there].find((x) => x !== undefined && !isEmpty(cells[x]![r]!));
    return c === undefined ? `「第 ${at(r)} 行，没有名字」` : `「${cut(cells[c]![r]!.text)}」`;
  };
  const kinds = names === undefined ? [] : commonest(tally(rows.map((r) => wordOf(cells[names]![r]!)), NAMED_MAX));
  const first = parts[0]?.values;
  const row = (i: number): string => `第 ${at(rows[i]!)} 行${called(rows[i]!)}${first?.[i] ? said(parseDecimal(first[i])!) : ""}`;
  const size = (i: number): number => Math.abs(Number(first?.[i] || 0));
  const largest = first === undefined || rows.length <= FEW ? [] : [...rows.keys()].sort((a, b) => size(b) - size(a)).slice(0, FEW);
  const last = [...rows.keys()].slice(-3);
  const wentIn: Fact = (most) => {
    const many = `算在一起的有 ${rows.length} 行`;
    if (rows.length <= most) return `${many}：${rows.map(called).join("")}。`;
    if (kinds.length > 0 && kinds.length <= most) return `${many}，${cut(titles[names!]!)}：${counted(kinds)}。`;
    return `${many}。${largest.length > 0 ? `最大的几行：${largest.slice(0, most).map(row).join("、")}；` : ""}最后几行：${last.map(row).join("、")}。`;
  };

  const apart = there
    .flatMap((c) => {
      const filled = rows.filter((r) => !isEmpty(cells[c]![r]!));
      const years = filled.length > 0 && filled.every((r) => isDay(cells[c]![r]!)) ? tally(filled.flatMap((r) => dayIn(c, r)?.day?.slice(0, 4).concat("年") ?? [])) : new Map<string, number>();
      const words = years.size > 1 ? years : c === names || filled.length === 0 ? new Map<string, number>() : tally(rows.map((r) => wordOf(cells[c]![r]!)), KINDS_MAX);
      return words.size < 2 ? [] : [{ c, words, worded: years.size > 1 || filled.slice(0, FEW).some((r) => isWords(cells[c]![r]!)) }];
    })
    .sort((a, b) => a.words.size - b.words.size || Number(b.worded) - Number(a.worded));
  const shown = apart.filter((k) => k.words.size <= KINDS_MAX).slice(0, COLUMNS_MAX);
  const others = apart.filter((k) => !shown.includes(k)).map((k) => titles[k.c]!);
  return [
    wentIn,
    (most) => `${shown.length > 0 ? `这些行里，${shown.map(({ c, words }) => `${cut(titles[c]!)}：${counted(commonest(words), most)}`).join("；")}。` : ""}${others.length > 0 ? `${quoted(others, most)}也不全一样。` : ""}`,
    ...parts.flatMap(({ c, values, adds }): string[] => {
      const title = cut(titles[c]!);
      const [plus, minus] = [values.filter((v) => v && Number(v) > 0).length, values.filter((v) => v && Number(v) < 0).length];
      const open = undecided(rows.map((r) => cells[c]![r]!));
      return [
        ...(adds && plus > 0 && minus > 0 ? [`「${title}」里 ${plus} 行是正数、${minus} 行是负数，一起加的；只要一种，就写 only: {"${title}": ["负数"]}（或 "正数"）。`] : []),
        ...(open >= 0 && values[open] ? [`「${title}」里的「${cut(cells[c]![rows[open]!]!.text)}」算作 ${values[open]}。`] : []),
      ];
    }),
  ];
}

/** The question that closes every receipt. `drawn`: of a chart. */
export const lookSaid = (drawn: boolean): string => `看一下：算在一起的是不是都该算${drawn ? "，图上的名字是不是都是要画的东西（不是合计、平均、备注）" : ""}。不是就用同一个 name 再发一次，会换掉这一${drawn ? "张" : "个"}：只留要的行写 only，如 {"column": "类型", "words": ["支出"]}；去掉不要的行写 without，如 ["小计"]。都对就不用再发。`;

// --- every figure of a table

/** What is averaged where nobody says how rows are put together, by its title. Which it was is always told. */
const AVERAGED = /单价|均价|平均|單價|単価|气温|氣溫|温度|気温|湿度|体温|体重|身高|身長|血压|血圧|心率|年龄|年齢|率$|率\(|比例|占比|评分|評分|得分|分数|満足度|满意度|库存|庫存|在庫|\b(?:unit price|rate|ratio|average|avg|mean|score|rating|temperature|temp|humidity|weight|height|pressure|bpm|age|stock|inventory)\b/;
/** A table whose rows are chosen: `made`, its columns as they are written, `at`, the number a row is called by. */
type Chosen = Cells & { rows: readonly number[]; made: ReadonlyMap<number, Typed>; at(r: number): number };
/** What a chart puts together: its names (null: a calc makes them) and their column, the columns of its numbers, and whether by the month or as parts of a whole. */
export type Drawn = { names?: number; called: readonly Value[] | null; values: number[]; month: boolean; pie: boolean };
/** The totals a person's table has itself: of a column, and those of everything there, a row each. */
export type Theirs = { of(c: number, averaged: boolean): "sum" | "avg" | undefined; wholes: Array<{ at: number; n(c: number): string | null }> };
export const isNumber = ({ type }: { type?: unknown }): boolean => type === "number" || type === "money" || type === "percent";
/** (The balances of four accounts add up; those of one along days do not.) */
const averaged = ({ title, type }: Column, along: boolean): boolean => type === "percent" || AVERAGED.test(key(title)) || (along && isState({ title }));
const calledBy = (chart: Drawn): string[] => (chart.called ?? []).map((v) => key(chart.month ? (v || "").slice(0, 7) : v || ""));
/** Whether a name of the chart stands for more than one row. */
const together = (chart: Drawn | null): boolean => chart !== null && (chart.called === null || chart.month || new Set(calledBy(chart)).size < chart.called.length);
/** Settles how each column of `made` is put together, where nobody said it. */
export function totalled(made: Chosen["made"], chart: Drawn | null, theirs: Theirs | null, along: boolean): void {
  const timely = together(chart) && calledBy(chart!).every((n) => n === "" || isTime(n));
  for (const [c, { column }] of made) {
    if (!isNumber(column) || (column.calc ?? "") !== "") continue;
    const drawn = chart?.values.includes(c) === true;
    // (The parts of one whole, each there once, are added whatever they are. Of a balance along days the last one is the month's: chart.ts.)
    if (drawn && chart!.pie && !together(chart) && column.type !== "percent") column.total = "sum";
    else if (drawn && timely && isState({ title: column.title })) delete column.total;
    else column.total ??= theirs?.of(c, averaged(column, along)) ?? (drawn && together(chart) ? (averaged(column, along) ? "avg" : "sum") : undefined);
    if (column.total === undefined) delete column.total;
    if (column.total === "avg" && column.decimals !== undefined) column.decimals = Math.max(2, column.decimals);
  }
}
/**
 * What is told of every figure that comes out of more than one row of a table: a total, a bar or slice of several rows, a running total, an average.
 * `columns`: the table's as they are now, those we work out as well; that rows are put together is read off them and the chart. For the model to
 * judge: nothing told here is acted on. (Which cells had no number is told with their column: `lacks`.) `along`: the rows go along days.
 */
export function figured({ titles, cells, daysOf, rows, made, at }: Chosen, columns: readonly Record<string, unknown>[], chart: Drawn | null, theirs: Theirs | null, along: boolean): Fact[] {
  const read: Fact[] = [];
  const used = new Set(columns.flatMap((c) => titlesIn(calcOf(c)).map(key)));
  const stated = new Map(columns.map((c) => [key(c.title as string), c]));
  const parts = [...made.keys()]
    .filter((c) => cells[c]!.length > 0 && isNumber(made.get(c)!.column) && (chart?.values.includes(c) || stated.get(key(titles[c]!))?.total !== undefined || used.has(key(titles[c]!))))
    .map((c) => ({ c, values: made.get(c)!.values, adds: (stated.get(key(titles[c]!))?.total ?? (averaged(made.get(c)!.column, along) ? "avg" : "sum")) === "sum" }));
  for (const { c, values } of parts.filter((p) => p.adds)) {
    const [whole, sum] = [theirs?.wholes.length === 1 ? theirs.wholes[0]! : null, values.reduce((n, v) => (v ? add(n, parseDecimal(v)!) : n), ZERO)];
    const n = whole?.n(c) ?? null;
    if (n !== null && n !== decimalText(sum)) read.push(`原表第 ${whole!.at} 行的合计，「${cut(titles[c]!)}」写的是 ${said(parseDecimal(n)!)}，一行一行加起来是 ${said(sum)}。`);
    const same = sumsAmong(values).map((i) => rows[i]!);
    const words = same.map((r) => (cells.find((of) => of.length > 0 && isWords(of[r]!)) ?? cells.find((of) => of.length > 0 && !isEmpty(of[r]!)))?.[r]!.text ?? "");
    if (same.length > 0) read.push(`${rowsSaid(same.map(at))}（${quoted(words, FEW)}）的「${cut(titles[c]!)}」正好是上面几行加起来的数；要是合计，写 without 去掉。`);
  }
  if (rows.length < 2 || !(together(chart) || chart?.pie || columns.some((c) => c.total !== undefined || isRunning({ calc: calcOf(c) })))) return read;
  if (together(chart)) read.push("名字相同的行合在一起了。");
  read.push(...receipt({ titles, cells, names: chart?.names, dayIn: (c, r) => daysOf(c).of(cells[c]![r]!), rows, at, parts }));
  for (const [how, done, other] of [["sum", "加起来的；要平均", "avg"], ["avg", "算的平均；要加起来", "sum"]] as const) {
    const of = together(chart) ? parts.filter(({ c }) => chart!.values.includes(c) && stated.get(key(titles[c]!))?.total === how) : [];
    if (of.length > 0) read.push(`${quoted(of.map(({ c }) => titles[c]!))}是${done}，就在 sheets 的 columns 里写这一列的 total: "${other}"。`);
  }
  return read;
}
