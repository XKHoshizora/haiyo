import { cleanToolText } from "./clean.ts";
import type { MessageRef } from "../../messages/lookups.ts";
import { holdsWords, isAccountIn, placeOf, searchRows, withBeside, withOldest, type Beside, type FoundRows, type SearchRow, type SearchRowsOptions } from "../../messages/search.ts";
import { cutToWeight, lastToWeight, weight } from "../../metering/tokens.ts";
import type { ToolSpec } from "../../models/gateway.ts";
import { askerLine } from "../context.ts";
import type { ToolOutcome } from "../runtime/port.ts";
import { namesakesIn } from "../names.ts";
import { callName, cleanText, labelName, NO_GROUP_TITLE, NO_NAMESAKES, oneLine, speakerRole, TOOL_MATERIAL, type Namesakes } from "../runtime/prompt.ts";
import { groupPlaceSql, type Place } from "../../social/place.ts";
import { handleByRemark } from "../../principals/remarks.ts";
import { siteDateTime, siteWeekday, zoneOf } from "./clock.ts";
import type { ElsewhereAsk, RunScope, ToolDeps } from "./index.ts";
import { BAD_DATE, QUERY_TOO_LONG, QUERY_TOO_SHORT, SEARCH_MESSAGES, SEARCH_TIMEOUT } from "./search-words.ts";

export * from "./search-words.ts";

/**
 * The search tool (README "Agents and runs", Tools in a reply; design rules 1–4): the messages a reply's Agent can find
 * by words, as the Agent sees them. Where it looks is decided here and never by the model, whatever it passes: in a group
 * exactly that group — and there only what the reply may see (after its asker's line, and no later than what it had heard
 * when it began, `RunScope.heardTo`; the calls it answers whatever their seq, those at or before the line as their text
 * only); in the Agent's own conversation every conversation the Agent is a current member of. The reader is always the
 * Agent's own principal (VISIBLE_JOIN): nothing from before it joined, nothing of a conversation it has left. Its text and
 * its file's name are all that is read of a message — never its reasoning, never what an earlier reply looked up.
 */

/** At most this many results come back, the newest (of messages that hold only parts of the words, the likeliest); of more that match equally well the last is the oldest. */
export const SEARCH_RESULTS_MAX = 8;
/** A result's text is at most this heavy (metering/tokens.ts `weight`): a cut around what matched. */
export const EXCERPT_MAX_WEIGHT = 200;
/** What was said before a result, and after it, is at most this heavy each message: its start. */
export const BESIDE_MAX_WEIGHT = 80;
/** At most this many messages on either side: asked back "when?", people say what matters two lines after what they began with. */
export const BESIDE_MAX = 3;
/** Before the oldest of the results, more: how a nickname, a joke or a count came about is told before anybody gives it the name it is looked for by. */
export const BEFORE_OLDEST_MAX = 8;
/** Of a cut excerpt, at most this much comes before what matched. */
const EXCERPT_BEFORE_WEIGHT = 60;
/** The words searched for weigh at most this much, once cleaned. */
export const QUERY_MAX_WEIGHT = 60;
/** What marks where an excerpt was cut. */
export const ELLIPSIS = "…";

// The fixed sentences the model is answered with (its refusals in search-words.ts).
export const NOT_FOUND = "没找到。";
export const NOT_FOUND_IN_GROUP = "这个群的记录里没找到。";
/** What nothing found in a social conversation says: this conversation only, never another place's name. */
export const NOT_FOUND_HERE = "这段对话的记录里没找到。";
/**
 * What nothing found in a group adds when only the Agent's owner asked (rule 3): never another place's name. A plain
 * description of the situation, so the model words it itself (no sentence in its first person to repeat).
 */
export const ASK_ME_AT_HOME = "只有在你和主人的专属会话里才能查所有地方。";
/**
 * Said beside results that do not hold the words as they were asked for (messages/search.ts `holdsNear`): that none does, and that they do not
 * stand by time. After `onlySince` it is said of what was looked at alone.
 */
