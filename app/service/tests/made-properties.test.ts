import { describe, expect, it } from "vitest";
import { Emitter } from "../src/attachments/reading/scan.ts";
import { readXlsx } from "../src/attachments/reading/xlsx.ts";
import { inflated, readZip } from "../src/attachments/reading/zip.ts";
import { makeFile } from "../src/attachments/making/run.ts";
import { checkTable, dateSerial, isoOfSerial, previewOf } from "../src/attachments/making/table.ts";
import type { MakeQuestion, MakeReply } from "../src/attachments/making/worker.ts";
import { workbookOf, writeXlsx, xlsxParts, zipOf } from "../src/attachments/making/xlsx.ts";

/**
 * Property tests of the files an Agent makes (the third review: stop finding them one at a time). Random tables, workbooks and dates,
 * each held to a reference written here, separately from the code under test. A fixed seed in CI (`PROPERTY_SEED`), a few hundred cases
 * (`PROPERTY_CASES`); run locally with `PROPERTY_CASES=3000` for a few thousand.
 */
const SEED = Number(process.env.PROPERTY_SEED ?? 20261216);
const CASES = Number(process.env.PROPERTY_CASES ?? 200);
/** Long enough for the cases asked for. */
const TIME = 30_000 + CASES * 60;

/** mulberry32: a small seeded generator, so that a failing case can be run again by its seed. */
function random(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1));
  const pick = <T>(xs: readonly T[]): T => xs[int(0, xs.length - 1)]!;
  return { next, int, pick };
}
type Random = ReturnType<typeof random>;

// --- an exact reference, written for these tests ---------------------------------------------------------------------------------

/** p/q in lowest terms, q > 0. */
type Q = [bigint, bigint];
const abs = (n: bigint) => (n < 0n ? -n : n);
const gcd = (a: bigint, b: bigint): bigint => (b === 0n ? abs(a) : gcd(b, a % b));
const q = (p: bigint, d: bigint = 1n): Q => {
  if (d < 0n) [p, d] = [-p, -d];
  const g = gcd(p, d) || 1n;
  return [p / g, d / g];
};
const ofText = (s: string): Q => {
  const neg = s.startsWith("-");
  const [w, f = ""] = (neg ? s.slice(1) : s).split(".");
  return q((neg ? -1n : 1n) * BigInt(w! + f), 10n ** BigInt(f.length));
};
const plus = (a: Q, b: Q) => q(a[0] * b[1] + b[0] * a[1], a[1] * b[1]);
const minus = (a: Q, b: Q) => q(a[0] * b[1] - b[0] * a[1], a[1] * b[1]);
const times = (a: Q, b: Q) => q(a[0] * b[0], a[1] * b[1]);
const over = (a: Q, b: Q) => q(a[0] * b[1], a[1] * b[0]);
/** Half to even at `d` places. */
const evenAt = (a: Q, d: number): Q => {
  const s = a[0] * 10n ** BigInt(d);
  let n = s / a[1];
  const r2 = abs(s % a[1]) * 2n;
  if (r2 > a[1] || (r2 === a[1] && abs(n) % 2n === 1n)) n += a[0] < 0n ? -1n : 1n;
  return q(n, 10n ** BigInt(d));
};
/** Half away from zero at `d` places (Excel's ROUND, and how its formats show a number). */
const awayAt = (a: Q, d: number): Q => {
  const s = a[0] * 10n ** BigInt(d);
  let n = s / a[1];
  if (abs(s % a[1]) * 2n >= a[1]) n += a[0] < 0n ? -1n : 1n;
  return q(n, 10n ** BigInt(d));
};
const terminating = (a: Q) => {
  let d = a[1];
  while (d % 2n === 0n) d /= 2n;
  while (d % 5n === 0n) d /= 5n;
  return d === 1n;
};
const text = (a: Q): string => {
  let scale = 0;
  while ((a[0] * 10n ** BigInt(scale)) % a[1] !== 0n) scale++;
  const n = abs((a[0] * 10n ** BigInt(scale)) / a[1]).toString().padStart(scale + 1, "0");
  const w = n.slice(0, n.length - scale);
  const f = n.slice(n.length - scale).replace(/0+$/, "");
  return `${a[0] < 0n ? "-" : ""}${w}${f ? `.${f}` : ""}`;
};
const scaleOf = (a: Q) => (text(a).split(".")[1] ?? "").length;
const sigDigits = (a: Q) => (a[0] === 0n ? 1 : text(a).replace(/^-/, "").replace(".", "").replace(/^0+/, "").replace(/0+$/, "").length);
/** As a format of `d` places shows it: half away from zero, thousands grouped for money, `%` for a percent (given as its percent). */
const shown = (a: Q, d: number, kind: "money" | "number" | "percent"): string => {
  const r = awayAt(a, d);
  const t = text(r);
  const neg = t.startsWith("-");
  let [w = "", f = ""] = (neg ? t.slice(1) : t).split(".");
  if (kind === "money") w = w.replace(/\B(?=(\d{3})+$)/g, ",");
  const body = `${w}${d > 0 ? `.${f.padEnd(d, "0")}` : ""}`;
  return `${neg && /[1-9]/.test(body) ? "-" : ""}${body}${kind === "percent" ? "%" : ""}`;
};
/** A number as JavaScript writes it (an exponent included), exactly. */
const ofShortest = (s: string): Q => {
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(s)!;
  const digits = BigInt(`${m[2]}${m[3] ?? ""}`) * (m[1] === "-" ? -1n : 1n);
  const e = Number(m[4] ?? 0) - (m[3] ?? "").length;
  return e >= 0 ? q(digits * 10n ** BigInt(e)) : q(digits, 10n ** BigInt(-e));
};
/** Excel's view of a double: its 15 significant digits. */
const excelQ = (x: number): Q => (x === 0 ? [0n, 1n] : ofShortest(String(Number(x.toPrecision(15)))));

