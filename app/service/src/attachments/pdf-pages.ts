import { inflateSync } from "node:zlib";

/**
 * How many pages a PDF has, counted from its bytes: what a vendor bills a PDF by (metering/prices.ts `pdfTokens`). Every page is an
 * object with `/Type /Page`, written plainly or packed with others in an object stream (PDF 1.5 on), which is inflated here. Nothing of
 * the file is drawn or run, and it stays one pass: a stream's bytes are stepped over once read. A file saved again over itself
 * may hold an older copy of a page and count it twice; one that hides its pages is counted as too few, as its size could mislead before.
 */

/** How much of the object streams may be inflated in all. Each counts as `STREAM_LEAST` at least, so that very many tiny ones end too. */
const INFLATED_MAX = 16 * 1024 * 1024;
const STREAM_LEAST = 4 * 1024;
/** An object stream's dictionary is short: how far it is looked for before and after its type. */
const DICTIONARY_REACH = 1024;

const PAGE = /\/Type\s{0,8}\/Page(?![\w#-])/g;

/** The pages of `data`; null when they cannot be told (none is found, or a stream that may hold some cannot be opened: an encrypted file). */
export function pdfPages(data: Uint8Array): number | null {
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const text = bytes.toString("latin1");
  const types = /\/Type\s{0,8}\/(Page|ObjStm)(?![\w#-])/g;
  let pages = 0;
  let room = INFLATED_MAX;
  for (let found = types.exec(text); found !== null; found = types.exec(text)) {
    if (found[1] === "Page") {
      pages++;
      continue;
    }
    const after = text.slice(types.lastIndex, types.lastIndex + DICTIONARY_REACH);
    const opening = /stream\r?\n/.exec(after);
    if (opening === null) return null;
    const before = text.slice(Math.max(0, found.index - DICTIONARY_REACH), found.index);
    const dictionary = before.slice(before.lastIndexOf("obj") + 1) + after.slice(0, opening.index);
    // Not packed: its objects are read where they are.
    if (!dictionary.includes("/Filter")) continue;
    if (!/\/Filter\s{0,8}\[?\s{0,8}\/(?:FlateDecode|Fl)\s{0,8}[\]/>]/.test(dictionary) || dictionary.includes("/Predictor") || room <= 0) return null;
    const start = types.lastIndex + opening.index + opening[0].length;
    const end = text.indexOf("endstream", start);
    if (end < 0) return null;
    let objects: Buffer;
    try {
      objects = inflateSync(bytes.subarray(start, end), { maxOutputLength: room });
    } catch {
      return null;
    }
    room -= Math.max(objects.length, STREAM_LEAST);
    pages += objects.toString("latin1").match(PAGE)?.length ?? 0;
    types.lastIndex = end;
  }
  return pages === 0 ? null : pages;
}
