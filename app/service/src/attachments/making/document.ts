import { cellText, fileNumbersIn, languageOf, type Problem } from "./table.ts";

/**
 * A document an Agent makes, as Word or PDF (design 2026-12-16 §1, "A document"): what the model writes is Markdown — what it already
 * writes for `.md` files — of which we read a small part ourselves: `#`–`###` headings; paragraphs with **bold**, *italic* and http(s)
 * links; bullet and numbered lists one level deep; pipe tables; a picture from the chat as `![说明](f3)` on a line of its own. Anything
 * else stays plain text: a line we do not read is shown as it was written. No code is ever run, no field, template or script is ever
 * written: a document is text, and the writers (docx.ts, pdf.ts) are given nothing else.
 *
 * Pure. Erasable TypeScript only (the making worker loads it as it is).
 */

export const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
export const PDF_MIME = "application/pdf";
/** Characters neither of a PDF's fonts can draw (at most 20, each at most two code points), said as one fact. */
export const glyphsMissing = (chars: readonly string[]): string => `PDF 里显示不出这些字：${chars.slice(0, 20).map((c) => Array.from(c).slice(0, 2).join("")).join(" ")}。去掉或换成文字再发。`;
export type DocumentKind = "docx" | "pdf";

/** A piece of text as it shows: bold, italic, or a link (http or https only). */
export interface Run {
  text: string;
  bold?: true;
  italic?: true;
  link?: string;
}
export type Block =
  | { k: "heading"; level: 1 | 2 | 3; runs: Run[] }
  /** A paragraph; a line break inside it is a `\n` in a run's text. */
  | { k: "paragraph"; runs: Run[] }
  | { k: "list"; ordered: boolean; /** The first item's number, as written (a list a paragraph interrupted goes on counting). */ start: number; items: Run[][] }
  | { k: "table"; header: Run[][]; rows: Run[][][] }
  /** A picture: the file number the model wrote (`ref`, as `f3`), and its caption. */
  | { k: "picture"; ref: string; alt: string };
export interface Doc {
  /** The first heading's text, else the file's name without its extension. */
  title: string;
  language: "zh" | "ja" | "en";
  blocks: Block[];
}

/**
 * What is stored beside a made document (`attachments.made`, migration 160): the Markdown as it was checked, its pictures' file numbers
 * written `picture:N`, and the pictures' attachments by N. A later reply is shown it with each picture's number in ITS run.
 */
export interface MadeDocument {
  kind: DocumentKind;
  content: string;
  pictures: string[];
  /** Its headings (plain, in order), worked out when it was made: what a later reply's record shows of a long one. */
  headings?: string[];
}

// --- inline -------------------------------------------------------------------------------------------------------------------

const LINK = /^https?:\/\//i;
/** What a link reads as where it cannot be a link: its words, then its address. */
export const linkText = (r: Run): string => (r.link === undefined || r.text === r.link ? r.text : `${r.text} (${r.link})`);

