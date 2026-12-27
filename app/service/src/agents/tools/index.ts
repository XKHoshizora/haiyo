import type { FastifyBaseLogger } from "fastify";
import type { BlobStore } from "../../attachments/blob.ts";
import { pollSpec } from "../../messages/polls.ts";
import { choiceSpec } from "../../messages/choices.ts";
import type { Config } from "../../config.ts";
import type { Place } from "../../social/place.ts";
import type { Db } from "../../db.ts";
import type { Judge } from "../../judge/client.ts";
import { countedJudge } from "../../judge/day.ts";
import { argumentText, type ToolCall, type ToolSpec } from "../../models/gateway.ts";
import type { Searches } from "../../messages/walk.ts";
import { createSlots, type Slots } from "../../slots.ts";
import type { Toolbox } from "../port-impl.ts";
import { UNUSABLE } from "../runtime/loop.ts";
import type { Activity, RunTicket, StatusOf, ToolOutcome } from "../runtime/port.ts";
import { activitySpec, MY_ACTIVITY, myActivity } from "./activity.ts";
import { clockSpec, CURRENT_TIME, currentTime, zoneOf } from "./clock.ts";
import { albumFileSpec, fileSpec, READ_FILE, readFile } from "./file.ts";
import { APP_GUIDE, GUIDE_PER_REPLY, guideSpec } from "./guide.ts";
import { guideText } from "./guide-text.ts";
import type { RunRefs } from "./refs.ts";
import type { Given } from "../given.ts";
import { albumSearchWording, FILE_POINTER, SEARCH_MESSAGES, searchMessages, searchSpec } from "./search.ts";
import type { WebEngine } from "./web/engine.ts";
import type { HeldSearch } from "./web/hold.ts";
import { SEARCH_WEB, searchWebTool, webSpec } from "./web/tool.ts";
import type { ErrandsDeps } from "../../errands/seams.ts";
import { ASK_AGENT, askSpec, runAskAgent } from "./ask.ts";
import { ownWordsSpec, SEARCH_OWN_WORDS, searchOwnWords } from "./own-words.ts";
import { GENERATE_IMAGE, generateImageTool, IMAGE_PER_REPLY, imageEditSpec, imageSpec, type DrawScope } from "./image.ts";
import type { Pictures } from "../../images/pipeline.ts";
import { SEND_FILE, sendFileSpec, sendFileOfficeSpec, sendFileTool, type SendScope } from "./send-file.ts";
import { mayTellSpec } from "../tell/words.ts";
import { TIMER, timerSpec } from "../timers/words.ts";

export { ASK_AGENT } from "./ask.ts";
export { CURRENT_TIME } from "./clock.ts";
export { APP_GUIDE } from "./guide.ts";
export { isTableName, mayBeDocument, READ_FILE } from "./file.ts";
export { SEARCH_MESSAGES } from "./search.ts";
export { SEARCH_WEB } from "./web/tool.ts";
export { GENERATE_IMAGE } from "./image.ts";
export { SEND_FILE } from "./send-file.ts";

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
  readonly activity?: true;
  readonly refs: RunRefs;
  readonly heardTo: number;
  /**
   * Task TZ: the zone of the person the reply answers (port-impl.ts `hearerOf`), the one its "now" is told in — the clock, the search's
   * day filters and `when`, the dates of what the web search found are in it, never a second zone. Absent (a scope a test builds): UTC.
   */
  readonly timeZone?: string;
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
   * owner's) or a continuation of that exact message: only then do the owner's own typed words exempt a query from the web
   * search's guard — never for a call someone else made, even one the owner's 重试 made the owner's own reply, nor for a relay
   * (review 5, item 7).
   */
  readonly ownerAsked?: boolean;
  /** What the run has read so far (agents/given.ts): with somebody else's text in sight its queries are held to the notes more strictly. */
  readonly given?: Given;
  /** When present, only this admitted message can exempt the owner's query. */
  readonly ownerSeq?: number;
  /**
   * In its Agent's own conversation, where what its call shows begins (context.ts `BuiltContext.shownFrom`): its search
   * leaves out the owner's messages it is shown, and only those (`searchRows` `answering`). Absent or null: from the
   * Agent's last posted reply on.
   */
  readonly shownFrom?: number | null;
  /**
   * Errands (`ask_agent`, ask.ts): how many completed rounds of the reply handed the model more than the site's own words (port-impl.ts
   * `RunFlags.roundsWithResults`). Above 0, an ask is refused `not_now`. Absent: 0.
   */
  readonly roundsWithResults?: number;
  /** Errands: an ask-back's choices can hang under this reply as buttons (agents/port/tools.ts). Absent: they are asked in words. */
  readonly buttons?: true;
  /** Errands: the tap this ask is for (its message's seq); the service asks, before the model is called (port/begin.ts). */
  readonly tap?: number;
  /**
   * A run whose record has a file not shown (port-impl.ts `RunFlags.filesRead`): `read_file` returns what its page shows of the file
   * (`ToolOutcome.credit`, file.ts), which the worker credits only once a model call carrying it was answered, for what it was given of it (`AgentPort.credit`).
   * The tool itself records nothing. Absent: no credit is returned.
   */
  readonly creditsFiles?: true;
  /**
   * Pictures in chat (image.ts `generate_image`): a run offered the tool — the owner's message it may draw for and the run's hands
   * (port-impl.ts `tool`). Absent for every other run: a call of the tool is then unusable.
   */
  readonly draw?: DrawScope;
  /**
   * An Agent can hand over a file (send-file.ts `send_file`, design 2026-12-10): a run offered the tool — the site's limits and the
   * run's hands (port-impl.ts `tool`). Absent for every other run: a call of the tool is then unusable.
   */
  readonly send?: SendScope;
  /** A reply that may make a table with that tool: `read_file` of one says so (file.ts `SENT_TABLE_NOTE`). */
  readonly tables?: true;
}

