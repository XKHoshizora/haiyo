// Where the words that come after a drawn tree go while a reply is written (ui/AgentText.jsx): a tree is made a few times a second, and
// what is written until the next one goes on in the tree's last block, as it will stand there — not under it, on a line of its own that
// begins in the middle of a sentence.

const HOLDERS = new Set(["ul", "ol", "li", "blockquote"]);
/** What ends a block: a blank line; for a heading its line's end; for code the line that closes it. */
const BLANK_LINE = /\n[^\S\n]*\n/;
const LINE_END = /\n/;
const CLOSING_LINE = /\n[ \t>]*(?:`{3,}|~{3,})[^\S\n]*(?:\n|$)/;
const FENCE = /`{3}|~{3}/;
/** A line that begins a point of a list, or may once it is written on: nothing on it yet, a mark, a number. */
const POINT = /\n[ \t>]*(?:$|(?:[-*+]|\d{1,9}[.)])(?=[ \t\n]|$)|\d{1,9}$)/;
/** Such a line at the end of a text, nothing on it yet but its mark. */
const OPEN_POINT = /(?:^|\n)[ \t>]*(?:[-*+]|\d{1,9}[.)]?)[ \t]*$/;
const LINES = { p: BLANK_LINE, h1: LINE_END, h2: LINE_END, h3: LINE_END, h4: LINE_END, h5: LINE_END, h6: LINE_END };

/**
 * What of a text still being written a tree is asked of: all but a last line that may yet begin a point of a list. Made of it too, `2` is
 * the end of the point before, `-` makes a heading of the line before, and what is written next goes on there.
 */
export const settled = (text) => text.slice(0, OPEN_POINT.exec(text)?.index ?? text.length);

/**
 * Of a checked tree (markdownTree.js) made of `text`, the block that is still being written: `node`, that element of the tree; `from`, where
 * in the text the words begin that it does not hold yet (`opening`: code whose first line may still be written — they begin after it); and
 * `over`, what ends it. A table is written on too, but by rows, not words: `node` is null. Null where the tree ends in something nothing is
 * added to: a formula, code that is closed or indented.
 */
export function growingEnd(tree, text) {
  let end = text.length;
  while (end > 0 && " \t\r\n".includes(text[end - 1])) end -= 1; // (white space at its end is in no block)
  let holder = null;
  for (let children = tree; ; children = holder.children ?? []) {
    const last = children.findLast((child) => typeof child !== "string" || child.trim() !== "");
    if (HOLDERS.has(last?.tag)) {
      holder = last;
      continue;
    }
    const code = last?.tag === "pre" ? last.children?.[0] : null;
    if (code?.tag === "code") {
      if (!FENCE.test(text)) return null;
      if (!code.children) return { node: code, from: end, opening: true, over: CLOSING_LINE };
      if (CLOSING_LINE.test(text.slice(text.lastIndexOf("\n", end - 1), end))) return null;
      return { node: code, from: text.endsWith("\n") ? text.length - 1 : text.length, over: CLOSING_LINE };
    }
    if (last?.tag === "table") return { node: null, from: end, over: BLANK_LINE };
    if (LINES[last?.tag]) {
      // (A formula still open is its source, with the line break it ends in for now.)
      const words = last.children?.at(-1);
      return { node: last, from: typeof words === "string" ? end + words.length - words.replace(/[ \t\r\n]+$/, "").length : end, over: LINES[last.tag] };
    }
    return holder?.tag === "li" ? { node: holder, from: end, over: BLANK_LINE } : null;
  }
}

/** Past the blank lines at `at`: where the next line with something on it begins (`to` when there is none). */
function nextLine(source, at, to) {
  let line = at;
  for (let i = at; i < to; i += 1) {
    if (source[i] === "\n") line = i + 1;
    else if (source[i].trim() !== "") return line;
  }
  return to;
}

/**
 * `source` up to `to`, from where the tree's text (its first `length` characters) is over, in two: `from`–`until` go on in the block
 * being written (`end`: `growingEnd` of the tree), and what begins at `after` comes under the tree. A card (`fences`,
 * display-fences.mjs) is a block of its own. The rows of a table, and a new point of a list with what follows it, are neither words of that
 * block nor anything under it: while `hold`, they are in no part (`held`: there are some), for the next tree to show; else they go where
 * they can be read, the rows under the table and the point in the block.
 */
export function splitRest(end, source, length, to, fences, hold) {
  if (!end) return { from: length, until: length, after: nextLine(source, length, to), held: false };
  const from = Math.min(end.opening ? source.indexOf("\n", end.from) + 1 || to : end.from, to);
  // (The line that closes code may have begun before the tree was made: ``| `.)
  const line = end.over === CLOSING_LINE ? Math.max(source.lastIndexOf("\n", from - 1), 0) : from;
  const over = end.over.exec(source.slice(line, to));
  const card = fences.find(({ start }) => start >= from)?.start ?? to;
  let until = Math.min(card, to);
  let after = until;
  if (over && line + over.index < card) {
    const ends = line + over.index;
    until = Math.max(from, ends);
    after = nextLine(source, end.over === CLOSING_LINE ? ends + over[0].length : ends, to);
  }
  if (end.node === null) {
    const row = nextLine(source, from, to);
    return hold && row < after ? { from, until: from, after, held: true } : { from, until: from, after: row, held: false };
  }
  const point = hold && end.over === BLANK_LINE ? POINT.exec(source.slice(from, to)) : null;
  // (One further down, under another block, is that block's; a card after it is under the tree while the point waits.)
  if (point && from + point.index < after) {
    const at = Math.min(until, from + point.index);
    return { from, until: at, after: Math.min(card, to), held: source.slice(at, Math.min(card, to)).trim() !== "" };
  }
  return { from, until, after, held: false };
}