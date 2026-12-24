import { SHEETS_MAX_ROWS } from "../reading/xlsx.ts";
import { DIGITS_MAX, decimalText, excelDigits, HUNDRED, mul, parseDecimal, rat, significantDigits, ZERO, type Rat } from "./decimal.ts";
import { readDate } from "./table.ts";

/**
 * The cells of a table somebody sent (design 2026-12-24, docs/design/2026-12-24-own-chart.md): the reader's text of a workbook (reading/xlsx.ts,
 * `raw`) or a delimited text, taken apart into sheets, rows and cells; and what a cell says when it is asked for a number or a day, in the
 * ways people write them. Which table it is, and what is done with a cell that says neither, is sent.ts's.
 *
 * The text is anybody's: nothing in it is trusted to have a shape, and a row is taken apart only when it is looked at, so that a sheet of
 * 200,000 rows costs its text and not a million objects.
 *
 * Pure: no database, no clock, no I/O. Runs in the making worker. Erasable TypeScript only.
 */

export interface SentCell {
  /** What the cell shows. */
  text: string;
  /** The number the file holds, where that is not what is shown. */
  raw?: string;
  /** A formula saved without its value. */
  lost?: true;
  /** A formula that adds up, or averages, other rows of its own column. */
  adds?: "sum" | "avg";
}
export interface SentRow {
  /** The row's number in the file, from 1. */
  at: number;
  cells: SentCell[];
}
/** The rows a merge spans, in one column (from 0). */
export interface Merge {
  top: number;
  column: number;
  bottom: number;
}
export interface Grid {
  name: string;
  size: number;
  row(i: number): SentRow;
  merges: Merge[];
  hidden: { rows: number; columns: number };
  /** Fields parted by `;`: the file of somebody whose decimals have a comma. */
  semicolons: boolean;
}

const EMPTY: SentCell = { text: "" };
/** Cell `c` of a row; one past its end is empty. */
export const cellAt = (row: SentRow, c: number): SentCell => row.cells[c] ?? EMPTY;
export const isEmpty = (cell: SentCell): boolean => cell.lost === undefined && cell.text.trim() === "";

/** A file somebody sent, as the service hands it to the worker (reading/page.ts `readTable`). */
export interface SentFile {
  kind: "xlsx" | "text";
  bytes: Uint8Array;
  /** The file's name without its extension: the name of a delimited text's one sheet. */
  name: string;
}

/** The sheets of `file`; null when its bytes are no text, or hold more rows than the reader would read of a workbook. */
export function gridsOf(file: SentFile): Grid[] | null {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(file.bytes);
  } catch {
    return null;
  }
  return file.kind === "xlsx" ? workbookGrids(text) : delimitedGrid(text, file.name);
}

// --- a workbook ----------------------------------------------------------------------------------------------------------------

/** A field as the reader wrote it: its escapes undone, and what stands beside it. */
function fieldOf(field: string): SentCell {
  if (!field.includes("\\")) return field === "" ? EMPTY : { text: field };
  const cell: SentCell = { text: "" };
  let from = 0;
  for (let at = field.indexOf("\\"); at >= 0; at = field.indexOf("\\", at + 2)) {
    const mark = field[at + 1];
    cell.text += field.slice(from, at);
    from = at + 2;
    if (mark === "=") {
      cell.raw = field.slice(from);
      return cell;
    }
    if (mark === "?") cell.lost = true;
    else if (mark === "+" || mark === "~") cell.adds = mark === "+" ? "sum" : "avg";
    else cell.text += mark === "t" ? "\t" : mark === "n" ? "\n" : (mark ?? "");
  }
  cell.text += field.slice(from);
  return cell;
}