// --- random tables -----------------------------------------------------------------------------------------------------------------

type Kind = "number" | "money" | "percent";
/** A random decimal as the model writes it: small, large, negative, many decimals; plain text or (when safe to) a JSON number. */
function decimal(r: Random): { value: string | number; exact: Q } {
  const size = r.pick([0, 1, 1, 2, 3, 4, 6, 9, 12, 14]);
  const places = r.pick([0, 0, 0, 1, 2, 2, 3, 6]);
  const whole = size === 0 ? "0" : `${r.int(1, 9)}${Array.from({ length: size - 1 }, () => r.int(0, 9)).join("")}`;
  const frac = Array.from({ length: places }, () => r.int(0, 9)).join("");
  let t = `${r.next() < 0.2 ? "-" : ""}${whole}${places > 0 ? `.${frac}` : ""}`;
  if (t === "-0" || /^-0(\.0*)?$/.test(t)) t = t.slice(1);
  const exact = ofText(t);
  // A JSON number only where it is safe to be one; sometimes a large one anyway, to be refused.
  const asNumber = Math.abs(Number(t)) < 1e9 && sigDigits(exact) <= 15 ? r.next() < 0.6 : r.next() < 0.05;
  return { value: asNumber ? Number(t) : t, exact };
}

interface Spec {
  kinds: [Kind, Kind];
  calc: { kind: Kind; op: "+" | "-" | "*" | "/"; decimals?: number };
  totals: boolean;
  rows: Array<[ReturnType<typeof decimal>, ReturnType<typeof decimal>]>;
}
function tableSpec(r: Random): Spec {
  const kinds: [Kind, Kind] = [r.pick(["number", "money", "percent"] as const), r.pick(["number", "money", "percent"] as const)];
  const calc = { kind: r.pick(["number", "money", "percent"] as const), op: r.pick(["+", "-", "*", "/"] as const), ...(r.next() < 0.5 ? { decimals: r.int(0, 4) } : {}) };
  const rows = Array.from({ length: r.int(1, 5) }, () => [decimal(r), decimal(r)] as [ReturnType<typeof decimal>, ReturnType<typeof decimal>]);
  return { kinds, calc, totals: r.next() < 0.7, rows };
}
const sheetsOf = (s: Spec) => [
  {
    name: "表",
    columns: [
      { title: "名", type: "text" },
      { title: "甲", type: s.kinds[0] },
      { title: "乙", type: s.kinds[1] },
      { title: "丙", type: s.calc.kind, calc: `[甲]${s.calc.op}[乙]`, ...(s.calc.decimals === undefined ? {} : { decimals: s.calc.decimals }), ...(s.totals ? { total: s.calc.kind === "percent" ? "avg" : "sum" } : {}) },
    ],
    rows: s.rows.map(([a, b], i) => [`第${i + 1}项`, a.value, b.value, null]),
  },
];

/**
 * What the table should come to, by the reference: each calc value and the total in the model's terms, as exact decimals; whether it
 * should be refused, and why — a JSON number too large to be sure of, more than 15 significant digits, a division by zero, or a value
 * Excel's own arithmetic would show differently.
 */
