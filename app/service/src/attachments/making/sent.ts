import { isRecord } from "../../record.ts";
import { CHART_SHAPE } from "./chart.ts";
import { add, decimalText, exactScale, parseDecimal, ZERO, type Rat } from "./decimal.ts";
import { amountOf, cellAt, commaDecimals, dayFirstOf, dayOf, gridsOf, isEmpty, isMonthName, readsTwoWays, sameUnit, wordsOfCell, type Amount, type Day, type DayWays, type Grid, type SentCell, type SentFile, type SentRow } from "./sent-cells.ts";
import { cellText, columnLetters, DECIMALS_MAX, key, languageOf, said, sheetName, shortenCell, totalWord, type Column } from "./table.ts";

/**
 * A table out of a file somebody sent (design 2026-12-24, docs/design/2026-12-24-own-chart.md): `send_file`'s `from` names their workbook or
 * delimited text, the model names columns by the words in its header, and what comes out is what the model would have had to type: typed
 * columns and rows, for the same check, the same arithmetic and the same writer as any table made here (table.ts, chart.ts, xlsx.ts).
 *
 * The header is the row that holds every word named; nothing is guessed about where it stands. From it down: rows with nothing in the
 * table's columns, a section's title, a note and the file's own totals are no data; a merged name is every row's; a second header ends the
 * table. Everything that was a choice, and everything that could not be read, is one plain fact in `read`, by counts and row numbers, for
 * the model to tell the person where it matters. No value is ever guessed: what says no number is empty.
 *
 * Pure: no database, no clock, no I/O. Runs in the making worker. Erasable TypeScript only.
 */

/** The most cells of theirs that are written again into a new file. Above it the file holds what the picture is made of, and no more. */
export const SENT_CELLS_MAX = 50_000;
/** The most titles, sheets and rows one fact names. */
const NAMED_MAX = 20;
const FEW = 5;

/** A table as the model would have written it: `checkTable`'s input. */
export interface SheetInput {
  name: string;
  columns: Array<Column | Record<string, unknown>>;
  rows: Array<Array<string | null>>;
}
export type SentOutcome =
  /**
   * `sheets`: one for each asked for (what the model wrote whole is among them as it wrote it). `chart`: what to draw, by the titles as they
   * stand in the file, and of which of the sheets. `large`: that sheet has only the columns it is drawn from.
   */
  | { ok: true; sheets: unknown[]; chart: { asked: Record<string, unknown>; of: number } | null; large: boolean; read: string[] }
  | { ok: false; why: string };

// What the model is told: facts, never a sentence to repeat.
const NOTHING_IN_IT = "这个文件里没有找到表格。";
const NOT_READ = "这个文件的内容读不成表格。";
const tooLarge = (rows: number, columns: number): string => `这张表有 ${rows} 行 ${columns} 列，太大了，整张表没法重新写进一个新文件；能做的是从里面画图（写 chart）。`;

const cut = (s: string): string => shortenCell(s.replace(/\s+/g, " ").trim(), 20);
const quoted = (texts: readonly string[]): string => texts.map((t) => `「${cut(t)}」`).join("");
const rowsSaid = (ats: readonly number[]): string => `第 ${ats.slice(0, FEW).join("、")}${ats.length > FEW ? ` 等 ${ats.length}` : ""} 行`;

// --- what is asked for -----------------------------------------------------------------------------------------------------------

/** What a column is asked for as: a chart's names or its numbers, or by what a column laid over the table says of itself. */
type Role = "names" | "number" | "day" | "words" | "calc" | "any";
interface Wanted {
  title: string;
  role: Role;
}
interface ChartWords {
  labels: string;
  values: string[];
  month: boolean;
  pie: boolean;
  asked: Record<string, unknown>;
}
/** A sheet the model asked for without writing its rows. */
interface Over {
  name: string;
  columns: Array<Record<string, unknown>>;
}

const word = (v: unknown, clean: (text: string) => string): string => (typeof v === "string" ? cellText(clean(v)).trim() : "");
function chartWords(asked: unknown, clean: (text: string) => string): ChartWords | null {
  if (!isRecord(asked)) return null;
  const labels = word(asked.labels, clean);
  const values = (Array.isArray(asked.values) ? asked.values : [asked.values]).map((v) => word(v, clean));
  return labels === "" || values.length === 0 || values.includes("") ? null : { labels, values, month: asked.by === "month", pie: asked.kind === "pie", asked };
}
/** Whether an entry of `sheets` leaves its rows to the file `from` names. */
export const withoutRows = (item: unknown): boolean => isRecord(item) && !Array.isArray(item.rows);
const overOf = (item: Record<string, unknown>, clean: (text: string) => string): Over => ({
  name: word(item.name, clean),
  columns: (Array.isArray(item.columns) ? item.columns : []).filter(isRecord).map((c) => ({ ...c, title: word(c.title, clean) })),
});
const calcOf = (column: Record<string, unknown>): string => (typeof column.calc === "string" ? column.calc.trim() : "");
const titlesIn = (calc: string): string[] => [...calc.matchAll(/[[［]([^\]］]*)[\]］]/g)].map((m) => m[1]!.trim());

/** Every word that has to stand in the header for `over` and `chart`, each once: a column worked out by `calc` needs those it is worked out from. */
function wantedOf(over: Over, chart: ChartWords | null, clean: (text: string) => string): Wanted[] {
  const out = new Map<string, Wanted>();
  const put = (title: string, role: Role) => {
    const before = out.get(key(title));
    if (before === undefined || before.role === "any" || (before.role === "calc" && role !== "any")) out.set(key(title), { title, role });
  };
  const worked = new Set(over.columns.filter((c) => calcOf(c) !== "").map((c) => key(c.title as string)));
  if (chart !== null) {
    if (!worked.has(key(chart.labels))) put(chart.labels, "names");
    for (const v of chart.values) if (!worked.has(key(v))) put(v, "number");
  }
  for (const c of over.columns) {
    if (calcOf(c) !== "") for (const t of titlesIn(clean(calcOf(c)))) if (!worked.has(key(t))) put(t, "calc");
    if (calcOf(c) === "" && c.title !== "") put(c.title as string, c.type === "number" || c.type === "money" || c.type === "percent" ? "number" : c.type === "date" ? "day" : "words");
  }
  return [...out.values()];
}

// --- the header --------------------------------------------------------------------------------------------------------------------

/** A title without what a person leaves out when they name it: its unit in brackets, its spaces, a colon. */
const loose = (s: string): string => {
  const k = key(s);
  const bare = k.replace(/\([^)]*\)|\[[^\]]*\]|【[^】]*】|〔[^〕]*〕/g, "").replace(/[\s:*]/g, "");
  return bare === "" ? k.replace(/\s/g, "") : bare;
};
const filled = (row: SentRow): number => row.cells.reduce((n, c) => n + (isEmpty(c) ? 0 : 1), 0);

