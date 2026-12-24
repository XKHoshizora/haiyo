import { decimalText, div, DIGITS_MAX, excelDigits, fixed, mul, rat, roundHalfAway, toNumber, type Rat } from "../making/decimal.ts";

/**
 * What a workbook's cell says, by its number format: what the sheet SHOWS, not what the file stores. Excel stores a typed 19.99 as
 * 19.989999999999998, 15% as 0.15 and 12,000.00 as 12000; a person who opens the file sees none of the three, and the person who asks an
 * Agent about it names what they see. So the reader (xlsx.ts) says a number through its cell's format, for a person and an Agent alike.
 *
 *  - At most 15 significant digits, as Excel shows (making/decimal.ts, whose rounding and digits the tables an Agent makes are shown with).
 *  - Decimals, thousands separators, percent, scaling by thousands, scientific, currency signs and the words around the number, as the
 *    format's code says. What only lays out a cell — the spaces that align (`_x`), what fills it (`*x`), colours — is no text. A negative
 *    number that a sheet marks by its colour alone is given its minus.
 *  - A day in ISO form, a time as hours, minutes and seconds, whatever order and words the format has. Elapsed time (`[h]:mm`), which
 *    goes on past a day, as its code writes it: 30:00.
 *  - A code this does not draw (a fraction, Chinese numerals, letters it does not know) leaves the number itself, in plain digits: never a
 *    guess at what it might mean. A section that shows nothing says nothing.
 *
 * Runs in the reading child and the making worker: erasable TypeScript only.
 */

/** Excel's own formats that show a day (with or without a time), and those that show only a time. */
const BUILT_IN_DATES = new Set([14, 15, 16, 17, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 50, 51, 52, 53, 54, 55, 56, 57, 58]);
const BUILT_IN_TIMES = new Set([18, 19, 20, 21, 45, 47]);
/**
 * Excel's other formats, for a file that names one without its code: numbers, and elapsed time (46). 5 to 8 and 41 to 44 are the currency and accounting ones, whose
 * sign follows the language of the Excel that opens the file (Excel writes their codes into the files it saves): here without a sign.
 * Not here: 0 (General) and 12 and 13 (fractions), which show the number itself.
 */
const BUILT_IN_CODES: Readonly<Record<number, string>> = {
  1: "0",
  2: "0.00",
  3: "#,##0",
  4: "#,##0.00",
  5: "#,##0;-#,##0",
  6: "#,##0;-#,##0",
  7: "#,##0.00;-#,##0.00",
  8: "#,##0.00;-#,##0.00",
  9: "0%",
  10: "0.00%",
  11: "0.00E+00",
  37: "#,##0;(#,##0)",
  38: "#,##0;(#,##0)",
  39: "#,##0.00;(#,##0.00)",
  40: "#,##0.00;(#,##0.00)",
  41: '#,##0;-#,##0;"-"',
  42: '#,##0;-#,##0;"-"',
  43: '#,##0.00;-#,##0.00;"-"',
  44: '#,##0.00;-#,##0.00;"-"',
  46: "[h]:mm:ss",
  48: "##0.0E+0",
};
/** The longest format code Excel takes. A longer one is no format of a real file, and its places would cost every cell. */
const CODE_MAX_CHARS = 255;

/** A digit's place (`0`: shown even when the number has no digit there), the point, the exponent's `E`, or the whole number as General shows it. */
type Item = string | { is: "whole" | "fraction" | "exponent"; must: boolean } | { is: "point" | "general" } | { is: "e"; plus: boolean };
/** One section of a code, taken apart: its texts and places in order. */
interface Pattern {
  items: Item[];
  /** How many places there are before the point and after it, and how many of them always show a digit. */
  whole: number;
  wholeLeast: number;
  decimals: number;
  decimalsLeast: number;
  exponentLeast: number;
  grouped: boolean;
  /** What the number is multiplied by before it is drawn: 100 for a `%`, a thousandth for each comma after the places. */
  scale: Rat | null;
  scientific: boolean;
  /** Its texts, without spaces: what the section says beside the digits. */
  words: string;
}
/** A piece of an elapsed time's code: a text; hours, minutes or seconds in at least `width` digits, `total` for the ones in brackets; decimals. */
type Span = string | { seconds: number; width: number; total: boolean } | { decimals: number };
interface Section {
  date: boolean;
  timeOnly: boolean;
  /** An elapsed time; null for any other section. */
  elapsed: Span[] | null;
  /** Its comparison (`[<100]`), when it has one. */
  when: ((n: number) => boolean) | null;
  /** Null for a day, and for what is not drawn here. */
  pattern: Pattern | null;
}
/** A cell's format: its sections; none for General. */
export type Style = readonly Section[];
export const GENERAL: Style = [];

