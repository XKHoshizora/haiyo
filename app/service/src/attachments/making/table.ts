import { add, decimalText, DIGITS_MAX, div, exactScale, HUNDRED, mul, neg, numberDecimal, parseDecimal, rat, roundHalfEven, significantDigits, sub, toNumber, ZERO, type Rat } from "./decimal.ts";

/**
 * A table an Agent makes (design 2026-12-16, docs/design/2026-12-16-office-files.md §1, §5; the second review's rules): what the model
 * writes for a `.xlsx` — typed columns and rows, with columns it wants calculated (`calc`) and totals it declares (`total`) — checked,
 * calculated BY US, exactly, and laid out for the writer (xlsx.ts). Nothing is guessed:
 *
 *  - A number is a JSON number or plain digits (`1234.5`, `-3`): a separator, a currency sign, `%`, a space or a full-width digit in a
 *    number cell is refused, naming the cell. Currency and units belong to the column (`unit`), and a percent column holds the number
 *    of percent (15 is 15 %). A date is `YYYY-MM-DD`.
 *  - Every calculation is exact (decimal.ts: rationals of big integers, no binary floating point). A result is an exact decimal of at
 *    most 15 significant digits, or the table is refused — never rounded; only a division can leave a result without an exact decimal,
 *    and it is rounded to the column's decimals (its formula then carries ROUND, so Excel shows the same).
 *  - Totals only by declaration (`total`: `sum` for numbers and money, `avg` for percentages); we write the totals row. A row the model
 *    typed as a total — by its words, or an unlabelled row whose number is the sum of the rows above — is refused.
 *  - A formula only from our code (`calc`, `total`); text is stored as written, so text never becomes a formula in any program.
 *
 * Pure: no database, no clock, no I/O. Runs in the making worker. Erasable TypeScript only.
 */

/** The type an Excel workbook is recorded as. */
export const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

export const COLUMN_TYPES = ["text", "number", "money", "percent", "date", "link", "source"] as const;
export type ColumnType = (typeof COLUMN_TYPES)[number];
export const TOTAL_KINDS = ["sum", "avg"] as const;
export type TotalKind = (typeof TOTAL_KINDS)[number];
/** The most decimals a column may state. */
export const DECIMALS_MAX = 6;
/** The decimals a division is rounded to when its column states none. */
export const DECIMALS_DEFAULT = 2;

/** A column as the model writes it and as it is stored. */
export interface Column {
  title: string;
  type: ColumnType;
  /** A number column's unit or currency (`元`, `kg`, `USD`): shown with its title, never in a cell. */
  unit?: string;
  /** How many decimals a number column shows, and a division in it is rounded to. */
  decimals?: number;
  /** `[column title]`, numbers, `+ - * / ( )`: calculated for every row by us. */
  calc?: string;
  total?: TotalKind;
}
/**
 * A cell as it is stored, in the model's terms: text (text, link, source) or null; a number (number, money; a percent as its number of
 * percent, 15 for 15 %) of at most 15 significant digits, exact as a JSON number; a date as `YYYY-MM-DD`. A calc column's cells hold what
 * we calculated.
 */
export type Cell = string | number | null;
export interface Sheet {
  name: string;
  columns: Column[];
  rows: Cell[][];
  /** Each declared total by its column's title, as calculated (in the model's terms). */
  totals?: Record<string, number>;
}
/** What is stored beside the file (`attachments.made`, migration 154): the checked, calculated structure. */
export interface Table {
  kind: "xlsx";
  sheets: Sheet[];
}

/** The most problems one answer lists; the rest are counted (「还有 N 处」). */
export const PROBLEMS_SHOWN = 10;
/** Excel's own limit of one cell's text. */
export const CELL_MAX_CHARS = 32_767;
export { DIGITS_MAX };
/** The checks a file can fail, by name: what is counted (never what was written). */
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

/** A title or name as it is compared with another: NFKC, trimmed, spaces folded, case folded. */
export const key = (s: string): string => s.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();