export interface ToolDeps {
  db: Db;
  blobs: BlobStore;
  /** Whose batch is looked at next (app `Deps.searches`): an Agent's searches take their turns as a person's do, under its own principal. */
  searches: Searches;
  /**
   * (`siteTimezone`: the accounting day — when an errand's day numbers start again, `ask_agent`'s `again`. `social`: what the guide may
   * speak of; absent, as off.)
   */
  config: Partial<Pick<Config, "chatChoices" | "siteModelOffice" | "social">> & Pick<Config, "searchStatementTimeoutMs" | "tools" | "errands" | "siteTimezone" | "judge">;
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
  /**
   * Pictures in chat (app `Deps.pictures`, images/pipeline.ts): the pipeline, when the site can draw (`IMAGES.enabled` and one picture
   * priced). None (the default): no run is offered `generate_image`, whatever `begin` says (`where.draw`), and nothing a run is offered
   * or told differs from before.
   */
  pictures?: Pictures | null;
  /** The judgement model, when the site has one: what `generate_image` asks whether the owner's words tell which picture (tools/image.ts). */
  judge?: Judge | null;
}

/** What a search was asked, as it ran: the words (cleaned) and the filters (null: none). */
export interface ElsewhereAsk {
  term: string;
  from: string | null;
  /** `from` is an account's handle, not a name (messages/search.ts `SearchRowsOptions`). */
  fromAccount?: boolean;
  before: string | null;
  after: string | null;
}

/**
 * The tools a reply is offered: the search (in a group, of that group only), the clock, the file; the web search when it is (`web`);
 * and, last, `ask_agent` when it is (`ask`: errands, ask.ts). (What the toolbox adds after them — `consult_owner`, `app_guide`,
 * `send_file`, `generate_image` — is its offer's: `createToolbox`.)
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

/**
 * Errands milestone 2, R2 (D4): `consult_owner({about})` — an errand's `step` (X's) or `answer` (Y's) asks its own owner something only
 * the owner can settle. The service does it at the post (`ErrandsDeps.consultOwner`): Y's owner gets `asks_you` linked to the message, X's an
 * interim report. Offered only where `begin` says (`where.consult`), at most once a reply. Its result is the service's state and the fixed
 * note of it (`CONSULT_NOTES`): material, never a sentence to repeat. Nothing here logs what was asked.
 */
