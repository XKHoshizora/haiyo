import { SHEETS_MAX_ROWS } from "../reading/xlsx.ts";
import { DIGITS_MAX, decimalText, div, exactScale, excelDigits, HUNDRED, mul, neg, parseDecimal, rat, roundHalfAway, significantDigits, ZERO, type Rat } from "./decimal.ts";
import { MONTHS } from "./chart.ts";
import { folded, readDate } from "./table.ts";

export { folded, spaceless } from "./table.ts";

/**
 * The cells of a table somebody sent (docs/design/2026-12-24-own-chart.md): the reader's text of a workbook (reading/xlsx.ts, `raw`) or a
 * delimited text, taken apart into sheets, rows and cells; and what a cell says when it is asked for a number or a day, in the ways people
 * write them. Which table it is, and what is done with a cell that says neither, is sent.ts's.
 *
 * Nothing in the text is trusted to have a shape, and a row is taken apart only when it is looked at: a sheet of 200,000 rows costs its text
 * and not a million objects. Pure: no database, no clock, no I/O. Runs in the making worker. Erasable TypeScript only.
 */

/**
 * What a cell shows (`text`), and beside it `raw`: the number the file holds, where that is not what is shown ("" for a formula that gives an
 * empty text); `lost`: a formula saved without its value; `adds`: one that adds up, or averages, other rows of its own column.
 */
export type SentCell = { text: string; raw?: string; lost?: true; adds?: "sum" | "avg" };
/** `at`: the row's number in the file, from 1. */
export type SentRow = { at: number; cells: SentCell[] };
/** The rows and the columns (from 0) a merge spans; its words stand in the first of each. */
type Merge = { top: number; column: number; bottom: number; right: number };
/** `semicolons`: its fields are parted by `;`, the file of somebody whose decimals have a comma. */
export type Grid = { name: string; size: number; row(i: number): SentRow; merges: Merge[]; hidden: { rows: number; columns: number }; semicolons: boolean };

const EMPTY: SentCell = { text: "" };
/** Cell `c` of a row; one past its end is empty. */
export const cellAt = (row: SentRow, c: number): SentCell => row.cells[c] ?? EMPTY;
export const isEmpty = (cell: SentCell): boolean => cell.lost === undefined && cell.text.trim() === "";

/** A file somebody sent, as the service hands it to the worker (reading/page.ts `readTable`). `name`: without its extension, the name of a delimited text's one sheet. */
export type SentFile = { kind: "xlsx" | "text"; bytes: Uint8Array; name: string };

