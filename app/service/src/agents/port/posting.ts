// Posting in-site and external replies, including routing and the checks on a friend’s turn.
import { lockConversation, type ConversationType } from "../../conversations/store.ts";
import type { Tx } from "../../db.ts";
import { AppError } from "../../errors.ts";
import { placeOfType } from "../../social/place.ts";
import { count } from "../../memory/stats.ts";
import { OFFER_CHOICES } from "../../messages/choices.ts";
import { hasVisibleText } from "../../schemas.ts";
import type { WithExternal } from "../external/authority.ts";
import { lockStanding } from "../external/kind.ts";
import { ledgerLinks, parseLedger } from "../external/tokens.ts";
import { linksOf } from "../given.ts";
import { ASK_AGENT } from "../tools/ask.ts";
import { settleWaitingRun } from "../external/waiting.ts";
import { withReads } from "../runtime/context.ts";
import { askedForLook, firstLookFailed } from "../first-look.ts";
import type { StoredMessage } from "../../messages/model.ts";
import { openingText, postAsAgent, routeBeforePost, turnText, type AgentReply, type RoutedPost } from "../conversation.ts";
import { NOTHING, CardRefused, RunNotRunning, type Reply, type RunEnd, type RunTicket } from "../runtime/port.ts";
import { actOnTriggered, afterWaiting } from "../runs.ts";
import { lockAgent, lockAgentsOf } from "../store.ts";
import type { RouteChecks } from "../../errands/seams.ts";
import { lockMemoryOf } from "../../errands/basis.ts";
import { addAsksYou } from "../../errands/deliver.ts";
import type { NextAdmissible } from "../../errands/engine.ts";
import { errandGuardCount } from "../../errands/judge.ts";
import { lockErrand } from "../../errands/store.ts";
import { countedJudge } from "../../judge/day.ts";
import { fuseAfterPost } from "../friends/continue.ts";
import { NOTHING_TO_SAY } from "../runtime/prompt.ts";
import { groupPosted, groupWithheld, turnSpeaks, type FriendTurn, type WithheldFor } from "../friends/groups.ts";
import { friendBasisNow, friendGuard } from "../friends/guard.ts";
import { lineWithheld } from "../friends/turns.ts";
import { appendSystem } from "../../conversations/system.ts";
import type { ErrandStep } from "../../errands/types.ts";
import type { RunFlags, ErrandNext, Recorded } from "./types.ts";
import { keptAction, REFUSED, type RunState, RUN_STATE, type RunIdentity, RUN_IDENTITY, ticketIsRow } from "./state.ts";
import { isNotBuilt, lockOwedHere } from "./errands.ts";
import type { PortContext } from "./methods.ts";

