/**
 * A table an Agent makes (design 2026-12-16, docs/design/2026-12-16-office-files.md §1, §5): what the model writes for a `.xlsx` —
 * typed columns and rows, with columns it wants calculated (`calc`) and totals (`total`) — checked, calculated BY US, and laid out
 * for the writer (xlsx.ts). The model never writes a formula and never writes code: a cell is a formula only where we write one from
 * `calc` or `total`, and every other cell is a value of its column's type. Text is stored as written (only what no file may hold —
 * control characters, lone surrogates, bidi overrides — is taken out), so text can never become a formula in any program.
 *
 * Pure: no database, no clock, no I/O. Erasable TypeScript only, so that a bench can load it as it is.
 */

/** The type an Excel workbook is recorded as. */
export const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

export const COLUMN_TYPES = ["text", "number", "money", "percent", "date", "link", "source"] as const;
export type ColumnType = (typeof COLUMN_TYPES)[number];
export const TOTAL_KINDS = ["sum", "average", "min", "max", "count"] as const;
export type TotalKind = (typeof TOTAL_KINDS)[number];

/** A column as the model writes it and as it is stored. */
export interface Column {
  title: string;
  type: ColumnType;
  /** `[column title]`, numbers, `+ - * / ( )`: calculated for every row by us. */
  calc?: string;
  total?: TotalKind;
}
/**
 * A cell as it is stored: text (text, link, source) or null; a number (number, money; percent as the model writes it, 15 for 15 %)
 * or null; a date as `YYYY-MM-DD` or null. A calc column's cells are what we calculated, in the same terms, once stored; what the model
 * writes in them is never read.
 */
export type Cell = string | number | null;
export interface Sheet {
  name: string;
  columns: Column[];
  rows: Cell[][];
  /** Stored only: each total by its column's title, as the file shows it (in the model's terms). */
  totals?: Record<string, Cell>;
}
/** What is stored beside the file (`attachments.made`, migration 154): the checked structure, calculated, in the model's own terms. */
export interface Table {
  kind: "xlsx";
  sheets: Sheet[];
}

/** The most problems one answer lists; the rest are counted (「还有 N 处」). */
export const PROBLEMS_SHOWN = 10;
/** Excel's own limit of one cell's text. */
export const CELL_MAX_CHARS = 32_767;
/** Excel keeps 15 significant digits of a number; more are lost without a word. */
export const DIGITS_MAX = 15;
/** The checks a table can fail, by name: what is counted (never what was written). */
export type Check = "shape" | "value" | "formula" | "total_claim" | "empty" | "size" | "source" | "picture" | "glyphs";

/** A problem: the check it belongs to and the one plain fact the model is told. */
export interface Problem {
  check: Check;
  text: string;
}

// --- text -------------------------------------------------------------------------------------------------------------------

/** What no file may hold: control characters but tab and line feed, lone surrogates, bidi overrides and isolates, U+FFFE/FFFF. */
const UNSAFE = /(?![\t\n])\p{Cc}|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]|[\u202A-\u202E\u2066-\u2069\uFFFE\uFFFF]/gu;
/** Characters that show nothing (a byte-order mark, zero-width spaces and joiners, direction marks): never at the start of a cell. */
const INVISIBLE_START = /^[\p{Cf}]+/u;
/**
 * `text` as a cell keeps it: line breaks as `\n`, what no file may hold taken out, and nothing invisible before its first character
 * (where it would only hide what that character is — a `=` behind a byte-order mark). Nothing else changes.
 */
export const cellText = (text: string): string => text.replace(/\r\n?/g, "\n").replace(UNSAFE, "").replace(INVISIBLE_START, "");

/** Characters, as a person counts them (a surrogate pair is one). */
export const charCount = (s: string): number => Array.from(s).length;

/** A title or name compared with another: NFKC, trimmed, spaces folded, case folded. */
const key = (s: string): string => s.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();

/** The table's language, by its own words: kana means Japanese, Han Chinese, anything else English. */
export function languageOf(texts: Iterable<string>): "zh" | "ja" | "en" {
  let han = false;
  for (const t of texts) {
    if (/[\u3040-ヿㇰ-ㇿｦ-ﾟ]/.test(t)) return "ja";
    if (/\p{Script=Han}/u.test(t)) han = true;
  }
  return han ? "zh" : "en";
}

// --- reading what the model wrote ---------------------------------------------------------------------------------------------

const PLAIN_NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i;
/** Commas as people write thousands: groups of three after the first, a decimal point at most once after them. */
const GROUPED = /^[+-]?\d{1,3}(,\d{3})+(\.\d+)?$/;

/** What a cell meant to be a number reads as: a number; the readings it could have when its marks could mean either; or none. */
export type NumberReading = number | { readings: number[] } | null;

/**
 * A number as people write one: `12,300`, `¥12,300`, `１２３００`, `-3.5`, `15%` (percent only). A comma is a thousands mark only in
 * groups of three (`12,300`); a point is the decimal mark. A value whose marks could be read otherwise — `12,50`, `-1,50`, `1.234,56`,
 * `1.234.567`, `1'234` — is never read one way silently: its readings are given, and the model writes the number plainly.
 */