function workbookGrids(text: string): Grid[] {
  const grids: Array<Grid & { lines: string[] }> = [];
  for (const line of text.split("\n")) {
    if (line.startsWith("## ")) {
      const lines: string[] = [];
      grids.push({
        name: fieldOf(line.slice(3)).text,
        lines,
        get size() {
          return lines.length;
        },
        row(i) {
          const [at, ...fields] = lines[i]!.split("\t");
          return { at: Number(at), cells: fields.map(fieldOf) };
        },
        merges: [],
        hidden: { rows: 0, columns: 0 },
        semicolons: false,
      });
      continue;
    }
    const grid = grids.at(-1);
    if (grid === undefined || line === "") continue;
    if (!line.startsWith("\\")) {
      grid.lines.push(line);
      continue;
    }
    const [mark, a, b, c] = line.split("\t");
    if (mark === "\\m") grid.merges.push({ top: Number(a), column: Number(b) - 1, bottom: Number(c) });
    else if (mark === "\\h") grid.hidden = { rows: Number(a), columns: Number(b) };
  }
  return grids;
}

// --- a delimited text --------------------------------------------------------------------------------------------------------------

const DELIMITERS = [",", "\t", ";"] as const;

/** Whether `line`, begun inside a quoted field or not, ends inside one. A quote opens a field only where the field begins. */
function endsQuoted(line: string, delimiter: string, quoted: boolean): boolean {
  if (!line.includes('"')) return quoted;
  let start = !quoted;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c !== '"') continue;
      if (line[i + 1] === '"') i++;
      else quoted = false;
    } else {
      if (c === '"' && start) quoted = true;
      start = c === delimiter;
    }
  }
  return quoted;
}
/** The records of `lines`: a quoted field may hold line breaks. One that is never closed is no quote, or it would swallow every row below. */
function recordsOf(lines: readonly string[], delimiter: string): string[] {
  const out: string[] = [];
  let from = 0;
  let quoted = false;
  for (let i = 0; i < lines.length; i++) {
    quoted = endsQuoted(lines[i]!, delimiter, quoted);
    if (quoted) continue;
    out.push(i === from ? lines[i]! : lines.slice(from, i + 1).join("\n"));
    from = i + 1;
  }
  for (const line of lines.slice(from)) out.push(line);
  return out;
}
function fieldsOf(record: string, delimiter: string): string[] {
  if (!record.includes('"')) return record.split(delimiter);
  const out: string[] = [];
  let at = 0;
  for (;;) {
    let field = "";
    if (record[at] === '"') {
      let end = at + 1;
      for (; end < record.length; end++) {
        if (record[end] !== '"') continue;
        if (record[end + 1] !== '"') break;
        end++;
      }
      field = record.slice(at + 1, end).replace(/""/g, '"');
      at = Math.min(end + 1, record.length);
    }
    const next = record.indexOf(delimiter, at);
    out.push(field + record.slice(at, next < 0 ? record.length : next));
    if (next < 0) return out;
    at = next + 1;
  }
}
/** What parts the fields: the sign by which the most of the first lines have the same number of fields, and then the one with the most. */
function delimiterOf(lines: readonly string[]): string {
  const sample = lines.slice(0, 200).filter((l) => l.trim() !== "").slice(0, 40);
  let best = { delimiter: ",", lines: 0, fields: 1 };
  for (const delimiter of DELIMITERS) {
    const counts = new Map<number, number>();
    for (const record of recordsOf(sample, delimiter)) {
      const n = fieldsOf(record, delimiter).length;
      if (n > 1) counts.set(n, (counts.get(n) ?? 0) + 1);
    }
    for (const [fields, many] of counts) if (many > best.lines || (many === best.lines && fields > best.fields)) best = { delimiter, lines: many, fields };
  }
  return best.delimiter;
}

function delimitedGrid(text: string, name: string): Grid[] | null {
  const lines = text.replace(/^\uFEFF/, "").split(/\r\n|\r|\n/);
  // (Excel's own first line, which names the sign and is no row.)
  const named = /^"?sep=(.)"?$/i.exec(lines[0] ?? "")?.[1];
  const skipped = named === undefined ? 0 : 1;
  const body = skipped === 0 ? lines : lines.slice(1);
  const delimiter = named ?? delimiterOf(body);
  const records = recordsOf(body, delimiter);
  if (records.length > SHEETS_MAX_ROWS) return null;
  return [
    {
      name,
      size: records.length,
      row: (i) => ({ at: i + 1 + skipped, cells: fieldsOf(records[i]!, delimiter).map((s) => (s === "" ? EMPTY : { text: s })) }),
      merges: [],
      hidden: { rows: 0, columns: 0 },
      semicolons: delimiter === ";",
    },
  ];
}