/** The table's language, by its own words: kana means Japanese, Han Chinese, anything else English. */
export function languageOf(texts: Iterable<string>): "zh" | "ja" | "en" {
  let han = false;
  for (const t of texts) {
    if (/[\u3040-\u30FF\u31F0-\u31FF\uFF66-\uFF9F]/.test(t)) return "ja";
    if (/\p{Script=Han}/u.test(t)) han = true;
  }
  return han ? "zh" : "en";
}

// --- reading what the model wrote ---------------------------------------------------------------------------------------------

/** A number cell exactly as the model wrote it — a JSON number or plain digits — or null for anything else. */
export function readNumber(v: unknown): Rat | null {
  if (typeof v === "number") return numberDecimal(v);
  if (typeof v === "string") return parseDecimal(v.trim());
  return null;
}

/** A date as `YYYY-MM-DD`, a real day from 1900 on; null for anything else. */
export function readDate(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v.trim());
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const at = new Date(Date.UTC(y, mo - 1, d));
  if (at.getUTCFullYear() !== y || at.getUTCMonth() !== mo - 1 || at.getUTCDate() !== d || y < 1900) return null;
  return m[0];
}

const DAY_MS = 86_400_000;
/**
 * A date's Excel serial (the 1900 system): days since 1899-12-30 — Excel counts a 29 February 1900 that never was, so a date before
 * 1 March 1900 is one less (1900-01-01 is 1). A whole number.
 */
