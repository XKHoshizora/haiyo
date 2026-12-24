// Where in a text an `@name` names nobody, because it is a piece of an address. One rule for the service, which decides who a sent message
// means (app/service/src/agents/mentions.ts), and the web client, which marks and offers names while one is written
// (app/web/src/data/mentions.js). Both test suites assert address-cases.json. (What a link opens is another question: addresses.mjs.)

/**
 * The addresses of a text, in which an `@name` is part of the address and names nobody (fix round 1, I-3: a name inside
 * an address is not someone being addressed): a URL — a scheme and `://`, or `www.`, then everything up to white space,
 * `<` `>` or a Chinese or Japanese mark (，。、）」“…, which nobody puts a space before: addresses.mjs ends a link there
 * too) — and a Markdown link's target, `](` up to its `)` or white space. (An `@` right after `/` is an address too,
 * wherever it is: `inAddress`.) A scheme is tried only where a run of its characters begins (the lookbehind), so
 * a long run of letters is passed once: linear in the text (fix round 2, I-4; it was tried at every character of a run,
 * to the run's end each time).
 *
 * (The lookbehind needs Safari 16.4 / iOS 16.4, Chrome and Edge 62, Firefox 78; the web build's target is the floor, its README.)
 */
export const ADDRESS_PATTERN = /(?:(?<![A-Za-z0-9+.-])[A-Za-z][A-Za-z0-9+.-]*:\/\/|www\.)[^\s<>\u2010-\u2027\u3001-\u3003\u3008-\u3011\u3014-\u301f\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65]*|\]\([^)\s]*/g;

/**
 * `text` with every character of `taken` (the picked tags' ranges, `[start, end)`) as `_`: a tag's own text is never read as an
 * address — a person named `www.anna` or `a://b` is picked like anyone, the tag is decided by its id (tidy round, m-6) — while an
 * address that runs into a tag still holds it (`_` is no scheme character, no white space, no `<` `>` `)`). Ranges are
 * clamped to the text.
 */
function withTagsHidden(text, taken) {
  if (taken.length === 0) return text;
  let out = "";
  let at = 0;
  for (const [a, b] of [...taken].sort((x, y) => x[0] - y[0])) {
    const from = Math.max(a, at);
    const to = Math.min(b, text.length);
    if (to <= from) continue;
    out += text.slice(at, from) + "_".repeat(to - from);
    at = to;
  }
  return out + text.slice(at);
}

/** The addresses of `text` (`ADDRESS_PATTERN`) as `[start, end)`, in order; the text of `taken` (picked tags) is never read as one. */
export const addressRanges = (text, taken = []) => [...withTagsHidden(text, taken).matchAll(ADDRESS_PATTERN)].map((m) => [m.index, m.index + m[0].length]);

/**
 * Whether `[start, start + length)` of `text` is part of an address: right after a `/` (`example.org/@anna`), or
 * overlapping one of `ranges` (the text's `addressRanges`, found once for all its mentions).
 */
export const inAddress = (text, start, length, ranges) => text[start - 1] === "/" || ranges.some(([a, b]) => start < b && start + length > a);