interface Header {
  /** Its row among the sheet's rows, and in the file. */
  index: number;
  at: number;
  /** Each column's title, no two the same; "" for a column without one. */
  titles: string[];
  /** Each title as it stands in its own cell, and with the one above it. */
  own: string[];
  long: string[];
}

/**
 * Row `index` as a header. A cell with nothing in it has the title above it (「日期」 beside 「一月」 over 「收入」「支出」); a title that
 * stands there twice is told apart by the one above it to its left (「一月 收入」), else by a number.
 */
function headerAt(grid: Grid, index: number, clean: (text: string) => string): Header {
  const row = grid.row(index);
  const before = index > 0 ? grid.row(index - 1) : null;
  const above = before !== null && before.at === row.at - 1 && filled(before) >= 2 ? before : null;
  const text = (r: SentRow, c: number): string => cellText(clean(cellAt(r, c).text)).replace(/\s+/g, " ").trim();
  const own = Array.from({ length: Math.max(row.cells.length, above?.cells.length ?? 0) }, (_, c) => text(row, c) || (above === null ? "" : text(above, c)));
  let over = "";
  const long = own.map((t, c) => {
    if (above !== null) over = text(above, c) || over;
    return t === "" || over === "" || over === t ? t : `${over} ${t}`;
  });
  const count = new Map<string, number>();
  for (const t of own) if (t !== "") count.set(key(t), (count.get(key(t)) ?? 0) + 1);
  const taken = new Set<string>();
  const titles = own.map((t, c) => {
    if (t === "") return "";
    const base = count.get(key(t))! > 1 ? long[c]! : t;
    let title = base;
    for (let n = 2; taken.has(key(title)); n++) title = `${base} (${n})`;
    taken.add(key(title));
    return title;
  });
  return { index, at: row.at, titles, own, long };
}

/** The columns of `header` a word names: by the title itself (0), by it without its unit or with the one above it (1), or by a title there is twice (2). */
function columnsFor(header: Header, title: string): { level: number; columns: number[] } | null {
  const [k, l] = [key(title), loose(title)];
  const by = (test: (c: number) => boolean): number[] => header.titles.flatMap((t, c) => (t !== "" && test(c) ? [c] : []));
  for (const [level, test] of [(c: number) => key(header.titles[c]!) === k, (c: number) => loose(header.titles[c]!) === l || loose(header.long[c]!) === l, (c: number) => loose(header.own[c]!) === l].entries()) {
    const columns = by(test);
    if (columns.length > 0) return { level, columns };
  }
  return null;
}

/** The table found: whose sheet, its header, and the column of each word wanted. */
interface Found {
  grid: Grid;
  header: Header;
  level: number;
  at: Map<Wanted, number>;
  /** The rows start here though no row is a header: its columns are A, B, C. */
  headless?: true;
}

/** A name for a column nobody gave a title: its letter. */
const LETTER = /^([a-z]{1,2})\s*(?:列|column|col)?$/;
const letterIndex = (title: string): number | null => {
  const letters = LETTER.exec(key(title))?.[1];
  return letters === undefined ? null : [...letters].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 96, 0) - 1;
};

/** The best header of `grid` for `wanted`: every word in one row, by the nearest reading, and the first such row. */
function headerFor(grid: Grid, wanted: readonly Wanted[], clean: (text: string) => string): Found | null {
  const bare = wanted.map((w) => loose(w.title));
  // (A row is looked at only when one of its cells ends a word that is wanted: a sheet may have 200,000 of them.)
  const near = (cell: SentCell): boolean => {
    if (cell.raw !== undefined || cell.text === "" || cell.text.length > 100) return false;
    const l = loose(cell.text);
    return l !== "" && bare.some((b) => b.endsWith(l));
  };
  let best: Found | null = null;
  for (let i = 0; i < grid.size && best?.level !== 0; i++) {
    if (!grid.row(i).cells.some(near)) continue;
    const header = headerAt(grid, i, clean);
    const at = new Map<Wanted, number>();
    let level = 0;
    for (const w of wanted) {
      const hit = columnsFor(header, w.title);
      if (hit !== null) {
        level = Math.max(level, hit.level);
        at.set(w, hit.columns[0]!);
      }
    }
    const missing = wanted.filter((w) => !at.has(w));
    if (missing.length === 1 && missing[0]!.role === "names" && at.size > 0) {
      // The names' column often has no title of its own, left of the numbers.
      let c = Math.min(...at.values()) - 1;
      while (c > 0 && header.titles[c] !== "") c--;
      if (c < 0 || header.titles[c] !== "") continue;
      at.set(missing[0]!, c);
      level = 3;
    } else if (missing.length > 0) continue;
    if (best === null || level < best.level) best = { grid, header, level, at };
  }
  return best;
}

const isWords = (cell: SentCell): boolean => !isEmpty(cell) && cell.raw === undefined && amountOf(cell) === null && dayOf(cell) === null;
/**
 * What row `i`, right below `header`, is where it is no data: words alone, and none under the first title. They are the titles below its
 * titles where one of them has none right above it (it stands under one that spans several columns), else its units.
 */
function belowHeader(grid: Grid, header: Header, i: number): "titles" | "units" | null {
  const row = grid.row(i);
  const there = row.cells.flatMap((cell, c) => (isEmpty(cell) ? [] : [{ cell, c }]));
  const words = there.length > 0 && there.every(({ cell }) => isWords(cell) || isMonthName(cell.text)) && isEmpty(cellAt(row, header.titles.findIndex((t) => t !== "")));
  if (row.at !== header.at + 1 || !words) return null;
  return there.some(({ c }) => (header.own[c] ?? "") === "") ? "titles" : "units";
}
const isYear = (cell: SentCell): boolean => /^(?:19|20)\d{2}\s*年?度?$/.test(cell.text.trim());
/** The header by its looks, where no word says it: the first row of words alone above something else. Only to say what titles there are. */
function headerByLooks(grid: Grid, clean: (text: string) => string): Header | null {
  for (let i = 0; i < Math.min(grid.size - 1, 50); i++) {
    const row = grid.row(i);
    const there = row.cells.filter((c) => !isEmpty(c));
    if (there.length >= 2 && there.some(isWords) && there.every((c) => isWords(c) || isYear(c))) return headerAt(grid, i, clean);
  }
  return null;
}
/** A sheet read without a header, from its first row of two cells or more (or its first): its titles are the letters of its columns. */
function lettered(grid: Grid): Header {
  let index = 0;
  while (index < grid.size - 1 && filled(grid.row(index)) < 2) index++;
  if (index === grid.size - 1) index = 0;
  const row = grid.row(index);
  const titles = Array.from({ length: Math.max(row.cells.length, index + 1 < grid.size ? grid.row(index + 1).cells.length : 0) }, (_, c) => columnLetters(c));
  return { index: index - 1, at: row.at - 1, titles, own: titles, long: titles };
}
const byLetters = (grid: Grid, wanted: readonly Wanted[], clean: (text: string) => string): Found => {
  const looks = headerByLooks(grid, clean);
  const header = looks ?? lettered(grid);
  // (A column asked for by its letter that has no title keeps the letter.)
  const at = new Map(wanted.map((w) => [w, letterIndex(w.title)!]));
  for (const c of at.values()) if ((header.titles[c] ?? "") === "") header.titles[c] = columnLetters(c);
  return { grid, header, level: 0, at, ...(looks === null ? { headless: true as const } : {}) };
};

