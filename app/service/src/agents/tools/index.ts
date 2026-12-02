import type { FastifyBaseLogger } from "fastify";
import type { BlobStore } from "../../attachments/blob.ts";
import type { Config } from "../../config.ts";
import type { Place } from "../../social/place.ts";
import type { Db } from "../../db.ts";
import type { ToolCall, ToolSpec } from "../../models/gateway.ts";
import { createSlots, type Slots } from "../../slots.ts";
import type { Toolbox } from "../port-impl.ts";
import { UNUSABLE } from "../runtime/loop.ts";
import type { Activity, RunTicket, ToolOutcome } from "../runtime/port.ts";
import { clockSpec, CURRENT_TIME, currentTime } from "./clock.ts";
import { albumFileSpec, fileSpec, READ_FILE, readFile } from "./file.ts";
import type { RunRefs } from "./refs.ts";
import { albumSearchWording, FILE_POINTER, SEARCH_MESSAGES, searchMessages, searchSpec } from "./search.ts";
import type { WebEngine } from "./web/engine.ts";
import type { HeldSearch } from "./web/hold.ts";
import { SEARCH_WEB, searchWebTool, webSpec } from "./web/tool.ts";
import type { ErrandsDeps } from "../../errands/seams.ts";
import { ASK_AGENT, askAgentTool, askSpec } from "./ask.ts";
import { ownWordsSpec, SEARCH_OWN_WORDS, searchOwnWords } from "./own-words.ts";

export { ASK_AGENT } from "./ask.ts";
export { CURRENT_TIME } from "./clock.ts";
export { READ_FILE } from "./file.ts";
export { SEARCH_MESSAGES } from "./search.ts";
export { SEARCH_WEB } from "./web/tool.ts";

/**
 * The three tools a reply may be offered (README "Agents and runs", Tools in a reply; plan Task 6): `search_messages`
 * (search.ts), `current_time` (clock.ts) and `read_file` (file.ts) — what they are (`toolSpecs`), how a call of one runs
 * (`runTool`), and the toolbox the port asks (`createToolbox`). Each runs on the database and the blob store as the
 * reply's Agent, within the run's scope (`RunScope`), never on anything the model names but by the numbers the run gave
 * it (refs.ts). Nothing here logs what a tool was asked or gave.
 */

/**
 * The reply run a tool call is for, as the port holds it from `begin` (port-impl.ts): the run, whether it is in a group
 * (anywhere but its Agent's own conversation), the numbers it gave the model (`refs`), how far its conversation had come
 * when it began (`heardTo`: its assignment's last call, limits redesign Part 2 — what it is shown ends there too, so its tools may
 * show it nothing later), in a group its mark (taken out of whatever someone else wrote), and
 * in its own conversation where what its call shows begins (`shownFrom`).
 */
export interface RunScope extends RunTicket {
  /** Where the run is (port-impl.ts `RunFlags.place`): decides what the tools may look at (a group: this group; a social conversation: this conversation; the own conversation: its own and its groups, never a social one). */
  readonly place: Place;
  readonly refs: RunRefs;
  readonly heardTo: number;
  readonly mark: string | null;
  /**
   * A run offered the web search (web/tool.ts): the texts of the notes and hearsay it was shown (its query guard reads
   * them), and its pre-hold — what the site's fuse held when the search is counted and held (web/hold.ts `HeldSearch`),
   * else why not, in plain words (port-impl.ts `holdSearch`). Absent for every other run.
   */
  readonly shown?: readonly string[];
  readonly holdSearch?: () => Promise<string | HeldSearch>;
  /**
   * A call the reply answers is one its owner WROTE (runs.ts `ownerWroteACall`: accepted as the owner's own, the message the
   * owner's; in their own conversation, every reply): only then do the owner's own typed words exempt a query from the web
   * search's guard — never for a call someone else made, even one the owner's 重试 made the owner's own reply, nor for a relay
   * (review 5, item 7).
   */
  readonly ownerAsked?: boolean;
  /**
   * In its Agent's own conversation, where what its call shows begins (context.ts `BuiltContext.shownFrom`): its search
   * leaves out the owner's messages it is shown, and only those (`searchRows` `answering`). Absent or null: from the
   * Agent's last posted reply on.
   */
  readonly shownFrom?: number | null;
  /**
   * Errands (`ask_agent`, ask.ts): how many completed rounds of the reply had a tool call run through the port (port-impl.ts
   * `RunFlags.roundsWithResults`). Above 0, an ask is refused `not_now`. Absent: 0.
   */
  readonly roundsWithResults?: number;
  /**
   * A run whose record has a file not shown (port-impl.ts `RunFlags.filesRead`): `read_file` returns what its page shows of the file
   * (`ToolOutcome.credit`, file.ts), which the worker credits only once a model call carrying it was answered, for what it was given of it (`AgentPort.credit`).
   * The tool itself records nothing. Absent: no credit is returned.
   */
  readonly creditsFiles?: true;
}

