import { isRecord } from "../../record.ts";
import { CHART_SHAPE, isState, isTime, MONTHS } from "./chart.ts";
import { add, decimalText, exactScale, parseDecimal, ZERO } from "./decimal.ts";
import { amountOf, cellAt, commaDecimals, countedIn, countsAll, dayOf, dayWaysOf, gridsOf, isEmpty, isYear, monthSaid, scaled, settledIn, shownBelow, timeSaid, unitIn, unitsApart, wordsOfCell, type Amount, type Day, type Grid, type Kind, type SentCell, type SentFile, type SentRow, type Time } from "./sent-cells.ts";
import { CELL_MAX_CHARS, cellText, columnLetters, DECIMALS_MAX, isRunning, isWritten, key, languageOf, orderOf, readDate, readNumber, said, sheetName, shortenCell, SOURCE, type Author, type Column } from "./table.ts";

/**
 * A table out of a file somebody sent (docs/design/2026-12-24-own-chart.md): `send_file`'s `from` names their workbook or delimited text, the
 * model names columns by the words in its header, and what comes out is what it would have had to type, for the same check, arithmetic and
 * writer as any table made here (table.ts, chart.ts, xlsx.ts). One way through, each step finished for the whole sheet before the next (`take`):
 *
 *  1. the header, what its columns are counted in, and the rows under it (`settled`, `blockUnder`);
 *  2. every column, from all its cells: one decimal mark, one unit, one scale; which way round its days are (`understood`);
 *  3. what a merge says of the rows it covers: a word or a day is every one's, an amount the first one's;
 *  4. which rows are lines of the table and which add others up (`sorted`);
 *  5. the rows the model wants (`only`, `without`), by what their cells say (`chosen`);
 *  6. every figure made of more than one row — a bar, a slice, a total, a running total, an average —, and what is told of it (`figured`).
 *
 * Which rows count is the model's to say: it has read the sheet and the request. Left out here is only what is as good as certain — a cell that is
 * a total's word, a formula that adds up the rows above — and that is said by row number. What was added together is told with it, and so is a
 * number that equals the sum of those above it: said, never acted on. A column nobody asked about is copied as it shows. What says no number is
 * empty; no value is guessed.
 *
 * Pure: no database, no clock, no I/O. Runs in the making worker. Erasable TypeScript only.
 */

/** The most cells, and characters, written again into a new file; above it the file holds what the picture is made of, and no more. */
export const SENT_CELLS_MAX = 50_000;
const SENT_CHARS_MAX = 2_000_000;
/** The most titles and sheets, and the most rows and words, that one fact names. */
const NAMED_MAX = 20;
const FEW = 5;
/** The most different words of a column that are counted. */
const WORDS_MAX = 1_000;

/** A cell for `checkTable`: null where theirs says nothing, undefined where it says something that could not be read, false for a formula whose number the file does not hold. */
type Value = string | null | undefined | false;
/** A table as the model would have written it: `checkTable`'s input. */
type SheetInput = { name: string; columns: Array<Column | Record<string, unknown>>; rows: Value[][]; up?: true };
/** What the model wrote of the tables it wants. */
type Asked = { sheets?: unknown; chart?: unknown; only?: unknown; without?: unknown };
/** `sheets`: one for each asked for, and `by` whom each is. `chart`: what to draw, by the titles in the file, and of which sheet. `large`: that sheet has only the columns it is drawn from. */
export type SentTables = { sheets: unknown[]; by: Author[]; chart: { asked: Record<string, unknown>; of: number } | null; large: boolean; read: string[] };
type Refused = { why: string };

// What the model is told: facts, never a sentence to repeat.
const NOTHING_IN_IT = "这个文件里没有找到表格。请对方看看是不是发错了文件。";
const NOT_READ = "这个文件的内容读不成表格。请对方另存成 .xlsx 或 .csv 再发来。";
const TOO_LONG = "这个文件超过 20 万行，太长了，没法从里面取数。请对方只留要用的那一段（比如一年）再发一次。";
const tooLarge = (rows: number, columns: number): string => `这张表有 ${rows} 行 ${columns} 列，太大了，整张表没法重新写进一个新文件；能做的是从里面画图（写 chart），不能加列。`;
const lookSaid = (drawn: boolean): string => `看一下：算在一起的是不是都该算${drawn ? "，图上的名字是不是都是要画的东西（不是合计、平均、备注）" : ""}。不是就用同一个 name 再发一次，会换掉这一${drawn ? "张" : "个"}：只留要的行写 only，如 {"column": "类型", "words": ["支出"]}；去掉不要的行写 without，如 ["小计"]。都对就不用再发。`;
const ONLY_SHAPE = 'only 要写成 {"column": "列名", "words": ["那一列里要留下的词"]}。';
/** `only` or `without` beside rows the model wrote itself. */
export const ONLY_OF_FROM = "only 和 without 是从 from 写的那个文件里挑行用的。rows 是你自己写的，就只写要的那些行，不写 only 和 without。";

const cut = (s: string): string => shortenCell(s.replace(/\s+/g, " ").trim(), 20);
const quoted = (texts: readonly string[]): string => texts.map((t) => `「${cut(t)}」`).join("");
const listed = (names: readonly string[], most = NAMED_MAX): string => names.slice(0, most).map(cut).join("、") + (names.length > most ? " 等" : "");
const rowsSaid = (ats: readonly number[]): string => `第 ${ats.slice(0, FEW).join("、")}${ats.length > FEW ? ` 等 ${ats.length}` : ""} 行`;
/** How often each of `items` is there, until there are more kinds than `max`. */
function tally<T>(items: Iterable<T>, max = Infinity): Map<T, number> {
  const count = new Map<T, number>();
  for (const x of items) if (count.set(x, (count.get(x) ?? 0) + 1).size > max) break;
  return count;
}
const commonest = <T>(count: ReadonlyMap<T, number>): Array<[T, number]> => [...count].sort((a, b) => b[1] - a[1]);
const most = <T>(items: Iterable<T>): T | undefined => commonest(tally(items))[0]?.[0];
/** How many rows have each word: 「支出 3 行、收入 1 行」. */
const counted = (words: ReadonlyMap<string, number>): string => commonest(words).slice(0, 8).map(([w, n]) => `${cut(w)} ${n} 行`).join("、") + (words.size > 8 ? ` 等 ${words.size} 种` : "");

// --- what is asked for -----------------------------------------------------------------------------------------------------------

/** What a column is asked for as: a chart's names or its numbers, or by what a column laid over the table says of itself. */
type Role = "names" | "number" | "calc" | "day" | "words" | "any";
/** `spare`: one the chart does without; that the file has none of that title is said, and nothing more. */
type Wanted = { title: string; role: Role; spare?: true };
type ChartWords = { labels: string; values: string[]; month: boolean; pie: boolean; asked: Record<string, unknown> };
/** A sheet the model asked for without writing its rows. */
type Over = { name: string; columns: Array<Record<string, unknown>> };
/** Which rows the model wants: those with one of `words` in that column, and none with one of `without` in any cell. */
type Rule = { only: Array<{ title: string; words: string[] }>; without: string[] };

type Clean = (text: string) => string;
const asIs: Clean = (text) => text;
const word = (v: unknown, clean: Clean): string => (typeof v === "string" || typeof v === "number" ? cellText(clean(String(v))).trim() : isWritten(v) ? v[SOURCE] : "");
const wordsIn = (v: unknown, clean: Clean): string[] => (Array.isArray(v) ? v : [v]).map((x) => word(x, clean)).filter((w) => w !== "");
function chartWords(asked: unknown, clean: Clean): ChartWords | null {
  if (!isRecord(asked)) return null;
  const labels = word(asked.labels, clean);
  const values = (Array.isArray(asked.values) ? asked.values : [asked.values]).map((v) => word(v, clean));
  return labels === "" || values.length === 0 || values.includes("") ? null : { labels, values, month: asked.by === "month", pie: asked.kind === "pie", asked };
}
/** `only` and `without`, beside the chart or inside it or an entry of `sheets`, where they mean the same; one with nothing in it is not there. Null when `only` names no column or no word. */
function ruleOf(asked: Asked, clean: Clean): Rule | null {
  const places = [asked, asked.chart, ...(Array.isArray(asked.sheets) ? asked.sheets : [])].filter(isRecord);
  const pairsOf = (v: unknown): Array<[unknown, unknown]> => (!isRecord(v) || isWritten(v) ? [["", v]] : v.column !== undefined ? [[v.column, v.words]] : Object.entries(v));
  const only = places.map((p) => pairsOf(p.only).map(([title, words]) => ({ title: word(title, clean), words: wordsIn(words, clean) })).filter((o) => o.title !== "" || o.words.length > 0)).find((o) => o.length > 0) ?? [];
  return only.some((o) => o.title === "" || o.words.length === 0) ? null : { only, without: places.flatMap((p) => wordsIn(p.without, clean)) };
}
/** Whether `only` or `without` says anything, be it what cannot be read. */
export function picksRows(asked: Asked): boolean {
  const rule = ruleOf(asked, asIs);
  return rule === null || rule.only.length + rule.without.length > 0;
}
/** Whether an entry of `sheets` leaves its rows to the file `from` names. */
export const withoutRows = (item: unknown): boolean => isRecord(item) && !(Array.isArray(item.rows) && item.rows.length > 0);
const overOf = (item: Record<string, unknown>, clean: Clean): Over => ({
  name: word(item.name, clean),
  columns: (Array.isArray(item.columns) ? item.columns : []).filter(isRecord).map((c) => ({ ...c, title: word(c.title, clean) })),
});
const calcOf = (column: { calc?: unknown }): string => (typeof column.calc === "string" ? column.calc.trim() : "");
const titlesIn = (calc: string): string[] => [...calc.matchAll(/[[［]([^\]］]*)[\]］]/g)].map((m) => m[1]!.trim());

/** Every word that has to stand in the header: a column worked out by `calc` needs those it is worked out from. */
function wantedOf(over: Over, chart: ChartWords | null, rule: Rule, clean: Clean): Wanted[] {
  const out = new Map<string, Wanted>();
  const put = (title: string, role: Role, spare = false) => {
    const before = out.get(key(title));
    const now = before === undefined || before.role === "any" || (before.role === "calc" && role !== "any") ? { title, role } : { title: before.title, role: before.role };
    out.set(key(title), { ...now, ...(spare && (before === undefined || before.spare) ? { spare } : {}) });
  };
  const worked = new Set(over.columns.filter((c) => calcOf(c) !== "").map((c) => key(c.title as string)));
  if (chart !== null) {
    if (!worked.has(key(chart.labels))) put(chart.labels, "names");
    for (const v of chart.values) if (!worked.has(key(v))) put(v, "number");
  }
  for (const c of over.columns) {
    if (calcOf(c) !== "") for (const t of titlesIn(clean(calcOf(c)))) if (!worked.has(key(t))) put(t, "calc");
    if (calcOf(c) === "" && c.title !== "") put(c.title as string, c.type === "number" || c.type === "money" || c.type === "percent" ? "number" : c.type === "date" ? "day" : "words", chart !== null);
  }
  for (const o of rule.only) put(o.title, "any");
  return [...out.values()];
}

// --- 1. the header, and the rows under it ------------------------------------------------------------------------------------------

/** A title without what a person leaves out when they name it: its unit in brackets, its spaces, a colon. */
const loose = (s: string): string => {
  const k = key(s);
  const bare = k.replace(/\([^)]*\)|\[[^\]]*\]|【[^】]*】|〔[^〕]*〕/g, "").replace(/[\s:*]/g, "");
  return bare === "" ? k.replace(/\s/g, "") : bare;
};
const filled = (row: SentRow): number => row.cells.reduce((n, c) => n + (isEmpty(c) ? 0 : 1), 0);

