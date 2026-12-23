// Posting errand openings, extensions and reports, and checking what a step may say.
import { lockConversation } from "../../conversations/store.ts";
import type { Tx } from "../../db.ts";
import { endWayClosed, errandReach } from "../../errands/ground.ts";
import { hasVisibleText } from "../../schemas.ts";
import { citedFields, openingText, turnPlaced, turnText, type AgentReply, type StepPost } from "../conversation.ts";
import type { Reply, RunTicket } from "../runtime/port.ts";
import { linksOf } from "../given.ts";
import { linkFields } from "../../messages/links.ts";
import { lockAgentsOf } from "../store.ts";
import { basisHash, lockMemoryOf, queueClamp } from "../../errands/basis.ts";
import { bumpCard } from "../../errands/deliver.ts";
import { closingLine, type ThreadTurns } from "../../errands/engine.ts";
import { guardHit, guardState, reveals } from "../../errands/guard.ts";
import { crossSwitchOff } from "../../errands/limits.ts";
import { addDelivery, addReport, endErrand, isPerson, lockErrand, owe, readErrand } from "../../errands/store.ts";
import { reportAsShown } from "../../errands/text.ts";
import type { ErrandRow, ReportKind } from "../../errands/types.ts";
import type { RunFlags, StepBasis, ErrandNext } from "./types.ts";
import { personFinal } from "./errands.ts";
import type { PortContext } from "./methods.ts";

/** How many external runs' judgements `questionOnce` keeps at most: a memory bound, never a rule anybody meets (a run's lasts minutes). */
const JUDGED_KEPT = 1_000;

