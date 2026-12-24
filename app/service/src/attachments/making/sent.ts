import { isRecord } from "../../record.ts";
import { CHART_SHAPE, MONTHS } from "./chart.ts";
import { add, decimalText, exactScale, parseDecimal, ZERO } from "./decimal.ts";
import { amountOf, byLetters, cellAt, commaDecimals, dayOf, dayWaysOf, gridsOf, isEmpty, isMonthName, unitsApart, wordsOfCell, type Amount, type Grid, type SentCell, type SentFile, type SentRow } from "./sent-cells.ts";
import { cellText, columnLetters, DECIMALS_MAX, isWritten, key, languageOf, readDate, said, sheetName, shortenCell, SOURCE, type Author, type Column } from "./table.ts";

/**
 * A table out of a file somebody sent (docs/design/2026-12-24-own-chart.md): `send_file`'s `from` names their workbook or delimited text, the
 * model names columns by the words in its header, and what comes out is what it would have had to type, for the same check, arithmetic and
 * writer as any table made here (table.ts, chart.ts, xlsx.ts).
 *
 * Which rows count is the model's to say (`only`, `without`): it has read the sheet and the request. Left out here is only what is as good as
 * certain — a cell that is a total's word, a formula that adds up the rows above — and that is said by row number. What was added together is
 * told with it, and so is a number that equals the sum of those above it: said, never acted on. A column nobody asked about is copied as it
 * shows. What says no number is empty; no value is guessed.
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

/** A cell for `checkTable`: undefined where theirs says something that could not be read, null where it says nothing. */
type Value = string | null | undefined;
/** A table as the model would have written it: `checkTable`'s input. */
type SheetInput = { name: string; columns: Array<Column | Record<string, unknown>>; rows: Value[][] };
/** What the model wrote of the tables it wants. */
type Asked = { sheets?: unknown; chart?: unknown; only?: unknown; without?: unknown };
/** `sheets`: one for each asked for, and `by` whom each is. `chart`: what to draw, by the titles in the file, and of which sheet. `large`: that sheet has only the columns it is drawn from. */
export type SentTables = { sheets: unknown[]; by: Author[]; chart: { asked: Record<string, unknown>; of: number } | null; large: boolean; read: string[] };
type Refused = { why: string };

// What the model is told: facts, never a sentence to repeat.
const NOTHING_IN_IT = "这个文件里没有找到表格。";
const NOT_READ = "这个文件的内容读不成表格。";
const tooLarge = (rows: number, columns: number): string => `这张表有 ${rows} 行 ${columns} 列，太大了，整张表没法重新写进一个新文件；能做的是从里面画图（写 chart），不能加列。`;
const LOOK = '看一下：算在一起的是不是都该算，图上的名字是不是都是要画的东西（不是合计、平均、备注）。不是就用同一个 name 再发一次，会换掉这一张：只留要的行写 only，如 {"column": "类型", "words": ["支出"]}；去掉不要的行写 without，如 ["小计"]。都对就不用再发。';
const ONLY_SHAPE = 'only 要写成 {"column": "列名", "words": ["那一列里要留下的词"]}。';
/** `only` or `without` beside rows the model wrote itself. */
export const ONLY_OF_FROM = "only 和 without 是从 from 写的那个文件里挑行用的。rows 是你自己写的，就只写要的那些行，不写 only 和 without。";

const cut = (s: string): string => shortenCell(s.replace(/\s+/g, " ").trim(), 20);
const quoted = (texts: readonly string[]): string => texts.map((t) => `「${cut(t)}」`).join("");
const listed = (names: readonly string[], most = NAMED_MAX): string => names.slice(0, most).map(cut).join("、") + (names.length > most ? " 等" : "");
const rowsSaid = (ats: readonly number[]): string => `第 ${ats.slice(0, FEW).join("、")}${ats.length > FEW ? ` 等 ${ats.length}` : ""} 行`;
function tally<T>(items: Iterable<T>): Map<T, number> {
  const count = new Map<T, number>();
  for (const x of items) count.set(x, (count.get(x) ?? 0) + 1);
  return count;
}
const commonest = <T>(count: ReadonlyMap<T, number>): Array<[T, number]> => [...count].sort((a, b) => b[1] - a[1]);
const most = <T>(items: Iterable<T>): T | undefined => commonest(tally(items))[0]?.[0];
/** How many rows have each word: 「支出 3 行、收入 1 行」. */
const counted = (words: ReadonlyMap<string, number>): string => commonest(words).slice(0, 8).map(([w, n]) => `${cut(w)} ${n} 行`).join("、") + (words.size > 8 ? ` 等 ${words.size} 种` : "");

// --- what is asked for -----------------------------------------------------------------------------------------------------------

/** What a column is asked for as: a chart's names or its numbers, or by what a column laid over the table says of itself. */
type Role = "names" | "number" | "calc" | "day" | "words" | "any";
type Wanted = { title: string; role: Role };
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
/** `only` and `without`, beside the chart or inside it or an entry of `sheets`, where they mean the same. Null when `only` names no column or no word. */
function ruleOf(asked: Asked, clean: Clean): Rule | null {
  const places = [asked, asked.chart, ...(Array.isArray(asked.sheets) ? asked.sheets : [])].filter(isRecord);
  const only = places.map((p) => p.only).find((v) => v !== undefined && v !== null && v !== "");
  const pairs = only === undefined ? [] : !isRecord(only) ? [["", only]] : only.column !== undefined ? [[only.column, only.words]] : Object.entries(only);
  const rule = { only: pairs.map(([title, words]) => ({ title: word(title, clean), words: wordsIn(words, clean) })), without: places.flatMap((p) => wordsIn(p.without, clean)) };
  return rule.only.some((o) => o.title === "" || o.words.length === 0) ? null : rule;
}
/** Whether an entry of `sheets` leaves its rows to the file `from` names. */
export const withoutRows = (item: unknown): boolean => isRecord(item) && !(Array.isArray(item.rows) && item.rows.length > 0);
const overOf = (item: Record<string, unknown>, clean: Clean): Over => ({
  name: word(item.name, clean),
  columns: (Array.isArray(item.columns) ? item.columns : []).filter(isRecord).map((c) => ({ ...c, title: word(c.title, clean) })),
});
const calcOf = (column: Record<string, unknown>): string => (typeof column.calc === "string" ? column.calc.trim() : "");
const titlesIn = (calc: string): string[] => [...calc.matchAll(/[[［]([^\]］]*)[\]］]/g)].map((m) => m[1]!.trim());