// --- reading a code -----------------------------------------------------------------------------------------------------

/** A format code's sections (split at `;` outside quotes, escapes and brackets). */
function sections(code: string): string[] {
  const out: string[] = [];
  let current = "";
  for (let i = 0; i < code.length; i++) {
    const c = code[i]!;
    if (c === '"') {
      const close = code.indexOf('"', i + 1);
      const to = close < 0 ? code.length : close + 1;
      current += code.slice(i, to);
      i = to - 1;
    } else if (c === "\\") {
      current += code.slice(i, i + 2);
      i++;
    } else if (c === "[") {
      const close = code.indexOf("]", i + 1);
      const to = close < 0 ? code.length : close + 1;
      current += code.slice(i, to);
      i = to - 1;
    } else if (c === ";") {
      out.push(current);
      current = "";
    } else current += c;
  }
  out.push(current);
  return out;
}

/** Only the first two numeric sections can carry a comparison. Quoted and escaped brackets are literal text. */
function condition(section: string): Section["when"] {
  const match = /\[(<=|>=|<>|=|<|>)\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)\]/i.exec(section.replace(/"[^"]*"|\\./g, ""));
  if (!match) return null;
  const limit = Number(match[2]);
  switch (match[1]) {
    case "<":
      return (n) => n < limit;
    case ">":
      return (n) => n > limit;
    case "<=":
      return (n) => n <= limit;
    case ">=":
      return (n) => n >= limit;
    case "<>":
      return (n) => n !== limit;
    default:
      return (n) => n === limit;
  }
}

/** What of a section says day or time: quoted text, escapes, spaces that align, what fills, and brackets (but elapsed time) taken out. */
const dateLetters = (section: string): string =>
  section
    .replace(/"[^"]*"/g, "")
    .replace(/[\\_*!]./g, "")
    .replace(/\[(?![hms]+\])[^\]]*\]/gi, "");

/** A section's texts and places; null when it holds anything this does not draw. */
function pattern(section: string): Pattern | null {
  const items: Item[] = [];
  let part: "whole" | "fraction" | "exponent" = "whole";
  let general = false;
  let grouped = false;
  let hundreds = 0;
  let thousands = 0;
  // Commas since the last place: between two places before the point they group the digits, after the last place they divide by a thousand.
  let commas = 0;
  const say = (text: string) => {
    if (text !== "") items.push(text);
  };
  for (let i = 0; i < section.length; i++) {
    const c = section[i]!;
    if (c === '"') {
      const close = section.indexOf('"', i + 1);
      const to = close < 0 ? section.length : close;
      say(section.slice(i + 1, to));
      i = to;
    } else if (c === "\\" || c === "!") say(section[++i] ?? "");
    else if (c === "_" || c === "*") i++;
    else if (c === "[") {
      const close = section.indexOf("]", i + 1);
      const inner = section.slice(i + 1, close < 0 ? section.length : close);
      if (/^(?:db|nat)num/i.test(inner)) return null;
      // A currency and its language (`[$¥-804]`); a colour or a comparison says nothing in the cell.
      if (inner.startsWith("$")) say(inner.slice(1).split("-", 1)[0]!);
      i = close < 0 ? section.length : close;
    } else if (c === "0" || c === "#" || c === "?") {
      if (part === "whole" && commas > 0) grouped = true;
      else thousands += commas;
      commas = 0;
      items.push({ is: part, must: c === "0" });
    } else if (c === ",") {
      if (!items.some((it) => typeof it !== "string")) return null;
      commas++;
    } else if (c === ".") {
      if (part !== "whole") return null;
      thousands += commas;
      commas = 0;
      part = "fraction";
      items.push({ is: "point" });
    } else if (c === "%") {
      hundreds++;
      say(c);
    } else if ((c === "E" || c === "e") && /[+-]/.test(section[i + 1] ?? "")) {
      if (part === "exponent") return null;
      thousands += commas;
      commas = 0;
      part = "exponent";
      items.push({ is: "e", plus: section[++i] === "+" });
    } else if (c === "@" || /^general/i.test(section.slice(i, i + 7))) {
      if (general) return null;
      general = true;
      items.push({ is: "general" });
      if (c !== "@") i += 6;
    } else if (c === "/" || /[A-Za-z]/.test(c)) return null;
    else say(c);
  }
  thousands += commas;
  const places = (is: "whole" | "fraction" | "exponent") => items.flatMap((it) => (typeof it !== "string" && "must" in it && it.is === is ? [it.must] : []));
  const [whole, fraction, exponent] = [places("whole"), places("fraction"), places("exponent")];
  if (general && whole.length + fraction.length + exponent.length + hundreds + thousands > 0) return null;
  if (part === "exponent" && (whole.length === 0 || exponent.length === 0)) return null;
  return {
    items,
    whole: whole.length,
    wholeLeast: whole.includes(true) ? whole.length - whole.indexOf(true) : 0,
    decimals: fraction.length,
    decimalsLeast: fraction.lastIndexOf(true) + 1,
    exponentLeast: exponent.length,
    grouped,
    scale: hundreds + thousands === 0 ? null : rat(100n ** BigInt(hundreds), 1000n ** BigInt(thousands)),
    scientific: part === "exponent",
    words: items.filter((it) => typeof it === "string").join("").replace(/\s/g, ""),
  };
}

