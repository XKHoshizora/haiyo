import { isRecord } from "../../record.ts";
import type { Chart, ChartSaid } from "./chart.ts";
import { add, decimalText, DIGITS_MAX, div, exactScale, excelDigits, fifteen, fixed, HUNDRED, mul, neg, parseDecimal, rat, roundHalfAway, shortestDecimal, significantDigits, sub, toNumber, ZERO, type Rat } from "./decimal.ts";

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
 *    and it is rounded to the column's decimals as Excel's ROUND does it (its formula then carries ROUND, so Excel shows the same).
 *  - Totals only by declaration (`total`: `sum` for numbers and money, `avg` for any number); we write the totals row. A row the model
 *    labelled as a total is refused. A sum alone is never evidence of a total.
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
/** The most decimals the model may state for a column. */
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
  /** `[column title]`, numbers, `+ - * / ( )`, and `累计([column title])`: calculated for every row by us. */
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
  /** Its newest row is on top, as a bank writes a statement: a running total begins at the last one. */
  up?: true;
  /** Each declared total by its column's title, as calculated (in the model's terms). */
  totals?: Record<string, number>;
}
/** What is stored beside the file (`attachments.made`, migration 160): the checked, calculated structure. */
export interface Table {
  kind: "xlsx";
  sheets: Sheet[];
  /** What the model was told of the chart drawn of it (chart.ts): a later reply reads the same. */
  chart?: ChartSaid;
  /** Its rows come out of a file somebody sent (sent.ts): `checkTable` reads them as `theirs` whenever it is written again. */
  sent?: true;
  /** Its cells (sheet, row, column) that are empty because what theirs says could not be read (1: a formula whose number nobody saved): written again they are still that, and no nothing. */
  missing?: Array<[number, number, number, 1?]>;
}

/** The most problems one answer lists; the rest are counted (「还有 N 处」). */
export const PROBLEMS_SHOWN = 10;
/** Excel's own limit of one cell's text. */
export const CELL_MAX_CHARS = 32_767;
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

/** A title or name as it is compared with another: NFKC, trimmed, spaces folded, case folded fully (`Straße` is `STRASSE`). */
export const key = (s: string): string => s.normalize("NFKC").trim().replace(/\s+/g, " ").toUpperCase().toLowerCase();
/** What somebody wrote, with full-width letters, digits and signs, half-width kana and the spaces of other widths as plain ones; and nothing else as another: `B²` is no `B2`, 「①」 no 1. */
export const folded = (text: string): string => text.replace(/[\uFF00-\uFFEF\u3000\u00A0\u2000-\u200A\u202F\u205F]+/g, (wide) => wide.normalize("NFKC")).trim();
/** A letter of a writing that parts its words by spaces. */
const LETTER = String.raw`[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}]\p{M}*`;
const LOOSE_SPACE = new RegExp(String.raw`(?<!\d(?= \d)|${LETTER}(?= ${LETTER})) `, "gu");
/** Without white space, but between two digits or two such letters: 「25 mm」 is 「25mm」, `1 2` is no 12 and `Ann A` no `Anna`. */
export const spaceless = (text: string): string => text.replace(/\s+/g, " ").replace(LOOSE_SPACE, "");
/** A name in a cell as it is one with another, on a picture or in a filter: in capitals or not. */
export const nameKey = (text: string): string => spaceless(folded(text)).toUpperCase().toLowerCase();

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

/**
 * A JSON number as the model wrote it, where its arguments' own text was read (`readWritten`): its source text, before any double was
 * made of it. Under a key no model writes.
 */
export const SOURCE = "\u0000json-number";
export type Written = { [SOURCE]: string };
export const isWritten = (v: unknown): v is Written => typeof v === "object" && v !== null && typeof (v as Record<string, unknown>)[SOURCE] === "string";

/**
 * The model's arguments read from their own text, every number kept as written (`Written`, by JSON.parse's source text): nothing is
 * lost to a double before we look. Null when the text is not JSON.
 */
export function readWritten(text: string): unknown {
  try {
    return (JSON.parse as (text: string, reviver: (key: string, value: unknown, context?: { source?: string }) => unknown) => unknown)(text, (_key, value, context) =>
      typeof value === "number" && typeof context?.source === "string" ? { [SOURCE]: context.source } : value,
    );
  } catch {
    return null;
  }
}
/** A JSON number's source exactly (its exponent too). */
const sourceDecimal = (source: string): Rat | null => {
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(source);
  if (!m || Math.abs(Number(m[4] ?? 0)) > 400) return null;
  const digits = BigInt(`${m[2]}${m[3] ?? ""}`) * (m[1] === "-" ? -1n : 1n);
  const exponent = Number(m[4] ?? 0) - (m[3] ?? "").length;
  return exponent >= 0 ? rat(digits * 10n ** BigInt(exponent)) : rat(digits, 10n ** BigInt(-exponent));
};
/** A whole number from a JSON number however it came (`decimals`, say); NaN for anything else. */
const wholeOf = (v: unknown): number => (isWritten(v) ? Number(v[SOURCE]) : typeof v === "number" ? v : Number.NaN);

/** Only the original digits establish the value. Even an apparent integer can be a rounded decimal. */
export function readNumber(v: unknown): Rat | null {
  if (isWritten(v)) return sourceDecimal(v[SOURCE]);
  if (typeof v === "string") return parseDecimal(v);
  return null;
}

/** The first day Excel counts truly: before it, its 1900 system counts a 29 February 1900 that never was. */
export const DATE_MIN = "1900-03-01";
/** The last day Excel can show. */
export const DATE_MAX = "9999-12-31";