const LIKELIEST_FIRST = "原样写着这些字；下面这些含其中的一些字，最像的在前，不按时间排，不一定是要找的。";
export const ONLY_PARTS = `没有一条消息${LIKELIEST_FIRST}`;
export const ONLY_PARTS_SINCE = `其中没有一条${LIKELIEST_FIRST}`;
/** Who wrote a result that the Agent itself wrote. */
export const BY_YOU = "你自己";

/**
 * What every place's search description says of its results before albums, and what a request whose final plan
 * shows an album is told instead (`albumSearchWording`): an album's `files` and `moreFiles` beside a single file's `file`, in
 * EXACTLY the bytes of the text it replaces — so what a request reserves (its weight, ceil(bytes / 3)) and holds for its tools, decided
 * before its context is read, never depends on albums (T4 part 3, item 1; tests/tool-wording-base.test.ts).
 */
const RESULTS_BEFORE_ALBUMS = "找包含这些字的消息，不是按意思找。返回最新的几条，每条有编号 ref（引用时把它原样照抄进回复）、谁说的 who、什么时候 when、原文片段 text；";
const RESULTS_WITH_ALBUMS = "找包含这些字的消息。返回最新几条，各有编号 ref（引用时原样照抄进回复）、谁说的 who、什么时候 when、原文片段 text；";
const FILES_BEFORE_ALBUMS = "文件消息还有 file（文件编号和文件名，可以用 read_file 读）。more 为 true 时还有别的（同样符合的，最早一条排在最后），可以换词或加日期再查。";
const FILES_WITH_ALBUMS = "文件消息有 file，多文件的有 files（3 个以内）和 moreFiles（没列的个数），可以用 read_file 读。more 为 true 有别的（同样符合的，最早一条排在最后），可换词或加日期再查。";
/** The search's own pointer to `read_file`, in every place's description (taken out where `read_file` is not offered: index.ts `withoutFileTool`). */
export const FILE_POINTER = "，可以用 read_file 读";

/**
 * A search description (`searchSpec`'s, with or without its `FILE_POINTER`) as a request whose final plan shows an album is sent it:
 * the same bytes. Throws on any other text (a wording changed without its album twin).
 */
export function albumSearchWording(description: string): string {
  for (const pointer of [FILE_POINTER, ""]) {
    const files = FILES_BEFORE_ALBUMS.replace(FILE_POINTER, pointer);
    if (description.includes(RESULTS_BEFORE_ALBUMS) && description.includes(files)) {
      return description.replace(RESULTS_BEFORE_ALBUMS, RESULTS_WITH_ALBUMS).replace(files, FILES_WITH_ALBUMS.replace(FILE_POINTER, pointer));
    }
  }
  throw new Error("albumSearchWording: not a search description as searchSpec writes it");
}

/** The search as every request is offered it: its text as before albums, character for character. */
export function searchSpec(place: Place): ToolSpec {
  return {
    name: SEARCH_MESSAGES,
    description:
      place === "social"
        ? "在这段对话的聊天记录里按原文查找消息：找包含这些字的消息，不是按意思找。返回最新的几条，每条有编号 ref（引用时把它原样照抄进回复）、谁说的 who、什么时候 when、原文片段 text；文件消息还有 file（文件编号和文件名，可以用 read_file 读）。more 为 true 时还有别的（同样符合的，最早一条排在最后），可以换词或加日期再查。"
        : place === "group"
      ? "在这个群的聊天记录里按原文查找消息：找包含这些字的消息，不是按意思找。返回最新的几条，每条有编号 ref（引用时把它原样照抄进回复）、谁说的 who、什么时候 when、原文片段 text；文件消息还有 file（文件编号和文件名，可以用 read_file 读）。more 为 true 时还有别的（同样符合的，最早一条排在最后），可以换词或加日期再查。"
      : "在我们的对话和你所在的群里按原文查找消息：找包含这些字的消息，不是按意思找。返回最新的几条，每条有编号 ref（引用时把它原样照抄进回复）、谁说的 who、什么时候 when、原文片段 text；在群里说的有 where（群名），没有 where 的就是我们之间说的；文件消息还有 file（文件编号和文件名，可以用 read_file 读）。more 为 true 时还有别的（同样符合的，最早一条排在最后），可以换词或加日期再查。",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "要找的字或词，至少两个字。不确定原话怎么说，就一次写几个可能的词，用空格隔开。" },
        from: { type: "string", description: "只看这个人说的：写对话里显示的名字，或他的账号名。" },
        before: { type: "string", description: "只看这一天之前的（不含这一天），格式 YYYY-MM-DD。" },
        after: { type: "string", description: "只看这一天之后的（不含这一天），格式 YYYY-MM-DD。" },
      },
      required: ["query"],
      additionalProperties: false,
    },
  };
}