/**
 * One table's header: of two side by side, each has its own. Its row among the sheet's rows (`index`) and in the file (`at`); its columns `lo` to
 * `hi`. `titles`: no two the same, "" where there is none or it is another table's; `own`: as each stands in its cell, `long`: with the one above.
 */
type Header = { index: number; at: number; lo: number; hi: number; titles: string[]; own: string[]; long: string[] };

/** How far below a header its columns are looked for. */
const BLOCK_ROWS = 1_000;
/** The columns of the tables side by side under row `index`, parted by a column with nothing in it down to the first empty row (one merged into the one at its left parts nothing). */
function blocksOf(grid: Grid, index: number, own: readonly string[]): Array<[number, number]> {
  const used = own.map((t) => t !== "");
  let { at } = grid.row(index);
  for (const m of grid.merges) if (m.top === at || m.top === at + 1) for (let c = m.column; c <= m.right; c++) used[c] = true;
  for (let i = index + 1; i < Math.min(grid.size, index + BLOCK_ROWS); i++) {
    const row = grid.row(i);
    if (filled(row) === 0 || (row.at > at + 1 && grid.hidden.rows === 0)) break;
    at = row.at;
    for (const [c, cell] of row.cells.entries()) if (!isEmpty(cell)) used[c] = true;
  }
  const all = Array.from(used, Boolean).concat(false);
  return all.flatMap((u, c) => (u && !all[c - 1] ? [[c, all.indexOf(false, c) - 1] as [number, number]] : []));
}

/**
 * Row `index` as the headers of the tables under it. A cell with nothing in it has the title above it (「日期」 beside 「一月」 over 「收入」「支出」);
 * a title that is there twice is told apart by the one above it (「一月 收入」), else by a number.
 */
function headersAt(grid: Grid, index: number, clean: Clean): Header[] {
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
  return blocksOf(grid, index, own).map(([lo, hi]) => {
    const count = tally(own.slice(lo, hi + 1).map(key));
    const taken = new Set<string>();
    const titles = own.map((t, c) => {
      if (t === "" || c < lo || c > hi) return "";
      const base = count.get(key(t))! > 1 ? long[c]! : t;
      let title = base;
      for (let n = 2; taken.has(key(title)); n++) title = `${base} (${n})`;
      taken.add(key(title));
      return title;
    });
    return { index, at: row.at, lo, hi, titles, own, long };
  });
}

/** The columns a word names: by the title itself, else without its unit or with the one above it, else by a title there is twice. */
function columnsFor(header: Header, title: string): number[] {
  const [k, l] = [key(title), loose(title)];
  const tests = [(c: number) => key(header.titles[c]!) === k, (c: number) => loose(header.titles[c]!) === l || loose(header.long[c]!) === l, (c: number) => loose(header.own[c]!) === l];
  return tests.map((test) => header.titles.flatMap((t, c) => (t !== "" && test(c) ? [c] : []))).find((columns) => columns.length > 0) ?? [];
}

/** The table found, and the column of each word. `headless`: no row is a header, its columns are A, B, C. `nameless`: the names' column has no title. */
type Found = { grid: Grid; header: Header; at: Map<Wanted, number>; headless?: true; nameless?: true };

/** The first header of `grid` that has every word of `wanted`. */
function headerFor(grid: Grid, wanted: readonly Wanted[], clean: Clean): Found | null {
  const bare = wanted.map((w) => loose(w.title));
  // (A row is looked at only when one of its cells ends a word that is wanted: a sheet may have 200,000 of them.)
  const near = (cell: SentCell): boolean => {
    if (cell.raw !== undefined || cell.text === "" || cell.text.length > 100) return false;
    const l = loose(cell.text);
    return l !== "" && bare.some((b) => b.endsWith(l));
  };
  for (let i = 0; i < grid.size; i++) {
    if (!grid.row(i).cells.some(near)) continue;
    for (const header of headersAt(grid, i, clean)) {
      const at = new Map(wanted.flatMap((w) => columnsFor(header, w.title).slice(0, 1).map((c) => [w, c] as const)));
      const missing = wanted.filter((w) => !at.has(w) && !w.spare);
      if (missing.length === 0) return { grid, header, at };
      if (missing.length > 1 || missing[0]!.role !== "names" || at.size === 0) continue;
      // The names' column often has no title of its own, left of the numbers.
      let c = Math.min(...at.values()) - 1;
      while (c > header.lo && header.titles[c] !== "") c--;
      if (c >= header.lo && header.titles[c] === "") return { grid, header, at: at.set(missing[0]!, c), nameless: true };
    }
  }
  return null;
}

const isWords = (cell: SentCell): boolean => !isEmpty(cell) && cell.raw === undefined && amountOf(cell) === null && dayOf(cell) === null;
/** A number with the unit it counts (`34.2 km`), which no title is. */
const counts = (cell: SentCell): boolean => {
  const amount = amountOf(cell, { asked: true });
  return isAmount(amount) && (amount.unit === undefined || unitsApart([])(amount.unit).known) && monthSaid(cell.text) === null;
};
/** The headers by their looks, where no word says them: the first row of words alone above something else. */
function headersByLooks(grid: Grid, clean: Clean): Header[] {
  for (let i = 0; i < Math.min(grid.size - 1, 50); i++) {
    const there = grid.row(i).cells.filter((c) => !isEmpty(c));
    if (there.length >= 2 && there.some(isWords) && there.every((c) => isWords(c) || isYear(c.text))) return headersAt(grid, i, clean);
  }
  return [];
}
/** A name for a column nobody gave a title: its letter. */
const letterIndex = (title: string): number => [...(/^([a-z]{1,2})\s*(?:列|column|col)?$/.exec(key(title))?.[1] ?? "")].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 96, 0) - 1;
/** `grid` with its columns called by their letters, or none called: under the header its looks say, or from its first row of two cells or more. */
function lettered(grid: Grid, wanted: readonly Wanted[], clean: Clean): Found | null {
  const at = new Map(wanted.flatMap((w) => (w.spare ? [] : [[w, letterIndex(w.title)]])));
  const looks = headersByLooks(grid, clean);
  const first = Math.max(0, Array.from({ length: grid.size - 1 }, (_, i) => i).findIndex((i) => filled(grid.row(i)) >= 2));
  const titles = [first, first + 1].flatMap((i) => (i < grid.size ? [grid.row(i).cells] : [])).sort((a, b) => b.length - a.length)[0]!.map((_, c) => columnLetters(c));
  const headers = looks.length > 0 ? looks : [{ index: first - 1, at: grid.row(first).at - 1, lo: 0, hi: titles.length - 1, titles, own: titles, long: titles }];
  const header = headers.find((h) => [...at.values()].every((c) => c >= h.lo && c <= h.hi));
  if (header === undefined) return null;
  for (const c of at.values()) header.titles[c] ||= columnLetters(c);
  return { grid, header, at, ...(looks.length > 0 ? {} : { headless: true }) };
}

/** What titles there are, sheet by sheet. */
const titlesSaid = (grids: readonly Grid[], clean: Clean): string =>
  grids
    .slice(0, FEW)
    .map((g) => ({ of: grids.length > 1 ? `「${cut(g.name)}」表 ` : "", titles: headersByLooks(g, clean).flatMap((h) => h.titles.filter((t) => t !== "")) }))
    .map(({ of, titles }) => `${of}${titles.length === 0 ? "没有列名，可以写 A、B、C 这样的列号" : listed(titles)}`)
    .join("；");

/** The table that has every word of `wanted`, in the sheet called `name` where there is one; or why there is none, or which there are. */
function find(grids: readonly Grid[], name: string, wanted: readonly Wanted[], clean: Clean): Found | Refused {
  const named = grids.filter((g) => key(g.name) === key(name));
  const among = named.length > 0 ? named : grids;
  let found = wanted.length === 0 ? [] : among.map((g) => headerFor(g, wanted, clean)).filter((f) => f !== null);
  // No word to look for, or columns called by their letters.
  if (found.length === 0) found = among.map((g) => lettered(g, wanted, clean)).filter((f) => f !== null);
  if (found.length > 1 && found.some((f) => !f.headless)) found = found.filter((f) => !f.headless);
  if (found.length > 1) return { why: `文件里有 ${found.length} 张表都有这些列：${listed(found.map((f) => f.grid.name))}。${name === "" ? "没有写用哪一张" : `没有叫「${cut(name)}」的表`}，所以没有做。在 sheets 里写 [{"name": "表名"}] 再发一次；要几张就一张一张地发。` };
  if (found.length === 1) return found[0]!;
  const missing = wanted.filter((w) => !w.spare && among.every((g) => headerFor(g, [w], clean) === null));
  const what = missing.length > 0 ? `文件里没有对上${quoted(missing.map((w) => w.title))}这${missing.length > 1 ? "几" : "一"}列` : `${quoted(wanted.map((w) => w.title))}在文件里不在同一张表的列名里`;
  return { why: `${what}。文件里有的列：${titlesSaid(among, clean)}。用文件里的列名再发一次；要加新的列，写 calc。` };
}

/** A row that is no line of the table. */
type Note = { at: number; text: string };
type Unit = { unit: string; by: bigint };
/** What the header says beside its titles: what the words under each say it is counted in, and a line above them all (「单位：万元」); and words that say neither. */
type Beside = { units: Map<number, Unit>; all: Unit | null; notes: Note[] };

/** `found` with its header at its lowest row: a merged title goes down to its last; words alone right below are titles where one of its own has none, else units. */
function settled(found: Found, clean: Clean): (Found & Beside) | Refused {
  const beside: Beside = { units: new Map(), all: null, notes: [] };
  if (found.headless) return { ...found, ...beside };
  const { grid, header: first } = found;
  for (let i = Math.max(0, first.index - FEW); i < first.index; i++) for (const cell of grid.row(i).cells) if (countsAll(cell.text)) beside.all = countedIn(cell.text, true);
  const columns = new Set(found.at.values());
  const under = grid.merges.reduce((n, m) => (m.top <= first.at && columns.has(m.column) ? Math.max(n, m.bottom) : n), first.at);
  let header = first;
  for (let i = header.index + 1; i < grid.size; i++) {
    const row = grid.row(i);
    const there = row.cells.slice(0, header.hi + 1).flatMap((cell, c) => (c < header.lo || isEmpty(cell) ? [] : [{ cell, c }]));
    const start = cellAt(row, header.titles.findIndex((t) => t !== ""));
    const words = row.at === header.at + 1 && there.length > 0 && there.every(({ cell }) => isWords(cell) || monthSaid(cell.text) !== null) && (isEmpty(start) || /^(?:单位|單位|単位|units?):?$/.test(key(start.text)));
    if (row.at > under && !words) break;
    const below = row.at <= under || there.some(({ c }) => header.own[c] === "" || header.own[c] === undefined) ? headersAt(grid, i, clean).find((h) => [...columns].every((c) => c >= h.lo && c <= h.hi)) : undefined;
    if (below === undefined && row.at > under) {
      const units = there.flatMap(({ cell, c }) => (cell === start ? [] : [[c, countedIn(cell.text, true)] as const]));
      if (units.some(([, unit]) => unit === null)) beside.notes.push({ at: row.at, text: there[0]!.cell.text });
      else beside.units = new Map(units as Array<[number, Unit]>);
    }
    header = below ?? { ...header, index: i, at: row.at };
  }
  if (header.titles === first.titles) return { ...found, ...beside, header };
  // Its words are looked for again. One that stands over several columns names none of them.
  const at = new Map<Wanted, number>();
  for (const [w, c] of found.at) {
    const now = columnsFor(header, w.title)[0];
    const parts = header.titles.filter((t, k) => t !== "" && k >= c && header.long[k]!.startsWith(`${first.own[c]} `));
    if (now === undefined && parts.length > 0) return { why: `「${cut(w.title)}」下面还分了几列：${listed(parts)}。用这些列名再发一次。` };
    at.set(w, now ?? c);
  }
  return { ...found, ...beside, header, at };
}