/** Every word that has to stand in the header: a column worked out by `calc` needs those it is worked out from. */
function wantedOf(over: Over, chart: ChartWords | null, rule: Rule, clean: Clean): Wanted[] {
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
  for (const o of rule.only) put(o.title, "any");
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
      const missing = wanted.filter((w) => !at.has(w));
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
const isYear = (cell: SentCell): boolean => /^(?:19|20)\d{2}\s*年?度?$/.test(cell.text.trim());
/** The headers by their looks, where no word says them: the first row of words alone above something else. */
function headersByLooks(grid: Grid, clean: Clean): Header[] {
  for (let i = 0; i < Math.min(grid.size - 1, 50); i++) {
    const there = grid.row(i).cells.filter((c) => !isEmpty(c));
    if (there.length >= 2 && there.some(isWords) && there.every((c) => isWords(c) || isYear(c))) return headersAt(grid, i, clean);
  }
  return [];
}
/** A name for a column nobody gave a title: its letter. */
const letterIndex = (title: string): number => [...(/^([a-z]{1,2})\s*(?:列|column|col)?$/.exec(key(title))?.[1] ?? "")].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 96, 0) - 1;
/** `grid` with its columns called by their letters, or none called: under the header its looks say, or from its first row of two cells or more. */
function lettered(grid: Grid, wanted: readonly Wanted[], clean: Clean): Found | null {
  const at = new Map(wanted.map((w) => [w, letterIndex(w.title)]));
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
  const missing = wanted.filter((w) => among.every((g) => headerFor(g, [w], clean) === null));
  const what = missing.length > 0 ? `文件里没有对上${quoted(missing.map((w) => w.title))}这${missing.length > 1 ? "几" : "一"}列` : `${quoted(wanted.map((w) => w.title))}在文件里不在同一张表的列名里`;
  return { why: `${what}。文件里有的列：${titlesSaid(among, clean)}。用文件里的列名再发一次；要加新的列，写 calc。` };
}

/** `found` with its header at its lowest row: a merged title goes down to its last; words alone right below are titles where one of its own has none, else units. */
function settled(found: Found, wanted: readonly Wanted[], clean: Clean): Found | Refused {
  if (found.headless) return found;
  const { grid, header: first } = found;
  const columns = new Set(found.at.values());
  const under = grid.merges.reduce((n, m) => (m.top <= first.at && columns.has(m.column) ? Math.max(n, m.bottom) : n), first.at);
  let header = first;
  for (let i = header.index + 1; i < grid.size; i++) {
    const row = grid.row(i);
    const there = row.cells.slice(0, header.hi + 1).flatMap((cell, c) => (c < header.lo || isEmpty(cell) ? [] : [{ cell, c }]));
    const words = row.at === header.at + 1 && there.length > 0 && there.every(({ cell }) => isWords(cell) || isMonthName(cell.text)) && isEmpty(cellAt(row, header.titles.findIndex((t) => t !== "")));
    if (row.at > under && !words) break;
    const below = row.at <= under || there.some(({ c }) => header.own[c] === "" || header.own[c] === undefined) ? headersAt(grid, i, clean).find((h) => [...columns].every((c) => c >= h.lo && c <= h.hi)) : undefined;
    header = below ?? { ...header, index: i, at: row.at };
  }
  if (header.titles === first.titles) return { ...found, header };
  // Its words are looked for again. One that stands over several columns names none of them.
  const at = new Map<Wanted, number>();
  for (const w of wanted) {
    const c = found.at.get(w)!;
    const now = columnsFor(header, w.title)[0];
    const parts = header.titles.filter((t, k) => t !== "" && k >= c && header.long[k]!.startsWith(`${first.own[c]} `));
    if (now === undefined && parts.length > 0) return { why: `「${cut(w.title)}」下面还分了几列：${listed(parts)}。用这些列名再发一次。` };
    at.set(w, now ?? c);
  }
  return { ...found, header, at };
}

// --- the rows ----------------------------------------------------------------------------------------------------------------------

const SUMS = "合计|总计|共计|总共|一共|合共|总和|合計|総計|總計|共計|總共|總和";
/** A cell that is a total's word: by itself, at its end (「九月合计」), or before what it adds up (「合计金额」, Total sales). */
const TOTAL = new RegExp(
  `(?:${SUMS}|小计|小計|累计|累計)$|^(?:${SUMS})(?:总|總)?(?:金额|金額|数量|數量|费用|費用|支出|收入|成本|人数|件数|数|额|額|值|元|円)$|^(?:计|計|共|总额|總額|総額|sum)$|^(?:[日月年週周]|\\d{1,2}[月日])計$` +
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
  return TOTAL.test(s) ? { kind: "sum", whole: new RegExp(`^(?:[总總総])?(?:${SUMS})|^(?:计|計|共|总额|總額|総額|sum)$|^(?:grand )?total`).test(s), figure: false } : null;
}
const NOTE = /^(?:注|备注|備註|備考|说明|說明|※|\*|note|remark|source|来源|出典|制表|单位)/i;
/** What stands in a column of remarks names no row (「三人合计」). */
const REMARKS = /^(?:备注|備註|備考|メモ|notes?|remarks?|comments?)$/;