export const CONSULT_OWNER = "consult_owner";
/** The longest `about` the model may write (characters); the schema holds it (`maxLength`). */
export const CONSULT_ABOUT_MAX = 200;
export const consultSpec: ToolSpec = {
  name: CONSULT_OWNER,
  description: "对方问到只有你的主人才能定的事、资料里又没有答案时用：系统会在你这条消息发出后去问主人。about 简短写要问主人什么。结果里的 state 是这次的状态，note 是它的意思。",
  parameters: {
    type: "object",
    properties: { about: { type: "string", minLength: 1, maxLength: CONSULT_ABOUT_MAX, description: "要问主人什么，一句话" } },
    required: ["about"],
  },
};
/** `consult_owner`: at most one call a reply. */
const CONSULT_PER_REPLY = 1;
/** The fixed note of each state of `consult_owner` (said to the model, never posted). */
export const CONSULT_NOTES: Readonly<Record<"noted" | "not_now" | "unavailable", string>> = {
  noted: "记下了：这条消息发出后系统会去问主人。这条消息里照常回复对方，不要编主人的回答。",
  not_now: "这次问不了主人。照常回复对方，不要编主人的回答。",
  unavailable: "现在问不了主人。照常回复对方，不要编主人的回答。",
};

/** One call of `consult_owner` for `scope`'s reply: the service's answer (`ErrandsDeps.consultOwner`) with its note. */
async function consultOwnerTool(errands: ErrandsDeps | undefined, scope: RunScope, input: { about?: unknown }): Promise<ToolOutcome> {
  if (!errands || typeof input.about !== "string" || input.about.trim() === "") return { output: { error: UNUSABLE } };
  const about = Array.from(input.about.trim()).slice(0, CONSULT_ABOUT_MAX).join("");
  const state = await errands.consultOwner({ runId: scope.id, agentId: scope.agentId, ownerId: scope.ownerId, conversationId: scope.conversationId }, about);
  return { output: { state, note: CONSULT_NOTES[state] }, ...(state === "noted" ? { changed: true as const } : {}) };
}

/**
 * `send_file` making an Office file (design 2026-12-16 §3): a table when its input names a `.xlsx` or holds `sheets`, a document for a
 * `.docx`, a PDF for a `.pdf` — read from the first characters the model writes, so that the status shows from the start of a call that
 * can take half a minute to write.
 */
