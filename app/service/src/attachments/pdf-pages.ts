import { inflateSync } from "node:zlib";

/**
 * How many pages a PDF has, told from its bytes: what a vendor bills a PDF by (metering/prices.ts `pdfTokens`). The root of its page tree
 * says it: the biggest `/Count` of a `/Type /Pages` dictionary. Where there is none, its page objects (`/Type /Page`) are counted — never
 * where there is one: a file saved over itself (a signed form) holds every page it changed once more. Both are written plainly or packed
 * with others in an object stream (PDF 1.5 on), which is inflated here. Nothing of the file is drawn or run, and it stays one pass: every
 * other stream is stepped over.
 */

/** How much of the object streams may be inflated in all. Each counts as `STREAM_LEAST` at least, so that very many tiny ones end too. */
const INFLATED_MAX = 16 * 1024 * 1024;
const STREAM_LEAST = 4 * 1024;
/** Dictionaries open at once: a page tree's stands in none or few. */
const DEPTH_MAX = 32;
/** Brackets, objects and names read in all: many times what a file of 10 MB holds, and under a second. */
const TOKENS_MAX = 1_000_000;

const TOKENS = String.raw`<<|>>|\bobj\b|(?<!end)stream\r?\n|/Type\s{0,8}/(Pages?|ObjStm)(?![\w#-])|/Count\s{1,8}(\d{1,9})(?![\d.]|\s{1,8}\d{1,5}\s{1,8}R\b)`;

/** What was found so far: page objects, and the biggest `/Count` of a page tree's dictionary (0: none). `read`: the tokens read. */
interface Found {
  pages: number;
  count: number;
  read: number;
}

/**
 * Reads `text`'s dictionaries into `found`. `stream(from, dictionary)` is told where each stream's bytes begin, with the text of its object
 * before them, and says where to read on; null: the file's pages cannot be told. False then.
 */
function read(text: string, found: Found, stream: (from: number, dictionary: string) => number | null): boolean {
  const tokens = new RegExp(TOKENS, "g");
  let open: Array<{ tree: boolean; count: number }> = [];
  const close = (d: { tree: boolean; count: number }): void => {
    if (d.tree) found.count = Math.max(found.count, d.count);
  };
  /** Where the object being read began, or its last stream ended: no part of the text is given twice. */
  let begun = 0;
  for (let t = tokens.exec(text); t !== null; t = tokens.exec(text)) {
    if (++found.read > TOKENS_MAX) return false;
    const top = open.at(-1);
    if (t[0] === "<<") {
      if (open.length < DEPTH_MAX) open.push({ tree: false, count: 0 });
    } else if (t[0] === ">>") {
      if (top !== undefined) close(open.pop()!);
    } else if (t[2] !== undefined) {
      if (top !== undefined) top.count = Number(t[2]);
    } else if (t[1] === "Page") found.pages++;
    else if (t[1] === "Pages") {
      if (top !== undefined) top.tree = true;
    } else if (t[0] === "obj") {
      // (Brackets inside a string may have left one open.)
      open.forEach(close);
      open = [];
      begun = t.index;
    } else if (t[1] === undefined) {
      const next = stream(tokens.lastIndex, text.slice(begun, t.index));
      if (next === null) return false;
      tokens.lastIndex = next;
      begun = next;
    }
  }
  open.forEach(close);
  return true;
}

/** The pages of `data`; null when they cannot be told (none is found, or a stream that may hold some cannot be opened). */
export function pdfPages(data: Uint8Array): number | null {
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const text = bytes.toString("latin1");
  const found: Found = { pages: 0, count: 0, read: 0 };
  let room = INFLATED_MAX;
  /** Where the next `endstream` stands, from the last place asked (-1: none is left): each is looked for once. */
  let ends = 0;
  const told = read(text, found, (from, dictionary) => {
    if (ends >= 0 && ends < from) ends = text.indexOf("endstream", from);
    const end = ends;
    if (!/\/Type\s{0,8}\/ObjStm(?![\w#-])/.test(dictionary)) return end < 0 ? from : end;
    if (end < 0) return null;
    // Not packed: its objects are read where they are.
    if (!dictionary.includes("/Filter")) return from;
    if (!/\/Filter\s{0,8}\[?\s{0,8}\/(?:FlateDecode|Fl)\s{0,8}[\]/>]/.test(dictionary) || dictionary.includes("/Predictor") || room <= 0) return null;
    let objects: Buffer;
    try {
      objects = inflateSync(bytes.subarray(from, end), { maxOutputLength: room });
    } catch {
      return null;
    }
    room -= Math.max(objects.length, STREAM_LEAST);
    return read(objects.toString("latin1"), found, (at) => at) ? end : null;
  });
  return told ? found.count || found.pages || null : null;
}

/** Whether `data` is locked (its trailer names how it is encrypted): a vendor takes no such file, with a password to open it or without. */
export const pdfLocked = (data: Uint8Array): boolean =>
  /\/Encrypt\s{0,8}(?:<<|\d{1,10}\s{1,8}\d{1,5}\s{1,8}R\b)/.test(Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("latin1"));