function expected(s: Spec): { refuse: string | null; values: Q[]; total: Q | null; decimals: number } {
  const d = s.calc.decimals ?? 2;
  const inFile = (k: Kind, x: Q) => (k === "percent" ? over(x, [100n, 1n]) : x);
  for (const [a, b] of s.rows)
    for (const v of [a, b]) {
      if (typeof v.value === "number" && Math.abs(v.value) >= 1e9) return { refuse: "json", values: [], total: null, decimals: d };
      if (sigDigits(v.exact) > 15) return { refuse: "digits", values: [], total: null, decimals: d };
    }
  const values: Q[] = [];
  const excel: number[] = [];
  for (const [a, b] of s.rows) {
    const x = inFile(s.kinds[0], a.exact);
    const y = inFile(s.kinds[1], b.exact);
    if (s.calc.op === "/" && y[0] === 0n) return { refuse: "zero", values: [], total: null, decimals: d };
    let v = s.calc.op === "+" ? plus(x, y) : s.calc.op === "-" ? minus(x, y) : s.calc.op === "*" ? times(x, y) : over(x, y);
    let own = s.calc.kind === "percent" ? times(v, [100n, 1n]) : v;
    if (s.calc.op === "/") own = evenAt(own, d);
    if (!terminating(own) || sigDigits(own) > 15) return { refuse: "digits", values: [], total: null, decimals: d };
    values.push(own);
    // Excel: doubles all the way.
    const xd = Number(text(x));
    const yd = Number(text(y));
    let e = s.calc.op === "+" ? xd + yd : s.calc.op === "-" ? xd - yd : s.calc.op === "*" ? xd * yd : xd / yd;
    if (s.calc.op === "/") e = Number(text(awayAt(excelQ(e), d + (s.calc.kind === "percent" ? 2 : 0))));
    excel.push(e);
    v = own;
  }
  let total: Q | null = null;
  let excelTotal = 0;
  if (s.totals) {
    const sum = values.reduce(plus, [0n, 1n] as Q);
    excelTotal = excel.reduce((a, b) => a + b, 0);
    if (s.calc.kind === "percent") {
      total = evenAt(over(sum, [BigInt(values.length), 1n]), d);
      excelTotal = Number(text(awayAt(excelQ(excelTotal / values.length), d + 2)));
    } else total = sum;
    if (sigDigits(total) > 15) return { refuse: "digits", values, total, decimals: d };
  }
  // How the column shows: its stated decimals, else as many as its values and total need (money: none, or at least two).
  const all = [...values, ...(total === null ? [] : [total])];
  const most = Math.min(10, Math.max(0, ...all.map(scaleOf)));
  const decimals = s.calc.decimals ?? (s.calc.kind === "money" && most > 0 ? Math.max(2, most) : most);
  const kind = s.calc.kind;
  const asShown = (x: number) => shown(kind === "percent" ? times(excelQ(x), [100n, 1n]) : excelQ(x), decimals, kind);
  for (const [i, v] of values.entries()) if (asShown(excel[i]!) !== shown(v, decimals, kind)) return { refuse: "excel", values, total, decimals };
  if (total !== null && asShown(excelTotal) !== shown(total, decimals, kind)) return { refuse: "excel", values, total, decimals };
  return { refuse: null, values, total, decimals };
}

// --- reading the file back, as Excel would recalculate it ------------------------------------------------------------------------

