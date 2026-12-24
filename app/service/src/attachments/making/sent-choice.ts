import { alikeSaid, choiceSaid, commonest, counted, cut, likeFirst, NAMED_MAX, quoted, rowsSaid, tally, wordOf, type Fact } from "./sent-receipt.ts";
import type { Read } from "./sent.ts";
import { amountOf, folded, isAmount, spaceless, timeSaid, unitsApart, type Amount, type Day, type SentCell, type Time } from "./sent-cells.ts";
import { key, nameKey } from "./table.ts";

/**
 * The rows the model wants of a table somebody sent (docs/design/2026-12-24-own-chart.md): `only` and `without`. A cell is taken when it shows the
 * word; where none does, when it says the same number in the same unit, or the same time. What was taken is always told as it is written.
 *
 * Pure: no database, no clock, no I/O. Runs in the making worker. Erasable TypeScript only.
 */

/** Which rows the model wants: those with one of `words` in that column, and none with one of `without` in any cell. */
export type Rule = { only: Array<{ title: string; words: string[] }>; without: string[] };
/** What `only` calls the numbers above zero, and those below it: money in and out in one column. */
export const SIGNS = ["正数", "负数"];
type Is = (r: number) => boolean;
/** A column as rows are chosen by it: how a row's cell is written ("" for an empty one), how it is told, and whether it says by its value what a word does (null: that word has none). */
export type Choice = { title: string; shows(r: number): string; text(r: number): string; wrote(r: number): string; says(word: string): Is | null };

/** `as`, worked out once for each thing it is asked of: the words of a column are few and come back. */
export function once<K, V>(as: (of: K) => V): (of: K) => V {
  const known = new Map<K, V>();
  return (of) => {
    if (!known.has(of) && known.size < 10_000) known.set(of, as(of));
    return known.has(of) ? known.get(of)! : as(of);
  };
}

/** `read`: the cells as numbers, `time`: when each was; `day`: a word as a day, as this column writes them; `signed`: the signs of its numbers mean something. */
export function choiceOf(title: string, cells: readonly SentCell[], read: () => Read, time: (r: number) => Time | null, day: (word: string) => Day | null, signed: boolean): Choice {
  const says = (word: string): Is | null => {
    const [sign, when, amount] = [signed ? SIGNS.indexOf(word) : -1, timeSaid(word, day(word)), amountOf({ text: word }, { asked: true })];
    if (sign < 0 && when === null && !isAmount(amount)) return null;
    const { amounts, kind } = sign >= 0 || isAmount(amount) ? read() : { amounts: [], kind: unitsApart([]) };
    // (Midnight is a time of day too, where the word has one.)
    const clock = /\d:\d{2}/.test(folded(word)) ? day(word)?.clock : undefined;
    /** The same number; of one with a unit, or marked CR or DR, in the same unit and with the same mark. (`1m` is a metre here, and no bare 1.) */
    const same = (r: number, a: Amount, b: Amount): boolean => {
      const own = b.mark === undefined ? undefined : amountOf(cells[r]!, { asked: true });
      if (b.mark !== undefined && !(isAmount(own) && own.mark === b.mark)) return false;
      const unit = b.letter === undefined ? b.unit : `${b.letter}${b.unit ?? ""}`;
      const [n, m] = b.mark === undefined ? [a.n, b.n] : [a.n.replace("-", ""), b.n.replace("-", "")];
      if (n !== m || (unit === undefined && b.form !== "percent")) return n === m;
      if (unit === undefined || a.unit === undefined) return unit === a.unit && a.form === "percent";
      return kind(a.unit).kind === kind(unit).kind && kind(a.unit).by === kind(unit).by;
    };
    return (r) => {
      const n = amounts[r];
      if (sign >= 0) return isAmount(n) && n.n !== "0" && n.n.startsWith("-") === (sign === 1);
      if (isAmount(n) && isAmount(amount) && same(r, n, amount)) return true;
      const was = when === null ? null : time(r);
      return was !== null && (["year", "month", "date"] as const).every((part) => when![part] === undefined || when![part] === was[part]) && (clock === undefined || clock === (was.clock ?? "00:00:00"));
    };
  };
  const wrote = (r: number): string => {
    const [text, held, shown] = [wordOf(cells[r]!), amountOf(cells[r]!, { asked: true }), amountOf({ text: cells[r]!.text }, { asked: true })];
    return isAmount(held) && isAmount(shown) && held.n !== shown.n ? `${text}（存的是 ${held.n}）` : text;
  };
  return { title, shows: (r) => cells[r]!.text.trim(), text: (r) => wordOf(cells[r]!), wrote, says };
}

