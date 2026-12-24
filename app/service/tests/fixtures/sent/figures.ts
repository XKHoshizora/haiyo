import type { Preview, Table } from "../../../src/attachments/making/table.ts";
import type { SentFile } from "../../../src/attachments/making/sent-cells.ts";
import { make, type MakeAnswer, type MakeJob } from "../../../src/attachments/making/worker.ts";
import { Emitter } from "../../../src/attachments/reading/scan.ts";
import { readText } from "../../../src/attachments/reading/text.ts";
import { readXlsx } from "../../../src/attachments/reading/xlsx.ts";
import { inflated, readZip } from "../../../src/attachments/reading/zip.ts";

/**
 * What the sheets of tests/sent-figures.test.ts are written with: those that two reviewers of round 3 made of what ordinary people keep (bank,
 * card and wallet exports, household books, marks, shifts, stock, invoices), each with its call and what is right. Invented, every one.
 */

export type Ask = { sheets?: unknown; chart?: unknown; only?: unknown; without?: unknown };
export interface Figure {
  id: string;
  /** A workbook's bytes, a delimited text, or one that is kept in GBK. */
  file: Buffer | string | { gbk: string };
  ask: Ask;
  /** Asked of the file the first call made. */
  next?: Ask;
  want: {
    /** Each name on the picture and its number of every drawn column. */
    chart?: Record<string, Array<number | null>>;
    /** Columns of the new file, row by row; its totals; how many rows it has. */
    col?: Record<string, Array<number | null>>;
    totals?: Record<string, number | undefined>;
    /** The totals of its other sheets, by their names. */
    others?: Record<string, Record<string, number>>;
    /** No one figure is right: two currencies and no rate. */
    none?: true;
    rows?: number;
    /** Formulas that stand in it. */
    formulas?: string[];
  };
  /** What has to be told even where the figures are right. */
  says?: RegExp;
  /** What must not be told, for it is not so. */
  never?: RegExp;
  /** Where they are not, for the code does only what it is told: the words of the receipt that show it. */
  shows?: RegExp;
}

export const bar = (labels: string, values: string[], more: Record<string, unknown> = {}) => ({ kind: "bar", labels, values, ...more });
export const pie = (labels: string, values: string[]) => ({ kind: "pie", labels, values });
export const line = (labels: string, values: string[], more: Record<string, unknown> = {}) => ({ kind: "line", labels, values, ...more });
export const calc = (title: string, by: string, more: Record<string, unknown> = {}) => [{ columns: [{ title, type: "number", calc: by, ...more }] }];
export const D = (day: string, as = "yyyy/m/d") => ({ day, as });

