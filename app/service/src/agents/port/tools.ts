// Tool calls, search holds, extensions of a reply’s budget and the activity shown while it runs.
import { lockAccount, MICRO_PER_POINT } from "../../accounts/store.ts";
import { raiseHold, type ChargeTo } from "../../metering/admit.ts";
import { runPartyDisabledSql } from "../../principals/active.ts";
import { friendRoomFor, othersRoomFor } from "../../metering/others.ts";
import { ADMITTED_PRICE_SQL, admittedPrice, assertCount, chargeableModelMicro, costMicro, costsNothing, costSoFarMicro } from "../../metering/prices.ts";
import { classOf } from "../../metering/wallet.ts";
import { planPoll, START_POLL } from "../../messages/polls.ts";
import { choiceInput, OFFER_CHOICES } from "../../messages/choices.ts";
import type { ToolCall } from "../../models/gateway.ts";
import { searchesAgainstBound } from "../../site-numbers.ts";
import { ASK_AGENT } from "../tools/ask.ts";
import { CONSULT_OWNER, SEARCH_WEB, type RunScope } from "../tools/index.ts";
import { markToolsOff, markToolsOn } from "../../providers/store.ts";
import { createWhisper, type WhisperBody } from "../../whispers/store.ts";
import { addRead } from "../runtime/context.ts";
import { openPictureMicroOfRun } from "../../images/records.ts";
import { ledgerForMoney } from "../../images/settings.ts";
import { GENERATE_IMAGE, type DrawScope } from "../tools/image.ts";
import { firstLookFailed } from "../first-look.ts";
import { ALBUM_MIN } from "../../messages/model.ts";
import { IMAGE_AFTER_FILE, imageMessageFull, SEND_FILE, type SendScope } from "../tools/send-file.ts";
import { mayTellTool } from "../tell/tool.ts";
import { MAY_TELL } from "../tell/words.ts";
import { timerTool } from "../timers/tool.ts";
import { TIMER } from "../timers/words.ts";
import { UNUSABLE } from "../runtime/loop.ts";
import {
  RunNotRunning,
  type Activity,
  type Delta,
  type Estimated,
  type FileCredit,
  type RunTicket,
  type SpentSoFar,
  type ToolOutcome,
  type Usage,
} from "../runtime/port.ts";
import { cleanText, type SpeakerRole } from "../runtime/prompt.ts";
import { readResult } from "../given.ts";
import { BY_YOU } from "../tools/search.ts";
import { errandSearch, holdSearch as preHoldSearch, SearchRefused, type HeldSearch, type RefusedBy } from "../tools/web/hold.ts";
import { fuseLine, WEB_NO_MONEY, WEB_QUERY_PRIVATE, WEB_UNAVAILABLE, type WebScope } from "../tools/web/tool.ts";
import { budgetReachedWith } from "../runs.ts";
import { pastLifetime } from "../../errands/engine.ts";
import { guardHit } from "../../errands/guard.ts";
import { groupQueryHit } from "../friends/guard.ts";
import { countClips } from "./state.ts";
import { errandAccess } from "./errands.ts";
import type { PortContext } from "./methods.ts";

/**
 * What a provider model's owner is told, once, when a reply finds it cannot use tools (`toolsUnusable`): a whisper in
 * that reply's conversation, offering no button (nothing to answer).
 */
export const TOOLS_OFF: WhisperBody = { text: "这个模型不支持查东西，已改为普通聊天。可以在模型设置里重新打开再试。", actions: [] };

/** The metric of each bound that refuses a web search at its pre-hold (README "Metrics in the log"); none for a run no search can be held for. */
const REFUSED_METRIC: Readonly<Record<RefusedBy, string | null>> = {
  reply_cap: "web_refused_reply_cap",
  lane_budget: "web_refused_lane_budget",
  no_points: "web_refused_no_points",
  site_fuse: "web_site_fuse_refused",
  unavailable: null,
  // Errands milestone 2 (R6, D11): an errand run's search refused by its errand (counts only, nothing of the search or the errand).
  errand: "web_refused_errand",
  step_searches: "web_refused_step_searches",
  thread_searches: "web_refused_thread_searches",
};