async function partsOf(bytes: Buffer): Promise<Map<string, string>> {
  const zip = readZip(bytes);
  const out = new Map<string, string>();
  for (const [name, entry] of zip.entries) {
    const chunks: Buffer[] = [];
    for await (const c of inflated(zip, entry)) chunks.push(c);
    out.set(name, Buffer.concat(chunks).toString("utf8"));
  }
  return out;
}
/** Each cell of the first sheet: its cached value and formula, by reference. */
function cellsOf(sheet: string): Map<string, { v: string; f?: string }> {
  const out = new Map<string, { v: string; f?: string }>();
  for (const m of sheet.matchAll(/<c r="([A-Z]+\d+)"[^>]*?(?:\/>|>([\s\S]*?)<\/c>)/g)) {
    const v = /<v>([^<]*)<\/v>/.exec(m[2] ?? "")?.[1] ?? "";
    const f = /<f>([^<]*)<\/f>/.exec(m[2] ?? "")?.[1];
    out.set(m[1]!, { v, ...(f === undefined ? {} : { f }) });
  }
  return out;
}
/** A formula of ours evaluated as Excel evaluates it, on doubles: + - * / ( ), ROUND, SUM and AVERAGE over a column. */
function excelFormula(f: string, cell: (ref: string) => number): number {
  let at = 0;
  const peek = () => f[at] ?? "";
  const expr = (): number => {
    let v = term();
    while (peek() === "+" || peek() === "-") v = f[at++] === "+" ? v + term() : v - term();
    return v;
  };
  const term = (): number => {
    let v = unary();
    while (peek() === "*" || peek() === "/") v = f[at++] === "*" ? v * unary() : v / unary();
    return v;
  };
  const unary = (): number => (peek() === "-" ? (at++, -unary()) : atom());
  const atom = (): number => {
    if (peek() === "(") {
      at++;
      const v = expr();
      at++;
      return v;
    }
    const fn = /^(ROUND|SUM|AVERAGE)\(/.exec(f.slice(at));
    if (fn) {
      at += fn[0].length;
      if (fn[1] === "ROUND") {
        const v = expr();
        at++; // ,
        const n = /^\d+/.exec(f.slice(at))![0];
        at += n.length + 1;
        return Number(text(awayAt(excelQ(v), Number(n))));
      }
      const range = /^([A-Z]+)(\d+):([A-Z]+)(\d+)\)/.exec(f.slice(at))!;
      at += range[0].length;
      const values: number[] = [];
      for (let row = Number(range[2]); row <= Number(range[4]); row++) values.push(cell(`${range[1]}${row}`));
      const sum = values.reduce((a, b) => a + b, 0);
      return fn[1] === "SUM" ? sum : sum / values.length;
    }
    const ref = /^[A-Z]+\d+/.exec(f.slice(at));
    if (ref) {
      at += ref[0].length;
      return cell(ref[0]);
    }
    const n = /^\d+(\.\d+)?/.exec(f.slice(at))![0];
    at += n.length;
    return Number(n);
  };
  return expr();
}

const answer = async (q: MakeQuestion): Promise<MakeReply> => (q.kind === "table" ? { kind: "table", names: {}, read: {} } : { kind: "document", pictures: [] });

describe(`numbers (seed ${SEED}, ${CASES} cases)`, () => {
  it("every random table either is refused for a reason the reference also finds, or shows exactly the reference's values — in the preview, in the cached values and after Excel's own recalculation", async () => {
    const r = random(SEED);
    let made = 0;
    const why: Record<string, number> = {};
    for (let n = 0; n < CASES; n++) {
      const s = tableSpec(r);
      const want = expected(s);
      why[want.refuse ?? "made"] = (why[want.refuse ?? "made"] ?? 0) + 1;
      const out = checkTable(sheetsOf(s));
      const context = `case ${n}: ${JSON.stringify({ spec: { ...s, rows: s.rows.map(([a, b]) => [a.value, b.value]) }, want: want.refuse })}`;
      if (want.refuse !== null) {
        expect(out.ok, context).toBe(false);
        continue;
      }
      expect(out.ok, `${context} ${out.ok ? "" : JSON.stringify(out.problems)}`).toBe(true);
      if (!out.ok) continue;
      made++;
      const table = out.checked.table;
      // Stored: the reference's exact values.
      expect(table.sheets[0]!.rows.map((row) => text(ofText(String(row[3])))), context).toEqual(want.values.map(text));
      if (want.total !== null) expect(text(ofText(String(table.sheets[0]!.totals!["丙"]))), context).toBe(text(want.total));
      // The preview: as the reference shows them.
      const kind = s.calc.kind;
      const preview = previewOf(table);
      expect(preview.rows.map((row) => row[3]), context).toEqual(want.values.slice(0, 5).map((v) => shown(v, want.decimals, kind)));
      // The file: its cached values are the reference's exact values (in the file's terms), and Excel's recalculation of its formulas
      // shows the same.
      const parts = await partsOf(writeXlsx(workbookOf(out.checked)));
      const cells = cellsOf(parts.get("xl/worksheets/sheet1.xml")!);
      const inFile = (x: Q) => (kind === "percent" ? over(x, [100n, 1n]) : x);
      const excel = new Map<string, number>();
      const valueOf = (ref: string): number => {
        if (excel.has(ref)) return excel.get(ref)!;
        const c = cells.get(ref)!;
        const v = c.f === undefined ? Number(c.v) : excelFormula(c.f, valueOf);
        excel.set(ref, v);
        return v;
      };
      want.values.forEach((v, i) => {
        const ref = `D${i + 2}`;
        expect(cells.get(ref)!.v, context).toBe(text(inFile(v)));
        const x = valueOf(ref);
        expect(shown(kind === "percent" ? times(excelQ(x), [100n, 1n]) : excelQ(x), want.decimals, kind), context).toBe(shown(v, want.decimals, kind));
      });
      if (want.total !== null) {
        const ref = `D${want.values.length + 2}`;
        expect(cells.get(ref)!.v, context).toBe(text(inFile(want.total)));
        const x = valueOf(ref);
        expect(shown(kind === "percent" ? times(excelQ(x), [100n, 1n]) : excelQ(x), want.decimals, kind), context).toBe(shown(want.total, want.decimals, kind));
      }
    }
    // (Many cases are made, and each reason to refuse is met: the property is not passing by refusing everything, or by never meeting
    // what it is to catch.)
    expect(made, JSON.stringify(why)).toBeGreaterThan(CASES / 3);
    if (CASES >= 200) for (const reason of ["json", "digits", "excel"]) expect(why[reason] ?? 0, JSON.stringify(why)).toBeGreaterThan(0);
  }, TIME);
});