/** What titles there are, sheet by sheet. */
const titlesSaid = (grids: readonly Grid[], clean: (text: string) => string): string =>
  grids
    .slice(0, FEW)
    .map((g) => {
      const titles = (headerByLooks(g, clean)?.titles ?? []).filter((t) => t !== "");
      const listed = titles.length === 0 ? "没有列名，可以写 A、B、C 这样的列号" : titles.slice(0, NAMED_MAX).map(cut).join("、") + (titles.length > NAMED_MAX ? " 等" : "");
      return grids.length > 1 ? `「${cut(g.name)}」表 ${listed}` : listed;
    })
    .join("；");

/** The table that has every word of `wanted`, in the sheet called `name` where there is one; or why there is none. */
function find(grids: readonly Grid[], name: string, wanted: readonly Wanted[], clean: (text: string) => string): { found: Found; others: string[] } | { why: string } {
  const named = grids.filter((g) => key(g.name) === key(name));
  const among = name !== "" && named.length > 0 ? named : grids;
  const found = wanted.length === 0 ? [] : among.map((g) => headerFor(g, wanted, clean)).filter((f) => f !== null);
  if (found.length === 0) {
    // No word to look for, or columns called by their letters: the first sheet that looks like a table.
    const grid = among.find((g) => headerByLooks(g, clean) !== null) ?? among[0]!;
    const width = Array.from({ length: Math.min(grid.size, 50) }, (_, i) => grid.row(i).cells.length).reduce((a, b) => Math.max(a, b), 0);
    if (wanted.every((w) => (letterIndex(w.title) ?? width) < width)) return { found: byLetters(grid, wanted, clean), others: [] };
    const there = new Set(among.flatMap((g) => wanted.filter((w) => headerFor(g, [w], clean) !== null)));
    const missing = wanted.filter((w) => !there.has(w));
    const what = missing.length > 0 ? `文件里没有对上${quoted(missing.map((w) => w.title))}这${missing.length > 1 ? "几" : "一"}列` : `${quoted(wanted.map((w) => w.title))}在文件里不在同一张表的列名里`;
    return { why: `${what}。文件里有的列：${titlesSaid(among, clean)}。用文件里的列名再发一次。` };
  }
  const level = Math.min(...found.map((f) => f.level));
  const best = found.filter((f) => f.level === level);
  return { found: best[0]!, others: best.slice(1).map((f) => f.grid.name) };
}

// --- the rows ----------------------------------------------------------------------------------------------------------------------

/** A label without its brackets, its colon and its case. */
const bareLabel = (text: string): string => key(text).replace(/\([^)]*\)|（[^）]*）/g, "").replace(/[:：*\s]+$/g, "").trim();
/** Whether a cell's words name a row that adds up others: a word for it alone, at the end (「九月合计」) or at the front (「合计金额」, Total sales). */
export function namesTotal(text: string): boolean {
  const s = bareLabel(text);
  return (
    /(?:合计|总计|小计|共计|总共|一共|合共|总额|總共|總額|総額|总和|合計|総計|總計|小計|總和|累计|累計)$/.test(s) ||
    /^(?:合计|总计|共计|总和|合計|総計|總計|總和)(?:总|總)?(?:金额|金額|数量|數量|费用|費用|支出|收入|成本|人数|件数|数|额|額|值|元|円)$/.test(s) ||
    /^(?:计|計|共|平均|平均值|平均数|平均値|均值|average|avg\.?|mean|sum)$/.test(s) ||
    /^(?:grand |sub[- ]?)?totals?(?: (?:sales|amount|expenses?|costs?|revenue|spent|spending|income|due|paid|\d{4}))?$/.test(s) ||
    /(?<![\p{L}\p{N}])(?:sub)?totals?$/u.test(s)
  );
}
/** One that adds up everything above it. */
const namesWhole = (text: string): boolean => !/小计|小計|subtotal|sub[- ]total|平均|均值|average|avg|mean/.test(bareLabel(text));
/** A last row by one of these names is a total only when it is one: 「全年」 12000 under twelve months, 「结余」 under what came in and went out. */
const WHOLE = /^(?:全年|全年度|年度|全体|全體|全部|整体|整體|总体|全期|通期|年間|全社|(?:净|淨|純)?(?:利润|利潤|利益)|结余|結餘|余额|餘額|净额|淨額|差额|差額|差引(?:残高|額)?|残高|収支|overall|all|whole year|full year|ytd|year|(?:net )?(?:balance|profit|income|total)|net)$/;
/** What is under a row by one of these names, and has no number, is no data any more. */
const EVERYTHING = /^(?:合计|总计|共计|总共|合計|総計|總計|共計|総合計|(?:grand )?total)$/;
const NOTE = /^(?:注|备注|備註|備考|说明|說明|※|\*|note|remark|source|来源|出典|制表|单位)/i;

interface Rows {
  /** The rows of data, by their place among the sheet's rows, and by their number in the file. */
  index: number[];
  at: number[];
  /** The file's own totals, by their words. */
  totals: number[];
  /** Rows whose words may name a total (`totalWord`): only when they add up. */
  maybe: Set<number>;
  notes: Array<{ at: number; text: string }>;
  /** Where rows go on below an empty one. */
  gaps: number[];
  /** The row the table ends before; the sheet's end otherwise. */
  end: number;
}

/** Which rows a merge of the columns `[lo, hi]` reaches from above: they have more in them than their own cells. */
function coveredRows(grid: Grid, lo: number, hi: number): (at: number) => boolean {
  const spans: Array<{ from: number; to: number }> = [];
  for (const m of grid.merges.filter((x) => x.column >= lo && x.column <= hi).sort((a, b) => a.top - b.top)) {
    const last = spans.at(-1);
    if (last !== undefined && m.top <= last.to) last.to = Math.max(last.to, m.bottom);
    else spans.push({ from: m.top + 1, to: m.bottom });
  }
  const starts = spans.map((s) => s.from);
  return (at) => (spans[lowest(starts, at + 1) - 1]?.to ?? 0) >= at;
}