/** A date as `YYYY-MM-DD`, a real day Excel counts truly (`DATE_MIN` to `DATE_MAX`); null for anything else. */
export function readDate(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const at = new Date(Date.UTC(y, mo - 1, d));
  if (at.getUTCFullYear() !== y || at.getUTCMonth() !== mo - 1 || at.getUTCDate() !== d || m[0] < DATE_MIN) return null;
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
/** The serial of `DATE_MIN` and of `DATE_MAX`: the days a date column may hold. */
export const SERIAL_MIN = 61;
export const SERIAL_MAX = 2_958_465;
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
const ratOf = (n: number): Rat => shortestDecimal(n);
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
  /** What `e`, sums and differences of columns, comes to from the first row to this one. */
  | { k: "run"; e: Expr }
  | { k: "op"; op: "+" | "-" | "*" | "/"; a: Expr; b: Expr };

class CalcSyntax extends Error {}
class UnknownTitle extends Error {
  readonly title: string;
  constructor(title: string) {
    super("unknown title");
    this.title = title;
  }
}

/** A running total in a calc, as people of three languages write it. */
const RUNNING = /^(?:累[计計]|cumulative|cumsum|running)(?=\s*[(（])/i;
export const calcOf = (column: { calc?: unknown }): string => (typeof column.calc === "string" ? column.calc.trim() : "");
/** The titles a calc names. */
export const titlesIn = (calc: string): string[] => [...calc.matchAll(/[[［]([^\]］]*)[\]］]/g)].map((m) => m[1]!.trim());
/** What a spreadsheet adds a column up with: no calc has one. */
const SUMMING = /(?:合[计計]|[总總][计計和数數]|[总総]計|小[计計]|\b(?:sumifs?|sum|subtotal|total))\s*[(（]/i;
/** A calc that was to add up the rows of a name: what to write instead. `named`: the title of the column of names. */
const addsNoNames = (named: string): string => `calc 是一行一行算的，没有按名字合计。要每个「${named}」一个合计：不写 calc，chart 写 labels: "${named}" 和 values，名字相同的行会加在一起。只要整列一个合计，在那一列写 total: "sum"。`;
/** Whether a column has one in it, as the calc is read (one that cannot be read is refused): neither its total nor an average of it says anything. */
export function isRunning({ calc }: Pick<Column, "calc">): boolean {
  try {
    return calc !== undefined && within(parseCalc(calc, titlesIn(calc).map(key)), (e) => e.k === "run");
  } catch {
    return false;
  }
}

/** Whether a calc is a running sum itself, or several added up; no quotient of one, and none with something else added. */
const sumsUp = (e: Expr): boolean => e.k === "run" || (e.k === "group" && sumsUp(e.e)) || (e.k === "op" && (e.op === "+" || e.op === "-") && sumsUp(e.a) && sumsUp(e.b));

/** Parses a calc against `titles` (each column's `key`): plain numbers, `[title]`, `+ - * / ( )` (`×` `÷` and full-width signs too), `累计([title])`. */
export function parseCalc(source: string, titles: readonly string[], clean: (text: string) => string = (text) => text): Expr {
  // (A sign is read where it stands, never by rewriting the source: a title may hold `×` and still be itself.)
  const s = source;
  let at = 0;
  const space = () => {
    while (at < s.length && /\s/.test(s[at]!)) at++;
  };
  const peek = (): string => {
    space();
    const c = s[at] === undefined ? "" : s[at]!.normalize("NFKC");
    return c === "×" ? "*" : c === "÷" ? "/" : c;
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
      const col = titles.indexOf(key(clean(title)));
      if (col < 0) throw new UnknownTitle(title.trim());
      return { k: "ref", col };
    }
    const running = RUNNING.exec(s.slice(at));
    if (running !== null) {
      at += running[0].length;
      const e = factor();
      // (A sum of products is no product of sums: that column comes first, and is then added up.)
      if (!adds(e)) throw new CalcSyntax("a running total of something else than columns");
      return { k: "run", e: e.k === "group" && e.e.k === "ref" ? e.e : e };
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

/** Whether `e` is columns added and taken away, nothing else. */
const adds = (e: Expr): boolean => e.k === "ref" || ((e.k === "neg" || e.k === "group") && adds(e.e)) || (e.k === "op" && (e.op === "+" || e.op === "-") && adds(e.a) && adds(e.b));

export const refsOf = (e: Expr): number[] =>
  e.k === "ref" ? [e.col] : e.k === "num" ? [] : e.k === "op" ? [...refsOf(e.a), ...refsOf(e.b)] : refsOf(e.e);
/** Whether `of` holds for `e` or for anything in it. */
const within = (e: Expr, of: (e: Expr) => boolean): boolean => of(e) || (e.k === "op" ? within(e.a, of) || within(e.b, of) : e.k !== "ref" && e.k !== "num" && within(e.e, of));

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

/** The formula of `e` in Excel row `row` (1-based); the rows begin in the second. `from`: the last one, where a running total begins there. */
function formulaOf(e: Expr, row: number, from: number | null = null, cell = (col: number): string => `${columnLetters(col)}${row}`): string {
  switch (e.k) {
    case "num":
      return e.text;
    case "ref":
      return cell(e.col);
    case "neg":
      return `-${formulaOf(e.e, row, from, cell)}`;
    case "group":
      return `(${formulaOf(e.e, row, from, cell)})`;
    case "run":
      return formulaOf(e.e, row, from, (col) => (from === null ? `SUM(${columnLetters(col)}$2:${columnLetters(col)}${row})` : `SUM(${columnLetters(col)}${row}:${columnLetters(col)}$${from})`));
    case "op":
      return `${formulaOf(e.a, row, from, cell)}${e.op}${formulaOf(e.b, row, from, cell)}`;
  }
}

/** The running sums of a table's columns, from its first row, or with `up` from its last: a cell that is empty adds nothing, and from one on whose number nobody knows (`false`) the sum is null. */
function runningSums<T>(rows: number, up: boolean, cell: (row: number, col: number) => T | null | undefined | false, plus: (a: T, b: T) => T, zero: T): (row: number, col: number) => T | null {
  const sums = new Map<number, Array<T | null>>();
  const sumsOf = (col: number): Array<T | null> => {
    const own = new Array<T | null>(rows);
    let sum: T | null = zero;
    for (let i = 0; i < rows; i++) {
      const x = cell(up ? rows - 1 - i : i, col);
      sum = sum === null || x === false ? null : plus(sum, x ?? zero);
      own[up ? rows - 1 - i : i] = sum;
    }
    sums.set(col, own);
    return own;
  };
  return (row, col) => (sums.get(col) ?? sumsOf(col))[row]!;
}
/** Whether `days`, one for every row, fall from the first to the last (-1), rise (1) or stand in no order (0); null where one has none, or all are the same. */
export function orderOf(days: ReadonlyArray<string | null | undefined>): -1 | 0 | 1 | null {
  if (days.some((d) => !d)) return null;
  const steps = new Set(days.slice(1).map((d, i) => (d! < days[i]! ? -1 : d! > days[i]! ? 1 : 0)));
  return steps.has(-1) ? (steps.has(1) ? 0 : -1) : steps.has(1) ? 1 : null;
}

class DivisionByZero extends Error {}
/** A value a calc needs is missing: a person's cell that could not be read, or (`lost`) a formula of theirs without its value. */
class Missing extends Error {
  readonly lost: boolean;
  constructor(lost: boolean) {
    super("missing");
    this.lost = lost;
  }
}
/**
 * `e` for one row, exactly, by the values of `value(col)` (null when a cell it uses is empty: then it is empty too). `nothing`: called where an
 * empty cell adds nothing to another that is there, as in every spreadsheet; without it, no such thing is done. `sum(col)`: a column's running total.
 */
function evaluate(e: Expr, value: (col: number) => Rat | null, sum: (col: number) => Rat, nothing: (() => void) | null): Rat | null {
  switch (e.k) {
    case "num":
      return parseDecimal(e.text)!;
    case "ref":
      return value(e.col);
    case "neg": {
      const v = evaluate(e.e, value, sum, nothing);
      return v === null ? null : neg(v);
    }
    case "group":
      return evaluate(e.e, value, sum, nothing);
    case "run":
      return evaluate(e.e, sum, sum, null);
    case "op": {
      const a = evaluate(e.a, value, sum, nothing);
      const b = evaluate(e.b, value, sum, nothing);
      if (nothing !== null && (e.op === "+" || e.op === "-") && (a === null) !== (b === null)) {
        nothing();
        return a ?? (e.op === "-" ? neg(b!) : b);
      }
      if (a === null || b === null) return null;
      if (e.op === "/" && b.p === 0n) throw new DivisionByZero();
      return e.op === "+" ? add(a, b) : e.op === "-" ? sub(a, b) : e.op === "*" ? mul(a, b) : div(a, b);
    }
  }
}

// --- checking ----------------------------------------------------------------------------------------------------------------

const NUMERIC: ReadonlySet<ColumnType> = new Set(["number", "money", "percent", "date"]);

/** Brackets can surround the label or its unit. A currency or tax qualifier can follow a total, but a note is still data. */
export function totalWord(text: string): boolean {
  const folded = text.normalize("NFKC").toUpperCase().toLowerCase();
  // (A formula's look-alike — `@SUM(A1)`, `=SUM(…)`, `-B2` — is no label; `- Total`, a dash and a space, is.)
  if (/^([=+@＝＋＠]|[-－]\S)/.test(folded.trim())) return false;
  for (const s of [folded.replace(/[(（[【〔][^)）\]】〕]*[)）\]】〕]/g, ""), folded.replace(/[(（[【〔)）\]】〕]/g, "")]) {
    const words = s.match(/\p{Script=Latin}+/gu) ?? [];
    const eastAsian = s.match(/[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}\p{scx=Hangul}]/gu) ?? [];
    if (eastAsian.length > 6) continue;
    if (words.length <= 2 && /合计|总计|小计|合計|総計|總計|小計/.test(s)) return true;
    // "Sum" can itself be a name's last word (Dim Sum, Lump Sum). Only take it as the label, with an optional unit.
    const label = s.replace(/[\p{P}\p{S}\s]+/gu, " ").trim();
    if (/^(?:grand )?(?:total|subtotal|sum)(?: (?:incl|excl|including|excluding) (?:tax|vat|gst))?(?: [a-z]{3})?$/.test(label)) return true;
    if (words.length <= 2 && /(?<![\p{L}\p{N}])(total|subtotal)(?![\p{L}\p{N}])/u.test(s)) return true;
    if (/^[\p{P}\p{S}\s\d]*計[\p{P}\p{S}\s\d]*$/u.test(s)) return true;
  }
  return false;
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
/**
 * What is told of the column `of`: `where`, its title, and what it `says`, in which it is called `title`. Columns of which the same is true are told of
 * in one sentence (sent-receipt.ts `told`). `done`: only if the chart put rows together.
 */
export type OfColumn = { of: string; where?: string; done?: true; says(most: number, title: string): string };
/** A calculated table: the stored form, and the numbers as the file holds them. */
export interface Checked {
  table: Table;
  /** Per sheet, per row, per column: a number, date or calc cell as the file holds it (a percent as its fraction, a date its serial). */
  file: Array<Array<Array<FileNumber | null>>>;
  /** Per sheet, per column: the declared total as the file holds it. */
  totals: Array<Array<FileNumber | undefined>>;
  /** What could not be worked out of `theirs` and was left empty: a fact a column. */
  left: Array<string | OfColumn>;
}
/**
 * Who wrote the numbers of a table: the model, now (`model`); this code, a table made here that is written again (`ours`); a person, in
 * a file they sent (`theirs`).
 */
export type Author = "model" | "ours" | "theirs";

/** Each row's numbers exactly: null for a cell with nothing in it; of `theirs`, undefined for one that says something else, and false for one whose number is there and nobody knows (a formula saved without it). */
type Exact = Array<Array<Rat | null | undefined | false>>;

export type CheckOutcome = { ok: true; checked: Checked } | { ok: false; problems: Problem[] };

/** What a wrong value is said as: its first 20 characters. */
const shortly = (v: unknown): string => {
  const s = isWritten(v) ? v[SOURCE] : typeof v === "string" ? v : (JSON.stringify(v) ?? String(v));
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
 * made when there is one. A table that is `ours` may have more decimals than a model may write (`calculate` gives a division as many as
 * it needs). One that is `theirs` cannot be sent back to be mended, so what its numbers are is taken as it is: a name with 合计 in it is
 * a name (its totals were taken out: sent.ts), more decimals than are shown are kept, a result keeps a spreadsheet's 15 digits, and what
 * cannot be worked out in a row is left empty and told (`left`). `authors`: one for all the sheets, or one for each. `named`:
 * the column a chart takes its names from, for what a refusal says.
 */
export function checkTable(input: unknown, clean: (text: string) => string = (text) => text, authors: Author | readonly Author[] = "model", named?: unknown): CheckOutcome {
  const problems: Problem[] = [];
  const problem = (check: Check, text: string) => void problems.push({ check, text });
  if (!Array.isArray(input) || input.length === 0) return { ok: false, problems: [{ check: "empty", text: "sheets 是空的：至少要有一张表，每张表写 columns 和 rows。" }] };
  const sheets: Sheet[] = [];
  const exprs: Array<Array<Expr | undefined>> = [];
  const exactSheets: Exact[] = [];
  const theirs: boolean[] = [];
  const taken = new Set<string>();
  for (const [s, raw] of input.entries()) {
    const by = typeof authors === "string" ? authors : authors[s]!;
    if (!isRecord(raw) || !Array.isArray(raw.columns) || !Array.isArray(raw.rows)) {
      problem(isRecord(raw) && (raw.rows ?? null) === null ? "empty" : "shape", `第 ${s + 1} 张表要有 columns 和 rows 两个列表。`);
      continue;
    }
    const written = typeof raw.name === "string" ? cellText(clean(raw.name)).trim() : "";
    const name = sheetName(written, s, taken);
    // (A sheet is named in a problem only where there are several.)
    const sheetLabel = input.length === 1 ? "" : `「${name}」表的`;
    const before = problems.length;
    const columns: Column[] = [];
    for (const [c, col] of raw.columns.entries()) {
      if (!isRecord(col)) {
        problem("shape", `${sheetLabel}第 ${c + 1} 列不是 {title, type}。`);
        continue;
      }
      const title = typeof col.title === "string" ? cellText(clean(col.title)).trim() : "";
      if (title === "") problem("shape", `${sheetLabel}第 ${c + 1} 列没有 title。`);
      const type = col.type;
      if (typeof type !== "string" || !(COLUMN_TYPES as readonly string[]).includes(type)) {
        problem("shape", `${sheetLabel}「${title}」的 type 只能是 ${COLUMN_TYPES.join("、")} 之一。`);
        continue;
      }
      const column: Column = { title, type: type as ColumnType };
      const numeric = type === "number" || type === "money" || type === "percent";
      if (col.unit !== undefined && col.unit !== null && col.unit !== "") {
        const unit = typeof col.unit === "string" ? clean(col.unit).trim() : "";
        if (!numeric || type === "percent") problem("shape", `${sheetLabel}「${title}」不是数字或金额列，不写 unit${type === "percent" ? "（百分比列本身就是 %）" : ""}。`);
        else if (!UNIT.test(unit)) problem("shape", `${sheetLabel}「${title}」的 unit 写单位或货币本身，比如 元、kg、USD，不超过 8 个字。`);
        else column.unit = unit;
      }
      if (col.decimals !== undefined && col.decimals !== null) {
        const decimals = wholeOf(col.decimals);
        if (!numeric) problem("shape", `${sheetLabel}「${title}」不是数字列，不写 decimals。`);
        else if (!Number.isSafeInteger(decimals) || decimals < 0 || decimals > (by === "model" ? DECIMALS_MAX : DIGITS_MAX)) problem("shape", `${sheetLabel}「${title}」的 decimals 是 0 到 ${DECIMALS_MAX} 的整数。`);
        else column.decimals = decimals;
      }
      if (col.calc !== undefined && col.calc !== null && col.calc !== "") {
        if (typeof col.calc !== "string") problem("formula", `${sheetLabel}「${title}」的 calc 要写成文字，比如 [单价]*[数量]。`);
        else column.calc = col.calc.trim();
      }
      if (col.total !== undefined && col.total !== null && col.total !== "") {
        if (col.total === "sum" && (type === "number" || type === "money")) column.total = "sum";
        else if (col.total === "avg" && numeric) column.total = "avg";
        else problem("formula", `${sheetLabel}「${title}」的 total：要加起来写 "sum"（数字和金额列），要平均写 "avg"（数字、金额和百分比列），别的列不写。`);
      }
      columns.push(column);
    }
    if (columns.length === 0) {
      if (problems.length === before) problem("shape", `${sheetLabel}columns 是空的。`);
      continue;
    }
    const keys = columns.map((c) => key(c.title));
    const twice = columns.find((c, i) => c.title !== "" && keys.indexOf(keys[i]!) !== i);
    if (twice) problem("shape", `${sheetLabel}有两列都叫「${twice.title}」，列名要不一样。`);

    // Calc: parsed against the titles, its columns numeric, no loop.
    const sheetExprs: Array<Expr | undefined> = columns.map(() => undefined);
    const names = columns.find((c) => typeof named === "string" && key(c.title) === key(clean(named))) ?? columns.find((c) => c.type === "text") ?? columns.find((c) => c.type === "date");
    const noNames = addsNoNames(names?.title ?? "名字");
    for (const [c, col] of columns.entries()) {
      if (col.calc === undefined) continue;
      if (!NUMERIC.has(col.type)) {
        problem("formula", `${sheetLabel}「${col.title}」是${col.type === "source" ? "出处" : "文字"}列，不能有 calc；要算的列 type 写 number、money、percent 或 date。`);
        continue;
      }
      try {
        const e = parseCalc(col.calc, keys, clean);
        const summed = within(e, (x) => x.k === "run");
        // (What stands in a running total is in it already.)
        if (summed) delete col.total;
        const wrong = refsOf(e).find((r) => !NUMERIC.has(columns[r]!.type) || (summed && columns[r]!.type === "date"));
        if (wrong !== undefined) problem("formula", `${sheetLabel}「${col.title}」的 calc 用到的 [${columns[wrong]!.title}] 不是数字列，算不了。`);
        else sheetExprs[c] = e;
      } catch (err) {
        if (err instanceof UnknownTitle) problem("formula", `${sheetLabel}「${col.title}」的 calc 里的 [${err.title}] 没有这一列。有的列：${columns.map((x) => x.title).join("、")}。`);
        else if (SUMMING.test(col.calc.replace(/[[［][^\]］]*[\]］]/g, "[]"))) problem("formula", `${sheetLabel}「${col.title}」的 calc 算不了：${noNames}${titlesIn(col.calc).length > 1 ? `一行里几列相加写 "${titlesIn(col.calc).map((t) => `[${t}]`).join("+")}"。` : ""}`);
        else problem("formula", `${sheetLabel}「${col.title}」的 calc 写不通：只能用 [列名]、数字（如 1.5）、+ - * / 和括号；从第一行累加到这一行写 累计([列名])${RUNNING.test(col.calc) ? "，括号里只能是列的加减；要累加乘出来的数，先加一列算它（如 金额：[数量]*[单价]），再写 累计([金额])" : ""}。`);
      }
    }
    const order = calcOrder(sheetExprs);
    // (One that names itself was to add up what it holds, or to change it.)
    const own = order.loop.find((c) => refsOf(sheetExprs[c]!).includes(c));
    if (own !== undefined) problem("formula", `${sheetLabel}「${columns[own]!.title}」的 calc 用到了它自己，算不了：${noNames}要在这一列的数上再算，另起一个列名。`);
    else if (order.loop.length > 0) problem("formula", `${sheetLabel}${order.loop.map((c) => `「${columns[c]!.title}」`).join("和")}的 calc 互相用到对方，算不出来。`);

    // The rows: each as long as the columns (a short row may leave out calc columns at its end), each cell of its column's type. A row
    // with nothing in it holds nothing and is not kept.
    const rows: Array<{ cells: Cell[]; at: number }> = [];
    const exact: Exact = [];
    for (const [r, row] of raw.rows.entries()) {
      if (!Array.isArray(row)) {
        problem("shape", `${sheetLabel}rows 的第 ${r + 1} 行不是一个列表。`);
        continue;
      }
      const missing = columns.slice(row.length);
      if (row.length > columns.length || missing.some((c) => c.calc === undefined)) {
        problem("shape", `${sheetLabel}第 ${r + 1} 行有 ${row.length} 格，表有 ${columns.length} 列（calc 列也占一格，写 null）。`);
        continue;
      }
      const cells: Cell[] = [];
      const numbers: Exact[number] = [];
      for (const [c, col] of columns.entries()) {
        const lost = by === "theirs" && row[c] === false;
        const v: unknown = c < row.length && !lost ? row[c] : null;
        // A calc column's cells are ours: whatever was written there is not read.
        const read = col.calc !== undefined ? null : readCell(col, v, clean, by);
        if (read !== null && typeof read === "object" && "problem" in read) {
          problem("value", read.problem(`${sheetLabel}「${col.title}」第 ${r + 1} 行`));
          cells.push(null);
          numbers.push(null);
        } else if (read !== null && typeof read === "object") {
          cells.push(toNumber(read.rat));
          numbers.push(read.rat);
        } else {
          cells.push(read);
          numbers.push(lost ? false : v === undefined ? undefined : null);
        }
      }
      if (cells.some((v) => v !== null)) {
        rows.push({ cells, at: r + 1 });
        exact.push(numbers);
      }
    }

    // A row the model typed as a total: ours to write, so it is refused — by a total's label in any of its text cells (a blank SKU
    // with "Total" under the description is one). By its words only: numbers alone never make a total (1, 2, 3 are numbers).
    for (const row of by === "theirs" ? [] : rows) {
      if (row.cells.some((v, c) => columns[c]!.type === "text" && typeof v === "string" && totalWord(v))) {
        problem("total_claim", `${sheetLabel}第 ${row.at} 行是合计行：合计由系统算，不要自己写。删掉这一行，在要合计的列上写 total（要加起来写 "sum"，要平均写 "avg"）。`);
      }
    }

    // Empty: nothing in it at all — said only when nothing else was (a row refused for its shape is not an empty table).
    if (problems.length === before && rows.length === 0) problem("empty", sheetLabel === "" ? "表是空的，没有发：rows 里没有内容。" : `${sheetLabel.slice(0, -1)}是空的：rows 里没有内容。`);
    // (Of a person's own table sent.ts says it, which has read their days.)
    const day = columns.findIndex((c) => c.type === "date" && c.calc === undefined);
    const up = by === "theirs" ? raw.up === true : day >= 0 && orderOf(rows.map((row) => row.cells[day] as string | null)) === -1;
    sheets.push({ name, columns, rows: rows.map((row) => row.cells), ...(up ? { up } : {}) });
    exprs.push(sheetExprs);
    exactSheets.push(exact);
    theirs.push(by === "theirs");
  }
  if (problems.length > 0) return { ok: false, problems };
  return calculate(sheets, exprs, exactSheets, theirs);
}

/**
 * A cell of `col` read from what the model wrote: its stored value (a number exactly), or how to say what is wrong with it. `clean`
 * (the run's mark taken out) is applied to text alone: a number is digits, and taking anything out of it would change it.
 */
function readCell(col: Column, v: unknown, clean: (text: string) => string, by: Author): Cell | { rat: Rat } | { problem: (where: string) => string } {
  if (v === null || v === undefined || (typeof v === "string" && cellText(v).trim() === "")) return null;
  // A provider that parsed the arguments may have lost digits before we saw the call. Never send its approximation back as a hint.
  if (typeof v === "number") return { problem: (where) => `${where}的原始数字无法确认，请按原始记录重新填写，用引号写成文字。` };
  switch (col.type) {
    case "number":
    case "money":
    case "percent": {
      const n = readNumber(v);
      if (n === null) {
        const example = col.type === "percent" ? "15 表示 15%" : "1234.5";
        return { problem: (where) => `${where}是「${shortly(v)}」：数字列的格子只写数，比如 ${example}；千分位、货币、单位和 % 都不写进格子${col.type === "percent" ? "" : "，单位写在这一列的 unit 上"}。` };
      }
      const shownAs = isWritten(v) ? v[SOURCE] : v;
      if (!Number.isFinite(toNumber(n))) return { problem: (where) => `${where}的数太大，Excel 存不下。请换个单位。` };
      if (significantDigits(n) > DIGITS_MAX) return { problem: (where) => `${where}的 ${shortly(shownAs)} 超过 ${DIGITS_MAX} 位有效数字，Excel 存不准；编号这类写进 text 列，加引号写成文字。` };
      const scale = exactScale(n)!;
      if (by !== "theirs" && col.decimals !== undefined && scale > col.decimals) return { problem: (where) => `${where}的 ${shortly(shownAs)} 有 ${scale} 位小数，这一列的 decimals 是 ${col.decimals}。` };
      return { rat: n };
    }
    case "date": {
      const d = readDate(v);
      if (d === null && typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && v < DATE_MIN) {
        return { problem: (where) => `${where}是 ${v}：${DATE_MIN} 以前的日子 Excel 数不准（它多数了一个 1900 年 2 月 29 日），写成文字列。` };
      }
      return d ?? { problem: (where) => `${where}是「${shortly(v)}」：日期写成 2026-12-16 这样。` };
    }
    case "link": {
      const s = typeof v === "string" ? cellText(clean(v)).trim() : "";
      if (s === "") return null;
      return readLink(s) === null ? { problem: (where) => `${where}不是 http:// 或 https:// 开头的网址。` } : s;
    }
    default: {
      if (isWritten(v)) return v[SOURCE];
      if (typeof v !== "string" && typeof v !== "boolean") return { problem: (where) => `${where}不是文字。` };
      const s = cellText(clean(String(v)));
      if (charCount(s) > CELL_MAX_CHARS) return { problem: (where) => `${where}有 ${charCount(s)} 个字，Excel 一格最多 ${CELL_MAX_CHARS} 个字。` };
      return s.trim() === "" ? null : s;
    }
  }
}

/** The decimals a division in a column is rounded to: what it states (or what `calculate` gave it from its operands). */
const decimalsOf = (col: Column): number => col.decimals ?? DECIMALS_DEFAULT;
/** How many decimals a calc's numbers have: the most of the columns and numbers it uses (`places`: a column's), in their own terms. */
const operandDecimals = (e: Expr, places: (col: number) => number): number =>
  e.k === "num" ? (e.text.split(".")[1] ?? "").length : e.k === "ref" ? places(e.col) : e.k === "op" ? Math.max(operandDecimals(e.a, places), operandDecimals(e.b, places)) : operandDecimals(e.e, places);
/** Whether a calc divides anywhere: its result is then rounded to its column's decimals, and its formula carries ROUND. */
const divides = (e: Expr): boolean => within(e, (x) => x.k === "op" && x.op === "/");

// --- what Excel computes ---------------------------------------------------------------------------------------------------------

/** Excel's ROUND(x, n) on a double. */
const excelRound = (x: number, n: number): number => Number(decimalText(roundHalfAway(excelDigits(x), n)));

/** `e` for one row as Excel computes it, on doubles, from the doubles its cells hold (`value`). */
function excelEvaluate(e: Expr, value: (col: number) => number | null, sum: (col: number) => number): number | null {
  switch (e.k) {
    case "num":
      return Number(e.text);
    case "ref":
      return value(e.col);
    case "neg": {
      const v = excelEvaluate(e.e, value, sum);
      return v === null ? null : -v;
    }
    case "group":
      return excelEvaluate(e.e, value, sum);
    case "run":
      return excelEvaluate(e.e, sum, sum);
    case "op": {
      const a = excelEvaluate(e.a, value, sum);
      const b = excelEvaluate(e.b, value, sum);
      if (a === null || b === null) return null;
      return e.op === "+" ? a + b : e.op === "-" ? a - b : e.op === "*" ? a * b : a / b;
    }
  }
}

// --- formats: how a column's numbers show ----------------------------------------------------------------------------------------

/** How a column shows its values — in the file (a number format of ours) and everywhere we show them. */
export interface Format {
  kind: "text" | "date" | "money" | "number" | "percent";
  /** For numbers: how many decimals, always stated (never Excel's General, which shows a long number in its exponent form). */
  decimals: number;
}
/** The most decimals a number format may show (Excel's own limit). */
export const SHOWN_DECIMALS_MAX = 30;

/** How `col` shows, from its values and its total (in the model's terms): its stated decimals, else as many as its values need. */
export function formatOf(col: Column, values: readonly number[]): Format {
  if (col.type === "text" || col.type === "link" || col.type === "source") return { kind: "text", decimals: 0 };
  if (col.type === "date") return { kind: "date", decimals: 0 };
  // (Counted only where the column does not say: a table somebody sent may have 200,000 rows.)
  const most = col.decimals !== undefined ? 0 : Math.min(SHOWN_DECIMALS_MAX, values.reduce((n, v) => Math.max(n, exactScale(ratOf(v))!), 0));
  const decimals = col.decimals ?? (col.type === "money" && most > 0 ? Math.max(2, most) : most);
  return { kind: col.type, decimals };
}
/** Each column's format in a stored sheet. */
export const formatsOf = (sheet: Sheet): Format[] =>
  sheet.columns.map((col, c) => {
    const values = sheet.rows.flatMap((r) => (typeof r[c] === "number" ? [r[c] as number] : []));
    const t = sheet.totals?.[col.title];
    return formatOf(col, t === undefined ? values : [...values, t]);
  });

/** A value as `format` shows it, from its exact value in the model's terms (a percent as 15). */
export function shownExact(format: Format, v: Rat): string {
  switch (format.kind) {
    case "money":
      return fixed(v, format.decimals, true);
    case "percent":
      return `${fixed(v, format.decimals, false)}%`;
    default:
      return fixed(v, format.decimals, false);
  }
}
/** A cell as the file shows it: `12,000`, `12,000.50`, `15%`, `2026-12-16`, text as it is. */
export function shownValue(format: Format, v: Cell): string {
  if (v === null) return "";
  if (typeof v === "string") return v;
  return shownExact(format, ratOf(v));
}
/** What Excel shows of a double it holds in the file's terms (a percent as 0.15) under `format`. */
export function excelShown(format: Format, x: number): string {
  const digits = excelDigits(x);
  return shownExact(format, format.kind === "percent" ? mul(digits, HUNDRED) : digits);
}

/**
 * Calculates every calc cell and every declared total, exactly, in an order where what a column uses comes first. A calc that divides
 * is rounded to its column's decimals as Excel's ROUND does it, its formula carrying ROUND; a result of more than 15 significant digits, a date
 * outside the days Excel counts truly, or a division by zero is refused — nothing is rounded otherwise. Then Excel's own arithmetic is
 * run over the same formulas (`excelEvaluate`, on doubles): where Excel would SHOW a value other than ours, the cell is refused rather
 * than cached with a value Excel would replace. Of a table that is `theirs` no row can be sent back for it: its result keeps the 15
 * digits, or is left empty.
 */
function calculate(sheets: Sheet[], exprs: Array<Array<Expr | undefined>>, exact: readonly Exact[], whose: readonly boolean[]): CheckOutcome {
  const problems: Problem[] = [];
  const left: Checked["left"] = [];
  const problem = (text: string) => void problems.push({ check: "formula", text });
  const file: Checked["file"] = [];
  const totals: Checked["totals"] = [];
  const many = sheets.length > 1;
  for (const [s, sheet] of sheets.entries()) {
    const theirs = whose[s]!;
    const where = many ? `「${sheet.name}」表的` : "";
    const sheetExprs = exprs[s]!;
    // Each cell's value in the file's terms (a percent as its fraction, a date as its serial), as the formulas see it.
    const held: Array<Array<Rat | null>> = sheet.rows.map((row, r) =>
      sheet.columns.map((col, c) => {
        if (col.calc !== undefined) return null;
        if (col.type === "date") return typeof row[c] === "string" ? rat(BigInt(dateSerial(row[c] as string))) : null;
        const n = exact[s]![r]![c] || null;
        return n === null ? null : col.type === "percent" ? div(n, HUNDRED) : n;
      }),
    );
    const formulas: Array<Array<string | undefined>> = sheet.rows.map(() => sheet.columns.map(() => undefined));
    const before = problems.length;
    /** A column's decimals in its own terms: what it states, else what its numbers have (a calc's: what it came to, calculated first). */
    const places = (k: number): number => {
      const col = sheet.columns[k]!;
      if (col.decimals !== undefined) return col.decimals;
      return sheet.rows.reduce((n, row) => (typeof row[k] === "number" ? Math.max(n, exactScale(ratOf(row[k] as number))!) : n), 0);
    };
    for (const c of calcOrder(sheetExprs).order) {
      const col = sheet.columns[c]!;
      const e = sheetExprs[c]!;
      const rounds = divides(e);
      // A calc that divides and states no decimals gets them from what it divides (at least `DECIMALS_DEFAULT`): kept with the column,
      // so that what it is rounded to is what it shows and what a later reply reads.
      if (rounds && col.decimals === undefined) {
        const required = Math.min(theirs ? DECIMALS_MAX : Number.POSITIVE_INFINITY, Math.max(DECIMALS_DEFAULT, operandDecimals(e, places)));
        if (required > DIGITS_MAX) {
          problem(`${where}「${col.title}」的除法需要保留 ${required} 位小数，不能截到 ${DIGITS_MAX} 位。请换个单位。`);
          continue;
        }
        col.decimals = required;
      }
      const empty: number[] = [];
      const partly: number[] = [];
      const sums = runningSums(sheet.rows.length, sheet.up === true, (r, k) => held[r]![k] ?? (exact[s]![r]![k] === false ? false : null), add, ZERO);
      for (const r of sheet.rows.keys()) {
        const what = `${where}「${col.title}」第 ${r + 1} 行`;
        const cannot = (text: string): void => {
          if (!theirs) return problem(text);
          empty.push(r + 1);
          exact[s]![r]![c] = undefined;
        };
        /** (One that is missing makes no number of what is worked out from it.) */
        const there = <T>(x: T | null, lost: boolean | null): T | null => {
          if (x === null && theirs && lost !== null) throw new Missing(lost);
          return x;
        };
        let v: Rat | null;
        try {
          const value = (k: number): Rat | null => there(held[r]![k] ?? null, exact[s]![r]![k] === false ? true : exact[s]![r]![k] === undefined ? false : null);
          v = evaluate(e, value, (k) => there(sums(r, k), true)!, theirs ? () => void (partly.at(-1) === r + 1 || partly.push(r + 1)) : null);
        } catch (err) {
          cannot(`${what}要除以 0，算不出来。`);
          if (err instanceof Missing && err.lost) exact[s]![r]![c] = false;
          continue;
        }
        if (v === null) continue;
        let formula = formulaOf(e, r + 2, sheet.up ? sheet.rows.length + 1 : null);
        // In the column's own terms: a percent as its number of percent.
        let own = col.type === "percent" ? mul(v, HUNDRED) : v;
        if (rounds) {
          const exactly = own;
          own = roundHalfAway(own, decimalsOf(col));
          formula = `ROUND(${formula},${decimalsOf(col) + (col.type === "percent" ? 2 : 0)})`;
          // (Nothing nonzero comes out as zero.)
          if (own.p === 0n && exactly.p !== 0n && !theirs) {
            problem(`${what}算出来不是 0，按这一列的 ${decimalsOf(col)} 位小数取整成了 0，看不出来。把 decimals 写大。`);
            continue;
          }
        } else if (exactScale(own) === null) {
          problem(`${what}算出来是无限小数。`);
          continue;
        }
        if (col.type === "date" && (exactScale(own) !== 0 || own.p < BigInt(SERIAL_MIN) || own.p > BigInt(SERIAL_MAX))) {
          cannot(`${what}算出来不是 ${DATE_MIN} 到 ${DATE_MAX} 之间的一天。日期只能加减整天数。`);
          continue;
        }
        if (theirs) own = fifteen(own);
        if (significantDigits(own) > DIGITS_MAX) {
          problem(`${what}算出来是 ${decimalText(own)}，有 ${significantDigits(own)} 位有效数字，超过 Excel 能存的 ${DIGITS_MAX} 位；不会四舍五入，检查一下用到的数。`);
          continue;
        }
        held[r]![c] = col.type === "percent" ? div(own, HUNDRED) : own;
        formulas[r]![c] = formula;
        sheet.rows[r]![c] = col.type === "date" ? isoOfSerial(Number(own.p)) : toNumber(own);
      }
      if (sumsUp(e)) left.push(...runningSaid(sheet, c, refsOf(e), where));
      const which = (rows: readonly number[]): string => `第 ${rows.slice(0, 5).join("、")}${rows.length > 5 ? " 等" : ""} 行`;
      if (empty.length > 0) left.push({ of: col.title, where, says: () => `有 ${empty.length} 行算不出来（用到的格子没有数、除以 0，或算出来不是日期），空着：新文件数据的${which(empty)}。` });
      if (partly.length > 0) left.push({ of: col.title, where, says: () => `有 ${partly.length} 行用到了空格子，空的当成没有：新文件数据的${which(partly)}。` });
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
        if (theirs) delete col.total;
        else problems.push({ check: "empty", text: `${where}「${col.title}」列没有数，算不了 total。` });
        sheetTotals.push(undefined);
        continue;
      }
      const range = `${columnLetters(c)}2:${columnLetters(c)}${last}`;
      const sum = ns.reduce(add, ZERO);
      let own = col.type === "percent" ? mul(sum, HUNDRED) : sum;
      let formula = `SUM(${range})`;
      if (col.total === "avg") {
        // An average is a division: rounded as one — to the column's decimals, else to as many as its numbers have (at least
        // `DECIMALS_DEFAULT`) —, its formula carrying ROUND; nothing nonzero comes out as zero.
        const to = col.decimals ?? Math.max(DECIMALS_DEFAULT, places(c));
        if (to > DIGITS_MAX) {
          problem(`${where}「${col.title}」的平均值需要保留 ${to} 位小数，不能截到 ${DIGITS_MAX} 位。请换个单位。`);
          sheetTotals.push(undefined);
          continue;
        }
        const exactly = div(own, rat(BigInt(ns.length)));
        own = roundHalfAway(exactly, to);
        formula = `ROUND(AVERAGE(${range}),${to + (col.type === "percent" ? 2 : 0)})`;
        if (own.p === 0n && exactly.p !== 0n && !theirs) {
          problem(`${where}「${col.title}」的 total 算出来不是 0，按 ${to} 位小数取整成了 0，看不出来。把 decimals 写大。`);
          sheetTotals.push(undefined);
          continue;
        }
      }
      if (theirs) own = fifteen(own);
      if (significantDigits(own) > DIGITS_MAX) {
        problem(`${where}「${col.title}」的 total 算出来是 ${decimalText(own)}，有 ${significantDigits(own)} 位有效数字，超过 Excel 能存的 ${DIGITS_MAX} 位；不会四舍五入。`);
        sheetTotals.push(undefined);
        continue;
      }
      sheetTotals.push({ v: decimalText(col.type === "percent" ? div(own, HUNDRED) : own), f: formula });
      stored[col.title] = toNumber(own);
    }
    totals.push(sheetTotals);
    if (Object.keys(stored).length > 0) sheet.totals = stored;
    file.push(held.map((row, r) => row.map((n, c) => (n === null ? null : { v: decimalText(n), ...(formulas[r]![c] === undefined ? {} : { f: formulas[r]![c] }) }))));
    if (problems.length === before && !theirs) excelAgrees(sheet, sheetExprs, file.at(-1)!, sheetTotals, where, problem);
  }
  if (problems.length > 0) return { ok: false, problems };
  // (Told by what the cell came as: `undefined` is what could not be read.)
  const missing = exact.flatMap((rows, s) => (whose[s] ? rows.flatMap((row, r) => row.flatMap((v, c): NonNullable<Table["missing"]> => (exprs[s]![c] !== undefined || (v !== undefined && v !== false) ? [] : [v === false ? [s, r, c, 1] : [s, r, c]]))) : []));
  return { ok: true, checked: { table: { kind: "xlsx", sheets, ...(whose.includes(true) ? { sent: true as const } : {}), ...(missing.length > 0 ? { missing } : {}) }, file, totals, left } };
}

/** What column `c` with a running sum is, for it is often taken for a sum: its first number and its last, and how the sums people mean are had. `refs`: the columns it is made of. */
function runningSaid(sheet: Sheet, c: number, refs: readonly number[], where: string): string[] {
  const { title, type } = sheet.columns[c]!;
  const numbers = sheet.rows.flatMap((row) => (typeof row[c] === "number" ? [`${said(row[c])}${type === "percent" ? "%" : ""}`] : []));
  if (numbers.length === 0) return [];
  const [top, bottom] = [numbers[0]!, numbers.at(-1)!];
  const how = sheet.up ? `从最下面一行（最早的）往上累加的，因为行是从新到旧排的（最下面一行 ${bottom}，最上面一行 ${top}）` : `从上往下一行一行累加的（第一行 ${top}，最后一行 ${bottom}）`;
  const titles = [...new Set(refs)].map((r) => `[${sheet.columns[r]!.title}]`);
  return [`${where}「${title}」是${how}；一行里几列相加写 "${titles.length > 1 ? titles.join("+") : "[列名]+[列名]"}"，同名的行相加不写 calc，chart 会加。`];
}

/**
 * Excel's own arithmetic over a calculated sheet: every formula recalculated on doubles from the doubles Excel holds (a typed number as
 * its decimal reads, a formula's cell as Excel's own result), each total too; where what Excel would show differs from what we show of
 * our exact value, a problem naming both.
 */
function excelAgrees(sheet: Sheet, exprs: ReadonlyArray<Expr | undefined>, file: ReadonlyArray<ReadonlyArray<FileNumber | null>>, totals: ReadonlyArray<FileNumber | undefined>, where: string, problem: (text: string) => void): void {
  const formats = formatsOf(sheet);
  const excel: Array<Array<number | null>> = file.map((row) => row.map((n) => (n === null ? null : Number(n.v))));
  const roundTo = (f: string): number | null => {
    const m = /^ROUND\(.*,(\d+)\)$/.exec(f);
    return m ? Number(m[1]) : null;
  };
  // No value is shown as nothing: a nonzero number its format would show as zero is refused.
  const hidden = (what: string, format: Format, v: Cell, original: FileNumber | null | undefined): void => {
    // The stored double can itself have underflowed. Test nonzero against the exact digits destined for the workbook.
    if (typeof v !== "number" || !original || original.v === "0") return;
    const seen = shownValue(format, v);
    if (!/[1-9]/.test(seen)) problem(`${what}不是 0，按这一列的 ${format.decimals} 位小数会显示成 ${seen}，看不出来。请换个单位。`);
  };
  sheet.columns.forEach((col, c) => {
    sheet.rows.forEach((row, r) => hidden(`${where}「${col.title}」第 ${r + 1} 行`, formats[c]!, row[c] ?? null, file[r]![c]));
    if (sheet.totals?.[col.title] !== undefined) hidden(`${where}「${col.title}」的 total`, formats[c]!, sheet.totals[col.title]!, totals[c]);
  });
  const differs = (what: string, format: Format, ours: string, x: number): boolean => {
    const theirs = excelShown(format, x);
    const shown = ours;
    if (theirs === shown) return false;
    problem(`${what}准确算是 ${shown}，Excel 打开后用它的算法（二进制小数）会显示 ${theirs}，两个不一样，没有放进文件。把这一列的 decimals 改大一位，或者改一下算式里的数。`);
    return true;
  };
  for (const c of calcOrder(exprs).order) {
    const col = sheet.columns[c]!;
    const sums = runningSums(file.length, sheet.up === true, (r, k) => excel[r]![k], (a, b) => a + b, 0);
    for (const [r, row] of file.entries()) {
      const cell = row[c];
      if (cell === null || cell === undefined || cell.f === undefined) continue;
      let x = excelEvaluate(exprs[c]!, (k) => excel[r]![k] ?? null, (k) => sums(r, k)!);
      if (x === null || !Number.isFinite(x)) {
        problem(`${where}「${col.title}」第 ${r + 1} 行 Excel 算不出来。`);
        continue;
      }
      const n = roundTo(cell.f);
      if (n !== null) x = excelRound(x, n);
      excel[r]![c] = x;
      if (col.type === "date") {
        if (x !== Number(cell.v)) problem(`${where}「${col.title}」第 ${r + 1} 行 Excel 会算成另一天。`);
        continue;
      }
      differs(`${where}「${col.title}」第 ${r + 1} 行`, formats[c]!, shownValue(formats[c]!, sheet.rows[r]![c] ?? null), x);
    }
  }
  for (const [c, t] of totals.entries()) {
    if (t === undefined) continue;
    const col = sheet.columns[c]!;
    const ns = excel.map((row) => row[c]).filter((x): x is number => x !== null && x !== undefined);
    let x = ns.reduce((a, b) => a + b, 0);
    if (col.total === "avg") x = excelRound(x / ns.length, roundTo(t.f!)!);
    differs(`${where}「${col.title}」的 total`, formats[c]!, shownValue(formats[c]!, sheet.totals![col.title]!), x);
  }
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

/** The preview a chat shows under the file card (design §3): the first sheet's first `PREVIEW_ROWS` rows of `PREVIEW_COLUMNS` columns. */
export const PREVIEW_ROWS = 5;
export const PREVIEW_COLUMNS = 6;
/** The longest a preview cell is, in characters. */
export const PREVIEW_CELL_MAX = 40;
export interface Preview {
  columns: string[];
  rows: string[][];
  rowCount?: number;
  columnCount?: number;
  /** The chart asked for with the table (chart.ts): shown where the first rows stand. */
  chart?: Chart;
}

export const shortenCell = (s: string, max: number): string => {
  const chars = Array.from(s);
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : chars.join("");
};

const cut = (s: string, max: number): string => shortenCell(s.replace(/\n/g, " "), max);

/** The table's words, for its language. */
export const wordsOf = (table: Table): string[] => table.sheets.flatMap((s) => [s.name, ...s.columns.map((c) => c.title), ...s.rows.flatMap((r) => r.filter((v): v is string => typeof v === "string"))]);

/** The preview of a stored table: its cells as the file shows them. */
export function previewOf(table: Table): Preview {
  const language = languageOf(wordsOf(table));
  const sheet = table.sheets[0]!;
  const cols = sheet.columns.slice(0, PREVIEW_COLUMNS);
  const formats = formatsOf(sheet);
  return {
    columns: cols.map((c) => cut(titleShown(c, language), PREVIEW_CELL_MAX)),
    rows: sheet.rows.slice(0, PREVIEW_ROWS).map((row) => cols.map((_, c) => cut(shownValue(formats[c]!, row[c] ?? null), PREVIEW_CELL_MAX))),
    rowCount: sheet.rows.length,
    columnCount: sheet.columns.length,
  };
}

/** The table as the model reads it later (`read_file`, a later reply's record): the stored structure, as it is, and what was drawn of it. */
export const modelView = (table: Table): { sheets: Sheet[]; chart?: ChartSaid } => ({ sheets: table.sheets, ...(table.chart === undefined ? {} : { chart: table.chart }) });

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

/** The most rows whose calculated cells the answer repeats: a longer table is spoken of by its totals, or read again (`read_file`). */
const CALCULATED_ROWS = 30;

/**
 * What the model is told of the columns we calculated, row by row (the row by its first text cell): the numbers the file shows, so what
 * it says beside the file is never its own arithmetic (seen live 2026-12-16: the file said 4,760, the reply 4,940).
 */
export function calculatedSaid(table: Table): Array<{ sheet?: string; column: string; rows: Array<{ row: string | number; value: Cell }> }> {
  const out: ReturnType<typeof calculatedSaid> = [];
  for (const sheet of table.sheets) {
    const named = sheet.columns.findIndex((c) => c.type === "text");
    sheet.columns.forEach((col, i) => {
      if (col.calc === undefined) return;
      out.push({
        ...(table.sheets.length > 1 ? { sheet: sheet.name } : {}),
        column: col.title,
        rows: sheet.rows.slice(0, CALCULATED_ROWS).map((r, n) => ({ row: (named < 0 ? null : r[named]) ?? n + 1, value: r[i] ?? null })),
      });
    });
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
      // (Not a tab or a line break: one cell's number would run into the next one's.)
      normalised.set(f, t === null ? null : t.normalize("NFKC").replace(/[,，¥$€£円元]|[^\S\t\r\n]/g, ""));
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
        // (A file is read as it shows: 12.5 may stand there as 12.50.)
        const pattern = new RegExp(`(?<![0-9.])${written.replace(".", "\\.")}${written.includes(".") ? "0*" : ""}(?![0-9])`);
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