export function dateSerial(iso: string): number {
  const days = Math.round((Date.parse(`${iso}T00:00:00Z`) - Date.UTC(1899, 11, 30)) / DAY_MS);
  return iso < "1900-03-01" ? days - 1 : days;
}
/** A whole serial as `YYYY-MM-DD`. */
export function isoOfSerial(serial: number): string {
  const at = new Date(Date.UTC(1899, 11, 30) + (serial < 61 ? serial + 1 : serial) * DAY_MS);
  return at.toISOString().slice(0, 10);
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

/** A stored number exactly (every stored number has at most 15 significant digits, so its JSON form is exact). */
const ratOf = (n: number): Rat => numberDecimal(n)!;
/** A number as the model is told it: exact, with thousands separators: `23,400`, `12.5`. */
export const said = (n: number | Rat): string => {
  const text = typeof n === "number" ? decimalText(ratOf(n)) : decimalText(n);
  const [whole, fraction] = text.split(".");
  return `${whole!.replace(/\B(?=(\d{3})+$)/g, ",")}${fraction === undefined ? "" : `.${fraction}`}`;
};

// --- calc --------------------------------------------------------------------------------------------------------------------

/** A calc, parsed: what its formula and its value are made from. A number is kept as the model wrote it (plain digits). */
export type Expr =
  | { k: "num"; text: string }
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

/** Parses a calc against `titles` (each column's `key`): plain numbers, `[title]`, `+ - * / ( )` (`×` `÷` and full-width signs too). */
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
    // A number in a calc as in a cell: plain ASCII digits only.
    const m = /^(\d+(?:\.\d+)?)/.exec(s.slice(at));
    if (!m) throw new CalcSyntax("not a number");
    at += m[1]!.length;
    return { k: "num", text: m[1]! };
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

export const refsOf = (e: Expr): number[] =>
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

/** The formula of `e` in Excel row `row` (1-based). */
export function formulaOf(e: Expr, row: number): string {
  switch (e.k) {
    case "num":
      return e.text;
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
/** `e` for one row, exactly, by the values of `value(col)` (null when a cell it uses is empty: then it is empty too). */
function evaluate(e: Expr, value: (col: number) => Rat | null): Rat | null {
  switch (e.k) {
    case "num":
      return parseDecimal(e.text)!;
    case "ref":
      return value(e.col);
    case "neg": {
      const v = evaluate(e.e, value);
      return v === null ? null : neg(v);
    }
    case "group":
      return evaluate(e.e, value);
    case "op": {
      const a = evaluate(e.a, value);
      const b = evaluate(e.b, value);
      if (a === null || b === null) return null;
      if (e.op === "/" && b.p === 0n) throw new DivisionByZero();
      return e.op === "+" ? add(a, b) : e.op === "-" ? sub(a, b) : e.op === "*" ? mul(a, b) : div(a, b);
    }
  }
}

// --- checking ----------------------------------------------------------------------------------------------------------------

const NUMERIC: ReadonlySet<ColumnType> = new Set(["number", "money", "percent", "date"]);
const TEXTUAL: ReadonlySet<ColumnType> = new Set(["text", "link", "source"]);

/**
 * What a typed total row says of itself: its words, NFKC and case-folded, with what brackets hold (a unit, a note) taken out. A word of
 * a total anywhere in it (合计 总计 小计 合計 総計), English ones as words (total, subtotal, sum), and 計 as the whole label.
 */
export function totalWord(text: string): boolean {
  const s = text.normalize("NFKC").toLowerCase().replace(/[(（[【〔][^)）\]】〕]*[)）\]】〕]/g, "").trim();
  if (/合计|总计|小计|合計|総計|總計|小計/.test(s)) return true;
  if (/(?<![\p{L}\p{N}])(total|subtotal|sum|grand total)(?![\p{L}\p{N}])/u.test(s)) return true;
  return /^[\s:：.。]*計[\s:：.。]*$/.test(s);
}

/**
 * Excel's sheet-name rules applied to `wanted`, unique among `taken` (by `key`: NFKC and case folded, so `A` and `Ａ` are one name):
 * no `\ / ? * [ ] :`, not starting or ending with `'`, not `History`, at most 31 UTF-16 units without splitting a pair; an empty one is
 * `Sheet<n>`. The name a sheet is stored, written and compared under.
 */
export function sheetName(wanted: string, index: number, taken: Set<string>): string {
  let name = wanted.replace(/[\\/?*[\]:\uFF3C\uFF0F\uFF1F\uFF0A\uFF3B\uFF3D\uFF1A]/g, "_").replace(/[\t\n]/g, " ").trim().replace(/^'+|'+$/g, "").trim();
  if (name === "") name = `Sheet${index + 1}`;
  if (key(name) === "history") name = `${name}_`;
  const fit = (s: string, max: number): string => {
    let out = "";
    for (const ch of s) {
      if (out.length + ch.length > max) break;
      out += ch;
    }
    return out.replace(/'+$/, "");
  };
  let candidate = fit(name, 31);
  for (let n = 2; taken.has(key(candidate)); n++) candidate = `${fit(name, 31 - ` (${n})`.length)} (${n})`;
  taken.add(key(candidate));
  return candidate;
}

/** A number as the file holds it: its exact decimal, and for a calc or total cell its formula. */
export interface FileNumber {
  v: string;
  f?: string;
}
/** A calculated table: the stored form, and the numbers as the file holds them. */
export interface Checked {
  table: Table;
  /** Per sheet, per row, per column: a number, date or calc cell as the file holds it (a percent as its fraction, a date its serial). */
  file: Array<Array<Array<FileNumber | null>>>;
  /** Per sheet, per column: the declared total as the file holds it. */
  totals: Array<Array<FileNumber | undefined>>;
}

export type CheckOutcome = { ok: true; checked: Checked } | { ok: false; problems: Problem[] };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** What a wrong value is said as: its first 20 characters. */
const shortly = (v: unknown): string => {
  const s = typeof v === "string" ? v : (JSON.stringify(v) ?? String(v));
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

/** A column's unit as the model may write one: a few characters, no digit, quote or bracket. */
const UNIT = /^[^\d"'\\[\]()（）\n\t]{1,8}$/u;

/**
 * Checks what the model wrote as `sheets` and calculates it, exactly. Every problem is one plain fact, in the order met; nothing is
 * made when there is one.
 */
export function checkTable(input: unknown): CheckOutcome {
  const problems: Problem[] = [];
  const problem = (check: Check, text: string) => void problems.push({ check, text });
  if (!Array.isArray(input) || input.length === 0) return { ok: false, problems: [{ check: "empty", text: "sheets 是空的：至少要有一张表，每张表写 columns 和 rows。" }] };
  const sheets: Sheet[] = [];
  const exprs: Array<Array<Expr | undefined>> = [];
  const exactSheets: Array<Array<Array<Rat | null>>> = [];
  const taken = new Set<string>();
  for (const [s, raw] of input.entries()) {
    if (!isRecord(raw) || !Array.isArray(raw.columns) || !Array.isArray(raw.rows)) {
      problem("shape", `第 ${s + 1} 张表要有 columns 和 rows 两个列表。`);
      continue;
    }
    const written = typeof raw.name === "string" ? cellText(raw.name).trim() : "";
    const name = sheetName(written, s, taken);
    // (A sheet is named in a problem only where there are several.)
    const label = input.length === 1 ? "" : `「${name}」表的`;
    const before = problems.length;
    const columns: Column[] = [];
    for (const [c, col] of raw.columns.entries()) {
      if (!isRecord(col)) {
        problem("shape", `${label}第 ${c + 1} 列不是 {title, type}。`);
        continue;
      }
      const title = typeof col.title === "string" ? cellText(col.title).trim() : "";
      if (title === "") problem("shape", `${label}第 ${c + 1} 列没有 title。`);
      const type = col.type;
      if (typeof type !== "string" || !(COLUMN_TYPES as readonly string[]).includes(type)) {
        problem("shape", `${label}「${title}」的 type 只能是 ${COLUMN_TYPES.join("、")} 之一。`);
        continue;
      }
      const column: Column = { title, type: type as ColumnType };
      const numeric = type === "number" || type === "money" || type === "percent";
      if (col.unit !== undefined && col.unit !== null && col.unit !== "") {
        const unit = typeof col.unit === "string" ? col.unit.trim() : "";
        if (!numeric || type === "percent") problem("shape", `${label}「${title}」不是数字或金额列，不写 unit${type === "percent" ? "（百分比列本身就是 %）" : ""}。`);
        else if (!UNIT.test(unit)) problem("shape", `${label}「${title}」的 unit 写单位或货币本身，比如 元、kg、USD，不超过 8 个字。`);
        else column.unit = unit;
      }
      if (col.decimals !== undefined && col.decimals !== null) {
        if (!numeric) problem("shape", `${label}「${title}」不是数字列，不写 decimals。`);
        else if (!Number.isSafeInteger(col.decimals) || (col.decimals as number) < 0 || (col.decimals as number) > DECIMALS_MAX) problem("shape", `${label}「${title}」的 decimals 是 0 到 ${DECIMALS_MAX} 的整数。`);
        else column.decimals = col.decimals as number;
      }
      if (col.calc !== undefined && col.calc !== null && col.calc !== "") {
        if (typeof col.calc !== "string") problem("formula", `${label}「${title}」的 calc 要写成文字，比如 [单价]*[数量]。`);
        else column.calc = col.calc.trim();
      }
      if (col.total !== undefined && col.total !== null && col.total !== "") {
        if (col.total === "sum" && (type === "number" || type === "money")) column.total = "sum";
        else if (col.total === "avg" && type === "percent") column.total = "avg";
        else problem("formula", `${label}「${title}」的 total：数字和金额列写 "sum"，百分比列写 "avg"，别的列不写。`);
      }
      columns.push(column);
    }
    if (columns.length === 0) {
      if (problems.length === before) problem("shape", `${label}columns 是空的。`);
      continue;
    }
    const keys = columns.map((c) => key(c.title));
    const twice = columns.find((c, i) => c.title !== "" && keys.indexOf(keys[i]!) !== i);
    if (twice) problem("shape", `${label}有两列都叫「${twice.title}」，列名要不一样。`);

    // Calc: parsed against the titles, its columns numeric, no loop.
    const sheetExprs: Array<Expr | undefined> = columns.map(() => undefined);
    for (const [c, col] of columns.entries()) {
      if (col.calc === undefined) continue;
      if (!NUMERIC.has(col.type)) {
        problem("formula", `${label}「${col.title}」是${col.type === "source" ? "出处" : "文字"}列，不能有 calc；要算的列 type 写 number、money、percent 或 date。`);
        continue;
      }
      try {
        const e = parseCalc(col.calc, keys);
        const wrong = refsOf(e).find((r) => !NUMERIC.has(columns[r]!.type));
        if (wrong !== undefined) problem("formula", `${label}「${col.title}」的 calc 用到的 [${columns[wrong]!.title}] 不是数字列，算不了。`);
        else sheetExprs[c] = e;
      } catch (err) {
        if (err instanceof UnknownTitle) problem("formula", `${label}「${col.title}」的 calc 里的 [${err.title}] 没有这一列。有的列：${columns.map((x) => x.title).join("、")}。`);
        else problem("formula", `${label}「${col.title}」的 calc 写不通：只能用 [列名]、数字（如 1.5）、+ - * / 和括号。`);
      }
    }
    const order = calcOrder(sheetExprs);
    if (order.loop.length > 0) problem("formula", `${label}${order.loop.map((c) => `「${columns[c]!.title}」`).join("和")}的 calc 互相用到对方，算不出来。`);

    // The rows: each as long as the columns (a short row may leave out calc columns at its end), each cell of its column's type. A row
    // with nothing in it holds nothing and is not kept.
    const rows: Array<{ cells: Cell[]; at: number }> = [];
    const exact: Array<Array<Rat | null>> = [];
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
      const numbers: Array<Rat | null> = [];
      for (const [c, col] of columns.entries()) {
        const v: unknown = c < row.length ? row[c] : null;
        // A calc column's cells are ours: whatever was written there is not read.
        const read = col.calc !== undefined ? null : readCell(col, v);
        if (read !== null && typeof read === "object" && "problem" in read) {
          problem("value", read.problem(`${label}「${col.title}」第 ${r + 1} 行`));
          cells.push(null);
          numbers.push(null);
        } else if (read !== null && typeof read === "object") {
          cells.push(toNumber(read.rat));
          numbers.push(read.rat);
        } else {
          cells.push(read);
          numbers.push(null);
        }
      }
      if (cells.some((v) => v !== null)) {
        rows.push({ cells, at: r + 1 });
        exact.push(numbers);
      }
    }

    // A row the model typed as a total: ours to write, so it is refused — by its words, or, with no words, by a number that is the sum of
    // the rows above it.
    // (A label is never a formula's look-alike, `@SUM(A1)`; a table with no text column has no labels to leave out.)
    const labelled = columns.some((col) => col.type === "text");
    for (const [i, row] of rows.entries()) {
      const words = row.cells.some((v, c) => columns[c]!.type === "text" && typeof v === "string" && !/^[=+\-@＝＋－＠]/.test(v.trim()) && totalWord(v));
      const unlabelled = labelled && !row.cells.some((v, c) => TEXTUAL.has(columns[c]!.type) && typeof v === "string" && v.trim() !== "");
      const summed =
        unlabelled &&
        columns.some((col, c) => {
          if (col.calc !== undefined || !(col.type === "number" || col.type === "money" || col.type === "percent")) return false;
          const v = exact[i]![c];
          const above = exact.slice(0, i).map((n) => n[c]).filter((n): n is Rat => n !== null && n !== undefined);
          return v !== null && v !== undefined && above.length >= 2 && v.p === above.reduce(add, ZERO).p && v.q === above.reduce(add, ZERO).q;
        });
      if (words || summed) problem("total_claim", `${label}第 ${row.at} 行是合计行：合计由系统算，不要自己写。删掉这一行，在要合计的列上写 total（数字和金额列 "sum"，百分比列 "avg"）。`);
    }

    // Empty: nothing in it at all — said only when nothing else was (a row refused for its shape is not an empty table).
    if (problems.length === before && rows.length === 0) problem("empty", label === "" ? "表是空的，没有发：rows 里没有内容。" : `${label.slice(0, -1)}是空的：rows 里没有内容。`);
    sheets.push({ name, columns, rows: rows.map((row) => row.cells) });
    exprs.push(sheetExprs);
    exactSheets.push(exact);
  }
  if (problems.length > 0) return { ok: false, problems };
  return calculate(sheets, exprs, exactSheets);
}

/** A cell of `col` read from what the model wrote: its stored value (a number exactly), or how to say what is wrong with it. */
function readCell(col: Column, v: unknown): Cell | { rat: Rat } | { problem: (where: string) => string } {
  if (v === null || v === undefined || (typeof v === "string" && cellText(v).trim() === "")) return null;
  switch (col.type) {
    case "number":
    case "money":
    case "percent": {
      const n = readNumber(v);
      if (n === null) {
        const example = col.type === "percent" ? "15 表示 15%" : "1234.5";
        return { problem: (where) => `${where}是「${shortly(v)}」：数字列的格子只写数，比如 ${example}；千分位、货币、单位和 % 都不写进格子${col.type === "percent" ? "" : "，单位写在这一列的 unit 上"}。` };
      }
      if (significantDigits(n) > DIGITS_MAX) return { problem: (where) => `${where}的 ${shortly(v)} 超过 ${DIGITS_MAX} 位有效数字，Excel 存不准；编号这类写进 text 列，加引号写成文字。` };
      const scale = exactScale(n)!;
      if (col.decimals !== undefined && scale > col.decimals) return { problem: (where) => `${where}的 ${shortly(v)} 有 ${scale} 位小数，这一列的 decimals 是 ${col.decimals}。` };
      return { rat: n };
    }
    case "date": {
      const d = readDate(v);
      return d ?? { problem: (where) => `${where}是「${shortly(v)}」：日期写成 2026-12-16 这样。` };
    }
    case "link": {
      const s = typeof v === "string" ? cellText(v).trim() : "";
      if (s === "") return null;
      return readLink(s) === null ? { problem: (where) => `${where}不是 http:// 或 https:// 开头的网址。` } : s;
    }
    default: {
      // A number written without quotes in a text column (an id, a phone number) is kept as its digits only while it is exact.
      if (typeof v === "number") {
        const n = numberDecimal(v);
        if (n === null || significantDigits(n) > DIGITS_MAX) return { problem: (where) => `${where}写成了数字，长到存不准（成了 ${String(v)}）；编号这类加引号写成文字。` };
        return decimalText(n);
      }
      if (typeof v !== "string" && typeof v !== "boolean") return { problem: (where) => `${where}不是文字。` };
      const s = cellText(String(v));
      if (charCount(s) > CELL_MAX_CHARS) return { problem: (where) => `${where}有 ${charCount(s)} 个字，Excel 一格最多 ${CELL_MAX_CHARS} 个字。` };
      return s.trim() === "" ? null : s;
    }
  }
}

/** The decimals a column is rounded and shown to. */
const decimalsOf = (col: Column): number => col.decimals ?? DECIMALS_DEFAULT;

/**
 * Calculates every calc cell and every declared total, exactly, in an order where what a column uses comes first. A result of a
 * division with no exact decimal is rounded to its column's decimals (the formula carries ROUND); a result of more than 15 significant
 * digits, a date that is not a whole day, or a division by zero is refused — nothing is rounded otherwise.
 */
function calculate(sheets: Sheet[], exprs: Array<Array<Expr | undefined>>, exact: Array<Array<Array<Rat | null>>>): CheckOutcome {
  const problems: Problem[] = [];
  const problem = (text: string) => void problems.push({ check: "formula", text });
  const file: Checked["file"] = [];
  const totals: Checked["totals"] = [];
  const many = sheets.length > 1;
  for (const [s, sheet] of sheets.entries()) {
    const where = many ? `「${sheet.name}」表的` : "";
    const sheetExprs = exprs[s]!;
    // Each cell's value in the file's terms (a percent as its fraction, a date as its serial), as the formulas see it.
    const held: Array<Array<Rat | null>> = sheet.rows.map((row, r) =>
      sheet.columns.map((col, c) => {
        if (col.calc !== undefined) return null;
        if (col.type === "date") return typeof row[c] === "string" ? rat(BigInt(dateSerial(row[c] as string))) : null;
        const n = exact[s]![r]![c] ?? null;
        return n === null ? null : col.type === "percent" ? div(n, HUNDRED) : n;
      }),
    );
    const formulas: Array<Array<string | undefined>> = sheet.rows.map(() => sheet.columns.map(() => undefined));
    for (const c of calcOrder(sheetExprs).order) {
      const col = sheet.columns[c]!;
      for (const r of sheet.rows.keys()) {
        const what = `${where}「${col.title}」第 ${r + 1} 行`;
        let v: Rat | null;
        try {
          v = evaluate(sheetExprs[c]!, (k) => held[r]![k] ?? null);
        } catch {
          problem(`${what}要除以 0，算不出来。`);
          continue;
        }
        if (v === null) continue;
        let formula = formulaOf(sheetExprs[c]!, r + 2);
        // In the column's own terms: a percent as its number of percent.
        let own = col.type === "percent" ? mul(v, HUNDRED) : v;
        if (exactScale(own) === null) {
          own = roundHalfEven(own, decimalsOf(col));
          formula = `ROUND(${formula},${decimalsOf(col) + (col.type === "percent" ? 2 : 0)})`;
        }
        if (col.type === "date" && exactScale(own) !== 0) {
          problem(`${what}算出来不是整天（${decimalText(own)}）。日期只能加减整天数。`);
          continue;
        }
        if (significantDigits(own) > DIGITS_MAX) {
          problem(`${what}算出来是 ${decimalText(own)}，有 ${significantDigits(own)} 位有效数字，超过 Excel 能存的 ${DIGITS_MAX} 位；不会四舍五入，检查一下用到的数。`);
          continue;
        }
        held[r]![c] = col.type === "percent" ? div(own, HUNDRED) : own;
        formulas[r]![c] = formula;
        sheet.rows[r]![c] = col.type === "date" ? isoOfSerial(Number(own.p)) : toNumber(own);
      }
    }
    const last = sheet.rows.length + 1;
    const sheetTotals: Array<FileNumber | undefined> = [];
    const stored: Record<string, number> = {};
    for (const [c, col] of sheet.columns.entries()) {
      if (col.total === undefined) {
        sheetTotals.push(undefined);
        continue;
      }
      const ns = held.map((row) => row[c]).filter((n): n is Rat => n !== null && n !== undefined);
      if (ns.length === 0) {
        problem(`${where}「${col.title}」列没有数，算不了 total。`);
        sheetTotals.push(undefined);
        continue;
      }
      const range = `${columnLetters(c)}2:${columnLetters(c)}${last}`;
      const sum = ns.reduce(add, ZERO);
      let v = col.total === "sum" ? sum : div(sum, rat(BigInt(ns.length)));
      let formula = col.total === "sum" ? `SUM(${range})` : `AVERAGE(${range})`;
      let own = col.type === "percent" ? mul(v, HUNDRED) : v;
      if (exactScale(own) === null) {
        own = roundHalfEven(own, decimalsOf(col));
        formula = `ROUND(${formula},${decimalsOf(col) + (col.type === "percent" ? 2 : 0)})`;
      }
      if (significantDigits(own) > DIGITS_MAX) {
        problem(`${where}「${col.title}」的 total 算出来是 ${decimalText(own)}，有 ${significantDigits(own)} 位有效数字，超过 Excel 能存的 ${DIGITS_MAX} 位；不会四舍五入。`);
        sheetTotals.push(undefined);
        continue;
      }
      v = col.type === "percent" ? div(own, HUNDRED) : own;
      sheetTotals.push({ v: decimalText(v), f: formula });
      stored[col.title] = toNumber(own);
    }
    totals.push(sheetTotals);
    if (Object.keys(stored).length > 0) sheet.totals = stored;
    file.push(held.map((row, r) => row.map((n, c) => (n === null ? null : { v: decimalText(n), ...(formulas[r]![c] === undefined ? {} : { f: formulas[r]![c] }) }))));
  }
  if (problems.length > 0) return { ok: false, problems };
  return { ok: true, checked: { table: { kind: "xlsx", sheets }, file, totals } };
}

/** At most `PROBLEMS_SHOWN` problems as the model is told them, then how many more there are. */
export function problemLines(problems: readonly Problem[]): string[] {
  const shown = problems.slice(0, PROBLEMS_SHOWN).map((p) => p.text);
  return problems.length > PROBLEMS_SHOWN ? [...shown, `还有 ${problems.length - PROBLEMS_SHOWN} 处。`] : shown;
}

// --- what people and the model are shown of it -------------------------------------------------------------------------------

/** A column's title as the file shows it: with its unit when the title does not say it already (`单价（元）`). */
export function titleShown(col: Column, language: "zh" | "ja" | "en"): string {
  if (col.unit === undefined || col.title.includes(col.unit)) return col.title;
  return language === "en" ? `${col.title} (${col.unit})` : `${col.title}（${col.unit}）`;
}

/** How many decimals a number column shows: what it states, else what its values need (money: none or two; at most four). */
export function shownDecimals(col: Column, values: readonly number[]): number {
  if (col.decimals !== undefined) return col.decimals;
  const most = Math.max(0, ...values.map((v) => exactScale(ratOf(v))!));
  return col.type === "money" ? (most === 0 ? 0 : Math.max(2, Math.min(most, 4))) : Math.min(most, 4);
}

/** `r` with `decimals` places as Excel shows it (half away from zero), with thousands separators when `grouped`. */
function fixed(r: Rat, decimals: number, grouped: boolean): string {
  const scaled = r.p * 10n ** BigInt(decimals);
  let n = scaled / r.q;
  const rest = (scaled % r.q) * 2n;
  if ((rest < 0n ? -rest : rest) >= r.q) n += r.p < 0n ? -1n : 1n;
  const negative = n < 0n;
  const digits = (negative ? -n : n).toString().padStart(decimals + 1, "0");
  let whole = digits.slice(0, digits.length - decimals);
  if (grouped) whole = whole.replace(/\B(?=(\d{3})+$)/g, ",");
  return `${negative ? "-" : ""}${whole}${decimals > 0 ? `.${digits.slice(digits.length - decimals)}` : ""}`;
}

/** A cell as the file shows it, in `decimals` places: `12,000`, `12,000.50`, `15%`, `2026-12-16`, text as it is. */
export function shownValue(col: Column, v: Cell, decimals: number): string {
  if (v === null) return "";
  if (typeof v === "string") return v;
  switch (col.type) {
    case "money":
      return fixed(ratOf(v), decimals, true);
    case "percent":
      return `${fixed(ratOf(v), decimals, false)}%`;
    case "number":
      return col.decimals === undefined ? decimalText(ratOf(v)) : fixed(ratOf(v), decimals, false);
    default:
      return String(v);
  }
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

/** The table's words, for its language. */
export const wordsOf = (table: Table): string[] => table.sheets.flatMap((s) => [s.name, ...s.columns.map((c) => c.title), ...s.rows.flatMap((r) => r.filter((v): v is string => typeof v === "string"))]);

/** The preview of a stored table: its cells as the file shows them. */
export function previewOf(table: Table): Preview {
  const language = languageOf(wordsOf(table));
  const sheet = table.sheets[0]!;
  const cols = sheet.columns.slice(0, PREVIEW_COLUMNS);
  const decimals = cols.map((col, c) => shownDecimals(col, sheet.rows.flatMap((r) => (typeof r[c] === "number" ? [r[c] as number] : []))));
  return {
    columns: cols.map((c) => cut(titleShown(c, language), PREVIEW_CELL_MAX)),
    rows: sheet.rows.slice(0, PREVIEW_ROWS).map((row) => cols.map((col, c) => cut(shownValue(col, row[c] ?? null, decimals[c]!), PREVIEW_CELL_MAX))),
    rowCount: sheet.rows.length,
    columnCount: sheet.columns.length,
  };
}

/** The table as the model reads it later (`read_file`, a later reply's record): the stored structure, as it is. */
export const modelView = (table: Table): { sheets: Sheet[] } => ({ sheets: table.sheets });

/** What the model is told of the totals it declared, by sheet and column: the numbers we calculated, so it never calculates them. */
export function totalsSaid(table: Table): Array<{ sheet?: string; column: string; total: TotalKind; value: number }> {
  const out: Array<{ sheet?: string; column: string; total: TotalKind; value: number }> = [];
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

/** 「报价」3 行 · 5 列 of each sheet, as the answer says what was made. */
export const sizeSaid = (table: Table): string => table.sheets.map((s) => `「${s.name}」${s.rows.length} 行 · ${s.columns.length} 列`).join("；");

// --- what changed since an earlier table --------------------------------------------------------------------------------------

/**
 * The facts of what `next` changes of `earlier`, counted by us (design §1 "Changing an earlier file"): sheets added and removed (by
 * their stored names, unique by `key`), columns added and removed, and every row added, removed or changed — each named, with each
 * changed cell.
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
        const written = decimalText(ratOf(v)).replace(/^-/, "");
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
