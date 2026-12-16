/**
 * Exact decimal arithmetic for the tables an Agent makes (design 2026-12-16 §1, the second review's rule 2): every number a table holds
 * is a decimal written in plain digits, every calculation is done exactly on rationals of big integers — no binary floating point
 * anywhere between what the model wrote and what the file holds —, and a result is either an exact decimal of at most 15 significant
 * digits or refused. Only a division can make a result that has no exact decimal; it is rounded to the column's decimals (half to even;
 * such a result is never exactly halfway, so Excel's ROUND, which the formula then carries, gives the same).
 *
 * Runs in the making worker (worker.ts): erasable TypeScript only, no import.
 */

/** A rational number `p / q`, `q` > 0, in lowest terms. */
export interface Rat {
  p: bigint;
  q: bigint;
}

/** The most significant digits a number may have: what Excel keeps. */
export const DIGITS_MAX = 15;

/** A plain decimal as the model may write one: an optional minus, digits, an optional point with digits. Nothing else. */
export const PLAIN_DECIMAL = /^-?\d+(\.\d+)?$/;

const abs = (n: bigint): bigint => (n < 0n ? -n : n);
const gcd = (a: bigint, b: bigint): bigint => {
  a = abs(a);
  b = abs(b);
  while (b !== 0n) [a, b] = [b, a % b];
  return a;
};
const ten = (k: number): bigint => 10n ** BigInt(k);

export function rat(p: bigint, q: bigint = 1n): Rat {
  if (q === 0n) throw new RangeError("division by zero");
  if (q < 0n) [p, q] = [-p, -q];
  const g = gcd(p, q);
  return g > 1n ? { p: p / g, q: q / g } : { p, q };
}

/** A plain decimal (`PLAIN_DECIMAL`) exactly; null for anything else. */
export function parseDecimal(s: string): Rat | null {
  if (!PLAIN_DECIMAL.test(s)) return null;
  const negative = s.startsWith("-");
  const [whole, fraction = ""] = (negative ? s.slice(1) : s).split(".");
  const p = BigInt(`${whole}${fraction}`);
  return rat(negative ? -p : p, ten(fraction.length));
}

/** A double exactly as JavaScript writes it in its shortest form (`String(n)`, an exponent included): what it reads back as. */
export function shortestDecimal(n: number): Rat {
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(String(n));
  if (!m) throw new RangeError("not a finite number");
  const digits = BigInt(`${m[2]}${m[3] ?? ""}`);
  const exponent = Number(m[4] ?? 0) - (m[3] ?? "").length;
  const p = m[1] === "-" ? -digits : digits;
  return exponent >= 0 ? rat(p * ten(exponent), 1n) : rat(p, ten(-exponent));
}

/**
 * The largest a JSON number may be (in size) to be taken as written: below it, every number written with up to 15 significant digits
 * and up to 6 decimals comes back exactly as written, and one whose digits went beyond what a double holds would have needed more than
 * 16 significant digits to lose them unseen. A larger number is written as a string of digits, which is read exactly.
 */
export const JSON_NUMBER_MAX = 1e9;

/**
 * A JSON number exactly as the model wrote it, or null: JavaScript writes a number in its shortest exact form, so one of at most 15
 * significant digits comes back as written — within `JSON_NUMBER_MAX`, where a lost digit cannot hide.
 */
export function numberDecimal(n: number): Rat | null {
  if (!Number.isFinite(n) || Math.abs(n) >= JSON_NUMBER_MAX) return null;
  return shortestDecimal(n);
}

export const add = (a: Rat, b: Rat): Rat => rat(a.p * b.q + b.p * a.q, a.q * b.q);
export const sub = (a: Rat, b: Rat): Rat => rat(a.p * b.q - b.p * a.q, a.q * b.q);
export const mul = (a: Rat, b: Rat): Rat => rat(a.p * b.p, a.q * b.q);
export const div = (a: Rat, b: Rat): Rat => rat(a.p * b.q, a.q * b.p);
export const neg = (a: Rat): Rat => ({ p: -a.p, q: a.q });
export const isZero = (a: Rat): boolean => a.p === 0n;
export const equal = (a: Rat, b: Rat): boolean => a.p === b.p && a.q === b.q;
export const ZERO: Rat = { p: 0n, q: 1n };
export const HUNDRED: Rat = { p: 100n, q: 1n };

/** How many decimals `r` has exactly, or null when it has no exact decimal (its denominator has a factor other than 2 and 5). */
export function exactScale(r: Rat): number | null {
  let q = r.q;
  let twos = 0;
  let fives = 0;
  while (q % 2n === 0n) {
    q /= 2n;
    twos++;
  }
  while (q % 5n === 0n) {
    q /= 5n;
    fives++;
  }
  return q === 1n ? Math.max(twos, fives) : null;
}

/** `r` rounded to `decimals` places, half to even. */
export function roundHalfEven(r: Rat, decimals: number): Rat {
  const scaled = r.p * ten(decimals);
  let n = scaled / r.q;
  const rest = abs(scaled % r.q) * 2n;
  if (rest > r.q || (rest === r.q && abs(n) % 2n === 1n)) n += r.p < 0n ? -1n : 1n;
  return rat(n, ten(decimals));
}

/** `r` written in plain digits (it must have an exact decimal): `-12.5`, `0.15`, `13000000000000000`. */
export function decimalText(r: Rat): string {
  const scale = exactScale(r);
  if (scale === null) throw new RangeError("no exact decimal");
  const scaled = abs((r.p * ten(scale)) / r.q);
  const digits = scaled.toString().padStart(scale + 1, "0");
  const whole = digits.slice(0, digits.length - scale);
  const fraction = digits.slice(digits.length - scale).replace(/0+$/, "");
  return `${r.p < 0n ? "-" : ""}${whole}${fraction === "" ? "" : `.${fraction}`}`;
}

/** How many significant digits `r` has (it must have an exact decimal): 12000 has 2, 0.0150 has 2, 10000000000000.01 has 16. */
export function significantDigits(r: Rat): number {
  if (r.p === 0n) return 1;
  return decimalText(r).replace(/^-/, "").replace(".", "").replace(/^0+/, "").replace(/0+$/, "").length;
}

/** `r` as a JSON number: exact, since it has at most 15 significant digits (every number a table stores does). */
export const toNumber = (r: Rat): number => Number(decimalText(r));