export function readNumber(v: unknown, percent = false): NumberReading {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v !== "string") return null;
  let s = v.normalize("NFKC").trim().replace(/\s+/g, "").replace(/[−–]/g, "-");
  s = s.replace(/^([+-]?)[¥$€£](?=\d|\.)/, "$1").replace(/(?<=\d)(元|円|圆|块|yuan|yen|eur|usd|jpy|cny|rmb)$/i, "");
  if (percent) s = s.replace(/%$/, "");
  const finite = (t: string): number | null => (PLAIN_NUMBER.test(t) && Number.isFinite(Number(t)) ? Number(t) : null);
  const plain = finite(s);
  if (plain !== null) return plain;
  if (GROUPED.test(s)) return finite(s.replace(/,/g, ""));
  if (!/^[+-]?[\d.,'_]+$/.test(s) || !/\d/.test(s)) return null;
  // Marks used some other way: what each convention would make of them — a point the decimal mark (at most one, after every comma),
  // or a comma (at most one, after every point); every other mark a thousands mark.
  const readings = new Set<number>();
  const decimalLast = (mark: string, other: string): boolean => {
    const at = s.indexOf(mark);
    return at < 0 || (at === s.lastIndexOf(mark) && s.lastIndexOf(other) < at);
  };
  const pointDecimal = decimalLast(".", ",") ? finite(s.replace(/[,'_]/g, "")) : null;
  const commaDecimal = decimalLast(",", ".") ? finite(s.replace(/[.'_]/g, "").replace(",", ".")) : null;
  for (const r of [pointDecimal, commaDecimal]) if (r !== null) readings.add(r);
  return readings.size > 0 ? { readings: [...readings] } : null;
}

/** How many significant digits a number has as it was written (a string) or as JavaScript writes it. */
function significantDigits(v: unknown, n: number): number {
  const written = (typeof v === "string" ? v.normalize("NFKC") : String(Math.abs(n))).replace(/[^\d.eE]/g, "").split(/e/i)[0]!;
  const [whole = "", fraction = ""] = written.split(".");
  const digits = `${whole}${fraction}`.replace(/^0+/, "");
  // Without a fraction, the zeros that end a whole number only say its size (12000 is 12 and a scale).
  return (fraction === "" ? digits.replace(/0+$/, "") : digits).length;
}

/** A number JavaScript holds exactly as the model wrote it: a whole one within the safe range, or one of at most 15 digits. */
const heldExactly = (n: number): boolean => (Number.isInteger(n) ? Number.isSafeInteger(n) && significantDigits(String(n), n) <= DIGITS_MAX : significantDigits(String(n), n) <= DIGITS_MAX);

/** The largest a calculated result may be: beyond it, 15 digits no longer hold it exactly, and a file would show it rounded. */
export const CALCULATED_MAX = 1e15;

/** A date as people write one (`2026-12-16`, `2026/12/16`, `2026.12.16`, `2026年12月16日`): `YYYY-MM-DD`, or null. */
export function readDate(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const m = /^(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?$/.exec(v.normalize("NFKC").trim());
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const at = new Date(Date.UTC(y, mo - 1, d));
  if (at.getUTCFullYear() !== y || at.getUTCMonth() !== mo - 1 || at.getUTCDate() !== d || y < 1900) return null;
  return `${m[1]}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

const DAY_MS = 86_400_000;
/**
 * A date's Excel serial (the 1900 system): days since 1899-12-30 — Excel counts a 29 February 1900 that never was, so a date
 * before 1 March 1900 is one less (1900-01-01 is 1).
 */
export function dateSerial(iso: string): number {
  const days = Math.round((Date.parse(`${iso}T00:00:00Z`) - Date.UTC(1899, 11, 30)) / DAY_MS);
  return iso < "1900-03-01" ? days - 1 : days;
}

/** A link: an http or https address as it parses (its `href`), or null. */
export function readLink(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (!/^https?:\/\//i.test(s)) return null;
  try {
    const url = new URL(s);
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

/** A number as people read it in a fact we tell the model: `23,400`, `12.5`. */
const said = (n: number): string => (Number.isInteger(n) ? n.toLocaleString("en-US") : String(Number(n.toPrecision(DIGITS_MAX))));


// --- calc --------------------------------------------------------------------------------------------------------------------

/** A calc, parsed: what its formula and its value are made from. */
export type Expr =
  | { k: "num"; n: number }
  | { k: "ref"; col: number }
  | { k: "neg"; e: Expr }
  | { k: "group"; e: Expr }
  | { k: "op"; op: "+" | "-" | "*" | "/"; a: Expr; b: Expr };

class CalcSyntax extends Error {}
class UnknownTitle extends Error {
  readonly title: string;
  constructor(title: string) {
    super("unknown title");
    this.title = title;
  }
}

/** Parses a calc against `titles` (each column's `key`): numbers, `[title]`, `+ - * / ( )`, `×` and `÷` too. */
export function parseCalc(source: string, titles: readonly string[]): Expr {
  const s = source.replace(/×/g, "*").replace(/÷/g, "/");
  let at = 0;
  const space = () => {
    while (at < s.length && /\s/.test(s[at]!)) at++;
  };
  const peek = (): string => {
    space();
    return s[at] === undefined ? "" : s[at]!.normalize("NFKC");
  };
  const factor = (): Expr => {
    const c = peek();
    if (c === "-" || c === "+") {
      at++;
      const e = factor();
      return c === "-" ? { k: "neg", e } : e;
    }
    if (c === "(") {
      at++;
      const e = sum();
      if (peek() !== ")") throw new CalcSyntax("no closing bracket");
      at++;
      return { k: "group", e };
    }
    if (c === "[") {
      let close = at + 1;
      while (close < s.length && s[close]!.normalize("NFKC") !== "]") close++;
      if (close >= s.length) throw new CalcSyntax("no closing square bracket");
      const title = s.slice(at + 1, close);
      at = close + 1;
      const col = titles.indexOf(key(title));
      if (col < 0) throw new UnknownTitle(title.trim());
      return { k: "ref", col };
    }
    const m = /^(\d+\.?\d*|\.\d+)/.exec(s.slice(at).normalize("NFKC"));
    if (!m) throw new CalcSyntax("not a number");
    // (The match is of the normalised text: as many characters of the source, a digit being one character either way.)
    at += m[1]!.length;
    return { k: "num", n: Number(m[1]) };
  };
  const product = (): Expr => {
    let e = factor();
    for (let c = peek(); c === "*" || c === "/"; c = peek()) {
      at++;
      e = { k: "op", op: c, a: e, b: factor() };
    }
    return e;
  };
  const sum = (): Expr => {
    let e = product();
    for (let c = peek(); c === "+" || c === "-"; c = peek()) {
      at++;
      e = { k: "op", op: c, a: e, b: product() };
    }
    return e;
  };
  const e = sum();
  if (peek() !== "") throw new CalcSyntax("something after the end");
  return e;
}

const refsOf = (e: Expr): number[] =>
  e.k === "ref" ? [e.col] : e.k === "num" ? [] : e.k === "neg" || e.k === "group" ? refsOf(e.e) : [...refsOf(e.a), ...refsOf(e.b)];

/** Excel's letters of a column (0 → A, 26 → AA). */
export function columnLetters(col: number): string {
  let n = col + 1;
  let out = "";
  while (n > 0) {
    const r = (n - 1) % 26;
    out = String.fromCharCode(65 + r) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

/** A number as a formula or a cell writes it: 15 significant digits, no exponent below 1e21. */
export const tidy = (n: number): number => (n === 0 ? 0 : Number(n.toPrecision(DIGITS_MAX)));

/** The formula of `e` in Excel row `row` (1-based). */
export function formulaOf(e: Expr, row: number): string {
  switch (e.k) {
    case "num":
      return String(e.n);
    case "ref":
      return `${columnLetters(e.col)}${row}`;
    case "neg":
      return `-${formulaOf(e.e, row)}`;
    case "group":
      return `(${formulaOf(e.e, row)})`;
    case "op":
      return `${formulaOf(e.a, row)}${e.op}${formulaOf(e.b, row)}`;
  }
}

class DivisionByZero extends Error {}
/** `e` for one row, by the numbers of `value(col)` (null when a cell it uses is empty: then it is empty too). */
function evaluate(e: Expr, value: (col: number) => number | null): number | null {
  switch (e.k) {
    case "num":
      return e.n;
    case "ref":
      return value(e.col);
    case "neg": {
      const v = evaluate(e.e, value);
      return v === null ? null : -v;
    }
    case "group":
      return evaluate(e.e, value);
    case "op": {
      const a = evaluate(e.a, value);
      const b = evaluate(e.b, value);
      if (a === null || b === null) return null;
      if (e.op === "/" && b === 0) throw new DivisionByZero();
      return e.op === "+" ? a + b : e.op === "-" ? a - b : e.op === "*" ? a * b : a / b;
    }
  }
}

// --- checking ----------------------------------------------------------------------------------------------------------------

const NUMERIC: ReadonlySet<ColumnType> = new Set(["number", "money", "percent", "date"]);
const TEXTUAL: ReadonlySet<ColumnType> = new Set(["text", "link", "source"]);
/** The label of a row the model added as its own total: the words people put there. */
const TOTAL_LABEL = /^(合计|合計|总计|總計|总和|總和|共计|共計|小计|小計|累计|累計|total|grand total|sum|subtotal)[:：]?$/i;

/**
 * Excel's sheet-name rules applied to `wanted`, unique among `taken` (compared without case): no `\ / ? * [ ] :`, not starting or ending
 * with `'`, not `History`, at most 31 UTF-16 units without splitting a pair; an empty one is `Sheet<n>`. The name a sheet is stored,
 * written and compared under.
 */
export function sheetName(wanted: string, index: number, taken: Set<string>): string {
  let name = wanted.replace(/[\\/?*[\]:]/g, "_").replace(/[\t\n]/g, " ").trim().replace(/^'+|'+$/g, "").trim();
  if (name === "") name = `Sheet${index + 1}`;
  if (name.toUpperCase() === "HISTORY") name = `${name}_`;
  const fit = (s: string, max: number): string => {
    let out = "";
    for (const ch of s) {
      if (out.length + ch.length > max) break;
      out += ch;
    }
    return out.replace(/'+$/, "");
  };
  let candidate = fit(name, 31);
  for (let n = 2; taken.has(candidate.toUpperCase()); n++) candidate = `${fit(name, 31 - ` (${n})`.length)} (${n})`;
  taken.add(candidate.toUpperCase());
  return candidate;
}

/** A calculated table: the stored form (calc cells and totals in it), and what the writer needs in the file's own terms. */
export interface Checked {
  table: Table;
  /** Per sheet, per row, per column: a calc cell's value as the file holds it (a percent as its fraction, a date as its serial). */
  calculated: Array<Array<Array<number | null | undefined>>>;
  /** Per sheet, per column: the total's value as the file holds it, or undefined. */
  totals: Array<Array<number | undefined>>;
  /** Per sheet, per column: a calc column's expression. */
  exprs: Array<Array<Expr | undefined>>;
  /** What became of rows the model added as its own totals: sentences for the answer. */
  claimed: string[];
}

export type CheckOutcome = { ok: true; checked: Checked } | { ok: false; problems: Problem[] };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const near = (a: number, b: number): boolean => Math.abs(a - b) <= Math.max(0.005, Math.abs(b) * 1e-9);

/**
 * Checks what the model wrote as `sheets` and calculates it. Every problem is one plain fact, in the order met; nothing is stored
 * when there is one. `clean` is applied to every string first (the run's mark taken out: send-file.ts). Runs in the making worker.
 */
export function checkTable(input: unknown, clean: (s: string) => string = (s) => s): CheckOutcome {
  const problems: Problem[] = [];
  const problem = (check: Check, text: string) => void problems.push({ check, text });
  if (!Array.isArray(input) || input.length === 0) return { ok: false, problems: [{ check: "empty", text: "sheets 是空的：至少要有一张表，每张表写 columns 和 rows。" }] };
  const sheets: Sheet[] = [];
  const exprs: Array<Array<Expr | undefined>> = [];
  const claimed: string[] = [];
  const taken = new Set<string>();
  for (const [s, raw] of input.entries()) {
    if (!isRecord(raw) || !Array.isArray(raw.columns) || !Array.isArray(raw.rows)) {
      problem("shape", `第 ${s + 1} 张表要有 columns 和 rows 两个列表。`);
      continue;
    }
    const written = typeof raw.name === "string" ? cellText(clean(raw.name)).trim() : "";
    // (A sheet is named in a problem only where there are several.)
    const label = input.length === 1 ? "" : written === "" ? `第 ${s + 1} 张表的` : `「${written}」表的`;
    const before = problems.length;
    const columns: Column[] = [];
    for (const [c, col] of raw.columns.entries()) {
      if (!isRecord(col)) {
        problem("shape", `${label}第 ${c + 1} 列不是 {title, type}。`);
        continue;
      }
      const title = typeof col.title === "string" ? cellText(clean(col.title)).trim() : "";
      if (title === "") problem("shape", `${label}第 ${c + 1} 列没有 title。`);
      const type = col.type;
      if (typeof type !== "string" || !(COLUMN_TYPES as readonly string[]).includes(type)) {
        problem("shape", `「${title}」的 type 只能是 ${COLUMN_TYPES.join("、")} 之一。`);
        continue;
      }
      const column: Column = { title, type: type as ColumnType };
      if (col.calc !== undefined && col.calc !== null && col.calc !== "") {
        if (typeof col.calc !== "string") problem("formula", `「${title}」的 calc 要写成文字，比如 [单价]*[数量]。`);
        else column.calc = clean(col.calc).trim();
      }
      if (col.total !== undefined && col.total !== null && col.total !== "") {
        if (typeof col.total !== "string" || !(TOTAL_KINDS as readonly string[]).includes(col.total)) problem("formula", `「${title}」的 total 只能是 ${TOTAL_KINDS.join("、")} 之一。`);
        else if (col.total === "sum" && column.type === "percent") problem("formula", `「${title}」是百分比，加起来没有意义；total 可以写 average、min 或 max。`);
        else column.total = col.total as TotalKind;
      }
      columns.push(column);
    }
    if (columns.length === 0) {
      if (problems.length === before) problem("shape", `${label}columns 是空的。`);
      continue;
    }
    const keys = columns.map((c) => key(c.title));
    const twice = columns.find((c, i) => c.title !== "" && keys.indexOf(keys[i]!) !== i);
    if (twice) problem("shape", `有两列都叫「${twice.title}」，列名要不一样。`);

    // Calc: parsed against the titles, its columns numeric, no loop.
    const sheetExprs: Array<Expr | undefined> = columns.map(() => undefined);
    for (const [c, col] of columns.entries()) {
      if (col.calc === undefined) continue;
      if (!NUMERIC.has(col.type)) {
        problem("formula", `「${col.title}」是${col.type === "source" ? "出处" : "文字"}列，不能有 calc；要算的列 type 写 number、money、percent 或 date。`);
        continue;
      }
      try {
        const e = parseCalc(col.calc, keys);
        const wrong = refsOf(e).find((r) => !NUMERIC.has(columns[r]!.type));
        if (wrong !== undefined) problem("formula", `「${col.title}」的 calc 用到的 [${columns[wrong]!.title}] 不是数字列，算不了。`);
        else sheetExprs[c] = e;
      } catch (err) {
        if (err instanceof UnknownTitle) problem("formula", `「${col.title}」的 calc 里的 [${err.title}] 没有这一列。有的列：${columns.map((x) => x.title).join("、")}。`);
        else problem("formula", `「${col.title}」的 calc 写不通：只能用 [列名]、数字、+ - * / 和括号。`);
      }
    }
    const order = calcOrder(sheetExprs);
    if (order.loop.length > 0) problem("formula", `${order.loop.map((c) => `「${columns[c]!.title}」`).join("和")}的 calc 互相用到对方，算不出来。`);

    // The rows: each as long as the columns (a short row may leave out calc columns at its end), each cell of its column's type. A row
    // with nothing in it holds nothing and is not kept.
    let rows: Array<{ cells: Cell[]; at: number }> = [];
    for (const [r, row] of raw.rows.entries()) {
      if (!Array.isArray(row)) {
        problem("shape", `${label}rows 的第 ${r + 1} 行不是一个列表。`);
        continue;
      }
      const missing = columns.slice(row.length);
      if (row.length > columns.length || missing.some((c) => c.calc === undefined)) {
        problem("shape", `${label}第 ${r + 1} 行有 ${row.length} 格，表有 ${columns.length} 列（calc 列也占一格，写 null）。`);
        continue;
      }
      const cells: Cell[] = [];
      for (const [c, col] of columns.entries()) {
        const v: unknown = c < row.length ? row[c] : null;
        // A calc column's cells are ours: whatever was written there is not read.
        if (col.calc !== undefined) {
          cells.push(null);
          continue;
        }
        const read = readCell(col, v, clean);
        if (typeof read === "object" && read !== null) {
          problem("value", read.problem(`${label}「${col.title}」第 ${r + 1} 行`));
          cells.push(null);
        } else cells.push(read);
      }
      if (cells.some((v) => v !== null)) rows.push({ cells, at: r + 1 });
    }

    // A row the model added as its own total, wherever it is: ours to make. Only the last row may be one; it is held to what the rows
    // above it come to — a sum for numbers and money; a percentage is never summed, and gets their average instead (said).
    const isTotalRow = (cells: Cell[]) => cells.some((v, c) => columns[c]!.type === "text" && typeof v === "string" && TOTAL_LABEL.test(v.normalize("NFKC").trim()));
    const totalRows = rows.filter((row) => isTotalRow(row.cells));
    for (const row of totalRows) if (row !== rows.at(-1)) problem("total_claim", `${label}第 ${row.at} 行是合计行，下面还有别的行。合计不用自己写，在列上写 total；要分组小计就分成几张表。`);
    const last = rows.at(-1);
    if (totalRows.length > 0 && last && isTotalRow(last.cells) && rows.length > 1 && problems.length === before) {
      const above = rows.slice(0, -1).map((row) => row.cells);
      const facts: string[] = [];
      let wrong = false;
      for (const [c, col] of columns.entries()) {
        const v = last.cells[c];
        if (col.calc !== undefined || typeof v !== "number" || !(col.type === "number" || col.type === "money" || col.type === "percent")) continue;
        const ns = above.map((cells) => cells[c]).filter((x): x is number => typeof x === "number");
        const sum = ns.reduce((a, b) => a + b, 0);
        if (col.type === "percent") {
          const average = ns.length === 0 ? null : sum / ns.length;
          if (average !== null && (near(v, average) || near(v, sum))) {
            col.total = "average";
            facts.push(`「${col.title}」是百分比，不加总；表下面算的是平均 ${said(average)}%。`);
          } else {
            problem("total_claim", `你写的合计里「${col.title}」是 ${said(v)}%，百分比不加总；上面的平均是 ${average === null ? "（没有数）" : `${said(average)}%`}。合计不用自己写，在那一列写 total。`);
            wrong = true;
          }
        } else if (near(v, sum)) {
          col.total ??= "sum";
          facts.push(`「${col.title}」`);
        } else {
          problem("total_claim", `你写的合计里「${col.title}」是 ${said(v)}，上面加起来是 ${said(sum)}。合计不用自己写，在那一列写 total。`);
          wrong = true;
        }
      }
      if (!wrong) {
        rows = rows.slice(0, -1);
        const sums = facts.filter((f) => !f.includes("百分比"));
        if (sums.length > 0) claimed.push(`你写的合计行改成了表下面算出来的合计：${sums.join("")}。`);
        claimed.push(...facts.filter((f) => f.includes("百分比")));
      }
    }

    // Empty: nothing in it at all — said only when nothing else was (a row refused for its shape is not an empty table).
    if (problems.length === before && rows.length === 0) problem("empty", label === "" ? "表是空的，没有发：rows 里没有内容。" : `${label.slice(0, -1)}是空的：rows 里没有内容。`);
    sheets.push({ name: sheetName(written, s, taken), columns, rows: rows.map((row) => row.cells) });
    exprs.push(sheetExprs);
  }
  if (problems.length > 0) return { ok: false, problems };

  // Calculated, column by column in an order where what a column uses comes first; then the totals. A result that is not a finite
  // number, or too large for its 15 digits to hold it exactly, is refused: a file never shows a number we rounded or could not make.
  const calculated: Checked["calculated"] = [];
  const totals: Checked["totals"] = [];
  const many = sheets.length > 1;
  for (const [s, sheet] of sheets.entries()) {
    const where = many ? `「${sheet.name}」表的` : "";
    const sheetExprs = exprs[s]!;
    const values: Array<Array<number | null | undefined>> = sheet.rows.map((row) => row.map(() => undefined));
    const numberAt = (r: number, c: number): number | null => {
      const col = sheet.columns[c]!;
      if (col.calc !== undefined) return values[r]![c] ?? null;
      const v = sheet.rows[r]![c];
      if (v === null || v === undefined) return null;
      if (col.type === "date") return dateSerial(v as string);
      return col.type === "percent" ? (v as number) / 100 : (v as number);
    };
    const result = (v: number, what: string): number | null => {
      if (!Number.isFinite(v)) {
        problem("formula", `${where}${what}算出来不是一个数，算不出来。`);
        return null;
      }
      if (Math.abs(v) >= CALCULATED_MAX) {
        problem("formula", `${where}${what}算出来是 ${v.toExponential(3)}，大到 Excel 存不准；检查一下用到的数。`);
        return null;
      }
      return tidy(v);
    };
    for (const c of calcOrder(sheetExprs).order) {
      for (const r of sheet.rows.keys()) {
        try {
          const v = evaluate(sheetExprs[c]!, (col) => numberAt(r, col));
          values[r]![c] = v === null ? null : result(v, `「${sheet.columns[c]!.title}」第 ${r + 1} 行`);
        } catch {
          problem("formula", `${where}「${sheet.columns[c]!.title}」第 ${r + 1} 行要除以 0，算不出来。`);
        }
      }
    }
    calculated.push(values);
    const sheetTotals: Array<number | undefined> = [];
    for (const [c, col] of sheet.columns.entries()) {
      if (col.total === undefined) {
        sheetTotals.push(undefined);
        continue;
      }
      if (col.total === "count") {
        sheetTotals.push(sheet.rows.filter((row, r) => (col.calc !== undefined ? values[r]![c] != null : row[c] !== null)).length);
        continue;
      }
      if (TEXTUAL.has(col.type)) {
        problem("formula", `${where}「${col.title}」不是数字列，total 只能写 count。`);
        sheetTotals.push(undefined);
        continue;
      }
      const ns = sheet.rows.map((_, r) => numberAt(r, c)).filter((n): n is number => n !== null);
      if (ns.length === 0) {
        problem("formula", `${where}「${col.title}」列没有数，算不了 total。`);
        sheetTotals.push(undefined);
        continue;
      }
      const sum = ns.reduce((a, b) => a + b, 0);
      const v = col.total === "sum" ? sum : col.total === "average" ? sum / ns.length : col.total === "min" ? Math.min(...ns) : Math.max(...ns);
      sheetTotals.push(result(v, `「${col.title}」的 total`) ?? undefined);
    }
    totals.push(sheetTotals);
  }
  if (problems.length > 0) return { ok: false, problems };
  const table: Table = { kind: "xlsx", sheets };
  return { ok: true, checked: { table: stored(table, calculated, totals), calculated, totals, exprs, claimed } };
}

/** A cell of `col` read from what the model wrote: its stored value, or how to say what is wrong with it. */
function readCell(col: Column, v: unknown, clean: (s: string) => string): Cell | { problem: (where: string) => string } {
  if (v === null || v === undefined || (typeof v === "string" && cellText(v).trim() === "")) return null;
  switch (col.type) {
    case "number":
    case "money":
    case "percent": {
      const n = readNumber(v, col.type === "percent");
      if (n === null) return { problem: (where) => `${where}是「${shortly(v)}」，不是数字。说明放进文字列，数字列只写数。` };
      if (typeof n === "object") {
        const readings = n.readings.map((x) => said(x));
        return { problem: (where) => `${where}是「${shortly(v)}」，读不准是${readings.length > 1 ? ` ${readings.join(" 还是 ")}` : ` ${readings[0]} 吗`}；写成不带分隔符的数，小数点用「.」。` };
      }
      // Written as text, its own digits say whether 15 hold it; a JSON number beyond the safe integers has lost digits already.
      if (significantDigits(v, n) > DIGITS_MAX || (typeof v === "number" && !heldExactly(n))) return { problem: (where) => `${where}的 ${shortly(v)} 超过 ${DIGITS_MAX} 位有效数字，Excel 存不准；编号这类写进 text 列，加引号写成文字。` };
      return n;
    }
    case "date": {
      const d = readDate(v);
      return d ?? { problem: (where) => `${where}是「${shortly(v)}」，不是日期（写成 2026-12-16 这样）。` };
    }
    case "link": {
      const s = typeof v === "string" ? cellText(clean(v)).trim() : "";
      if (s === "") return null;
      return readLink(s) === null ? { problem: (where) => `${where}不是 http:// 或 https:// 开头的网址。` } : s;
    }
    default: {
      // A number written without quotes in a text column (an id, a phone number) is kept as its digits only while it is held exactly:
      // one longer than JavaScript holds has lost digits already, and is never stored as if it were what the model meant.
      if (typeof v === "number" && (!Number.isFinite(v) || !heldExactly(v))) return { problem: (where) => `${where}写成了数字，长到存不准（成了 ${String(v)}）；编号这类加引号写成文字。` };
      if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") return { problem: (where) => `${where}不是文字。` };
      const s = cellText(clean(String(v)));
      if (charCount(s) > CELL_MAX_CHARS) return { problem: (where) => `${where}有 ${charCount(s)} 个字，Excel 一格最多 ${CELL_MAX_CHARS} 个字。` };
      return s.trim() === "" ? null : s;
    }
  }
}

/** What a wrong value is said as: its first 20 characters. */
const shortly = (v: unknown): string => {
  const s = typeof v === "string" ? v : JSON.stringify(v) ?? String(v);
  const chars = Array.from(s);
  return chars.length > 20 ? `${chars.slice(0, 20).join("")}…` : s;
};

/** The calc columns in an order where every column comes after those it uses; `loop`: columns that use each other. */
function calcOrder(exprs: ReadonlyArray<Expr | undefined>): { order: number[]; loop: number[] } {
  const order: number[] = [];
  const state = exprs.map(() => 0); // 0 not seen, 1 on the path, 2 done
  const loop = new Set<number>();
  const visit = (c: number, path: number[]): void => {
    if (state[c] === 2) return;
    if (state[c] === 1) {
      for (const p of path.slice(path.indexOf(c))) loop.add(p);
      return;
    }
    state[c] = 1;
    for (const r of refsOf(exprs[c]!)) if (exprs[r] !== undefined) visit(r, [...path, r]);
    state[c] = 2;
    order.push(c);
  };
  for (const [c, e] of exprs.entries()) if (e !== undefined) visit(c, [c]);
  return { order: order.filter((c) => !loop.has(c)), loop: [...loop] };
}

/** At most `PROBLEMS_SHOWN` problems as the model is told them, then how many more there are. */
export function problemLines(problems: readonly Problem[]): string[] {
  const shown = problems.slice(0, PROBLEMS_SHOWN).map((p) => p.text);
  return problems.length > PROBLEMS_SHOWN ? [...shown, `还有 ${problems.length - PROBLEMS_SHOWN} 处。`] : shown;
}

// --- the stored form, and what people and the model are shown of it -----------------------------------------------------------

/** A value in the model's terms (a percent as 15, a date as `YYYY-MM-DD`) from the file's (0.15, a serial). */
function modelValue(type: ColumnType, v: number | null | undefined): Cell {
  if (v === null || v === undefined) return null;
  if (type === "percent") return tidy(v * 100);
  if (type === "date") return isoOfSerial(v);
  return v;
}

/**
 * The table as it is stored and shown again: every calc cell holding the value the file shows, each sheet's totals by column title, all
 * in the model's terms. What `read_file`, a later reply's record and the preview read; never calculated again (what was guarded is what
 * is shown).
 */
function stored(table: Table, calculated: Checked["calculated"], totals: Checked["totals"]): Table {
  return {
    kind: "xlsx",
    sheets: table.sheets.map((sheet, s) => {
      const rows = sheet.rows.map((row, r) => row.map((v, c) => (sheet.columns[c]!.calc !== undefined ? modelValue(sheet.columns[c]!.type, calculated[s]![r]![c]) : v)));
      const sums: Record<string, Cell> = {};
      for (const [c, col] of sheet.columns.entries()) {
        const t = totals[s]![c];
        if (t !== undefined && col.total !== undefined) sums[col.title] = col.total === "count" ? t : modelValue(col.type, t);
      }
      return Object.keys(sums).length > 0 ? { name: sheet.name, columns: sheet.columns, rows, totals: sums } : { name: sheet.name, columns: sheet.columns, rows };
    }),
  };
}

/** A cell as it shows in the file: `12,000`, `12,000.50`, `15%`, `2026-12-16`, text as it is (in the model's terms). */
export function shownValue(type: ColumnType, v: number | string | null): string {
  if (v === null) return "";
  if (typeof v === "string") return v;
  switch (type) {
    case "money":
      return Number.isInteger(v) ? v.toLocaleString("en-US") : v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    case "percent":
      return `${Number(tidy(v).toFixed(2))}%`;
    default:
      return String(tidy(v));
  }
}

/** A date serial (the 1900 system) as `YYYY-MM-DD`. */
function isoOfSerial(serial: number): string {
  const days = Math.floor(serial);
  const at = new Date(Date.UTC(1899, 11, 30) + (days < 61 ? days + 1 : days) * DAY_MS);
  return at.toISOString().slice(0, 10);
}

/** The preview a chat shows under the file card (design §3): the first sheet's first `PREVIEW_ROWS` rows of `PREVIEW_COLUMNS` columns. */
export const PREVIEW_ROWS = 5;
export const PREVIEW_COLUMNS = 6;
/** The longest a preview cell is, in characters. */
export const PREVIEW_CELL_MAX = 40;
export interface Preview {
  columns: string[];
  rows: string[][];
  rowCount: number;
  columnCount: number;
}

const cut = (s: string, max: number): string => {
  const chars = Array.from(s.replace(/\n/g, " "));
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : chars.join("");
};

/** The preview of a stored table (what was guarded is what is shown). */
export function previewOf(table: Table): Preview {
  const sheet = table.sheets[0]!;
  const cols = sheet.columns.slice(0, PREVIEW_COLUMNS);
  return {
    columns: cols.map((c) => cut(c.title, PREVIEW_CELL_MAX)),
    rows: sheet.rows.slice(0, PREVIEW_ROWS).map((row) => cols.map((col, c) => cut(shownValue(col.type, row[c] ?? null), PREVIEW_CELL_MAX))),
    rowCount: sheet.rows.length,
    columnCount: sheet.columns.length,
  };
}

/** The table as the model reads it later (`read_file`, a later reply's record): the stored structure, as it is. */
export const modelView = (table: Table): { sheets: Sheet[] } => ({ sheets: table.sheets });

/** What the model is told of the totals it asked for, by sheet and column: the numbers we computed, so it never computes them. */
export function totalsSaid(table: Table): Array<{ sheet?: string; column: string; total: TotalKind; value: Cell }> {
  const out: Array<{ sheet?: string; column: string; total: TotalKind; value: Cell }> = [];
  const many = table.sheets.length > 1;
  for (const sheet of table.sheets) {
    for (const col of sheet.columns) {
      const v = sheet.totals?.[col.title];
      if (v === undefined || col.total === undefined) continue;
      out.push({ ...(many ? { sheet: sheet.name } : {}), column: col.title, total: col.total, value: v });
    }
  }
  return out;
}

/** 「3 行 · 5 列」 of each sheet, as the answer says what was made. */
export const sizeSaid = (table: Table): string => table.sheets.map((s) => `「${s.name}」${s.rows.length} 行 · ${s.columns.length} 列`).join("；");

// --- the place's guard: what a cell shows, and leaving out what may not be sent -----------------------------------------------

/** A place in a table the guard reads: a sheet's name, a column's title, a cell, or a column's total. */
export type Spot = { s: number; name: true } | { s: number; title: number } | { s: number; r: number; c: number } | { s: number; total: number };

/**
 * Everything a stored table shows, each as the guard must read it: a sheet's name, each title, each cell and each total — a number both
 * as written and as the file shows it (`884212`, `884,212`), a calculated one as much as a typed one.
 */
export function guardForms(table: Table): Array<{ spot: Spot; text: string }> {
  const out: Array<{ spot: Spot; text: string }> = [];
  const forms = (type: ColumnType, v: Cell): string => (typeof v === "number" ? `${String(v)}\n${shownValue(type, v)}` : v ?? "");
  table.sheets.forEach((sheet, s) => {
    out.push({ spot: { s, name: true }, text: sheet.name });
    sheet.columns.forEach((col, c) => {
      out.push({ spot: { s, title: c }, text: col.title });
      const t = sheet.totals?.[col.title];
      if (t !== undefined) out.push({ spot: { s, total: c }, text: forms(col.type, t) });
    });
    sheet.rows.forEach((row, r) => row.forEach((v, c) => v !== null && out.push({ spot: { s, r, c }, text: forms(sheet.columns[c]!.type, v) })));
  });
  return out;
}

/**
 * `checked` with the cells at `spots` left out (the place's guard found something there that may not be sent here): each such cell
 * empty; a calc cell that used one of them empty too (its value would carry it), with no formula; a total of a column that lost a cell
 * dropped, never recalculated. What was left out, said plainly for the model (`left`).
 */
export function withhold(checked: Checked, spots: ReadonlyArray<Extract<Spot, { r: number }> | Extract<Spot, { total: number }>>): { checked: Checked; left: string[] } {
  const sheets = checked.table.sheets.map((sheet) => ({ ...sheet, columns: sheet.columns.map((c) => ({ ...c })), rows: sheet.rows.map((r) => [...r]) }));
  const calculated = checked.calculated.map((sheet) => sheet.map((row) => [...row]));
  const totals = checked.totals.map((sheet) => [...sheet]);
  const left: string[] = [];
  const touched = sheets.map(() => new Set<number>());
  /** Per sheet, the cells emptied here (`row,column`). */
  const emptied = sheets.map(() => new Set<string>());
  for (const spot of spots) {
    const sheet = sheets[spot.s]!;
    const where = sheets.length > 1 ? `「${sheet.name}」表` : "";
    if ("total" in spot) {
      totals[spot.s]![spot.total] = undefined;
      touched[spot.s]!.add(spot.total);
      continue;
    }
    sheet.rows[spot.r]![spot.c] = null;
    if (calculated[spot.s]![spot.r]![spot.c] !== undefined) calculated[spot.s]![spot.r]![spot.c] = null;
    touched[spot.s]!.add(spot.c);
    emptied[spot.s]!.add(`${spot.r},${spot.c}`);
    left.push(`${where}「${sheet.columns[spot.c]!.title}」第 ${spot.r + 1} 行`);
  }
  // A calc cell whose calc uses an emptied cell of its row is emptied too, in the calc's own order.
  sheets.forEach((sheet, s) => {
    const exprs = checked.exprs[s]!;
    for (const c of calcOrder(exprs).order) {
      const uses = refsOf(exprs[c]!);
      sheet.rows.forEach((row, r) => {
        if (row[c] !== null && uses.some((u) => emptied[s]!.has(`${r},${u}`))) {
          row[c] = null;
          calculated[s]![r]![c] = null;
          touched[s]!.add(c);
          emptied[s]!.add(`${r},${c}`);
        }
      });
    }
    // A total over a column that lost a cell is dropped: recalculated, it would be a number nobody asked for.
    for (const c of touched[s]!) {
      if (sheet.columns[c]!.total === undefined) continue;
      totals[s]![c] = undefined;
      left.push(`${sheets.length > 1 ? `「${sheet.name}」表` : ""}「${sheet.columns[c]!.title}」的 total`);
      delete sheet.columns[c]!.total;
    }
  });
  const table = stored({ kind: "xlsx", sheets: sheets.map(({ name, columns, rows }) => ({ name, columns, rows })) }, calculated, totals);
  return { checked: { ...checked, table, calculated, totals }, left };
}

// --- what changed since an earlier table --------------------------------------------------------------------------------------

/**
 * The facts of what `next` changes of `earlier`, counted by us (design §1 "Changing an earlier file"): sheets added and removed (by
 * their stored, unique names), columns added and removed, and every row added, removed or changed — each named, with each changed cell.
 */
export function changesSince(earlier: Table, next: Table): string[] {
  const facts: string[] = [];
  const pairs: Array<[Sheet, Sheet]> = [];
  if (earlier.sheets.length === 1 && next.sheets.length === 1) {
    pairs.push([earlier.sheets[0]!, next.sheets[0]!]);
    if (key(earlier.sheets[0]!.name) !== key(next.sheets[0]!.name)) facts.push(`表名从「${earlier.sheets[0]!.name}」改成了「${next.sheets[0]!.name}」`);
  } else {
    const before = new Map(earlier.sheets.map((s) => [key(s.name), s]));
    const after = new Map(next.sheets.map((s) => [key(s.name), s]));
    for (const [k, s] of after) {
      const was = before.get(k);
      if (was) pairs.push([was, s]);
      else facts.push(`多了「${s.name}」表`);
    }
    for (const [k, s] of before) if (!after.has(k)) facts.push(`少了「${s.name}」表（${s.rows.length} 行）`);
  }
  const many = pairs.length > 1;
  for (const [was, now] of pairs) {
    const where = many ? `「${now.name}」表：` : "";
    const colsBefore = was.columns.map((c) => key(c.title));
    const colsAfter = now.columns.map((c) => key(c.title));
    const added = now.columns.filter((_, i) => !colsBefore.includes(colsAfter[i]!)).map((c) => `「${c.title}」`);
    const removed = was.columns.filter((_, i) => !colsAfter.includes(colsBefore[i]!)).map((c) => `「${c.title}」`);
    if (added.length > 0) facts.push(`${where}多了${added.join("")}${added.length > 1 ? ` ${added.length} 列` : "一列"}`);
    if (removed.length > 0) facts.push(`${where}少了${removed.join("")}${removed.length > 1 ? ` ${removed.length} 列` : "一列"}`);
    for (const [i, col] of now.columns.entries()) {
      const j = colsBefore.indexOf(colsAfter[i]!);
      if (j < 0) continue;
      const old = was.columns[j]!;
      if (old.type !== col.type) facts.push(`${where}「${col.title}」的类型从 ${old.type} 改成了 ${col.type}`);
      if ((old.calc ?? "") !== (col.calc ?? "")) facts.push(`${where}「${col.title}」的 calc 变了`);
      if ((old.total ?? "") !== (col.total ?? "")) facts.push(`${where}「${col.title}」的 total ${old.total === undefined ? `加上了 ${col.total}` : col.total === undefined ? "去掉了" : `从 ${old.total} 改成了 ${col.total}`}`);
    }
    // Rows: by a key column when both tables have one (the first text column, its values all there and different), else by place.
    const keyAt = (s: Sheet): number => {
      const c = s.columns.findIndex((col) => col.type === "text" && col.calc === undefined);
      if (c < 0) return -1;
      const ks = s.rows.map((row) => (typeof row[c] === "string" ? key(row[c] as string) : ""));
      return ks.every((k) => k !== "") && new Set(ks).size === ks.length ? c : -1;
    };
    const kw = keyAt(was);
    const kn = keyAt(now);
    const byKey = kw >= 0 && kn >= 0 && key(was.columns[kw]!.title) === key(now.columns[kn]!.title);
    const rowKey = (s: Sheet, at: number, r: number): string => (byKey ? key(s.rows[r]![at] as string) : String(r));
    const shownKey = (s: Sheet, at: number, r: number): string => (byKey ? `「${s.rows[r]![at] as string}」` : `第 ${r + 1} 行`);
    const beforeRows = new Map(was.rows.map((_, r) => [rowKey(was, kw, r), r]));
    const afterRows = new Map(now.rows.map((_, r) => [rowKey(now, kn, r), r]));
    const goneRows = [...beforeRows].filter(([k]) => !afterRows.has(k)).map(([, r]) => shownKey(was, kw, r));
    const newRows = [...afterRows].filter(([k]) => !beforeRows.has(k)).map(([, r]) => shownKey(now, kn, r));
    if (newRows.length > 0) facts.push(`${where}多了 ${newRows.length} 行：${newRows.join("、")}`);
    if (goneRows.length > 0) facts.push(`${where}少了 ${goneRows.length} 行：${goneRows.join("、")}`);
    const kept = [...afterRows].filter(([k]) => beforeRows.has(k));
    if (goneRows.length === 0) facts.push(`${where}原来的 ${was.rows.length} 行都在`);
    // Every row both have whose cells changed (in the columns both have and neither calculates), each changed cell named.
    const changedRows: string[] = [];
    for (const [k, r] of kept) {
      const r0 = beforeRows.get(k)!;
      const cells: string[] = [];
      for (const [i, col] of now.columns.entries()) {
        const j = colsBefore.indexOf(colsAfter[i]!);
        if (j < 0 || col.calc !== undefined || was.columns[j]!.calc !== undefined) continue;
        const a = was.rows[r0]![j] ?? null;
        const b = now.rows[r]![i] ?? null;
        if (a === b) continue;
        cells.push(`「${col.title}」${a === null ? "（空）" : said2(a)} → ${b === null ? "（空）" : said2(b)}`);
      }
      if (cells.length > 0) changedRows.push(`${shownKey(now, kn, r)}的${cells.join("，")}`);
    }
    if (changedRows.length > 0) facts.push(`${where}改了 ${changedRows.length} 行：${changedRows.join("；")}`);
    else if (kept.length > 0) facts.push(`${where}其他格子没变`);
    if (byKey && goneRows.length === 0 && newRows.length === 0 && kept.some(([k], i) => beforeRows.get(k) !== i)) facts.push(`${where}行的顺序变了`);
  }
  return facts;
}

const said2 = (v: string | number): string => (typeof v === "number" ? said(v) : `「${cut(v, 20)}」`);

// --- what the source column says ---------------------------------------------------------------------------------------------

/** The file numbers a source cell names (`f1`, `〔f2〕`, full-width too), in its order. */
export const fileNumbersIn = (text: string): string[] => [...text.normalize("NFKC").matchAll(/(?<![a-z0-9_])〔?f(\d{1,6})〕?(?![a-z0-9_])/gi)].map((m) => `f${Number(m[1])}`);

/**
 * The source check (design §1, "Sources"): a number in a row whose source cell names a file this reply read, that is not in what
 * it read of that file (separators, ¥ and full-width digits aside). How many such cells there are: a judgement that can be wrong
 * (1.2万 written as 12000), so it is counted, never refused, until a bench shows it raises no false alarm.
 */
export function sourceMisses(table: Table, readText: (fileNumber: string) => string | null): number {
  let misses = 0;
  const normalised = new Map<string, string | null>();
  const textOf = (f: string): string | null => {
    if (!normalised.has(f)) {
      const t = readText(f);
      normalised.set(f, t === null ? null : t.normalize("NFKC").replace(/[,，\s¥$€£円元]/g, ""));
    }
    return normalised.get(f)!;
  };
  for (const sheet of table.sheets) {
    const sourceAt = sheet.columns.findIndex((c) => c.type === "source");
    if (sourceAt < 0) continue;
    for (const row of sheet.rows) {
      const cited = typeof row[sourceAt] === "string" ? fileNumbersIn(row[sourceAt] as string) : [];
      const texts = cited.map(textOf).filter((t): t is string => t !== null);
      if (texts.length === 0) continue;
      for (const [c, col] of sheet.columns.entries()) {
        const v = row[c];
        if (col.calc !== undefined || typeof v !== "number" || (col.type !== "number" && col.type !== "money" && col.type !== "percent")) continue;
        const written = String(tidy(v)).replace(/^-/, "");
        const pattern = new RegExp(`(?<![0-9.])${written.replace(/\./g, "\\.")}(?![0-9])`);
        if (!texts.some((t) => pattern.test(t))) misses++;
      }
    }
  }
  return misses;
}

/** Every file number the source cells name, once each. */
export function citedFiles(table: Table): string[] {
  const out = new Set<string>();
  for (const sheet of table.sheets) {
    const at = sheet.columns.findIndex((c) => c.type === "source");
    if (at < 0) continue;
    for (const row of sheet.rows) if (typeof row[at] === "string") for (const f of fileNumbersIn(row[at] as string)) out.add(f);
  }
  return [...out];
}

/**
 * The source cells with each file number replaced by the file's name (`f1 第4行` → `A公司报价.xlsx 第4行`): a person reading the
 * workbook has no use for a number that meant something only in the reply that made it, and neither has a later reply.
 */
export function withFileNames(table: Table, nameOf: (fileNumber: string) => string | null): Table {
  return {
    ...table,
    sheets: table.sheets.map((sheet) => {
      const at = sheet.columns.findIndex((c) => c.type === "source");
      if (at < 0) return sheet;
      return {
        ...sheet,
        rows: sheet.rows.map((row) =>
          typeof row[at] !== "string"
            ? row
            : row.map((v, c) =>
                c !== at ? v : (v as string).replace(/(?<![A-Za-z0-9_])[〔﹝［\[]?[fｆＦF]([0-9０-９]{1,6})[〕﹞］\]]?(?![A-Za-z0-9_])/g, (m, n: string) => nameOf(`f${Number(n.normalize("NFKC"))}`) ?? m),
              ),
        ),
      };
    }),
  };
}