// --- a number -------------------------------------------------------------------------------------------------------------------

/** What a cell says as a number. */
export interface Amount {
  /** Plain digits, at most 15 that count; of a percent, the number of percent. */
  n: string;
  form: "number" | "money" | "percent";
  /** Its unit or currency, as written. */
  unit?: string;
  /** How many decimals the cell shows. */
  places: number;
}

const CURRENCIES = String.raw`(?:us|hk|nt|au|ca|sg|[acs])?\$|[€£¥₩₹₽฿₫₱]|rmb|cny|usd|eur|gbp|jpy|hkd|twd|krw|sgd|aud|cad|chf|元|円|圓|圆|块|塊|원`;
const SCALES: Readonly<Record<string, bigint>> = { 千: 1_000n, 万: 10_000n, 萬: 10_000n, 百万: 1_000_000n, 百萬: 1_000_000n, 千万: 10_000_000n, 千萬: 10_000_000n, 亿: 100_000_000n, 億: 100_000_000n };
/** A character a unit may have. */
const WORDY = String.raw`[^\d\s.,%()'"\[\]\\+*/=<>:;|\-−–△▲]`;
const AMOUNT = new RegExp(String.raw`^(\()?([-−–△▲+]?)(${CURRENCIES})?([-−]?)(\d[\d.,'’ ]*|\.\d+)(百万|百萬|千万|千萬|千|万|萬|亿|億)?(%|(?:${CURRENCIES}|${WORDY})(?:${WORDY}|/){0,7})?(-)?(\))?$`, "iu");
/** What stands for no number: a dash, 「无」, N/A. */
const NOTHING = /^(?:[-−–—―ー/\\]+|n\/?a|nil|none|null|nan|无|無|なし|空)$/i;
/** What a spreadsheet shows in the place of a value it could not work out. */
const FAULT = /^#(?:DIV\/0!|N\/A|NAME\?|NULL!|NUM!|REF!|VALUE!|SPILL!|CALC!|GETTING_DATA|#+)$/i;