/** What the search's input is, once its schema let it through (agents/runtime/loop.ts `fitsSchema`). */
interface SearchInput {
  query: string;
  from?: string;
  before?: string;
  after?: string;
}

/** A day as `YYYY-MM-DD` that is a real date; null otherwise. */
function day(text: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text.trim());
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const at = new Date(Date.UTC(y, mo - 1, d));
  return at.getUTCFullYear() === y && at.getUTCMonth() === mo - 1 && at.getUTCDate() === d && y >= 1970 ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

/**
 * Whom `from` names, as the model may write it: cleaned, without a leading `@`, and without what follows a `｜` (a
 * result's `who` is `name｜role`); null when nothing is left. Of `name（@handle）`, as one of two of a name is called (`callName`), the
 * handle, and that account alone (`account`). An `@…` by itself may be an account or a name: `look` finds out (`maybe`).
 */
function sender(from: string | undefined): Asked["from"] {
  if (from === undefined) return null;
  const cleaned = cleanText(from), written = cleaned.replace(/^[@＠]+/, "").split(/[｜|]/)[0]!.trim();
  const handle = /[（(][@＠]([A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)?)[）)]$/.exec(written)?.[1];
  if (handle !== undefined) return { name: handle, account: true };
  return written === "" ? null : { name: written, account: written === cleaned ? false : "maybe" };
}

/** What a search was asked for, as `look` takes it. */
interface Asked {
  term: string;
  from: { name: string; account: boolean | "maybe" } | null;
  before: string | null;
  after: string | null;
}

