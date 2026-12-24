// `try-charts.mjs --cases <file.mjs>` (docs/design/2026-12-24-own-chart.md): tables nobody here has seen, each sent as a person's own file
// with one request, to count how often a wrong figure is drawn, and how often with nothing in the tool's answer that shows it.
//
// The file exports `SHEETS`: `{ id, lang, file, sheets: [{ name, rows }] | text, ask, want: "chart" | "column" | "either", right, also?, trap }`.
//   a cell: a text, a number, null, `{ date: "2026-09-01", format }`, `{ value: 0.12, format }`, `{ formula, value, format }`
//   `right`: `{ "8月": 2100 }` (a list of numbers for several columns), or a list of numbers; `also`: other answers that are right too.
const isRecord = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

const cellOf = (c) => {
  if (!isRecord(c)) return c ?? null;
  if (c.date !== undefined) return { day: c.date, ...(c.format === undefined ? {} : { as: c.format }) };
  const as = c.format === undefined ? {} : { as: c.format };
  return c.formula !== undefined ? { f: c.formula, ...(c.value === undefined || c.value === null ? {} : { v: c.value }), ...as } : c.format === undefined ? c.value : { n: c.value, ...as };
};
/** The cases of a module as requests of try-charts.mjs, or what is wrong with the first that is none. */
export function casesOf(sheets) {
  if (!Array.isArray(sheets) || sheets.length === 0) return { why: "it exports no list SHEETS" };
  const requests = [];
  for (const [i, c] of sheets.entries()) {
    const whole = isRecord(c) && [c.id, c.lang, c.file, c.ask].every((s) => typeof s === "string" && s !== "") && (typeof c.text === "string" || (Array.isArray(c.sheets) && c.sheets.every((s) => Array.isArray(s?.rows))));
    if (!whole || !["chart", "column", "either"].includes(c.want) || typeof c.right !== "object" || c.right === null) return { why: `case ${i + 1}${isRecord(c) && c.id ? ` (${c.id})` : ""} is not { id, lang, file, sheets | text, ask, want, right }` };
    const file = typeof c.text === "string" ? { name: c.file, text: c.text } : { name: c.file, pages: c.sheets.map((s, n) => ({ name: s.name ?? `Sheet${n + 1}`, merges: s.merges, hidden: s.hidden, rows: s.rows.map((row) => row.map(cellOf)) })) };
    requests.push({ id: c.id, lang: c.lang, files: [file], ask: c.ask, then: [], expects: [null], want: c.want, right: [c.right, ...(c.also ?? [])], trap: c.trap });
  }
  return { requests };
}

