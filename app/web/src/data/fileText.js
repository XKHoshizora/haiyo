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
 * `{sheets: [{name, rows: [{n, cells}]}]}`, `{slides: [{title, blocks}]}` or `{blocks}`. A block is a text of one or more lines, or an array
 * of rows of cells. `end` false: the file goes on, and its last line here may be half a line, so it is not shown.
 */
export function fileTextView({ kind, text, end }) {
  const lines = text.split(/\r\n?|\n/);
  // An unfinished part may stop inside its last line. Half a row of a table would show a wrong value, so it goes; half a paragraph is
  // still the file's own words, and a file that is one long paragraph would otherwise show nothing.
  if (lines.at(-1) === "" || (!end && (kind === "xlsx" || lines.at(-1).includes("\t")))) lines.pop();
  if (kind === "xlsx") return { sheets: sheetsOf(lines) };
  if (kind === "pptx") return { slides: slidesOf(lines) };
  return { blocks: blocksOf(lines) };
}