/**
 * The rows of the table under `header` in the columns `[lo, hi]`; `names`: the column whose cells name them. A row whose formulas add up
 * others is a total by that alone; a table of nothing but such rows (quarters, each the sum of its months above) is a table (`formulas`).
 */
function rowsUnder(grid: Grid, header: Header, headless: boolean, lo: number, hi: number, numbers: ReadonlySet<number>, names: number | null, formulas = true): Rows {
  const out: Rows = { index: [], at: [], totals: [], maybe: new Set(), notes: [], gaps: [], end: grid.size };
  const covered = coveredRows(grid, lo, hi);
  let [gap, last, daily, over] = [false, header.at, true, false];
  for (let i = header.index + 1; i < grid.size; i++) {
    const row = grid.row(i);
    const inside: Array<{ cell: SentCell; c: number }> = [];
    for (let c = lo; c <= Math.min(hi, row.cells.length - 1); c++) if (!isEmpty(row.cells[c]!)) inside.push({ cell: row.cells[c]!, c });
    if (inside.length === 0) {
      gap = true;
      continue;
    }
    // (Between two rows a hidden one is no empty one.)
    if (row.at > last + 1 && grid.hidden.rows === 0) gap = true;
    last = row.at;
    // The same header once more, where a page begins.
    if (!headless && inside.length > 1 && inside.every(({ cell, c }) => key(cell.text) === key(header.own[c] ?? ""))) {
      gap = false;
      continue;
    }
    // (What names a row stands first in it, or in the names' column, or in its place: 「三人合计」 among the remarks names nothing.)
    const naming = (c: number): boolean => c === inside[0]!.c || c === names || (names !== null && isEmpty(cellAt(row, names)));
    const labels = inside.filter(({ cell, c }) => !numbers.has(c) && cell.raw === undefined && cell.text.length <= 40 && naming(c));
    const total = labels.some(({ cell }) => namesTotal(cell.text)) || (formulas && inside.some(({ cell }) => cell.adds !== undefined));
    if (gap && out.index.length > 0 && !total) {
      // A row of words alone after an empty one begins the next table; so does a row that is named otherwise than all above it are.
      const words = inside.filter(({ cell }) => isWords(cell));
      if (words.length === inside.length && words.length >= 2) return { ...out, end: i };
      if (names !== null && daily && inside.length > 1 && dayOf(cellAt(row, names), { digits: true }) === null && !isEmpty(cellAt(row, names))) return { ...out, end: i };
    }
    if (total) {
      over ||= labels.some(({ cell }) => EVERYTHING.test(bareLabel(cell.text)));
      out.totals.push(i);
      continue;
    }
    const [only] = inside;
    // (One name alone among three columns or more heads the rows below it, for a picture; a table keeps it. After an empty row it is a note.)
    const alone = inside.length === 1 && hi > lo && !numbers.has(only!.c) && !covered(row.at) && isWords(only!.cell) && ((names !== null && hi - lo > 1) || gap || NOTE.test(only!.cell.text.trim()));
    const beyond = (gap || over || NOTE.test(only!.cell.text.trim())) && out.index.length > 0 && numbers.size > 0 && !inside.some(({ cell, c }) => numbers.has(c) && holdsAmount(cell));
    if (alone || beyond) {
      out.notes.push({ at: row.at, text: only!.cell.text });
      continue;
    }
    if (gap && out.index.length > 0) out.gaps.push(row.at);
    gap = false;
    if (daily && names !== null && !isEmpty(cellAt(row, names))) daily = dayOf(cellAt(row, names), { digits: true }) !== null;
    if (labels.some(({ cell }) => totalWord(cell.text))) out.maybe.add(i);
    out.index.push(i);
    out.at.push(row.at);
  }
  return formulas && out.index.length === 0 && out.totals.length > 0 ? rowsUnder(grid, header, headless, lo, hi, numbers, names, false) : out;
}

// --- the columns -------------------------------------------------------------------------------------------------------------------

interface Taken {
  title: string;
  role: Role;
  cells: SentCell[];
}
/** How the table writes its numbers and days, by itself. */
interface Ways {
  comma: boolean | undefined;
  days: DayWays;
  semicolons: boolean;
}
type Typed = { column: Column; values: Array<string | null> };

const ratOf = (a: Amount): Rat => parseDecimal(a.n)!;
const optionsOf = (cells: readonly SentCell[], ways: Ways, asked: boolean) => ({ comma: commaDecimals(cells) ?? ways.comma ?? ways.semicolons, asked });
const dayWaysOf = (cells: readonly SentCell[], ways: Ways, digits: boolean): DayWays => ({ ...ways.days, dayFirst: dayFirstOf(cells) ?? ways.days.dayFirst, digits });

const most = <T>(items: Iterable<T>): T | undefined => {
  const count = new Map<T, number>();
  for (const x of items) count.set(x, (count.get(x) ?? 0) + 1);
  return [...count].reduce<[T, number] | undefined>((a, b) => (a === undefined || b[1] > a[1] ? b : a), undefined)?.[0];
};

/** A column of words, each cell as it shows. */
const words = ({ title, cells }: Taken): Typed => ({ column: { title, type: "text" }, values: cells.map((c) => (isEmpty(c) ? null : wordsOfCell(c))) });

/**
 * A column as numbers: what a cell says, exactly; of two forms or two units the commoner, for a percent is never added to a number nor a
 * dollar to a yen. Null when not one cell says a number. `not`: the cells that say something else, by their place.
 */