/** Where `term` first is in `text`, case ignored (on `text` itself: a lower-cased copy may differ in length); -1 when nowhere. */
export function findIn(text: string, term: string): number {
  return text.search(new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu"));
}

/** `text` as a result shows it: on one line, and when heavier than `EXCERPT_MAX_WEIGHT` cut around where `term` is in it. */
export function excerpt(text: string, term: string): string {
  return excerptAt(text, matchAt(text, term));
}

/** Where `term` is in `text` once on one line (as a result shows it, `excerptAt`), case ignored; -1 when nowhere. */
export function matchAt(text: string, term: string): number {
  return findIn(oneLine(text), term);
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

/** At most this many of an album's files are listed in a result (`files`), those whose name holds the words first. */
export const RESULT_FILES_MAX = 3;

/** A result as the model is handed it. */
interface Result {
  ref: string;
  where?: string;
  who: string;
  when: string;
  text: string;
  /** A one-file message's file. */
  file?: { ref: string; name: string };
  /** An album's files (design 2026-12-01 §7.1): those whose name holds the words first, then the others in the sender's order, at most `RESULT_FILES_MAX`. */
  files?: Array<{ ref: string; name: string }>;
  /** How many of an album's files `files` does not list. */
  moreFiles?: number;
  /** The messages before it in its chat, and those after it, each the oldest first: an answer often holds none of the words of its question. Absent when there are none. */
  said_before?: Said[];
  said_after?: Said[];
}
interface Said {
  who: string;
  text: string;
}

/**
 * An album's files as a result lists them: those whose name the search matched first (`matched`: their ids, `matched_files`; T4
 * part 3, item 6), in that order, so the one that holds most of the words leads; then the others in the sender's order; at most `RESULT_FILES_MAX`, and how many are left out.
 */
export function listedFiles<F extends { id: string }>(files: readonly F[], matched: readonly string[]): { listed: F[]; more: number } {
  const hit = matched.flatMap((id) => files.find((f) => f.id === id) ?? []);
  const listed = [...hit, ...files.filter((f) => !hit.includes(f))].slice(0, RESULT_FILES_MAX);
  return { listed, more: files.length - listed.length };
}

/** What the search read. (Also what scripts/try-window.ts hands over in `look`'s place, of an invented chat.) (`rows` with what matched of each, so an album's matched files lead: `listedFiles`.) */
export interface Found extends FoundRows {
  /** Whose words it looked for (`from`, `fromAccount`: messages/search.ts), as it came to understand `Asked.from`: what is looked for elsewhere too. */
  whose: { from: string | null; fromAccount: boolean };
  /** In a group: whether everyone the reply answers is the Agent's owner (rule 3's hint). */
  ownerAsked: boolean;
  /** Who shares a name in each conversation something was found in (agents/names.ts); none kept for the Agent's own (its two are known by role). */
  namesakes: Map<string, Namesakes>;
}

/** Whether `err` is Postgres cancelling a statement past its time (`statement_timeout`). */
export const timedOut = (err: unknown): boolean => (err as { code?: unknown } | null)?.code === "57014";

/**
 * What a search says that did not come to the beginning (messages/walk.ts): since when it has looked, so that nobody takes "nothing found"
 * for more than that. The moment is the last message's it looked at, as a result's `when` is written.
 */
export function onlySince(lookedTo: Date, timeZone: string): string {
  const { date, time } = siteDateTime(lookedTo, timeZone);
  return `这次只看了 ${date} ${time} ${siteWeekday(lookedTo, timeZone)} 以来的消息，更早的还没有看。`;
}

/**
 * Runs one search for `scope`'s reply: refuses words too short or too heavy and dates not written as days without
 * touching the database; then goes back through the messages, batch by batch, its batches taking turns with everybody's
 * (messages/walk.ts; the first batch past the search timeout: `SEARCH_TIMEOUT`). It never finds the messages the run answers
 * (`answering`, item E: the question is in the model's context already, and would otherwise match itself), so "nothing found" — and the elsewhere
 * hook with it — is decided without them. The output is `{about, more, results}` — `TOOL_MATERIAL`, then the
 * paging flag before the results (so a cut of the result, runtime/loop.ts, keeps it), the newest `SEARCH_RESULTS_MAX`
 * at most (of more, the oldest in the last place: `withOldest`), as many as fit `TOOLS.resultMaxWeight`, each with what was said before and after it (`said_before`, `said_after`) — or,
 * with nothing found, `{results: [], note}`. When no message holds
 * the words as they are written, those that hold every one of them apart or parts of them come instead, the likeliest first, and `note` says so (`ONLY_PARTS`). A
 * search that stopped before the beginning says since when it has looked (`onlySince`: in `note`, and `more` is true). In a group a search
 * none of whose results holds the words, as written or every one apart, also starts the elsewhere hook (`ToolDeps.elsewhere`, Task 8) on its own, never awaited (`lookElsewhere`): what
 * it does or how long it takes changes nothing the model is told, nor when. A result's numbers are minted for what is
 * handed over only; what it found (`found`) and the words (`query`) go with the outcome.
 */
export async function searchMessages(deps: ToolDeps, scope: RunScope, input: SearchInput, signal: AbortSignal, looking: typeof look = look): Promise<ToolOutcome> {
  const term = cleanText(input.query);
  if (Array.from(term).length < 2) return { output: { error: QUERY_TOO_SHORT } };
  if (weight(term) > QUERY_MAX_WEIGHT) return { output: { error: QUERY_TOO_LONG } };
  const before = input.before === undefined ? null : day(input.before);
  const after = input.after === undefined ? null : day(input.after);
  if ((input.before !== undefined && before === null) || (input.after !== undefined && after === null)) return { output: { error: BAD_DATE } };
  const from = sender(input.from);

  signal.throwIfAborted();
  let found: Found;
  try {
    found = await looking(deps, scope, { term, from, before, after }, signal);
  } catch (err) {
    if (timedOut(err)) return { output: { error: SEARCH_TIMEOUT } };
    throw err;
  }
  const since = found.lookedTo && onlySince(found.lookedTo, zoneOf(scope));
  const lookedTo = found.lookedTo ? { lookedTo: siteDateTime(found.lookedTo, zoneOf(scope)).date } : {};

  // Only a group starts the elsewhere hook (a social conversation never looks anywhere else), when it does not have the words itself: that
  // something said here shares a few signs with them does not keep from the owner that they are written elsewhere.
  const here = holdsWords(term);
  if (scope.place === "group" && !found.rows.some((row) => row.around === undefined || here([row.text, ...row.attachments.map((f) => f.name)]))) lookElsewhere(deps, scope, { term, ...found.whose, before, after });
  if (found.rows.length === 0) {
    const note = scope.place === "social" ? NOT_FOUND_HERE : scope.place === "group" ? NOT_FOUND_IN_GROUP + (found.ownerAsked ? ASK_ME_AT_HOME : "") : NOT_FOUND;
    return { output: since ? { more: true, results: [], note: note + since } : { results: [], note }, query: term, ...lookedTo };
  }
  const note = (since ?? "") + (found.rows[0]!.around ? (since ? ONLY_PARTS_SINCE : ONLY_PARTS) : "");
  const { results, refs, more } = fit(found, deps, scope, term, note, since !== null || found.omitted === true);
  return { output: { about: TOOL_MATERIAL, more, ...(note ? { note } : {}), results }, found: refs, query: term, ...lookedTo };
}

/**
 * The elsewhere hook (`ToolDeps.elsewhere`), started after the search has answered and never awaited: it cannot change
 * or delay what the model is told. Whatever it throws, or the promise it returns rejects with, is logged by its kind only
 * (never the words or anything found).
 */
function lookElsewhere(deps: ToolDeps, scope: RunScope, ask: ElsewhereAsk): void {
  const hook = deps.elsewhere;
  if (hook === undefined) return;
  void Promise.resolve()
    .then(() => hook(scope, ask))
    .catch((err: unknown) => deps.log.warn({ runId: scope.id, kind: (err as { name?: unknown } | null)?.name ?? typeof err }, "agent tool: the elsewhere hook failed"));
}

/** Where the search may look, then the rows; in a group with nothing found, who asked. */
async function look({ db, searches, config, log }: ToolDeps, scope: RunScope, o: Asked, signal: AbortSignal): Promise<Found> {
  let conversationIds: string[];
  let window = null;
  let line = 0;
  if (scope.place !== "own") {
    // A group or a social conversation: exactly this one, up to what the reply had heard — in a group also after its asker's line; a
    // social reply is shown the whole conversation it can see (no asker's line), as its context is (agents/context.ts).
    conversationIds = [scope.conversationId];
    line = scope.place === "group" ? await askerLine(db, scope.id) : 0;
    window = { conversationId: scope.conversationId, after: line, upTo: scope.heardTo };
  } else {
    // The Agent's own conversation and its groups; never a social conversation, enforced HERE, in the statement that lists where to
    // look (a stranger's words must not enter the context that holds the owner's notes and full tools): `groupPlaceSql` or its own.
    const { rows } = await db.query<{ id: string }>(
      `select m.conversation_id as id
         from memberships m join conversations c on c.id = m.conversation_id
        where m.principal_id = $1 and m.left_seq is null and (m.conversation_id = $2 or ${groupPlaceSql("c")})
        order by m.conversation_id`,
      [scope.agentId, scope.conversationId],
    );
    conversationIds = rows.map((r) => r.id);
    // In its own conversation, nothing after what the reply covers either (`heardTo`: what it is shown ends there; a message written
    // since waits for a reply of its own — T2 fix 1, F2b); its groups are other conversations, searched as before.
    window = { conversationId: scope.conversationId, after: 0, upTo: scope.heardTo };
  }
  let from = o.from?.name ?? null, fromAccount = o.from?.account === true;
  // An `@…` that is somebody's account in these conversations is that account, whatever anybody is called; else it is a name after an `@`.
  if (o.from?.account === "maybe") fromAccount = await isAccountIn(db, conversationIds, o.from.name);
  // 备注名, slice 2: here — the owner's own conversation, and nowhere else — a `from` that is the name the owner gave someone means
  // that one (their handle is what the statement matches, and nobody else's name).
  if (scope.place === "own" && from !== null && !fromAccount) {
    const called = await handleByRemark(db, scope.ownerId, from);
    if (called !== null) [from, fromAccount] = [called, true];
  }
  // Never what this run answers and is shown (in a group its calls and the latest message it covers; in its own
  // conversation the owner's messages its call shows, from `shownFrom`): its model has them already, and a question would
  // match itself (item E). Left out by the search itself, so the page and `more` count what is left.
  const answering = { runId: scope.id, conversationId: scope.conversationId, shownFrom: scope.shownFrom ?? null };
  // Never an errand's report (`withoutReports`): a report is inert and in no Agent search (errands B3, T9).
  // An errand to a person (the integrated fix round, G): in a social conversation never a message of a person thread (`withoutThreads`,
  // open or closed card), as no ordinary run's context holds one (agents/context.ts `notThread`). No errand run of a person thread is
  // offered this tool: its thread is its loader's (errands/loaders.ts). Until errands to a person are built, the statement is as it was.
  // (P7b: and only with errands on, as the context's page — with errands off the statement is as it was.)
  const withoutThreads = scope.place === "social" && config.errands.enabled ? { withoutThreads: true } : {};
  const asked: SearchRowsOptions = {
    conversationIds,
    ...o,
    from,
    fromAccount,
    // (Task TZ: `before` / `after` are days of the person the reply answers — the day its "now" is told in.)
    timeZone: zoneOf(scope),
    window,
    answering,
    withoutReports: true,
    ...withoutThreads,
    choices: config.chatChoices === "on" && scope.place !== "social",
    parts: true,
    limit: SEARCH_RESULTS_MAX,
    oldest: true,
  };
  const { rows: found, ...rest } = await searchRows({ db, searches, config, signal }, scope.agentId, asked);
  signal.throwIfAborted();
  // What stands beside a result is a help and no answer of its own: where it cannot be read, the results come without it.
  const rows = await withBeside({ db, searches, config, signal }, scope.agentId, asked, found, BESIDE_MAX, BEFORE_OLDEST_MAX).catch((err: unknown): SearchRow[] => {
    log.warn({ runId: scope.id, kind: (err as { code?: unknown } | null)?.code ?? (err as { name?: unknown } | null)?.name ?? typeof err }, "agent tool: what was said beside the results could not be read");
    return found;
  });
  let ownerAsked = false;
  if (scope.place === "group" && rows.length === 0) {
    const asked = await db.query<{ only: boolean | null }>("select coalesce(asker_ids, '{}') = array[$2::uuid] as only from agent_runs where id = $1", [scope.id, scope.ownerId]);
    ownerAsked = asked.rows[0]?.only === true;
  }
  const elsewhere = [...new Set(rows.map((r) => r.conversation_id))].filter((id) => scope.place !== "own" || id !== scope.conversationId);
  return { rows, ...rest, whose: { from, fromAccount }, ownerAsked, namesakes: await namesakesIn(db, elsewhere) };
}

/** The longest numbers a reply's search can mint (`refs.ts`: six digits), whose tokens results are measured with. */
const WIDEST_MESSAGE = "m999999";
const WIDEST_FILE = "f999999";

/** What was said beside a result, on one line cut from its start: of a question with buttons what was asked and picked (then what else it says), of files without words their names. */
function besideText(b: Beside, clean: (s: string) => string): string {
  const card = b.card && (b.card.picked === null ? b.card.question : `「${b.card.question}」选了「${b.card.picked}」`);
  const line = oneLine(clean([card, b.text].filter((s) => s?.trim()).join(" ") || b.files.join("、")));
  return weight(line) <= BESIDE_MAX_WEIGHT ? line : cutToWeight(line, BESIDE_MAX_WEIGHT - weight(ELLIPSIS)) + ELLIPSIS;
}

/**
 * The results handed over: in the order found (the newest first; of parts, the likeliest; the last the oldest of more), each with what was
 * said before and after it but what is a result itself or stands beside an earlier one; then as many as fit `TOOLS.resultMaxWeight` — first
 * what was said beside them goes, the farthest from any result first, of equally far the last result's, then results (the oldest of
 * those that match equally well keeps the last place: `withOldest`) — whole (measured with the widest numbers and with `said`, the note, then numbered); `more` when any found were left out or not
 * everything was looked at (`cut`). Who wrote each (`name｜
 * role`, as a group's labels name people, `callName`: by account, never by what anyone wrote; `你自己` for the Agent), when (the
 * site's time, `YYYY-MM-DD HH:mm 周X`), what (`excerpt`), where (in the Agent's own conversation, a group's title for
 * what was said there), and a file's number and name (a call the run answers, which its model is shown as its text only
 * when it is at or before a group reply's line, is never among them: item E). In a group the run's mark is taken out of whatever someone else wrote; the rest is shown as it is
 * stored (no stored text holds a citation: what looks like one is what someone wrote). Each message and file is named
 * by its number as the model is shown it, `〔m1〕` (`ref`, refs.ts): the only numbers it can cite.
 */
function fit(found: Found, deps: ToolDeps, scope: RunScope, term: string, said: string, cut: boolean): { results: Result[]; refs: MessageRef[]; more: boolean } {
  const clean = cleanToolText(scope);
  // Who they are to the Agent by account, as a group's labels say it (`speakerRole`); the Agent itself is `你自己`.
  const whoOf = (m: Pick<SearchRow, "sender_id" | "sender_name" | "sender_handle" | "sender_kind">, chat: string): string => {
    if (m.sender_id === scope.agentId) return BY_YOU;
    const name = callName({ id: m.sender_id, name: m.sender_name, handle: m.sender_handle }, found.namesakes.get(chat) ?? NO_NAMESAKES);
    return `${clean(name)}｜${speakerRole(m.sender_id, m.sender_kind, scope.ownerId, scope.place === "social" ? "social" : "group")}`;
  };
  const handed = found.rows;
  const placeOfRow = (row: SearchRow, seq = row.seq): string => `${row.conversation_id} ${seq}`;
  // How far each message is from the result it is nearest to, whichever that is: one that two share stands beside the first, and goes as the nearer's.
  const away = new Map<string, number>();
  for (const row of handed) for (const b of [...(row.before ?? []), ...(row.after ?? [])]) away.set(placeOfRow(row, b.seq), Math.min(b.away, away.get(placeOfRow(row, b.seq)) ?? b.away));
  const shownAlready = new Set(handed.map((row) => placeOfRow(row)));
  const beside = (row: SearchRow, list: readonly Beside[] = []): Array<{ said: Said; away: number }> =>
    list
      .filter((b) => !shownAlready.has(placeOfRow(row, b.seq)) && shownAlready.add(placeOfRow(row, b.seq)))
      .map((b) => ({ said: { who: whoOf(b, row.conversation_id), text: besideText(b, clean) }, away: away.get(placeOfRow(row, b.seq))! }));
  const drafts = handed.map((row) => {
    const seq = Number(row.seq);
    const { date, time } = siteDateTime(row.created_at, zoneOf(scope));
    const elsewhere = scope.place === "own" && row.conversation_id !== scope.conversationId;
    // A one-file message's file (`file`, as before albums); an album's (`files`, matched first, at most RESULT_FILES_MAX, `moreFiles`).
    const all = row.attachments.map((f) => ({ id: f.id, name: clean(f.name) }));
    const file = all.length === 1 ? all[0]! : null;
    const { listed, more: moreFiles } = all.length > 1 ? listedFiles(all, row.matched_files) : { listed: [], more: 0 };
    const text = oneLine(clean(row.text ?? ""));
    const [before, after] = [beside(row, row.before), beside(row, row.after)];
    // Where what matched stands, by the rule it was found by (`placeOf`). (Of parts, the rarest that is in the text: another may only be in a file's name.)
    const at = (row.around ?? [term]).map((word) => placeOf(text, word)).find((place) => place >= 0) ?? matchAt(text, term);
    const result: Result = {
      ref: scope.refs.token(WIDEST_MESSAGE),
      ...(elsewhere ? { where: oneLine(clean(cleanText(row.title ?? ""))) || NO_GROUP_TITLE } : {}),
      who: whoOf(row, row.conversation_id),
      when: `${date} ${time} ${siteWeekday(row.created_at, zoneOf(scope))}`,
      text: excerptAt(text, at),
      ...(file ? { file: { ref: scope.refs.token(WIDEST_FILE), name: file.name } } : {}),
      ...(listed.length > 0 ? { files: listed.map((f) => ({ ref: scope.refs.token(WIDEST_FILE), name: f.name })) } : {}),
      ...(moreFiles > 0 ? { moreFiles } : {}),
      ...(before.length > 0 ? { said_before: before.map((b) => b.said).reverse() } : {}),
      ...(after.length > 0 ? { said_after: after.map((b) => b.said) } : {}),
    };
    return { result, before, after, at: { conversationId: row.conversation_id, seq }, attachmentId: file?.id ?? null, albumIds: listed.map((f) => f.id) };
  });
  let kept = drafts.length;
  let more = cut;
  const first = (n: number) => withOldest(drafts, n, found.alike);
  const max = deps.config.tools.resultMaxWeight;
  const note = said ? { note: said } : {};
  const weighs = (n: number, m: boolean) => weight(JSON.stringify({ about: TOOL_MATERIAL, more: m, ...note, results: first(n).map((d) => d.result) }));
  const lines = [...drafts].reverse().flatMap(({ result, before, after }) => [
    ...before.map((b) => ({ ...b, result, side: "said_before" as const })),
    ...after.map((b) => ({ ...b, result, side: "said_after" as const })),
  ]);
  for (const { said: line, result, side } of lines.sort((a, b) => b.away - a.away)) {
    if (weighs(kept, true) <= max) break;
    const left = result[side]!.filter((s) => s !== line);
    if (left.length > 0) result[side] = left;
    else delete result[side];
  }
  while (kept > 1 && weighs(kept, true) > max) {
    kept--;
    more = true;
  }
  const shown = first(kept);
  // One result too heavy alone (a very small `resultMaxWeight`): an album's last listed files go first, whole, counted in `moreFiles`
  // (the one whose name holds the words, listed first, stays: a file is a number the model can read, never a name cut in two); then
  // its text is cut to what is left. A one-file message's result is cut as before albums.
  if (kept === 1 && weighs(1, more) > max) {
    const draft = shown[0]!;
    const { result } = draft;
    const without = () => weight(JSON.stringify({ about: TOOL_MATERIAL, more, ...note, results: [{ ...result, text: "" }] }));
    while (result.files !== undefined && result.files.length > 1 && without() > max) {
      result.files.pop();
      draft.albumIds.pop();
      result.moreFiles = (result.moreFiles ?? 0) + 1;
    }
    result.text = cutToWeight(result.text, Math.max(0, max - without() - 2));
  }
  // What anyone wrote of what is shown is read for numbers they typed before any is minted (refs.ts `RunRefs.plant`): the
  // results' numbers skip them, and one minted earlier in the run that someone typed here is never cited.
  for (const { result } of shown) for (const said of [result.text, result.who, result.where ?? "", result.file?.name ?? "", ...(result.files ?? []).map((f) => f.name), ...[...(result.said_before ?? []), ...(result.said_after ?? [])].flatMap((s) => [s.who, s.text])]) scope.refs.plant(said);
  // Past the largest number a token holds none is handed out (refs.ts `MAX_NUMBER`): the results stop there, `more`
  // saying some were left out, and a file past it is shown with no number of its own (an album's: left out of `files`, counted in
  // `moreFiles`).
  const results: Result[] = [];
  for (const { result, at, attachmentId, albumIds } of shown) {
    const ref = scope.refs.message(at.conversationId, at.seq);
    if (ref === null) {
      more = true;
      break;
    }
    const fileRef = result.file && attachmentId !== null ? scope.refs.file(attachmentId, at) : null;
    const { file: _file, files: _files, moreFiles: _more, ...rest } = result;
    const files: Array<{ ref: string; name: string }> = [];
    (result.files ?? []).forEach((f, k) => {
      const minted = scope.refs.file(albumIds[k]!, at);
      if (minted !== null) files.push({ ref: minted, name: f.name });
    });
    const moreFiles = (result.moreFiles ?? 0) + (result.files?.length ?? 0) - files.length;
    results.push({
      ...rest,
      ref,
      ...(result.file && fileRef !== null ? { file: { ref: fileRef, name: result.file.name } } : {}),
      ...(files.length > 0 ? { files } : {}),
      ...(moreFiles > 0 ? { moreFiles } : {}),
    });
  }
  return { results, refs: shown.slice(0, results.length).map((d) => d.at), more };
}