// --- dates -------------------------------------------------------------------------------------------------------------------------

describe(`dates (seed ${SEED})`, () => {
  /** Days since 1899-12-30 by the calendar (the reference): Excel's serial from 1900-03-01 on. */
  const days = (iso: string) => Math.round((Date.parse(`${iso}T00:00:00Z`) - Date.UTC(1899, 11, 30)) / 86_400_000);
  const isoOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

  it("around 1900-02-28 and 03-01: Excel's serials, the day it invented refused, and a date before it refused with the reason", () => {
    expect([dateSerial("1900-03-01"), isoOfSerial(61)]).toEqual([61, "1900-03-01"]);
    const refused = checkTable([{ columns: [{ title: "日", type: "date" }], rows: [["1900-02-28"]] }]);
    expect(refused.ok).toBe(false);
    expect(!refused.ok && refused.problems[0]!.text).toMatch(/1900-03-01 以前的日子 Excel 数不准/);
    expect(checkTable([{ columns: [{ title: "日", type: "date" }], rows: [["1900-02-29"]] }]).ok).toBe(false);
    // 1900-03-01 minus one day would be Excel's invented 29 February: refused, never written as serial 60.
    const back = checkTable([{ columns: [{ title: "日", type: "date" }, { title: "前一天", type: "date", calc: "[日]-1" }], rows: [["1900-03-01"]] }]);
    expect(back.ok).toBe(false);
  });

  it("every random day from 1900-03-01 on: its serial is the calendar's, a day plus or minus whole days is the calendar's, and two days' difference is their days", async () => {
    const r = random(SEED + 1);
    for (let n = 0; n < CASES; n++) {
      const ms = Date.UTC(1900, 2, 1) + r.int(0, 50_000) * 86_400_000;
      const iso = isoOf(ms);
      const step = r.int(-400, 400);
      expect(dateSerial(iso)).toBe(days(iso));
      expect(isoOfSerial(dateSerial(iso))).toBe(iso);
      const out = checkTable([
        {
          columns: [{ title: "名", type: "text" }, { title: "日", type: "date" }, { title: "天数", type: "number" }, { title: "到", type: "date", calc: "[日]+[天数]" }, { title: "隔", type: "number", calc: "[到]-[日]" }],
          rows: [["a", iso, step]],
        },
      ]);
      const target = ms + step * 86_400_000;
      if (target < Date.UTC(1900, 2, 1)) {
        expect(out.ok, iso).toBe(false);
        continue;
      }
      expect(out.ok, iso).toBe(true);
      if (!out.ok) continue;
      expect(out.checked.table.sheets[0]!.rows[0]!.slice(3), iso).toEqual([isoOf(target), step]);
    }
  }, TIME);

  it("our reader shows a day of the 1900 system and of the 1904 system alike", async () => {
    const checked = checkTable([{ columns: [{ title: "日", type: "date" }], rows: [["2026-12-16"], ["1900-03-01"]] }]);
    if (!checked.ok) throw new Error("not made");
    const book = workbookOf(checked.checked);
    const read = async (parts: Array<{ name: string; data: string }>) => {
      const out = new Emitter(0, 1_000_000);
      await readXlsx(readZip(zipOf(parts.map((p) => ({ name: p.name, data: Buffer.from(p.data) })))), out);
      return out.page;
    };
    expect(await read(xlsxParts(book))).toContain("2\t2026-12-16\n3\t1900-03-01");
    // The same serials in a workbook of the 1904 system are four years and a day later: what such a workbook means by them.
    const shifted = xlsxParts(book).map((p) => (p.name === "xl/workbook.xml" ? { ...p, data: p.data.replace("<workbookPr/>", '<workbookPr date1904="1"/>') } : p));
    expect(await read(shifted)).toContain(`2\t${isoOf(Date.UTC(2026, 11, 16) + 1462 * 86_400_000)}`);
  });
});

export { answer, cellsOf, decimal, excelFormula, partsOf, random, makeFile };