/** Which of `,` and `.` begins the decimals in what is written, as far as it says: by both, by several of one, or by digits that are no thousands. */
function decimalMark(digits: string): "," | "." | null {
  const [comma, point] = [digits.lastIndexOf(","), digits.lastIndexOf(".")];
  if (comma >= 0 && point >= 0) return comma > point ? "," : ".";
  const mark = comma >= 0 ? "," : point >= 0 ? "." : null;
  if (mark === null) return null;
  const other = mark === "," ? "." : ",";
  if (digits.indexOf(mark) !== digits.lastIndexOf(mark)) return other;
  const [whole, rest] = digits.split(mark) as [string, string];
  return rest.length === 3 && /^[1-9]\d{0,2}$/.test(whole) ? null : mark;
}
/** The digits as plain ones, `mark` beginning the decimals where they do not say; null when they are none (`1.2.3`, `12,34,5`). `grouped`: with thousands marked. */
function plain(written: string, mark: "," | "."): { digits: string; grouped: boolean } | null {
  const digits = written.trim().replace(/’/g, "'");
  const decimal = decimalMark(digits) ?? mark;
  const at = digits.lastIndexOf(decimal);
  const [whole, fraction] = at < 0 ? [digits, ""] : [digits.slice(0, at), digits.slice(at + 1)];
  if (!/^\d*$/.test(fraction)) return null;
  // (Thousands by a comma, a point, a space or an apostrophe, the same throughout; or as India writes them.)
  const joined = whole === "" ? "0" : /^\d+$/.test(whole) ? whole : /^\d{1,3}(?:([,.' ])\d{3})(?:\1\d{3})*$/.test(whole) || /^\d{1,2}(?:,\d{2})*,\d{3}$/.test(whole) ? whole.replace(/\D/g, "") : null;
  if (joined === null || (joined.length > 1 && joined.startsWith("0"))) return null;
  return { digits: fraction === "" ? joined : `${joined}.${fraction}`, grouped: /\D/.test(whole) };
}

/** What a cell's text is compared and taken apart by: full-width signs and digits as plain ones. */
const folded = (text: string): string => text.normalize("NFKC").trim();
const parted = (text: string): RegExpExecArray | null => (text.length > 60 ? null : AMOUNT.exec(folded(text).replace(/\s+(?=[^\d\s])|(?<=[^\d\s])\s+/g, "")));

/** Whether what these cells show is written with a decimal comma, by the cells that say so; undefined when none does. */
export function commaDecimals(cells: Iterable<SentCell>): boolean | undefined {
  let [commas, points] = [0, 0];
  for (const cell of cells) {
    if (cell.raw !== undefined || !/[.,]/.test(cell.text)) continue;
    const digits = parted(cell.text)?.[5];
    // (A day written 01.09.2026 has points too, and is no number.)
    const mark = digits === undefined || plain(digits, ".") === null ? null : decimalMark(digits.trim());
    if (mark === ",") commas++;
    else if (mark === ".") points++;
  }
  return commas + points === 0 ? undefined : commas > points;
}
/** Whether a cell can be read both ways: `1.234`. (`1,234` is thousands wherever nothing says otherwise.) */
export const readsTwoWays = (cell: SentCell): boolean => cell.raw === undefined && /^\D*[1-9]\d{0,2}\.\d{3}\D*$/.test(cell.text) && decimalMark(parted(cell.text)?.[5]?.trim() ?? "") === null;

const placesOf = (n: string): number => (n.split(".")[1] ?? "").length;
/** A number the file holds as Excel shows it: its 15 digits, no exponent. */
const digitsOf = (raw: string): Rat | null => {
  const n = Number(raw);
  // (What is left of a zero that a double worked out is a zero.)
  return raw.trim() === "" || !Number.isFinite(n) || Math.abs(n) >= 1e21 ? null : Math.abs(n) < 1e-15 ? ZERO : excelDigits(n);
};

/**
 * What `cell` says as a number, null when it says none, "empty" when it says nothing. `comma`: its decimals begin with a comma. `asked`:
 * its column is asked for as numbers, so a unit is a unit (「45 件」) and 「1.2万」 is 12000; in any other column 「3班」 is a name.
 */
export function amountOf(cell: SentCell, { comma = false, asked = false }: { comma?: boolean; asked?: boolean } = {}): Amount | "empty" | null {
  const text = folded(cell.text);
  if (cell.lost) return null;
  if (text === "" || NOTHING.test(text)) return "empty";
  if (FAULT.test(text) || dayShown(text) || /^-?\d+:\d{2}/.test(text)) return null;
  const m = parted(text);
  if (cell.raw !== undefined) {
    const held = digitsOf(cell.raw);
    if (held === null) return null;
    const shown = m === null ? null : plain(m[5]!, ".");
    const percent = text.endsWith("%");
    const unit = m === null || m[6] !== undefined ? undefined : unitOf(m);
    const value = percent ? mul(held, HUNDRED) : held;
    return { n: decimalText(value), form: percent ? "percent" : moneyLike(shown?.grouped === true, unit) ? "money" : "number", ...(unit === undefined ? {} : { unit }), places: shown === null || m![6] !== undefined ? placesOf(decimalText(value)) : placesOf(shown.digits) };
  }
  if (m === null) return null;
  const written = plain(m[5]!, comma ? "," : ".");
  if (written === null || (m[1] === undefined) !== (m[9] === undefined)) return null;
  const unit = unitOf(m);
  if (!asked && (m[6] !== undefined || (unit !== undefined && !CURRENCY.test(unit)))) return null;
  let value = parseDecimal(written.digits)!;
  if (m[6] !== undefined) value = mul(value, rat(SCALES[m[6]]!));
  if (significantDigits(value) > DIGITS_MAX) return null;
  const minus = [m[1], /[-−–△▲]/.test(m[2]!) ? "-" : undefined, m[4] || undefined, m[8]].filter((s) => s !== undefined).length;
  if (minus > 1) return null;
  const n = decimalText(minus === 1 ? { p: -value.p, q: value.q } : value);
  const percent = m[7] === "%";
  return { n, form: percent ? "percent" : moneyLike(written.grouped, unit) ? "money" : "number", ...(unit === undefined ? {} : { unit }), places: m[6] === undefined ? placesOf(written.digits) : placesOf(n) };
}
const CURRENCY = new RegExp(`^(?:${CURRENCIES})$`, "iu");
/** One money, however it is written; the sign ¥ is the yuan's and the yen's. */
const COINS: ReadonlyArray<[RegExp, string]> = [[/^(?:元|圆|圓|块|塊|rmb|cny)$/, "yuan"], [/^(?:円|jpy)$/, "yen"], [/^(?:(?:us)?\$|usd)$/, "dollar"], [/^(?:€|eur)$/, "euro"], [/^(?:£|gbp)$/, "pound"], [/^(?:₩|원|krw)$/, "won"]];
/** Whether two units, as written, are one: 980円 beside ¥1,280. */
export function sameUnit(a: string, b: string): boolean {
  const [x, y] = [a, b].map((u) => folded(u).toLowerCase()).map((u) => COINS.find(([written]) => written.test(u))?.[1] ?? u) as [string, string];
  return x === y || [[x, y], [y, x]].some(([sign, coin]) => sign === "¥" && (coin === "yuan" || coin === "yen"));
}
const unitOf = (m: RegExpExecArray): string | undefined => (m[7] === "%" ? undefined : (m[3] ?? m[7]));
const moneyLike = (grouped: boolean, unit: string | undefined): boolean => grouped || (unit !== undefined && CURRENCY.test(unit));

// --- a day --------------------------------------------------------------------------------------------------------------------------

const MONTH_NAMES = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const monthOf = (name: string): number => (/^(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)$/i.test(name) ? MONTH_NAMES.indexOf(name.slice(0, 3).toLowerCase()) + 1 : 0);
/** A day as the reader writes a cell that holds one. */
const dayShown = (text: string): boolean => /^\d{4}-\d{2}-\d{2}(?:T|$)/.test(text);

/** What a cell says as a day. `twoWays`: `3/9/2026` is a day either way round. */
export interface Day {
  /** `YYYY-MM-DD`; null for a day without its year (「9月3日」), of which only the month is known. */
  day: string | null;
  month: number;
  /** It says a time too. */
  timed: boolean;
  twoWays: boolean;
}
export interface DayWays {
  /** `3/9/2026` is the 3rd of September. */
  dayFirst?: boolean;
  /** `26/09/03` is 2026-09-03: a table in Chinese or Japanese. */
  yearFirst?: boolean;
  /** `20260903` is a day: asked for as one. */
  digits?: boolean;
}

const WEEKDAY = /\s*\((?:周|週|星期)?[一二三四五六日天月火水木金土](?:曜日?)?\)|\s*(?:星期|周|週)[一二三四五六日天]|\s*[月火水木金土日]曜日?|^(?:mon|tues?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?|sun)(?:day)?\.?,?\s+/gi;
const CLOCK = /(?:T|\s+)(?:上午|下午|午前|午後)?\s*(\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*(?:[ap]m)?\s*(?:z|[+-]\d{2}:?\d{2})?$/i;

/** What texts said as days: a sheet of 200,000 rows has the same few hundred days in them, each asked about several times. */
const known = new Map<string, Day | null>();
/** What `cell` says as a day; null when it says none. */
export function dayOf(cell: SentCell, ways: DayWays = {}): Day | null {
  if (cell.text.length > 60) return null;
  const asked = `${ways.dayFirst === true}${ways.yearFirst === true}${ways.digits === true}${cell.text}`;
  let day = known.get(asked);
  if (day === undefined) {
    day = readDay(cell.text, ways);
    if (known.size >= 10_000) known.clear();
    known.set(asked, day);
  }
  return day;
}
function readDay(written: string, { dayFirst = false, yearFirst = false, digits = false }: DayWays): Day | null {
  let text = folded(written);
  if (text === "") return null;
  const clock = CLOCK.exec(text);
  if (clock !== null) text = text.slice(0, clock.index);
  text = text.replace(WEEKDAY, "").trim();
  const timed = clock !== null && [clock[1], clock[2], clock[3]].some((n) => Number(n ?? 0) !== 0);
  const of = (y: number, m: number, d: number, twoWays = false): Day | null => {
    const day = readDate(`${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`);
    return day === null ? null : { day, month: m, timed, twoWays };
  };
  let m = /^(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*[日号]?$/.exec(text);
  if (m) return of(Number(m[1]), Number(m[2]), Number(m[3]));
  m = /^(?:令和|r)\s*(\d{1,2}|元)\s*[年.]\s*(\d{1,2})\s*[月.]\s*(\d{1,2})\s*日?$/i.exec(text);
  if (m) return of(2018 + (m[1] === "元" ? 1 : Number(m[1])), Number(m[2]), Number(m[3]));
  if (digits && (m = /^((?:19|20)\d{2})(\d{2})(\d{2})$/.exec(text))) return of(Number(m[1]), Number(m[2]), Number(m[3]));
  m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4}|\d{2})$/.exec(text) ?? /^(\d{2})[/.-](\d{1,2})[/.-](\d{1,2})$/.exec(text);
  if (m) {
    const [a, b, c] = [Number(m[1]), Number(m[2]), Number(m[3])];
    if (m[3]!.length < 4 && (yearFirst || m[3]!.length === 1)) return of(2000 + a, b, c);
    const year = m[3]!.length === 4 ? c : c < 70 ? 2000 + c : 1900 + c;
    if (a > 12) return of(year, b, a);
    if (b > 12) return of(year, a, b);
    return dayFirst || text.includes(".") ? of(year, b, a, a !== b) : of(year, a, b, a !== b);
  }
  m = /^(\d{1,2})[\s-]*([a-z]{3,9})\.?,?[\s-]*(\d{4}|\d{2})$/i.exec(text);
  if (m) return of(m[3]!.length === 4 ? Number(m[3]) : 2000 + Number(m[3]), monthOf(m[2]!), Number(m[1]));
  m = /^([a-z]{3,9})\.?\s*(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})$/i.exec(text);
  if (m) return of(Number(m[3]), monthOf(m[1]!), Number(m[2]));
  // Without a year: only its month is told, and never a year added.
  m = /^(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?$/.exec(text) ?? /^(\d{1,2})[/-](\d{1,2})$/.exec(text);
  const [month, d] = m ? (Number(m[1]) > 12 || (dayFirst && !text.includes("月")) ? [Number(m[2]), Number(m[1])] : [Number(m[1]), Number(m[2])]) : ((m = /^([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?$/i.exec(text)) ? [monthOf(m[1]!), Number(m[2])] : [0, 0]);
  return month! >= 1 && month! <= 12 && d! >= 1 && d! <= 31 ? { day: null, month: month!, timed, twoWays: false } : null;
}

/** Whether days written `3/9/2026` have the day first, by those that can only be read one way; undefined when none says. */
export function dayFirstOf(cells: Iterable<SentCell>): boolean | undefined {
  let [days, months] = [0, 0];
  for (const cell of cells) {
    const m = /^(\d{1,2})[/.-](\d{1,2})[/.-](?:\d{4}|\d{2})(?!\d)/.exec(folded(cell.text));
    if (m === null) continue;
    if (Number(m[1]) > 12 && Number(m[2]) <= 12) days++;
    else if (Number(m[2]) > 12 && Number(m[1]) <= 12) months++;
  }
  return days + months === 0 ? undefined : days > months;
}

/** A name that is a month and nothing smaller: 「9月」, `2026-09`, `Sep 2026`. */
export const isMonthName = (text: string): boolean => /^(?:\d{4}\s*[-/.年]\s*)?\d{1,2}\s*(?:月(?:份|度|分)?)?$|^[a-z]{3,9}\.?(?:[\s,-]*\d{2,4})?$/i.test(folded(text)) && (/月|\d{4}\s*[-/.年]/.test(folded(text)) || monthOf(/^[a-z]+/i.exec(folded(text))?.[0] ?? "") > 0);

/** A cell's words as they stand in a column of words: a day with its time as people write it. */
export const wordsOfCell = (cell: SentCell): string => (/^\d{4}-\d{2}-\d{2}T\d/.test(cell.text) ? cell.text.replace("T", " ") : cell.text);
