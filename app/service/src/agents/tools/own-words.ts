import type { Queryable } from "../../db.ts";
import { withoutQuoted } from "../../errands/text.ts";
import { inSearchBudget, searchRows, type SearchRow } from "../../messages/search.ts";
import { weight } from "../../metering/tokens.ts";
import { outwardTexts, termsByRemark } from "../../principals/remarks.ts";
import type { ToolSpec } from "../../models/gateway.ts";
import type { ToolOutcome } from "../runtime/port.ts";
import { cleanText, TOOL_MATERIAL } from "../runtime/prompt.ts";
import { siteDateTime, siteWeekday, zoneOf } from "./clock.ts";
import type { RunScope, ToolDeps } from "./index.ts";
import { excerpt, matchAt, NOT_FOUND, QUERY_MAX_WEIGHT, SEARCH_RESULTS_MAX } from "./search.ts";
import { QUERY_TOO_LONG, QUERY_TOO_SHORT, SEARCH_BUSY, SEARCH_TIMEOUT } from "./search-words.ts";

/**
 * Errands (B4b; v2 §3.2): `search_own_words`, the one tool of an errand's opening run — a search scope of its own: the owner's own
 * conversation with the Agent, messages the OWNER sent only (`searchRows` `sentBy`), text messages only (`textOnly`, in the statement, and
 * every row's kind checked again: a file's name or caption — one file's or an album's — is not searched), any age up to what the run covers, and of each hit only what is left once its quoted and block-quoted spans are dropped
 * (`withoutQuoted`: an earlier paste is not the owner's own words) and each 备注名 of the owner's is read as the real name
 * (principals/remarks.ts `outwardTexts`: what it finds goes to another owner's Agent). A hit whose text no longer holds the words once they are dropped is
 * no hit: the search pages back until `SEARCH_RESULTS_MAX` real hits are found or the conversation is read (at most `OWN_WORDS_PAGES`
 * pages of `OWN_WORDS_PAGE`). Never a report, never what was said at the desk (`withoutDesk`), never anything the Agent or anyone else
 * wrote. Its results carry no number (nothing of
 * the opening cites), and it has no activity kind (nothing of the opening is shown to its owner). Nothing here logs what it was asked
 * or gave.
 */

export const SEARCH_OWN_WORDS = "search_own_words";

/** Rows read a page, newest first. */
export const OWN_WORDS_PAGE = 50;
/**
 * At most this many pages a call (at least 2 500 of the owner's matching messages; a full page also reads every match between its
 * lowest position and the cursor): past it `more` says the rest was not read, with or without a hit.
 */
export const OWN_WORDS_PAGES = 50;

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

/** Whether `err` is Postgres cancelling a statement past its time (`statement_timeout`). */
const timedOut = (err: unknown): boolean => (err as { code?: unknown } | null)?.code === "57014";

/**
 * One call for `scope`'s opening: words too short or too heavy refused without touching the database; then, holding one of the Agent's
 * search slots, one read-only transaction under the search timeout, paging back through the owner's text messages in this conversation
 * that match (`searchRows`, a window up to `heardTo`) and keeping those whose text, without its quotes, still holds the words.
 * `{about, more, results: [{when, text}]}`, newest first, or `{results: [], note}` when there is none.
 */