/** The sheets of `file`; null when its bytes are no text, "long" when a delimited one has more rows than the reader would read of a workbook. */
export function gridsOf(file: SentFile): Grid[] | "long" | null {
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
    const [mark, a, b, c, d] = line.split("\t");
    if (mark === "\\m") grid.merges.push({ top: Number(a), column: Number(b) - 1, bottom: Number(c), right: Number(d) - 1 });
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

function delimitedGrid(text: string, name: string): Grid[] | "long" {
  const lines = text.replace(/^\uFEFF/, "").split(/\r\n|\r|\n/);
  // (Excel's own first line, which names the sign and is no row.)
  const named = /^"?sep=(.)"?$/i.exec(lines[0] ?? "")?.[1];
  const skipped = named === undefined ? 0 : 1;
  const body = skipped === 0 ? lines : lines.slice(1);
  const delimiter = named ?? delimiterOf(body);
  const records = recordsOf(body, delimiter);
  if (records.length > SHEETS_MAX_ROWS) return "long";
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

/**
 * What a cell says as a number. `n`: plain digits, at most 15 that count (of a percent, the number of percent); `unit`: its unit or currency, as
 * written; `places`: how many decimals the cell shows; `letter`: the `k`, `w` or `M` behind it, where no currency says that it counts thousands,
 * and `mark`: the CR or DR behind it, of which its column says what they mean (`settledIn`); `turned`: `n` is not what the cell shows.
 */
export type Amount = { n: string; form: "number" | "money" | "percent"; unit?: string; places: number; letter?: string; mark?: string; turned?: true };
export const isAmount = (a: Amount | "empty" | null | undefined): a is Amount => a !== null && a !== undefined && a !== "empty";

const CURRENCIES = String.raw`(?:us|hk|nt|au|ca|sg|[acs])?\$|[€£¥₩₹₽฿₫₱]|rmb|cny|usd|eur|gbp|jpy|hkd|twd|krw|sgd|aud|cad|chf|元|円|圓|圆|块|塊|원`;
const SCALES: Readonly<Record<string, bigint>> = { 千: 1_000n, 万: 10_000n, 萬: 10_000n, 百万: 1_000_000n, 百萬: 1_000_000n, 千万: 10_000_000n, 千萬: 10_000_000n, 亿: 100_000_000n, 億: 100_000_000n, k: 1_000n, thousand: 1_000n, w: 10_000n, m: 1_000_000n, mn: 1_000_000n, million: 1_000_000n, b: 1_000_000_000n, bn: 1_000_000_000n, billion: 1_000_000_000n };
/** (千米, 千克 and 千瓦 are units, and no thousand of one.) */
const MANY = "百万|百萬|千万|千萬|千(?![米克瓦卡])|万|萬|亿|億";
const LETTERS = "(?:thousand|million|billion|mn|bn|[kwmb])(?![a-z/])";
/** A character a unit may have. */
const WORDY = String.raw`[^\d\s.,%()'"\[\]\\+*/=<>:;|\-−–△▲]`;
const AMOUNT = new RegExp(String.raw`^(\()?([-−–△▲+]?)(${CURRENCIES})?([-−]?)(\d[\d.,'’ ]*|\.\d+)(${MANY}|${LETTERS})?(%|/?(?:${CURRENCIES}|${WORDY})(?:${WORDY}|/){0,7})?(-)?(\))?$`, "iu");
const CURRENCY = new RegExp(`^(?:${CURRENCIES})(?:/|$)`, "iu");
/** What stands for no number: a dash, 「无」, N/A. */
const NOTHING = /^(?:[-−–—―ー/\\]+|n\/?a|nil|none|null|nan|无|無|なし|空)$/i;
/** What a spreadsheet shows in the place of a value it could not work out. */
const FAULT = /^#(?:DIV\/0!|N\/A|NAME\?|NULL!|NUM!|REF!|VALUE!|SPILL!|CALC!|GETTING_DATA|#+)$/i;

const COINS: ReadonlyArray<[RegExp, string]> = [[/^(?:元|圆|圓|块|塊|rmb|cny|人民币)$/, "yuan"], [/^(?:円|jpy|日元)$/, "yen"], [/^(?:(?:us)?\$|usd|美元)$/, "dollar"], [/^(?:€|eur|欧元)$/, "euro"], [/^(?:£|gbp)$/, "pound"], [/^(?:₩|원|krw)$/, "won"], [/^(?:hk\$|hkd|港元|港币)$/, "hkd"]];
/** Measures of one kind, each as many of the smallest as it is: 500 m under km is 0.5. */
const MEASURES: ReadonlyArray<ReadonlyArray<readonly [number, string]>> = [
  [[1, "mm 毫米"], [10, "cm 厘米 公分"], [1e3, "m 米"], [1e6, "km 公里 千米"]],
  [[1, "mg 毫克"], [1e3, "g 克"], [5e5, "斤"], [1e6, "kg 公斤 千克"], [1e9, "t 吨 噸"]],
  [[1, "ml 毫升"], [1e3, "l 升"]],
  [[1, "min minute 分钟 分鐘"], [60, "h hr hour 小时 小時 時間"]],
  [[1, "w 瓦"], [1e3, "kw 千瓦"]],
];
/** What else counts the number it stands behind. */
const COUNTING = "件 个 個 份 人 位 名 箱 瓶 台 辆 册 次 只 套 包 盒 袋 张 枚 本 条 支 双 股 户 间 页 点 分 天 日 年 周 个月 步 杯 桶 卷 根 把 块钱 度 千卡 大卡 回 冊 個月 週 歳 岁 本 枚 pc piece unit ea box pack bag bottle day night week month year step item mile mi ft in lb oz kwh kb mb gb kcal cal point pt person people";
/** What a unit is one of, and how much of it it is. `known`: it is a unit, and not just any word (「2000左右」). */
export type Kind = { kind: string; by: bigint; known: boolean };
const KINDS = new Map<string, Kind>([
  ...COUNTING.split(" ").map((w): [string, Kind] => [w, { kind: w, by: 1n, known: true }]),
  ...MEASURES.flatMap((units, i) => units.flatMap(([by, words]) => words.split(" ").map((w): [string, Kind] => [w, { kind: `measure ${i}`, by: BigInt(by), known: true }]))),
]);
function kindOf(unit: string): Kind {
  const u = unit.normalize("NFKC").trim().toLowerCase();
  const coin = COINS.find(([written]) => written.test(u))?.[1];
  return KINDS.get(u) ?? KINDS.get(u.replace(/(?:(?<=x)es|(?<=[a-z]{2})s)$/, "")) ?? { kind: coin ?? u, by: 1n, known: coin !== undefined || CURRENCY.test(u) };
}
/** What tells the units of a column apart: one money is one, however it is written. The sign ¥ is of the one that is named beside it, the yuan or the yen; where both are, of neither. */
export function unitsApart(units: Iterable<string>): (unit: string) => Kind {
  const there = new Set([...units].map((u) => kindOf(u).kind));
  const [named, another] = ["yuan", "yen"].filter((c) => there.has(c));
  return (unit) => {
    const own = kindOf(unit);
    return own.kind === "¥" && named !== undefined && another === undefined ? { ...own, kind: named } : own;
  };
}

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

const parted = (text: string): RegExpExecArray | null => (text.length > 60 ? null : AMOUNT.exec(folded(text).replace(/\s+(?=[^\d\s])|(?<=[^\d\s])\s+/g, "")));

/** The numbers among `cells` that have a `,` or a `.` in them: which cell, its digits, and which of the two begins its decimals (null: it may be either). */
function* marked(cells: Iterable<SentCell>): Generator<{ i: number; digits: string; mark: "," | "." | null }> {
  let i = -1;
  for (const cell of cells) {
    i++;
    if (cell.raw !== undefined || !/[.,．，]/.test(cell.text)) continue;
    const digits = parted(cell.text)?.[5]?.trim();
    // (A day written 01.09.2026 has points too, and is no number.)
    if (digits !== undefined && /[.,]/.test(digits) && plain(digits, ".") !== null) yield { i, digits, mark: decimalMark(digits) };
  }
}
/** Whether what these cells show is written with a decimal comma, by the cells that say so; undefined when none does. (A comma before three digits, in every cell that has one, marks thousands.) */
export function commaDecimals(cells: Iterable<SentCell>): boolean | undefined {
  let [commas, points, thousands] = [0, 0, 0];
  for (const { digits, mark } of marked(cells)) {
    if (mark === ",") commas++;
    else if (mark === ".") points++;
    else if (digits.includes(",")) thousands++;
  }
  return commas + points > 0 ? commas > points : thousands > 0 ? false : undefined;
}
/** The place of a number that may be read in two ways (`2.125`), where none of `cells` says in which; -1 where one does, or there is none. */
export function undecided(cells: Iterable<SentCell>): number {
  let first = -1;
  for (const { i, mark } of marked(cells)) {
    if (mark !== null) return -1;
    if (first < 0) first = i;
  }
  return first;
}

const placesOf = (n: string): number => (n.split(".")[1] ?? "").length;
/** A number the file holds as Excel shows it: its 15 digits, no exponent. */
const digitsOf = (raw: string): Rat | null => {
  const n = Number(raw);
  // (What is left of a zero that a double worked out is a zero.)
  return raw.trim() === "" || !Number.isFinite(n) || Math.abs(n) >= 1e21 ? null : Math.abs(n) < 1e-15 ? ZERO : excelDigits(n);
};
const tens = (k: number): Rat => rat(10n ** BigInt(k));
/** How many places below the number `held` what is shown of it stands: 12,345,000 shown as 1234.5 is four; none where it shows the number itself, or no part of it. `most`: how many it is in its column, which what is shown as 0 does not say. */
function placesBelow(held: Rat, digits: string, most: number): number {
  const [size, shown, places] = [held.p < 0n ? neg(held) : held, parseDecimal(digits)!, placesOf(digits)];
  const stands = (k: number): boolean => {
    const r = roundHalfAway(div(size, tens(k)), places);
    return r.p === shown.p && r.q === shown.q;
  };
  return most > 0 && stands(most) ? most : stands(0) || shown.p === 0n ? 0 : (Array.from({ length: 12 }, (_, k) => k + 1).find(stands) ?? 0);
}
/** How many places below its numbers a column shows them, by the most of its first ones. Where they all show 0 and are more (150 in thousands), what its title counts in (`by`) says it. */
export function shownBelow(cells: readonly SentCell[], by = 1n): number {
  const count = new Map<number, number>();
  let less = false;
  for (const cell of cells.slice(0, 2_000)) {
    const m = cell.raw === undefined ? null : parted(cell.text);
    const [held, written] = m === null || m[6] !== undefined || m[7] === "%" ? [null, null] : [digitsOf(cell.raw!), plain(m[5]!, ".")];
    if (held === null || written === null || held.p === 0n) continue;
    if (/^[0.]+$/.test(written.digits)) {
      less ||= roundHalfAway(held, placesOf(written.digits)).p !== 0n;
      continue;
    }
    const k = placesBelow(held, written.digits, 0);
    count.set(k, (count.get(k) ?? 0) + 1);
  }
  return [...count].sort((a, b) => b[1] - a[1])[0]?.[0] ?? (less ? String(by).length - 1 : 0);
}

/** How a column's cells are read. `comma`: its decimals begin with a comma. `asked`: it is asked for as numbers, so a unit is a unit (「45 件」) and 「1.2万」 is 12000; in any other 「3班」 is a name. `below`: `shownBelow`. `by`: how many its title counts in (`countedIn`). */
export type Ways = { comma?: boolean; asked?: boolean; below?: number; by?: bigint };
/**
 * What `cell` says as a number, null when it says none, "empty" when it says nothing. The number the file holds is the number, a zero shown as a
 * dash or as nothing too; where it is shown in thousands and the cell does not say so, what is shown is, with all its digits. One that says itself
 * how much it is (「1.2万」, 「5000元」, `$12,000`) is that much of what the title counts in.
 */
export function amountOf(cell: SentCell, { comma = false, asked = false, below = 0, by = 1n }: Ways = {}): Amount | "empty" | null {
  const whole = folded(cell.text);
  const mark = /[\d)]\s*(cr|dr)\.?$/i.exec(whole)?.[1]!.toUpperCase();
  const text = mark === undefined ? whole : whole.replace(/\s*[a-z]+\.?$/i, "");
  if (cell.lost || cell.raw === "") return null;
  if (cell.raw === undefined && (text === "" || NOTHING.test(text))) return "empty";
  if (FAULT.test(text) || dayShown(text) || /^-?\d+:\d{2}/.test(text)) return null;
  const m = parted(text);
  const written = m === null ? null : plain(m[5]!, comma && cell.raw === undefined ? "," : ".");
  const percent = m === null ? /%\)?$/.test(text) : m[7] === "%";
  const scale = m?.[6]?.toLowerCase();
  // (The word for a money says more than the sign before it: $3 CAD.)
  const coin = [m?.[7], m?.[3]].find((u) => u !== undefined && CURRENCY.test(u));
  let unit = percent ? undefined : (coin ?? m?.[7]);
  const said = (value: Rat, places: number, letter?: string): Amount => ({ n: decimalText(value), form: percent ? "percent" : coin !== undefined || written?.grouped === true ? "money" : "number", ...(unit === undefined ? {} : { unit }), places, ...(letter === undefined ? {} : { letter }), ...(mark === undefined ? {} : { mark }) });
  if (cell.raw !== undefined) {
    const held = digitsOf(cell.raw);
    if (held === null) return null;
    // (12 shown as 12W is watts; 12,000 shown as 12K is 12,000 of whatever it is.)
    const watts = scale !== undefined && written?.digits === decimalText(held);
    if (scale !== undefined) unit = coin ?? (watts ? m![6] : undefined);
    if (scale !== undefined && !watts) return scaled(said(held, placesOf(decimalText(held))), 1n, by, false);
    const value = percent ? mul(held, HUNDRED) : written === null ? held : div(held, tens(placesBelow(held, written.digits, below)));
    return said(value, written === null || watts ? placesOf(decimalText(value)) : placesOf(written.digits));
  }
  if (m === null || written === null || (m[1] === undefined) !== (m[9] === undefined)) return null;
  if (!asked && (scale !== undefined || (unit !== undefined && coin === undefined))) return null;
  // (8折 and 3成 are parts of something, not eight of a unit.)
  if (/^[折成割‰]/.test(m[7] ?? "")) return null;
  // (What stands behind a money and is no unit we know may count it: $2 lakh.)
  if (m[3] !== undefined && m[7] !== undefined && /^[a-z]/i.test(m[7]) && !CURRENCY.test(m[7])) return null;
  const minus = [m[1], /[-−–△▲]/.test(m[2]!) ? "-" : undefined, m[4] || undefined, m[8]].filter((s) => s !== undefined).length;
  if (minus > 1) return null;
  const size = parseDecimal(written.digits)!;
  const amount = said(minus === 1 ? neg(size) : size, placesOf(written.digits), scale !== undefined && /[a-z]/.test(scale) && coin === undefined ? m[6] : undefined);
  return amount.letter !== undefined ? amount : scaled(amount, SCALES[scale ?? ""] ?? 1n, scale !== undefined || unit !== undefined ? by : 1n, by > 1n);
}
/** `amount` counted `times` over, in a column that counts by `by`; null for more digits than a workbook keeps. `told`: whether that it is not what the cell shows is to be known. */
export function scaled(amount: Amount, times: bigint, by: bigint, told = true): Amount | null {
  const value = mul(parseDecimal(amount.n)!, rat(times, by));
  return significantDigits(value) > DIGITS_MAX ? null : times === by ? amount : { ...amount, n: decimalText(value), places: placesOf(decimalText(value)), ...(told ? { turned: true as const } : {}) };
}
/**
 * A column's amounts with their letters and marks settled. `1.2k` beside a bare number, another letter or a money, or under a title in anything
 * but what the letter is a unit of (`head`), counts thousands; a column that has the same one everywhere has it as its unit (60W), and so has one
 * of metres. CR beside DR is money in beside money out, as a bank has them; beside amounts without one, as a card has them, it is money back.
 * `minus`: how the marks were read, undefined where they say nothing.
 */