export interface ToolDeps {
  db: Db;
  blobs: BlobStore;
  /** The searches in progress (app `Deps.searches`): an Agent's take a slot as a person's do, under its own principal. */
  searches: Slots;
  config: Pick<Config, "siteTimezone" | "searchStatementTimeoutMs" | "tools" | "errands">;
  log: Pick<FastifyBaseLogger, "error" | "warn" | "info">;
  /** The clock (`current_time`); default the wall clock. */
  now?: () => Date;
  /**
   * Called when a search in a group found nothing there, with the run and what it was asked (Task 8: whether to look
   * elsewhere for the Agent's owner). It tells the model nothing. None: nothing is done.
   */
  elsewhere?: (scope: RunScope, ask: ElsewhereAsk) => void | Promise<void>;
  /**
   * The web search's engine (web/engine.ts), when the site offers web search (`TOOLS.web.enabled` and its key there,
   * app.ts); none (the default): no run is offered it, and nothing a run is offered or told differs from before it.
   */
  webEngine?: WebEngine | null;
  /**
   * Errands (app `Deps.errands`, src/errands/seams.ts): `ask_agent` asks its `ask` (ask.ts). None: no run is offered `ask_agent`,
   * whatever `begin` says (`where.ask`).
   */
  errands?: ErrandsDeps;
}

/** What a search was asked, as it ran: the words (cleaned) and the filters (null: none). */
export interface ElsewhereAsk {
  term: string;
  from: string | null;
  before: string | null;
  after: string | null;
}

/**
 * The tools a reply is offered: the search (in a group, of that group only), the clock, the file; the web search when it is (`web`);
 * and, last, `ask_agent` when it is (`ask`: errands, ask.ts).
 */
export function toolSpecs(where: { place: Place; web?: boolean; ask?: boolean; file?: false }): ToolSpec[] {
  const search = where.file === false ? withoutFileTool(searchSpec(where.place)) : searchSpec(where.place);
  return [search, clockSpec, ...(where.file === false ? [] : [fileSpec]), ...(where.web === true ? [webSpec] : []), ...(where.ask === true ? [askSpec] : [])];
}


/**
 * The search as a reply offered no `read_file` is told of it (errands B6b, Y's answer; fix round 2, review finding 7): its description
 * without the pointer to a tool it does not have. A description that still names it would be a broken promise: throws.
 */
function withoutFileTool(spec: ToolSpec): ToolSpec {
  const description = spec.description.replace(FILE_POINTER, "");
  if (description.includes(READ_FILE)) throw new Error("toolSpecs: the search's description names read_file where it is not offered");
  return { ...spec, description };
}

/**
 * The tools a request is sent (port-impl.ts `begin`, at admission): when what the request RENDERS holds an album (agents/context.ts
 * `BuiltContext.albums`), `read_file` in its album wording (file.ts `albumFileSpec`) and the search's description naming `files` /
 * `moreFiles` (search.ts `albumSearchWording`); else every tool exactly as offered — de3c6525's bytes for a request that shows no album
 * (T4 part 3, item 1). The same bytes either way, so the same reservation and hold.
 */
export const withAlbumWording = (tools: readonly ToolSpec[], albums: boolean): ToolSpec[] =>
  tools.map((tool) => (!albums ? tool : tool.name === READ_FILE ? albumFileSpec : tool.name === SEARCH_MESSAGES ? { ...tool, description: albumSearchWording(tool.description) } : tool));

/** What each tool's work is (its status while it runs, what it is counted under). */
const KINDS: Readonly<Record<string, Activity>> = { [SEARCH_MESSAGES]: "search", [READ_FILE]: "file", [CURRENT_TIME]: "time" };
/** `ask_agent`: at most one call a reply (a second is the loop's answer, loop.ts `LoopGuard`). */
const ASK_PER_REPLY = 1;

/**
 * Runs one call for `scope`'s reply: a call of a tool `toolSpecs` offers whose input its schema took (the worker checks
 * both). A call it cannot answer is answered with an error (`{ error }`), never a rejection; a failure of the database or
 * the blob store rejects (the worker answers the model with its own error and logs the failure's kind).
 */
