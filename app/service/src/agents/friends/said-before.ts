import { bigrams, overlap } from "../../memory/sort.ts";

/**
 * In a group of Agents, what several of them have said is not put before the next one again and again. A model writes on in the manner of
 * what it reads: a reminder that stood under five answers comes out under the sixth, for days, whatever its instructions say about it (seen
 * on acceptance 2026-12-23; docs/acceptance/agent-friends/group-old-matter.md). So a sentence that already stood under `SAID_BEFORE` earlier
 * lines of Agents is left out of the later ones. It stands where it was said first, as old as it is.
 *
 * Only what a model reads: the chat itself, the summary and what people see are as they were written. A person's words are never touched. A
 * line that says nothing else is left whole (an Agent that only agreed did speak), and so is a text that is being worked on — a draft, a
 * list, a table, code — which comes back with a few words changed and is of no use in pieces.
 */

/** Under how many earlier lines a sentence must have stood. */
const SAID_BEFORE = 2;
/** More such sentences than these in one line: a text being worked on, not a reminder under an answer. */
const A_REMINDER = 3;
/** The shortest sentence looked at (letters and digits): below it, 「你呢？」 and 「我也觉得」 are how people talk. */
const LONG_ENOUGH = 10;
/** How much of its letter pairs two sentences share when they say the same (Dice, 0 to 1). */
const SAME_FROM = 0.6;

/** A text's sentences with what stands between them, so that joining them gives the text again. */
const sentences = (text: string): string[] =>
  text.match(/[^\n。！？!?]*?(?:[。！？!?]+["”’」』）)]*|(?<=\p{L})\.(?=\s)|\n+|$)/gu)?.filter((s) => s !== "") ?? [];

const lettersOf = (s: string): number => (s.match(/[\p{L}\p{N}]/gu) ?? []).length;

/** A line of a list, a table, a quote or a heading. */
const IN_A_FORM = /^\s*(?:[-*+•|>#]|\d+[.、)）])/u;

/** The lines' texts, oldest first, each without the sentences several Agents' lines among them said before. */
export function saidOnce(lines: ReadonlyArray<{ agent: boolean; text: string }>): string[] {
  const said: Array<Array<Set<string>>> = [];
  return lines.map(({ agent, text }) => {
    if (!agent) return text;
    const mine: Array<Set<string>> = [];
    let again = 0;
    const kept = sentences(text).filter((s) => {
      if (lettersOf(s) < LONG_ENOUGH || IN_A_FORM.test(s)) return true;
      const pairs = bigrams(s);
      mine.push(pairs);
      if (said.filter((line) => line.some((before) => overlap(before, pairs) >= SAME_FROM)).length < SAID_BEFORE) return true;
      again++;
      return false;
    });
    said.push(mine);
    const rest = kept.join("").trim();
    return again === 0 || again > A_REMINDER || text.includes("```") || lettersOf(rest) === 0 ? text : rest;
  });
}