/** A row: its place among the sheet's rows, and in the file. */
type Place = { i: number; at: number };
type Total = Place & TotalWord & { word: string };
/** `below`: rows below the last total or an empty row that do not go on as those above do (a budget, what is left). `end`: where another table begins. */
type Rows = { data: Place[]; totals: Total[]; below: Place[]; notes: Array<{ at: number; text: string }>; end?: number };

const holdsAmount = (cell: SentCell): boolean => {
  const a = amountOf(cell, { asked: true });
  return a !== null && a !== "empty";
};
const isDay = (cell: SentCell): boolean => !isEmpty(cell) && dayOf(cell, { digits: true }) !== null;

/** The rows of the table under `header`; `numbers`: the columns asked for as such, `names`: the one whose cells name the rows. */
function rowsUnder(grid: Grid, header: Header, headless: boolean, numbers: ReadonlySet<number>, names: number | undefined): Rows {
  const { lo, hi } = header;
  const out: Rows = { data: [], totals: [], below: [], notes: [] };
  const first = Math.min(hi + 1, ...numbers);
  const naming = (c: number): boolean => c < first || c === names;
  // (Worked out once, and each word looked at once: a sheet may have 200,000 rows.)
  const known = new Map<string, TotalWord | null>();
  const says = (text: string): TotalWord | null => {
    if (!known.has(text)) known.set(text, namesTotal(text));
    return known.get(text)!;
  };
  const [own, telling] = [header.own.map(key), header.titles.map((t, c) => naming(c) && !REMARKS.test(key(t)))];
  let [gap, last, closed] = [false, header.at, false];
  /** The column that has a day in every row of the table, by its first row; null: it is no table of days. */
  let daily: number | null | undefined;
  for (let i = header.index + 1; i < grid.size; i++) {
    const row = grid.row(i);
    const inside = row.cells.slice(0, hi + 1).flatMap((cell, c) => (c < lo || isEmpty(cell) ? [] : [{ cell, c }]));
    // (Between two rows a hidden one is no empty one.)
    gap ||= inside.length === 0 || (row.at > last + 1 && grid.hidden.rows === 0);
    last = row.at;
    if (inside.length === 0) continue;
    // The same header once more, where a page begins.
    if (!headless && inside.length > 1 && inside.every(({ cell, c }) => key(cell.text) === (own[c] ?? ""))) {
      out.notes.push({ at: row.at, text: inside[0]!.cell.text });
      gap = false;
      continue;
    }
    const place = { i, at: row.at };
    const numbered = (): boolean => [...numbers].some((c) => cellAt(row, c).lost === true || holdsAmount(cellAt(row, c)));
    const total = totalOf(inside.filter(({ c }) => telling[c]), inside, numbers, numbered, says);
    if (total !== null) {
      out.totals.push({ ...place, ...total });
      // (Rows between two totals are what the second adds up; in a table of days they would have theirs.)
      if (!daily && total.kind === "sum" && !total.figure) out.data.push(...out.below.splice(0));
      closed = Boolean(daily) || daily === 0 || total.whole;
      continue;
    }
    // A row of words alone after an empty one begins the next table.
    if (gap && inside.length >= 2 && out.data.length + out.totals.length > 0 && inside.every(({ cell }) => isWords(cell))) {
      out.end = row.at;
      break;
    }
    const [one] = inside as [{ cell: SentCell; c: number }];
    const remark = NOTE.test(one.cell.text.trim());
    // (One name alone among three columns or more heads the rows below it, for a picture; a table keeps it, and so does a merge.)
    const alone = inside.length === 1 && hi > lo && !numbers.has(one.c) && !isDay(one.cell) && (gap || remark || (names !== undefined && hi - lo > 1 && !numbered() && !grid.merges.some((m) => m.column >= lo && m.column <= hi && m.top < row.at && m.bottom >= row.at)));
    if (alone || (numbers.size > 0 && (gap || closed || remark) && out.data.length > 0 && !numbered())) {
      out.notes.push({ at: row.at, text: one.cell.text });
      continue;
    }
    daily ??= inside.find(({ cell, c }) => naming(c) && isDay(cell))?.c ?? null;
    // In a table of days a row with its day goes on with it, and one without, under a total or an empty row, does not.
    if (daily !== null) closed = !isDay(cellAt(row, daily)) && (closed || gap);
    if (closed) {
      out.below.push(place);
      continue;
    }
    gap = false;
    out.data.push(place);
  }
  if (out.data.length === 0) {
    // Nothing but such rows (quarters, each the sum of its months above; 总收入, 总支出, 结余) is a table of them; a total above all others is still one.
    const own = out.totals.filter((t) => t.figure || t.word === "" || namesTotal(t.word) === null);
    const rows = new Set<Place>(out.below.length > own.length ? out.below : [...own, ...out.below]);
    return { ...out, data: [...rows].sort((a, b) => a.i - b.i), totals: out.totals.filter((t) => !rows.has(t)), below: [] };
  }
  return out;
}
/** Whether a row is a total: by a word where it has its name, or by a formula that adds up others in a column asked for, or where those have nothing. */
function totalOf(names: ReadonlyArray<{ cell: SentCell }>, inside: ReadonlyArray<{ cell: SentCell; c: number }>, numbers: ReadonlySet<number>, numbered: () => boolean, says: typeof namesTotal): (TotalWord & { word: string }) | null {
  const words = names.flatMap(({ cell }) => (cell.raw === undefined && cell.text.length <= 40 ? [cell.text] : []));
  for (const text of words) {
    const total = says(text);
    if (total !== null) return { ...total, word: text };
  }
  const sums = inside.filter(({ cell }) => cell.adds !== undefined);
  const own = sums.filter(({ c }) => numbers.has(c));
  return sums.length === 0 || (own.length === 0 && numbered()) ? null : { kind: (own[0] ?? sums[0]!).cell.adds!, whole: false, figure: false, word: words[0] ?? "" };
}

