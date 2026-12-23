// What the service's reader says of a file (`GET /api/attachment-text/:id`: `{kind, text, end, pictures?}`) as what the viewer draws (ui/FileViewer.jsx).
// Pure. Its tests and the service's (reading/preview.ts, the opening under a card) read the same texts: app/shared/fixtures/reader-texts.json.

/** Undoes the reader's escapes in a sheet's name or a cell, in one pass, so a real backslash before a letter stays one. */
const unescapeCell = (value) => value.replace(/\\([tn\\])/g, (_, c) => (c === "t" ? "\t" : c === "n" ? "\n" : "\\"));

/** `## <sheet>`, then its rows: the file's own row number, a tab, the cells by tab. */
function sheetsOf(lines) {
  const sheets = [];
  for (const line of lines) {
    if (line.startsWith("## ")) {
      sheets.push({ name: unescapeCell(line.slice(3)), rows: [] });
      continue;
    }
    const [n, ...cells] = line.split("\t");
    if (sheets.length > 0 && cells.length > 0) sheets.at(-1).rows.push({ n, cells: cells.map(unescapeCell) });
  }
  return sheets;
}

/** Lines as blocks: plain lines that follow one another are one text, and lines that hold tabs are the rows of one table. */
function blocksOf(lines) {
  const blocks = [];
  let plain = [];
  const endPlain = () => {
    if (plain.length > 0) blocks.push(plain.join("\n"));
    plain = [];
  };
  let rows = null;
  for (const line of lines) {
    // (A tab after something is a column; tabs that only indent a line — code, an outline — are that line's own.)
    if (!/\S\t/.test(line)) {
      rows = null;
      plain.push(line);
      continue;
    }
    endPlain();
    if (!rows) blocks.push((rows = []));
    rows.push(line.split("\t"));
  }
  endPlain();
  return blocks;
}

const SEPARATORS = [";", "\t", ","];

/**
 * What stands between a .csv's cells: the one its first line holds most of. Excel writes `;` where a comma is the decimal mark, so of two
 * as many the comma is the decimals' (`Apfel;1,20`).
 */
function separatorOf(text) {
  const seen = new Map(SEPARATORS.map((mark) => [mark, 0]));
  let quoted = false;
  for (const ch of text) {
    if (ch === '"') quoted = !quoted;
    else if (!quoted && (ch === "\n" || ch === "\r")) break;
    else if (!quoted && seen.has(ch)) seen.set(ch, seen.get(ch) + 1);
  }
  return SEPARATORS.reduce((most, mark) => (seen.get(mark) > seen.get(most) ? mark : most));
}

/**
 * The rows of a .csv or .tsv (RFC 4180: a cell in quotes may hold the separator, line breaks, and `""` for a quote). A row the part shown
 * stopped in is left out: half a number is a wrong one. Null when a quote of a whole file never closes: it is not written as a table.
 */
function delimitedRows(text, end, separator) {
  const rows = [];
  let row = [];
  let cell = "";
  let quoted = false;
  const endRow = () => {
    row.push(cell);
    if (row.length > 1 || cell !== "") rows.push(row);
    row = [];
    cell = "";
  };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quoted) {
      if (ch !== '"') cell += ch;
      else if (text[i + 1] === '"') cell += text[(i += 1)];
      else quoted = false;
    } else if (ch === '"' && cell === "") quoted = true;
    else if (ch === separator) {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      endRow();
    } else cell += ch;
  }
  if (end && quoted) return null;
  if (end) endRow();
  return rows.length > 0 ? rows : null;
}

/** `## 第 N 页` heads each slide, counted from 1: a line that looks like one but is not the next page's is the slide's own words. */
function slidesOf(lines) {
  const slides = [];
  for (const line of lines) {
    if (line === `## 第 ${slides.length + 1} 页`) slides.push({ title: line.slice(3), lines: [] });
    else slides.at(-1)?.lines.push(line);
  }
  return slides.map(({ title, lines: own }) => ({ title, blocks: blocksOf(own) }));
}

/**
 * `{sheets: [{name, rows: [{n, cells}]}]}`, `{slides: [{title, blocks}]}`, `{markdown}` or `{blocks}`. A block is a text of one or more lines,
 * or an array of rows of cells. `end` false: the file goes on, and its last line here may be half a line, so it is not shown.
 * `form`: what a text file is written as (ui/fileKind.js `textForm`); what the reader found inside goes first (a workbook named .csv is one).
 */
export function fileTextView({ kind, text, end }, form = null) {
  const written = kind === "text" ? form : null;
  // (A row of a table the part shown stopped in would show a wrong value, here as in every other kind.)
  if (written === "markdown" && text.trim() !== "") return { markdown: end ? text : text.replace(/\n[^\n]*\|[^\n]*$/, "\n") };
  const table = written === "tsv" || written === "csv" ? delimitedRows(text, end, written === "tsv" ? "\t" : separatorOf(text.trimStart())) : null;
  if (table) return { blocks: [table] };
  const lines = text.split(/\r\n?|\n/);
  // An unfinished part may stop inside its last line. Half a row of a table would show a wrong value, so it goes; half a paragraph is
  // still the file's own words, and a file that is one long paragraph would otherwise show nothing.
  if (lines.at(-1) === "" || (!end && (kind === "xlsx" || lines.at(-1).includes("\t")))) lines.pop();
  if (kind === "xlsx") return { sheets: sheetsOf(lines) };
  if (kind === "pptx") return { slides: slidesOf(lines) };
  return { blocks: blocksOf(lines) };
}
