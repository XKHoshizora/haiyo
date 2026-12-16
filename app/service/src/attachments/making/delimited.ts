/**
 * A `.csv` or `.tsv` an Agent writes (agents/tools/send-file.ts), as a spreadsheet will read it: a cell whose text starts with what a
 * spreadsheet reads a formula from — `=`, `+`, `-`, `@`, a tab or a line break, and the full-width `＝＋－＠` Japanese Excel reads the
 * same way (OWASP, "CSV Injection") — starts with `'` instead, so it opens as the text it is. A plain number (`-5`, `+3.5`, `-1,200`,
 * `-15%`) and a lone dash are left alone: neither is read as a formula. Quoted cells are read as quoted (`"=1+1"` is still a formula
 * in Excel), the quote kept where it was. Nothing else of the text changes.
 *
 * Pure. Erasable TypeScript only.
 */

const TRIGGER = /^[=+\-@\t\r\n＝＋－＠]/;
const PLAIN_NUMBER = /^[+-]?(\d+([.,]\d+)*|\.\d+)([eE][+-]?\d+)?%?$/;
/** What shows nothing before a cell's first character — a byte-order mark, zero-width and direction marks — and spaces, which a program may trim. */
const HIDDEN_START = /^[\p{Cf}\p{Zs} ]+/u;

/** Whether a cell's text would be read as a formula: once what shows nothing before it is set aside, as a program reading it may. */
export const formulaLike = (raw: string): boolean => {
  const cell = raw.replace(HIDDEN_START, "");
  return TRIGGER.test(cell) && !PLAIN_NUMBER.test(cell) && cell !== "-" && cell !== "－";
};

/** `text` with every cell that `formulaLike` holds for starting with `'`; and how many there were. */
export function protectDelimited(text: string, delimiter: "," | "\t"): { text: string; protectedCells: number } {
  let out = "";
  let count = 0;
  let i = 0;
  // A byte-order mark says how the file is encoded (Excel reads a CSV as UTF-8 by it): kept, and the first cell read after it.
  if (text.startsWith("\uFEFF")) {
    out = "\uFEFF";
    i = 1;
  }
  const n = text.length;
  const endOfField = (from: number): number => {
    let j = from;
    while (j < n && text[j] !== delimiter && text[j] !== "\n" && text[j] !== "\r") j++;
    return j;
  };
  while (i < n) {
    if (text[i] === '"') {
      // A quoted cell: its text runs to the closing quote (`""` is a quote inside it).
      let j = i + 1;
      let cell = "";
      while (j < n) {
        if (text[j] === '"') {
          if (text[j + 1] === '"') {
            cell += '"';
            j += 2;
            continue;
          }
          break;
        }
        cell += text[j];
        j++;
      }
      const mark = formulaLike(cell) ? "'" : "";
      if (mark) count++;
      out += `"${mark}${text.slice(i + 1, j)}`;
      i = j;
    } else {
      const j = endOfField(i);
      const cell = text.slice(i, j);
      if (formulaLike(cell)) {
        out += "'";
        count++;
      }
      out += cell;
      i = j;
    }
    // Whatever follows up to the cell's end (a closing quote, anything after it), then the separator.
    const j = endOfField(i);
    out += text.slice(i, j);
    i = j;
    if (i >= n) break;
    const separator = text[i] === "\r" && text[i + 1] === "\n" ? "\r\n" : text[i]!;
    out += separator;
    i += separator.length;
  }
  return { text: out, protectedCells: count };
}