/** A word's rows, column by column; `valued`: no cell shows it, and they are taken by what they say. */
type Met = { valued: boolean; found: Array<{ of: Choice; rows: number[] }> };
/** The rows whose cell shows `word`, column by column: as it is written, white space aside, else in capitals or not; only where none does, by what it says. Each looked for in the first of `pools` that has one. */
function met(word: string, columns: readonly Choice[], pools: ReadonlyArray<readonly number[]>): Met {
  const shown = [once((text: string) => spaceless(folded(text))), once(nameKey)].map((as) => (of: Choice): Is => (r) => of.shows(r) !== "" && as(of.shows(r)) === as(word));
  for (const [i, way] of [...shown, (of: Choice) => of.says(word)].entries()) {
    const tests = columns.flatMap((of) => ((is) => (is === null ? [] : [{ of, is }]))(way(of)));
    for (const rows of pools) {
      const found = tests.map(({ of, is }) => ({ of, rows: rows.filter(is) })).filter((f) => f.rows.length > 0);
      if (found.length > 0) return { valued: i === shown.length, found };
    }
  }
  return { valued: false, found: [] };
}
/** How the cells taken for `word` are written, where that is not as it was asked. */
function writtenSaid(word: string, { valued }: Met, texts: readonly string[]): Fact {
  const ways = commonest(tally(texts));
  const others = ways.filter(([w]) => w !== word);
  if (others.length === 0 || SIGNS.includes(word)) return "";
  if (!valued && ways.every(([w]) => spaceless(folded(w)) === spaceless(folded(word)))) return alikeSaid([word, ...others.map(([w]) => w)]);
  const by = !valued ? "" : isAmount(amountOf({ text: word }, { asked: true })) ? "按数" : "按日期";
  return (most) => `没有写着「${cut(word)}」的，${by}取了${others.slice(0, most).map(([w, n]) => `「${cut(w)}」${n} 行`).join("、")}${others.length > most ? "等" : ""}。`;
}

/** The rows of `data` the model wants. A word none of them has may be one of `spare`, the rows left out as totals: then it wants those. `choice`: a column by its title; `every`: all of them; `at`: a row's number. */
export function chosen(rule: Rule, data: readonly number[], spare: readonly number[], choice: (title: string) => Choice, every: readonly Choice[], at: (r: number) => number): { rows: number[]; read: Fact[] } | { why: string } {
  const read: Fact[] = [];
  let rows = [...data];
  /** What else a column has: in the rows not `taken`, and in those left out as totals. */
  const elseIn = (of: Choice, among: readonly number[], taken: ReadonlySet<number>): number[] => [...new Set([...among, ...spare.filter((r) => of.shows(r) !== "")])].filter((r) => !taken.has(r)).sort((a, b) => a - b);
  const wrote = (of: Choice, those: readonly number[], rest: readonly number[], words: readonly string[]): Fact => choiceSaid(of.title, those.map(of.wrote), rest.map(of.text), rest.map(at), words);
  for (const { title: asked, words } of rule.only) {
    const of = choice(asked);
    const found = words.map((w) => met(w, [of], [rows, spare]));
    const rowsOf = (m: Met): number[] => m.found[0]?.rows ?? [];
    const missing = words.filter((_, k) => rowsOf(found[k]!).length === 0);
    const none = missing.length === 0 ? "" : `「${cut(of.title)}」里没有${quoted(missing)}。`;
    if (missing.length === words.length) return { why: `${none}这一列有：${counted(likeFirst(elseIn(of, rows, new Set()).map(of.text), words))}。用这一列里的词再发一次；日期列可以写 2026-09 这样的月份。` };
    const taken = new Set(found.flatMap(rowsOf));
    const rest = elseIn(of, rows, taken);
    rows = [...taken].sort((a, b) => a - b);
    read.push(`只用了「${cut(of.title)}」是${quoted(words.filter((w) => !missing.includes(w)))}的 ${rows.length} 行。${none}`, ...found.map((m, k) => writtenSaid(words[k]!, m, rowsOf(m).map(of.shows))), wrote(of, rows, rest, words));
  }
  const all = rule.without.map((word) => ({ word, met: met(word, every, [rows, spare]) }));
  const gone = new Set(all.flatMap(({ met }) => met.found.flatMap((f) => f.rows)));
  const left = rows.filter((r) => !gone.has(r));
  if (left.length === 0) return { why: `去掉写着${quoted(rule.without)}的，一行都不剩了。without 只写不要的那几行里的词，再发一次。` };
  const there = new Set(rows);
  /** The rows that went for these words, and how many they are. */
  const wentFor = (those: typeof all): { out: number[]; said: string } => {
    const out = [...new Set(those.flatMap(({ met }) => met.found.flatMap((f) => f.rows)))].filter((r) => there.has(r)).sort((a, b) => a - b);
    return { out, said: `去掉了 ${out.length} 行（${rowsSaid(out.map(at), NAMED_MAX)}）。` };
  };
  const plain = all.filter(({ met }) => !met.valued && met.found.length > 0);
  if (wentFor(plain).out.length > 0) read.push(`写着${quoted(plain.map(({ word }) => word))}的${wentFor(plain).said}`);
  for (const one of all) {
    const { out, said } = wentFor([one]);
    if (out.length === 0) continue;
    read.push(writtenSaid(one.word, one.met, one.met.found.flatMap(({ of, rows }) => rows.filter((r) => there.has(r)).map(of.shows))));
    if (one.met.valued) read.push(`这样${said}`);
  }
  for (const of of new Set(all.flatMap(({ met }) => met.found.map((f) => f.of)))) {
    const those = new Set(all.flatMap(({ met }) => met.found.flatMap((f) => (f.of === of ? f.rows.filter((r) => there.has(r)) : []))));
    if (those.size > 0) read.push(wrote(of, [...those].sort((a, b) => a - b), elseIn(of, left, gone), rule.without));
  }
  for (const { word } of all.filter(({ met }) => met.found.length === 0)) {
    // (A row that has it in two columns is one row.)
    const like = left.flatMap((r) => [...new Set(every.map((of) => of.shows(r)).filter((text) => key(text).includes(key(word))))]);
    read.push((most) => `剩下的 ${left.length} 行里没有一行写着「${cut(word)}」。${like.length > 0 ? `有这个词的格子：${counted(likeFirst(like, [word]), most)}；要去掉就照这样写。` : ""}`);
  }
  return { rows: left, read };
}
