// Plans for errand openings, steps and reports, including the pages of a report.
import type { Tx } from "../../db.ts";
import { estimateTokens, planRatio, ratioKey, readRatio, TOOL_PREAMBLE_TOKENS, TOOL_TEXT_FACTOR, type Learned } from "../../metering/tokens.ts";
import { heldToAnswer, KeyOriginError, ReplyWindows, resolveForRun, type ResolvedRun } from "../../models/resolve.ts";
import { RunRefs } from "../tools/refs.ts";
import { KeyUnreadableError } from "../../providers/crypto.ts";
import type { LoadedContext } from "../context.ts";
import type { WithStanding } from "../external/authority.ts";
import { contextBudget, holdsNewest, minimalTokens, type ContextEntry } from "../runtime/context.ts";
import { detectLanguage } from "../runtime/language.ts";
import {
  coveredSince,
  loadEndReport,
  loadOpening,
  loadReport,
  pageBefore,
  saidWhen,
  writtenSince,
  type EndReportLoad,
  type OpeningLoad,
  type ReportLoad,
  type ReportRange,
} from "../../errands/loaders.ts";
import { finalLineTokens } from "../runtime/loop.ts";
import { BUSY, type RunEnd, type RunTicket } from "../runtime/port.ts";
import { endReportSystemText, noTools, openingSystemText, OWN_WORDS_RULES, reportSystemText, reportTurn, type SystemText } from "../runtime/prompt.ts";
import type { AgentRow } from "../store.ts";
import { isPerson } from "../../errands/store.ts";
import { withoutLinksAndCalls } from "../../errands/text.ts";
import type { ErrandRow, ReportKind, Side } from "../../errands/types.ts";
import type { Offer, Plannable, PlanSource, StepPending, FirstPlanOf } from "./types.ts";
import { ACCESS_ENDED, NOTHING_NEW, TOO_SMALL, KEY_UNREADABLE, KEY_NOT_FOR_ORIGIN, MODEL_GONE, type RunState } from "./state.ts";
import { fitting, removedForRoom, resultReserve, nextPageWeight, basisOf, levelOf } from "./planning.ts";
import type { PortContext } from "./methods.ts";