const UNIT_SECONDS: Readonly<Record<string, number>> = { h: 3600, m: 60, s: 1 };
/** An elapsed time's pieces; null when no unit stands in brackets, or it holds anything this does not draw (a day, 上午/下午). */
function elapsed(section: string): Span[] | null {
  const spans: Span[] = [];
  for (const [piece] of section.matchAll(/"[^"]*"?|[\\!_*][^]?|\[[^\]]*\]?|h+|m+|s+|\.0+|[^]/gi)) {
    const unit = /^\[?(h+|m+|s+)\]?$/i.exec(piece)?.[1];
    if (unit !== undefined) spans.push({ seconds: UNIT_SECONDS[unit[0]!.toLowerCase()]!, width: unit.length, total: piece.startsWith("[") });
    // (Excel's own limit: thousandths of a second.)
    else if (/^\.0{1,3}$/.test(piece)) spans.push({ decimals: piece.length - 1 });
    else if (piece.startsWith('"')) spans.push(piece.replace(/"/g, ""));
    else if (/^[\\!]/.test(piece)) spans.push(piece.slice(1));
    else if (/^[_*[]/.test(piece)) continue;
    else if (/^(?:[a-z]|\.0)/i.test(piece)) return null;
    else spans.push(piece);
  }
  return spans.some((s) => typeof s !== "string" && "total" in s && s.total) ? spans : null;
}

/** The style of a cell whose format is number `id`: the file's own code for it (`custom`), else Excel's. */
export function styleOf(id: number, custom: ReadonlyMap<number, string>): Style {
  const own = custom.get(id);
  if (own === undefined && (BUILT_IN_DATES.has(id) || BUILT_IN_TIMES.has(id))) return [{ date: true, timeOnly: BUILT_IN_TIMES.has(id), elapsed: null, when: null, pattern: null }];
  const code = own ?? BUILT_IN_CODES[id];
  if (code === undefined || code.length > CODE_MAX_CHARS) return GENERAL;
  return sections(code).map((section) => {
    const letters = dateLetters(section);
    const date = /[dmyhs]/i.test(letters);
    // (An `m` alone is a month, `mmm` too; beside an hour or a second, or in brackets, it is minutes.)
    return { date, timeOnly: date && !/[dy]/i.test(letters) && /[hs[]/i.test(letters), elapsed: date ? elapsed(section) : null, when: condition(section), pattern: date ? null : pattern(section) };
  });
}

/** Whether a section shows nothing, whatever its cell holds. */
const blank = (section: Section): boolean => section.pattern !== null && section.pattern.items.every((it) => typeof it === "string" && it.trim() === "");
/** Whether text shows as nothing under `s`: its fourth section, which is the texts', is blank. */
export const textBlank = (s: Style): boolean => s.length >= 4 && blank(s[3]!);
/** Whether everything shows as nothing under `s` (`;;;`). */
export const allBlank = (s: Style): boolean => s.length >= 3 && s.every(blank);

// --- saying a number ----------------------------------------------------------------------------------------------------

/** The section that draws `n`; undefined when none does (Excel fills such a cell with ####). The fourth belongs to text, never to a number. */
function sectionFor(s: Style, n: number): Section | undefined {
  const [first, second, third] = s;
  if (first?.when || second?.when) {
    // The comparisons in their order, then the numeric section that is left.
    if (first!.when ? first!.when(n) : n >= 0) return first;
    if (second && (second.when?.(n) ?? true)) return second;
    return third;
  }
  return n < 0 ? (second ?? first) : n === 0 ? (third ?? first) : first;
}
/** Whether only negative numbers come to `section`, where the negative `n` came: neither zero, nor the smallest number, nor `n` without its minus, nor the largest. */
const onlyNegative = (s: Style, section: Section, n: number): boolean => [0, Number.MIN_VALUE, -n, Number.MAX_VALUE].every((x) => sectionFor(s, x) !== section);

/** A whole number written out in the file, longer than what Excel keeps: a number a program wrote, not digits a double adds. */
const LONG_WHOLE = /^-?[1-9]\d{15,}$/;
const exactOf = (value: string, n: number): Rat => (LONG_WHOLE.test(value) ? rat(BigInt(value)) : excelDigits(n));

/**
 * A number as itself: at most 15 significant digits, in plain digits. An exponent, as Excel writes one, only from 1E+21 up and below 1E-9,
 * where Excel's General always has one: from 1E+11 on it has one too, but there the digits are what a person looks for.
 */
function general(value: string, n: number): string {
  if (LONG_WHOLE.test(value)) return value;
  const text = String(Number(n.toPrecision(DIGITS_MAX)));
  const m = /^(.+)e([+-])(\d+)$/.exec(text);
  if (m === null) return text;
  return m[2] === "-" && Number(m[3]) <= 9 ? decimalText(excelDigits(n)) : `${m[1]}E${m[2]}${m[3]!.padStart(2, "0")}`;
}

/** The power of ten of a positive number's first digit: 3 for 1234, -2 for 0.05. */
const powerOf = (r: Rat): number => Number(toNumber(r).toExponential(DIGITS_MAX - 1).split("e")[1]);
const shifted = (r: Rat, power: number): Rat => (power >= 0 ? div(r, rat(10n ** BigInt(power))) : mul(r, rat(10n ** BigInt(-power))));

/** `size`, not negative, drawn as `p` says; `zero` when its places show no digit but 0. */
function drawn(p: Pattern, value: string, size: Rat): { text: string; zero: boolean } {
  let r = p.scale === null ? size : mul(size, p.scale);
  let power = 0;
  if (p.scientific && r.p !== 0n) {
    // As many places before the point, so many the power moves by: `##0.0E+0` counts in thousands. Rounding can carry it one step up.
    power = Math.floor(powerOf(r) / p.whole) * p.whole;
    if (powerOf(roundHalfAway(shifted(r, power), p.decimals)) >= p.whole) power += p.whole;
    r = shifted(r, power);
  }
  let [whole = "", fraction = ""] = fixed(r, p.decimals, false).split(".");
  whole = (whole === "0" ? "" : whole).padStart(p.wholeLeast, "0");
  let kept = fraction.length;
  while (kept > p.decimalsLeast && fraction[kept - 1] === "0") kept--;
  fraction = fraction.slice(0, kept);
  const digits = Array.from(whole, (d, i) => (p.grouped && i < whole.length - 1 && (whole.length - 1 - i) % 3 === 0 ? `${d},` : d));
  // The digits stand in their places from the right; the first place takes all that are left.
  const head = Math.max(0, digits.length - p.whole + 1);
  const exponent = String(Math.abs(power)).padStart(p.exponentLeast, "0");
  let wholeAt = 0;
  let fractionAt = 0;
  let exponentSaid = false;
  let text = "";
  for (const it of p.items) {
    if (typeof it === "string") text += it;
    else if (it.is === "general") text += general(value.replace(/^-/, ""), toNumber(size));
    else if (it.is === "whole") {
      text += wholeAt === 0 ? digits.slice(0, head).join("") : (digits[digits.length - p.whole + wholeAt] ?? "");
      wholeAt++;
    } else if (it.is === "point") {
      if (p.whole === 0) text += digits.join("");
      if (fraction !== "") text += ".";
    } else if (it.is === "fraction") text += fraction[fractionAt++] ?? "";
    else if (it.is === "e") text += power < 0 ? "E-" : it.plus ? "E+" : "E";
    else if (!exponentSaid) {
      text += exponent;
      exponentSaid = true;
    }
  }
  const counted = p.whole + p.decimals > 0;
  return { text: text.trim(), zero: counted && !/[1-9]/.test(whole + fraction) };
}

/** The last day Excel can show, as its serial. */
const SERIAL_MAX = 2_958_465;
/** So many `days`, not negative, as an elapsed time: rounded to the second (or the decimals of one that it shows), the smaller units then dropped. */
function elapsedShown(spans: readonly Span[], days: number): string {
  const per = 10 ** Math.max(0, ...spans.map((s) => (typeof s !== "string" && "decimals" in s ? s.decimals : 0)));
  const ticks = Math.round(Number((days * 86_400 * per).toPrecision(DIGITS_MAX)));
  const seconds = Math.floor(ticks / per);
  return spans
    .map((s) => {
      if (typeof s === "string") return s;
      if ("decimals" in s) return `.${String(ticks % per).padStart(s.decimals, "0")}`;
      const whole = Math.floor(seconds / s.seconds);
      return String(s.total ? whole : whole % (s.seconds === 3600 ? 24 : 60)).padStart(s.width, "0");
    })
    .join("")
    .trim();
}

const DAY_MS = 86_400_000;
/** An Excel serial date in ISO form (a date; a date and time; or a time only), or null when it is none. */
function isoDate(serial: number, date1904: boolean, timeOnly: boolean): string | null {
  if (!(serial >= 0) || serial > SERIAL_MAX) return null;
  // The 1900 system counts a 29 February 1900 that never was: a serial before 1 March 1900 is one day later than it says.
  const days = !date1904 && serial < 61 ? serial + 1 : serial;
  const at = new Date((date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30)) + Math.round((days * DAY_MS) / 1000) * 1000).toISOString();
  if (timeOnly) return at.slice(11, 19);
  return Number.isInteger(serial) ? at.slice(0, 10) : `${at.slice(0, 10)}T${at.slice(11, 19)}`;
}

/** The number a cell stores (`value`, as the file writes it) as its style shows it; what is no number, as it is. */
export function numberShown(s: Style, value: string, date1904: boolean): string {
  if (value === "") return "";
  const n = Number(value);
  if (!Number.isFinite(n)) return value;
  const section = sectionFor(s, n);
  if (section === undefined) return general(value, n);
  if (section.elapsed !== null && Math.abs(n) <= SERIAL_MAX) {
    const text = elapsedShown(section.elapsed, Math.abs(n));
    // (Excel shows a deficit only in the 1904 system, and #### in the other: it is said in both.)
    return n < 0 && /[1-9]/.test(text) && !/[-(]/.test(text) ? `-${text}` : text;
  }
  if (section.date) return isoDate(n, date1904, section.timeOnly) ?? general(value, n);
  const p = section.pattern;
  if (p === null) return general(value, n);
  const exact = exactOf(value, n);
  const { text, zero } = drawn(p, value, n < 0 ? { p: -exact.p, q: exact.q } : exact);
  if (n >= 0 || zero || text === "") return text;
  // The section of the negative numbers marks them itself (a minus, brackets, △), or by its colour alone, which a text does not have: then
  // it says nothing that the section of the positive ones does not, and the minus is ours. In any other section Excel writes the minus, in
  // front.
  const positive = sectionFor(s, -n)?.pattern?.words ?? "";
  const marked = onlyNegative(s, section, n) && Array.from(p.words).some((c) => !positive.includes(c));
  return marked ? text : `-${text}`;
}