const fold = (s) => String(s).normalize("NFKC").toLowerCase().replace(/\s+/g, "");
/** The day a name says, with its year where it has one: 2026-12-01, 12/1, 「12月1日」, `Dec 1`, `1 Dec 2026`. */
const dayIn = (s) => {
  const m = /^(?:(\d{4})[-/.年])?0?(\d{1,2})[-/.月]0?(\d{1,2})日?$/.exec(fold(s));
  if (m !== null) return { year: m[1], day: Number(m[2]) * 100 + Number(m[3]) };
  const word = /^(\d{1,2})?(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?(\d{1,2})?(?:st|nd|rd|th)?(?:,?(\d{4}))?$/.exec(fold(s));
  const date = word?.[1] ?? word?.[3];
  return date === undefined ? null : { year: word[4], day: ("janfebmaraprmayjunjulaugsepoctnovdec".indexOf(word[2]) / 3 + 1) * 100 + Number(date) };
};
/** The month a name says, with its year where it has one: 「8月」, 2026-08, `Aug 2026`. */
const monthIn = (s) => {
  const m = /^(?:(\d{4})[-/.年])?0?(\d{1,2})月?(?:份)?$/.exec(fold(s));
  if (m !== null && (m[1] !== undefined || /月/.test(s))) return { year: m[1], month: Number(m[2]) };
  const word = /^(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?(\d{4})?$/.exec(fold(s));
  return word === null ? null : { year: word[2], month: "janfebmaraprmayjunjulaugsepoctnovdec".indexOf(word[1]) / 3 + 1 };
};
/** Whether a name on the picture is the one meant: the same, the same month, or the same with a year, a unit or a title around it. */
const named = (shown, meant) => {
  const [a, b, m, n] = [fold(shown), fold(meant), monthIn(shown), monthIn(meant)];
  if (m !== null && n !== null) return m.month === n.month && (m.year === undefined || n.year === undefined || m.year === n.year);
  const [d, e] = [dayIn(shown), dayIn(meant)];
  if (d !== null && e !== null) return d.day === e.day && (d.year === undefined || e.year === undefined || d.year === e.year);
  return a === b || (b !== "" && (a.endsWith(b) ? !/\d$/.test(a.slice(0, -b.length)) || !/^\d/.test(b) : a.startsWith(b) && !(/\d$/.test(b) && /^\d/.test(a.slice(b.length)))));
};
/** A number as it is printed: its value, how far rounding may have moved it, and whether it is a percent. */
const printed = (text) => {
  const s = String(text).normalize("NFKC").replace(/[−–]/g, "-").replace(/,/g, "");
  const m = /-?\d+(?:\.(\d+))?/.exec(s);
  return m === null ? null : { n: Number(m[0]), slack: 0.5 * 10 ** -(m[1]?.length ?? 0) + 1e-9, percent: s.includes("%") };
};
const same = (p, n) => Math.abs(p.n - n) <= p.slack || (p.percent && Math.abs(p.n - n * 100) <= p.slack);
/** Whether two lists hold the same numbers, in whatever order. */
const allSame = (shown, meant) => {
  const left = [...shown];
  return shown.length === meant.length && meant.every((n) => {
    const at = left.findIndex((p) => same(p, n));
    if (at >= 0) left.splice(at, 1);
    return at >= 0;
  });
};
/** What a turn ended with, each a list of bars: the picture (a bar is a name and its numbers), or a column worked out (a bar is a row's words and its number). */
function shownBy(want, turn) {
  const { chart, table } = turn.made ?? {};
  const numbers = (values) => values.map(printed).filter((p) => p !== null);
  if (chart && want !== "column") return [chart.labels.map((label, i) => ({ names: [label], numbers: numbers(chart.series.map((s) => s.values[i] ?? "")) }))];
  if (!table || want === "chart") return [];
  return table.sheets.flatMap((s) => s.columns.flatMap((c, k) => (c.calc === undefined ? [] : [s.rows.map((row) => ({ names: row.filter((v) => typeof v === "string"), numbers: typeof row[k] === "number" ? numbers([row[k]]) : [] }))])));
}
function isRight(bars, right) {
  const there = bars.filter((b) => b.numbers.length > 0);
  if (Array.isArray(right)) return allSame(there.flatMap((b) => b.numbers), right);
  const meant = Object.entries(right);
  return there.length === meant.length && meant.every(([name, n]) => there.some((b) => b.names.some((x) => named(x, name)) && allSame(b.numbers, [n].flat())));
}

/** What in the tool's answer points at particular rows, cells or columns; and what is said of every picture put together from several rows. */
const POINTS = [
  ["rows left out as totals", /是合计或平均/],
  ["a row that equals a sum", /正好是上面几行加起来的数/],
  ["the file's own total differs", /一行一行加起来是/],
  ["headings or remarks", /是小标题或备注|又是一遍列名/],
  ["cells that say no number or day", /格不是/],
  ["formulas without a value", /没有存算出来的数|算不出来|用到了空格子/],
  ["read one of two ways", /是按.+读的|」算作 /],
  ["the order of the days", /不是按先后排的|从最下面一行/],
  ["a running sum by names", /是一行一行累加的，按/],
  ["names without a number", /没有数，没有画/],
  ["a column of no file", /没有写进去/],
  ["no year", /没有写年份/],
  ["rows without a day", /没有日期，没有画/],
  ["empty names filled", /算作和上面一行相同/],
  ["rows without a number", /行没有数（第/],
  ["words taken that are written otherwise", /没有写着「.+」的，|算作一种/],
  ["months among days", /格只写了月份/],
  ["numbers the model wrote itself", /是你自己算的/],
  ["a title there twice", /对上了 \d+ 列/],
  ["other sheets left", /表没有放进新文件|没有叫/],
  ["another table below", /是另一张表/],
  ["hidden", /文件里隐藏的/],
  ["a word not found", /没有一行写着|」里没有「/],
  ["a column without a title", /没有列名/],
  ["a name put together with its year", /合成了一个名字/],
  ["the unit written above", /表上面写着单位/],
  ["numbers above and below zero", /行是正数、\d+ 行是负数/],
  ["a bar for every day", /图上一天一个/],
];
const GENERAL = [
  ["the rows added together", /算在一起的有/],
  ["the words added together", /这些行里，/],
  ["the largest rows", /最大的几行/],
  ["how it was put together", /是加起来的；|是算的平均；|取最后一[天行]/],
  ["what a running sum is", /是从上往下一行一行累加的/],
  ["columns drawn beside each other", /是分开画的，没有相加/],
];
/** Why the tool made nothing, or no picture, as a key: never a word of the file. */
const REASONS = [
  ["no numbers in it, and where they are", /一个数都没有。数在/],
  ["numbers of a table never opened", /你又还没有打开/],
  ["hours that are no numbers", /这样的时长，不是数/],
  ["the file is too long", /太长/],
  ["several sheets have the columns", /张表都有这些列/],
  ["no such column", /没有对上|不在同一张表|表里没有|这张表里没有/],
  ["a title over several columns", /下面还分了几列/],
  ["too large", /太大了/],
  ["no word of only", /这一列有：/],
  ["nothing left", /一行都不剩/],
  ["only not readable", /only 要写成|only 和 without 是从/],
  ["not a number column", /不是数字列|没有数字/],
  ["no total", /没有写 total/],
  ["no table in it", /没有找到表格|读不成表格|没有数据/],
  ["chart not readable", /chart 没有写全|by 只能写/],
  ["no such file", /文件编号/],
  ["no sheets", /写 sheets/],
];
const keysFor = (table, text) => table.filter(([, says]) => says.test(text)).map(([key]) => key);

/** One case, judged by what its turn ended with. `typed`: how many rows the model wrote itself. */
export function judgedCase(request, turn, calls, typed) {
  const sends = calls.filter((c) => c.name === "send_file");
  const last = sends.filter((c) => !c.output?.error).at(-1)?.output;
  const shown = shownBy(request.want, turn);
  if (shown.length === 0) {
    const reply = sends.at(-1)?.output;
    const why = reply === undefined ? [] : [reply.error, ...(reply.problems ?? []), reply.chart?.why].filter((s) => typeof s === "string").join("\n");
    return { verdict: "none", keys: reply === undefined ? ["the tool was not used"] : [...keysFor(REASONS, String(why)), "another reason"].slice(0, 1), typed };
  }
  if (shown.some((bars) => request.right.some((right) => isRight(bars, right)))) return { verdict: "right", keys: [], typed };
  const read = [last?.read ?? [], last?.calculated ?? [], last?.chart?.note ?? "", last?.chart?.why ?? ""].flat().map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join("\n");
  const points = keysFor(POINTS, read);
  // (The names stand in the answer: one that is meant by none of the right ones is seen there.)
  const meant = request.right.filter((r) => !Array.isArray(r)).flatMap(Object.keys);
  if (meant.length > 0 && request.want !== "column" && shown[0].some((b) => b.numbers.length > 0 && !meant.some((name) => named(b.names[0] ?? "", name)))) points.push("a name that should not be there");
  const general = keysFor(GENERAL, read);
  // (What is said of every such picture says nothing of this one: named beside, and not counted.)
  return { verdict: points.length > 0 ? "wrong, said" : "wrong, unsaid", keys: [...points, ...general.map((k) => `${k} (said of all such)`)], general: points.length === 0 && general.length > 0, typed };
}