export function settledIn<T>(amounts: ReadonlyArray<Amount | T>, isAmount: (a: Amount | T) => a is Amount, by = 1n, head: string | null = null): { amounts: Array<Amount | T | null>; minus?: "CR" | "DR" | "" } {
  const there = amounts.filter(isAmount);
  const letters = new Set(there.flatMap((a) => (a.letter === undefined ? [] : [a.letter === "m" ? "m" : a.letter.toUpperCase()])));
  const counted = head !== null ? [...letters].some((l) => kindOf(l).kind !== kindOf(head).kind) : letters.size > 1 || by > 1n || (!letters.has("m") && there.some((a) => a.letter === undefined));
  const marks = new Set(there.map((a) => a.mark));
  // (All marked alike say nothing: a balance. And where one is below zero already, its mark only says so.)
  const minus = marks.size < 2 || there.some((a) => a.mark !== undefined && a.n.startsWith("-")) ? undefined : marks.has("CR") ? (marks.has("DR") ? "DR" : "CR") : "";
  const settled = ({ letter, mark, ...rest }: Amount): Amount | null => {
    const amount = mark === undefined || mark !== minus ? rest : { ...rest, n: decimalText(neg(parseDecimal(rest.n)!)) };
    return letter === undefined ? amount : counted ? scaled(amount, SCALES[letter.toLowerCase()]!, by) : { ...amount, unit: `${letter}${rest.unit ?? ""}` };
  };
  return { ...(minus === undefined ? {} : { minus }), amounts: amounts.map((a) => (isAmount(a) && (a.letter ?? a.mark) !== undefined ? settled(a) : a)) };
}

