// Where a text may be cut: never inside what a person sees as one character (an emoji with its skin tone, a family, a flag, a letter with its
// marks), by Intl.Segmenter; where there is none, never inside a surrogate pair, before what joins the character before it, or after a joiner.
// Imports nothing: the chat list's preview needs it (ui/markdownPreview.js), and a reply being written (ui/reveal.js).

export const isHigh = (c) => c >= 0xd800 && c <= 0xdbff;
const isLow = (c) => c >= 0xdc00 && c <= 0xdfff;

/** Joins the character before it: a combining mark, a joiner, an emoji modifier, a tag, a Hangul vowel or final jamo. */
const JOINS_PREVIOUS = /[\p{M}\u200D\u1160-\u11FF\uD7B0-\uD7FF\u{1F3FB}-\u{1F3FF}\u{E0020}-\u{E007F}]/uy;
/** Joins the character after it: the zero width joiner and the common viramas (a conjunct). */
const JOINS_NEXT = new Set([0x200d, 0x094d, 0x09cd, 0x0a4d, 0x0acd, 0x0b4d, 0x0bcd, 0x0c4d, 0x0ccd, 0x0d4d, 0x0dca, 0x1039, 0x17d2]);
const isRegional = (cp) => cp >= 0x1f1e6 && cp <= 0x1f1ff;

function codePointBefore(text, i) {
  if (i <= 0) return -1;
  const c = text.charCodeAt(i - 1);
  if (isLow(c) && i >= 2 && isHigh(text.charCodeAt(i - 2))) return text.codePointAt(i - 2);
  return c;
}

/** Whether the regional indicator at `i` is the second of a pair (an odd run of them ends just before it). */
function secondOfPair(text, i) {
  let run = 0;
  let at = i;
  while (run < 32) {
    const cp = codePointBefore(text, at);
    if (!isRegional(cp)) break;
    run += 1;
    at -= 2;
  }
  return run % 2 === 1;
}

/** The grapheme segmenter: made once where there is one (null where there is none); `setGraphemes`: tests. */
let graphemes;
function segmenter() {
  if (graphemes === undefined) {
    try {
      graphemes = typeof Intl === "object" && typeof Intl.Segmenter === "function" ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;
    } catch {
      graphemes = null;
    }
  }
  return graphemes;
}
/** Replaces the grapheme segmenter (tests): one, null (the rules below), or undefined (the platform's again). */
export function setGraphemes(value) {
  graphemes = value;
}

/**
 * `end`, moved on to the end of the grapheme it falls in. `from` is a boundary already (shown), so only what lies
 * between it and a little past `end` is segmented: work for the characters added, not for the text.
 */
export function graphemeEnd(text, from, end, limit) {
  const segments = segmenter();
  if (!segments) return clusterEnd(text, end, limit);
  for (let ahead = 32; ; ahead *= 4) {
    const stop = Math.min(limit, end + ahead);
    const hit = segments.segment(text.slice(from, stop)).containing(end - from);
    if (!hit || hit.index === end - from) return end;
    const after = from + hit.index + hit.segment.length;
    // (A grapheme that reaches the end of the piece may go on past it: look further, up to a bound.)
    if (after < stop || stop === limit || ahead >= 512) return after;
  }
}

/** The first `count` characters of `text` (code points), and the rest of the last one as a person sees it: an emoji keeps its skin tone. */
export function firstChars(text, count) {
  let end = 0;
  for (let n = 0; n < count && end < text.length; n += 1) end += text.codePointAt(end) > 0xffff ? 2 : 1;
  return end === 0 || end === text.length ? text.slice(0, end) : text.slice(0, graphemeEnd(text, 0, end, text.length));
}

/** `end`, moved on past whatever joins the character before it (bounded by `limit`), where there is no segmenter. */
function clusterEnd(text, end, limit) {
  let i = end;
  while (i < limit && i > 0) {
    const c = text.charCodeAt(i);
    const before = text.charCodeAt(i - 1);
    if ((isLow(c) && isHigh(before)) || (c === 0x0a && before === 0x0d)) {
      i += 1;
      continue;
    }
    const cp = text.codePointAt(i);
    const size = cp > 0xffff ? 2 : 1;
    JOINS_PREVIOUS.lastIndex = i;
    const prev = codePointBefore(text, i);
    if (JOINS_PREVIOUS.test(text) || (cp >= 0x80 && JOINS_NEXT.has(prev)) || (isRegional(cp) && secondOfPair(text, i))) {
      i += size;
      continue;
    }
    break;
  }
  return Math.min(i, limit);
}