/** A row under the header: its number in the file, how many of its cells say something and which is the first, whether an empty row stands above it, and its formulas over other rows, by column. */
type Line = { at: number; filled: number; first: number; gap: boolean; adds: Array<[number, "sum" | "avg"]> | null };
/** The rows under a header down to the next table, whose first row is `end`: `cells`, column by column. */
type Block = { lines: Line[]; cells: SentCell[][]; notes: Note[]; end?: number };
function blockUnder(grid: Grid, { index, at, lo, hi, own }: Header, headless: boolean): Block {
  const out: Block = { lines: [], cells: Array.from({ length: hi + 1 }, () => []), notes: [] };
  const titles = own.map(key);
  // (One cell for every word there is: 200,000 rows say the same few over and over.)
  const words = new Map<string, SentCell>();
  const once = (cell: SentCell): SentCell => {
    const before = cell.raw !== undefined || cell.lost || cell.adds ? cell : words.get(cell.text);
    if (before === undefined && words.size < 10_000) words.set(cell.text, cell);
    return before ?? cell;
  };
  // `gap`: an empty row stands right above; `apart`: one has, since the last row of the table.
  let [gap, apart, last, begun] = [false, false, at, false];
  for (let i = index + 1; i < grid.size; i++) {
    const row = grid.row(i);
    const inside = row.cells.slice(0, hi + 1).flatMap((cell, c) => (c < lo || isEmpty(cell) ? [] : [c]));
    // (Between two rows a hidden one is no empty one.)
    gap ||= inside.length === 0 || (row.at > last + 1 && grid.hidden.rows === 0);
    last = row.at;
    if (inside.length === 0) continue;
    const text = (c: number): string => row.cells[c]!.text;
    // The same header once more, where a page begins.
    if (!headless && inside.length > 1 && inside.every((c) => key(text(c)) === (titles[c] ?? ""))) {
      out.notes.push({ at: row.at, text: text(inside[0]!) });
      gap = apart = false;
      continue;
    }
    if (gap || apart) {
      const worded = inside.every((c) => isWords(row.cells[c]!) && !counts(row.cells[c]!));
      // A row of words alone after an empty one begins the next table.
      if (worded && inside.length > 1 && begun) return { ...out, end: row.at };
      apart = worded || inside.some((c) => namesTotal(text(c)) !== null);
    }
    begun ||= inside.length > 1 || hi === lo;
    const adds = inside.flatMap((c): Array<[number, "sum" | "avg"]> => (row.cells[c]!.adds === undefined ? [] : [[c, row.cells[c]!.adds!]]));
    out.lines.push({ at: row.at, filled: inside.length, first: inside[0]!, gap, adds: adds.length > 0 ? adds : null });
    for (let c = lo; c <= hi; c++) out.cells[c]!.push(once(cellAt(row, c)));
    gap = false;
  }
  return out;
}

// --- 2. what the cells of a column mean, from all of them ---------------------------------------------------------------------------

const isAmount = (a: Amount | "empty" | null | undefined): a is Amount => a !== null && a !== undefined && a !== "empty";
/** A column's numbers, one by one: null where a cell says nothing, undefined where it says no number. `own`: the unit its title is in; `kind`: what each unit is one of. */
type Read = { title: string; cells: readonly SentCell[]; amounts: Array<Amount | null | undefined>; head: Unit | null; own: string | null; kind: (unit: string) => Kind; minus?: "CR" | "DR" | "" };
/**
 * A column's cells as numbers, from all of them: one decimal mark (`comma`: the sheet's, where the column's own do not say) and one scale. `head`:
 * what its title, or the words by it, count in. What stands behind a number and is no unit makes the cell none, unless most of them have it.
 */