export const errandPlansMethods = {
  /**
   * `begin`'s first step for an errand's opening (plan B4a; v2 §3.2), under `lockRun` with its errand admitted: the request is
   * `loadOpening`'s and nothing of the ordinary own arm's — the system text `openingSystemText` (the persona, whom it writes to, the notes
   * A's card lists; no memory passage, no summary, no replay, no proposal rules), then the history (A's other messages without their
   * quotes, X's material-free replies; none on attempt 2) and the full instruction as the last turn. Lane `own`, not for others; no
   * reasoning, its output at most `ERRANDS.openingOutputTokens` (`heldToAnswer`). Counted: `errand_opening_replies` (X's replies read and skipped).
   */
  async openingPlan<M extends Plannable>(
    t: Tx,
    run: RunTicket,
    agent: AgentRow & WithStanding,
    state: RunState,
    errand: ErrandRow,
    now: Date,
    zone: string,
    source: PlanSource<M>,
  ): Promise<{ end: RunEnd } | FirstPlanOf<M>> {
    const { config, log } = this.deps;
    let found: M | null;
    try {
      found = await source.resolve(t, agent, "none");
    } catch (err) {
      if (err instanceof KeyOriginError) return { end: KEY_NOT_FOR_ORIGIN };
      if (!(err instanceof KeyUnreadableError)) throw err;
      log.error({ err, runId: run.id }, "agent run: the provider's saved key cannot be opened (PROVIDER_KEY_SECRET changed, or the value was moved or damaged)");
      return { end: KEY_UNREADABLE };
    }
    if (!found) return { end: MODEL_GONE };
    const sizes = heldToAnswer(config, found, config.errands.openingOutputTokens);
    const { key, learned } = await source.ratio(t, found);
    // An errand to a PERSON (P4; P2 review, findings 1 and 8): X is given the instruction(s) and the listed notes (and the report the
    // instruction answers) — no history of the owner's conversation, no tool (`search_own_words` reads the owner's own words) — and is told it
    // writes to the friend directly (`openingSystemText` with `person`). An Agent's opening: exactly as before.
    const person = isPerson(errand);
    const input = await loadOpening(t, {
      errandId: errand.id,
      revision: state.errand_revision ?? errand.revision,
      attempt: errand.openingAttempt,
      ownConversationId: errand.ownConversationId,
      ownerId: errand.ownerId,
      agentId: agent.id,
      maxWeight: config.errands.openingWeight,
      ...(person ? { person: true } : {}),
    });
    log.info({ metric: "errand_opening_replies", read: input.replies.read, skipped: input.replies.skipped }, "errand opening: the Agent's earlier replies it reads");
    if (input.instruction === "") return { end: BUSY };
    const said = await saidWhen(t, { errandId: errand.id, ownerId: errand.ownerId, from: 0, to: state.errand_revision ?? errand.revision });
    const owner = await t.query<{ display_name: string }>("select display_name from principals where id = $1", [agent.ownerId]);
    const names = input.disclosed.names;
    // Fix round 2, ruling 3: the instruction is the request's one turn, whole (never cut, never merged with an earlier message of A's);
    // the earlier conversation is data in the system text (`openingSystemText`'s `history`).
    const instruction: ContextEntry = { role: "user", text: input.instruction, attachments: [] };
    const askedIn = detectLanguage(input.instruction, [names.y, names.b, agent.name]);
    const systemWith = (tools: string | null, history: OpeningLoad["history"]) =>
      openingSystemText(
        agent,
        { displayName: owner.rows[0]!.display_name },
        // (F1: the recipient's owner named as such — another owner's; of one's own two Agents there is no third person — and the report the
        // instruction answers, when it answers one.)
        person
          ? { to: { name: names.y, handle: names.yHandle }, notes: input.disclosed.notes.map((n) => n.text), answering: input.answering, askedIn, person: true, said }
          : { to: { name: names.y, handle: names.yHandle, ...(errand.targetOwnerId !== errand.ownerId ? { owner: names.b } : {}) }, notes: input.disclosed.notes.map((n) => n.text), history, answering: input.answering, said, askedIn },
        now,
        // (Task TZ: a person errand's opening is written to that person, in their day; an Agent errand's in its asker's — `hearerOf`.)
        zone,
        tools,
      );
    /** Whether the instruction fits WHOLE in what `loaded` leaves it (`minimalTokens`: never `holdsNewest`'s minimum, which cuts it). */
    const whole = (loaded: LoadedContext): boolean => minimalTokens(instruction, loaded.planRatio) <= loaded.budget;
    const covers = Number(state.covers_seq ?? 0);
    const basis = basisOf(state, agent, levelOf(agent, state.lane, false));
    // Its one tool (B4b): `search_own_words`, on attempt 1 only, where a reply may be offered tools at all (`TOOLS.enabled`, a model
    // that can use them, a toolbox), reserved in the plan as any reply's tools are; when they do not fit, none.
    let offer: Offer | null = !person && errand.openingAttempt === 1 && this.toolsOn() && source.tools(found) ? this.deps.toolbox!.offer(run, { place: "own", errand: "opening" }) : null;
    if (offer !== null && offer.tools.length === 0) offer = null;
    // What fits, in this order: the history with the tool, the history alone, then (when there was a history) the same without it. The
    // first that leaves the instruction whole is made; none → no call, and the errand ends (engine.ts `causeOf`: `context_too_small`).
    return fitting(sizes, async (resolved): Promise<{ end: RunEnd } | FirstPlanOf<M>> => {
      const planned = planRatio(learned, resolved);
      const loadedWith = (system: SystemText, reserved: number): LoadedContext => ({
        system,
        speakers: [],
        mark: null,
        budget: contextBudget(resolved.contextTokens, resolved.call.maxOutputTokens, system, planned, reserved),
        planRatio: planned,
        entries: [instruction],
        places: [input.instructionSeq],
        attachments: new Map(),
        topicStart: 0,
        leftOut: null,
        summary: null,
        refs: null,
      });
      const plain = { basis, resolved, key, learned, covers, told: false, forOthers: false, social: null, mayAsk: false };
      for (const history of input.history.length > 0 ? [input.history, []] : [input.history]) {
        if (offer !== null) {
          const system = systemWith(OWN_WORDS_RULES, history);
          const definitions = estimateTokens(JSON.stringify(offer.tools), planned * TOOL_TEXT_FACTOR) + TOOL_PREAMBLE_TOKENS;
          const first = loadedWith(system, definitions);
          const reserved = definitions + finalLineTokens(planned) + resultReserve(config.tools.resultMaxWeight, planned, first.budget);
          const loaded = loadedWith(system, reserved);
          if (whole(loaded)) {
            // Ruling 2: what it may search ends where its history does — at the instruction (never what the run covers: A's later words).
            return { ...plain, loaded, offer, reserved, withoutTools: systemWith(null, history), tools: { refs: new RunRefs({}, false), heardTo: input.instructionSeq, timeZone: zone } };
          }
        }
        const removed = removedForRoom(offer);
        const loaded = loadedWith(systemWith(removed ? noTools(removed) : null, history), 0);
        if (whole(loaded)) return { ...plain, loaded, offer: null, removed, reserved: 0, withoutTools: null, tools: null };
      }
      return { end: TOO_SMALL };
    });
  },

  /**
   * Milestone 2, R2 (D5): `begin`'s first step for X's lifted step, under `lockRun` with its errand admitted (exactly its turn): the model
   * (no reasoning, its output at most `ERRANDS.stepOutputTokens`: `heldToAnswer`), its ratio, and the offer — `consult_owner` alone (`where.errand` "step"),
   * where a reply may be offered tools at all. Nothing of the step's input is read here: it is read after this transaction, in ONE snapshot
   * with the guard state (`stepSnapshot`). Only X's own run (admission holds a step to its initiator).
   * Milestone 2, R7 (D7): X's EXTENSION (`extension`) the same way, at its revision R + 1 read at R; offered the guarded web search alone
   * (where X has it: its searches work from revision R too), never `consult_owner` — the extension is A's answer.
   */
  async stepPlan(t: Tx, run: RunTicket, agent: AgentRow, state: RunState, errand: ErrandRow, extension: boolean, timeZone: string, windows: Pick<ReplyWindows, "start">): Promise<{ end: RunEnd } | { pending: StepPending }> {
    const { config, log } = this.deps;
    if (run.agentId !== errand.initiatorId || errand.conversationId === null) return { end: ACCESS_ENDED };
    let found: ResolvedRun | null;
    try {
      found = await resolveForRun(t, config, { ...agent, reasoning: "none" }, windows);
    } catch (err) {
      if (!(err instanceof KeyUnreadableError)) throw err;
      log.error({ err, runId: run.id }, "agent run: the provider's saved key cannot be opened (PROVIDER_KEY_SECRET changed, or the value was moved or damaged)");
      return { end: KEY_UNREADABLE };
    }
    if (!found) return { end: MODEL_GONE };
    const sizes = heldToAnswer(config, found, config.errands.stepOutputTokens);
    const key = ratioKey(found);
    const learned = await readRatio(t, key);
    // (R6, D5/D11: the guarded web search where X has it — `where.web`, as every reply's offer says it; the toolbox decides.)
    let offer: Offer | null =
      config.tools.enabled && found.tools && this.deps.toolbox
        ? this.deps.toolbox.offer(run, { place: "social", errand: "step", ...(extension ? {} : { consult: true }), ...(agent.webSearch ? { web: true } : {}) })
        : null;
    if (offer !== null && offer.tools.length === 0) offer = null;
    const n = errand.names;
    // (R7: an extension's revision is R + 1, unpublished; what it reads is R.)
    const revision = state.errand_revision ?? (extension ? errand.revision + 1 : errand.revision);
    return {
      pending: {
        names: n === null ? [] : [n.a, n.b, n.x, n.y].filter((s): s is string => typeof s === "string"),
        basis: basisOf(state, agent, levelOf(agent, state.lane, false)),
        sizes,
        key,
        learned,
        covers: Number(state.covers_seq ?? 0),
        offer,
        errandId: errand.id,
        revision: extension ? revision - 1 : revision,
        conversationId: errand.conversationId,
        agent,
        ...(extension ? { extension: true as const } : {}),
        ...(isPerson(errand) ? { person: true as const } : {}),
        timeZone,
      },
    };
  },

  /**
   * `begin`'s first step for an Agent's report (plan B9; v2 §3.5), under `lockRun` with its errand admitted (its kind in a state that
   * runs it): the request is `loadReport`'s and nothing else — the system text `reportSystemText` (the persona, whom it talked with, the
   * notes the owner's card listed at the run's revision, the thread through `withoutLinksAndCalls` as material, no tool) and one fixed
   * turn (`reportTurn`). Lane `own` (caller A), not for others; no reasoning; its output at most `ERRANDS.reportOutputTokens` (`heldToAnswer`). The same
   * for `final`, `late` and `interim`.
   */
  async reportPlan<M extends Plannable>(
    t: Tx,
    run: RunTicket,
    agent: AgentRow & WithStanding,
    state: RunState,
    errand: ErrandRow,
    now: Date,
    zone: string,
    source: PlanSource<M>,
  ): Promise<{ end: RunEnd } | FirstPlanOf<M>> {
    const { config, log } = this.deps;
    let found: M | null;
    try {
      found = await source.resolve(t, agent, "none");
    } catch (err) {
      if (err instanceof KeyOriginError) return { end: KEY_NOT_FOR_ORIGIN };
      if (!(err instanceof KeyUnreadableError)) throw err;
      log.error({ err, runId: run.id }, "agent run: the provider's saved key cannot be opened (PROVIDER_KEY_SECRET changed, or the value was moved or damaged)");
      return { end: KEY_UNREADABLE };
    }
    if (!found) return { end: MODEL_GONE };
    // Fix round 4, item 2: the asker's disclosed set is X's alone; a run of any other Agent is never given it (admission refused it).
    // Milestone 2 (R5, D12): across owners, Y's final and late reports use `loadEndReport` + `endReportSystemText` (persona & thread only).
    const side: Side | null = run.agentId === errand.initiatorId ? "initiator" : run.agentId === errand.targetId ? "target" : null;
    const kind = state.errand_report ?? "final";
    // (R5 fix round 1, finding 5: Y's report is held to `ERRANDS.endReportOutputTokens` — its call and its hold, both read from `resolved`.
    // The ratio is read before the refusal below, as it always was: milestone 1's statements for a refused ticket unchanged.)
    const outputCap = side === "target" ? config.errands.endReportOutputTokens : config.errands.reportOutputTokens;
    const sizes = heldToAnswer(config, found, outputCap);
    const { key, learned } = await source.ratio(t, found);
    const covers = Number(state.covers_seq ?? 0);
    if (side === null || (side === "target" && kind !== "interim" && errand.ownerId === errand.targetOwnerId)) {
      return { end: ACCESS_ENDED };
    }
    // Final and late reports carry a running summary across pages.
    const paged = (kind === "final" || kind === "late");
    // Fix round 1, finding 2: a final never reads past the endpoint its errand froze (`end_seq`), whoever queued it and however much later
    // (a final queued by milestone 1's `queueTurn` covers S's last seq when queued).
    const frozen = paged && kind === "final" && errand.endSeq !== null ? errand.endSeq : null;
    const upTo = frozen === null ? covers : Math.min(covers, frozen);
    const before = paged ? await pageBefore(t, run.id) : null;
    // Use Y's report reader even for the question. Only the already shared thread can enter this direction;
    // X's opening instructions and the notes on A's card belong to X's reader alone.
    if (side === "target") {
      return fitting(sizes, (resolved) =>
        this.pagedEndReportPlan(t, run, agent, state, errand, now, {
          zone,
          resolved,
          key,
          learned,
          planned: planRatio(learned, resolved),
          covers,
          kind,
          upTo,
          maxWeight: config.errands.stepThreadWeight,
          before,
        }),
      );
    }
    const range = {
      errandId: errand.id,
      revision: state.errand_revision ?? errand.revision,
      conversationId: run.conversationId,
      side: "initiator" as const,
      upTo,
      maxWeight: config.errands.stepThreadWeight,
      // (P4, N3: a person errand's report reads its tagged thread alone.)
      ...(isPerson(errand) ? { person: true } : {}),
    };
    if (paged) {
      return fitting(sizes, (resolved) =>
        this.pagedReportPlan(t, run, agent, state, errand, now, { zone, resolved, key, learned, planned: planRatio(learned, resolved), covers, kind, range, before }),
      );
    }
    const input = await loadReport(t, range);
    // Fix round 3, ruling 3: a report with nothing new in its range (what came since the previous report's endpoint) is never started: no
    // call, no row, a late one's slot unspent — e.g. a late one owed behind a final queued again after a restart, which read B's words
    // already. It ended doing all it was for. (A side's first report always holds the opening.)
    if (input.thread.length === 0) return { end: input.since !== null ? NOTHING_NEW : BUSY };
    // One life (§3): a PERSON card's interim never records a message it gave cut as covered — it writes nothing (no call, no row); the
    // words stay news, and the card's final, which pages whole, carries them.
    if (isPerson(errand) && kind === "interim" && input.cutFirst === true) return { end: NOTHING_NEW };
    // Fix round 4, item 4: what this run is given — the endpoint of its range read whole (`ReportLoad.endpoint`) — is what its row will
    // cover (loaders.ts `reportEndSql`), recorded on the run (a report holds no turn: `errand_thread_seq` is free for it). Written again by
    // a later attempt of the same begin, from the same range.
    await t.query("update agent_runs set errand_thread_seq = $2 where id = $1", [run.id, input.endpoint]);
    const owner = await t.query<{ display_name: string }>("select display_name from principals where id = $1", [agent.ownerId]);
    const basis = basisOf(state, agent, levelOf(agent, state.lane, false));
    return fitting(sizes, async (resolved): Promise<{ end: RunEnd } | FirstPlanOf<M>> => {
      const waiting = errand.targetConsults > 0 && errand.initiatorConsults === 0;
      const loaded = this.reportLoaded(agent, owner.rows[0]!.display_name, state, input, null, resolved, planRatio(learned, resolved), covers, now, zone, isPerson(errand), waiting);
      if (!holdsNewest(loaded.entries, loaded.budget, loaded.planRatio)) return { end: TOO_SMALL };
      return { basis, resolved, key, learned, covers, loaded, offer: null, reserved: 0, withoutTools: null, tools: null, told: false, forOthers: false, social: null, mayAsk: false };
    });
  },

  /**
   * Milestone 2 (R1, D12): `reportPlan` for X's final or late report by obligation — ONE page of its whole range (`loadReport` whole: a final
   * from the errand's opening, a late from what the reports cover, a later page from where the obligation's previous page ended,
   * `pageBefore`), carrying what the pages before came to (the running summary, given WHOLE: context assembly would drop the older entry
   * first, and the page would be summarised as if it were the first — fix round 1, finding 5).
   * Fix round 2, finding 5 (a report obligation is never dropped): a page whose request does not fit its model's context is SHRUNK — read
   * again at half the weight, down to the smallest part of a message (`nextPageWeight`, C4); only when even that cannot fit does it end
   * `context_too_small`, and then its obligation is recorded refused with its line (engine.ts `reportEnded`),
   * never ended bare. An empty range never suppresses a final (the opening is its own item); a late one with nothing new ends `NOTHING_NEW`.
   */
  async pagedReportPlan<M extends Plannable>(
    t: Tx,
    run: RunTicket,
    agent: AgentRow,
    state: RunState,
    errand: ErrandRow,
    now: Date,
    p: {
      /** Task TZ: its owner's zone (a report is to its own owner: `hearerOf`). */
      zone: string;
      resolved: M;
      key: string;
      learned: Learned;
      planned: number;
      covers: number;
      kind: ReportKind;
      range: ReportRange;
      before: { after: number; from: number | null; summary: string } | null;
    },
  ): Promise<{ end: RunEnd } | FirstPlanOf<M>> {
    const { resolved, planned, covers, kind, range, before } = p;
    // (One life, §3: a PERSON card's final starts after the last WRITTEN report — an interim that told A is never told again; none
    // written: from the opening. An Agent's final reads from the opening, as before.)
    const after =
      before !== null ? before.after : kind === "final" ? (isPerson(errand) ? await writtenSince(t, errand.id) : null) : await coveredSince(t, errand.id);
    const owner = await t.query<{ display_name: string }>("select display_name from principals where id = $1", [agent.ownerId]);
    for (let weight = range.maxWeight; ; ) {
      const input = await loadReport(t, { ...range, maxWeight: weight, whole: true, after, from: before?.from ?? null });
      // (By obligation a late one reads past what the reports cover even before X's first is written — its final refused: nothing new.)
      if (input.thread.length === 0 && kind !== "final") return { end: NOTHING_NEW };
      const loaded = this.reportLoaded(agent,owner.rows[0]!.display_name, state, input, before, resolved, planned, covers, now, p.zone, isPerson(errand));
      const fits =
        holdsNewest(loaded.entries, loaded.budget, loaded.planRatio) && (before === null || loaded.entries.reduce((n, e) => n + minimalTokens(e, loaded.planRatio), 0) <= loaded.budget);
      if (fits) {
        // What the page gives is what its run covers (fix round 4, item 4: `errand_thread_seq`); a final queued past its frozen endpoint
        // covers that endpoint (`covers_seq`, fix round 1, finding 2); how far the page went into the message after its endpoint
        // (`ReportLoad.cut`, fix round 1, finding 5) is kept as `errand_turn` (free for a report: it holds no turn) for the next page.
        await t.query("update agent_runs set errand_thread_seq = $2, covers_seq = $3, errand_turn = $4 where id = $1", [run.id, input.endpoint, range.upTo, input.cut]);
        const basis = basisOf(state, agent, levelOf(agent, state.lane, false));
        return { basis, resolved, key: p.key, learned: p.learned, covers, loaded, offer: null, reserved: 0, withoutTools: null, tools: null, told: false, forOthers: false, social: null, mayAsk: false };
      }
      // R1S (S3), C4: nothing refuses a page that further splitting would make fit — halved again, a page of several messages down to
      // one, a single message into smaller parts, down to the smallest part; only when even that cannot fit does it end
      // `context_too_small` (then refused with its line, `reportEnded`).
      const next = nextPageWeight(weight);
      if (next === null) return { end: TOO_SMALL };
      weight = next;
    }
  },

  /**
   * A report's request (plan B9; R1): the system text `reportSystemText` over `input` (the disclosed set at the run's revision and the page's
   * thread) and its turns — the fixed `reportTurn`, and for a later page of a report by obligation the running summary `before` as X's own
   * answer to it first — with the budget its model's context leaves.
   */
  reportLoaded(
  agent: AgentRow,
  ownerName: string,
  state: Pick<RunState, "errand_report">,
  input: ReportLoad,
  before: { summary: string } | null,
  resolved: Plannable,
  planned: number,
  covers: number,
  now: Date,
  timeZone: string,
  person = false,
  waiting = false,
): LoadedContext {
    const names = input.disclosed.names;
    const system = reportSystemText(
      agent,
      { displayName: ownerName },
      {
        kind: state.errand_report ?? "final",
        ...(waiting ? { waiting: true } : {}),
        ownerSpeaks: input.ownerSpeaks,
        to: { name: names.y, handle: names.yHandle },
        // Fix round 3, ruling 5: the whole disclosed set at the run's revision — the approved opening as its own item (never dependent on
        // what of the thread fits), the owner's later instructions for this thread (an errand's first instruction is revision 0's, the one
        // the opening carries out: `disclosedSet` orders them by revision), the listed notes that still hold at their recorded versions —
        // and the thread's range (ruling 3). The opening is a message of S: through `withoutLinksAndCalls` as the thread is.
        opening: input.disclosed.opening === null ? null : withoutLinksAndCalls(input.disclosed.opening).trim(),
        instructions: input.disclosed.instructions.slice(1),
        notes: input.disclosed.notes.map((n) => n.text),
        thread: input.thread,
        // (P4: X's report of a person errand is of what the friend said — `PERSON_REPORT_TASK`; an Agent's text unchanged.)
        ...(person ? { person: true as const } : {}),
      },
      now,
      timeZone,
    );
    // Milestone 2 (R1, D12): a later page carries the running summary as X's own answer to the same fixed turn on the pages before (no
    // sentence of anyone's; the summary is X's output, at most `reportOutputTokens`), then the turn again for this page.
    const turn: ContextEntry = { role: "user", text: reportTurn(input.ownerSpeaks), attachments: [] };
    const entries: ContextEntry[] = before === null ? [turn] : [turn, { role: "assistant", text: before.summary, attachments: [] }, turn];
    const loaded: LoadedContext = {
      system,
      speakers: [],
      mark: null,
      budget: contextBudget(resolved.contextTokens, resolved.call.maxOutputTokens, system, planned, 0),
      planRatio: planned,
      entries,
      places: entries.map(() => covers),
      attachments: new Map(),
      topicStart: 0,
      leftOut: null,
      summary: null,
      refs: null,
    };
    return loaded;
  },

  /**
   * Milestone 2 (R5, D12; v2 §3.6): `reportPlan` for Y's final or late report by obligation (cross-owner only) — ONE page of its whole
   * range (`loadEndReport`: persona and thread only, labels reversed, never `disclosedSet`), shrinking by `nextPageWeight` if its request
   * does not fit its model's context, carrying the running summary whole across pages (`pageBefore`), and refusing `context_too_small` only
   * when even the smallest part cannot fit (then recorded refused with `done_b`/`stopped_b`, engine.ts `reportEnded`).
   */
  async pagedEndReportPlan<M extends Plannable>(
    t: Tx,
    run: RunTicket,
    agent: AgentRow,
    state: RunState,
    errand: ErrandRow,
    now: Date,
    p: {
      /** Task TZ: its owner's zone (Y reports to its own owner: `hearerOf`). */
      zone: string;
      resolved: M;
      key: string;
      learned: Learned;
      planned: number;
      covers: number;
      kind: ReportKind;
      upTo: number;
      maxWeight: number;
      before: { after: number; from: number | null; summary: string } | null;
    },
  ): Promise<{ end: RunEnd } | FirstPlanOf<M>> {
    const { resolved, planned, covers, kind, upTo, before } = p;
    const after = before !== null ? before.after : kind === "late" ? await coveredSince(t, errand.id, "target") : null;
    const owner = await t.query<{ display_name: string }>("select display_name from principals where id = $1", [agent.ownerId]);
    for (let weight = p.maxWeight; ; ) {
      const input = await loadEndReport(t, {
        errandId: errand.id,
        conversationId: run.conversationId,
        interim: kind === "interim",
        upTo,
        maxWeight: weight,
        after,
        from: before?.from ?? null,
      });
      if (input.thread.length === 0 && kind !== "final") return { end: NOTHING_NEW };
      const loaded = this.endReportLoaded(agent, owner.rows[0]!.display_name, kind, input, before, resolved, planned, covers, now, p.zone);
      const fits =
        holdsNewest(loaded.entries, loaded.budget, loaded.planRatio) &&
        (before === null || loaded.entries.reduce((n, e) => n + minimalTokens(e, loaded.planRatio), 0) <= loaded.budget);
      if (fits) {
        await t.query("update agent_runs set errand_thread_seq = $2, covers_seq = $3, errand_turn = $4 where id = $1", [run.id, input.endpoint, upTo, input.cut]);
        const basis = basisOf(state, agent, levelOf(agent, state.lane, false));
        return { basis, resolved, key: p.key, learned: p.learned, covers, loaded, offer: null, reserved: 0, withoutTools: null, tools: null, told: false, forOthers: false, social: null, mayAsk: false };
      }
      const next = nextPageWeight(weight);
      if (next === null) return { end: TOO_SMALL };
      weight = next;
    }
  },

  /** Y's report request (R5, D12): `endReportSystemText` (persona, who asked, reversed-label thread; no notes/instructions/opening) and `reportTurn`. */
  endReportLoaded(
    agent: AgentRow,
    ownerName: string,
    kind: ReportKind,
    input: EndReportLoad,
    before: { summary: string } | null,
    resolved: Plannable,
    planned: number,
    covers: number,
    now: Date,
    timeZone: string,
  ): LoadedContext {
    const system = endReportSystemText(agent, { displayName: ownerName }, { kind, ownerSpeaks: input.ownerSpeaks, from: input.from, thread: input.thread }, now, timeZone);
    const turn: ContextEntry = { role: "user", text: reportTurn(input.ownerSpeaks), attachments: [] };
    const entries: ContextEntry[] = before === null ? [turn] : [turn, { role: "assistant", text: before.summary, attachments: [] }, turn];
    return {
      system,
      speakers: [],
      mark: null,
      budget: contextBudget(resolved.contextTokens, resolved.call.maxOutputTokens, system, planned, 0),
      planRatio: planned,
      entries,
      places: entries.map(() => covers),
      attachments: new Map(),
      topicStart: 0,
      leftOut: null,
      summary: null,
      refs: null,
    };
  },
} satisfies ThisType<PortContext>;