export async function searchOwnWords(deps: ToolDeps, scope: RunScope, input: { query: string }, signal: AbortSignal): Promise<ToolOutcome> {
  const term = cleanText(input.query);
  if (Array.from(term).length < 2) return { output: { error: QUERY_TOO_SHORT } };
  if (weight(term) > QUERY_MAX_WEIGHT) return { output: { error: QUERY_TOO_LONG } };
  const taken = deps.searches.take(scope.agentId);
  if (taken !== "taken") return { output: { error: SEARCH_BUSY } };
  type Hit = { row: SearchRow; text: string };
  let found: { hits: Hit[]; more: boolean };
  try {
    signal.throwIfAborted();
    found = await inSearchBudget(deps.db, deps.config.searchStatementTimeoutMs, async (t) => {
      // The words as given, and — when they hold the real name of someone the owner calls by a 备注名 — the same words with that 备注名
      // (principals/remarks.ts `termsByRemark`): what the owner wrote as 「小胖」 is found by 「王建国」 too, and given with the real name.
      const each: Array<{ hits: Hit[]; more: boolean }> = [];
      for (const said of await termsByRemark(t, scope.ownerId, term)) each.push(await searchFor(t, said));
      const bySeq = new Map(each.flatMap((f) => f.hits).map((h) => [String(h.row.seq), h]));
      const hits = [...bySeq.values()].sort((a, b) => b.row.created_at.getTime() - a.row.created_at.getTime() || Number(b.row.seq) - Number(a.row.seq));
      return { hits, more: each.some((f) => f.more) };
    });
    /** One search of `said` (the term or its 备注名 form): the owner's text messages, paged back as described above. */
    async function searchFor(t: Queryable, said: string): Promise<{ hits: Hit[]; more: boolean }> {
      const hits: Hit[] = [];
      /** The owner's matching messages in (`after`, `upTo`], newest sent first, at most `limit`. */
      const rowsIn = (after: number, upTo: number, limit: number) =>
        searchRows(t, scope.agentId, {
          conversationIds: [scope.conversationId],
          term: said,
          from: null,
          before: null,
          after: null,
          timeZone: zoneOf(scope),
          window: { conversationId: scope.conversationId, after, upTo },
          withoutReports: true,
          sentBy: scope.ownerId,
          // Text messages only, in the statement (design 2026-12-01 §3): a file message's caption — an album's too — is never the
          // owner's own words, and file rows no longer fill the pages.
          textOnly: true,
          // Never what the owner said at the desk (docs/design/2026-12-12-dsh-native-session.md, ruling 2): a desk line can hold a quote
          // or a file of that computer rendered as text, and what this finds goes to another owner's Agent.
          withoutDesk: true,
          limit,
        });
      let upTo = scope.heardTo;
      for (let page = 0; page < OWN_WORDS_PAGES; page++) {
        // A page is the newest SENT; the cursor is a position (fix round 2, review finding 8): two sends committed out of order put a
        // message after a page's lowest position though it was sent before the page's oldest. So a full page reads again every match
        // between its lowest position and the cursor, whenever sent, and the cursor moves below that position: nothing is passed over.
        const top = await rowsIn(0, upTo, OWN_WORDS_PAGE);
        let rows = top;
        let next = 0;
        if (top.length === OWN_WORDS_PAGE) {
          const low = Math.min(...top.map((r) => Number(r.seq)));
          rows = [...(await rowsIn(low, upTo, upTo - low)), ...top.filter((r) => Number(r.seq) === low)];
          rows.sort((a, b) => b.created_at.getTime() - a.created_at.getTime() || Number(b.seq) - Number(a.seq));
          next = low - 1;
        }
        // And again here, by kind (never by a file field, which an album lacks in its singular form): only a text message is. What the
        // opening is given goes to another owner's Agent: each 备注名 of the owner's read as the real name (principals/remarks.ts
        // `outwardTexts`), and a hit whose words were only in one is no hit — one statement a page.
        const texts = rows.filter((row) => row.kind === "text");
        const outward = await outwardTexts(t, scope.ownerId, { runId: scope.id }, texts.map((row) => withoutQuoted(row.text ?? "")));
        for (const [i, row] of texts.entries()) {
          const text = outward[i]!;
          if (matchAt(text, term) < 0) continue;
          hits.push({ row, text });
          if (hits.length > SEARCH_RESULTS_MAX) return { hits, more: true };
        }
        if (next <= 0) return { hits, more: false };
        upTo = next;
      }
      return { hits, more: true };
    }
  } catch (err) {
    if (timedOut(err)) return { output: { error: SEARCH_TIMEOUT } };
    throw err;
  } finally {
    deps.searches.release(scope.agentId);
  }
  // Nothing found in what it read: "nothing" only when it read everything; past its pages, that there is more (finding 8).
  if (found.hits.length === 0) return { output: found.more ? { about: TOOL_MATERIAL, more: true, results: [] } : { results: [], note: NOT_FOUND } };
  const results = found.hits.slice(0, SEARCH_RESULTS_MAX).map(({ row, text }) => {
    // (Task TZ: in the zone of the person the run answers, as its "now" is.)
    const { date, time } = siteDateTime(row.created_at, zoneOf(scope));
    return { when: `${date} ${time} ${siteWeekday(row.created_at, zoneOf(scope))}`, text: excerpt(text, term) };
  });
  const more = found.more || found.hits.length > SEARCH_RESULTS_MAX;
  // As many as fit `TOOLS.resultMaxWeight` whole, the newest first.
  let kept = results.length;
  const weighs = (n: number) => weight(JSON.stringify({ about: TOOL_MATERIAL, more: true, results: results.slice(0, n) }));
  while (kept > 1 && weighs(kept) > deps.config.tools.resultMaxWeight) kept--;
  return { output: { about: TOOL_MATERIAL, more: more || kept < results.length, results: results.slice(0, kept) } };
}
