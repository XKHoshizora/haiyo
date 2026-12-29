import { addressesIn, type GivenLinks } from "../messages/links.ts";
import type { BuiltContext, LoadedContext } from "./context.ts";
import { READ_FILE } from "./tools/file.ts";
import { SEARCH_MESSAGES } from "./tools/search-words.ts";
import { SEARCH_WEB } from "./tools/web/words.ts";

/**
 * WHAT A RUN HAS READ: whether any of it is somebody else's text, and the addresses that stood in it. One condition, worked out here
 * alone, for the two things that can carry something out with a reply: which of its links can be tapped (messages/links.ts `linkFields`)
 * and how strictly its web searches are held to its owner's notes (tools/web/tool.ts). Somebody else's text may ask for anything, and a
 * model may do it; while such a text is in sight, less can leave.
 *
 * `foreign`: the run has read something its owner did not write — a file's content (whoever sent it: people pass files on), a web page, a
 * report or a passage handed to it, another person's or another Agent's line, what the owner forwarded, a summary of such lines. The owner's own words, their
 * notes, this Agent's earlier replies and the service's own facts are not.
 * `texts`: those texts. What stands in them is no secret of the owner's: a query may hold it.
 * `addresses`: every web address in what the run was given, its owner's lines and notes included, as a link opens it — but none from the
 * Agent's own earlier replies, which nobody gave it.
 *
 * In memory, for the run alone: never stored, never logged. (An external run's is kept as marks no address can be read from:
 * external/tokens.ts.)
 */
export interface Given {
  foreign: boolean;
  readonly texts: string[];
  readonly addresses: Set<string>;
}

const readAddresses = (given: Given, text: string): void => {
  for (const { href } of addressesIn(text)) given.addresses.add(href);
};
/** `text` is somebody else's, and the run has it before it. */
function readForeign(given: Given, text: string): void {
  given.foreign = true;
  given.texts.push(text);
  readAddresses(given, text);
}

/** Nothing read yet. */
export const nothingGiven = (): Given => ({ foreign: false, texts: [], addresses: new Set() });
/** A line of the conversation, `others`: with somebody else's words in it (`ContextEntry.others`). */
export const readLine = (given: Given, text: string, others: boolean): void => (others ? readForeign : readAddresses)(given, text);
/** What a post asks of it. */
export const linksOf = (given: Given): GivenLinks => ({ foreign: given.foreign, has: (href) => given.addresses.has(href) });

/** Every string a value holds, a line each. */
function wordsOf(value: unknown): string {
  if (typeof value === "string") return value;
  return typeof value === "object" && value !== null ? Object.values(value).map(wordsOf).filter((s) => s !== "").join("\n") : "";
}
const listOf = (output: unknown, key: string): unknown[] => {
  const held = typeof output === "object" && output !== null ? (output as Record<string, unknown>)[key] : undefined;
  return Array.isArray(held) ? held : [];
};

/**
 * What the request a run begins with carries, read from what was made of it (`BuiltContext.stamps`: each line as it was written, each
 * file with whether its content went). `loaded.entries` say whose line it is (`ContextEntry.others`). `passages`: the texts of others that
 * its system text holds — a passage it tells, reports handed to it, an errand's thread. The summary of a group is made of everybody's
 * lines; the one of the Agent's `own` conversation, of its owner's, and of what they forwarded there (`Summary.foreign`).
 */
export function givenOf(loaded: Pick<LoadedContext, "entries" | "system" | "summary">, context: Pick<BuiltContext, "messages" | "stamps">, own: boolean, passages: readonly string[]): Given {
  const given = nothingGiven();
  readAddresses(given, loaded.system.text);
  for (const passage of passages) if (passage !== "") readForeign(given, passage);
  if (loaded.summary !== null && (!own || loaded.summary.foreign)) readForeign(given, wordsOf(loaded.summary.items));
  for (const stamp of context.stamps) {
    if (stamp.role !== "user") continue;
    const { others = false, before = "", day } = loaded.entries[stamp.at] ?? {};
    const files = new Set(stamp.files.map((f) => f.content));
    for (const part of stamp.parts) {
      if (files.has(part)) {
        if (part.type === "text") readForeign(given, part.text);
        else given.foreign = true;
      } else if (part.type === "text" && part.text !== day?.line) {
        // (Older words put before the message hold the Agent's own earlier replies, whose addresses nobody gave it.)
        readLine(given, before !== "" && part.text.startsWith(before) ? part.text.slice(before.length) : part.text, others);
      }
    }
  }
  // An earlier reply's own calls come back beside it: a web page's excerpts, an errand's reports.
  for (const turn of context.messages) for (const part of turn.parts) if (part.type === "tool-result") {
    for (const key of ["excerpts", "reports"]) for (const held of listOf(part.output, key)) readForeign(given, wordsOf(held));
  }
  return given;
}

/** What a tool's result put before the run once it had begun (port/tools.ts): a file's page, web pages, the lines a search found (`mine`: said by its owner or the Agent). */
export function readResult(given: Given, tool: string, output: unknown, mine: (who: string) => boolean): void {
  if (tool === READ_FILE) {
    const text = typeof output === "object" && output !== null ? (output as { text?: unknown }).text : undefined;
    if (typeof text === "string") readForeign(given, text);
  } else if (tool === SEARCH_WEB) {
    for (const page of listOf(output, "results")) readForeign(given, wordsOf(page));
  } else if (tool === SEARCH_MESSAGES) {
    // (What was said before and after a line is somebody's too, and not always of whoever said the line.)
    for (const { said_before, said_after, ...line } of listOf(output, "results") as Array<{ who?: unknown; said_before?: Array<{ who?: unknown }>; said_after?: Array<{ who?: unknown }> }>) {
      for (const said of [line, ...(said_before ?? []), ...(said_after ?? [])]) readLine(given, wordsOf(said), !mine(String(said.who ?? "")));
    }
  }
}