/** What `only` calls the numbers above zero, and those below it: money in and out in one column. */
const SIGNS = ["正数", "负数"];
/** A row for the model's choice: its place, and the text of each of its columns. */
type Line = { at: number; texts: readonly string[] };
/**
 * The rows of `data` the model wants. A word none of them has may be one of `spare`, the rows left out as totals: then it wants those. A day is
 * also called by its month, a number by its sign. `column`: where a title stands among a line's texts.
 */
function chosen<L extends Line>(rule: Rule, data: L[], spare: readonly L[], column: (title: string) => { c: number; title: string }): { rows: L[]; read: string[] } | Refused {
  const read: string[] = [];
  let rows = data;
  for (const { title: asked, words } of rule.only) {
    const { c, title } = column(asked);
    const text = (l: L): string => l.texts[c] ?? "";
    const ways = dayWaysOf(data.map((l) => ({ text: text(l) })), true);
    const says = (w: string) => {
      const [sign, word] = [SIGNS.indexOf(w), key(w)];
      return (l: L): boolean => {
        if (key(text(l)) === word) return true;
        const n = sign < 0 ? null : amountOf({ text: text(l) }, { asked: true });
        const day = /\d/.test(word) ? dayOf({ text: text(l) }, ways) : null;
        return (isAmount(n) && n.n.startsWith("-") === (sign === 1)) || (day !== null && (day.day?.startsWith(word.replace(/[/.]/g, "-")) === true || `${day.month}月` === word));
      };
    };
    const found = words.map((w) => [rows, spare].map((all) => all.filter(says(w))).find((all) => all.length > 0) ?? []);
    const missing = words.filter((_, k) => found[k]!.length === 0);
    const none = missing.length === 0 ? "" : `「${cut(title)}」里没有${quoted(missing)}。这一列有：${counted(tally(rows.map((l) => cut(text(l)) || "（空）")))}。`;
    if (missing.length === words.length) return { why: `${none}用这一列里的词再发一次；日期列可以写 2026-09 这样的月份。` };
    rows = [...new Set(found.flat())].sort((a, b) => a.at - b.at);
    read.push(`只用了「${cut(title)}」是${quoted(words.filter((w) => !missing.includes(w)))}的 ${rows.length} 行。${none}`);
  }
  const unwanted = rule.without.map(key);
  const hits = (l: L): string[] => l.texts.map(key).flatMap((t) => unwanted.filter((w) => t.startsWith(w) || t.endsWith(w)));
  const gone = unwanted.length === 0 ? [] : rows.filter((l) => hits(l).length > 0);
  const met = new Set([...gone, ...(unwanted.length === 0 ? [] : spare)].flatMap(hits));
  const idle = rule.without.filter((w) => !met.has(key(w)));
  if (gone.length === rows.length) return { why: `去掉写着${quoted(rule.without)}的，一行都不剩了。` };
  if (gone.length > 0) read.push(`写着${quoted(rule.without.filter((w) => !idle.includes(w)))}的去掉了 ${gone.length} 行（${rowsSaid(gone.map((l) => l.at))}）。`);
  if (idle.length > 0) read.push(`没有一行写着${quoted(idle)}。`);
  const out = new Set(gone);
  return { rows: rows.filter((l) => !out.has(l)), read };
}

// --- the columns -------------------------------------------------------------------------------------------------------------------

type Taken = { title: string; role: Role; cells: SentCell[] };
/** A column as it is written again; `not`: its cells that say something else than it is asked for, by their place; `notes`: how some were read. */
type Typed = { column: Column; values: Value[]; not: number[]; notes: string[] };

/** A column of words, each cell as it shows. */
const wordsTyped = ({ title, cells }: Taken): Typed => ({ column: { title, type: "text" }, values: cells.map((c) => (isEmpty(c) || c.lost ? null : wordsOfCell(c))), not: [], notes: [] });