export const r2 = (n: number): number => Math.round(n * 1e6) / 1e6;
/** What the numbers come to, from the first to each. */
export const cum = (xs: ReadonlyArray<number | null>): number[] => {
  let s = 0;
  return xs.map((x) => (s = r2(s + (x ?? 0))));
};
/** Sums of `rows` by a key. */
export function sumBy<T>(rows: readonly T[], k: (r: T) => string, ...vs: Array<(r: T) => number | null>): Record<string, Array<number | null>> {
  const out: Record<string, Array<number | null>> = {};
  for (const r of rows) {
    const cur = (out[k(r)] ??= vs.map(() => null));
    for (const [i, v] of vs.entries()) if (v(r) !== null) cur[i] = r2((cur[i] ?? 0) + v(r)!);
  }
  return out;
}
export const csv = (rows: ReadonlyArray<ReadonlyArray<string | number | null>>, sep = ",", end = "\n"): string =>
  rows.map((r) => r.map((x) => (typeof x === "string" && (x.includes(sep) || /["\n]/.test(x)) ? `"${x.replace(/"/g, '""')}"` : String(x ?? ""))).join(sep)).join(end);

/** Text as a Chinese program keeps it: the two bytes of each character, looked up in the decoder's own table. */
let pairs: Map<string, number> | null = null;
function gbk(text: string): Buffer {
  if (pairs === null) {
    pairs = new Map();
    const decoder = new TextDecoder("gbk");
    for (let a = 0x81; a <= 0xfe; a++) for (let b = 0x40; b <= 0xfe; b++) if (b !== 0x7f) pairs.set(decoder.decode(new Uint8Array([a, b])), (a << 8) | b);
  }
  return Buffer.from([...text].flatMap((ch) => (ch.charCodeAt(0) < 0x80 ? [ch.charCodeAt(0)] : [pairs!.get(ch)! >> 8, pairs!.get(ch)! & 0xff])));
}
async function sentOf(file: Figure["file"]): Promise<SentFile> {
  if (typeof file === "string") return { kind: "text", bytes: Buffer.from(file, "utf8"), name: "data" };
  const out = new Emitter(0, Number.MAX_SAFE_INTEGER);
  if (Buffer.isBuffer(file)) await readXlsx(readZip(file), out, true);
  else readText(gbk(file.gbk), true, out);
  return { kind: Buffer.isBuffer(file) ? "xlsx" : "text", bytes: Buffer.from(out.page, "utf8"), name: "data" };
}
const answered = (ask: Ask, from: Partial<MakeJob>): Promise<MakeAnswer> =>
  make({ kind: "xlsx", sheets: undefined, ...ask, earlier: null, name: "新表.xlsx", maxBytes: 20 * 1024 * 1024, mark: null, notes: [], ...from } as MakeJob, async () => ({ kind: "table", names: {}, read: {} }));

const near = (a: unknown, b: unknown): boolean => (typeof a === "number" && typeof b === "number" ? Math.abs(a - b) < 1e-6 : (a ?? null) === (b ?? null));
/** What is not as it should be in a made file, one line each. */
function wrongIn(made: Table, chart: Preview["chart"], words: string, want: Figure["want"]): string[] {
  const wrong: string[] = [];
  const sheet = made.sheets[0]!;
  if (want.chart !== undefined) {
    const got = Object.fromEntries((chart?.labels ?? []).map((l, i) => [l.trim(), chart!.series.map((s) => s.exact[i])]));
    // (A name without a number has no place in a pie.)
    for (const l of new Set([...Object.keys(got), ...Object.keys(want.chart)])) if ((got[l] ?? want.chart[l]!.map(() => null)).some((x, i) => !near(x, want.chart![l]?.[i])) || (want.chart[l] === undefined && got[l]!.some((x) => x !== null))) wrong.push(`${l}: ${JSON.stringify(got[l])}, not ${JSON.stringify(want.chart[l])}`);
  }
  for (const [title, numbers] of Object.entries(want.col ?? {})) {
    const at = sheet.columns.findIndex((c) => c.title === title);
    const got = sheet.rows.map((r) => r[at] ?? null);
    if (got.length !== numbers.length || got.some((x, i) => !near(x, numbers[i]))) wrong.push(`${title}: ${JSON.stringify(got)}, not ${JSON.stringify(numbers)}`);
  }
  for (const [title, n] of Object.entries(want.totals ?? {})) if (!near(sheet.totals?.[title], n)) wrong.push(`${title}: ${sheet.totals?.[title]}, not ${n}`);
  for (const [name, totals] of Object.entries(want.others ?? {})) for (const [title, n] of Object.entries(totals)) if (!near(made.sheets.find((s) => s.name === name)?.totals?.[title], n)) wrong.push(`${name}, ${title}: not ${n}`);
  if (want.none) wrong.push("something was made");
  if (want.rows !== undefined && sheet.rows.length !== want.rows) wrong.push(`${sheet.rows.length} rows, not ${want.rows}`);
  for (const f of want.formulas ?? []) if (!words.includes(`<f>${f}</f>`)) wrong.push(`no formula ${f}`);
  return wrong;
}

/** Asks for a figure's file, and tells what is wrong with it and what the answer says. */
export async function judged({ id, file, ask, next, want, says, never }: Figure): Promise<{ wrong: string[]; told: string }> {
  const first = await answered(ask, { sent: await sentOf(file) });
  const out = next === undefined || !first.ok ? first : await answered(next, { again: first.made as Table });
  const untrue = (told: string): string[] => [...(says === undefined || says.test(told) ? [] : [`${id} does not say ${says}`]), ...(never?.test(told) ? [`${id} says ${never}`] : [])];
  if (!out.ok) {
    const told = out.why === "problems" ? out.problems.map((p) => p.text).join("\n") : out.why;
    return { wrong: want.none ? untrue(told) : ["nothing was made"], told };
  }
  const chart = (out.preview as Preview).chart;
  const said = out.said as { read?: string[]; calculated?: unknown[]; chart?: { why?: string } };
  const told = [...(said.read ?? []), chart?.note ?? "", said.chart?.why ?? "", ...(said.calculated ?? []).map((c) => JSON.stringify(c))].filter((t) => t !== "").join("\n");
  const [zip, sheet] = [readZip(Buffer.from(out.bytes)), [] as Buffer[]];
  if (want.formulas !== undefined) for await (const c of inflated(zip, zip.entries.get("xl/worksheets/sheet1.xml")!)) sheet.push(c);
  return { wrong: [...wrongIn(out.made as Table, chart, Buffer.concat(sheet).toString("utf8"), want), ...untrue(told)], told };
}