export const officeStatus: StatusOf = (tool, input) => {
  if (tool !== SEND_FILE) return undefined;
  if (/"sheets"\s*:|\.xlsx\s*"/i.test(input)) return "table";
  if (/\.docx\s*"/i.test(input)) return "document";
  if (/\.pdf\s*"/i.test(input)) return "pdf";
  return undefined;
};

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
    case MY_ACTIVITY:
      return myActivity(deps.db, scope, input);
    case CURRENT_TIME:
      return { output: currentTime(deps.now?.() ?? new Date(), zoneOf(scope)), ours: true };
    case APP_GUIDE:
      // (What the site has as the call is made, asked of the same places its offer is.)
      return { output: { guide: guideText({ social: deps.config.social?.enabled === true, asks: deps.config.social?.enabled === true && deps.config.errands?.crossOwner === true, office: deps.config.siteModelOffice === "on", pictures: deps.pictures != null, web: deps.webEngine != null, timers: deps.judge != null }) }, ours: true };
    case READ_FILE:
      return readFile(deps, scope, input as { file: string; from?: number }, signal);
    case ASK_AGENT:
      // Nothing of `input` is read: the tool takes no argument (ask.ts).
      return runAskAgent({ db: deps.db, errands: deps.errands, siteTimezone: deps.config.siteTimezone, now: deps.now }, scope);
    case SEARCH_OWN_WORDS:
      return searchOwnWords(deps, scope, input as { query: string }, signal);
    case CONSULT_OWNER:
      return consultOwnerTool(deps.errands, scope, input);
    case SEND_FILE:
      // (With the arguments' own text where the provider streamed it: a table's numbers are read from it as written.)
      return sendFileTool({ db: deps.db, blobs: deps.blobs, log: deps.log, resultMaxWeight: deps.config.tools.resultMaxWeight }, scope, input, signal, argumentText(call));
    case GENERATE_IMAGE:
      return generateImageTool({ pictures: deps.pictures, db: deps.db, judge: countedJudge(deps, deps.judge) }, scope, input as { prompt?: unknown; images?: unknown }, signal);
    case SEARCH_WEB:
      if (!deps.webEngine || !webSlots) return { output: { error: UNUSABLE } };
      return searchWebTool(
        {
          engine: deps.webEngine,
          slots: webSlots,
          config: deps.config.tools.web,
          resultMaxWeight: deps.config.tools.resultMaxWeight,
          timeZone: zoneOf(scope),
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
  // Whether there is an engine is asked at each offer and each call, never kept: the app's is there only while it has a key, which the
  // back office may set or clear while the service runs (app.ts `liveDep`).
  const webNow = () => (deps.webEngine ? deps.config.tools.web : null);
  // The engine calls in the whole service at once (`TOOLS.web.maxAtOnce`): one more is refused at once.
  const slots = createSlots(deps.config.tools.web.maxAtOnce, deps.config.tools.web.maxAtOnce);
  const run = (scope: RunScope, call: ToolCall, signal: AbortSignal) => runTool(deps, scope, call, signal, slots);
  return {
    offer: (_run, where) => {
      const web = webNow();
      // An errand's opening (errands B4b): `search_own_words` alone, at most `ERRANDS.ownWordSearches` times, with no activity kind
      // (nothing of the opening is shown to its owner); none at all when that number is 0.
      if (where.errand === "opening") {
        const n = deps.config.errands.ownWordSearches;
        const perTool: Record<string, number> = n > 0 ? { [SEARCH_OWN_WORDS]: n } : {};
        return { tools: n > 0 ? [ownWordsSpec] : [], perTool, kinds: {} };
      }
      // Milestone 2, R2 (D4): `consult_owner` where `begin` found the run may consult (`where.consult`: a lifted step or answer) and the
      // toolbox has errands to ask. X's step (D5): that tool alone — its one augmentation besides the guarded web search (R6's).
      const consult = where.consult === true && deps.errands !== undefined;
      if (where.errand === "step") {
        const step = consult ? { tools: [consultSpec], perTool: { [CONSULT_OWNER]: CONSULT_PER_REPLY } } : { tools: [] as ToolSpec[], perTool: {} as Record<string, number> };
        // R6 (D5, D11): the guarded web search, where the site has an engine and X's Agent has the switch on. The act's limit
        // (`stepSearches`, over every attempt at the turn) is the hold's — it answers in the search's own words and counts its refusal;
        // the offer is a reply's ordinary number, and none at all when `stepSearches` is 0.
        const searches = web !== null && where.web === true && deps.config.errands.stepSearches > 0 ? web.perReply : 0;
        if (searches <= 0) return { ...step, kinds: {} };
        return { tools: [...step.tools, webSpec], perTool: { ...step.perTool, [SEARCH_WEB]: searches }, kinds: { [SEARCH_WEB]: "web" as const }, web: "offered" };
      }
      // `ask_agent` (errands): only where `begin` found the run may ask (`where.ask`) and the toolbox has errands to ask. Otherwise
      // every part of the offer is exactly what it was before errands.
      const ask = where.ask === true && deps.errands !== undefined;
      // Y's answer in an errand's conversation (errands B6b): a social reply's tools without `read_file`.
      const file = where.errand === "answer" ? ({ file: false } as const) : {};
      const all = { [SEARCH_MESSAGES]: searchPerReply, [READ_FILE]: filePerReply, [CURRENT_TIME]: timePerReply, [APP_GUIDE]: GUIDE_PER_REPLY };
      const base: Record<string, number> = where.errand === "answer" ? { [SEARCH_MESSAGES]: searchPerReply, [CURRENT_TIME]: timePerReply } : all;
      const asked = ask ? { ...base, [ASK_AGENT]: ASK_PER_REPLY } : base;
      // (Y's lifted answer: `consult_owner` after its tools, at most once a reply. Clamped, the offer is exactly milestone 1's.)
      const consulting = consult && where.errand === "answer";
      const perTool = consulting ? { ...asked, [CONSULT_OWNER]: CONSULT_PER_REPLY } : asked;
      const withConsult = (tools: ToolSpec[]): ToolSpec[] => (consulting ? [...tools, consultSpec] : tools);
      const kinds = (): Record<string, Activity> => {
        const known: Record<string, Activity> = ask ? { ...KINDS, [ASK_AGENT]: "ask" } : { ...KINDS };
        // my_activity has no public count. "search" means chat history, including in the status shown
        // while the tool runs. The private lookup still has its own name on the replay trace.
        if (where.errand === "answer") delete known[READ_FILE];
        return known;
      };
      const asking = ask ? { ask: true as const } : {};
      // Pictures in chat: `generate_image`, last, where `begin` found the reply answers a message its owner wrote (`where.draw`) and the
      // site can draw (`deps.pictures`) — never in an errand's answer. Its repeats are its own to answer (`repeatsToTool`). With an
      // engine that takes pictures (`pictures.edit`, design 2026-12-09) it is offered with `images`; without, exactly as it was.
      const drawing = where.draw === true && deps.pictures != null && where.errand === undefined;
      // The guide (guide.ts): `app_guide`, to every reply that gets here but an errand's answer, which is written for another Agent. Nothing
      // is shown while it runs: it looks into nothing of anybody's.
      // An Agent can hand over a file (design 2026-12-10): `send_file`, after the reply's other tools and before the picture, to every
      // reply that gets here — its own conversation, a group, a social conversation — but an errand's answer (`where.errand`): an
      // errand's turn posts only the text its checks read, never an attachment (conversation.ts `postAsAgent`). It has no count of
      // its own (`perTool`: a tool with none has the reply's round cap alone — what one message can carry is the tool's to say, and a
      // call past it writes nothing) and no activity kind (nothing is looked up, nothing shown while it runs).
      const sending = where.errand === undefined;
      const activity = where.activity && where.place === "own" && sending;
      // Timers (agents/timers, design 2026-12-16 step 2): `timer`, after those, in the Agent's own conversation and in a group — never in a
      // social conversation (but a group of Agents, for an answer to the Agent's own owner: `where.timer`), an errand's turn or a timer's
      // own reply (`where.timed`) — and only where the site has a decision model, which the tool asks before it saves one. A tap alone
      // offers it only where it answers the Agent's question about what the owner typed (`where.continues`); the tool itself checks the
      // owner's words (timers/tool.ts). Its count is the reply's round cap alone, and nothing is shown while it runs.
      const words = sending && (!where.tapOnly || where.continues === true) && where.timed !== true;
      const timer = words && (where.place === "own" || where.place === "group" || where.timer === true) && deps.judge != null;
      // Who may be told what (agents/tell): `may_tell`, in the Agent's own conversation alone, where its owner has just named one of their
      // friends (`where.tell`), under the same conditions — but without a decision model too: taking back asks nobody, and of a new one
      // the tool itself says that it cannot be noted now.
      const tell = words && where.place === "own" && where.tell === true ? [mayTellSpec] : [];
      // A reply whose model may make Office files (`where.office`) is offered the tool with `sheets` and
      // Markdown documents, and its status says 正在做表格… / 正在写文档… / 正在排 PDF… from the moment the model starts writing one
      // (`officeStatus`); every other reply exactly as before.
      const cards = deps.config.chatChoices === "on" && where.choices && (where.place === "own" || where.place === "group") && !where.timed
        ? [choiceSpec, ...(where.place === "group" && where.poll ? [pollSpec] : [])] : [];
      // (`timer` answers its own repeats: the number a model guessed may be the one it is then told.)
      const withSend = <T extends { tools: ToolSpec[] }>(offer: T): T & { statusOf?: StatusOf; repeatsToTool?: readonly string[] } =>
        sending
          ? { ...offer, tools: [...offer.tools, guideSpec, where.office === true ? sendFileOfficeSpec : sendFileSpec, ...(activity ? [activitySpec] : []), ...(timer ? [timerSpec] : []), ...tell, ...cards], ...(where.office === true ? { statusOf: officeStatus } : {}), ...(timer ? { repeatsToTool: [TIMER] } : {}) }
          : offer;
      const withDraw = <T extends { tools: ToolSpec[]; perTool: Record<string, number>; kinds: Record<string, Activity> }>(plain: T) => {
        const offer = withSend(plain);
        return drawing
          ? { ...offer, tools: [...offer.tools, deps.pictures?.edit != null ? imageEditSpec : imageSpec], perTool: { ...offer.perTool, [GENERATE_IMAGE]: IMAGE_PER_REPLY }, kinds: { ...offer.kinds, [GENERATE_IMAGE]: "image" as const }, draw: true as const, repeatsToTool: [...(offer.repeatsToTool ?? []), GENERATE_IMAGE] }
          : offer;
      };
      if (web === null) return withDraw({ tools: withConsult(toolSpecs({ place: where.place, ask, ...file })), perTool, kinds: kinds(), ...asking });
      const offered = where.web === true;
      return withDraw({
        tools: withConsult(toolSpecs({ place: where.place, web: offered, ask, ...file })),
        perTool: offered ? { ...perTool, [SEARCH_WEB]: web.perReply } : perTool,
        kinds: offered ? { ...kinds(), [SEARCH_WEB]: "web" as const } : kinds(),
        web: offered ? ("offered" as const) : ("unavailable" as const),
        ...asking,
      });
    },
    run,
  };
}