/** `text`'s runs: `\x` escapes, `[words](http…)`, `**bold**`, `*italic*`, `` `code` `` (as plain text); anything else as written. */
export function inline(text: string, style: { bold?: true; italic?: true } = {}): Run[] {
  const out: Run[] = [];
  const push = (r: Run) => {
    if (r.text === "") return;
    const last = out.at(-1);
    if (last && last.bold === r.bold && last.italic === r.italic && last.link === undefined && r.link === undefined) last.text += r.text;
    else out.push(r);
  };
  const re = /\\([\\`*_[\]()#+\-.!|>])|\[([^\]\n]+)\]\(([^)\s]+)\)|\*\*(.+?)\*\*|\*([^*\n]+)\*|`([^`\n]+)`/g;
  let at = 0;
  for (const m of text.matchAll(re)) {
    push({ text: text.slice(at, m.index), ...style });
    at = m.index + m[0].length;
    if (m[1] !== undefined) push({ text: m[1], ...style });
    else if (m[2] !== undefined) {
      if (LINK.test(m[3]!)) push({ text: m[2], ...style, link: m[3]! });
      else push({ text: m[0], ...style });
    } else if (m[4] !== undefined) for (const r of inline(m[4], { ...style, bold: true })) push(r);
    else if (m[5] !== undefined) for (const r of inline(m[5], { ...style, italic: true })) push(r);
    else push({ text: m[6]!, ...style });
  }
  push({ text: text.slice(at), ...style });
  return out;
}

/** The plain text of runs, as a reader of the file reads it. */
export const plainOf = (runs: readonly Run[]): string => runs.map(linkText).join("");

// --- blocks -------------------------------------------------------------------------------------------------------------------

/** A heading: one to three `#` and a space; a closing run of `#` only after a space (`# C#` is the heading C#). */
const HEADING = /^(#{1,3})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/;
const BULLET = /^\s*[-*+•・]\s+(.*)$/;
/** A numbered item: a number and `.` or `)` followed by a space (`12.50 USD` is a number, not an item), or Chinese `1、`. */
const NUMBERED = /^\s*(\d{1,3})(?:[.)．]\s+|、\s*)(.*)$/;
const PICTURE = /^!\[([^\]\n]*)\]\(\s*([^)\s]+)\s*\)$/;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const FENCE = /^\s*(```|~~~)/;
const TABLE_ROW = /^\s*\|.*\|\s*$/;
const TABLE_RULE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

/** A table row's cells: split at each `|` not escaped, the outer ones left out. */
function cells(line: string): string[] {
  const inner = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  const out: string[] = [];
  let cell = "";
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === "\\" && inner[i + 1] === "|") {
      cell += "|";
      i++;
    } else if (inner[i] === "|") {
      out.push(cell.trim());
      cell = "";
    } else cell += inner[i];
  }
  out.push(cell.trim());
  return out;
}

/** The blocks of `markdown` (the subset above). */
export function parseMarkdown(markdown: string): Block[] {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length > 0) blocks.push({ k: "paragraph", runs: inline(paragraph.join("\n")) });
    paragraph = [];
  };
  let fenced = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (FENCE.test(line)) {
      flush();
      fenced = !fenced;
      continue;
    }
    // Code is shown as the plain lines it is: nothing in it is read.
    if (fenced) {
      if (line.trim() !== "") blocks.push({ k: "paragraph", runs: [{ text: line }] });
      continue;
    }
    if (line.trim() === "" || RULE.test(line)) {
      flush();
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      flush();
      blocks.push({ k: "heading", level: heading[1]!.length as 1 | 2 | 3, runs: inline(heading[2]!) });
      continue;
    }
    const picture = PICTURE.exec(line.trim());
    if (picture) {
      flush();
      blocks.push({ k: "picture", ref: picture[2]!, alt: picture[1]!.trim() });
      continue;
    }
    if (TABLE_ROW.test(line) && i + 1 < lines.length && TABLE_RULE.test(lines[i + 1]!)) {
      flush();
      const header = cells(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && TABLE_ROW.test(lines[i]!)) rows.push(cells(lines[i++]!));
      i--;
      const width = Math.max(header.length, ...rows.map((r) => r.length));
      const pad = (r: string[]) => [...r, ...Array.from({ length: width - r.length }, () => "")];
      blocks.push({ k: "table", header: pad(header).map((c) => inline(c)), rows: rows.map((r) => pad(r).map((c) => inline(c))) });
      continue;
    }
    const bullet = BULLET.exec(line);
    const numbered = bullet ? null : NUMBERED.exec(line);
    if (bullet || numbered) {
      flush();
      const ordered = numbered !== null;
      const item = inline(bullet ? bullet[1]! : numbered![2]!);
      const start = numbered ? Number(numbered[1]) : 1;
      const last = blocks.at(-1);
      // A blank line between two items does not end a list (Markdown's loose list) — unless the next one counts from 1 again. One level deep: an indented item is an item of the same list.
      if (last?.k === "list" && last.ordered === ordered && (lines[i - 1]?.trim() !== "" || !ordered || start !== 1)) last.items.push(item);
      else blocks.push({ k: "list", ordered, start, items: [item] });
      continue;
    }
    // A quotation is shown as its words.
    paragraph.push(line.replace(/^\s*>\s?/, ""));
  }
  flush();
  return blocks;
}

/** Every text of the document in order (what its file must read back as, and what its language is told from). */
export function textsOf(blocks: readonly Block[]): string[] {
  return blocks.flatMap((b): string[] => {
    switch (b.k) {
      case "heading":
      case "paragraph":
        return [plainOf(b.runs)];
      case "list":
        return b.items.map(plainOf);
      case "table":
        return [...b.header, ...b.rows.flat()].map(plainOf);
      case "picture":
        return [];
    }
  });
}

// --- checking -----------------------------------------------------------------------------------------------------------------

export type DocumentOutcome = { ok: true; doc: Doc } | { ok: false; problems: Problem[] };

/** The most columns a document's table has: more do not fit across a page. */
export const TABLE_COLUMNS_MAX = 12;

/**
 * What the model wrote as a document's `content`, read and checked (the run's mark is out of it already): its text cleaned as a cell's is,
 * its blocks, its title (from the file's `stem` when it has no heading) and language. A document with no text and no picture
 * is not made. Its pictures are the caller's to find (send-file.ts): each is said by its own fact there.
 */
export function checkDocument(content: unknown, stem: string): DocumentOutcome {
  if (typeof content !== "string") return { ok: false, problems: [{ check: "shape", text: ".docx 和 .pdf 的内容写在 content 里，用 Markdown。" }] };
  const blocks = parseMarkdown(cellText(content));
  const texts = textsOf(blocks);
  if (!blocks.some((b) => b.k === "picture") && texts.every((t) => t.trim() === "")) return { ok: false, problems: [{ check: "empty", text: "文档是空的，没有发：content 里没有内容。" }] };
  // A table as wide as a page can show: at most `TABLE_COLUMNS_MAX` columns.
  const wide = blocks.find((b) => b.k === "table" && b.header.length > TABLE_COLUMNS_MAX);
  if (wide) return { ok: false, problems: [{ check: "shape", text: `有一张表有 ${(wide as Extract<Block, { k: "table" }>).header.length} 列，一页最多放 ${TABLE_COLUMNS_MAX} 列；列多的表用 .xlsx 发。` }] };
  const heading = blocks.find((b) => b.k === "heading");
  const title = heading ? plainOf(heading.runs).trim() : stem;
  return { ok: true, doc: { title, language: languageOf(texts), blocks } };
}

/** The pictures' file numbers in the order they appear, as `f3` (a number not written as one stays as written). */
export const pictureRefs = (doc: Doc): string[] => doc.blocks.flatMap((b) => (b.k === "picture" ? [fileNumbersIn(b.ref)[0] ?? b.ref] : []));

// --- what is stored, and shown again ------------------------------------------------------------------------------------------

/**
 * The Markdown as it is stored: as checked (cleaned), each picture line's file number written `picture:N` (N its place among the
 * document's pictures), so that the stored text names no number that meant something only in the reply that made it.
 */
export function storedContent(content: string, clean: (s: string) => string, refs: readonly string[]): string {
  const text = cellText(clean(content));
  return text.replace(/^(\s*!\[[^\]\n]*\]\(\s*)([^)\s]+)(\s*\)\s*)$/gm, (line, head: string, ref: string, tail: string) => {
    const n = refs.indexOf(fileNumbersIn(ref)[0] ?? ref);
    return n < 0 ? line : `${head}picture:${n + 1}${tail}`;
  });
}

/** The stored Markdown with each `picture:N` as `number(N)` gives it (its file number in the run reading it), or 「图片已不可用」. */
export const shownContent = (made: MadeDocument, number: (attachmentId: string) => string | null): string =>
  made.content.replace(/\(\s*picture:(\d+)\s*\)/g, (whole, n: string) => {
    const id = made.pictures[Number(n) - 1];
    const ref = id === undefined ? null : number(id);
    return ref === null ? "(图片已不可用)" : `(${ref})`;
  });

/** The stored Markdown for a person who opens the document in the app: each picture is its caption alone, in the place it stands. */
export const viewedContent = (made: MadeDocument): string => made.content.replace(/^\s*!\[([^\]\n]*)\]\(\s*picture:\d+\s*\)\s*$/gm, "\n$1\n");

/** What a chat shows under a made document's card (design §3): its title, its first three lines, and a PDF's pages. */
export interface DocumentPreview {
  title: string;
  lines: string[];
  pages?: number;
}
export const PREVIEW_LINES = 3;
const LINE_MAX = 60;
export const shorten = (s: string): string => {
  const chars = Array.from(s.replace(/\s+/g, " ").trim());
  return chars.length > LINE_MAX ? `${chars.slice(0, LINE_MAX - 1).join("")}…` : chars.join("");
};

export function documentPreview(doc: Doc, pages?: number): DocumentPreview {
  const lines: string[] = [];
  const titleBlock = doc.blocks.find((b) => b.k === "heading");
  for (const b of doc.blocks) {
    if (lines.length >= PREVIEW_LINES) break;
    if (b === titleBlock) continue;
    if (b.k === "heading" || b.k === "paragraph") lines.push(...plainOf(b.runs).split("\n"));
    else if (b.k === "list") lines.push(...b.items.map((item, i) => `${b.ordered ? `${b.start + i}.` : "•"} ${plainOf(item)}`));
    else if (b.k === "table") lines.push(...[b.header, ...b.rows].map((row) => row.map(plainOf).join(" | ")));
  }
  return { title: shorten(doc.title), lines: lines.filter((l) => l.trim() !== "").slice(0, PREVIEW_LINES).map(shorten), ...(pages === undefined ? {} : { pages }) };
}

/** The facts of what a new document changes of an earlier one, counted by us: sections, and blocks kept, changed or added. */
export function documentChanges(earlier: string, next: string): string[] {
  const key = (b: Block): string => `${b.k}:${b.k === "picture" ? b.alt : textsOf([b]).join("|")}`;
  const before = parseMarkdown(earlier);
  const after = parseMarkdown(next);
  const pool = new Map<string, number>();
  for (const b of after) pool.set(key(b), (pool.get(key(b)) ?? 0) + 1);
  const gone: Block[] = [];
  for (const b of before) {
    const n = pool.get(key(b)) ?? 0;
    if (n > 0) pool.set(key(b), n - 1);
    else gone.push(b);
  }
  const added = [...pool.values()].reduce((a, n) => a + n, 0);
  const facts: string[] = [];
  const headings = (bs: Block[]) => bs.filter((b): b is Extract<Block, { k: "heading" }> => b.k === "heading").map((b) => plainOf(b.runs).trim());
  const lostSections = headings(before).filter((h) => !headings(after).includes(h));
  const newSections = headings(after).filter((h) => !headings(before).includes(h));
  if (newSections.length > 0) facts.push(`多了${newSections.slice(0, 3).map((h) => `「${shorten(h)}」`).join("")}${newSections.length > 1 ? ` ${newSections.length} 节` : "一节"}`);
  if (lostSections.length > 0) facts.push(`少了${lostSections.slice(0, 3).map((h) => `「${shorten(h)}」`).join("")}${lostSections.length > 1 ? ` ${lostSections.length} 节` : "一节"}`);
  const goneOther = gone.filter((b) => b.k !== "heading");
  if (goneOther.length === 0) facts.push(`原来的 ${before.length} 段都在`);
  else facts.push(`原来的 ${before.length} 段里有 ${goneOther.length} 段改了或删了，比如「${shorten(textsOf([goneOther[0]!]).join(" ") || "图片")}」`);
  if (added > 0) facts.push(`新写了 ${added} 段`);
  return facts;
}