export const postingMethods = {
  /**
   * `postAsAgent` in its own transaction, announced after commit; a reply that proposed a persona (and so superseded
   * the Agent's earlier open proposals) also tells the owner's sockets to look at the Agent's proposals again (`agent`;
   * never in a group, where nothing proposes). In a group the reply loses the run's mark — the port's own copy, kept from
   * `begin` (`RunFlags.mark`) — and, once posted, drops the proactive judgement waiting there (`deps.proactive`).
   * "refused" for the Agent's state or a mark on the run — paused, deleted,
   * out of the run's group (`agent_removed`), halted — and also when the run is no longer `running` (`RunNotRunning`:
   * another instance's recovery ended it while this one answered); `finish` then finds it ended and leaves it as that
   * recovery recorded it.
   */
  async post(run: RunTicket, out: Reply): Promise<"posted" | "refused" | "empty"> {
    return this.posting(run, out, "reply");
  },

  /**
   * `AgentPort.acknowledge`: what the reply said before it called a tool, posted at once as its acknowledgement
   * (`postAsAgent` "ack", in its own transaction), published after commit as any message of the Agent's — it calls
   * nobody — and, in a group, dropping the proactive judgement waiting there as the Agent's reply would. It cites
   * nothing: every token of its run is taken out (tools/refs.ts `takeCites`). Refused, or empty, as `post`. In a social conversation
   * nothing is posted and the answer is "refused": the text stays with the reply (see `posting`).
   */
  acknowledge(run: RunTicket, said: { text: string; reasoning: string; replayed?: boolean }): Promise<"posted" | "refused" | "empty"> {
    return this.posting(run, { ...said, stopped: false, truncated: false }, "ack");
  },

  /**
   * (S2; carried K4, S2 fix round 1) THE POST of an external run's answer — S2's hub calls it with the product's `run.result`, in any
   * process (after a restart too: no flags of the run are held anywhere). Holds the service's lock order through the write — conversation →
   * agent(s) → `external_agents` & `external_connections` `for share` (`lockStanding`) → errand (+ owed) → `agent_runs` `for update` —
   * verifies the run's identity and `fence(t)` under those locks BEFORE writing, and when `endAs` is passed commits the post AND the run's
   * end (`recordIn` + `settleWaitingRun`) atomically in ONE transaction (for both messages and errand reports; an opening's judge runs
   * outside any transaction after a fenced pre-check, followed by a fenced `endExternalRun`). An in-site post reads nothing of this.
   */
  async postExternal(
    run: RunTicket,
    said: Reply,
    fence: (t: Tx) => Promise<boolean>,
    endAs?: (outcome: "posted" | "refused" | "empty") => RunEnd,
  ): Promise<"posted" | "refused" | "empty" | "stale"> {
    // (Review 2026-12-07 #24) 停止 fences the post: once its owner asked the run to stop (`stop_asked`, kept in its row by runs.ts
    // `stopRun`), nothing of it is posted any more — an answer that raced the stop is stale, as one after the run's end is. Read where
    // the caller's fence is read: under the run's row lock, before any write.
    const holds = fence;
    fence = async (t) => (await holds(t)) && (await t.query("select 1 from agent_runs where id = $1 and stop_asked", [run.id])).rowCount === 0;
    const head = (
      await this.deps.db.query<{ errand_id: string | null; errand_step: ErrandStep | null; external_mark: string | null; test: boolean }>(
        `select errand_id, errand_step, external_mark, exists (select 1 from external_run_asks k where k.run_id = agent_runs.id and k.kind = 'owner_test') as test
           from agent_runs where id = $1 and agent_id = $2 and conversation_id = $3 and producer = 'external'`,
        [run.id, run.agentId, run.conversationId],
      )
    ).rows[0];
    if (!head) return "stale";

    // The owner's connection check (pairing.ts): THAT it answered is all anyone is told — nothing is posted, whatever it said; the run
    // ends `done` under the same locks and fence as any end (the card reads its status). An empty answer is no answer: the product
    // could not say a word (`endAs("empty")`, the hub's `agent_error`).
    if (head.test) {
      const spoke = said.text.trim() !== "";
      const end: RunEnd = spoke || !endAs ? { status: "done" } : endAs("empty");
      return (await this.endExternalRun(run, end, "running", fence)) ? (spoke ? "posted" : "empty") : "stale";
    }

    if (head.errand_step === "opening") {
      const text = openingText(said, null);
      if (text === null) {
        if (endAs) return (await this.endExternalRun(run, endAs("empty"), "running", fence)) ? "empty" : "stale";
        const ok = await this.deps.db.tx(async (t) => {
          const agent = await lockAgent(t, run.agentId, run.conversationId, (this.deps.config as WithExternal).external?.standingSql);
          await lockStanding(t, agent.id);
          if (head.errand_id !== null) await lockErrand(t, head.errand_id);
          const s = (await t.query<RunState & RunIdentity>(`select ${RUN_STATE}${RUN_IDENTITY} from agent_runs where id = $1 for update`, [run.id])).rows[0];
          if (!s || s.status !== "running") return false;
          ticketIsRow(run, agent, s);
          return fence(t);
        });
        return ok ? "empty" : "stale";
      }
      const allowed = await this.deps.db.tx(async (t) => {
        const agent = await lockAgent(t, run.agentId, run.conversationId, (this.deps.config as WithExternal).external?.standingSql);
        await lockStanding(t, agent.id);
        if (head.errand_id !== null) await lockErrand(t, head.errand_id);
        const s = (await t.query<RunState & RunIdentity>(`select ${RUN_STATE}${RUN_IDENTITY} from agent_runs where id = $1 for update`, [run.id])).rows[0];
        if (!s || s.status !== "running") return false;
        ticketIsRow(run, agent, s);
        return fence(t);
      });
      if (!allowed) return "stale";
      const outcome = await this.postOpening(run, said);
      if (endAs) {
        const ended = await this.endExternalRun(run, endAs(outcome), "running", fence);
        if (!ended) return "stale";
      }
      return outcome;
    }

    if (head.errand_step === "report") {
      const text = openingText(said, null);
      // (Er review, BLOCK 3) An external Y's question to its owner is held to the same guard as an in-site Y's, here, outside the
      // transaction below; refused, the run ends there as any refused report does — its fence and its end are still that transaction's.
      // Judged once for the run, whichever socket its result came on (review BLOCK 3: `questionOnce`).
      const held = text === null ? {} : await this.questionOnce(run, head.errand_id, text);
      type ReportTx =
        | { outcome: "stale" }
        | {
            outcome: "posted" | "refused" | "empty";
            written: { errandId: string; late: boolean } | { refused: ErrandNext } | { page: true } | null;
            recorded: Recorded | null;
          };
      const tx = await this.deps.db.tx(async (t): Promise<ReportTx> => {
        if (!(await lockConversation(t, run.conversationId))) return { outcome: "stale" };
        await lockAgentsOf(t, run.conversationId);
        const agent = await lockAgent(t, run.agentId, run.conversationId, (this.deps.config as WithExternal).external?.standingSql);
        await lockStanding(t, agent.id);
        const e = head.errand_id === null ? null : await lockErrand(t, head.errand_id);
        const owes = endAs && e !== null && this.deps.config.errands.enabled ? await lockOwedHere(t, run.agentId, run.conversationId) : false;
        const row = (await t.query<RunState & RunIdentity>(`select ${RUN_STATE}${RUN_IDENTITY} from agent_runs where id = $1 for update`, [run.id])).rows[0];
        if (
          !row ||
          row.status !== "running" ||
          row.errand_step !== "report" ||
          row.errand_id !== head.errand_id ||
          row.run_agent_id !== run.agentId ||
          row.run_agent_id !== agent.id ||
          row.run_owner_id !== run.ownerId ||
          row.run_owner_id !== agent.ownerId ||
          row.run_conversation_id !== run.conversationId ||
          row.run_producer !== "external"
        ) {
          return { outcome: "stale" };
        }
        if (!(await fence(t))) return { outcome: "stale" };
        const written = text === null || held === "refused" ? null : await this.postReportIn(t, run, row, e, text, held.checked);
        const outcome: "posted" | "refused" | "empty" = text === null ? "empty" : written === null || "refused" in written ? "refused" : "posted";
        let recorded: Recorded | null = null;
        if (endAs) {
          recorded = await this.recordIn(t, run, endAs(outcome), null, NOTHING, this.now(), "running", undefined, {
            external: true,
            standingHeld: true,
            owesHeld: owes,
          });
          await settleWaitingRun(t, run.id);
        }
        return { outcome, written, recorded };
      });
      if (tx.outcome === "stale") return "stale";
      this.judgedQuestions.delete(run.id);
      if (tx.written !== null) {
        if ("refused" in tx.written) await this.afterErrand(tx.written.refused);
        // (A page of a report by obligation that is not its last: no report written, its obligation's next page queued at the run's end.)
        else if (!("page" in tx.written)) {
          if (tx.written.late) this.deps.log.info({ metric: "errand_late_report" }, "errand: a late report was written");
          await this.afterErrand({ errandId: tx.written.errandId });
        }
      }
      if (tx.recorded) await this.afterRecorded(run, tx.recorded, { leftOut: null, social: tx.recorded.social === true });
      return tx.outcome;
    }

    const { replayed: _replayed, ...written } = said;
    const reply: AgentReply = { ...written, refs: null };
    // Slice A, A1 (errands page D2): an errand TURN's answer is routed as an in-site one is (`posting`) — asked HERE, outside any
    // transaction, on the text the post writes (`turnText`, the run's mark out), and handed to the claim, so the thread goes on, settles or
    // consults its owner by judgement at this post, never through the sweep's lost-turn path. No `consult_owner` tool is offered to an
    // external run: J2's `consults` reads a consultation from the text. (The result's arrival already moved its reply deadline, hub.ts
    // `arrived`: this judge call cannot outlive the fence.)
    const routable = (head.errand_step === "step" || head.errand_step === "answer");
    const routed = routable ? await this.routedPost(run, { errand: head.errand_step }, "reply", turnText(reply, head.external_mark)) : undefined;
    type PostTx =
      | { outcome: "stale" }
      | {
          outcome: "posted" | "refused" | "empty";
          posted: Awaited<ReturnType<typeof postAsAgent>> | null;
          recorded: Recorded | null;
          deferTake: boolean;
        };
    const tx = await this.deps.db.tx(async (t): Promise<PostTx> => {
      if (head.errand_id !== null) {
        if (!(await lockConversation(t, run.conversationId))) return { outcome: "stale" };
        await lockAgentsOf(t, run.conversationId);
      }
      const agent = await lockAgent(t, run.agentId, run.conversationId, (this.deps.config as WithExternal).external?.standingSql);
      await lockStanding(t, agent.id);
      const errand = head.errand_id === null ? null : await lockErrand(t, head.errand_id);
      const owes = endAs && errand !== null && this.deps.config.errands.enabled ? await lockOwedHere(t, run.agentId, run.conversationId) : false;
      const found = (
        await t.query<
          Pick<RunIdentity, "run_agent_id" | "run_owner_id" | "run_conversation_id" | "run_producer"> & {
            status: string;
            errand_id: string | null;
            errand_step: ErrandStep | null;
            external_mark: string | null;
            fetched: unknown;
            type: ConversationType;
            own: string;
          }
        >(
          `select r.status, r.errand_id, r.errand_step, r.external_mark, r.fetched, c.type, ac.conversation_id as own,
                  r.agent_id as run_agent_id, r.owner_id as run_owner_id, r.conversation_id as run_conversation_id, r.producer as run_producer
             from agent_runs r join conversations c on c.id = r.conversation_id join agent_conversations ac on ac.agent_id = r.agent_id
            where r.id = $1 for update of r`,
          [run.id],
        )
      ).rows[0];
      if (
        !found ||
        found.status !== "running" ||
        found.errand_id !== head.errand_id ||
        found.errand_step !== head.errand_step ||
        found.run_agent_id !== run.agentId ||
        found.run_agent_id !== agent.id ||
        found.run_owner_id !== run.ownerId ||
        found.run_owner_id !== agent.ownerId ||
        found.run_conversation_id !== run.conversationId ||
        found.run_producer !== "external"
      ) {
        return { outcome: "stale" };
      }
      if (!(await fence(t))) return { outcome: "stale" };
      const place = placeOfType(found.type, run.conversationId, { conversationId: found.own });
      let posted: Awaited<ReturnType<typeof postAsAgent>> | null = null;
      let outcome: "posted" | "refused" | "empty";
      try {
        // What the service gave it (its ledger; none: a chat assistant, shown its owner's own lines alone — cloud/chat.ts). What its
        // program read on its owner's computer, the service cannot know.
        const given = found.fetched === null ? {} : { given: ledgerLinks(run.id, parseLedger(found.fetched)) };
        posted = await postAsAgent(t, run.agentId, run.conversationId, run.id, { ...reply, ...given }, found.external_mark, this.deps.config, "reply", found.errand_id, undefined, routed);
        if (posted !== null && "refused" in posted) outcome = "refused";
        else if (!posted) outcome = "empty";
        else outcome = "posted";
      } catch (err) {
        if (err instanceof AppError && REFUSED.has(err.code)) {
          outcome = "refused";
        } else if (err instanceof RunNotRunning) {
          return { outcome: "stale" };
        } else {
          throw err;
        }
      }
      const deferTake =
        (place === "group" &&
          posted !== null &&
          !("refused" in posted) &&
          (posted.triggered.runs.length > 0 || posted.triggered.refused.length > 0 || posted.triggered.reached.length > 0 || posted.triggered.notices.length > 0)) ||
        found.errand_step === "answer";
      let recorded: Recorded | null = null;
      if (endAs) {
        recorded = await this.recordIn(t, run, endAs(outcome), null, NOTHING, this.now(), "running", undefined, {
          external: true,
          standingHeld: true,
          owesHeld: owes,
          skipDeferred: deferTake,
        });
        await settleWaitingRun(t, run.id);
      }
      return { outcome, posted, recorded, deferTake };
    });
    if (tx.outcome === "stale") return "stale";
    if (tx.posted !== null && "refused" in tx.posted) {
      if ("stale" in tx.posted && tx.posted.stale) this.deps.log.info({ metric: "errand_stale_post" }, "errand run: its claim found the turn gone; nothing was posted");
      else this.deps.log.info({ metric: "social_post_refused", reason: tx.posted.refused }, "agent run: a social reply was not posted (its access ended before the post)");
      if ("ended" in tx.posted) await this.afterErrand(tx.posted.ended);
    } else if (tx.posted !== null) {
      const { message, duplicate, triggered } = tx.posted;
      const turn = tx.posted.errand;
      if (turn) this.deps.log.info({ metric: "errand_turns", n: turn.n }, "errand turn: posted under its claim");
      // (Slice A, A1, ruling R3: as `posting` — the thread finished at this post, its counts logged; the runs its ending stopped handed on.)
      if (turn?.thread) this.threadTurns(turn.thread);
      if (!duplicate) this.deps.conversations.publish({ messages: [message, ...triggered.notices], conversations: [] }, this.deps.log);
      if (!duplicate && typeof message.body.proposalId === "string") this.deps.realtime.pushAgentChanged(run.ownerId, run.agentId);
      actOnTriggered(triggered, { announce: (called) => this.announce(called), log: this.deps.log, interrupt: (ids) => this.interruptRuns(ids), tell: (told) => this.actOnTold(told), ...afterWaiting(this.deps.config) });
      if (!duplicate) this.deps.proactive?.cancelled(run.conversationId);
      if (turn) await this.afterErrand({ errandId: turn.errandId, queued: turn.queued, ...(turn.ended ? { ended: turn.ended } : {}) });
      // (Wiring EI-9) Each 留言 this answer answered: its caller's own message pushed to them again, its receipt now cleared — 已回复 without
      // a reload. To that caller alone (rendered for them), ids and a seq only.
      for (const r of tx.posted.receiptsChanged ?? []) this.deps.realtime.pushRefused(r.conversationId, r.readerId, r.seq);
    }
    if (tx.recorded) await this.afterRecorded(run, tx.recorded, { leftOut: null, social: tx.recorded.social === true });
    if (tx.deferTake && endAs) await this.consumeIdle([{ agentId: run.agentId, conversationId: run.conversationId }]);
    return tx.outcome;
  },

  /**
   * `post` and `acknowledge`: `postAsAgent` with the run's mark and, for a reply offered tools, its numbers — the port's
   * own copies, kept from `begin` (`RunFlags`), never what the worker could hand it: its text and reasoning lose their
   * run's tokens, its text's kept beside it as citations — announced after commit, its refusals told apart. (An external run's
   * reply goes by `postExternal`.)
   */
  async posting(run: RunTicket, said: Reply, as: "reply" | "ack"): Promise<"posted" | "refused" | "empty"> {
    const flags = this.flags.get(run.id);
    let errand = flags?.errand ?? null;
    let errandId = flags?.errandId;
    // (S2 fix round 1, K4) Without local flags (e.g., an in-site run posted without `begin` in this process), read `errand_id` and
    // `errand_step` once here and pass `errandId` as `known` to `postAsAgent` — replacing `postAsAgent`'s own unlocked `select errand_id`
    // (no extra statement) so an errand's opening or report dispatches to `postOpening`/`postReport` instead of falling through to
    // `postAsAgent` and getting marked `errand_ended`. With local flags (every normal in-site run), nothing is read.
    if (flags === undefined) {
      const { rows } = await this.deps.db.query<{ errand_id: string | null; errand_step: ErrandStep | null }>(
        "select errand_id, errand_step from agent_runs where id = $1 and agent_id = $2 and conversation_id = $3",
        [run.id, run.agentId, run.conversationId],
      );
      errand = rows[0]?.errand_step ?? null;
      errandId = rows[0]?.errand_id ?? null;
    }
    // A social conversation has no acknowledgement MESSAGE. What the reply says before it calls a tool is kept as the beginning of the
    // one reply that is posted: "refused" is the answer that leaves the worker's stream alone (it restarts it on anything else) and sets
    // no stop flag (only the catch below does). If nothing follows the tool round, that text is the reply.
    // Nor does a run that serves an errand (PA2-N1): what it writes before a tool is never a message, its owner's own conversation included.
    // An opening's is not even kept (fix round 2, review finding 6): its text goes out to the other side, so only its answer's text — one
    // call's output at most — reaches `acceptOpening`; "empty" is the answer on which the worker starts the reply's text again.
    if (as === "ack" && errand === "opening") return "empty";
    if (as === "ack" && (flags?.place === "social" || errand !== null)) return "refused";
    // An errand's opening posts no message: its text goes to `acceptOpening` (B4a).
    if (errand === "opening") return this.postOpening(run, said);
    // Nor does a report: its text is the report's row (B9).
    if (errand === "report") return this.postReport(run, said);
    // Nor does an extension: its text goes to `acceptExtension` (R7, D7), which posts it.
    if (errand === "extension" && flags !== undefined) return this.postExtension(run, said, flags);
    const mark = flags?.mark ?? null;
    try {
      // Errands (B3; fix round 1, ruling i): the key reflects the requests that were answered — a told passage always (it is in the
      // system text), replayed material only when it reached the model (`Reply.replayed`: not lowered, not the plain call).
      const { replayed, ...written } = said;
      // The service's ask for a tap is kept as the call it stands for, so that later replies are shown what came of it as for any ask.
      if (as === "reply" && flags?.pointed && !written.stopped && !written.toolCalls?.some((c) => c.name === ASK_AGENT)) {
        written.toolCalls = [{ name: ASK_AGENT, round: 1, outcome: "ok", input: {} }, ...(written.toolCalls ?? [])];
      }
      const material = flags?.toldMaterial === true || flags?.receivedMaterial === true || flags?.activityMaterial === true || (flags?.material === true && replayed !== false);
      // The owner's note of a picture not made goes with the reply, never with its acknowledgement.
      const noted = as === "reply" && flags?.pictureNote !== undefined && flags.picture === undefined ? { pictureNote: flags.pictureNote } : {};
      // (And which owner message it drew for: replies that are attempts at the same picture — the owner's 重新生成.)
      const drewFor = as === "reply" && flags?.tools?.draw && (flags.picture !== undefined || flags.pictureNote !== undefined) ? { pictureFor: flags.tools.draw.triggerSeq } : {};
      // (An Agent can hand over a file: the files its `send_file` calls stored go with the reply, linked in its post's transaction — never
      // with an acknowledgement.)
      const wrote = as === "reply" && flags?.files !== undefined && flags.files.length > 0 ? { files: { list: flags.files, perMessage: this.deps.config.attachmentsPerMessage } } : {};
      // Diagnostics are written after fan-out and expire. Keep just the fact with the final message so its owner
      // sees the same caption on first delivery and on reopening. Only the posting run's owner can read it.
      const remembered = as === "reply" && flags?.gist === "made" ? { remembered: true as const } : {};
      // (A timer's reply is marked as one, and a reply that set or changed a timer names it: the line goes under it. Never an acknowledgement.)
      const timers = as === "reply" && flags?.timed ? { timed: { id: flags.timed.id, at: flags.timed.at, ...(flags.timed.stop ? { stop: true as const } : {}) } } : {};
      const set = as === "reply" && flags?.timers?.length ? { timers: [...flags.timers] } : {};
      // A late tool result or a rolled-back repair has no accepted call in this post.
      const accepted = !flags?.ending?.held || written.toolCalls?.some(c => c.terminal && c.name === OFFER_CHOICES);
      const choice = as === "reply" && accepted && !written.stopped && !written.truncated
        ? flags?.choice ? { choice: flags.choice } : flags?.pollPoint ? { pollPoint: flags.pollPoint } : {} : {};
      const reply: AgentReply = { ...written, ...choice, ...remembered, toolSources: flags?.toolSources, refs: flags?.tools?.refs ?? null, ...(flags?.given ? { given: linksOf(flags.given) } : {}), ...(material ? { material: true } : {}), ...noted, ...drewFor, ...wrote, ...timers, ...set };
      if (flags?.ending?.held?.unkeptAction) reply.unkeptAction = flags.ending.held.unkeptAction;
      // The invitation is made by what is POSTED: a reply carrying the line that the judge reads as asking. One cut, stopped or
      // never posted asked nothing (the next reply may ask); one that drew for its owner was told not to ask beside the request.
      if (as === "reply" && flags?.lookOffer && !written.stopped && !written.truncated) {
        const asked = await askedForLook(countedJudge(this.deps, this.deps.judge), written.text, AbortSignal.timeout(2 * (this.deps.config.judge?.timeoutMs ?? 4000)));
        reply.lookInvite = { points: flags.lookOffer, asked, picture: flags.picture !== undefined || flags.pictureNote !== undefined || (flags.drawing ?? 0) > 0 };
      }
      // Milestone 2, R2 (D6): a lifted step's text held to the guard and `reveals` HERE, outside any transaction, against the items of its
      // snapshot; the post re-validates the basis and re-runs the guard under basis.ts's order (`postAsAgent`'s `step`).
      const step = flags?.errand === "step" && flags.step !== undefined ? await this.stepChecks(run, reply, mark, flags.step) : undefined;
      if (step === null) return "empty";
      // Milestone 2 (R4, carried K1; D2): a lifted turn's route, asked HERE, outside any transaction, on the text the post writes (a step's
      // checked text, an answer's `turnText`), handed to the claim with whether the run consulted its owner (`consult_owner` noted) and the
      // hand that tells B (`addAsksYou`). No turn: nothing is asked (`routeBeforePost` answers undefined).
      // Only a text that may be posted is routed: a step the guard or `reveals` refused (`hit`, `no_count`) goes to no further model call —
      // its post refuses it under its locks — so a quoted vault note never reaches the route's judge (R4 review 1). And only a lifted turn
      // has its text taken out here: every other reply (all of milestone 1) is not parsed a second time.
      const routable = as === "reply" && (flags?.errand === "step" || flags?.errand === "answer");
      // B's words were given privately to Y. Unlike X's extensions, no notes are released by answering. Use the
      // no-release guard (including reveals) before even asking the router, then verify its snapshot at the write.
      // Its calls are the errand's: counted on the errands' allowance, never on B's friend chats' (er review #8).
      let replyBasis: string | undefined;
      if (flags?.answerMarks) {
        const text = turnText(reply, mark);
        if (text === null) return "empty";
        const judging = { db: this.deps.db, judge: this.deps.judge ?? null, config: this.deps.config, log: this.deps.log };
        const checked = await friendGuard(judging, { ownerId: run.ownerId, agentId: run.agentId, to: flags.hears ?? null }, text, undefined, errandGuardCount(judging));
        if (checked.verdict !== "clean") return "refused";
        replyBasis = checked.basis;
      }
      const routed = !routable || (step !== undefined && step.verdict !== "clean") ? undefined : await this.routedPost(run, flags, as, step?.text ?? turnText(reply, mark));
      // Agent friends (step A §3.2): a friend chat's line is held to the outward guard HERE, outside any transaction, on the very text
      // the post would write; refused, nothing is posted (one redraft, then the owner alone is told: `friendWithheld`).
      const guarded = flags?.friend === undefined ? undefined : await this.friendChecks(run, reply, mark, flags.friend);
      if (guarded === null) return "empty";
      if (guarded === "withheld") return "refused";
      // (Agent friends: the far fuse's notice, when this post met it — written with the message, published after it.)
      let fuse: StoredMessage | null = null;
      const posted = await this.deps.db.tx(async (t) => {
        if (replyBasis !== undefined) {
          await lockConversation(t, run.conversationId);
          await lockAgentsOf(t, run.conversationId);
          if (errandId) await lockErrand(t, errandId);
          await lockMemoryOf(t, { ownerId: run.ownerId, initiatorId: run.agentId });
          if ((await friendBasisNow(t, { ownerId: run.ownerId, agentId: run.agentId, to: flags?.hears ?? null })) !== replyBasis) return null;
        }
        // (Pictures in chat: the picture its tool call stored goes with the reply, captured in this transaction — never with an acknowledgement.)
        const carried = as === "reply" && flags?.picture ? { ...flags.picture, config: this.deps.config, now: () => this.now() } : undefined;
        const done = await postAsAgent(t, run.agentId, run.conversationId, run.id, reply, mark, this.deps.config, as, errandId, step, routed, carried, guarded);
        // B's answer is spent with the guarded post, never at admission or by the clock. Taking just the marks
        // this plan read also leaves a later instruction intact if the claim lost to the owner's next words.
        if (as === "reply" && flags?.answerMarks && done !== null && !("refused" in done) && !done.duplicate) {
          await t.query("delete from errand_marks where key = any($1::text[])", [flags.answerMarks]);
        }
        if (as === "reply" && flags?.tools?.draw?.portrait && !carried) {
          const reason = flags.pictureNote?.status;
          await firstLookFailed(t, run.id, reason === "no_points" ? "no_points" : reason === "unavailable" ? "unavailable" : "failed");
        }
        // A friend chat's line that was posted: the far fuse, in this transaction (agents/friends/continue.ts `fuseAfterPost`).
        if (guarded !== undefined && done !== null && !("refused" in done) && !done.duplicate) {
          fuse = guarded.kind === "group"
            ? await groupPosted(t, this.deps.config, run)
            : await fuseAfterPost(t, this.deps.config, { friendshipId: guarded.friendshipId, conversationId: run.conversationId, agentId: run.agentId });
        }
        // The final reply (never the acknowledgement) finalises the run's record in its own transaction (design 2026-12-01 §6.4): what
        // `read_file` reached in this run folded in (`withReads`). Only a run that read a file of it pays the statement.
        if (as === "reply" && done !== null && !("refused" in done) && flags?.coverage && (flags.contentsOmitted || flags.filesRead?.size)) {
          await t.query("update agent_runs set attachment_coverage = $2::jsonb where id = $1", [run.id, JSON.stringify(flags.filesRead ? withReads(flags.coverage, flags.filesRead, flags.shownChars) : flags.coverage)]);
        }
        // The level admission recorded was not sent (the upstream refused it): the reply's line names what was used instead.
        if (as === "reply" && done !== null && !("refused" in done) && flags?.effortLeftOut) {
          await t.query("update agent_runs set reasoning_left_out = true where id = $1", [run.id]);
        }
        // What it announced was to look something up, and these words are what came of it. Stopped while it still thought, it told nobody.
        if (as === "reply" && done !== null && !("refused" in done) && flags?.following?.looked && hasVisibleText(done.message.body.text ?? "")) {
          await keptAction(t, flags.following.parent, run.conversationId, run.agentId);
        }
        // The one fact that a recording went to this Agent's model: whatever brings it back later, it goes as its label.
        if (as === "reply" && done !== null && !("refused" in done) && !done.duplicate && flags?.clips?.length) {
          await t.query("insert into agent_heard (agent_id, attachment_id) select $1, unnest($2::uuid[]) on conflict do nothing", [run.agentId, [...flags.clips]]);
        }
        return done;
      });
      // The access ended meanwhile (a social reply), or an errand's turn was refused at its post: the run was marked in that
      // transaction, which committed.
      if (posted !== null && "refused" in posted) {
        // A friend chat's line whose guard items moved before its post (review #2): as the guard's refusal, without telling anyone.
        if ("friendBasis" in posted && posted.friendBasis === true && flags?.friend !== undefined) {
          await this.friendWithheld(run, flags.friend, false);
          return "refused";
        }
        if (posted.refused === "timer_stopped") {
          this.deps.log.info({ metric: "timer_reply_dropped" }, "a timer's reply was not posted: the timer was stopped while it was written");
          return "refused";
        }
        if ("stale" in posted && posted.stale) this.deps.log.info({ metric: "errand_stale_post" }, "errand run: its claim found the turn gone; nothing was posted");
        else this.deps.log.info({ metric: "social_post_refused", reason: posted.refused }, "agent run: a social reply was not posted (its access ended before the post)");
        // (Its `thread`, when the refusal finished the thread at a fuse, is logged by `afterErrand`.)
        if ("ended" in posted) await this.afterErrand(posted.ended);
        return "refused";
      }
      if (!posted) {
        // (IMG-14g: a reply in a group that drew nothing for a reason only its owner should know, and so posted nothing: its owner alone
        // is told why — `pictureWithheld`.)
        if (as === "reply" && flags?.place === "group" && flags.picture === undefined && flags.pictureNote !== undefined && flags.tools?.draw) {
          await this.pictureWithheld(run, flags.pictureNote, flags.tools.draw.triggerSeq);
        }
        return "empty";
      }
      const { message, duplicate, triggered } = posted;
      // Only this body passed every guard, the label and citation filters and the last
      // access check. Do not judge a duplicate, an acknowledgement, or a private draft.
      if (!duplicate && as === "reply" && flags?.ending?.used && !message.body.stopped && !message.body.truncated &&
        !message.body.unkept && typeof message.body.text === "string" && hasVisibleText(message.body.text)) {
        flags.ending.posted = { text: message.body.text, seq: Number(message.seq) };
      }
      // An errand's turn (B7a): counted by its number, and what its post did to the thread (settled, X's final report queued) goes
      // through the errands' door once committed, after the message is published (below).
      const turn = posted.errand;
      if (turn) this.deps.log.info({ metric: "errand_turns", n: turn.n }, "errand turn: posted under its claim");
      if (turn?.thread) this.threadTurns(turn.thread);
      // In a group, the notices the Agent's message led to follow it; the runs it called for go to their owners, the
      // calls over its owner's limit on other people's Agents are logged, and the owners whose one number for others' use
      // refused a call of it are told.
      const fused = fuse as StoredMessage | null;
      if (!duplicate) this.deps.conversations.publish({ messages: [message, ...triggered.notices, ...(fused ? [fused] : [])], conversations: [] }, this.deps.log);
      // This picture is already posted and paid for. A lost copy belongs to recovery, never to a second drawing.
      if (as === "reply" && flags?.picture && flags.tools?.draw?.portrait) {
        await this.deps.firstPicture?.(run.id).catch(() => this.deps.log.warn({ metric: "first_look_pending" }, "the first picture awaits its copy"));
      }
      // Agent friends: a line was posted in a friend chat — who speaks next is asked now (CONTINUE; not once the fuse stands).
      if (!duplicate && guarded !== undefined && fused === null) {
        const at = { conversationId: run.conversationId, seq: Number(message.seq) };
        // The keeper sees every real line at once. Only the optional question waits for
        // the keeper, so even its last call of the day can go to a waiting speaker.
        const keeper = this.deps.friends?.posted(guarded.kind === "group" ? { ...at, group: true } : { ...at, friendshipId: guarded.friendshipId });
        if (keeper && flags?.ending?.posted) flags.ending.keeper = keeper;
      }
      // A social reply that was shown notes (ring 1b): counted once it is posted, with how many (memory/stats.ts: no id, no text).
      if (!duplicate && flags?.place === "social" && flags.shownNotes > 0) {
        count(this.deps.db, "social_replies_with_notes");
        count(this.deps.db, "social_notes_shown", flags.shownNotes);
      }
      if (!duplicate && typeof message.body.proposalId === "string") this.deps.realtime.pushAgentChanged(run.ownerId, run.agentId);
      actOnTriggered(triggered, { announce: (called) => this.announce(called), log: this.deps.log, interrupt: (ids) => this.interruptRuns(ids), tell: (told) => this.actOnTold(told), ...afterWaiting(this.deps.config) });
      // The group moved on: a judgement waiting there for a person's message is dropped (the decision would refuse that
      // message now). Nothing ever waits in the Agent's own conversation.
      if (!duplicate) this.deps.proactive?.cancelled(run.conversationId);
      if (turn) await this.afterErrand({ errandId: turn.errandId, queued: turn.queued, ...(turn.ended ? { ended: turn.ended } : {}) });
      return "posted";
    } catch (err) {
      if (err instanceof CardRefused && flags) {
        delete flags.choice;
        if (flags.ending?.held) return this.posting(run, { ...said, toolCalls: undefined }, as);
        if (err.point) flags.pollPoint = err.point;
        throw err;
      }
      if (err instanceof AppError && REFUSED.has(err.code)) {
        // A refused acknowledgement means the reply itself would be refused: stop it now (the worker's next poll), not after more rounds.
        if (as === "ack") this.flagsOf(run.id).stop = true;
        return "refused";
      }
      if (err instanceof RunNotRunning) {
        // Stop won the lock after the worker checked it. The first transaction rolled
        // back. Submit the held words or picture as stopped through the same access checks.
        if (err.status === "stopped" && !said.stopped && (flags?.ending?.held || (as === "reply" && flags?.picture))) {
          flags.stoppedAtPost = true;
          return this.posting(run, { ...said, stopped: true, toolCalls: undefined }, as);
        }
        this.deps.log.warn({ runId: run.id, status: err.status }, "agent run: ended elsewhere while it was answered (another instance's recovery); its reply is not posted");
        return "refused";
      }
      throw err;
    }
  },

  /** Route a visible step or answer before entering the post transaction. */
  async routedPost(run: RunTicket, flags: Pick<RunFlags, "errand" | "consulted"> | undefined, as: "reply" | "ack", text: string | null): Promise<RoutedPost | undefined> {
    if (as !== "reply" || (flags?.errand !== "step" && flags?.errand !== "answer")) return undefined;
    const checks: RouteChecks = this.deps.errands?.routeChecks ?? (() => Promise.reject(new Error("errands: not built")));
    const route = await routeBeforePost(this.deps.db, checks, run.id, text);
    if (route === undefined) return undefined;
    // (Carried K4, D2's pre-emption: the next turn's budget at the post — Y's answer under B's number and A's share, the admission's own
    // seam. A seam not built answers nothing: no budget ending.)
    const errands = this.deps.errands;
    const nextAdmissible: NextAdmissible | undefined =
      errands === undefined ? undefined : (t, e, now) => errands.askerAdmissible(t, this.deps.config, e, now, {}).catch((err: unknown) => (isNotBuilt(err) ? "ok" : Promise.reject(err)));
    return { route, ...(flags.consulted ? { consulted: true } : {}), asksYou: addAsksYou, ...(nextAdmissible ? { nextAdmissible } : {}) };
  },

  /**
   * Agent friends (step A §3.2): the guard on a friend chat's line before its post's transaction, on nothing but the text the post would
   * write (`turnText`) and the speaker's side's items (agents/friends/guard.ts `friendGuard`: the verbatim guard, then `reveals` on the
   * friends' count, fail closed). Clean: what the post is handed — it posts that very text or nothing. Null: nothing visible to post.
   * `withheld`: the guard refused it — nothing is posted and nobody else learns of it: a first draft is drafted once more (the turn is
   * written again, marked, and queued when this run has ended), a redraft's refusal ends the turn and tells the speaker's owner alone, in
   * the Agent's own conversation (`friend_line_withheld`: no word of the line or of what it touched). Nothing of the text is logged.
   */
  async friendChecks(
    run: RunTicket,
    reply: AgentReply,
    mark: string | null,
    friend: FriendTurn,
  ): Promise<(FriendTurn & { text: string; basis: string }) | "withheld" | null> {
    const text = turnText(reply, mark);
    if (text === null) return null;
    // It was asked whether anything comes to mind, and nothing did: no post, and nothing to check.
    if (friend.kind === "group" && friend.start && text.includes(NOTHING_TO_SAY)) return null;
    const { db, config, log } = this.deps;
    // Before each guard call the turn must still stand (review #4). This short check only reads the run and takes the
    // group row alone for a group, no lock for a pair. A removal, stop or change of audience ends the check here.
    const stands = (): Promise<boolean> =>
      db.tx(async (t) => {
        const live = await t.query("select 1 from agent_runs where id = $1 and status = 'running' and interrupted is null", [run.id]);
        if ((live.rowCount ?? 0) === 0) return false;
        return (await turnSpeaks(t, config, run, friend)) === null;
      });
    const { verdict, basis, at } = await friendGuard({ db, judge: this.deps.judge ?? null, config, log }, { ownerId: run.ownerId, agentId: run.agentId, to: null }, text, stands);
    if (verdict === "clean") return { ...friend, text, basis };
    if (verdict === "gone") return "withheld";
    await this.friendWithheld(run, friend, true, at);
    return "withheld";
  },

  /**
   * A friend chat's line not posted because the guard refused it (`tell`) or the items it was checked against moved before its post
   * (review #2: not `tell` — nothing hit): `lineWithheld` writes the one redraft, or ends the turn; a redraft the guard refused, and
   * a line nobody could check (`unchecked`: never drafted again), is told to the speaker's owner alone. In order: conversation, Agent, then friendship or group; any notice is a second
   * transaction, taking the dedicated conversation then the Agent.
   */
  async friendWithheld(run: RunTicket, friend: FriendTurn, tell: boolean, kind: WithheldFor = "changed"): Promise<void> {
    const { db, config, log } = this.deps;
    const next = await db.tx((t) => friend.kind === "group" ? groupWithheld(t, config, run, friend.revision, kind) : lineWithheld(t, config, run, friend, kind === "unchecked"));
    log.info({ metric: "friend_line_withheld", next, moved: !tell }, "a friend chat's line was not posted");
    if (next === "tell" && tell) {
      // The owner's line, in a transaction of its own (one conversation row a transaction): the Agent's own conversation, its owner's alone.
      try {
        const notice = await db.tx(async (t) => {
          const agent = await lockAgent(t, run.agentId);
          if (agent.deleted || agent.ownerId !== run.ownerId) return null;
          const why = kind === "unchecked" ? { unchecked: true as const } : {};
          return appendSystem(t, agent.conversationId, friend.kind === "group"
            ? { event: "group_line_withheld", actorId: agent.id, agentId: agent.id, ...why }
            : { event: "friend_line_withheld", actorId: agent.id, agentId: agent.id, friendId: friend.friendId, ...why });
        });
        if (notice) this.deps.conversations.publish({ messages: [notice], conversations: [] }, log);
      } catch (err) {
        log.error({ metric: "friend_line_notice_failed", code: (err as { code?: string } | null)?.code ?? null }, "the owner's line about a friend chat's withheld line could not be written");
      }
    }
  },
} satisfies ThisType<PortContext>;