const isAmount = (a: Amount | "empty" | null): a is Amount => a !== null && a !== "empty";
/** A column as numbers: what a cell says, exactly; of two forms or units the commoner, for a percent is never added to a number nor a dollar to a yen. Null when no cell says one. */
function numbersTyped({ title, cells }: Taken, comma: boolean, asked: boolean): (Typed & { apart: boolean }) | null {
  const how = { comma: commaDecimals(cells) ?? comma, asked };
  const { amounts, counted: scaled } = byLetters(cells.map((c) => amountOf(c, how)), isAmount);
  const there = amounts.filter(isAmount);
  if (there.length === 0) return null;
  const percent = most(there.map((a) => a.form === "percent"))!;
  const units = there.flatMap((a) => a.unit ?? []);
  const own = unitsApart(units);
  const money = most(units.map(own));
  const unit = most(units.filter((u) => own(u) === money));
  const not: number[] = [];
  const kept = amounts.map((a, r): Amount | null | undefined => {
    if (a === "empty") return null;
    if (a !== null && (a.form === "percent") === percent && (a.unit === undefined || own(a.unit) === money)) return a;
    if (!cells[r]!.lost && !isEmpty(cells[r]!)) not.push(r);
    return undefined;
  });
  const read = kept.filter((a) => a !== null && a !== undefined);
  const places = Math.min(DECIMALS_MAX, read.reduce((n, a) => Math.max(n, a.places), 0));
  // What the file holds beyond what it shows is kept; and what it shows with the same decimals everywhere is shown so here.
  const fixed = read.some((a) => exactScale(parseDecimal(a.n)!)! > places) || (places > 0 && read.every((a) => a.places === places));
  const lettered = scaled ? cells.findIndex((c, r) => c.raw === undefined && /[a-z]\s*$/i.test(c.text) && kept[r]) : -1;
  return {
    column: { title, type: percent ? "percent" : read.some((a) => a.form === "money") ? "money" : "number", ...(unit === undefined || percent || unit.length > 8 || /[\d"'\\[\]()（）]/.test(unit) ? {} : { unit }), ...(fixed ? { decimals: places } : {}) },
    values: kept.map((a) => (a === undefined ? undefined : (a?.n ?? null))),
    not,
    apart: there.some((a) => a.unit !== undefined && own(a.unit) !== money),
    notes: lettered < 0 ? [] : [`「${cut(title)}」里的 ${cut(cells[lettered]!.text)} 是按 ${said(parseDecimal(kept[lettered]!.n)!)} 读的。`],
  };
}
/** A column as days; null when no cell says one with its year. Where none has one, and `month` is given and half the cells say a day, it is a column of months called that: no year is added. */
function daysTyped({ title, cells }: Taken, comma: boolean, english: boolean, digits: boolean, month?: string): Typed | null {
  const own = dayWaysOf(cells, !english);
  const days = cells.map((c) => (isEmpty(c) ? null : dayOf(c, { dayFirst: own.dayFirst ?? comma, yearFirst: own.yearFirst === true, digits })));
  const dated = days.some((d) => d?.day);
  if (!dated && (month === undefined || days.filter((d) => d !== null).length * 2 < cells.filter((c) => !isEmpty(c)).length)) return null;
  const values = days.map((d, r) => (dated ? d?.day : d && (english ? MONTHS[d.month - 1]! : `${d.month}月`)) ?? (isEmpty(cells[r]!) ? null : undefined));
  const guessed = own.dayFirst === undefined ? days.findIndex((d, r) => values[r] && (d!.twoWays || own.yearFirst)) : -1;
  const notes = [
    ...(dated ? [] : [`「${cut(title)}」没有写年份，按月份合在一起，新文件里多了「${month}」一列。`]),
    ...(dated && days.some((d) => d?.timed) ? [`「${cut(title)}」只留了日期，没有留时刻。`] : []),
    ...(guessed < 0 ? [] : [`「${cut(title)}」里的 ${cut(cells[guessed]!.text)} 是按 ${values[guessed]} 读的。`]),
  ];
  return { column: dated ? { title, type: "date" } : { title: month!, type: "text" }, values, not: values.flatMap((v, r) => (v === undefined ? [r] : [])), notes };
}
/** A column nobody asked about: days when each is one as Excel keeps it, numbers when each is held as one, else its words as they show. */
function asItIs(taken: Taken): Typed {
  const there = taken.cells.filter((c) => !isEmpty(c) && !c.lost);
  const numbers = there.every((c) => c.raw !== undefined || /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(c.text)) ? numbersTyped(taken, false, false) : null;
  if (numbers !== null && numbers.not.length === 0 && new Set(there.map((c) => (amountOf(c) as Partial<Amount> | null)?.unit)).size <= 1) return numbers;
  return { ...wordsTyped(taken), column: { title: taken.title, type: there.length > 0 && there.every((c) => readDate(c.text) !== null) ? "date" : "text" } };
}

/** What is averaged where nobody says how rows are put together, by its title. Which it was is always told. */
const AVERAGED = /单价|均价|平均|單價|単価|气温|氣溫|温度|気温|湿度|体温|体重|身高|身長|血压|血圧|心率|年龄|年齢|率$|率\(|比例|占比|评分|評分|得分|分数|満足度|满意度|余额|餘額|结余|結餘|残高|库存|庫存|在庫|\b(?:unit price|rate|ratio|average|avg|mean|score|rating|temperature|temp|humidity|weight|height|pressure|bpm|age|balance|stock|inventory)\b/;

/** A column's cells with what a merge, or a name written once above its rows (a day, or a name a quarter of them have not), says of those below; and the places the second filled. The last row alone may be a total. */
function filledDown(grid: Grid, c: number, rows: readonly Place[]): { cells: SentCell[]; bare: number[] } {
  const cells = rows.map((p) => cellAt(grid.row(p.i), c));
  const place = new Map(rows.map((p, r) => [p.at, r]));
  for (const m of grid.merges) {
    const top = m.column === c ? place.get(m.top) : undefined;
    if (top !== undefined) for (let at = m.top + 1; at <= m.bottom; at++) if (place.has(at)) cells[place.get(at)!] = cells[top]!;
  }
  const bare = cells.flatMap((cell, r) => (isEmpty(cell) ? [r] : []));
  if (bare.length === 0 || bare[0] === 0 || (bare.length === 1 && bare[0] === cells.length - 1) || !(bare.length * 4 >= cells.length || cells.every((cell) => isEmpty(cell) || isDay(cell)))) return { cells, bare: [] };
  for (const r of bare) cells[r] = cells[r - 1]!;
  return { cells, bare };
}

/** The places whose number is the sum of those above: of all, of all that are no such sum, or of those since the last one. */
function sumsAmong(values: readonly Value[]): number[] {
  let [all, own, part, n] = [ZERO, ZERO, ZERO, 0];
  return values.flatMap((v, r) => {
    if (v === null || v === undefined || v === "0") return [];
    const x = parseDecimal(v)!;
    const sum = r > 1 && (n > 1 ? [all, own, part] : [all, own]).some((s) => s.p === x.p && s.q === x.q);
    all = add(all, x);
    [own, part, n] = sum ? [own, ZERO, 0] : [add(own, x), add(part, x), n + 1];
    return sum ? [r] : [];
  });
}

/** One sheet taken out of the file as `over`, `chart` and `rule` want it. */
function take(at: Found, wanted: readonly Wanted[], over: Over, chart: ChartWords | null, rule: Rule, clean: Clean): { sheet: SheetInput; chart: Record<string, unknown> | null; large: boolean; read: string[] } | Refused {
  const found = settled(at, wanted, clean);
  if ("why" in found) return found;
  const { grid, header, at: asked } = found;
  const { lo, hi } = header;
  const titleOf = (c: number): string => header.titles[c] || columnLetters(c);
  const column = (title: string): number => [...asked].find(([w]) => key(w.title) === key(title))?.[1] ?? -1;
  const roles = new Map<number, Role>();
  for (const [w, c] of asked) if (!roles.has(c) || roles.get(c) === "any") roles.set(c, w.role);
  const names = [...roles].find(([, role]) => role === "names")?.[0];
  const numbers = new Set([...roles].flatMap(([c, role]) => (role === "number" || role === "calc" ? [c] : [])));
  const values = chart === null ? [] : [...new Set(chart.values.map(column))].filter((c) => c >= 0);
  const under = rowsUnder(grid, header, found.headless === true, numbers, names);
  let { data, totals, below } = under;
  if (data.length === 0) return { why: `文件里「${cut(header.titles.find((t) => t !== "") ?? "")}」这些列名下面没有数据。` };
  const read: string[] = [];

  // The names, and the words rows are chosen by, stand once for several rows where a sheet is made for the eye.
  const down = new Map<number, Map<number, SentCell>>();
  for (const c of new Set([...(names === undefined ? [] : [names]), ...rule.only.map((o) => column(o.title))])) {
    const { cells, bare } = filledDown(grid, c, data);
    down.set(c, new Map(cells.map((cell, r) => [data[r]!.i, cell])));
    if (bare.length > 0) read.push(`「${cut(titleOf(c))}」有 ${bare.length} 行是空的（${rowsSaid(bare.map((r) => data[r]!.at))}），算作和上面一行相同。`);
  }
  const cellsOf = ({ i }: Place): SentCell[] => {
    const row = grid.row(i);
    return Array.from({ length: hi + 1 }, (_, c) => (c < lo ? { text: "" } : (down.get(c)?.get(i) ?? cellAt(row, c))));
  };
  const picked = rule.only.length + rule.without.length > 0;
  if (picked) {
    const line = (p: Place) => ({ ...p, texts: cellsOf(p).map((cell) => cell.text) });
    const got = chosen(rule, data.map(line), [...totals, ...below].map(line), (title) => ({ c: column(title), title: titleOf(column(title)) }));
    if ("why" in got) return got;
    data = got.rows;
    read.push(...got.read);
    const used = new Set(data.map((p) => p.i));
    [totals, below] = [totals.filter((t) => !used.has(t.i)), below.filter((p) => !used.has(p.i))];
  }

  // The cells, column by column: of a sheet too large those asked for alone; and the words of the others, while they are few.
  let columns = Array.from({ length: hi - lo + 1 }, (_, k) => lo + k);
  const seen = new Map(columns.filter((c) => c !== names && !values.includes(c)).map((c) => [c, new Map<string, number>()]));
  let large = data.length * columns.length > SENT_CELLS_MAX;
  const taken = new Map<number, Taken>(columns.filter((c) => !large || roles.has(c)).map((c) => [c, { title: titleOf(c), role: roles.get(c) ?? "any", cells: [] }]));
  let chars = 0;
  for (const p of data) {
    for (const [c, cell] of cellsOf(p).entries()) {
      const [words, text] = [seen.get(c), cell.text.trim()];
      chars += text.length;
      taken.get(c)?.cells.push(cell);
      if (words === undefined || cell.raw !== undefined || text === "") continue;
      words.set(text, (words.get(text) ?? 0) + 1);
      if (words.size > WORDS_MAX) seen.delete(c);
    }
  }
  large ||= chars > SENT_CHARS_MAX;
  // (A column merged into the one at its left is none.)
  columns = columns.filter((c) => roles.has(c) || (!large && (header.titles[c] || taken.get(c)!.cells.some((cell) => !isEmpty(cell)))));
  if (large && (chart === null || over.columns.some((c) => calcOf(c) !== ""))) return { why: tooLarge(data.length, hi - lo + 1) };

  // Each column by what it is asked for as.
  const english = languageOf([grid.name, ...header.titles]) === "en";
  const comma = commaDecimals([...taken.values()].flatMap((t) => t.cells.slice(0, 2_000))) ?? grid.semicolons;
  const made = new Map<number, Typed>();
  let months: Typed | null = null;
  let by = chart?.month === true;
  for (const c of columns) {
    const t = taken.get(c)!;
    // (Names that are months already are put together as they are.)
    if (t.role === "names" && t.cells.every((cell) => isEmpty(cell) || isMonthName(cell.text))) by = false;
    const month = english ? "Month" : "月份";
    const days = ["names", "day", "calc"].includes(t.role) ? daysTyped(t, comma, english, t.role !== "calc", t.role === "names" && by ? (header.titles.some((x) => key(x) === key(month)) ? `${month} (2)` : month) : undefined) : null;
    const sums = t.role === "number" || (t.role === "calc" && days === null) ? numbersTyped(t, comma, true) : null;
    let typed: Typed = sums ?? (t.role === "any" ? asItIs(t) : wordsTyped(t));
    if (days?.column.type === "text") [months, by] = [days, false];
    else if (days !== null && (t.role === "day" || days.not.length === 0 || (t.role === "names" && by && days.not.length * 2 <= t.cells.length))) typed = days;
    made.set(c, typed);
    const lost = t.cells.flatMap((cell, r) => (cell.lost || (cell.raw === "" && typed === sums) ? [data[r]!.at] : []));
    if (lost.length > 0) read.push(`「${cut(t.title)}」有 ${lost.length} 格是公式，文件里没有存算出来的数（${rowsSaid(lost)}），空着。`);
    const { not, notes } = (c === names && months) || typed;
    if (not.length > 0) read.push(`「${cut(t.title)}」有 ${not.length} 格不是${typed === sums ? `${sums.apart ? (sums.column.unit ?? "") + "的" : ""}数` : "完整的日期"}（${rowsSaid(not.map((r) => data[r]!.at))}，如${quoted([t.cells[not[0]!]!.text])}），没有算进去。`);
    read.push(...notes);
  }

  // What may be added is: where rows are put together, where a share is asked, and where the file had a total itself.
  const named = (months ?? (names === undefined ? undefined : made.get(names)))?.values.map((v) => key((by ? v?.slice(0, 7) : v) ?? ""));
  const together = named !== undefined && (by || new Set(named).size < named.length);
  const isNumber = (c: number): boolean => ["number", "money", "percent"].includes(made.get(c)!.column.type);
  const averaged = (c: number): boolean => made.get(c)!.column.type === "percent" || AVERAGED.test(key(titleOf(c)));
  for (const c of columns.filter(isNumber)) {
    const { column: typed } = made.get(c)!;
    // (Its total of everything: of several, a part's has its own rows. A formula speaks for its own column.)
    const theirs = [...totals].reverse().map((t) => ({ whole: t.whole, cell: cellAt(grid.row(t.i), c), kind: t.kind })).filter(({ cell, kind }) => holdsAmount(cell) && (cell.adds ?? kind) !== null);
    const last = theirs.find((t) => t.whole) ?? theirs[0];
    const how = last?.cell.adds ?? last?.kind;
    // (The parts of one whole, each there once, are added whatever they are: the balances of four accounts.)
    if (values.includes(c) && chart!.pie && !together && typed.type !== "percent") typed.total = "sum";
    else if (how === "avg" || (how === "sum" && !averaged(c))) typed.total = how;
    else if (values.includes(c) && together) typed.total = averaged(c) ? "avg" : "sum";
    if (typed.total === "avg" && typed.decimals !== undefined) typed.decimals = Math.max(2, typed.decimals);
  }

  // What was used, and what was left out: before what was found on the way.
  read.unshift(`用的是「${cut(grid.name)}」表：${found.headless ? "没有列名，用 A、B、C 当列名" : `列名在第 ${header.at} 行`}，数据 ${data.length} 行（第 ${data[0]!.at} 到 ${data.at(-1)!.at} 行）。`);
  if (found.nameless) read.push(`名字那一列没有列名，用的是 ${titleOf(names!)} 列。`);
  for (const [w, c] of asked) {
    const others = header.own.flatMap((t, x) => (x !== c && t !== "" && loose(t) === loose(w.title) ? [x] : []));
    if (others.length > 0) read.push(`列名「${cut(w.title)}」对上了 ${others.length + 1} 列，用的是「${cut(titleOf(c))}」；另外的是${quoted(others.slice(0, FEW).map(titleOf))}。`);
  }
  const called = [...new Set(totals.flatMap((t) => t.word || []))].slice(0, FEW);
  if (totals.length > 0) read.push(`${rowsSaid(totals.map((t) => t.at))}是合计或平均${called.length > 0 ? `（${quoted(called)}）` : ""}，没有当成数据。`);
  if (below.length > 0) read.push(`${rowsSaid(below.map((p) => p.at))}在最后的合计下面，或者空行下面，和上面的行不一样，没有当成数据。`);
  if (under.notes.length > 0) read.push(`${rowsSaid(under.notes.map((n) => n.at))}是小标题或备注（如${quoted([under.notes[0]!.text])}），没有当成数据。`);
  if (under.end !== undefined) read.push(`第 ${under.end} 行起是另一张表，没有算进去。`);
  if (grid.hidden.rows + grid.hidden.columns > 0) read.push(`文件里隐藏的 ${[[grid.hidden.rows, "行"], [grid.hidden.columns, "列"]].flatMap(([n, what]) => (n ? [`${n} ${what}`] : [])).join("、")}没有读。`);

  // What was added together, and what looks like a total by its number: for the model to judge.
  const wholes = picked ? [] : totals.filter((t) => t.whole && t.kind === "sum" && !t.figure);
  /** What a row is called: its first words. */
  const rowName = (r: number): string => {
    const cells = cellsOf(data[r]!);
    return cut((cells.find(isWords) ?? cells.find((c) => !isEmpty(c)))?.text ?? "");
  };
  for (const c of [...numbers].filter((c) => isNumber(c) && !averaged(c))) {
    const { values: ours } = made.get(c)!;
    const theirs = wholes.length === 1 ? amountOf(cellAt(grid.row(wholes[0]!.i), c), { comma, asked: true }) : null;
    const sum = ours.reduce((n, v) => (v ? add(n, parseDecimal(v)!) : n), ZERO);
    if (isAmount(theirs) && theirs.n !== decimalText(sum)) read.push(`原表第 ${wholes[0]!.at} 行的合计，「${cut(titleOf(c))}」写的是 ${said(parseDecimal(theirs.n)!)}，一行一行加起来是 ${said(sum)}。`);
    const same = values.includes(c) ? sumsAmong(ours) : [];
    if (same.length > 0) read.push(`${rowsSaid(same.map((r) => data[r]!.at))}（${quoted([...new Set(same.slice(0, FEW).map(rowName))])}）的「${cut(titleOf(c))}」正好是上面几行加起来的数；要是合计，写 without 去掉。`);
  }
  if (together) {
    const words = [...seen].map(([c, all]) => ({ c, all: new Map([...all].filter(([text]) => isWords({ text }))) })).filter(({ all }) => all.size > 0 && (all.size <= NAMED_MAX || all.size * 2 <= data.length));
    const few = words.sort((a, b) => a.all.size - b.all.size).slice(0, 4).map(({ c, all }) => `${cut(titleOf(c))}：${counted(all)}`);
    read.push(`名字相同的行合在一起了${few.length > 0 ? `。这些行里，${few.join("；")}` : ""}。`);
    const [first] = values.filter(isNumber);
    if (first !== undefined && data.length > FEW) {
      const top = made.get(first)!.values.map((v, r) => ({ r, v: v ?? "0" })).sort((a, b) => Math.abs(Number(b.v)) - Math.abs(Number(a.v))).slice(0, 3);
      read.push(`「${cut(titleOf(first))}」最大的几行：${top.map(({ r, v }) => `第 ${data[r]!.at} 行「${rowName(r)}」${said(parseDecimal(v)!)}`).join("、")}。`);
    }
    for (const c of values.filter((c) => isNumber(c) && !averaged(c))) {
      const below = made.get(c)!.values.filter((v) => v?.startsWith("-")).length;
      const above = made.get(c)!.values.filter((v) => v && Number(v) > 0).length;
      if (below > 0 && above > 0) read.push(`「${cut(titleOf(c))}」里 ${above} 行是正数、${below} 行是负数，一起加的；只要一种，就写 only: {"${cut(titleOf(c))}": ["负数"]}（或 "正数"）。`);
    }
    const stated = new Set(over.columns.filter((c) => c.total).map((c) => loose(c.title as string)));
    for (const [how, done, other] of [["sum", "加起来的；要平均", "avg"], ["avg", "算的平均；要加起来", "sum"]] as const) {
      const own = values.filter((c) => made.get(c)!.column.total === how && !stated.has(loose(titleOf(c))));
      if (own.length > 0) read.push(`${quoted(own.map(titleOf))}是${done}，就在 sheets 的 columns 里写这一列的 total: "${other}"。`);
    }
  }
  if (chart !== null) read.push(LOOK);

  const typed = columns.flatMap((c) => (c === names && months !== null ? [made.get(c)!, months] : [made.get(c)!]));
  const exact = (title: string): string => (column(title) < 0 ? title : titleOf(column(title)));
  const laid = laidOver({ name: grid.name, columns: typed.map((t) => t.column), rows: data.map((_, r) => typed.map((t) => t.values[r])) }, over, clean, exact);
  if ("why" in laid) return laid;
  return {
    sheet: laid.sheet,
    chart: chart === null ? null : { ...chart.asked, labels: months?.column.title ?? exact(chart.labels), values: chart.values.map(exact), by: by ? "month" : chart.month ? undefined : chart.asked.by },
    large,
    read: [...read, ...laid.read],
  };
}

// --- columns laid over a table ------------------------------------------------------------------------------------------------------

/**
 * A table with the columns of `over`: one it has gets what is stated of it (`total`, `unit`, `decimals`), one it has not is added and has to have
 * a `calc`, for nobody wrote its cells; it takes the place of a column of exactly its title and of no other. `exact`: the title a word means.
 */
function laidOver(base: SheetInput, over: Over, clean: Clean, exact: (title: string) => string = asIs): { sheet: SheetInput; read: string[] } | Refused {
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
  if (missing.length > 0) return { why: `表里没有${quoted(missing)}这${missing.length > 1 ? "几" : "一"}列。要加的列写 calc，由系统算；有的列：${listed(columns.map((c) => c.title as string))}。` };
  return { sheet: { name: base.name, columns: columns as SheetInput["columns"], rows: base.rows }, read };
}

/** The tables `asked` names of a file somebody sent: an entry of `sheets` with its rows goes on as it is, every other is a table of the file with its columns laid over; none at all is the table the chart names. */
export function sentTables(file: SentFile, asked: Asked, clean: Clean = asIs): SentTables | Refused {
  const chart = asked.chart === undefined ? null : chartWords(asked.chart, clean);
  const items: unknown[] = Array.isArray(asked.sheets) && asked.sheets.length > 0 ? asked.sheets : [{}];
  if (chart === null && !(Array.isArray(asked.sheets) && asked.sheets.length > 0)) return { why: CHART_SHAPE };
  const rule = ruleOf(asked, clean);
  if (rule === null) return { why: ONLY_SHAPE };
  const grids = gridsOf(file)?.filter((g) => g.size > 0);
  if (grids === undefined) return { why: NOT_READ };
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
    let [drawn, wanted] = [out.chart === null ? chart : null, [] as Wanted[]];
    const looked = (c: ChartWords | null) => find(grids, over.name, (wanted = wantedOf(over, (drawn = c), rule, clean)), clean);
    let got = looked(drawn);
    if ("why" in got && drawn !== null && items.length > 1) got = looked(null);
    if ("why" in got) return got;
    const table = take(got, wanted, over, drawn, rule, clean);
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
/** The same of a table made here; every sheet not named stays. `theirs`: whose its numbers are. */
export function madeOver(made: readonly Stored[], asked: Asked, theirs: Author, clean: Clean = asIs): { sheets: unknown[]; by: Author[]; read: string[] } | Refused {
  const rule = ruleOf(asked, clean);
  if (rule === null) return { why: ONLY_SHAPE };
  const has = (s: Stored, title: string): number => s.columns.findIndex((c) => isRecord(c) && loose(String(c.title)) === loose(title));
  const read: string[] = [];
  const sheets: unknown[] = [];
  const ruled = made.filter((s) => rule.only.every((o) => has(s, o.title) >= 0));
  if (ruled.length === 0) return { why: `这张表里没有${quoted(rule.only.map((o) => o.title))}这一列。有的列：${listed(made.flatMap((s) => s.columns.flatMap((c) => (isRecord(c) ? [String(c.title)] : []))))}。要用原来文件里的列，from 写原来的文件。` };
  for (const s of made) {
    const lines = s.rows.map((row, r) => ({ at: r + 1, row, texts: (row as unknown[]).map((v) => (typeof v === "string" ? v : "")) }));
    const got = rule.only.length + rule.without.length === 0 || !ruled.includes(s) ? null : chosen(rule, lines, [], (title) => ({ c: has(s, title), title }));
    if (got !== null && "why" in got) return got;
    read.push(...(got?.read ?? []));
    sheets.push(got === null ? s : { ...s, rows: got.rows.map((l) => l.row) });
  }
  const by: Author[] = made.map(() => theirs);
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
      const wanted = wantedOf(over, null, rule, clean);
      const fits = made.flatMap((s, k) => (wanted.every((w) => has(s, w.title) >= 0) ? [k] : []));
      if (fits.length > 1) return { why: `这个文件里有 ${fits.length} 张表都有这些列：${listed(fits.map((k) => made[k]!.name))}。没有写用哪一张，所以没有做。在 sheets 里写上 name 再发一次。` };
      at = fits[0] ?? 0;
    }
    const laid = laidOver(sheets[at] as SheetInput, over, clean);
    if ("why" in laid) return laid;
    sheets[at] = laid.sheet;
    read.push(...laid.read);
  }
  return { sheets, by, read };
}
