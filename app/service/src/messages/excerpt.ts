import { oneLine } from "../agents/runtime/prompt.ts";
import { cutToWeight, lastToWeight, weight } from "../metering/tokens.ts";
import { placesOf } from "./search.ts";

/** An excerpt is at most this heavy (metering/tokens.ts `weight`): a cut around what matched. */
export const EXCERPT_MAX_WEIGHT = 200;
/** Of a cut excerpt, at most this much comes before what matched. */
const EXCERPT_BEFORE_WEIGHT = 60;
/** What marks where an excerpt was cut. */
export const ELLIPSIS = "…";

/**
 * Where to cut `line` (on one line) so that the most of `words`, the likeliest first, are shown together: the place of one of them from
 * which on the most different ones are in what an excerpt shows (`excerptWindow`). Of equal places the one with the likelier word, then the
 * first; -1 when none is there. (A word of the matter stands all over a long text: the first place of any one of them is seldom the sentence
 * that is asked about.)
 */
export function thickest(line: string, words: readonly string[]): number {
  const places = words.flatMap((word, i) => placesOf(line, word).map((at) => ({ at, i, before: 0 }))).sort((a, b) => a.at - b.at || a.i - b.i);
  // What the line weighs up to each place, in bytes (three to a weight).
  let [read, bytes] = [0, 0];
  for (const place of places) {
    bytes += Buffer.byteLength(line.slice(read, place.at));
    [read, place.before] = [place.at, bytes];
  }
  const room = 3 * (EXCERPT_MAX_WEIGHT - EXCERPT_BEFORE_WEIGHT - 2 * weight(ELLIPSIS));
  const held = words.map(() => 0);
  let best = { at: -1, different: 0, likeliest: words.length };
  for (let from = 0, to = 0; from < places.length; from++) {
    while (to < places.length && places[to]!.before - places[from]!.before <= room) held[places[to++]!.i]!++;
    const [different, likeliest] = [held.filter((n) => n > 0).length, held.findIndex((n) => n > 0)];
    if (different > best.different || (different === best.different && likeliest < best.likeliest)) best = { at: places[from]!.at, different, likeliest };
    held[places[from]!.i]!--;
  }
  return best.at;
}

/**
 * `text` on one line, and when heavier than `EXCERPT_MAX_WEIGHT` cut around `at` — where the words are in that line
 * (`matchAt`; at most 0, or past its end: from its start). What a whisper keeps of a hit is that place, not the words
 * (agents/tools/elsewhere.ts): its excerpt is cut so again when it is read.
 */
export function excerptAt(text: string, at: number): string {
  return shownOf(excerptWindow(text, at));
}

/** What a window shows: its part of the line with an ellipsis where it was cut — the one assembly of `excerptAt` and of a whisper hit (agents/tools/elsewhere.ts). */
export function shownOf(w: { line: string; start: number; end: number; head: boolean; tail: boolean }): string {
  return (w.head ? ELLIPSIS : "") + w.line.slice(w.start, w.end) + (w.tail ? ELLIPSIS : "");
}

/**
 * Where `excerptAt` cuts: the line, the part of it shown (`start` to `end`, UTF-16 indexes into `line`) and whether an ellipsis
 * stands before and after it. The one place the cut is decided: `excerptAt` is made of it, and whoever has to follow the cut with
 * ranges (a hit's mentions, agents/tools/elsewhere.ts) reads the same numbers.
 */
export function excerptWindow(text: string, at: number): { line: string; start: number; end: number; head: boolean; tail: boolean } {
  const line = oneLine(text);
  if (weight(line) <= EXCERPT_MAX_WEIGHT) return { line, start: 0, end: line.length, head: false, tail: false };
  if (at <= 0 || at >= line.length) return { line, start: 0, end: cutToWeight(line, EXCERPT_MAX_WEIGHT - weight(ELLIPSIS)).length, head: false, tail: true };
  const before = lastToWeight(line.slice(0, at), EXCERPT_BEFORE_WEIGHT);
  const head = before.length < at;
  const shownHead = head ? ELLIPSIS + before : before;
  const rest = cutToWeight(line.slice(at), EXCERPT_MAX_WEIGHT - weight(shownHead) - weight(ELLIPSIS));
  return { line, start: at - before.length, end: at + rest.length, head, tail: at + rest.length < line.length };
}
