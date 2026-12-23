import { withoutQuoted } from "../../errands/text.ts";
import { searchRows, type FoundRows } from "../../messages/search.ts";
import { weight } from "../../metering/tokens.ts";
import type { ToolSpec } from "../../models/gateway.ts";
import type { ToolOutcome } from "../runtime/port.ts";
import { cleanText, TOOL_MATERIAL } from "../runtime/prompt.ts";
import { siteDateTime, siteWeekday, zoneOf } from "./clock.ts";
import type { RunScope, ToolDeps } from "./index.ts";
import { excerpt, matchAt, NOT_FOUND, onlySince, QUERY_MAX_WEIGHT, SEARCH_RESULTS_MAX, timedOut } from "./search.ts";
import { QUERY_TOO_LONG, QUERY_TOO_SHORT, SEARCH_TIMEOUT } from "./search-words.ts";

/**
 * Errands (B4b; v2 §3.2): `search_own_words`, the one tool of an errand's opening run — a search scope of its own: the owner's own
 * conversation with the Agent, messages the OWNER sent only (`searchRows` `sentBy`), text messages only (`textOnly`: a file's name or
 * caption — one file's or an album's — is not searched), any age up to what the run covers, and of each hit only what is left once its
 * quoted and block-quoted spans are dropped (`withoutQuoted`: an earlier paste is not the owner's own words). A hit whose text no longer
 * holds the words once they are dropped is no hit: the search goes on behind it. Never a report, never what was said at the desk
 * (`withoutDesk`), never anything the Agent or anyone else wrote. Its results carry no number (nothing of the opening cites), and it has no
 * activity kind (nothing of the opening is shown to its owner). Nothing here logs what it was asked or gave.
 */

export const SEARCH_OWN_WORDS = "search_own_words";

export const ownWordsSpec: ToolSpec = {
  name: SEARCH_OWN_WORDS,
  description:
    "在主人以前亲手写给你的消息里按原文查找：找包含这些字的消息，不是按意思找；只查主人自己写的话，主人引用或转贴的内容不算。返回最新的几条，每条有什么时候 when、原文片段 text。more 为 true 时还有更早的。",
  parameters: {
    type: "object",
    properties: { query: { type: "string", description: "要找的字或词，原文里连着出现的，至少两个字。" } },
    required: ["query"],
    additionalProperties: false,
  },
};

/**
 * One call for `scope`'s opening: words too short or too heavy refused without touching the database; then back through the owner's text
 * messages in this conversation (`searchRows`, a window up to `heardTo`) for those whose text, without its quotes, holds the words.
 * `{about, more, results: [{when, text}]}`, newest first, or `{results: [], note}` when there is none. A search that stopped before the
 * beginning says since when it has looked, as the search does (search.ts `onlySince`).
 */
export async function searchOwnWords(deps: ToolDeps, scope: RunScope, input: { query: string }, signal: AbortSignal): Promise<ToolOutcome> {
  const term = cleanText(input.query);
  if (Array.from(term).length < 2) return { output: { error: QUERY_TOO_SHORT } };
  if (weight(term) > QUERY_MAX_WEIGHT) return { output: { error: QUERY_TOO_LONG } };
  signal.throwIfAborted();
  let found: FoundRows;
  try {
    found = await searchRows({ db: deps.db, searches: deps.searches, config: deps.config, signal }, scope.agentId, {
      conversationIds: [scope.conversationId],
      term,
      from: null,
      before: null,
      after: null,
      timeZone: zoneOf(scope),
      window: { conversationId: scope.conversationId, after: 0, upTo: scope.heardTo },
      withoutReports: true,
      sentBy: scope.ownerId,
      // Text messages only (design 2026-12-01 §3): a file message's caption — an album's too — is never the owner's own words.
      textOnly: true,
      // Never what the owner said at the desk (docs/design/2026-12-12-dsh-native-session.md, ruling 2): a desk line can hold a quote
      // or a file of that computer rendered as text, and what this finds goes to another owner's Agent.
      withoutDesk: true,
      accepts: (text) => matchAt(withoutQuoted(text), term) >= 0,
      limit: SEARCH_RESULTS_MAX + 1,
    });
  } catch (err) {
    if (timedOut(err)) return { output: { error: SEARCH_TIMEOUT } };
    throw err;
  }
  const note = found.lookedTo ? { note: onlySince(found.lookedTo, zoneOf(scope)) } : {};
  // Nothing found in what it looked at: "nothing" only when it looked at everything; else that there is more (finding 8).
  if (found.rows.length === 0) return { output: found.lookedTo ? { about: TOOL_MATERIAL, more: true, ...note, results: [] } : { results: [], note: NOT_FOUND } };
  const results = found.rows.slice(0, SEARCH_RESULTS_MAX).map((row) => {
    // (Task TZ: in the zone of the person the run answers, as its "now" is.)
    const { date, time } = siteDateTime(row.created_at, zoneOf(scope));
    return { when: `${date} ${time} ${siteWeekday(row.created_at, zoneOf(scope))}`, text: excerpt(withoutQuoted(row.text ?? ""), term) };
  });
  const more = found.lookedTo !== null || found.rows.length > SEARCH_RESULTS_MAX;
  // As many as fit `TOOLS.resultMaxWeight` whole, the newest first.
  let kept = results.length;
  const weighs = (n: number) => weight(JSON.stringify({ about: TOOL_MATERIAL, more: true, ...note, results: results.slice(0, n) }));
  while (kept > 1 && weighs(kept) > deps.config.tools.resultMaxWeight) kept--;
  return { output: { about: TOOL_MATERIAL, more: more || kept < results.length, ...note, results: results.slice(0, kept) } };
}