export const toolsMethods = {
  emit(run: RunTicket, delta: Delta): void {
    // Checked now and again when the hub delivers it, against the flags it was emitted under: once the pause, delete or
    // removal from the run's group has answered, no delta goes out, however late it is delivered. A run that has
    // finished emits nothing, and a run in a group never does (to nobody, its owner included).
    const flags = this.flags.get(run.id);
    // (Nor does a run that serves an errand: an opening is never streamed to its owner, B4a.)
    if (!flags || flags.silenced || flags.place !== "own" || flags.errand !== null) return;
    this.deps.realtime.pushDelta(run.ownerId, run.conversationId, run.id, delta, () => !flags.silenced);
  },

  /**
   * `AgentPort.tool`: through the toolbox that offered the tool (`begin`), for the run's scope as `begin` set it; with no
   * toolbox, or for a run this process did not begin with tools, nothing was offered and nothing runs.
   */
  async tool(run: RunTicket, call: ToolCall, signal: AbortSignal, until?: number, spent?: SpentSoFar): Promise<ToolOutcome> {
    const box = this.deps.toolbox;
    const flags = this.flags.get(run.id);
    if (!box || !flags?.tools) return Promise.reject(new Error("no tool is offered to this run"));
    // (This call's own round, kept: an answer that comes after the worker has gone on without it is not counted in the next.)
    const round = (flags.round ??= { calls: 0, ours: 0 });
    round.calls += 1;
    if (flags.tools.tapOnly && (((call.name === TIMER || call.name === MAY_TELL) && !flags.tools.continues) || call.name === ASK_AGENT || call.name === "my_activity")) {
      return { output: { error: UNUSABLE } };
    }
    // Pictures in chat (tools/image.ts): `generate_image` for a reply offered it — the owner's message it draws for, the worker's
    // deadline, its transactions under the run's locks (`lockRun`), and where a stored picture and the owner's note are kept for the
    // post (`RunFlags.picture`, `pictureNote`). Its outcome says the reply now carries a picture or that note (`ToolOutcome.carries`).
    // An Agent can hand over a file (tools/send-file.ts): `send_file` for any reply but an errand's or a friend chat's (neither is
    // offered it: each posts only the text its guard read) — the site's limits, its transactions under the run's locks (`lockRun`), and
    // where a stored file is kept for the post (`RunFlags.files`). A reply that holds one is posted when it ends with no words or is
    // stopped (`ToolOutcome.carries` "note": a reply that FAILS still fails, and its files are retired with it).
    if (call.name === OFFER_CHOICES || call.name === START_POLL) {
      if (!flags.tools.source || this.deps.config.chatChoices !== "on") return { output: { error: UNUSABLE } };
      // (Those an errand may be for hang under this reply already, by the service's own hand: that is what was wanted.)
      if (flags.choice?.who && call.name === OFFER_CHOICES) return { output: { state: "offered", note: "按钮已经带在这条回复的下方了，就是对得上的那几个，不用再做一遍。只差你用自己的话问一句要找哪一个。" } };
      if (flags.choice) return { output: { state: "already_offered", note: "这条回复已有一组选项，其余内容请用文字说明。" } };
      if (call.name === START_POLL) {
        if (flags.place !== "group" || !flags.tools.poll) return { output: { error: UNUSABLE } };
        const plan = await planPoll(this.deps.db, run, flags.tools.source, call.input);
        if (plan.card) flags.choice = plan.card;
        if (plan.point) flags.pollPoint = plan.point;
        return { output: plan.output };
      }
      const input = choiceInput.safeParse(call.input);
      if (!input.success) return { output: { error: "问题限 1 到 40 字，选项 2 到 4 个且不重复，每个 1 到 12 字。只用单行纯文字，不带链接、账号或引用。" } };
      flags.choice = { ...input.data, ...flags.tools.source };
      return { output: { state: "offered", note: "卡片已经带上了这个问题和选项，会显示在这条回复的下方。最后的话不用再问一遍，也不用解释可以点。" } };
    }
    if (call.name === SEND_FILE) {
      if (flags.errand !== null || flags.friend !== undefined) return Promise.resolve({ output: { error: UNUSABLE } });
      const { attachmentsPerMessage, attachmentQuotaBytes, attachmentSiteQuotaBytes } = this.deps.config;
      const office = this.deps.config.siteModelOffice === "on" ? flags.model?.source : undefined;
      const send: SendScope = {
        perMessage: attachmentsPerMessage,
        quotas: { attachmentQuotaBytes, attachmentSiteQuotaBytes },
        maxBytes: this.deps.config.attachmentMaxBytes,
        ...(office === undefined ? {} : { office }),
        unshown: () => (flags.coverage ?? []).flatMap((e) => e.items.flatMap((it) => (it.state === "omitted" ? [it.id] : []))),
        held: () => flags.files?.length ?? 0,
        mine: (id) => flags.files?.find((f) => f.id.toLowerCase() === id.toLowerCase()) ?? null,
        named: (name) => flags.files?.find((f) => f.name.toLowerCase() === name.toLowerCase()) ?? null,
        pictured: () => flags.picture !== undefined || (flags.drawing ?? 0) > 0,
        locked: (fn) =>
          this.deps.db.tx(async (t) => {
            const { state } = await this.lockRun(t, run);
            return fn(t, { interrupted: state.interrupted });
          }),
        stored: (file, instead) => {
          const at = instead === null ? -1 : (flags.files ?? []).indexOf(instead);
          if (at >= 0) {
            (flags.spareFiles ??= []).push(...flags.files!.splice(at, 1, file));
            return true;
          }
          const held = flags.files?.length ?? 0;
          const fits = held + (flags.picture !== undefined ? 1 : 0) < attachmentsPerMessage;
          if (fits) (flags.files ??= []).push(file);
          else (flags.spareFiles ??= []).push(file);
          return fits;
        },
      };
      const scope: RunScope = { ...run, place: flags.place, refs: flags.tools.refs, heardTo: flags.tools.heardTo, timeZone: flags.tools.timeZone, mark: flags.mark, send };
      return box.run(scope, call, signal).then((out) => (flags.picture !== undefined ? { ...out, carries: true as const } : (flags.files?.length ?? 0) > 0 ? { ...out, carries: "note" as const } : out));
    }
    if (call.name === GENERATE_IMAGE) {
      const drawFor = flags.tools.draw;
      if (drawFor === undefined) return Promise.resolve({ output: { error: UNUSABLE } });
      // A reply whose files already take every place one message has (`ATTACHMENTS_PER_MESSAGE`: its one, or an album's 10) has none for
      // a picture: said before anything is reserved or sent — as `send_file` counts a picture the reply holds (tools/send-file.ts), so
      // neither ever stores what its post could not carry.
      const { attachmentsPerMessage, attachmentQuotaBytes, attachmentSiteQuotaBytes } = this.deps.config;
      if ((flags.files?.length ?? 0) >= attachmentsPerMessage) {
        return Promise.resolve({ output: { error: attachmentsPerMessage < ALBUM_MIN ? IMAGE_AFTER_FILE : imageMessageFull(attachmentsPerMessage) } });
      }
      const drawScope: DrawScope = {
        ...drawFor,
        until: until ?? null,
        locked: (fn) =>
          this.deps.db.tx(async (t) => {
            const { state } = await this.lockRun(t, run);
            return fn(t, { interrupted: state.interrupted });
          }),
        stored: (picture) => {
          flags.picture = picture;
          delete flags.pictureNote;
        },
        note: (note) => {
          if (flags.picture === undefined) flags.pictureNote = note;
        },
        noted: () => flags.pictureNote,
        once: (key) => {
          const seen = (flags.pictureOnce ??= new Set<string>());
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        },
        // (The same memory: a key no `once` asks for.)
        refuseMore: () => void (flags.pictureOnce ??= new Set<string>()).add("refused"),
        refused: () => flags.pictureOnce?.has("refused") === true,
        // (Another call of this reply than this one, still running: this one is counted from before it runs.)
        drawing: () => (flags.drawing ?? 0) > 1,
        // (How far the vendor says it is, when it says: on the drawing's live signal only — never written.)
        progress: (value) => this.activity(run, "image", value),
      };
      const scope: RunScope = { ...run, place: flags.place, refs: flags.tools.refs, heardTo: flags.tools.heardTo, timeZone: flags.tools.timeZone, mark: flags.mark, draw: drawScope };
      flags.drawing = (flags.drawing ?? 0) + 1;
      // A wordless answer may still carry the owner's note. The final decision belongs to settlePicture.
      return box
        .run(scope, call, signal)
        .finally(() => void (flags.drawing! -= 1))
        .then((out) => (flags.picture !== undefined ? { ...out, carries: true as const } : flags.pictureNote !== undefined || (flags.files?.length ?? 0) > 0 ? { ...out, carries: "note" as const } : out));
    }
    // A timer (agents/timers/tool.ts): set, listed, changed or stopped in its own transactions, for the run's owner alone; the timers it
    // set or changed go with the reply (`RunFlags.timers`), and whoever sees them is told once each has committed.
    if (call.name === TIMER) {
      const place = flags.place;
      if (flags.errand !== null || flags.timed !== undefined || (place === "social" ? flags.friend?.kind !== "group" : flags.friend !== undefined) || !this.deps.judge) return { output: { error: UNUSABLE } };
      return timerTool(
        {
          db: this.deps.db,
          now: this.deps.timers?.now ?? (() => this.now()),
          judge: { judge: this.deps.judge ?? null, config: this.deps.config, log: this.deps.log },
          ...(this.deps.timers ? { changed: this.deps.timers.changed } : {}),
        },
        { runId: run.id, agentId: run.agentId, ownerId: run.ownerId, conversationId: run.conversationId, place },
        call.input,
        (flags.timers ??= []),
        (flags.timerNumbers ??= new Set()),
      );
    }
    // Who may be told what (agents/tell/tool.ts): kept or taken back in its own transaction, in the owner's own conversation alone.
    if (call.name === MAY_TELL) {
      if (flags.place !== "own" || flags.errand !== null || flags.friend !== undefined || flags.timed !== undefined) return { output: { error: UNUSABLE } };
      const { db, config, log, judge, memory } = this.deps;
      return mayTellTool(
        { db, config, log, judge: judge ?? null, wrote: (ownerId) => memory?.wrote?.(ownerId) },
        { runId: run.id, ownerId: run.ownerId, conversationId: run.conversationId },
        call.input,
        signal,
      );
    }
    const { shown, ownerAsked, ownerSeq, guard } = flags.tools;
    // A reply offered the web search: what it was shown and whose call it answers (its query guard), its pre-hold (`holdSearch`) —
    // and X's errand run, its own guard items (R6, D11: `errandGuard`, read by tools/web/tool.ts alone).
    const web = shown === undefined ? {} : { shown, given: flags.given, ownerAsked: ownerAsked === true, ownerSeq, holdSearch: () => this.holdSearch(run, spent), ...(guard !== undefined ? { errandGuard: guard } : {}) };
    // Errands: the rounds completed before this one, whose results the model was handed (`ask_agent` is refused after any).
    const rounds = flags.roundsWithResults;
    // An ask may make an errand that owes its opening here: this reply's end takes it (`recordIn`), before what waited.
    if (call.name === ASK_AGENT) flags.asked = true;
    // R7 fix round 1, finding 3 (D7): an extension's query is held to revision R's guard items too — the verbatim guard its text is held to
    // (`guardHit`: a 4-digit number or a date of a vault note not yet released, which A's instruction may carry), before the toolbox's own
    // query guard; a hit is refused in the query guard's words, so the engine is never called. Nothing of it is logged but the count.
    // An Agent group releases nothing. It has no errand revision, so it reads the speaker's
    // protected items at this search. The ordinary web guard still checks the members afterwards.
    if (call.name === SEARCH_WEB) {
      const query = cleanText(typeof (call.input as { query?: unknown } | null)?.query === "string" ? (call.input as { query: string }).query : "");
      const hit = flags.friend?.kind === "group"
        ? await groupQueryHit(this.deps.db, run, query)
        : flags.errand === "extension" && flags.step !== undefined && guardHit(query, flags.step.items);
      if (hit) {
        this.deps.log.info({ metric: "web_query_refused" }, "web search: a query was refused before it left the service");
        return Promise.resolve({ output: { error: WEB_QUERY_PRIVATE } });
      }
    }
    const scope: WebScope = { ...run, place: flags.place, refs: flags.tools.refs, heardTo: flags.tools.heardTo, timeZone: flags.tools.timeZone, mark: flags.mark, shownFrom: flags.tools.shownFrom, ...web, ...(rounds > 0 ? { roundsWithResults: rounds } : {}), ...(flags.filesRead ? { creditsFiles: true as const } : {}),
      ...(this.deps.config.siteModelOffice === "on" && flags.errand === null && flags.friend === undefined ? { tables: true as const } : {}),
      ...(call.name === ASK_AGENT && flags.tools.source && !flags.choice && this.deps.config.chatChoices === "on" ? { buttons: true as const } : {}) };
    if (call.name === "my_activity") {
      if (flags.recent === undefined || flags.place !== "own" || flags.errand !== null || flags.friend !== undefined) return { output: { error: UNUSABLE } };
      // A stopped answer can be posted without its trace. Remember a successful private read on the run
      // itself, so even that answer cannot become ordinary history for an unrelated opening. A refusal
      // hands the model no facts. A later replay of the placeholder hands it none either.
      return box.run({ ...scope, activity: true }, call, signal).then((out) => {
        if (Array.isArray((out.output as { items?: unknown } | null)?.items)) flags.activityMaterial = true;
        return out;
      });
    }
    // What it reads from here on counts too: a file it opens, the pages of a search, somebody else's lines it finds (agents/given.ts).
    if (call.name !== CONSULT_OWNER) return box.run(scope, call, signal).then((out) => {
      if (out.ours) round.ours += 1;
      if (flags.given) readResult(flags.given, call.name, out.output, (who) => who === BY_YOU || who.endsWith(`｜${"你的主人" satisfies SpeakerRole}`));
      // Whom an errand may be for hangs under this reply, by the service's own hand: the question is the reply's words (conversation.ts).
      if (out.buttons && flags.tools?.source) flags.choice = { question: "", ...out.buttons, ...flags.tools.source };
      return out;
    });
    // Milestone 2 (R4, carried K1; D4): `consult_owner` answered `noted` — the post's claim counts the consultation once (`RoutedPost`).
    return box.run(scope, call, signal).then((out) => {
      if ((out.output as { state?: unknown } | null)?.state === "noted") flags.consulted = true;
      return out;
    });
  },

  /**
   * The web search's pre-hold (lane websearch; tools/web/hold.ts `holdSearch`), in one transaction under `lockRun` (the
   * run's conversation row, its Agent's, its own), then the account and the site's money fuse: what the fuse held when the
   * search's price is held on the run, before the engine is called (it is charged once the engine has answered: hold.ts
   * `recordSearch`) — else why not, in plain words (the transaction rolled back, nothing held). 80 % of the site's fuse crossed
   * by it is said once it has committed (`fuseLine`). A run this process did not admit, or one no longer running, is refused.
   * Errands milestone 2 (R6, D11; attack C6): a run that serves an errand is re-read under that same lock first —
   * not `interrupted` (an End leaves it `running`, marked), and its errand admitting it as it is now (`errandAccess`, the admission's own
   * statement at its later steps: the state, the side, the turn, the revision the errand's, the thread position; the switches and the
   * pair's reach) — else refused (`errand`); then its search is counted on the errand (hold.ts `errandSearch`: `stepSearches`,
   * `threadSearchesPerSide` on its side) before charging so a refusal gives the count back.
   * A run already marked `interrupted` is refused with the reply's usual words.
   */
  async holdSearch(run: RunTicket, spent?: SpentSoFar): Promise<string | HeldSearch> {
    const flags = this.flags.get(run.id);
    const money = flags?.money;
    if (!money) return WEB_NO_MONEY;
    const { db, config } = this.deps;
    try {
      const held = await db.tx(async (t) => {
        const { agent, state, errand } = await this.lockRun(t, run);
        if (errand !== null) {
          if (state.interrupted !== null || (await errandAccess(t, config, run, state, errand, false)) !== "ok") throw new SearchRefused("errand");
          // (R6 fix round 1, finding 5: what the run's post would refuse it for — `ERRANDS.crossOwner` off for a cross-owner thread, or the
          // thread past its lifetime on this clock, read after every lock: D3 — buys no search either. Nothing is ended here: the post does.)
          if ((errand.targetOwnerId !== errand.ownerId && !config.errands.crossOwner) || pastLifetime(errand, config.errands.lifetimeHours)) throw new SearchRefused("errand");
          await errandSearch(t, {
            runId: run.id,
            errandId: errand.id,
            side: run.agentId === errand.initiatorId ? "initiator" : "target",
            stepSearches: config.errands.stepSearches,
            threadSearchesPerSide: config.errands.threadSearchesPerSide,
          });
        }
        // A reply already marked to end unposted (its owner's word, a change of audience, a halt) or whose owner pressed Stop (kept in
        // its row by the stop route under this same lock, before this attempt hears of it) buys no search, whatever it serves: its
        // words are never posted, so its owner would pay for a search nobody reads. (An errand's was refused above.)
        if (state.interrupted !== null || state.stop_asked) throw new RunNotRunning(run.id, "interrupted");
        // (What its calls have cost so far, at the price `begin` resolved; the pre-hold prices it as the reply was admitted, as `extend`.)
        const sofar = spent === undefined ? {} : { spent: { price: money.price, ...spent } };
        // Admission already resolved this turn's cause into its lane. A proactive turn belongs to
        // the friend share only in an Agent group. The same lane in an ordinary group never does.
        const lane = { lane: state.lane, coversSeq: Number(state.covers_seq ?? 0), agentGroup: flags.friend?.kind === "group" };
        return preHoldSearch(t, config, { run, agent, lane, ...sofar }, () => new Date());
      });
      if (held.at80) fuseLine(this.deps.log);
      return held;
    } catch (err) {
      if (err instanceof SearchRefused) {
        // Which bound refused it: the operator's metric (a count, nothing of the search), so what bites shows in the log.
        const metric = REFUSED_METRIC[err.by];
        if (metric !== null) this.deps.log.info({ metric }, "web search: refused before the engine was called");
        return err.why;
      }
      if (err instanceof RunNotRunning) return WEB_UNAVAILABLE;
      throw err;
    }
  },

  /**
   * `AgentPort.extend`, in one transaction under `lockRun` (the run's conversation row and its Agent's, then the run's;
   * the account's after, as admission takes them): a run no longer running answers "stop". At the site model's price as
   * `begin` resolved it (`RunMoney`), what the reply has cost so far is `spent` when it is two counts, else `estimated` —
   * what settlement would charge now, before its cap — and the most the next call can cost is `nextInputTokens` (the
   * worker's bound of everything that call sends — the last call's line, every step and the tools' definitions included —
   * whichever call it is: tool round or last) and the whole output limit. In this order:
   * 1. `TOOLS.maxPoints` reached by what the reply has cost so far (its searches at what they are charged) — never by what the next
   *    call might cost: that is a bound counted in bytes, and in a long chat it alone came near the number, so that every reply there had
   *    one round of tools (owner's ruling 2026-12-12: only what is spent counts, the last may pass it) —, the chain budget
   *    reached by the same (runs.ts `budgetReachedWith`), or — for a reply somebody other than its
   *    owner caused (lanes `others`, `proactive`: every reply admission holds to the owner's number) — the owner's number for
   *    others' use reached by admission's own measure with so far and the next call's most in it (metering/others.ts
   *    `othersRoomFor`, under the owner's account lock), makes the answer at most "final" — the owner's own reply and one for
   *    others take the same path, the number alone added for the latter (owner's ruling 2026-12-12), and for a turn of an Agent
   *    group the friend share besides, by the same measure (`friendRoomFor`);
   * 2. step 1 not reached, and what the reply has spent — its model, its searches, a picture it drew — leaving something of what it
   *    may use beside the owner's other replies' promises (admit.ts `raiseHold`, the pool; owner's ruling 2026-12-20: never whether the
   *    next call fits) — "ok"; else "final": a reply that has started is never refused for money (Task H), it only stops calling tools;
   * 3. either way the model's part of the hold raised to so far and the next call's most, past what is left if it must, also below zero.
   * "stop" for a run no longer running, or one this process did not begin — and for an `optional` call (what the reply could do without:
   * the sentence beside a bare card, worker.ts `withOwnWords`) when what the reply has spent so far leaves nothing of the pots its model
   * may use: the last of them may be overshot once, by the reply, never again by an extra. A hold is never lowered here. A provider's model costs
   * nothing: nothing is held, and the answer is "ok", or "final" once a budget of its lane is reached with the web searches it held —
   * its chain budget, or, for a reply for others, the owner's number with what its searches were charged as its spend (read without
   * the account's lock except on the friend share: it raises no hold, and a search is decided under the lock at its pre-hold) — its rounds and its context bound it
   * otherwise, in the worker.
   */
  async extend(run: RunTicket, spent: Usage | null, estimated: Estimated, nextInputTokens: number, draft?: "redraft" | "optional"): Promise<"ok" | "final" | "stop"> {
    assertCount("extend: estimated.inputChars", estimated.inputChars);
    assertCount("extend: estimated.outputChars", estimated.outputChars);
    assertCount("extend: nextInputTokens", nextInputTokens);
    // A round has completed (the worker asks before each call after the first, once the round's results are assembled): the model is
    // handed a result of it — of a tool run here, or one the worker made itself (a malformed call's error, a repeat's or a cap's note) —
    // so it counts for `ask_agent`'s "after a tool result of an earlier round" (fix round 1, ruling h), whatever went through `tool` —
    // but a round whose calls all gave the site's own words (`ToolOutcome.ours`): nobody's words in them could ask for an errand. That is all
    // the rule is for: other people's words never start one. The error the worker writes itself for a malformed call beside them is the site's
    // own words as well, and changes nothing; a round of such calls alone, none of which came through `tool`, counts as it always did.
    const flags = this.flags.get(run.id);
    // Discarding a draft costs a call but gives the model no new tool results. Counting it as a round would make
    // a first ask_agent call too late and change what the reply can do with a web result.
    if (flags && draft !== "redraft") {
      if (!flags.round || flags.round.ours < flags.round.calls) flags.roundsWithResults += 1;
      delete flags.round;
    }
    // A call has completed with the request's recordings in it: what the vendor heard stays heard.
    if (flags?.clips) flags.clipsDelivered = true;
    const money = flags?.money;
    // A run this process did not begin: nothing more is called for it.
    if (!money) return "stop";
    const { db, config } = this.deps;
    try {
      return await db.tx(async (t) => {
        const { agent, state } = await this.lockRun(t, run);
        // Between two rounds: a tool round has completed — the reply has done something (recovery reads it, `progressed`).
        await t.query("update agent_runs set progressed = true where id = $1 and not progressed", [run.id]);
        const lane = { conversationId: run.conversationId, lane: state.lane, coversSeq: Number(state.covers_seq ?? 0) };
        const row = (
          await t.query<{ charge_to: ChargeTo | null; hold: string; web: string; web_charge: string; owner_disabled: boolean; searches: number; admitted_in: string | null; admitted_out: string | null }>(
            // (The disable of its owner or of the person who asked for it — B34 review B2 —, read with the run's money: no statement more.
            // A subquery in the select list takes no row lock.)
            `select charge_to, hold_micro::text as hold, web_micro::text as web, web_charge_micro::text as web_charge,
                    ${runPartyDisabledSql("agent_runs")} as owner_disabled, web_searches as searches, ${ADMITTED_PRICE_SQL}
               from agent_runs where id = $1`,
            [run.id],
          )
        ).rows[0]!;
        // Its owner's account was disabled (design §3, boundary Worker: checked before each round): no next call. The disable marked the run
        // (`stopPersonWork`), so its end is recorded as an ended access; this stops a round the mark has not reached in this process.
        if (row.owner_disabled) return "stop";
        // What its searches are charged so far (tools/web/hold.ts: each that answered, the lesser of its actual and what was held for it —
        // its price, or the last of the owner's points).
        const searchedCharge = BigInt(row.web_charge);
        // The prices the reply was admitted at (as settlement prices it, metering/prices.ts `admittedPrice`): a price changed in the back
        // office since reaches only replies that start after it.
        const price = money.price === null ? null : (admittedPrice(row) ?? money.price);
        // A reply somebody other than its owner caused: held to the owner's number for others' use as admission holds it.
        const forOthers = state.lane !== "own";
        // In an Agent group the turn is held to the friend share besides, as admission held it. Ask again even on a
        // provider: the owner's number may have changed during the search, and its charge counts beside the
        // provider's already counted nominal.
        const share = forOthers && flags.friend?.kind === "group";
        const leaves = async (spend: bigint) => {
          await lockAccount(t, run.ownerId);
          return (share ? friendRoomFor : othersRoomFor)(t, config, run.ownerId, run.id, spend, new Date());
        };
        // A provider's model costs nothing but the searches its tool held.
        if (price === null || row.charge_to === null) {
          // ...and, for a reply somebody else caused, the clips its calls so far carried to the vendor, counted before it is decided.
          if (forOthers && !share) await countClips(t, run.id, flags);
          if (await budgetReachedWith(t, lane, agent, searchedCharge)) return "final";
          if (share) return (await leaves(searchedCharge)) ? "ok" : "final";
          return !forOthers || (await othersRoomFor(t, config, run.ownerId, run.id, searchedCharge, new Date())) ? "ok" : "final";
        }
        const cost = costSoFarMicro(price, spent, estimated);
        const held = BigInt(row.hold);
        // The web searches its tool held — each at its price, or the last of the owner's points (tools/web/hold.ts) —: a part of the
        // hold of their own, apart from the model's, which is what is raised here (0 for a reply that made none: every number as before).
        const searched = BigInt(row.web);
        // The room kept for a last call on `AB` (`RunMoney.reserveMicro`): this call is within it.
        const reserve = row.charge_to !== "memory" && classOf(row.charge_to) === "AB" ? money.reserveMicro : 0n;
        // Two different questions about the same hold. Settlement can charge up to the WHOLE model part (settle.ts
        // `settlePooled`), including the room for the last call if a round reported more than its estimate. That much
        // (`chargeableModelMicro`, as a web search's pre-hold counts it) counts against the reply's maximum, its chain budget and its
        // owner's number. When raising the hold, though, the room is renewed separately below: never ask the wallet to hold it twice.
        const chargeable = chargeableModelMicro(cost, held, searched);
        const modelHeld = held > searched ? held - searched : 0n;
        const called = modelHeld > reserve ? modelHeld - reserve : 0n;
        const sofar = cost < called ? cost : called;
        const next = costMicro(price, nextInputTokens, money.maxOutputTokens);
        // Another round must keep room for a last call after it: renewed from the next call's input bound and what one
        // round can add, at most the whole of a call (`roomGrowth`).
        const renewed =
          reserve === 0n ? 0n : costMicro(price, Math.min(nextInputTokens + money.growthTokens, money.roomCapTokens), money.maxOutputTokens);
        // Another tool round while neither the reply's own bound nor its chain budget is reached by what it has spent so far — and, for a
        // reply for others, the owner's number neither, read under the account's lock (the one `raiseHold` takes next,
        // in the same order), so two of the owner's replies between rounds at once each see the other's hold.
        // (Its searches take of the bound what they were charged, at most the deployment's price each: the search price changes no
        // ceiling, site-numbers.ts `searchesAgainstBound`.)
        const spentOfBound = chargeable + searchesAgainstBound(config, Number(row.searches), searchedCharge);
        let tools = spentOfBound < BigInt(config.tools.maxPoints) * MICRO_PER_POINT && !(await budgetReachedWith(t, lane, agent, chargeable + searchedCharge));
        // Everything the reply has spent or spoken for, as it will be charged: its model's calls, its searches, and a picture it drew that
        // its post will charge (images/records.ts `capture`; before a call the reply could do without it is asked whatever the settings say).
        const drawn = draft === "optional" || ledgerForMoney(config) ? await openPictureMicroOfRun(t, run.id) : 0n;
        const wanted = { spent: { model: chargeable, tools: searchedCharge + drawn }, ok: sofar + next + renewed, final: sofar + next };
        // What it has spent so far only (owner's ruling 2026-12-12): the next call may pass the number (and, in an Agent group, the friend
        // share), never be refused for what it might cost.
        if (tools && forOthers) tools = await leaves(chargeable + searchedCharge);
        const answer = await raiseHold(
          t,
          config,
          { id: run.id, ownerId: run.ownerId, chargeTo: row.charge_to },
          wanted,
          tools,
          new Date(),
          draft === "optional",
        );
        if (answer === "ok") money.reserveMicro = renewed;
        return answer;
      });
    } catch (err) {
      if (err instanceof RunNotRunning) return "stop";
      throw err;
    }
  },

  /**
   * `AgentPort.activity`: the kind, or null, to the run's owner with the run, and in a group to every other current member
   * with the Agent's state (`Hub.pushActivity`) — in its own conversation and in a group alike, though nothing of a group's
   * reply streams. Dropped like a delta once the Agent's pause, delete or removal has silenced the run, also one still
   * waiting in the hub's queue; nothing for a run this process is not working on. `progress`: with a picture being drawn (`image`),
   * how far its vendor says it is — when it says (images/pipeline.ts `progressOf`); live only, nothing of it is stored.
   */
  activity(run: RunTicket, activity: Activity | null, progress?: number): void {
    const flags = this.flags.get(run.id);
    // (An errand's opening shows its owner nothing of what it does, B4a: `search_own_words` has no activity.)
    if (!flags || flags.silenced || flags.errand === "opening") return;
    this.deps.realtime.pushActivity(run.conversationId, run.id, activity, () => !flags.silenced, progress);
  },

  /**
   * `AgentPort.toolsUnusable`: the reply found its model unable to use tools (its upstream refused them, or it called them
   * garbled twice). A site model's configuration is the operator's and is never changed: one metric line names the model,
   * and nothing else is done. A provider's model is marked, in one transaction: `tools: false` on its owner's entry
   * (`markToolsOff`, the provider's row first: see there why it may come first), only when the entry does not say so
   * already — and only then a whisper (`TOOLS_OFF`, kind `tools_off`, no button) to its owner in the reply's
   * conversation (`createWhisper`, taking the conversation's row and then the Agent's for share, the whisper's row last),
   * pushed to them after commit; so its owner is told once per model, however many replies find it out at the same
   * moment. Where the whisper cannot be made (its owner or the Agent is no longer a member there, the Agent deleted) the
   * model is still marked, and nobody is told. Nothing for a run this process did not begin. Whatever turns tools off, the
   * next reply is offered none (`begin`), and is the reply it always was.
   */
  async toolsUnusable(run: RunTicket, _why: "refused" | "garbled"): Promise<void> {
    const flags = this.flags.get(run.id);
    const model = flags?.model;
    if (!model) return;
    const { db, log, realtime } = this.deps;
    // A model may be listed with tools and still refuse them. Its plain hello is welcome, but the owner's page should
    // offer a different model. A refusal on a later round must leave a drawing the reply already carries to be posted.
    if (flags.tools?.draw?.portrait?.kind === "create" && !flags.picture && !flags.pictureNote) await firstLookFailed(db, run.id, "model_cannot_draw");
    if (model.source === "site") {
      log.info({ metric: "tools_refused_site", model: model.id }, "agent run: a site model could not use the tools");
      return;
    }
    const told = await db.tx(async (t) => {
      if (!(await markToolsOff(t, run.ownerId, model.providerId, model.name, model.protocol))) return null;
      return createWhisper(t, { conversationId: run.conversationId, ownerId: run.ownerId, agentId: run.agentId, kind: "tools_off", body: TOOLS_OFF }, log);
    });
    if (told) realtime.pushWhisper(told);
  },

  /**
   * `AgentPort.toolsWorked`: a tool call of the reply ran. Only for a provider's model whose entry said nothing of tools
   * when the reply began is anything done — then, once per reply, `tools: true` is stored on it (`markToolsOn`: only over
   * nothing, so its owner's word and a failure found meanwhile stay). Every other reply — a site model's, a model whose
   * entry says either — reads and writes nothing here. Nobody is told: its owner sees it on the model. Nothing of the
   * call is logged.
   */
  async toolsWorked(run: RunTicket): Promise<void> {
    const model = this.flags.get(run.id)?.model;
    if (!model || model.source !== "provider" || !model.toolsUnknown) return;
    model.toolsUnknown = false;
    await this.deps.db.tx((t) => markToolsOn(t, run.ownerId, model.providerId, model.name, model.protocol));
  },

  /**
   * `AgentPort.credit`: the characters of files an answered model call was given (T4 part 3, item 3; part 4, item A), kept for the
   * run's record by attachment id as ranges (`RunFlags.filesRead`, runtime/context.ts `addRead`); `posting` folds their union in when
   * the final reply posts. A run that keeps none (its record has every file shown, or none) takes nothing.
   */
  credit(run: RunTicket, credits: readonly FileCredit[]): void {
    const read = this.flags.get(run.id)?.filesRead;
    if (!read) return;
    for (const credit of credits) addRead(read, credit);
  },
} satisfies ThisType<PortContext>;