/** What a title ends with where its numbers are counted in more than ones: 「（万元）」, 「/千円」, `($m)`, `(in thousands)`. */
const COUNTED = new RegExp(
  String.raw`(?:^|[(\[【/:,]|\bin\s+|(?=(?:${MANY})(?:${CURRENCIES})[)\]】]?$))\s*(?:in\s+)?((?:${CURRENCIES})\s*(k|mn?|bn?)|(k|mn?|bn?)\s*(?:${CURRENCIES})|(?:${CURRENCIES})?\s*(${MANY}|thousands?|millions?|billions?|'?000s?)\s*(?:of\s+)?(?:${CURRENCIES}|美元|日元|港元|港币|欧元|人民币|[人件个個份户吨股台辆册次只套克米瓦卡])?)\s*[)\]】]?$`,
  "iu",
);
/** What `text`, a title or the words under or above it, says its numbers are counted in: its unit as written, and how many each is; null for a title that says nothing of it. `alone`: it is a unit and nothing else (「（元）」, `kg`). */
export function countedIn(text: string, alone = false): { unit: string; by: bigint } | null {
  const bare = alone ? folded(text).replace(/^\((.*)\)$/, "$1").replace(/^(?:(?:金额|金額)?(?:单位|單位|単位)|units?)\s*:?\s*/i, "").trim() : folded(text);
  const m = COUNTED.exec(bare);
  const many = (m?.[2] ?? m?.[3] ?? m?.[4])?.toLowerCase();
  if (many !== undefined) return { unit: alone ? bare : m![1]!.trim(), by: many.includes("000") ? 1_000n : (SCALES[many] ?? SCALES[many.replace(/s$/, "")])! };
  return alone && bare !== "" && bare.length <= 6 && !/[\d、,;和及]/.test(bare) ? { unit: bare, by: 1n } : null;
}
/** A line above a table that says what its money is counted in: 「单位：万元」. */
export const countsAll = (text: string): boolean => /^\(?(?:(?:金额|金額)?(?:单位|單位|単位)|units?)\s*:|^\(?in\s+(?:thousands|millions|billions)/i.test(folded(text));
/** The unit a title names, in brackets at its end or as its last word (`Distance (km)`, `Amount USD`, 「折扣%」), and that of what it counts in (`counted`: 件 of 「万件」); null for none that is one. */
export function unitIn(title: string, counted?: string): string | null {
  const text = folded(title);
  const words = counted !== undefined ? [folded(counted).replace(new RegExp(`${MANY}|'?000s?|(?:thousand|million|billion)s?(?:\\s+of)?`, "iu"), "").replace(/(?<=[^a-z])(?:k|mn?|bn?)$|^(?:k|mn?|bn?)(?=[^a-z])/i, "")] : [/[([【]([^()[\]【】]+)[)\]】]$/, /(?:^|[\s/_])([a-z]{2,}|[^\s\w/]+)$/i, /([$%€£¥])$/].flatMap((p) => p.exec(text)?.[1] ?? []);
  return words.map((w) => w.trim()).find((w) => w === "%" || kindOf(w).known) ?? null;
}

/** Whether a title counts its numbers for each of something, in brackets: 「（円/L）」, `(km/h)`. (`(USD/EUR)` is one or the other.) */
export function isRate(title: string): boolean {
  const written = /[([【〔]([^()[\]【】〔〕\s/]{1,8}(?:\/[^()[\]【】〔〕\s/]{1,8})+)[)\]】〕]/.exec(title.normalize("NFKC"))?.[1];
  const [of, ...per] = (written?.split("/") ?? []).map((unit) => ({ unit, ...kindOf(unit) }));
  const isCoin = (kind: string): boolean => COINS.some(([, coin]) => coin === kind) || CURRENCY.test(kind);
  return of !== undefined && of.known && per.every((p) => p.kind !== of.kind && !(isCoin(p.kind) && isCoin(of.kind)) && (p.known || /^(?:s|sec|秒|ha|dl|m[23]|坪|亩|\d+\S*)$/i.test(p.unit)));
}
/** A number among words, with its thousands marks and what multiplies it: 「目标每月 1.5 万」, `limit $1,500`, `.75`. */
const AMONG = new RegExp(String.raw`(?<![\d.])(?:\d{1,3}([ ,.'’])\d{3}(?:\1\d{3})*(?!\d)(?:[.,]\d+)?|\d+(?:[.,]\d+)*|\.\d+)(?=\s{0,3}(?:(${MANY}|${LETTERS})|(%))?)`, "giu");
const unsigned = (n: Rat): string => decimalText(n).replace("-", "");
/** Every number that may be meant in `text`, words with numbers among them, as plain digits: each run of digits, and each number in every way its marks can be read. */
export function numbersAmong(text: string): Set<string> {
  const out = new Set<string>();
  const put = (n: Rat | null): void => void (n !== null && out.add(unsigned(n)));
  const plainly = folded(text);
  for (const digits of plainly.match(/\d{1,15}(?:\.\d{1,15})?/g) ?? []) put(parseDecimal(digits.replace(/^0+(?=\d)/, "")));
  for (const [written, , many, percent] of plainly.matchAll(AMONG)) {
    if (written.length > 40) continue;
    for (const mark of [",", "."] as const) {
      const value = parseDecimal(plain(written, mark)?.digits ?? "");
      put(value);
      if (value !== null && many !== undefined) put(mul(value, rat(SCALES[many.toLowerCase()] ?? 1n)));
      if (value !== null && percent !== undefined) put(div(value, HUNDRED));
    }
  }
  return out;
}
/** Every number a file holds, their signs aside, in each way its cells, its remarks and the names of its sheets may be read, and in each unit and by each count they may be told in; null when it is no table. */
export function numbersOf(file: SentFile): Set<string> | null {
  const grids = gridsOf(file);
  if (grids === null || grids === "long") return null;
  // (A cell with nothing in it is a zero to many.)
  const [out, seen] = [new Set(["0"]), new Set<string>()];
  const put = (n: Rat | null): void => void (n !== null && out.add(unsigned(n)));
  const among = (text: string): void => {
    for (const n of numbersAmong(text)) out.add(n);
  };
  // (An amount with its unit counts under a title in thousands as that many of them: which cell a title is over is not asked here.)
  const [told, counts] = [[] as Rat[], new Set<bigint>()];
  const look = (cell: SentCell): void => {
    const read = [false, true].map((comma) => amountOf(cell, { asked: true, comma })).filter(isAmount);
    for (const { n, form, letter, unit } of read) {
      const value = parseDecimal(n)!;
      put(value);
      if (form === "percent") put(div(value, HUNDRED));
      if (letter !== undefined) put(mul(value, rat(SCALES[letter.toLowerCase()] ?? 1n)));
      // (500 g is 0.5 in a column of kg.)
      const [own, of] = [kindOf(unit ?? letter ?? ""), /^measure (\d+)$/];
      for (const [by] of MEASURES[Number(of.exec(own.kind)?.[1] ?? -1)] ?? []) {
        const counted = div(mul(value, rat(own.by)), rat(BigInt(by)));
        if (exactScale(counted) !== null) put(counted);
      }
      if ((unit ?? letter) !== undefined) told.push(letter === undefined ? value : mul(value, rat(SCALES[letter.toLowerCase()] ?? 1n)));
    }
    // (「1.2万」 is 1.2 as well, under a title that counts so.)
    for (const mark of [",", "."] as const) put(parseDecimal(plain(parted(cell.text)?.[5] ?? "", mark)?.digits ?? ""));
    if (cell.raw !== undefined) put(digitsOf(cell.raw));
    // (「3-5」, a day, a remark: whatever numbers stand in it.)
    if (read.length > 0) return;
    among(cell.text);
    const by = countedIn(cell.text)?.by ?? countedIn(cell.text, true)?.by ?? 1n;
    if (by > 1n) counts.add(by);
  };
  for (const grid of grids) {
    among(grid.name);
    for (let i = 0; i < grid.size; i++) {
      for (const cell of grid.row(i).cells) {
        const as = `${cell.raw ?? ""}\n${cell.text}`;
        if (isEmpty(cell) || seen.has(as)) continue;
        seen.add(as);
        look(cell);
      }
    }
  }
  for (const by of counts) for (const value of told) put(div(value, rat(by)));
  return out;
}

// --- a day --------------------------------------------------------------------------------------------------------------------------

const monthOf = (name: string): number => (/^(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)$/i.test(name) ? MONTHS.findIndex((m) => m.toLowerCase() === name.slice(0, 3).toLowerCase()) + 1 : 0);
/** A day as the reader writes a cell that holds one. */
const dayShown = (text: string): boolean => /^\d{4}-\d{2}-\d{2}(?:T|$)/.test(text);

/**
 * What a cell says as a day: `YYYY-MM-DD`, or null for one without its year (「9月3日」), of which only the month and its `date` are known. `timed`: it
 * says a time too, `clock`; `twoWays`: `3/9/2026` is a day either way round.
 */
export type Day = { day: string | null; month: number; date: number; timed: boolean; clock: string; twoWays: boolean };
/** `dayFirst`: `3/9/2026` is the 3rd of September; `yearFirst`: `26/09/03` is 2026-09-03; `digits`: `20260903` is a day, asked for as one. */
export type DayWays = { dayFirst?: boolean; yearFirst?: boolean; digits?: boolean };

const WEEKDAY = /\s*\((?:周|週|星期)?[一二三四五六日天月火水木金土](?:曜日?)?\)|\s*(?:星期|周|週)[一二三四五六日天]|\s*[月火水木金土日]曜日?|^(?:mon|tues?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?|sun)(?:day)?\.?,?\s+/gi;
const CLOCK = /(?:T|\s+)(上午|下午|午前|午後)?\s*(\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*([ap]m)?\s*(?:z|[+-]\d{2}:?\d{2})?$/i;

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
  const [h, min, s] = [clock?.[2], clock?.[3], clock?.[4]].map((n) => Number(n ?? 0)) as [number, number, number];
  const half = /[下後p]/i.test(`${clock?.[1] ?? ""}${clock?.[5] ?? ""}`) ? 12 : 0;
  const at = [clock?.[1] || clock?.[5] ? (h % 12) + half : h, min, s].map((n) => String(n).padStart(2, "0")).join(":");
  const when = { timed: h + min + s > 0, clock: at };
  const of = (y: number, m: number, d: number, twoWays = false): Day | null => {
    const day = readDate(`${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`);
    return day === null ? null : { day, month: m, date: d, ...when, twoWays };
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
  const yearless = (month: number, d: number, twoWays = false): Day | null => (month >= 1 && month <= 12 && d >= 1 && d <= 31 ? { day: null, month, date: d, ...when, twoWays } : null);
  if ((m = /^(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?$/.exec(text))) return yearless(Number(m[1]), Number(m[2]));
  if ((m = /^([a-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?$/i.exec(text))) return yearless(monthOf(m[1]!), Number(m[2]));
  if ((m = /^(\d{1,2})[/-](\d{1,2})$/.exec(text)) === null) return null;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a > 12 || (dayFirst && b <= 12) ? yearless(b, a, a <= 12 && a !== b) : yearless(a, b, b <= 12 && a !== b);
}

/**
 * How days are written in `cells`, by those that can only be read one way: `14/09` has the day first. `26/09/03` has the year first where every one
 * begins with a number no month is, and those say fewer things than the last ones do (as many: `eastern`, a sheet in Chinese or Japanese).
 */
export function dayWaysOf(cells: Iterable<SentCell>, eastern: boolean): DayWays {
  let [days, months, short] = [0, 0, true];
  const [firsts, lasts] = [new Set<string>(), new Set<string>()];
  for (const cell of cells) {
    const m = /^(\d{1,2})[/.-](\d{1,2})(?:[/.-](\d{4}|\d{2}))?(?![\d/.-])/.exec(folded(cell.text));
    if (m === null) continue;
    const [a, b] = [Number(m[1]), Number(m[2])];
    if (a > 12 && b <= 12) days++;
    else if (b > 12 && a <= 12) months++;
    if (m[3]?.length !== 2 || a <= 12) short = false;
    else void (firsts.add(m[1]!), lasts.add(m[3]));
  }
  if (short && firsts.size > 0 && (firsts.size < lasts.size || (eastern && firsts.size === lasts.size))) return { yearFirst: true };
  return days + months === 0 ? {} : { dayFirst: days > months };
}

/** A year, a month, a day or an hour of it, as far as a cell or a word says it. */
export type Time = { year?: number; month?: number; date?: number; clock?: string };
/** A name that is a month and nothing smaller: 「9月」, `2026-09`, `Sep 2026`, `Sep-26`. */
export function monthSaid(text: string): Time | null {
  const s = folded(text);
  const named = /^([a-z]{3,9})\.?(?:[\s,]*(\d{4})|[\s-]*['-]\s*(\d{2}))?$/i.exec(s);
  const m = named === null ? /^(?:(\d{4})\s*[-/.年]\s*)?(\d{1,2})\s*(月(?:份|度|分)?)?$/.exec(s) : null;
  const month = named === null ? Number(m?.[2] ?? 0) : monthOf(named[1]!);
  const year = named === null ? m?.[1] : (named[2] ?? (named[3] && `20${named[3]}`));
  return month < 1 || month > 12 || (named === null && year === undefined && m![3] === undefined) ? null : { month, ...(year === undefined ? {} : { year: Number(year) }) };
}
export const isYear = (text: string): boolean => /^(?:19|20)\d{2}\s*(?:年|年度|年份)?$/.test(folded(text));
/** What `text` says of when it was; `day`: what it says as a day, as its column writes them. */
export const timeSaid = (text: string, day: Day | null): Time | null =>
  day !== null ? { month: day.month, date: day.date, ...(day.day === null ? {} : { year: Number(day.day.slice(0, 4)) }), ...(day.timed ? { clock: day.clock } : {}) } : (monthSaid(text) ?? (isYear(text) ? { year: Number(folded(text).slice(0, 4)) } : null));
export const isWords = (cell: SentCell): boolean => !isEmpty(cell) && cell.raw === undefined && amountOf(cell) === null && dayOf(cell) === null;
export const isDay = (cell: SentCell): boolean => !isEmpty(cell) && dayOf(cell, { digits: true }) !== null;
/** A cell's words as they stand in a column of words: a day with its time as people write it. */
export const wordsOfCell = (cell: SentCell): string => (/^\d{4}-\d{2}-\d{2}T\d/.test(cell.text) ? cell.text.replace("T", " ") : cell.text);
