import { analyse } from "chardet";
import { ReadError, type Emitter } from "./scan.ts";

/**
 * Text in an old encoding, in the reading child (design 2026-12-09 §5): GB18030 (and GBK, which it contains), Big5, Shift_JIS or
 * EUC-KR. chardet scores the bytes — the same prefix whatever page is asked, so every page gets the same decoding. Only chardet's
 * own first choice can be taken, and only when it is one of the four, the whole prefix decodes with `TextDecoder(…, { fatal: true })`
 * (a character split at the cut is dropped, nothing else) and reads as text by `fileText`'s rule, and no other of the four that also
 * decodes — nor, when there is none, chardet's score for no evidence at all — comes within `ENCODING_MARGIN` of it. Otherwise the file
 * is refused, never guessed: a damaged file is not read as the next guess (chardet still ranks its own encoding first, and the
 * strict decode fails). Bytes with NUL are not a document; UTF-16 and UTF-32 are an encoding not recognised here.
 */

/** chardet's names for the four, and Node's labels. */
const ENCODINGS: Readonly<Record<string, string>> = { GB18030: "gb18030", Big5: "big5", Shift_JIS: "shift_jis", "EUC-KR": "euc-kr" };
/**
 * How far the best candidate must score above the next (tests/reading-encoding.test.ts, tuned on its corpus A): the right encoding
 * scores 100 from 16 characters on; the best wrong one that also decodes, up to 87 (EUC-KR, for 4 MB of GBK).
 */
export const ENCODING_MARGIN = 10;
/** What chardet scores a multi-byte encoding it found no evidence for. */
const NO_EVIDENCE = 10;

/** Control characters other than the white space text files use: at most 1 in 100 (runtime/context.ts `fileText`'s rule). */
const STRAY_CONTROLS = /(?![\t\n\r\f])\p{Cc}/gu;
function readsAsText(s: string): boolean {
  if (s === "") return false;
  const stray = s.match(STRAY_CONTROLS)?.length ?? 0;
  if (stray === 0) return true;
  let n = 0;
  for (const _ of s) n++;
  return stray * 100 <= n;
}

/** Decodes `bytes` (all of the file when `complete`, else its prefix) and emits the text, or refuses it. */
export function readText(bytes: Uint8Array, complete: boolean, out: Emitter): void {
  const b0 = bytes[0];
  const b1 = bytes[1];
  if ((b0 === 0xff && b1 === 0xfe) || (b0 === 0xfe && b1 === 0xff) || (b0 === 0 && b1 === 0 && bytes[2] === 0xfe && bytes[3] === 0xff)) {
    throw new ReadError("encoding", "UTF-16 or UTF-32");
  }
  if (bytes.includes(0)) throw new ReadError("not_document", "binary");
  /** The text in `name`'s encoding, or null when it is not one of the four, does not decode strictly, or does not read as text. */
  const as = (name: string): string | null => {
    const label = ENCODINGS[name];
    if (label === undefined) return null;
    try {
      const text = new TextDecoder(label, { fatal: true }).decode(bytes, { stream: !complete });
      return readsAsText(text) ? text : null;
    } catch {
      return null;
    }
  };
  const [first, ...rest] = analyse(bytes);
  const text = first === undefined ? null : as(first.name);
  if (first === undefined || text === null) throw new ReadError("encoding", "not one of the four, or not decoding as it");
  let next = NO_EVIDENCE;
  for (const other of rest) {
    if (other.confidence > next && first.confidence - other.confidence <= ENCODING_MARGIN && as(other.name) !== null) next = other.confidence;
  }
  if (first.confidence - next <= ENCODING_MARGIN) throw new ReadError("encoding", "no encoding stands out");
  out.emit(text);
}