export const errandPostsMethods = {
  /**
   * An Agent's report's post (plan B9): no message anywhere. Its text, cleaned as an opening's is (`openingText`: no block, cut, trimmed),
   * is written as the report's row (`addReport`: numbered, counted, its delivery to the owner queued in the outbox) in ONE transaction
   * under S's row, its Agents' rows and then the errand's — only while the run is still running and unmarked and its errand's state
   * still runs its kind; then the errands' door (`AfterCommit`) delivers it. A second `final` of a side writes nothing (`addReport`).
   * "refused" for a run ended or marked meanwhile, or an errand that no longer runs it; "empty" for a text with nothing visible.
   */
  /**
   * Report write inside an already-locked transaction (S → both Agents → errand locked; shared by `postReport` and `postExternal`).
   */
  async postReportIn(
    t: Tx,
    run: RunTicket,
    r: { status: string; interrupted: string | null; errand_id: string | null; errand_report: ReportKind | null },
    e: ErrandRow | null,
    text: string,
    checked?: string,
  ): Promise<{ errandId: string; late: boolean } | { refused: ErrandNext } | { page: true } | null> {
    if (r.status !== "running" || r.interrupted !== null || r.errand_id === null || r.errand_report === null) return null;
    const { config } = this.deps;
    if (!e || e.conversationId !== run.conversationId) return null;
    const side = run.agentId === e.initiatorId ? "initiator" : run.agentId === e.targetId ? "target" : null;
    // Milestone 2 (R1, R5; D12): X's final runs on an ended errand too (admitted at the endpoint the ending froze); across owners, Y's
    // final (`done`/`ended`) and late (`done` only) go by obligation too.
    const byObligation =
      (r.errand_report === "final" || r.errand_report === "late") &&
      (side === "initiator" || (side === "target" && e.ownerId !== e.targetOwnerId));
    const runs =
      side === "target"
        ? r.errand_report === "interim"
          ? e.state === "open" && e.targetConsults > 0
          : byObligation && ((r.errand_report === "final" && (e.state === "done" || e.state === "ended")) || (r.errand_report === "late" && e.state === "done"))
        : r.errand_report === "interim"
          ? e.state === "open"
          : e.state === "open" || e.state === "done" || (byObligation && r.errand_report === "final" && e.state === "ended");
    if (side === null || !runs) return null;
    if (side === "target" && r.errand_report === "interim" && e.ownerId !== e.targetOwnerId) {
      // B can read the thread. That alone cannot vouch for a fresh paraphrase by Y. Hold the exact question to
      // A's guard again under the post's locks and never use a judgement made before the protected set changed.
      await lockMemoryOf(t, e);
      const guard = await guardState(t, e.id);
      if (checked !== basisHash(guard) || guardHit(reportAsShown(text), guard.items)) return null;
    }
    // Fix round 3, ruling 1: what Y's answer re-reads at its post (conversation.ts `errandRefusal`) — both switches, and `reach` for the
    // pair through the errand (X's own row with Y) — under the same locks, before the row is written. Either gone: no report; the run is
    // marked `access_ended` and the errand gets the one outcome of an access ending — a live one ends (`unavailable (switch)` or
    // `declined`) here; a `done` one stops listening and, for X's final, closes on A's screen with the done line at the run's end
    // (errands/engine.ts `runEnded`). A report written and delivered before is history and stays.
    // (The integrated fix round, F: a person errand's final for A asks no way to P — `personFinal`.)
    const access =
      !config.errands.enabled || !config.social.enabled || crossSwitchOff(config, e, side, "report")
        ? "switch"
        : !personFinal(e, side, "report", r.errand_report) && (await errandReach(t, e, config)) !== "ok"
          ? "reach"
          : null;
    if (access !== null) {
      await t.query("update agent_runs set interrupted = coalesce(interrupted, 'access_ended') where id = $1", [run.id]);
      const ended =
        e.state === "done" || e.state === "ended" ? null : access === "switch" ? await endErrand(t, e.id, "unavailable", { cause: "switch" }) : await endWayClosed(t, e);
      this.deps.log.info({ metric: "errand_access_ended", at: "report", why: access }, "errand report: refused at its post; nothing written");
      return { refused: { errandId: e.id, ended } };
    }
    // Milestone 2 (R1, R5; D12): a page that is not its report's last (its endpoint short of what the run covers, `reportPlan`) writes no
    // report: its text is the running summary, kept on the run (`errand_basis`) for the obligation's next page, queued at this run's end
    // (engine.ts `reportEnded`). Only the last page's text is the report.
    if (byObligation) {
      const page = await t.query("update agent_runs set errand_basis = $2 where id = $1 and errand_thread_seq < covers_seq returning id", [run.id, text]);
      if ((page.rowCount ?? 0) > 0) return { page: true };
    }
    // One life (§3; ⚠ a report lost or told twice): a PERSON card's report records what ITS OWN run read — the endpoint that run's
    // plan stored on its row (`errand_thread_seq`) — never `addReport`'s guess of the run by its start time. And an interim is FRESH
    // (R2-7): a tagged message of P's that came after the run was queued (`covers_seq`: nothing later is in its input) → nothing is
    // written, the run marked `notes_changed` and the interim owed again (taken at this run's end) — once: when the interim run before
    // this one ended so, this one is written as it is (its endpoint is truthful; the newer words are still news).
    let own: { uptoSeq: number } | null = null;
    if (isPerson(e) && side === "initiator") {
      const mine = await t.query<{ endpoint: string | null; covers: string }>("select errand_thread_seq::text as endpoint, covers_seq::text as covers from agent_runs where id = $1", [run.id]);
      if (mine.rows[0]?.endpoint != null) own = { uptoSeq: Number(mine.rows[0].endpoint) };
      if (r.errand_report === "interim") {
        const newer = await t.query(
          "select 1 from messages m where m.conversation_id = $1 and m.errand_reply_of = $2 and m.sender_id = $3 and m.seq > $4::bigint limit 1",
          [run.conversationId, e.id, e.targetId, mine.rows[0]?.covers ?? "0"],
        );
        const before = await t.query<{ error: string | null }>(
          `select error from agent_runs where errand_id = $1 and errand_step = 'report' and errand_report = 'interim' and id <> $2
              and status not in ('queued', 'running') order by created_at desc, id desc limit 1`,
          [e.id, run.id],
        );
        if ((newer.rowCount ?? 0) > 0 && before.rows[0]?.error !== "notes_changed") {
          await t.query("update agent_runs set interrupted = coalesce(interrupted, 'notes_changed') where id = $1", [run.id]);
          await owe(t, e.id, "initiator", "interim", { keep: true, ...queueClamp(config.errands.turnsPerSide, config.errands.lifetimeHours) });
          return null;
        }
      }
    }
    const added = await addReport(t, { errandId: e.id, side, kind: r.errand_report, text, ...(own ?? {}) });
    // I3 step 4 (step 3's review #5; deliver.ts `bumpCard`'s rule: every writer of what a card shows raises its version in its own
    // transaction): a FINAL written changes its side's card — the summary no longer `running`, B's `endReport` — so a copy read during
    // the owner's paid retry can never replace the finished card.
    if (byObligation && added !== null && r.errand_report === "final") await bumpCard(t, e.id);
    // R1S (migration 084's trigger: a report obligation ends only by its report or a told refusal): once reports go by obligation a ticket
    // never takes its row (store.ts `takeOwed`). R2 fix round 2, F1: the post does NOT discharge it — the report reaches its owner through
    // the outbox, and a pending outbox row is no evidence that they were told. The post NAMES its report on the obligation (`report_id`:
    // this one, with its delivery to its owner, whose endpoint reaches the obligation's — checked by the trigger), which binds the
    // obligation to that outbox row: no run takes it again (`takeOwed`), nothing refuses it. The row is DISCHARGED (R2S: never deleted —
    // its `report_message_id` set to the stored message, which carries the obligation's delivery key) — and a late one's later words are
    // derived (`deriveLate`) — in the transaction that stores the report's message in its owner's own conversation (deliver.ts
    // `storeDelivery`), and by nothing earlier.
    if (byObligation && added !== null) {
      // (The report's outbox row records the obligation it was written for — its delivery key, `owed_key` (R2S): the outbox stores its
      // message with that key as its `client_txn` and discharges that obligation by it, and only a delivery so written makes a statement
      // more there.)
      await t.query(
        `with p as (select id, upto_seq from errand_reports where errand_id = $1 and side = $4 and n = $3),
              o as (update errand_owed o set report_id = p.id from p
                     where o.errand_id = $1 and o.side = $4 and o.kind = $2 and o.upto_seq is not null and o.refused_at is null and o.report_id is null
                       and o.upto_seq <= p.upto_seq
                    returning o.report_id, errand_owed_key(o.errand_id, o.side, o.kind, o.upto_seq) as key)
         update errand_deliveries d set owed_key = o.key from o where d.report_id = o.report_id and d.kind = 'report' and d.message_id is null`,
        [e.id, r.errand_report, added.n, side],
      );
    }
    // Fix round 1, finding 8: an ENDED errand's final closes with its ending's line, delivered as it ended — the `done` line the store's
    // `addReport` queues with every final of X's is for a settled thread, and is taken back here, in its own transaction, before anyone
    // could be given it. (A need for the frozen store: an option to `addReport`.)
    if (added !== null && side === "initiator" && e.state === "ended") {
      await t.query("delete from errand_deliveries where errand_id = $1 and owner_id = $2 and kind = 'line' and code = 'done'", [e.id, e.ownerId]);
    }
    // A final may have been written for an ending that already supplied its closing line.
    if (added !== null && byObligation && side === "initiator" && r.errand_report === "final" && e.state === "done" && closingLine(e) !== "done") {
      // The cause's line may be there already AT THE SAME NUMBER (a final refused while X was paused told A with it; X resumed and the summary was asked
      // for again): then the `done` line just queued is simply taken back — renaming it would meet that line's key and roll the final
      // back (R4 review 2).
      await t.query(
        `delete from errand_deliveries d
          where d.errand_id = $1 and d.owner_id = $2 and kind = 'line' and d.code = 'done' and d.message_id is null
            and exists (select 1 from errand_deliveries x
                         where x.errand_id = $1 and x.owner_id = $2 and x.kind = 'line' and x.code = $3 and x.n = d.n)`,
        [e.id, e.ownerId, closingLine(e)],
      );
      await t.query(
        "update errand_deliveries set code = $3 where errand_id = $1 and owner_id = $2 and kind = 'line' and code = 'done' and message_id is null",
        [e.id, e.ownerId, closingLine(e)],
      );
    }
    // Milestone 2 (R5, D12, §4): Y's final on a SETTLED thread (`done`) closes on B's screen with B's cause line (`closingLine(e, "target")`:
    // `done_b`, `provisional_b`, `fuse_turns`, or `fuse_hours`). Never on `ended`, never on `late`.
    if (added !== null && byObligation && side === "target" && r.errand_report === "final" && e.state === "done") {
      await addDelivery(t, { errandId: e.id, ownerId: e.targetOwnerId, agentId: e.targetId, kind: "line", code: closingLine(e, "target") });
    }
    return { errandId: e.id, late: added !== null && r.errand_report === "late" };
  },

  /**
   * Y's question to B (an interim report of the target's, across owners), held to A's guard BEFORE its post: the judge is asked outside any
   * transaction, as for X's post, and what it was asked against is returned for `postReportIn` to compare under the post's locks
   * (`checked`). "refused": the question reveals what A keeps private. Nothing to hold (any other report): no `checked` — and a question
   * that comes to `postReportIn` without one is refused there. The one check for both posts: an in-site run's (`postReport`) and an
   * external one's (`postExternal`).
   */
  async checkedQuestion(run: RunTicket, errandId: string | null | undefined, text: string): Promise<{ checked?: string } | "refused"> {
    if (!errandId) return {};
    const e = await readErrand(this.deps.db, errandId);
    if (e?.targetId !== run.agentId || e.ownerId === e.targetOwnerId || e.state !== "open" || e.targetConsults === 0) return {};
    // (Review BLOCK 2: transform first, then guard, then deliver unchanged) What B will be given of it — the stored text as the outbox delivers
    // it (`reportAsShown`, deliver.ts) — is what the guard and the judge are shown, and `postReportIn` holds the same to the guard again: never
    // the words before their addresses and calls were taken out. Nothing visible left of it: nothing to ask.
    const shown = reportAsShown(text);
    if (!hasVisibleText(shown)) return "refused";
    const guard = await guardState(this.deps.db, errandId);
    if (guardHit(shown, guard.items)) return "refused";
    const judged = await reveals({ db: this.deps.db, config: this.deps.config, judge: this.deps.judge ?? null, log: this.deps.log }, e, shown, guard.revision, { items: guard.items });
    return judged.verdict === "clean" ? { checked: basisHash(guard) } : "refused";
  },

  /**
   * (Review BLOCK 3) An external run's question is judged ONCE in this process (`checkedQuestion`): a result the connector sends again on a
   * new socket while — or after — the first was being judged takes that judgement (a replay is the same text; another text for the same run
   * is refused unjudged), so the asking owner's allowance is never reserved twice for one question. Forgotten when the post that used it
   * ended the run (`postExternal`); a memory bound keeps the newest `JUDGED_KEPT`.
   */
  questionOnce(run: RunTicket, errandId: string | null | undefined, text: string): Promise<{ checked?: string } | "refused"> {
    const prior = this.judgedQuestions.get(run.id);
    if (prior !== undefined) return prior.text === text ? prior.held : Promise.resolve("refused");
    const held = this.checkedQuestion(run, errandId, text);
    this.judgedQuestions.set(run.id, { text, held });
    if (this.judgedQuestions.size > JUDGED_KEPT) this.judgedQuestions.delete(this.judgedQuestions.keys().next().value!);
    return held;
  },

  async postReport(run: RunTicket, said: Reply): Promise<"posted" | "refused" | "empty"> {
    const text = openingText(said, null);
    if (text === null) return "empty";
    // As for X's post, run the judge outside the transaction. Nothing of a refused question reaches the report
    // table, its delivery or the next own-chat request. An absent check also fails closed at postReportIn.
    const held = await this.checkedQuestion(run, this.flags.get(run.id)?.errandId, text);
    if (held === "refused") return "refused";
    const written = await this.deps.db.tx(async (t): Promise<{ errandId: string; late: boolean } | { refused: ErrandNext } | { page: true } | null> => {
      if (!(await lockConversation(t, run.conversationId))) return null;
      await lockAgentsOf(t, run.conversationId);
      const row = await t.query<{ status: string; interrupted: string | null; errand_id: string | null; errand_report: ReportKind | null }>(
        "select status, interrupted, errand_id, errand_report from agent_runs where id = $1 and agent_id = $2 and conversation_id = $3",
        [run.id, run.agentId, run.conversationId],
      );
      const r = row.rows[0];
      if (!r || r.status !== "running" || r.interrupted !== null || r.errand_id === null || r.errand_report === null) return null;
      const e = await lockErrand(t, r.errand_id);
      return this.postReportIn(t, run, r, e, text, held.checked);
    });
    if (written === null) return "refused";
    if ("page" in written) return "posted";
    if ("refused" in written) {
      await this.afterErrand(written.refused);
      return "refused";
    }
    // A late report written (B8a): counted, no more (no errand, no principal, no text).
    if (written.late) this.deps.log.info({ metric: "errand_late_report" }, "errand: a late report was written");
    await this.afterErrand({ errandId: written.errandId });
    return "posted";
  },

  /**
   * An errand's opening's post (plan B4a): no message. Its text, cleaned as a message of its own conversation would be (`openingText`),
   * goes to `acceptOpening` (lane A: the guard, `reveals`, the card). Whatever that says — held, a rewrite owed (taken at this run's own
   * end), private, ended — the run wrote what it was for ("posted"): nothing more is done for it here. "empty" for a text with nothing
   * visible.
   */
  async postOpening(run: RunTicket, said: Reply): Promise<"posted" | "empty"> {
    const text = openingText(said, this.flags.get(run.id)?.tools?.refs ?? null);
    if (text === null) return "empty";
    const errands = this.deps.errands;
    if (!errands) throw new Error("errands: not built");
    await errands.acceptOpening(run.id, text);
    return "posted";
  },

  /**
   * Milestone 2, R7 (D7): X's extension's post — no message of this port's. Its text, made as a turn's is (`turnText`: its tokens out, cut
   * at `MESSAGE_TEXT_MAX`, the run's mark out), goes to `acceptExtension` (S3's seam), which guards it against revision R outside any
   * transaction and posts it in ONE commit with the revision raised to R + 1, the card version bumped and the extension row `posted` — or
   * ends the thread (private, a switch, the fuse) or refuses it, telling whom that concerns after its commit. "posted" only when it posted;
   * otherwise "refused" (the run's end then goes by the engine: `runEnded`). "empty" for a text with nothing visible. Nothing is logged here.
   */
  async postExtension(run: RunTicket, said: Reply, flags: RunFlags): Promise<"posted" | "refused" | "empty"> {
    const { replayed: _replayed, ...written } = said;
    const refs = flags.tools?.refs ?? null;
    const placed = turnPlaced({ ...written, refs }, flags.mark ?? null);
    if (placed === null) return "empty";
    const errands = this.deps.errands;
    if (!errands) throw new Error("errands: not built");
    // (R7x, finding 9: what its text cites goes with it — `citedFields`, the writer a step's post uses: its validated `webSources` and
    // `webCites`, so a reader gets `plainLinks` too. In S no one is mentioned: no mention ranges, as `postAsAgent` there.)
    const cited = { ...citedFields(placed.text, placed.cites, refs, []), ...linkFields(placed.text, flags.given && linksOf(flags.given)) };
    return (await errands.acceptExtension(run.id, placed.text, cited)) === "posted" ? "posted" : "refused";
  },

  /** D3 (R4, carried K1): a thread finished — its counts, after commit, numbers only (`errand_thread_turns {outcome, x, y}`). */
  threadTurns(thread: ThreadTurns): void {
    this.deps.log.info({ metric: "errand_thread_turns", outcome: thread.outcome, x: thread.x, y: thread.y }, "errand thread: finished");
  },

  /**
   * Milestone 2, R2 (D6): the checks of a lifted step's text before its post's transaction, on nothing but the text the post would write
   * (`turnText`) and the items of the run's snapshot (`StepBasis`): the verbatim guard (`guardHit`), then — clean — `reveals` through the
   * site judge on A's count (`reveals`: fail closed; no judge, every eligible item a hit). The verdict goes to the post, which acts on it only
   * under its locks with the basis unchanged. Null: nothing visible to post. Counted `errand_guard {at: step}` on a guard hit; nothing of
   * the text is logged. (The web pages it stores are held to the same items by the post, which leaves out a page that hits: only X's own
   * words end the thread — agents/conversation.ts `postAsAgent`, errands/guard.ts `shownFields`.)
   */
  async stepChecks(run: RunTicket, reply: AgentReply, mark: string | null, step: StepBasis): Promise<StepPost | null> {
    const text = turnText(reply, mark);
    if (text === null) return null;
    const errandId = this.flags.get(run.id)?.errandId ?? (await this.deps.db.query<{ errand_id: string }>("select errand_id from agent_runs where id = $1", [run.id])).rows[0]!.errand_id;
    if (guardHit(text, step.items)) {
      this.deps.log.info({ metric: "errand_guard", at: "step" }, "an errand's text met the verbatim guard");
      return { basis: step.basis, revision: step.revision, text, verdict: "hit" };
    }
    const owner = (await this.deps.db.query<{ owner_id: string }>("select owner_id from errands where id = $1", [errandId])).rows[0]!.owner_id;
    const judged = await reveals({ db: this.deps.db, judge: this.deps.judge ?? null, config: this.deps.config, log: this.deps.log }, { id: errandId, ownerId: owner }, text, step.revision, {
      items: step.items,
    });
    return { basis: step.basis, revision: step.revision, text, verdict: judged.verdict };
  },
} satisfies ThisType<PortContext>;