export async function runTool(deps: ToolDeps, scope: RunScope, call: ToolCall, signal: AbortSignal, webSlots: Slots | null = null): Promise<ToolOutcome> {
  const input = call.input as Record<string, unknown>;
  switch (call.name) {
    case SEARCH_MESSAGES:
      return searchMessages(deps, scope, input as { query: string; from?: string; before?: string; after?: string }, signal);
    case CURRENT_TIME:
      return { output: currentTime(deps.now?.() ?? new Date(), deps.config.siteTimezone) };
    case READ_FILE:
      return readFile(deps, scope, input as { file: string; from?: number }, signal);
    case ASK_AGENT:
      // Nothing of `input` is read: the tool takes no argument (ask.ts).
      return askAgentTool(deps.errands, scope);
    case SEARCH_OWN_WORDS:
      return searchOwnWords(deps, scope, input as { query: string }, signal);
    case SEARCH_WEB:
      if (!deps.webEngine || !webSlots) return { output: { error: UNUSABLE } };
      return searchWebTool(
        {
          engine: deps.webEngine,
          slots: webSlots,
          config: deps.config.tools.web,
          resultMaxWeight: deps.config.tools.resultMaxWeight,
          timeZone: deps.config.siteTimezone,
          db: deps.db,
          log: deps.log,
        },
        scope,
        input as { query: string },
        signal,
      );
    default:
      return { output: { error: UNUSABLE } };
  }
}

/**
 * The toolbox of the service's port (app.ts): every reply is offered the three tools (`begin` decides first whether it
 * may be offered any), each at most as often as its own `TOOLS` count allows in one reply. With a web engine (the site
 * offers web search) a run `begin` found may have it (`where.web`: its Agent's `webSearch` on — in every lane, on every
 * model, lane websearch2) is offered `search_web` too — `TOOLS.web.perReply` a reply, kind `web` — and its system text
 * says what it is for (`web` "offered"); any other run there (its Agent's switch off) is offered the three and told it
 * cannot go online in this reply (`web` "unavailable"). Without one, the offer is exactly the three tools, with no `web`.
 */
export function createToolbox(deps: ToolDeps): Toolbox {
  const { searchPerReply, filePerReply, timePerReply } = deps.config.tools;
  const web = deps.webEngine ? deps.config.tools.web : null;
  // The engine calls in the whole service at once (`TOOLS.web.maxAtOnce`): one more is refused at once.
  const slots = web ? createSlots(web.maxAtOnce, web.maxAtOnce) : null;
  const run = (scope: RunScope, call: ToolCall, signal: AbortSignal) => runTool(deps, scope, call, signal, slots);
  return {
    offer: (_run, where) => {
      // An errand's opening (errands B4b): `search_own_words` alone, at most `ERRANDS.ownWordSearches` times, with no activity kind
      // (nothing of the opening is shown to its owner); none at all when that number is 0.
      if (where.errand === "opening") {
        const n = deps.config.errands.ownWordSearches;
        const perTool: Record<string, number> = n > 0 ? { [SEARCH_OWN_WORDS]: n } : {};
        return { tools: n > 0 ? [ownWordsSpec] : [], perTool, kinds: {} };
      }
      // `ask_agent` (errands): only where `begin` found the run may ask (`where.ask`) and the toolbox has errands to ask. Otherwise
      // every part of the offer is exactly what it was before errands.
      const ask = where.ask === true && deps.errands !== undefined;
      // Y's answer in an errand's conversation (errands B6b): a social reply's tools without `read_file`.
      const file = where.errand === "answer" ? ({ file: false } as const) : {};
      const all = { [SEARCH_MESSAGES]: searchPerReply, [READ_FILE]: filePerReply, [CURRENT_TIME]: timePerReply };
      const base: Record<string, number> = where.errand === "answer" ? { [SEARCH_MESSAGES]: searchPerReply, [CURRENT_TIME]: timePerReply } : all;
      const perTool = ask ? { ...base, [ASK_AGENT]: ASK_PER_REPLY } : base;
      const kinds = (): Record<string, Activity> => {
        const known: Record<string, Activity> = ask ? { ...KINDS, [ASK_AGENT]: "ask" } : { ...KINDS };
        if (where.errand === "answer") delete known[READ_FILE];
        return known;
      };
      const asking = ask ? { ask: true as const } : {};
      if (web === null) return { tools: toolSpecs({ place: where.place, ask, ...file }), perTool, kinds: kinds(), ...asking };
      const offered = where.web === true;
      return {
        tools: toolSpecs({ place: where.place, web: offered, ask, ...file }),
        perTool: offered ? { ...perTool, [SEARCH_WEB]: web.perReply } : perTool,
        kinds: offered ? { ...kinds(), [SEARCH_WEB]: "web" as const } : kinds(),
        web: offered ? "offered" : "unavailable",
        ...asking,
      };
    },
    run,
  };
}
