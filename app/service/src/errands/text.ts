import { codeRanges } from "../agents/mentions.ts";
import { uncalled } from "../agents/tools/elsewhere.ts";
import { withoutAddresses } from "../agents/tools/web/text.ts";

/**
 * Errands (托办): text helpers both lanes share (docs/design/2026-11-28-errands-plan.md, Step 0, Task 0.3). Pure functions; nothing here
 * reads the database or logs.
 */

/** The four pairs of quotation marks, and no other: opening mark → its closing mark (the ASCII double quote closes itself). */
const PAIRS: ReadonlyMap<string, string> = new Map([
  ["「", "」"],
  ["『", "』"],
  ["“", "”"],
  ['"', '"'],
]);

/** A block-quoted line: its first character after optional spaces or tabs is `>`. */
const BLOCK_QUOTE = /^[ \t]*>/;

/**
 * `text` without what it quotes: every span between a pair of exactly these four — 「…」, 『…』, “…”, "…" (the ASCII double quote paired
 * in order of appearance) — removed with its marks; nested pairs go with the outermost; an opening mark nothing closes removes nothing.
 * Then every block-quoted line (its first character after optional spaces or tabs is `>`) outside a code block (agents/mentions.ts
 * `codeRanges`) goes, with its line break. What remains keeps its line breaks.
 */
export function withoutQuoted(text: string): string {
  let out = "";
  let at = 0;
  while (at < text.length) {
    const ch = text[at]!;
    const close = PAIRS.get(ch);
    if (close === undefined) {
      out += ch;
      at++;
      continue;
    }
    const end = spanEnd(text, at);
    if (end === -1) {
      // Nothing closes it: the mark is text, and what follows it is read on.
      out += ch;
      at++;
    } else {
      at = end + 1;
    }
  }
  return withoutBlockQuotes(out);
}

/** The index of the mark that closes the span opened at `start` (nested pairs inside it closed first), or -1 when nothing closes it. */
function spanEnd(text: string, start: number): number {
  const expected: string[] = [PAIRS.get(text[start]!)!];
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === expected[expected.length - 1]) {
      expected.pop();
      if (expected.length === 0) return i;
      continue;
    }
    const close = PAIRS.get(ch);
    if (close !== undefined) expected.push(close);
  }
  return -1;
}

function withoutBlockQuotes(text: string): string {
  const code = codeRanges(text);
  const inCode = (at: number) => code.some(([from, to]) => at >= from && at < to);
  let out = "";
  let at = 0;
  while (at < text.length) {
    const newline = text.indexOf("\n", at);
    const end = newline === -1 ? text.length : newline + 1;
    const line = text.slice(at, end);
    const quote = BLOCK_QUOTE.exec(line);
    if (!(quote && !inCode(at + quote[0].length - 1))) out += line;
    at = end;
  }
  return out;
}

/** `text` with no address and no `@` that calls anyone: `uncalled(withoutAddresses(text))`. */
export function withoutLinksAndCalls(text: string): string {
  return uncalled(withoutAddresses(text));
}