function numbersOf({ title, cells }: Taken, ways: Ways, asked: boolean): { typed: Typed; not: number[]; lost: number[]; apart: string[] } | null {
  const how = optionsOf(cells, ways, asked);
  const amounts = cells.map((c) => (isEmpty(c) ? "empty" : amountOf(c, how)));
  const there = amounts.filter((a): a is Amount => a !== null && a !== "empty");
  if (there.length === 0) return null;
  const percent = most(there.map((a) => a.form === "percent"))!;
  const units = there.flatMap((a) => (a.unit === undefined ? [] : [a.unit]));
  const unit = most(units);
  const [not, lost]: [number[], number[]] = [[], []];
  const values = amounts.map((a, r) => {
    if (a !== null && a !== "empty" && (a.form === "percent") === percent && (a.unit === undefined || sameUnit(a.unit, unit!))) return a;
    if (a !== "empty") (cells[r]!.lost ? lost : not).push(r);
    return null;
  });
  const kept = values.filter((a) => a !== null);
  const places = Math.min(DECIMALS_MAX, Math.max(...[...new Set(kept.map((a) => a.places))]));
  // What the file holds beyond what it shows is kept; and what it shows with the same decimals everywhere is shown so here.
  const fixed = kept.some((a) => exactScale(ratOf(a))! > places) || (places > 0 && kept.every((a) => a.places === places));
  return {
    typed: {
      column: { title, type: percent ? "percent" : kept.some((a) => a.form === "money") ? "money" : "number", ...(unit === undefined || percent || /[\d"'\\[\]()（）]/.test(unit) ? {} : { unit }), ...(fixed ? { decimals: places } : {}) },
      values: values.map((a) => a?.n ?? null),
    },
    not,
    lost,
    apart: [...new Set(units)].filter((u) => !sameUnit(u, unit!)),
  };
}
/** A column as days; null when not one cell says one. */
function daysOf({ title, cells }: Taken, ways: Ways, digits: boolean): { typed: Typed; days: Array<Day | null>; not: number[] } | null {
  const how = dayWaysOf(cells, ways, digits);
  const days = cells.map((c) => (isEmpty(c) ? null : dayOf(c, how)));
  if (!days.some((d) => d?.day)) return null;
  return { typed: { column: { title, type: "date" }, values: days.map((d) => d?.day ?? null) }, days, not: cells.flatMap((c, r) => (isEmpty(c) || days[r]?.day ? [] : [r])) };
}

/** A column nobody asked about: numbers or days when every cell is one, else its words as they show. */
function asItIs(taken: Taken, ways: Ways): Typed {
  const there = taken.cells.filter((c) => !isEmpty(c));
  if (there.length === 0) return words(taken);
  const days = daysOf(taken, ways, false);
  if (days !== null && days.not.length === 0 && !days.days.some((d) => d?.timed)) return days.typed;
  const how = optionsOf(taken.cells, ways, false);
  if (days !== null || there.some((c) => amountOf(c, how) === null || amountOf(c, how) === "empty")) return words(taken);
  const numbers = numbersOf(taken, ways, false);
  return numbers === null || numbers.not.length > 0 ? words(taken) : numbers.typed;
}

/** What is not added when rows are put together, by its title: a unit price, a rate, a temperature is averaged; a balance or a rank is neither. */
const AVERAGED = /单价|均价|平均|單價|単価|气温|氣溫|温度|気温|湿度|体温|体重|身高|身長|血压|血圧|心率|年龄|年齢|率$|率\(|比例|占比|评分|評分|得分|分数|満足度|满意度|\b(?:unit price|rate|ratio|average|avg|mean|score|rating|temperature|temp|humidity|weight|height|pressure|bpm|age)\b/;
const NEITHER = /余额|餘額|结余|結餘|残高|繰越|累计|累計|排名|名次|順位|序号|编号|番号|库存|庫存|在庫|\b(?:balance|rank|ranking|cumulative|running total|stock|inventory|id)\b|^(?:no\.?|number|#)$/;
export const addable = (title: string): "sum" | "avg" | null => (NEITHER.test(key(title)) ? null : AVERAGED.test(key(title)) ? "avg" : "sum");

/** One sheet taken out of the file as `over` and `chart` want it. */
function take(found: Found, wanted: readonly Wanted[], over: Over, chart: ChartWords | null, clean: (text: string) => string): { sheet: SheetInput; chart: Record<string, unknown> | null; large: boolean; read: string[] } | { why: string } {
  const { grid, header: first, at: asked } = found;
  const read: string[] = [];
  // A title merged over several rows is a title down to its last: the header is the lowest of them.
  let header = first;
  if (!found.headless) {
    const columns = new Set(asked.values());
    const under = grid.merges.reduce((n, m) => (m.top <= first.at && columns.has(m.column) ? Math.max(n, m.bottom) : n), header.at);
    for (let i = header.index + 1; i < grid.size; i++) {
      const below = grid.row(i).at <= under ? "titles" : belowHeader(grid, header, i);
      if (below === null) break;
      header = below === "titles" ? headerAt(grid, i, clean) : { ...header, index: i, at: grid.row(i).at };
    }
    // (Its words are looked for again. One that stands over several columns names none of them.)
    if (header.titles !== first.titles) {
      for (const w of wanted) {
        const c = asked.get(w)!;
        const now = columnsFor(header, w.title)?.columns[0];
        const parts = header.titles.filter((t, k) => t !== "" && k >= c && header.long[k]!.startsWith(`${first.own[c]} `));
        if (now === undefined && parts.length > 0) return { why: `「${cut(w.title)}」下面还分了几列：${parts.slice(0, NAMED_MAX).map(cut).join("、")}。用这些列名再发一次。` };
        asked.set(w, now ?? c);
      }
    }
  }
  const titled = (c: number): boolean => (header.titles[c] ?? "") !== "";
  const roles = new Map<number, Role>();
  for (const [w, c] of asked) if (!roles.has(c) || roles.get(c) === "any") roles.set(c, w.role);
  const names = chart === null ? undefined : [...asked].find(([w]) => w.role === "names")?.[1];
  const numbers = new Set([...roles].flatMap(([c, role]) => (role === "number" ? [c] : [])));

  // Its columns: from those named out to the first without a title or anything in it.
  let [lo, hi] = [Math.min(...(asked.size > 0 ? asked.values() : [header.titles.findIndex((t) => t !== "")])), Math.max(...(asked.size > 0 ? asked.values() : [header.titles.findIndex((t) => t !== "")]))];
  while (lo > 0 && titled(lo - 1)) lo--;
  while (titled(hi + 1)) hi++;
  const rows = rowsUnder(grid, header, found.headless === true, lo, hi, numbers, names ?? null);
  const holds = (c: number): boolean => rows.index.some((i) => !isEmpty(cellAt(grid.row(i), c)));
  while (lo > 0 && (titled(lo - 1) || holds(lo - 1))) lo--;
  while (titled(hi + 1) || holds(hi + 1)) hi++;
  if (rows.index.length === 0) return { why: `文件里「${cut(header.titles.find((t) => t !== "") ?? "")}」这些列名下面没有数据。` };

  let columns = Array.from({ length: hi - lo + 1 }, (_, i) => lo + i).filter((c) => titled(c) || roles.has(c) || holds(c));
  const large = rows.index.length * columns.length > SENT_CELLS_MAX;
  if (large && chart === null) return { why: tooLarge(rows.index.length, columns.length) };
  if (large) columns = columns.filter((c) => roles.has(c));

  const titleOf = (c: number): string => (titled(c) ? header.titles[c]! : columnLetters(c));
  const taken = new Map<number, Taken>(columns.map((c) => [c, { title: titleOf(c), role: roles.get(c) ?? "any", cells: [] }]));
  for (const i of rows.index) {
    const row = grid.row(i);
    for (const [c, t] of taken) t.cells.push(cellAt(row, c));
  }
  const all = [...taken.values()].flatMap((t) => (large ? t.cells.slice(0, 2000) : t.cells));
  const english = languageOf([grid.name, ...header.titles]) === "en";
  const comma = commaDecimals(all);
  const ways: Ways = { comma, semicolons: grid.semicolons, days: { dayFirst: dayFirstOf(all) ?? (comma ?? grid.semicolons), yearFirst: !english } };

  // The file's own totals: by their words already; and those only their numbers tell, the last row without a name or called 「全年」.
  const dropped = [...rows.totals];
  const summing = [...taken.values()].filter((t) => (t.role === "number" || t.role === "calc" || t.role === "any") && addable(t.title) === "sum");
  const isSum = (r: number): boolean => {
    let compared = 0;
    for (const t of summing) {
      const how = optionsOf(t.cells, ways, t.role !== "any");
      const own = amountOf(t.cells[r]!, how);
      if (own === null || own === "empty" || own.form === "percent") continue;
      let sum = ZERO;
      for (let k = 0; k < r; k++) {
        const a = amountOf(t.cells[k]!, how);
        if (a !== null && a !== "empty") sum = add(sum, ratOf(a));
      }
      if (decimalText(sum) !== own.n) return false;
      compared++;
    }
    return compared > 0;
  };
  const drop = (r: number): void => {
    dropped.push(rows.index[r]!);
    rows.index.splice(r, 1);
    rows.at.splice(r, 1);
    for (const t of taken.values()) t.cells.splice(r, 1);
  };
  for (const i of [...rows.maybe].slice(0, NAMED_MAX)) {
    const r = rows.index.indexOf(i);
    if (r > 1 && isSum(r)) drop(r);
  }
  const end = rows.index.length - 1;
  if (end > 1) {
    const row = grid.row(rows.index[end]!);
    const label = row.cells.slice(lo, hi + 1).filter((c) => !isEmpty(c) && c.raw === undefined && isWords(c));
    // (So is a word at the end of a column of days, whatever it is.)
    const undated = (): boolean => names !== undefined && !isEmpty(cellAt(row, names)) && dayOf(cellAt(row, names), { ...ways.days, digits: true }) === null && taken.get(names)!.cells.slice(0, end).every((c) => isEmpty(c) || dayOf(c, { ...ways.days, digits: true }) !== null);
    const known = label.length === 0 ? names === undefined || isEmpty(cellAt(row, names)) : label.length === 1 && (WHOLE.test(bareLabel(label[0]!.text)) || undated());
    // (By no name we know, under three rows or more: the likelier reading, and it is said.)
    const likely = !known && label.length === 1 && end >= 3;
    if (!coveredRows(grid, lo, hi)(row.at) && (known || likely) && isSum(end)) {
      if (likely) read.push(`最后一行「${cut(label[0]!.text)}」正好是上面各行加起来的数，当成了合计。`);
      drop(end);
    }
  }
  dropped.sort((a, b) => a - b);

  // A merged name is every row's it stands beside. A merged number is the first row's, or it would count several times.
  for (const m of grid.merges) {
    const t = taken.get(m.column);
    if (t === undefined || m.top <= header.at) continue;
    const from = rowAt(grid, m.top);
    const value = from === null ? null : cellAt(from, m.column);
    if (value === null || isEmpty(value) || (t.role !== "names" && !isWords(value) && dayOf(value) === null)) continue;
    for (let r = lowest(rows.at, m.top + 1); r < rows.at.length && rows.at[r]! <= m.bottom; r++) if (isEmpty(t.cells[r]!)) t.cells[r] = value;
  }
  // So is one written once, over the rows it is for: a day always, a name where a quarter of them or more have none.
  if (names !== undefined) {
    const t = taken.get(names)!;
    const bare = t.cells.flatMap((c, r) => (isEmpty(c) ? [r] : []));
    const there = t.cells.filter((c) => !isEmpty(c));
    const daily = there.length > 0 && there.every((c) => dayOf(c, { ...ways.days, digits: true }) !== null);
    if (bare.length > 0 && !isEmpty(t.cells[0]!) && (daily || bare.length * 4 >= t.cells.length)) {
      for (const r of bare) t.cells[r] = t.cells[r - 1]!;
      read.push(`「${cut(t.title)}」有 ${bare.length} 行是空的（${rowsSaid(bare.map((r) => rows.at[r]!))}），算作和上面一行相同。`);
    }
  }

  // Each column by what it is asked for as.
  const made = new Map<number, Typed>();
  const unread = (t: Taken, not: readonly number[], what: string) => {
    if (not.length > 0) read.push(`「${cut(t.title)}」有 ${not.length} 格不是${what}（${rowsSaid(not.map((r) => rows.at[r]!))}，如${quoted([t.cells[not[0]!]!.text])}），没有算进去。`);
  };
  let by = chart?.month === true;
  let label = names === undefined ? "" : taken.get(names)!.title;
  let months: Typed | null = null;
  for (const [c, t] of taken) {
    const days = t.role === "names" || t.role === "day" || t.role === "calc" ? daysOf(t, ways, t.role !== "calc") : null;
    const there = t.cells.reduce((n, cell) => n + (isEmpty(cell) ? 0 : 1), 0);
    if (days !== null && (t.role === "day" || days.not.length === 0 || (t.role === "names" && by && days.not.length * 2 <= there))) {
      made.set(c, days.typed);
      unread(t, days.not, "日期");
      if (days.days.some((d) => d?.timed)) read.push(`「${cut(t.title)}」只留了日期，没有留时刻。`);
      if (days.days.some((d) => d?.twoWays) && dayFirstOf(t.cells) === undefined) {
        const r = days.days.findIndex((d) => d?.twoWays);
        read.push(`「${cut(t.title)}」里的 ${cut(t.cells[r]!.text)} 是按 ${days.days[r]!.day} 读的。`);
      }
    } else if (t.role === "names") {
      made.set(c, words(t));
      if (!by) continue;
      const each = t.cells.map((cell) => dayOf(cell, ways.days));
      if (t.cells.every((cell) => isEmpty(cell) || isMonthName(cell.text))) by = false;
      else if (each.filter((d) => d !== null).length * 2 >= there) {
        // Days without their year are put together by their months; no year is added.
        const zh = english ? "Month" : "月份";
        months = { column: { title: [...taken.values()].some((x) => key(x.title) === key(zh)) ? `${zh} (2)` : zh, type: "text" }, values: each.map((d) => (d === null ? null : english ? MONTHS[d.month - 1]! : `${d.month}月`)) };
        read.push(`「${cut(t.title)}」没有写年份，按月份合在一起，新文件里多了「${months.column.title}」一列。`);
        by = false;
      }
    } else if (t.role === "number" || t.role === "calc") {
      const got = numbersOf(t, ways, true);
      made.set(c, got === null ? words(t) : got.typed);
      if (got === null) continue;
      unread(t, got.not, got.apart.length > 0 ? `${got.typed.column.unit ?? ""}的数` : "数");
      if (got.lost.length > 0) read.push(`「${cut(t.title)}」有 ${got.lost.length} 格是公式，文件里没有存算出来的数（${rowsSaid(got.lost.map((r) => rows.at[r]!))}），空着。`);
      const doubtful = t.cells.find(readsTwoWays);
      if (doubtful !== undefined && optionsOf(t.cells, ways, true).comma === false && commaDecimals(t.cells) === undefined) read.push(`「${cut(t.title)}」里的 ${cut(doubtful.text)} 是按小数读的，不是千位。`);
    } else made.set(c, t.role === "words" ? words(t) : asItIs(t, ways));
  }

  // What may be added is: where rows are put together, where a share is asked, and where the file had a total itself.
  const values = [...numbers].filter((c) => chart?.values.some((v) => key(v) === key([...asked].find(([, at]) => at === c)?.[0].title ?? "")));
  const nameColumn = months ?? (names === undefined ? undefined : made.get(names)!);
  const repeated = nameColumn !== undefined && new Set(nameColumn.values.map((v) => (v === null ? "" : key(by ? v.slice(0, 7) : v)))).size < nameColumn.values.length;
  const wordsOf = (i: number): string[] => grid.row(i).cells.flatMap((c) => (c.raw === undefined && namesTotal(c.text) ? [c.text] : []));
  // (Its total of everything: of several, a part's has its own rows.)
  const wholes = dropped.filter((i) => wordsOf(i).length > 0 && wordsOf(i).every(namesWhole));
  const last = wholes.at(-1) ?? dropped.at(-1);
  const averaged = last !== undefined && (wordsOf(last).some((t) => /平均|均值|average|avg|mean/.test(bareLabel(t))) || grid.row(last).cells.some((c) => c.adds === "avg"));
  for (const [c, { column }] of made) {
    if (column.type !== "number" && column.type !== "money" && column.type !== "percent") continue;
    const kind = column.type === "percent" ? "avg" : addable(titleOf(c));
    const had = last !== undefined && (averaged ? kind !== null : kind === "sum") && holdsAmount(cellAt(grid.row(last), c));
    // (The parts of one whole, each there once, are added whatever they are: the balances of four accounts.)
    const parts = values.includes(c) && chart!.pie && !repeated && !by && column.type !== "percent";
    if (parts) column.total = "sum";
    else if (had) column.total = averaged || column.type === "percent" ? "avg" : "sum";
    else if (values.includes(c) && kind !== null && (repeated || by)) column.total = kind;
    // (An average has the decimals an average needs.)
    if (column.total === "avg" && column.decimals !== undefined) column.decimals = Math.max(2, column.decimals);
  }
  // Their one total of everything, beside ours.
  if (wholes.length === 1) {
    const row = grid.row(wholes[0]!);
    for (const c of numbers) {
      const typed = made.get(c)!;
      const theirs = amountOf(cellAt(row, c), optionsOf(taken.get(c)!.cells, ways, true));
      if (typed.column.type === "percent" || typed.column.type === "text" || addable(titleOf(c)) !== "sum" || theirs === null || theirs === "empty") continue;
      const ours = typed.values.reduce((sum, v) => (v === null ? sum : add(sum, parseDecimal(v)!)), ZERO);
      if (decimalText(ours) !== theirs.n) read.push(`原表第 ${row.at} 行的合计，「${cut(titleOf(c))}」写的是 ${said(ratOf(theirs))}，一行一行加起来是 ${said(ours)}。`);
    }
  }

  const base: SheetInput = {
    name: grid.name,
    columns: columns.flatMap((c) => [made.get(c)!.column, ...(c === names && months !== null ? [months.column] : [])]),
    rows: rows.at.map((_, r) => columns.flatMap((c) => [made.get(c)!.values[r]!, ...(c === names && months !== null ? [months.values[r]!] : [])])),
  };
  if (months !== null) label = months.column.title;

  // What was used, and what was left out: before what was found on the way.
  const where = found.headless ? "没有列名，用 A、B、C 当列名" : `列名在第 ${header.at} 行`;
  read.unshift(`用的是「${cut(grid.name)}」表：${where}，数据 ${rows.at.length} 行（第 ${rows.at[0]} 到 ${rows.at.at(-1)} 行）。`);
  if (found.level === 3) read.push(`名字那一列没有列名，用的是 ${label} 列。`);
  for (const [w, c] of asked) {
    const same = columnsFor(header, w.title);
    if (same !== null && same.columns.length > 1) read.push(`列名「${cut(w.title)}」对上了 ${same.columns.length} 列，用的是「${cut(titleOf(c))}」；另外的是${quoted(same.columns.filter((x) => x !== c).slice(0, FEW).map(titleOf))}。`);
  }
  if (dropped.length > 0) read.push(`${rowsSaid(dropped.map((i) => grid.row(i).at))}是合计或平均，没有当成数据。`);
  if (rows.notes.length > 0) read.push(`${rowsSaid(rows.notes.map((n) => n.at))}是小标题或备注（如${quoted([rows.notes[0]!.text])}），没有当成数据。`);
  if (rows.gaps.length > 0) read.push(`表中间有空行，空行下面的（从第 ${rows.gaps[0]} 行起）也算进去了。`);
  if (rows.end < grid.size) read.push(`第 ${grid.row(rows.end).at} 行起是另一张表，没有算进去。`);
  if (grid.hidden.rows > 0 || grid.hidden.columns > 0) read.push(`文件里隐藏的 ${[...(grid.hidden.rows > 0 ? [`${grid.hidden.rows} 行`] : []), ...(grid.hidden.columns > 0 ? [`${grid.hidden.columns} 列`] : [])].join("、")}没有读。`);

  const exact = (title: string): string => {
    const c = [...asked].find(([w]) => key(w.title) === key(title))?.[1];
    return c === undefined ? title : titleOf(c);
  };
  const laid = laidOver(base, over, clean, exact);
  if ("why" in laid) return laid;
  return {
    sheet: laid,
    chart: chart === null ? null : { ...chart.asked, labels: months !== null || names !== undefined ? label : exact(chart.labels), values: chart.values.map(exact), by: by ? "month" : chart.month ? undefined : chart.asked.by },
    large,
    read,
  };
}
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const holdsAmount = (cell: SentCell): boolean => {
  const a = amountOf(cell, { asked: true });
  return a !== null && a !== "empty";
};
/** The first place in `sorted` whose number is `n` or more. */
function lowest(sorted: readonly number[], n: number): number {
  let [low, high] = [0, sorted.length];
  while (low < high) {
    const mid = (low + high) >> 1;
    if (sorted[mid]! < n) low = mid + 1;
    else high = mid;
  }
  return low;
}
function rowAt(grid: Grid, at: number): SentRow | null {
  let [low, high] = [0, grid.size];
  while (low < high) {
    const mid = (low + high) >> 1;
    if (grid.row(mid).at < at) low = mid + 1;
    else high = mid;
  }
  return low < grid.size && grid.row(low).at === at ? grid.row(low) : null;
}

// --- columns laid over a table ------------------------------------------------------------------------------------------------------

/**
 * A table with the columns of `over`: one it has already gets what is stated of it (`total`, `unit`, `decimals`, a new `calc`), one it has
 * not is added at its end, and has to be worked out by `calc`, for nobody wrote its cells. Every other column and every row stays.
 * `exact`: the title a word was found to mean.
 */
export function laidOver(base: { name: string; columns: SheetInput["columns"]; rows: SheetInput["rows"] }, over: Over, clean: (text: string) => string, exact: (title: string) => string = (title) => title): SheetInput | { why: string } {
  const columns = base.columns.map((c) => ({ ...c }) as Record<string, unknown>);
  const at = (word: string): number => {
    const title = exact(word);
    const same = columns.findIndex((c) => key(c.title as string) === key(title));
    return same >= 0 ? same : columns.findIndex((c) => loose(c.title as string) === loose(title));
  };
  const named = (title: string): string => {
    const c = at(clean(title).trim());
    return c < 0 ? title : (columns[c]!.title as string);
  };
  const missing: string[] = [];
  for (const { title, type, ...stated } of over.columns) {
    const c = at(title as string);
    const calc = calcOf(stated);
    const given = Object.fromEntries(Object.entries(stated).filter(([k, v]) => k !== "calc" && v !== undefined && v !== null && v !== ""));
    if (calc !== "") {
      // (A column is worked out from others by the titles as they stand in the file.)
      const column = { title: c < 0 ? title : columns[c]!.title, type, ...given, calc: calc.replace(/([[［])([^\]］]*)([\]］])/g, (_, open: string, t: string, close: string) => `${open}${named(t)}${close}`) };
      if (c < 0) columns.push(column);
      else columns[c] = column;
    } else if (c < 0) missing.push(title as string);
    else columns[c] = { ...columns[c], ...given };
  }
  if (missing.length > 0) return { why: `表里没有${quoted(missing)}这${missing.length > 1 ? "几" : "一"}列。要加的列写 calc，由系统算；有的列：${columns.slice(0, NAMED_MAX).map((c) => cut(c.title as string)).join("、")}。` };
  return { name: base.name, columns: columns as SheetInput["columns"], rows: base.rows };
}

/**
 * The tables `asked` names of a file somebody sent. An entry of `sheets` that has its rows is the model's own and goes on as it is; every
 * other one is a table of the file with its columns laid over it; no entry at all is the table the chart names.
 */
export function sentTables(file: SentFile, asked: { sheets: unknown; chart: unknown }, clean: (text: string) => string = (text) => text): SentOutcome {
  const chart = asked.chart === undefined ? null : chartWords(asked.chart, clean);
  const items: unknown[] = Array.isArray(asked.sheets) && asked.sheets.length > 0 ? asked.sheets : [{}];
  if (chart === null && !(Array.isArray(asked.sheets) && asked.sheets.length > 0)) return { ok: false, why: CHART_SHAPE };
  const grids = gridsOf(file)?.filter((g) => g.size > 0);
  if (grids === undefined) return { ok: false, why: NOT_READ };
  if (grids.length === 0) return { ok: false, why: NOTHING_IN_IT };
  const out: Extract<SentOutcome, { ok: true }> = { ok: true, sheets: [], chart: null, large: false, read: [] };
  const used = new Set<string>();
  const others = new Set<string>();
  for (const item of items) {
    if (!withoutRows(item)) {
      out.sheets.push(item);
      continue;
    }
    const over = overOf(item as Record<string, unknown>, clean);
    let drawn = out.chart === null ? chart : null;
    let wanted = wantedOf(over, drawn, clean);
    let got = find(grids, over.name, wanted, clean);
    if ("why" in got && drawn !== null && items.length > 1) {
      // The chart is of another of the sheets asked for.
      const alone = wantedOf(over, null, clean);
      const without = find(grids, over.name, alone, clean);
      if (!("why" in without)) [drawn, wanted, got] = [null, alone, without];
    }
    if ("why" in got) return { ok: false, why: got.why };
    const table = take(got.found, wanted, over, drawn, clean);
    if ("why" in table) return { ok: false, why: table.why };
    if (table.large && items.length > 1) return { ok: false, why: tooLarge(table.sheet.rows.length, table.sheet.columns.length) };
    if (table.chart !== null) out.chart = { asked: table.chart, of: out.sheets.length };
    out.large ||= table.large;
    // (A name of the model's own that is no sheet's of the file is the new sheet's.)
    if (over.name !== "" && !grids.some((g) => key(g.name) === key(over.name))) table.sheet.name = over.name;
    out.sheets.push(table.sheet);
    out.read.push(...table.read);
    used.add(got.found.grid.name);
    for (const name of got.others) others.add(name);
  }
  const more = [...others].filter((n) => !used.has(n));
  const left = grids.map((g) => g.name).filter((n) => !used.has(n) && !others.has(n));
  if (more.length > 0) out.read.push(`${quoted(more.slice(0, FEW))}${more.length > FEW ? `等 ${more.length} 张` : ""}表也有这些列，没有用；要用哪张，就在 sheets 里写 [{"name": "表名"}]。`);
  if (left.length > 0) out.read.push(`文件里的${quoted(left.slice(0, FEW))}${left.length > FEW ? `等 ${left.length} 张` : ""}表没有放进新文件。`);
  return out;
}

/** The sheets of a table made here with the columns of `items` laid over them; every sheet not named stays. Null when no entry is without rows. */
export function madeOver(made: readonly { name: string; columns: readonly unknown[]; rows: readonly unknown[] }[], items: readonly unknown[], clean: (text: string) => string = (text) => text): { sheets: unknown[] } | { why: string } {
  const sheets: unknown[] = [...made];
  const named = (s: { name: string }, name: string): boolean => key(s.name) === key(sheetName(name, 0, new Set()));
  for (const item of items) {
    if (!withoutRows(item)) {
      const name = isRecord(item) ? word(item.name, clean) : "";
      const at = made.findIndex((s) => name !== "" && named(s, name));
      if (at < 0) sheets.push(item);
      else sheets[at] = item;
      continue;
    }
    const over = overOf(item as Record<string, unknown>, clean);
    const wanted = wantedOf(over, null, clean);
    const has = (s: { columns: readonly unknown[] }): boolean => wanted.every((w) => s.columns.some((c) => isRecord(c) && loose(String(c.title)) === loose(w.title)));
    const byName = made.findIndex((s) => over.name !== "" && named(s, over.name));
    const at = byName >= 0 ? byName : Math.max(0, made.findIndex(has));
    const laid = laidOver(sheets[at] as SheetInput, over, clean);
    if ("why" in laid) return laid;
    sheets[at] = laid;
  }
  return { sheets };
}