function understood(title: string, cells: readonly SentCell[], comma: boolean, asked: boolean, head: Unit | null): Read {
  const by = head?.by ?? 1n;
  const how = { comma: commaDecimals(cells) ?? comma, asked, below: shownBelow(cells, by), by };
  const own = asked ? unitIn(title, head?.unit) : null;
  const { amounts, ...marks } = settledIn(cells.map((c) => amountOf(c, how)), isAmount, by, own === "%" ? null : own);
  const units = tally(amounts.flatMap((a) => (isAmount(a) ? (a.unit ?? []) : [])));
  const kind = unitsApart([...units.keys(), ...(own === null ? [] : [own])]);
  const there = amounts.reduce((n, a) => n + (isAmount(a) ? 1 : 0), 0);
  const counts = (a: Amount): boolean => a.unit === undefined || kind(a.unit).known || units.get(a.unit)! * 2 >= there || a.unit === head?.unit;
  return { title, cells, amounts: amounts.map((a) => (a === "empty" ? null : a !== null && counts(a) ? a : undefined)), head, own, kind, ...marks };
}
/** The same as numbers that go together: undefined where a cell says something else than the column. `apart`: some are of another unit. `notes`: how some were read. */
type Numbers = { amounts: Array<Amount | null | undefined>; percent: boolean; unit?: string; apart: string | null; notes: string[] };
/** `read` as the numbers of one column: of two forms or units its title's, else the commoner of `rows`, for a percent is never added to a number nor a dollar to a yen; one measure is counted over into another (500 m under km). */
function agreed({ title, cells, amounts, head, own, kind, minus }: Read, rows: readonly number[]): Numbers {
  const there = rows.flatMap((r) => amounts[r] ?? []);
  const percent = own === "%" || most(there.map((a) => a.form === "percent")) === true;
  const units = there.flatMap((a) => a.unit ?? []);
  const kinds = tally(units.map((u) => kind(u).kind));
  const money = own !== null && !percent ? kind(own) : units.length === 0 ? null : kind(most(units.filter((u) => kind(u).kind === commonest(kinds)[0]![0]))!);
  const unit = percent ? undefined : (head?.unit ?? units.find((u) => kind(u).kind === money!.kind && kind(u).by === money!.by));
  const kept = amounts.map((a) => {
    if (!a || (a.form === "percent") !== percent) return a && own === "%" && a.unit === undefined ? { ...a, form: "percent" as const } : a && undefined;
    if (a.unit === undefined) return a;
    const its = kind(a.unit);
    return its.kind !== money?.kind ? undefined : its.by === money.by ? a : (scaled(a, its.by, money.by) ?? undefined);
  });
  const [turned, bare] = [rows.find((r) => kept[r]?.turned), own === "%" ? rows.find((r) => amounts[r]?.form !== "percent" && kept[r]) : undefined];
  const marked = minus === undefined ? "" : minus === "" ? "写着 DR 的是按正数" : `写着 ${minus} 的是按负数`;
  return {
    amounts: kept,
    percent,
    ...(unit === undefined || unit.length > 8 || /[\d"'\\[\]()（）]/.test(unit) ? {} : { unit }),
    apart: there.some((a) => a.unit !== undefined && kind(a.unit).kind !== money?.kind) ? (own ?? unit ?? null) : null,
    notes: [
      ...(turned === undefined ? [] : [`「${cut(title)}」里的 ${cut(cells[turned]!.text)} 是按 ${said(parseDecimal(kept[turned]!.n)!)} 读的。`]),
      ...(bare === undefined ? [] : [`「${cut(title)}」里的 ${cut(cells[bare]!.text)} 是按 ${kept[bare]!.n}% 读的，写进 calc 就是 ${decimalText(parseDecimal(kept[bare]!.n)!)}/100。`]),
      ...(marked === "" ? [] : [`「${cut(title)}」里${marked}读的。`]),
    ],
  };
}
/** What each cell of a column says as a day, the same way round in all of them. */
type Days = { dayFirst?: boolean; yearFirst: boolean; of: (cell: SentCell) => Day | null };
function daysIn(cells: readonly SentCell[], comma: boolean, eastern: boolean, digits: boolean): Days {
  const { dayFirst, yearFirst = false } = dayWaysOf(cells, eastern);
  const how = { dayFirst: dayFirst ?? comma, yearFirst, digits };
  return { ...(dayFirst === undefined ? {} : { dayFirst }), yearFirst, of: (cell) => (isEmpty(cell) ? null : dayOf(cell, how)) };
}

// --- 4. which rows are lines of the table --------------------------------------------------------------------------------------------

const SUMS = "合计|总计|共计|总共|一共|合共|总和|合計|総計|總計|共計|總共|總和";
/** A cell that is a total's word: by itself, at its end (「九月合计」), or before what it adds up (「合计金额」, Total sales). */
const TOTAL = new RegExp(
  `(?:${SUMS}|小计|小計|累计|累計)$|^(?:${SUMS})(?:总|總)?(?:金额|金額|数量|數量|费用|費用|支出|收入|成本|人数|件数|数|额|額|值|元|円)$|^(?:计|計|共|总额|總額|総額|sum)$|^(?:[日月年週周]|\\d{1,2}[月日](?:分|度)?)計$` +
    "|^(?:grand |sub[- ]?)?totals?(?: (?:sales|amount|expenses?|costs?|price|qty|hours|revenue|spent|spending|income|due|paid|\\d{4}))?$|(?<![\\p{L}\\p{N}])(?:sub)?totals?$",
  "u",
);
/** One that is so in a table of other things; a table of nothing else (总收入, 总支出) is about them. */
const FIGURE = /^[总總](?:支出|收入|金额|金額|数|數|量|数量|人数|成本|费用|花费|开支|价|分)$|^(?:平均|均)(?:值|数|値|点|分|分数|成绩|价)?$|^最[高低大小](?:分|点|值|値|数|价|価)?$|^(?:及格|优秀|合格)率$|^(?:(?:class|group|team|overall) )?(?:average|avg\.?|mean)(?: score)?$|^(?:highest|lowest)(?: score)?$/;
/** `kind`: what it does with the rows, null for the highest, the lowest and a rate. `whole`: of everything there, not of a part (「文具合计」, 小计). */
type TotalWord = { kind: "sum" | "avg" | null; whole: boolean; figure: boolean };
export function namesTotal(text: string): TotalWord | null {
  const s = key(text).replace(/\([^)]*\)/g, "").replace(/[:*\s]+$/g, "").trim();
  if (FIGURE.test(s)) return { kind: /均|average|avg|mean/.test(s) ? "avg" : /^[总總]/.test(s) ? "sum" : null, whole: true, figure: true };
  return TOTAL.test(s) ? { kind: "sum", whole: new RegExp(`^(?:[总總総]|[本今当當]日)?(?:${SUMS})|^(?:计|計|共|总额|總額|総額|sum)$|^(?:grand )?total`).test(s), figure: false } : null;
}
const NOTE = /^(?:注|备注|備註|備考|说明|說明|※|\*|note|remark|source|来源|出典|制表|单位)/i;
/** One that says so with a colon is a remark whatever stands beside it (「Note: including VAT」 20, 「已支出:3笔」). */
const NOTED = /^(?:注|备注|備註|備考|说明|說明|notes?|remarks?|[已待](?:收入|支出))\s*:/i;
/** What a cell has to have for it to be looked at whether it names a total: a sheet of 200,000 rows has millions that do not. */
const MAYBE_TOTAL = /[计計总總総共均最率]|total|sum|average|avg|mean|est|max|min|median/i;
/** Words for the highest and the lowest that may be a person's name: with another such row, or under an average, they are none. */
const EXTREME = /^(?:max|min|median|maximum|minimum)$/;
/** What stands in a column of remarks names no row (「三人合计」). */
const REMARKS = /^(?:备注|備註|備考|メモ|notes?|remarks?|comments?)$/;
const isDay = (cell: SentCell): boolean => !isEmpty(cell) && dayOf(cell, { digits: true }) !== null;

/** `r`: a row's place among the lines. */
type Total = { r: number; word: string } & TotalWord;
/** `below`: rows below the last total or an empty row that do not go on as those above do (a budget, what is left); `heads`: a name alone above its rows. */
type Rows = { data: number[]; totals: Total[]; below: number[]; notes: Note[]; heads: number[] };
/** What each row of `block` is; `numbers`: the columns asked for as such, `names`: the one whose cells name the rows (the first of words, where none is asked for). `merged`: whether a merge from above reaches into a row. */
function sorted({ lines, cells }: Block, { hi, lo, titles }: Header, numbers: ReadonlyMap<number, Read>, names: number | undefined, merged: (at: number) => boolean): Rows {
  const out: Rows = { data: [], totals: [], below: [], notes: [], heads: [] };
  const first = Math.min(hi + 1, ...numbers.keys());
  const naming = Array.from({ length: hi + 1 }, (_, c) => c).filter((c) => c >= lo && (c < first || c === names));
  const telling = cells.flatMap((_, c) => (c >= lo && !REMARKS.test(key(titles[c]!)) ? [c] : []));
  const words = (c: number, r: number): string => {
    const cell = cells[c]![r]!;
    return cell.raw === undefined && cell.text.length <= 40 && MAYBE_TOTAL.test(cell.text) ? cell.text : "";
  };
  // (Where each stands last: a pupil called Max has his row above that one.)
  const extremes = new Map(naming.flatMap((c) => lines.flatMap((_, r) => [[key(words(c, r)), r] as const].filter(([w]) => EXTREME.test(w)))));
  // (Each word looked at once. A total's word stands anywhere in its row; 「最高」 or `Average` only where a name does, for it is a mark elsewhere.)
  const known = new Map<string, TotalWord | null>();
  const says = (c: number, r: number): (TotalWord & { word: string }) | null => {
    const word = words(c, r);
    if (word === "") return null;
    if (extremes.get(key(word)) === r && (extremes.size > 1 || summed)) return { kind: null, whole: true, figure: true, word };
    if (!known.has(word)) known.set(word, namesTotal(word));
    const total = known.get(word)!;
    return total === null || (total.figure && !naming.includes(c)) ? null : { ...total, word };
  };
  /** Rows under a total that name nothing: a tax, what is left. */
  const aside: number[] = [];
  let [gap, closed, summed, naming1, named] = [false, false, false, names, false];
  /** The column that has a day in every row of the table, by its first row; null: it is no table of days. */
  let daily: number | null | undefined;
  for (const [r, line] of lines.entries()) {
    gap ||= line.gap;
    const numbered = (): boolean => [...numbers].some(([c, { amounts }]) => cells[c]![r]!.lost === true || isAmount(amounts[r]));
    // A total by its word; or by a formula that adds up others in a column asked for, or where those have nothing.
    const own = line.adds?.filter(([c]) => numbers.has(c)) ?? [];
    const first = telling.find((c) => cells[c]![r]!.raw === undefined && !isEmpty(cells[c]![r]!));
    const by = telling.find((c) => says(c, r) !== null);
    const total = by !== undefined ? says(by, r)! : line.adds !== null && (own.length > 0 || !numbered()) ? { kind: (own[0] ?? line.adds[0]!)[1], whole: false, figure: false, word: first === undefined ? "" : cells[first]![r]!.text } : null;
    if (total !== null) {
      out.totals.push({ r, ...total });
      // (Rows between two totals are what the second adds up; in a table of days they would have theirs.)
      if (daily == null && total.kind === "sum" && !total.figure) out.data.push(...out.below.splice(0));
      closed = daily != null || total.whole;
      summed = true;
      continue;
    }
    const one = cells[line.first]![r]!;
    const remark = NOTE.test(one.text.trim());
    // (One name alone among three columns or more heads the rows below it, for a picture; a table keeps it, and so does a merge.)
    const alone = line.filled === 1 && hi > lo && !numbers.has(line.first) && !isDay(one) && (gap || remark || (names !== undefined && hi - lo > 1 && !numbered() && !merged(line.at)));
    if (alone || NOTED.test(one.text.normalize("NFKC")) || (numbers.size > 0 && (gap || closed || remark) && out.data.length > 0 && !numbered())) {
      out.notes.push({ at: line.at, text: one.text });
      if (alone && !remark) out.heads.push(r);
      summed &&= !alone;
      continue;
    }
    daily ??= naming.find((c) => isDay(cells[c]![r]!)) ?? null;
    naming1 ??= telling.find((c) => isWords(cells[c]![r]!));
    const called = naming1 === undefined || !isEmpty(cells[naming1]![r]!) || (daily !== null && isDay(cells[daily]![r]!));
    if (summed && named && !called) {
      aside.push(r);
      continue;
    }
    [summed, named] = [false, named || called];
    // In a table of days a row with its day goes on with it, and one without, under a total or an empty row, does not.
    if (daily !== null) closed = !isDay(cells[daily]![r]!) && (closed || gap);
    if (closed) {
      out.below.push(r);
      continue;
    }
    gap = false;
    out.data.push(r);
  }
  out.below = [...out.below, ...aside].sort((a, b) => a - b);
  if (out.data.length > 0) return out;
  // Nothing but such rows (quarters, each the sum of its months above; 总收入, 总支出, 结余) is a table of them; a total above all others is still one.
  const those = out.totals.filter((t) => t.figure || t.word === "" || namesTotal(t.word) === null).map((t) => t.r);
  const rows = new Set(out.below.length > those.length ? out.below : [...those, ...out.below]);
  return { ...out, data: [...rows].sort((a, b) => a - b), totals: out.totals.filter((t) => !rows.has(t.r)), below: [] };
}

// --- 5. the rows the model wants -----------------------------------------------------------------------------------------------------

/** What `only` calls the numbers above zero, and those below it: money in and out in one column. */
const SIGNS = ["正数", "负数"];
/** A column as rows are chosen by it: how a row's cell shows, its number where it is one, and when it was; and what a word says as a day, as this column writes them. */
type Choice = { title: string; text(r: number): string; number(r: number): string | null | undefined; time(r: number): Time | null; day(word: string): Day | null };
/** How a word of `without` may stand in a cell: as all of it, as a word in it, at its start or its end; each only where none is met as the one before. (转账 is no 转账红包, where there are both.) */
const parts = (text: string): string => ` ${text.replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;
const STANDS: ReadonlyArray<(text: string, word: string) => boolean> = [(t, w) => t === w, (t, w) => parts(t).includes(parts(w)), (t, w) => t.startsWith(w) || t.endsWith(w)];
/**
 * The rows of `data` the model wants. A word none of them has may be one of `spare`, the rows left out as totals: then it wants those. A day is also
 * called by its month or its year, a number by its sign. What a cell holds decides, and what it shows only where none holds it (0.4 shown as 0
 * is no 0, where there is one). `texts`: how all cells of a row show; `at`: its number.
 */
function chosen(rule: Rule, data: readonly number[], spare: readonly number[], choice: (title: string) => Choice, texts: (r: number) => readonly string[], at: (r: number) => number): { rows: number[]; read: string[] } | Refused {
  const read: string[] = [];
  let rows = [...data];
  for (const { title: asked, words } of rule.only) {
    const { title, text, number, time, day } = choice(asked);
    const whens = words.map((w) => timeSaid(w, day(w)));
    const shows = (w: string) => (r: number): boolean => key(text(r)) === key(w);
    const holds = (w: string, k: number) => {
      const [sign, when, amount] = [SIGNS.indexOf(w), whens[k]!, amountOf({ text: w })];
      return (r: number): boolean => {
        const n = number(r);
        if (typeof n === "string" && (sign >= 0 || isAmount(amount))) return sign < 0 ? n === (amount as Amount).n : n !== "0" && n.startsWith("-") === (sign === 1);
        const was = when === null ? null : time(r);
        return was === null ? shows(w)(r) : (["year", "month", "date"] as const).every((part) => when![part] === undefined || when![part] === was[part]);
      };
    };
    const found = words.map((w, k) => [holds(w, k), shows(w)].flatMap((says) => [rows, spare].map((all) => all.filter(says))).find((all) => all.length > 0) ?? []);
    const missing = words.filter((_, k) => found[k]!.length === 0);
    const none = missing.length === 0 ? "" : `「${cut(title)}」里没有${quoted(missing)}。这一列有：${counted(tally(rows.map((r) => cut(text(r)) || "（空）")))}。`;
    if (missing.length === words.length) return { why: `${none}用这一列里的词再发一次；日期列可以写 2026-09 这样的月份。` };
    rows = [...new Set(found.flat())].sort((a, b) => a - b);
    const years = whens.some((t) => t !== null && t.year === undefined) ? [...new Set(rows.flatMap((r) => time(r)?.year ?? []))].sort() : [];
    read.push(`只用了「${cut(title)}」是${quoted(words.filter((w) => !missing.includes(w)))}的 ${rows.length} 行。${years.length > 1 ? `这些行有 ${years.join("、")} 年的；只要一年，就写 "${years.at(-1)}-09" 这样的月份。` : ""}${none}`);
  }
  if (rule.without.length === 0) return { rows, read };
  // (The words of a column are few and come back: each is folded once.)
  const known = new Map<string, string>();
  const plain = (text: string): string => known.get(text) ?? (known.size < 10_000 && known.set(text, key(text)), key(text));
  const gone = new Set<number>();
  const idle = rule.without.filter((word) => {
    const w = key(word);
    // (What has not the word's first part has it in no way: of 200,000 rows few cells are looked at further.)
    const part = parts(w).trim().split(" ")[0]!;
    const met: number[][] = STANDS.map(() => []);
    for (const r of [...rows, ...spare]) {
      const ways = texts(r).map(plain).filter((t) => t.includes(part)).map((t) => STANDS.findIndex((stands) => stands(t, w)));
      met[Math.min(...ways.filter((way) => way >= 0))]?.push(r);
    }
    const those = met.find((all) => all.length > 0) ?? [];
    for (const r of those) if (!spare.includes(r)) gone.add(r);
    return those.length === 0;
  });
  if (gone.size === rows.length) return { why: `去掉写着${quoted(rule.without)}的，一行都不剩了。without 只写不要的那几行里的词，再发一次。` };
  if (gone.size > 0) read.push(`写着${quoted(rule.without.filter((w) => !idle.includes(w)))}的去掉了 ${gone.size} 行（${rowsSaid([...gone].map(at))}）。`);
  if (idle.length > 0) read.push(`没有一行写着${quoted(idle)}。`);
  return { rows: rows.filter((r) => !gone.has(r)), read };
}

// --- 6. the columns as they are written again ------------------------------------------------------------------------------------------

/** A column as it is written again, its values row by row; `not`: the rows whose cells say something else than it is asked for; `notes`: how some were read. */
type Typed = { column: Column; values: Value[]; not: number[]; notes: string[] };
/** The rows of a column to write: `cells[r]` for each of `rows`. */
type Taken = { title: string; cells: readonly SentCell[]; rows: readonly number[] };

/** Words, each cell as it shows. */
function wordsTyped({ title, cells, rows }: Taken): Typed {
  const texts = rows.map((r) => (isEmpty(cells[r]!) || cells[r]!.lost ? null : wordsOfCell(cells[r]!)));
  const long = rows.filter((_, i) => (texts[i]?.length ?? 0) > CELL_MAX_CHARS);
  return { column: { title, type: "text" }, values: long.length === 0 ? texts : texts.map((t) => t && t.slice(0, CELL_MAX_CHARS)), not: [], notes: long.length === 0 ? [] : [`「${cut(title)}」有 ${long.length} 格太长，一格放不下，只留了前面的 ${CELL_MAX_CHARS} 个字。`] };
}
/** Numbers; null when none of these rows has one. */
function numbersTyped({ title, cells, rows }: Taken, { amounts, percent, unit, notes }: Numbers): Typed | null {
  const read = rows.flatMap((r) => amounts[r] ?? []);
  if (read.length === 0) return null;
  const places = Math.min(DECIMALS_MAX, read.reduce((n, a) => Math.max(n, a.places), 0));
  // What the file holds beyond what it shows is kept; and what it shows with the same decimals everywhere is shown so here.
  const fixed = read.some((a) => exactScale(parseDecimal(a.n)!)! > places) || (places > 0 && read.every((a) => a.places === places));
  return {
    column: { title, type: percent ? "percent" : read.some((a) => a.form === "money") ? "money" : "number", ...(unit === undefined ? {} : { unit }), ...(fixed ? { decimals: places } : {}) },
    values: rows.map((r) => (amounts[r] === undefined ? !cells[r]!.lost && undefined : (amounts[r]?.n ?? null))),
    not: rows.filter((r) => amounts[r] === undefined && !cells[r]!.lost && !isEmpty(cells[r]!)),
    notes,
  };
}
/** Days; null when none of these rows says one with its year. Where none has one, and `month` is given and half the cells say a day, it is a column of months called that: no year is added. */
function daysTyped({ title, cells, rows }: Taken, ways: Days, english: boolean, month?: string): Typed | null {
  const days = rows.map((r) => ways.of(cells[r]!));
  const dated = days.some((d) => d?.day);
  if (!dated && (month === undefined || days.filter((d) => d !== null).length * 2 < rows.filter((r) => !isEmpty(cells[r]!)).length)) return null;
  const values = days.map((d, i) => (dated ? d?.day : d && (english ? MONTHS[d.month - 1]! : `${d.month}月`)) ?? (isEmpty(cells[rows[i]!]!) ? null : undefined));
  const guessed = ways.dayFirst === undefined ? days.findIndex((d, i) => values[i] && (d!.twoWays || ways.yearFirst)) : -1;
  const notes = [
    ...(dated ? [] : [`「${cut(title)}」没有写年份，按月份合在一起，新文件里多了「${month}」一列。`]),
    ...(dated && days.some((d) => d?.timed) ? [`「${cut(title)}」只留了日期，没有留时刻。`] : []),
    ...(guessed < 0 ? [] : [`「${cut(title)}」里的 ${cut(cells[rows[guessed]!]!.text)} 是按 ${values[guessed]} 读的。`]),
  ];
  return { column: dated ? { title, type: "date" } : { title: month!, type: "text" }, values, not: rows.filter((_, i) => values[i] === undefined), notes };
}
/** A column nobody asked about: days when each is one as Excel keeps it, numbers when each is held as one, else its words as they show. */
function asItIs(taken: Taken, numbers: Numbers): Typed {
  const there = taken.rows.filter((r) => !isEmpty(taken.cells[r]!) && !taken.cells[r]!.lost);
  const held = there.every((r) => (taken.cells[r]!.raw !== undefined || /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(taken.cells[r]!.text)) && numbers.amounts[r]) && new Set(there.map((r) => numbers.amounts[r]!.unit)).size <= 1;
  const words = wordsTyped(taken);
  return (held ? numbersTyped(taken, numbers) : null) ?? { ...words, column: { title: taken.title, type: there.length > 0 && there.every((r) => readDate(taken.cells[r]!.text) !== null) ? "date" : "text" } };
}

/** What is averaged where nobody says how rows are put together, by its title. Which it was is always told. */
const AVERAGED = /单价|均价|平均|單價|単価|气温|氣溫|温度|気温|湿度|体温|体重|身高|身長|血压|血圧|心率|年龄|年齢|率$|率\(|比例|占比|评分|評分|得分|分数|満足度|满意度|库存|庫存|在庫|\b(?:unit price|rate|ratio|average|avg|mean|score|rating|temperature|temp|humidity|weight|height|pressure|bpm|age|stock|inventory)\b/;
/** What a line above the table that says what its money is counted in says nothing of. */
const NO_MONEY = /[数數量次率%]|\b(?:qty|quantity|count|number|no|units?|hours)\b/;
const MONTH_TITLE = /^(?:月|月份|month)$/;

/** A table's cells, by column and then by row, and what they say of when it was. */
type Cells = { titles: readonly string[]; cells: SentCell[][]; daysOf(c: number): Days; whenIn(c: number, r: number): Time | null };
/** `days`: how the days of a column are read. */
function cellsOf(titles: readonly string[], cells: SentCell[][], days: (c: number) => Days): Cells {
  const calendar = new Map<number, Days>();
  const daysOf = (c: number): Days => calendar.get(c) ?? (calendar.set(c, days(c)), calendar.get(c)!);
  // (In a column of months 9 is one.)
  const whenIn = (c: number, r: number): Time | null => timeSaid(cells[c]![r]!.text, daysOf(c).of(cells[c]![r]!)) ?? (MONTH_TITLE.test(key(titles[c]!)) ? monthSaid(`${cells[c]![r]!.text}月`) : null);
  return { titles, cells, daysOf, whenIn };
}
const RUNNING_OF = /(?:累[计計]|cumulative|cumsum|running)\s*[(（]([^()（）]*)/gi;
/**
 * `rows` in the order a running total goes: a statement has its newest row on top (`up`), and one in no order at all is put in that of its days.
 * It is the column `first`'s to say, or else the first one's whose every cell says when it was; `along`: there is one.
 */
function inOrder({ titles, cells, daysOf, whenIn }: Cells, rows: readonly number[], first: number | undefined, over: Over): { rows: number[]; up: boolean; along: boolean; read: string[] } {
  const adding = over.columns.some((c) => isRunning({ title: "", type: "number", calc: calcOf(c) }));
  const two = (n = 0): string => String(n).padStart(2, "0");
  const when = (c: number, r: number): string => {
    const t = whenIn(c, r);
    return t === null ? "" : `${t.year ?? "----"}-${two(t.month)}-${two(t.date)} ${daysOf(c).of(cells[c]![r]!)?.clock ?? ""}`;
  };
  for (const c of new Set([...(first === undefined ? [] : [first]), ...cells.keys()])) {
    if (cells[c]!.length === 0 || rows.length === 0 || when(c, rows[0]!) === "") continue;
    const whens = new Map(rows.map((r) => [r, when(c, r)]));
    const order = orderOf([...whens.values()]);
    if (order === null) continue;
    const as = { rows: [...rows], up: order === -1, along: true, read: [] as string[] };
    if (order !== 0 || !adding) return as;
    if ([...whens.values()].some((w) => w.startsWith("-") || w.includes("-00"))) return { ...as, read: [`「${cut(titles[c]!)}」不是按先后排的，累计是按行从上往下加的。`] };
    return { ...as, rows: as.rows.sort((a, b) => (whens.get(a)! < whens.get(b)! ? -1 : whens.get(a)! > whens.get(b)! ? 1 : a - b)), read: [`「${cut(titles[c]!)}」不是按先后排的，行按日期重新排过，再从最早的一行累加。`] };
  }
  return { rows: [...rows], up: false, along: false, read: [] };
}
/** Which cells of a column went into no figure: the numbers of rows `lost`, formulas without their value, and `not`, of something else than `what`. */
const lacks = (title: string, lost: readonly number[], not: readonly number[], what: string, such?: string): string[] => [
  ...(lost.length === 0 ? [] : [`「${cut(title)}」有 ${lost.length} 格是公式，文件里没有存算出来的数（${rowsSaid(lost)}），空着。`]),
  ...(not.length === 0 ? [] : [`「${cut(title)}」有 ${not.length} 格不是${what}（${rowsSaid(not)}${such === undefined ? "" : `，如${quoted([such])}`}），没有算进去。`]),
];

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

/** A table whose rows are chosen: `made`, its columns as they are written, `at`, the number a row is called by. */
type Chosen = Cells & { rows: readonly number[]; made: ReadonlyMap<number, Typed>; at(r: number): number };
/** What a chart puts together: the column of its names, those of its numbers (`worked`: also some that a calc makes), and whether by the month or as parts of a whole. */
type Drawn = { names: number; called: readonly Value[]; values: number[]; worked: boolean; month: boolean; pie: boolean };
/** The totals a person's table has itself: of a column, and those of everything there, a row each; `parts`: the words of those that are of a part. */
type Theirs = { of(c: number, averaged: boolean): "sum" | "avg" | undefined; wholes: Array<{ at: number; n(c: number): string | null }>; parts: string[] };
/**
 * Every figure that comes out of more than one row, and what was in the hands of who made it: a bar with rows of one name, a slice, a total, a
 * running one, an average. It is settled here how each column is put together (`total`), and told what that mixes: other words, sums of other
 * rows, money in and out. For the model to judge: nothing told here is acted on. (Which cells had no number is told with their column: `lacks`.)
 * `along`: the rows go along days, `apart`: the years beside the names.
 */
function figured({ titles, cells, daysOf, rows, made, at }: Chosen, over: Over, chart: Drawn | null, theirs: Theirs | null, along: boolean, apart: number | null): string[] {
  const read: string[] = [];
  const isNumber = (c: number): boolean => made.has(c) && ["number", "money", "percent"].includes(made.get(c)!.column.type);
  const state = (c: number): boolean => isState({ title: titles[c]! });
  // (The balances of four accounts add up; those of one along days do not.)
  const averaged = (c: number): boolean => made.get(c)!.column.type === "percent" || AVERAGED.test(key(titles[c]!)) || (along && state(c));
  const values = chart?.values.filter(isNumber) ?? [];
  const called = chart?.called.map((v) => key(chart.month ? (v || "").slice(0, 7) : v || "")) ?? [];
  const together = chart !== null && (chart.month || new Set(called).size < called.length);
  const timely = together && called.every((n) => n === "" || isTime(n));
  const stated = new Map(over.columns.flatMap((c) => (c.total ? [[loose(c.title as string), c.total]] : [])));
  for (const c of made.keys()) {
    const { column } = made.get(c)!;
    if (!isNumber(c) || (column.calc ?? "") !== "") continue;
    // (The parts of one whole, each there once, are added whatever they are. Of a balance along days the last one is the month's: chart.ts.)
    if (values.includes(c) && chart!.pie && !together && column.type !== "percent") column.total = "sum";
    else if (values.includes(c) && timely && state(c)) delete column.total;
    else column.total ??= theirs?.of(c, averaged(c)) ?? (values.includes(c) && together ? (averaged(c) ? "avg" : "sum") : undefined);
    if (column.total === undefined) delete column.total;
    if (column.total === "avg" && column.decimals !== undefined) column.decimals = Math.max(2, column.decimals);
  }
  const worked = over.columns.map(calcOf).filter((calc) => calc !== "");
  const running = new Set(worked.flatMap((calc) => [...calc.matchAll(RUNNING_OF)].flatMap((m) => titlesIn(m[1]!).map(loose))));
  const own = [...made.keys()].filter((c) => isNumber(c) && (values.includes(c) || made.get(c)!.column.total !== undefined || stated.has(loose(titles[c]!)) || running.has(loose(titles[c]!))));
  const drawn = chart !== null && (together || chart.pie);
  const put = own.filter((c) => (drawn && values.includes(c)) || stated.has(loose(titles[c]!)) || running.has(loose(titles[c]!)));
  const words = (r: number): string => cut(cells[cells.findIndex((of) => of.length > 0 && isWords(of[r]!))]?.[r]!.text ?? cells.find((of) => of.length > 0 && !isEmpty(of[r]!))?.[r]!.text ?? "");
  for (const c of own.filter((c) => !averaged(c))) {
    const ours = made.get(c)!.values;
    const [whole, sum] = [theirs?.wholes.length === 1 ? theirs.wholes[0]! : null, ours.reduce((n, v) => (v ? add(n, parseDecimal(v)!) : n), ZERO)];
    const n = whole?.n(c) ?? null;
    if (n !== null && n !== decimalText(sum)) read.push(`原表第 ${whole!.at} 行的合计，「${cut(titles[c]!)}」写的是 ${said(parseDecimal(n)!)}，一行一行加起来是 ${said(sum)}。`);
    const same = sumsAmong(ours).map((i) => rows[i]!);
    if (same.length > 0) read.push(`${rowsSaid(same.map(at))}（${quoted([...new Set(same.slice(0, FEW).map(words))])}）的「${cut(titles[c]!)}」正好是上面几行加起来的数；要是合计，写 without 去掉。`);
  }
  if (rows.length < 2 || !(put.length > 0 || (drawn && chart.worked) || over.columns.some((c) => calcOf(c) !== "" && (c.total || running.size > 0)))) return read;
  const used = new Set(worked.flatMap((calc) => titlesIn(calc).map(loose)));
  const mixed = mixedIn(new Set([...own, ...cells.keys()].filter((c) => own.includes(c) || c === chart?.names || c === apart || used.has(loose(titles[c]!)))));
  if (together || mixed !== "") read.push(`${together ? "名字相同的行合在一起了。" : "要加在一起的有好几种行。"}${mixed}`);
  if (theirs !== null && theirs.parts.length > 1) read.push(`原表是分开合计的（${quoted(theirs.parts.slice(0, FEW))}），这里算在一起了；只要一种，写 without 去掉别的。`);
  if (together && values.length > 0 && rows.length > FEW) {
    const top = made.get(values[0]!)!.values.map((v, i) => ({ r: rows[i]!, v: v || "0" })).sort((a, b) => Math.abs(Number(b.v)) - Math.abs(Number(a.v))).slice(0, 3);
    read.push(`「${cut(titles[values[0]!]!)}」最大的几行：${top.map(({ r, v }) => `第 ${at(r)} 行「${words(r)}」${said(parseDecimal(v)!)}`).join("、")}。`);
  }
  for (const c of put.filter((c) => !averaged(c))) {
    const [minus, plus] = [(v: Value) => Boolean(v) && Number(v) < 0, (v: Value) => Boolean(v) && Number(v) > 0].map((is) => made.get(c)!.values.filter(is).length);
    if (minus! > 0 && plus! > 0) read.push(`「${cut(titles[c]!)}」里 ${plus} 行是正数、${minus} 行是负数，一起加的；只要一种，就写 only: {"${cut(titles[c]!)}": ["负数"]}（或 "正数"）。`);
  }
  for (const [how, done, other] of [["sum", "加起来的；要平均", "avg"], ["avg", "算的平均；要加起来", "sum"]] as const) {
    const asked = together ? values.filter((c) => made.get(c)!.column.total === how && !stated.has(loose(titles[c]!))) : [];
    if (asked.length > 0) read.push(`${quoted(asked.map((c) => titles[c]!))}是${done}，就在 sheets 的 columns 里写这一列的 total: "${other}"。`);
  }
  return read;

  /** What else tells apart the rows put together: the years first, then words, then numbers there are few of (a type's code). A column that says one thing, or another in every row, mixes nothing. */
  function mixedIn(but: ReadonlySet<number>): string {
    const kinds = [...cells.keys()]
      .filter((c) => !but.has(c) && cells[c]!.length > 0)
      .flatMap((c) => {
        const there = rows.filter((r) => !isEmpty(cells[c]![r]!)).map((r) => cells[c]![r]!);
        const days = there.length > 0 && there.every(isDay);
        const all = tally(days ? there.flatMap((cell) => daysOf(c).of(cell)?.day?.slice(0, 4).concat("年") ?? []) : there.map((cell) => cell.text.trim()), WORDS_MAX);
        // (Read out of its first rows: ten columns of 200,000 numbers would take the time there is for the whole file.)
        const words = !days && there.slice(0, 2_000).some(isWords);
        const few = days || there.every((cell) => isYear(cell.text)) || (words ? all.size <= NAMED_MAX || (all.size <= WORDS_MAX && all.size * 2 <= rows.length) : all.size <= NAMED_MAX && all.size * 2 <= rows.length && there.every((cell) => /^\d+$/.test(cell.text)));
        return all.size < 2 || (!days && all.size === there.length && (!together || all.size > FEW)) || (!words && !few) ? [] : [{ c, all, few, rank: days || there.every((cell) => isYear(cell.text)) ? 0 : words ? 1 : 2 }];
      })
      .sort((a, b) => a.rank - b.rank || a.all.size - b.all.size);
    const told = kinds.filter((k) => k.few).slice(0, 4);
    const others = kinds.filter((k) => !told.includes(k)).map((k) => titles[k.c]!);
    return [told.length > 0 ? `这些行里，${told.map(({ c, all }) => `${cut(titles[c]!)}：${counted(all)}`).join("；")}。` : "", others.length > 0 ? `${quoted(others.slice(0, NAMED_MAX))}也不全一样。` : ""].join("");
  }
}

/** One sheet taken out of the file as `over`, `chart` and `rule` want it. */
function take(at: Found, over: Over, chart: ChartWords | null, rule: Rule, clean: Clean): { sheet: SheetInput; chart: Record<string, unknown> | null; large: boolean; read: string[] } | Refused {
  // 1. The header, and the rows under it.
  const found = settled(at, clean);
  if ("why" in found) return found;
  const { grid, header, at: asked } = found;
  const { lo, hi } = header;
  const block = blockUnder(grid, header, found.headless === true);
  const { lines, cells } = block;
  const every = Array.from({ length: hi - lo + 1 }, (_, k) => lo + k);
  const titleOf = (c: number): string => header.titles[c] || columnLetters(c);
  const column = (title: string): number => [...asked].find(([w]) => key(w.title) === key(title))?.[1] ?? -1;
  const roles = new Map<number, Role>();
  for (const [w, c] of asked) if (!roles.has(c) || roles.get(c) === "any") roles.set(c, w.role);
  const names = [...roles].find(([, role]) => role === "names")?.[0];
  const values = chart === null ? [] : [...new Set(chart.values.map(column))].filter((c) => c >= 0);
  const read: string[] = [];

  // 2. Every column from all its cells, when it is first looked at.
  const english = languageOf([grid.name, ...header.titles]) === "en";
  const comma = commaDecimals(cells.flatMap((column) => column.slice(0, 2_000))) ?? grid.semicolons;
  const signed = new Set(rule.only.filter((o) => o.words.every((w) => SIGNS.includes(w))).map((o) => column(o.title)));
  const isNumbers = (c: number): boolean => roles.get(c) === "number" || roles.get(c) === "calc" || signed.has(c);
  const counts = new Map<number, Read>();
  const readOf = (c: number): Read => {
    if (!counts.has(c)) {
      const all = beside(c) ? found.all : null;
      counts.set(c, understood(titleOf(c), cells[c]!, comma, isNumbers(c), countedIn(titleOf(c)) ?? found.units.get(c) ?? all));
    }
    return counts.get(c)!;
  };
  const beside = (c: number): boolean => isNumbers(c) && !NO_MONEY.test(key(titleOf(c)));
  const sheet = cellsOf(cells.map((_, c) => titleOf(c)), cells, (c) => daysIn(cells[c]!, comma, !english, roles.get(c) !== "calc"));
  const { daysOf, whenIn } = sheet;
  /** Cell `from` of a column said again in row `to`. */
  const copy = (c: number, from: number, to: number): void => {
    cells[c]![to] = cells[c]![from]!;
    const amounts = counts.get(c)?.amounts;
    if (amounts !== undefined) amounts[to] = amounts[from];
  };

  // 3. A merge: a word or a day is every row's it covers, an amount the first one's alone. (A year is a day, and what rows are chosen by is a word.)
  const down = grid.merges.filter((m) => m.bottom > m.top && m.column >= lo && m.column <= hi && m.bottom > header.at);
  const place = new Map(down.length === 0 ? [] : lines.map((l, r) => [l.at, r]));
  const chooses = new Set(rule.only.map((o) => column(o.title)));
  for (const m of down) {
    const [c, top] = [m.column, place.get(m.top)];
    const role = roles.get(c) ?? "any";
    if (top === undefined || (isNumbers(c) && readOf(c).amounts.some(isAmount))) continue;
    if (role === "any" && !chooses.has(c) && isAmount(amountOf(cells[c]![top]!, { asked: true })) && !cells[c]!.every((cell) => isEmpty(cell) || isYear(cell.text))) continue;
    for (let row = m.top + 1; row <= m.bottom; row++) if (place.has(row)) copy(c, top, place.get(row)!);
  }

  // 4. Which rows are lines; and what is written once above several of them: a name, or the word they are chosen by.
  const numbers = new Map([...roles].flatMap(([c, role]) => (role === "number" || role === "calc" ? [[c, readOf(c)] as const] : [])));
  let { data, totals, below, ...rest } = sorted(block, header, numbers, names, (row) => down.some((m) => m.top < row && m.bottom >= row));
  if (data.length === 0) return { why: `文件里「${cut(header.titles.find((t) => t !== "") ?? "")}」这些列名下面没有数据。用 read_file 看看数据在哪几列下面，用那里的列名再发一次。` };
  const ats = (rows: readonly number[]): number[] => rows.map((r) => lines[r]!.at);
  /** (Also a name alone in a row of its own, above those it is for. The last row alone may be a total; and a column that is nearly full has holes, not names written once.) */
  const fill = (c: number): void => {
    const [bare, above] = [data.filter((r) => isEmpty(cells[c]![r]!)), [...data, ...rest.heads].sort((a, b) => a - b).filter((r) => !isEmpty(cells[c]![r]!))];
    if (bare.length === 0 || !(above[0]! < bare[0]!) || (bare.length === 1 && bare[0] === data.at(-1)) || !(bare.length * 4 >= data.length || data.every((r) => isEmpty(cells[c]![r]!) || isDay(cells[c]![r]!)))) return;
    let k = 0;
    for (const r of bare) {
      while (above[k + 1]! < r) k++;
      copy(c, above[k]!, r);
    }
    read.push(`「${cut(titleOf(c))}」有 ${bare.length} 行是空的（${rowsSaid(ats(bare))}），算作和上面一行相同。`);
  };
  /** The column of years nearest to one of months, for a month without its year. */
  const years = new Map<number, number | null>();
  const yearsOf = (c: number): number | null => {
    if (!years.has(c)) {
      const beside = every.filter((y) => y !== c && data.some((r) => !isEmpty(cells[y]![r]!)) && data.every((r) => isEmpty(cells[y]![r]!) || isYear(cells[y]![r]!.text)));
      years.set(c, beside.sort((a, b) => Math.abs(a - c) - Math.abs(b - c))[0] ?? null);
      if (beside.length > 0 && !chooses.has(beside[0]!)) fill(beside[0]!);
    }
    return years.get(c)!;
  };
  /** When row `r` was, by column `c`, and by the years beside it. */
  const timeOf = (c: number, r: number): Time | null => {
    const when = whenIn(c, r);
    const y = when === null || when.year !== undefined ? null : yearsOf(c);
    return y === null ? when : { ...when, ...timeSaid(cells[y]![r]!.text, null) };
  };
  for (const c of new Set([...(names === undefined ? [] : [names]), ...chooses])) if (!isNumbers(c)) fill(c);

  // 5. The rows the model wants.
  const picked = rule.only.length + rule.without.length > 0;
  if (picked) {
    const choice = (title: string): Choice => {
      const c = column(title);
      return { title: titleOf(c), text: (r) => cells[c]![r]!.text, number: (r) => readOf(c).amounts[r]?.n, time: (r) => timeOf(c, r), day: (w) => daysOf(c).of({ text: w }) };
    };
    const got = chosen(rule, data, [...totals.map((t) => t.r), ...below], choice, (r) => every.map((c) => cells[c]![r]!.text), (r) => lines[r]!.at);
    if ("why" in got) return got;
    data = got.rows;
    read.push(...got.read);
    const used = new Set(data);
    [totals, below] = [totals.filter((t) => !used.has(t.r)), below.filter((r) => !used.has(r))];
  }
  // Of which money a column is, or whether of percents, these rows say.
  const settledOf = new Map<number, Numbers>();
  const numbersOf = (c: number): Numbers => {
    if (!settledOf.has(c)) settledOf.set(c, agreed(readOf(c), data));
    return settledOf.get(c)!;
  };
  // A month of one year is another than that of the next: where there are more, the names say which.
  const named = names === undefined ? [] : data.filter((r) => !isEmpty(cells[names]![r]!));
  const bare = names !== undefined && named.length > 0 && whenIn(names, named[0]!)?.year === undefined && named.every((r) => whenIn(names, r)?.month !== undefined);
  if (bare && new Set(named.map((r) => timeOf(names, r)!.year)).size > 1) {
    for (const r of named) cells[names]![r] = { text: dated(cells[names]![r]!.text, timeOf(names, r)!, english) };
    read.push(`「${cut(titleOf(names))}」和「${cut(titleOf(yearsOf(names)!))}」合成了一个名字，如「${cells[names]![named[0]!]!.text}」。`);
  }
  const order = inOrder(sheet, data, names, over);
  data = order.rows;
  read.push(...order.read);
  // (Hours written as a clock says them are no numbers, and nobody's to make into some.)
  for (const [c] of numbers) {
    const clock = data.find((r) => /^\d+:\d{2}(?::\d{2})?$/.test(cells[c]![r]!.text.trim()));
    if (clock !== undefined && !data.some((r) => isAmount(numbersOf(c).amounts[r]))) return { why: `「${cut(titleOf(c))}」里写的是 ${cells[c]![clock]!.text.trim()} 这样的时长，不是数，没法加也没法画。请对方把这一列改成小时数（7:30 写成 7.5）再发一次文件；或者用别的列。` };
  }
  // 6. The columns to write: of a sheet too large those asked for alone. (A column merged into the one at its left is none.)
  const large = data.length * every.length > SENT_CELLS_MAX || data.reduce((n, r) => every.reduce((m, c) => m + cells[c]![r]!.text.length, n), 0) > SENT_CHARS_MAX;
  const columns = every.filter((c) => roles.has(c) || (!large && (header.titles[c] || data.some((r) => !isEmpty(cells[c]![r]!)))));
  if (large && (chart === null || over.columns.some((c) => calcOf(c) !== ""))) return { why: tooLarge(data.length, every.length) };
  const made = new Map<number, Typed>();
  let months: Typed | null = null;
  // (Names that are months already are put together as they are.)
  let by = chart?.month === true && !(names !== undefined && named.every((r) => whenIn(names, r)?.month !== undefined && whenIn(names, r)!.date === undefined));
  for (const c of columns) {
    const [role, taken] = [roles.get(c) ?? "any", { title: titleOf(c), cells: cells[c]!, rows: data }];
    const month = english ? "Month" : "月份";
    const days = ["names", "day", "calc"].includes(role) ? daysTyped(taken, daysOf(c), english, role === "names" && by ? (header.titles.some((x) => key(x) === key(month)) ? `${month} (2)` : month) : undefined) : null;
    const sums = role === "number" || (role === "calc" && days === null) ? numbersTyped(taken, numbersOf(c)) : null;
    let typed: Typed = sums ?? (role === "any" ? asItIs(taken, numbersOf(c)) : wordsTyped(taken));
    if (days?.column.type === "text") [months, by] = [days, false];
    else if (days !== null && (role === "day" || days.not.length === 0 || (role === "names" && by && days.not.length * 2 <= data.length))) typed = days;
    made.set(c, typed);
    const { not, notes } = (c === names && months) || typed;
    const what = typed === sums ? `${numbersOf(c).apart === null ? "" : `${numbersOf(c).apart}的`}数` : "完整的日期";
    read.push(...lacks(titleOf(c), ats(data.filter((r) => cells[c]![r]!.lost || (cells[c]![r]!.raw === "" && typed === sums))), ats(not), what, cells[c]![not[0]!]?.text), ...notes);
  }

  // What was used, and what was left out: before what was found on the way.
  const isNumber = (c: number): boolean => ["number", "money", "percent"].includes(made.get(c)!.column.type);
  read.unshift(`用的是「${cut(grid.name)}」表：${found.headless ? "没有列名，用 A、B、C 当列名" : `列名在第 ${header.at} 行`}，数据 ${data.length} 行（第 ${lines[data.reduce((a, b) => Math.min(a, b))]!.at} 到 ${lines[data.reduce((a, b) => Math.max(a, b))]!.at} 行）。`);
  if (found.nameless) read.push(`名字那一列没有列名，用的是 ${titleOf(names!)} 列。`);
  for (const [w, c] of asked) {
    const others = header.own.flatMap((t, x) => (x !== c && t !== "" && loose(t) === loose(w.title) ? [x] : []));
    if (others.length > 0) read.push(`列名「${cut(w.title)}」对上了 ${others.length + 1} 列，用的是「${cut(titleOf(c))}」；另外的是${quoted(others.slice(0, FEW).map(titleOf))}。`);
  }
  if (found.all !== null) {
    const of = columns.filter((c) => isNumber(c) && beside(c) && countedIn(titleOf(c)) === null && !found.units.has(c));
    read.push(`表上面写着单位是${cut(found.all.unit)}${of.length > 0 ? `，算作${quoted(of.map(titleOf))}的单位；不是就在 columns 里写这一列的 unit` : ""}。`);
  }
  const words = [...new Set(totals.flatMap((t) => t.word || []))].slice(0, FEW);
  if (totals.length > 0) read.push(`${rowsSaid(ats(totals.map((t) => t.r)))}是合计或平均${words.length > 0 ? `（${quoted(words)}）` : ""}，没有当成数据。`);
  if (below.length > 0) read.push(`${rowsSaid(ats(below))}在最后的合计下面，或者空行下面，和上面的行不一样，没有当成数据。`);
  const notes = [...found.notes, ...block.notes, ...rest.notes].sort((a, b) => a.at - b.at);
  if (notes.length > 0) read.push(`${rowsSaid(notes.map((n) => n.at))}是小标题或备注（如${quoted([notes[0]!.text])}），没有当成数据。`);
  if (block.end !== undefined) read.push(`第 ${block.end} 行起是另一张表，没有算进去。`);
  if (grid.hidden.rows + grid.hidden.columns > 0) read.push(`文件里隐藏的 ${[[grid.hidden.rows, "行"], [grid.hidden.columns, "列"]].flatMap(([n, what]) => (n ? [`${n} ${what}`] : [])).join("、")}没有读。`);

  // And every figure out of more than one of these rows.
  /** Their own total of a column: of everything, before the average below it, before a part's. A formula speaks for its own column. */
  const totalOf = (c: number, averaged: boolean): "sum" | "avg" | undefined => {
    const all = [...totals].reverse().flatMap((t) => {
      const how = lines[t.r]!.adds?.find(([x]) => x === c)?.[1] ?? t.kind;
      return how !== null && isAmount(numbersOf(c).amounts[t.r]) && (how === "avg" || !averaged) ? [{ how, rank: (t.whole ? 2 : 0) + (how === "sum" ? 1 : 0) }] : [];
    });
    return (all.find((t) => t.rank === 3) ?? all.find((t) => t.rank === 2) ?? all[0])?.how;
  };
  const sums = totals.filter((t) => t.kind === "sum" && !t.figure);
  const theirs: Theirs = {
    of: totalOf,
    wholes: picked ? [] : sums.filter((t) => t.whole).map(({ r }) => ({ at: lines[r]!.at, n: (c) => (numbers.has(c) ? (numbersOf(c).amounts[r]?.n ?? null) : null) })),
    parts: picked ? [] : [...new Set(sums.filter((t) => !t.whole).map((t) => t.word))].filter((w) => !["", "小计", "小計", "subtotal"].includes(key(w)) && !isTime(key(w).replace(/(?:合计|小计|合計|小計|計|total)$/, ""))),
  };
  const drawn = chart === null || names === undefined ? null : { names, called: (months ?? made.get(names)!).values, values, worked: chart.values.some((v) => column(v) < 0), month: by, pie: chart.pie };
  const facts = figured({ ...sheet, rows: data, made, at: (r) => lines[r]!.at }, over, drawn, theirs, order.along, names === undefined ? null : (years.get(names) ?? null));
  read.push(...facts);
  if (chart !== null && names !== undefined && !by && made.get(names)!.column.type === "date" && tally(made.get(names)!.values.map((v) => (v || "").slice(0, 7))).size > 1) read.push('图上一天一个；要按月合起来，chart 里写 by: "month"。');
  if (chart !== null || facts.length > 0) read.push(lookSaid(chart !== null));

  const typed = columns.flatMap((c) => (c === names && months !== null ? [made.get(c)!, months] : [made.get(c)!]));
  const exact = (title: string): string => (column(title) < 0 ? title : titleOf(column(title)));
  const table = laidOver({ name: grid.name, columns: typed.map((t) => t.column), rows: data.map((_, i) => typed.map((t) => t.values[i])), ...(order.up ? { up: true } : {}) }, over, clean, chart !== null, exact);
  if ("why" in table) return table;
  return {
    sheet: table.sheet,
    chart: chart === null ? null : { ...chart.asked, labels: months?.column.title ?? exact(chart.labels), values: chart.values.map(exact), by: by ? "month" : chart.month ? undefined : chart.asked.by },
    large,
    read: [...read, ...table.read],
  };
}
/** A month or a day with its year: 「2025年1月」, `Jan 2025`; a day so that its column still reads it as one. */
function dated(text: string, { year, month, date }: Time, english: boolean): string {
  if (year === undefined) return text;
  if (date !== undefined) return `${year}-${String(month).padStart(2, "0")}-${String(date).padStart(2, "0")}`;
  return english ? `${MONTHS[month! - 1]!} ${year}` : `${year}年${month}月`;
}

// --- columns laid over a table ------------------------------------------------------------------------------------------------------

/**
 * A table with the columns of `over`: one it has gets what is stated of it (`total`, `unit`, `decimals`), one it has not is added and has to have
 * a `calc`, for nobody wrote its cells; it takes the place of a column of exactly its title and of no other. `exact`: the title a word means.
 */
function laidOver(base: SheetInput, over: Over, clean: Clean, drawn = false, exact: (title: string) => string = asIs): { sheet: SheetInput; read: string[] } | Refused {
  const columns = base.columns.map((c) => ({ ...c }) as Record<string, unknown>);
  const placeOf = (title: string): number => {
    const same = columns.findIndex((c) => key(c.title as string) === key(exact(title)));
    return same >= 0 ? same : columns.findIndex((c) => loose(c.title as string) === loose(title));
  };
  const missing: string[] = [];
  const read: string[] = [];
  for (const { title, type, ...stated } of over.columns) {
    const calc = calcOf(stated);
    const given = Object.fromEntries(Object.entries(stated).filter(([k, v]) => k !== "calc" && v !== undefined && v !== null && v !== ""));
    if (calc === "") {
      const c = placeOf(title as string);
      if (c < 0) missing.push(title as string);
      else columns[c] = { ...columns[c], ...given };
      continue;
    }
    // (A column is worked out from others by the titles as they stand in the file.)
    const named = calc.replace(/([[［])([^\]］]*)([\]］])/g, (whole, open: string, t: string, close: string) => (placeOf(clean(t).trim()) < 0 ? whole : `${open}${columns[placeOf(clean(t).trim())]!.title as string}${close}`));
    const c = columns.findIndex((x) => key(x.title as string) === key(title as string));
    columns[c < 0 ? columns.length : c] = { title: columns[c]?.title ?? title, type, ...given, calc: named };
    if (c >= 0) read.push(`「${cut(title as string)}」这一列原来就有，换成了按 calc 算的。`);
  }
  if (missing.length > 0 && drawn) read.push(`表里没有${quoted(missing)}这${missing.length > 1 ? "几" : "一"}列，没有写进去；要加的列写 calc，由系统算。`);
  else if (missing.length > 0) return { why: `表里没有${quoted(missing)}这${missing.length > 1 ? "几" : "一"}列。要加的列写 calc，由系统算；有的列：${listed(columns.map((c) => c.title as string))}。` };
  return { sheet: { ...base, columns: columns as SheetInput["columns"] }, read };
}

/** The tables `asked` names of a file somebody sent: an entry of `sheets` with its rows goes on as it is, every other is a table of the file with its columns laid over; none at all is the table the chart names. */
export function sentTables(file: SentFile, asked: Asked, clean: Clean = asIs): SentTables | Refused {
  const chart = asked.chart === undefined ? null : chartWords(asked.chart, clean);
  const items: unknown[] = Array.isArray(asked.sheets) && asked.sheets.length > 0 ? asked.sheets : [{}];
  if (chart === null && !(Array.isArray(asked.sheets) && asked.sheets.length > 0)) return { why: CHART_SHAPE };
  const rule = ruleOf(asked, clean);
  if (rule === null) return { why: ONLY_SHAPE };
  const all = gridsOf(file);
  if (all === null || all === "long") return { why: all === null ? NOT_READ : TOO_LONG };
  const grids = all.filter((g) => g.size > 0);
  if (grids.length === 0) return { why: NOTHING_IN_IT };
  const out: SentTables = { sheets: [], by: [], chart: null, large: false, read: [] };
  const used = new Set<string>();
  for (const item of items) {
    out.by.push(withoutRows(item) ? "theirs" : "model");
    if (!withoutRows(item)) {
      out.sheets.push(item);
      continue;
    }
    const over = overOf(item as Record<string, unknown>, clean);
    // (Of several sheets asked for, the chart is of the first that has its words.)
    let drawn = out.chart === null ? chart : null;
    const looked = (c: ChartWords | null) => find(grids, over.name, wantedOf(over, (drawn = c), rule, clean), clean);
    let got = looked(drawn);
    if ("why" in got && drawn !== null && items.length > 1) got = looked(null);
    if ("why" in got) return got;
    const table = take(got, over, drawn, rule, clean);
    if ("why" in table) return table;
    if (table.large && items.length > 1) return { why: tooLarge(table.sheet.rows.length, table.sheet.columns.length) };
    if (table.chart !== null) out.chart = { asked: table.chart, of: out.sheets.length };
    out.large ||= table.large;
    out.read.push(...table.read);
    // (A name of the model's own is the new sheet's, where there is no other it could mean.)
    if (over.name !== "" && !grids.some((g) => key(g.name) === key(over.name))) {
      if (grids.length === 1) table.sheet.name = over.name;
      else out.read.push(`文件里没有叫「${cut(over.name)}」的表。`);
    }
    out.sheets.push(table.sheet);
    used.add(got.grid.name);
  }
  const left = grids.map((g) => g.name).filter((n) => !used.has(n));
  if (left.length > 0) out.read.push(`文件里的${quoted(left.slice(0, FEW))}${left.length > FEW ? `等 ${left.length} 张` : ""}表没有放进新文件。`);
  return out;
}

type Stored = { name: string; columns: readonly unknown[]; rows: readonly unknown[] };
/** A table made of theirs is drawn or added up again: in the order it goes, and with all that is to be told of its figures, as when it was made. */
function again(sheet: SheetInput, over: Over, chart: ChartWords | null): string[] {
  const titles = sheet.columns.map((c) => String(c.title));
  const cells = sheet.columns.map((c, i) => (calcOf(c) !== "" ? [] : sheet.rows.map((row): SentCell => ({ text: word(row[i], asIs) }))));
  const view = cellsOf(titles, cells, (c) => daysIn(cells[c]!, false, true, true));
  const at = (title: string): number => [key, loose].map((as) => titles.findIndex((t) => as(t) === as(title))).find((c) => c >= 0) ?? -1;
  const order = inOrder(view, [...sheet.rows.keys()], chart === null ? undefined : at(chart.labels), over);
  const valued = (v: unknown): Value => (v === undefined || v === false ? v : ((n) => (n === null ? null : decimalText(n)))(readNumber(v)));
  const made = new Map(sheet.columns.flatMap((c, i): Array<[number, Typed]> => (calcOf(c) !== "" ? [] : [[i, { column: c as Column, values: order.rows.map((r) => valued(sheet.rows[r]![i])), not: [], notes: [] }]])));
  const values = chart?.values.map(at) ?? [];
  const drawn = chart === null ? null : { names: at(chart.labels), called: order.rows.map((r) => word(sheet.rows[r]![at(chart.labels)], asIs)), values: values.filter((c) => made.has(c)), worked: values.some((c) => !made.has(c)), month: chart.month, pie: chart.pie };
  const told = [...made].flatMap(([c, { values: all }]) => lacks(titles[c]!, all.flatMap((v, i) => (v === false ? [i + 1] : [])), all.flatMap((v, i) => (v === undefined ? [i + 1] : [])), "一个数"));
  const facts = figured({ ...view, rows: order.rows, made, at: (r) => r + 1 }, over, drawn, null, order.along, null);
  sheet.rows = order.rows.map((r) => sheet.rows[r]!);
  if (order.up) sheet.up = true;
  return [...order.read, ...told, ...facts, ...(chart !== null || facts.length > 0 ? [lookSaid(chart !== null)] : [])];
}
/** The same of a table made here; every sheet not named stays. `theirs`: whose its numbers are. */
export function madeOver(made: readonly Stored[], asked: Asked, theirs: Author, clean: Clean = asIs): { sheets: unknown[]; by: Author[]; read: string[] } | Refused {
  const rule = ruleOf(asked, clean);
  if (rule === null) return { why: ONLY_SHAPE };
  const has = (s: Stored, title: string): number => [key, loose].map((as) => s.columns.findIndex((c) => isRecord(c) && as(String(c.title)) === as(title))).find((c) => c >= 0) ?? -1;
  const read: string[] = [];
  const sheets: unknown[] = [];
  const ruled = made.filter((s) => rule.only.every((o) => has(s, o.title) >= 0));
  if (ruled.length === 0) return { why: `这张表里没有${quoted(rule.only.map((o) => o.title))}这一列。有的列：${listed(made.flatMap((s) => s.columns.flatMap((c) => (isRecord(c) ? [String(c.title)] : []))))}。要用原来文件里的列，from 写原来的文件。` };
  for (const s of made) {
    const cell = (r: number, c: number): unknown => (s.rows[r] as unknown[])[c];
    const choice = (title: string): Choice => {
      const c = has(s, title);
      const text = (r: number): string => word(cell(r, c), asIs);
      return { title, text, number: (r) => (typeof cell(r, c) === "string" ? undefined : text(r) || null), time: (r) => timeSaid(text(r), dayOf({ text: text(r) })), day: (w) => dayOf({ text: w }, { digits: true }) };
    };
    const got = rule.only.length + rule.without.length === 0 || !ruled.includes(s) ? null : chosen(rule, s.rows.map((_, r) => r), [], choice, (r) => s.columns.map((_, c) => word(cell(r, c), asIs)), (r) => r + 1);
    if (got !== null && "why" in got) return got;
    read.push(...(got?.read ?? []));
    sheets.push(got === null ? s : { ...s, rows: got.rows.map((r) => s.rows[r]) });
  }
  const by: Author[] = made.map(() => theirs);
  const chart = asked.chart === undefined ? null : chartWords(asked.chart, clean);
  const overs = new Map<number, Over>();
  const named = (s: Stored, name: string): boolean => name !== "" && key(s.name) === key(sheetName(name, 0, new Set()));
  for (const item of Array.isArray(asked.sheets) ? asked.sheets : []) {
    const over = isRecord(item) ? overOf(item, clean) : { name: "", columns: [] };
    let at = made.findIndex((s) => named(s, over.name));
    if (!withoutRows(item)) {
      if (at < 0) at = sheets.length;
      [sheets[at], by[at]] = [item, "model"];
      continue;
    }
    if (at < 0) {
      const wanted = wantedOf(over, chart, rule, clean).filter((w) => !w.spare);
      const fits = made.flatMap((s, k) => (wanted.every((w) => has(s, w.title) >= 0) ? [k] : []));
      if (fits.length > 1) return { why: `这个文件里有 ${fits.length} 张表都有这些列：${listed(fits.map((k) => made[k]!.name))}。没有写用哪一张，所以没有做。在 sheets 里写上 name 再发一次。` };
      at = fits[0] ?? 0;
    }
    const laid = laidOver(sheets[at] as SheetInput, over, clean, chart !== null);
    if ("why" in laid) return laid;
    sheets[at] = laid.sheet;
    overs.set(at, over);
    read.push(...laid.read);
  }
  for (const [k, sheet] of sheets.entries()) {
    if (by[k] !== "theirs") continue;
    const drawn = chart !== null && [chart.labels, ...chart.values].every((t) => has(sheet as Stored, t) >= 0) ? chart : null;
    if (drawn === null && !overs.has(k)) continue;
    const own = { ...(sheet as SheetInput), columns: (sheet as SheetInput).columns.map((c) => ({ ...c })) };
    read.push(...again(own, overs.get(k) ?? { name: "", columns: [] }, drawn));
    sheets[k] = own;
  }
  return { sheets, by, read };
}
