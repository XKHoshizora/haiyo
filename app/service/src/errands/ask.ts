import { isDeepStrictEqual } from "node:util";
import type { FastifyBaseLogger } from "fastify";
import { canReply, parseStanding, standingKind, type WithExternal } from "../agents/external/authority.ts";
import { hubControl } from "../agents/external/contracts.ts";
import { EXTERNAL_TAKES_ERRANDS } from "../agents/external/profile.ts";
import { calledLastMinute, lockAccounts, lockActiveRuns, overLaneLimit } from "../agents/runs.ts";
import { agentModelOf, lockAgents } from "../agents/store.ts";
import type { Config } from "../config.ts";
import { lockConversation, lockConversationKeys, takenBack } from "../conversations/store.ts";
import type { Db, Queryable, Tx } from "../db.ts";
import type { Choice } from "../messages/choices.ts";
import { notDesk } from "../messages/model.ts";
import { modelUsable } from "../models/resolve.ts";
import { didOpen, keyed } from "../words/lock.ts";
import type { Notifier } from "../push/notify.ts";
import { addContact } from "../social/agent-contacts.ts";
import type { SocialEvents } from "../social/events.ts";
import { orderedPair, lockPairs } from "../social/pair.ts";
import type { Judge } from "../judge/client.ts";
import { handleOf } from "../principals/store.ts";
import { remarksGiven } from "../principals/remarks.ts";
import { closedBySubject, discoverable, discoverableSql, reach } from "../social/reach.ts";
import { type AskedAgent, type AskRecord, forgetRecord, type KeyVerdict, readRecord, saidSha256, storeRecord, storeRetryChoices } from "./askback.ts";
import { intentScored, reserveContinues, reserveIntent, saysNothing, saysWhat } from "./judge.ts";
import { askerAdmissible, threadsReached } from "./limits.ts";
import { ownerMayErrand } from "./owners.ts";
import { friendRows } from "./person.ts";
import { type AskPerson, askPerson, type PersonOutcome, supplementOf } from "./to-person.ts";
import { circleOf, flagsNow } from "./recipient.ts";
import {
  answersAskBack,
  type Clarify,
  type Decision,
  decide,
  eligibility,
  fold,
  judged,
  JUDGED_MAX,
  keyId,
  keysOf,
  namedByStoredKeys,
  onlyNames,
  othersOf,
  read,
  type Reading,
  type RowKeys,
  type Selection,
  SEPARATOR,
  SHOWN_MAX,
  strength,
  unreadableNamed,
  type Verdict,
} from "./resolve.ts";
import type { AfterCommit, AskTool } from "./seams.ts";
import { lockContacts, lockForPost, queueClamp } from "./basis.ts";
import { bumpCard, storeAskNames } from "./deliver.ts";
import { errandReach } from "./ground.ts";
import { continuationOf, latestReportOf, newestOfPair, stageExtension, type Bound } from "./extension.ts";
import { addDelivery, lockErrand, owe, readErrand, takeOwed } from "./store.ts";
import type { StoredOutcome, ToolState } from "./types.ts";

/**
 * Errands (托办), lane A: an owner's ask (docs/design/2026-11-28-errands-plan.md, A3, A4; "The opening run in A's own conversation"). The
 * ask writes one errand `drafting` with its opening owed, and nothing else anywhere: no conversation S, no membership, no row for X on Y and
 * no run exist until the opening's post (lane A's A9). Nothing here logs a word of anyone's text: counters only.
 */

export interface AskDeps {
  db: Db;
  config: Pick<
    Config,
    "errands" | "social" | "others" | "siteModels" | "siteTimezone" | "agentRunsPerMinute" | "agentOthersRunsPerMinute" | "agentCallerRunsPerMinute"
  >;
  log: Pick<FastifyBaseLogger, "info" | "error">;
  /** Called after an ask that started an errand has committed: the notes pass (A6a), which takes its lease first. */
  started?: (errandId: string) => void;
  /**
   * One life (review #3): after an ask that closed A's person card due to close (to-person.ts `askPerson`, R-open under its locks) has
   * committed: the close's ended runs and queued final, and its outbox (the line, the cards) — the errands service's `afterCommit`.
   */
  afterCommit?: AfterCommit;
  /** After an ask that made a request to B has committed: B's phone is told someone waits (as the add route does; never waited for). */
  push?: Pick<Notifier, "requestWaiting">;
  /** After an ask that made a request to B has committed: A and B refetch their lists. */
  social?: Pick<SocialEvents, "emit">;
  /**
   * External Agents, slice A (docs/design/2026-12-08-external-errands-and-agent-talk.md): whether an external Agent takes an incoming
   * errand. Tests may override the gate in profile.ts (`EXTERNAL_TAKES_ERRANDS`, open
   * since 2026-12-10), which only the controller flips.
   */
  externalTakesErrands?: boolean;
  /**
   * Milestone 2 (S3 fix round 1, #1; D9, R10, §4): the continuation judgement — whether A's unnamed turn `said` answers the report `report`
   * (as delivered to A) X brought from its open thread (F1: or any report delivered to the speaking owner by its Agent, of either side,
   * open or ended). Its one call is reserved by the caller first (`reserveContinues`, bucket `continues`; `reserved`). `createErrands`
   * passes J2's (judge.ts `continues`, closed while `ERRANDS.continuesAt` is null). Absent: no unnamed turn is taken as an extension —
   * `unavailable`, never a binding on structure alone.
   */
  continues?: ContinuationJudge;
  /** Tests may override the recipient handler. */
  askPerson?: AskPerson;
}

/** S3 fix round 1, #1: the continuation judgement's shape (J2: judge.ts `continues`; service.ts wires it). Fails closed: `unavailable`. */
export type ContinuationJudge = (ownerId: string, state: { said: string; report: string }, o: { reserved: true }) => Promise<"yes" | "no" | "unavailable">;

/** One ask, as the tool resolved it: who asks (A, through X), whom (Y), from which instruction (the asking run's calls in A's own conversation). */
export interface Ask {
  ownerId: string;
  agentId: string;
  targetId: string;
  ownConversationId: string;
  runId: string;
  /** The instruction's key: the highest of the asking run's call seqs, and all of them. */
  maxSeq: number;
  callSeqs: readonly number[];
  /**
   * How Y was selected (resolver v4, A7.8): eligibility and strength are decided from it again, with Y's relationship read in this
   * transaction (R-k). Absent (a caller that resolved nothing, tests of the transaction alone): `strong` as given.
   */
  selection?: Pick<Selection, "by" | "unique" | "co" | "untainted" | "confirmed">;
  strong?: boolean;
  /**
   * R-k, whole: the decision made again, IN this transaction, from the rows as they are then (the same typed text, the same verdicts per
   * key, the same stored ask-back): uniqueness, relationship, eligibility and strength all re-read. When it no longer selects `targetId`
   * (a twin appeared while the judge was asked, a relationship went, the Agent is gone), nothing is written and the decision is answered
   * (`redecided`) for the caller to act on. Supersedes `selection`.
   */
  redecide?: (t: Tx) => Promise<Decision>;
  /** What the instruction stores beside its row (askback.ts), written with it. */
  record?: AskRecord;
  /**
   * Milestone 2 (S3, D9): an UNNAMED turn bound to X's open thread `errandId` by the report it answers (extension.ts `continuationOf`):
   * it may only extend that thread — never start one. That thread no longer X's own open one with Y → `not_named`, nothing written.
   */
  continuation?: { errandId: string; reportId: string };
  /**
   * F1: an UNNAMED turn answering a report of an ENDED thread `errandId` (either side; extension.ts `continuationOf`, judged `continues`):
   * a NEW errand to that thread's other Agent (`targetId`), the recipient selected by the binding — no name read, no `intent`, no
   * eligibility re-decided (the pair has history: first contact never applies). Everything else of an ask as it is. Under the locks: the
   * thread no longer the newest of the pair (`newestOfPair`), or the asking Agent's own open thread with the target there → `unavailable`
   * (not stored: a retry binds again from the rows as they are). `messageId`: the report's message, kept in the instruction's record
   * (`AskRecord.answers`) for the opening's input.
   * Fix round 1: the allowlist (`onlyOwners`) read for both owners under the locks (item 4: the speaker not listed → `not_named`, the other
   * side's owner not listed → `whose` `not_eligible`, what a named ask to a not-eligible Agent gets); `grounded` (item 7): the thread
   * answered is the other Agent's errand to this one, its report delivered to this side — the target's policy asking for approval
   * (`no_access`) does not hold the answer (no request is made, no row written; ground.ts `errandReach` passes it at the post).
   */
  answering?: { errandId: string; messageId: string; grounded: boolean };
}

/**
 * `reason`: why a selection was refused here (R-k's re-read): not eligible now, or a first contact now (R-a). `redecided`: the decision
 * made again in the transaction no longer selects the target (`Ask.redecide`); nothing was written.
 */
export type AskOutcome = { state: ToolState; errandId?: string; reason?: "not_eligible" | "first_contact"; redecided?: Decision };

/**
 * The lock of one instruction (A's own conversation, its highest call seq), for the rest of transaction `t`: every writer of its stored
 * outcome takes it (`askForAgent`, the tool's `keep`), so its outcome is decided once. Nothing else takes it.
 */
export async function lockInstruction(t: Tx, ownConversationId: string, maxSeq: number): Promise<void> {
  await t.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`errand-instruction:${ownConversationId}:${maxSeq}`]);
}

interface AgentFacts {
  id: string;
  owner_id: string;
  /** `agents.producer` (agents/external/kind.ts): `external` — its owner's own product writes its turns. */
  producer: string;
  paused: boolean;
  deleted: boolean;
  model_source: "site" | "provider" | null;
  site_model_id: string | null;
  provider_id: string | null;
  provider_model: string | null;
}

// Another copy can win with a different recipient. Only the stored instruction says whether a name may be given.
type AgentDecision = AskOutcome & { stored?: StoredRow };

/**
 * The ask's one transaction (the tool runs it with no other transaction open; A's own conversation's row is NOT locked for itself, L1). In
 * the lock order: the pair locks of (A, B) and (X, Y) → A's own conversation `for share` (what is asked here is made from a message there;
 * taken first, conversations/store.ts `lockConversationKeys`) → S's row when the pair has one → both Agents' rows, in one statement → accounts.
 * Before it, one statement: an unknown id, a deleted Agent and another owner's Agent hidden from A or X → `not_named`, with no lock (I-5).
 *  0. an instruction stored already for (A's own conversation, `maxSeq`) → its outcome, nothing written (two copies of one ask);
 *  1. X deleted or paused → throws; Y gone (no Agent, deleted), or another owner's Y not discoverable to A and to X → `not_named`;
 *  2. another owner's Y (A5): `crossOwner` off → `not_named`; `reach(X, Y, 'social')`: `gone` → `not_named`, `blocked` / `barred` →
 *     `declined` when A's side closed it (`closedBySubject`: A's block or stop), else `unavailable` — what step 3 answers, not stored
 *     (integration part 4, item 2); A's daily numbers reached (`threadsReached`: threads that reached `open` today, `threadsPerDay` in all
 *     (50 by default) or `threadsPerTargetOwnerDay` toward B's Agents (20)) → `limit`; `ok` goes on; `no_access` → what B's policy gives X now (`policyGives`): let in → goes on, no row written (the
 *     post writes it, A9); a request → made here, `needs_approval` (after commit B is pushed when this ask made it, and A and B refetch); a
 *     cooldown (B's decline) → `unavailable` as above;
 *  3. Y paused, with no model, or its model not there to call → `unavailable`;
 *  4. the accounts of A and B in id order; another owner's Y: A's daily numbers read again under A's account row, drafts counted as
 *     promised (`limit`; ruling h: the day's last unit is promised once); the same owner: A's own minute (`overLaneLimit`); else A's calls a minute on others' Agents →
 *     `too_often`;
 *  5. a live thread on the pair, either direction → `busy` (A14, M2, makes X's own open one an extension) — unless every live one is
 *     another owner's not yet posted (`drafting`, `holding`): then `unavailable`, what step 3 answers (fix round 4, A7);
 *  6. the errand `drafting`, `strong` as resolved, no S, the opening owed (an `errand_owed` row, 084), its four names as they are now
 *     (deliver.ts `storeAskNames`); the instruction `started` at revision 0; A's card into the outbox.
 * After commit, `started` → `deps.started(errandId)` (the notes pass). Only step 6 writes, and step 2's request with its instruction
 * (`needs_approval`, stored in the same transaction: finding 11 of the block 2 review).
 *
 * X's own open thread with Y,
 * read after step 1, is CONTINUED — steps 2 and 4 read no daily number of threads for it (an extension is no new thread, O1); its row is
 * locked after both Agents and before the accounts; and instead of step 5 its extension is staged at R + 1 (extension.ts
 * `stageExtension`: one not yet posted → `unavailable`), bound to `ask.continuation`'s report or else to the thread's latest delivered one
 * (`latestReportOf`), its instruction stored `extended` at R + 1 → `extended`, and after commit `deps.started` (the extension's pass). Step
 * 5's `busy` is then only for a live thread that is not X's own open one (Y's toward X, or X's own before its post). An unnamed turn
 * (`ask.continuation`) extends its bound thread or nothing: `not_named` otherwise.
 *
 * F1: an unnamed turn answering an ENDED thread's report (`ask.answering`) is a new ask of that thread's other Agent, steps 0–6 as above
 * (no eligibility re-decided: the pair has history), with one more statement after step 1: that thread no longer the newest of the pair,
 * or the asking Agent's own open thread with the target there → `unavailable`, nothing written.
 */
export async function askForAgent(deps: AskDeps, ask: Ask): Promise<AgentDecision> {
  const { config } = deps;
  // ONE statement, before any lock, for an unknown id, a deleted Agent and another owner's Agent hidden from A or X alike (fix round 1, I-5):
  // the same state and the same work — a hidden target never waits on the pair's locks an unknown one cannot take. (Checked again under
  // the locks below, for a change since.)
  const socialOn = config.social.enabled ? "true" : "false";
  const found = await deps.db.query<{ owner_id: string; visible: boolean }>(
    `select p.owner_id,
            (p.owner_id = $2 or (${discoverableSql({ agent: "p.id", viewer: "$2::uuid", socialOn })} and ${discoverableSql({ agent: "p.id", viewer: "$3::uuid", socialOn })})) as visible
       from principals p join agents ag on ag.principal_id = p.id and ag.deleted_at is null
      where p.id = $1 and p.kind = 'agent'`,
    [ask.targetId, ask.ownerId, ask.agentId],
  );
  const target = found.rows[0];
  if (target === undefined || !target.visible) return { state: "not_named" };
  const targetOwner = target.owner_id;
  const cross = targetOwner !== ask.ownerId;
  /** Step 2 made a request to B in this transaction (told after commit). */
  let requestMade = false as boolean;
  /** This transaction started the errand (a copy that found it stored did not: only the first starts the notes pass). */
  let created = false as boolean;
  /** This transaction staged an extension (S3): its notes pass starts after commit, as a new errand's does. */
  let extended = false as boolean;
  /** The strength decided in the transaction (R-k). */
  let strong = ask.strong ?? false;
  const out = await deps.db.tx(async (t): Promise<AgentDecision> => {
    const got = await inTx(t);
    // `needs_approval` is stored IN THIS transaction (finding 11): the request made to B (step 2's one write) and the instruction's
    // outcome commit together, so no crash between them can leave an instruction that a retry, once B approved, would start an errand
    // from without A asking again. (`started` is stored with its errand below; the other refusals write nothing here and are stored by the
    // tool, `keep`; a stored outcome found again changes nothing.)
    if (got.state === "needs_approval") {
      const row = await t.query<{ id: string }>(
        `insert into errand_instructions (own_conversation_id, max_seq, call_seqs, ask_run_id, outcome, matched_id)
         values ($1, $2, $3::bigint[], $4, $5, $6) on conflict (own_conversation_id, max_seq) do nothing returning id`,
        [ask.ownConversationId, ask.maxSeq, ask.callSeqs, ask.runId, got.state, ask.targetId],
      );
      if (row.rows[0] && ask.record) await storeRecord(t, row.rows[0].id, { ...ask.record, strong });
    }
    return got;
  });
  async function inTx(t: Tx): Promise<AgentDecision> {
    requestMade = false;
    created = false;
    extended = false;
    // Every writer of this instruction's outcome, one after the other (fix round 1, I-3): a copy that stores a refusal (`keep`) cannot
    // commit between this transaction's lookup of a stored outcome and its insert. Taken first: only copies of this instruction take it.
    await lockInstruction(t, ask.ownConversationId, ask.maxSeq);
    await lockPairs(t, [
      [ask.ownerId, targetOwner],
      [ask.agentId, ask.targetId],
    ]);
    // The message this is asked in is in A's own conversation: that row is held from HERE, before any Agent's row (fix round 1, I-1), so
    // a recall is wholly before this or wholly after. A pause or delete of X holds that conversation and then
    // asks for X's row (agents/store.ts `lockAgent`); taken after X's row, the two would wait on each other.
    await lockConversationKeys(t, [ask.ownConversationId]);
    // Recalled while it was being understood: nothing is asked of anyone (a recall that comes later withdraws it: opening.ts `withdrawRecalled`).
    if (await takenBack(t, ask.ownConversationId, ask.callSeqs)) return { state: "unavailable" };
    const [lo, hi] = orderedPair(ask.agentId, ask.targetId);
    const social = await t.query<{ conversation_id: string }>("select conversation_id from social_pairs where a_id = $1 and b_id = $2", [lo, hi]);
    if (social.rows[0]) await lockConversation(t, social.rows[0].conversation_id);
    await lockAgents(t, [ask.agentId, ask.targetId]);

    const stored = await t.query<StoredRow & { errand_id: string | null }>(
      "select id, outcome, matched_id, errand_id from errand_instructions where own_conversation_id = $1 and max_seq = $2",
      [ask.ownConversationId, ask.maxSeq],
    );
    if (stored.rows[0]) return { stored: stored.rows[0], state: stored.rows[0].outcome, ...(stored.rows[0].errand_id ? { errandId: stored.rows[0].errand_id } : {}) };

    const facts = await t.query<AgentFacts>(
      `select a.principal_id as id, p.owner_id, a.producer, a.paused, a.deleted_at is not null as deleted, a.model_source, a.site_model_id, a.provider_id, a.provider_model
         from agents a join principals p on p.id = a.principal_id where a.principal_id = any($1::uuid[])`,
      [[ask.agentId, ask.targetId]],
    );
    const x = facts.rows.find((r) => r.id === ask.agentId);
    const y = facts.rows.find((r) => r.id === ask.targetId);
    if (!x || x.deleted || x.paused || x.owner_id !== ask.ownerId) throw new Error("errands: the asking Agent cannot ask now");
    if (!y || y.deleted) return { state: "not_named" };
    if (cross && !((await discoverable(t, y.id, ask.ownerId, config)) && (await discoverable(t, y.id, x.id, config)))) return { state: "not_named" };
    // A new instruction can extend X's own open thread with Y.
    const continuing = ((
          await t.query<{ id: string }>("select id from errands where initiator_id = $1 and target_id = $2 and owner_id = $3 and state = 'open'", [
            x.id,
            y.id,
            ask.ownerId,
          ])
        ).rows[0]?.id ?? null);
    // External Agents, slice B (docs/design/2026-12-08-external-errands-and-agent-talk.md D6: one round): A's further words to an open
    // thread of an EXTERNAL X would be an extension — a turn of X's answering inside the thread, which an external Agent does not take
    // (the multi-round step is slice C). Answered `busy`, which is what is so — X and Y are still at the last one —: nothing staged, not
    // stored; once the thread has settled (after the other side's one answer) the same words start a new errand. (It was `unavailable`, by
    // whose note X told its owner that Y could not be reached, under a card saying Y had been.)
    if (continuing !== null && x.producer === "external") return { state: "busy" };
    // An unnamed turn bound to a thread extends that thread or nothing: never a new errand from words that named nobody.
    if (ask.continuation !== undefined && continuing !== ask.continuation.errandId) return { state: "not_named" };
    // F1: an answer to an ended thread's report starts a new errand only while that thread is still the newest of the pair, and never
    // extends an open thread that appeared since (the binding is read again by a retry).
    if (ask.answering !== undefined && (continuing !== null || !(await newestOfPair(t, ask.answering.errandId)))) return { state: "unavailable" };
    // Fix round 1, item 4: the allowlist for both owners, under the locks, as a named ask's eligibility reads it (resolve.ts `eligibility`).
    if (ask.answering !== undefined && !ownerMayErrand(config.errands.onlyOwners, ask.ownerId)) return { state: "not_named" };
    if (ask.answering !== undefined && !ownerMayErrand(config.errands.onlyOwners, targetOwner)) return { state: "whose", reason: "not_eligible" };

    // R-k: Y's relationship with A and X read again HERE, under the pair locks, and the selection's eligibility and strength decided from it
    // (resolve.ts `eligibility`, `strength`): a friendship, a live row or history gone since the decision refuses (whose), or asks first
    // (first contact, R-a); a STRONG it no longer earns is WEAK.
    if (ask.redecide) {
      const d = await ask.redecide(t);
      if (d.outcome !== "selected" || d.selection.id !== y.id) return { state: "unavailable", redecided: d };
      strong = d.strong;
    } else if (ask.selection) {
      const flags = await flagsNow(t, config, { ownerId: ask.ownerId, agentId: ask.agentId, targetId: y.id });
      if (flags === null) return { state: "not_named" };
      const e = eligibility(flags, ask.selection);
      if (e !== "ok") return { state: "whose", reason: e };
      strong = strength(flags, ask.selection);
    }

    if (cross) {
      if (!config.errands.crossOwner) return { state: "not_named" };
      const r = await reach(t, x.id, y.id, "social", config);
      if (r === "gone") return { state: "not_named" };
      // Integration part 4, item 2 (as part 3 made the stored endings, store.ts `endClosed`): the way closed is `declined` only when the
      // asking side closed it itself (social/reach.ts `closedBySubject`: A's block or stop); the other side's block, stop, ended row or
      // decline answers exactly what an Agent that cannot be reached answers — `unavailable` (step 3's, not stored) — so A never learns
      // from the ask what B's settings are.
      const closed = async (): Promise<AskOutcome> => ((await closedBySubject(t, x.id, y.id)) ? { state: "declined" } : { state: "unavailable" });
      if (r === "blocked" || r === "barred") return closed();
      if (continuing === null && (await threadsReached(t, config, ask.ownerId, targetOwner, new Date()))) return { state: "limit" };
      // Fix round 1, item 7: an answer to the other Agent's errand delivered to this side goes on without asking the target's owner.
      if (r === "no_access" && ask.answering?.grounded !== true) {
        const given = await policyGives(t, config, x.id, y.id);
        if (given === "not_named") return { state: given };
        if (given === "declined") return closed();
        if (given !== "let_in") {
          requestMade = given.created;
          return { state: "needs_approval" };
        }
      }
    }

    if (y.paused) return { state: "unavailable" };
    // External Agents, E1 (design P9, §4.5): an external target (its standing, read where the external seam is given) is asked while it can
    // reply (`canReply`: bound), never by a model — and only in a form that takes incoming errands: `owner_only` answers its owner alone, and
    // another owner's errand runs only under a standing its own (`standingKind`: `key`, `hosted`). All of it behind the gate profile.ts
    // `EXTERNAL_TAKES_ERRANDS` (key billing D9; open since 2026-12-10, the owner's decision after E-ERR R1–R5): closed, no external Agent
    // takes an incoming errand at all. Anything else is an Agent that cannot be asked: `unavailable` (step 3's, not stored), the line every
    // such Agent gets.
    const seam = (config as WithExternal).external;
    const ext = seam === undefined ? null : parseStanding((await t.query<{ s: unknown }>(`select (${seam.standingSql("$1::uuid")}) as s`, [y.id])).rows[0]?.s);
    if (ext !== null) {
      if (!canReply({ model: null, external: ext }) || ext.form === "owner_only" || !(deps.externalTakesErrands ?? EXTERNAL_TAKES_ERRANDS) || (standingKind(ext) === null && cross)) {
        return { state: "unavailable" };
      }
      // Slice A, A3 (the errands page D4): its computer not online NOW (the hub's memory: per process, exact on one instance) — no thread
      // is started that could only lapse; the asking Agent is told as for any Agent that cannot be asked. No hub: nothing is online.
      if (!(hubControl()?.online(y.id) ?? false)) return { state: "unavailable" };
    } else {
      const model = agentModelOf(y);
      if (model === null || !(await modelUsable(t, config, { ownerId: y.owner_id, model }))) return { state: "unavailable" };
    }

    // The thread extended, locked here (S3): after both Agents' rows, before the accounts — the errand-then-account order a run's admission
    // holds (agents/port-impl.ts `begin`).
    const thread = continuing === null ? null : await lockErrand(t, continuing);
    await lockAccounts(t, [ask.ownerId, targetOwner]);
    // A's daily numbers again, now under A's account row (every ask of A's takes it before its draft; ruling h): two asks on different
    // pairs cannot both take the day's last unit (the draft this transaction writes counts as promised for the next).
    if (cross && continuing === null && (await threadsReached(t, config, ask.ownerId, targetOwner, new Date()))) return { state: "limit" };
    // Check B's budget for a new thread under both account locks.
    if (cross && thread?.state !== "open" && (await askerAdmissible(t, config, { ownerId: ask.ownerId, targetOwnerId: targetOwner }, new Date(), {})) !== "ok") {
      return { state: "limit" };
    }
    if (cross ?(await calledLastMinute(t, ask.ownerId)) >= config.agentCallerRunsPerMinute : await overLaneLimit(t, ask.ownerId, "own", config)) {
      return { state: "too_often" };
    }

    // Milestone 2 (S3, D9): the extension of X's own open thread — `busy` is only for a live thread that is not it (below). Its row staged
    // at R + 1 WITH the ask, bound to the report the turn answers (an unnamed turn's, `continuation`) or else to the latest report the
    // thread delivered to A; the instruction stored at R + 1 beside it (staged until the post raises the revision, D7). One not yet posted
    // → `unavailable`: said so, not stored, tried again by 重试.
    if (thread !== null && thread.state === "open") {
      const reportId = ask.continuation !== undefined ? ask.continuation.reportId : await latestReportOf(t, thread.id);
      if ((await stageExtension(t, thread, { callSeqs: ask.callSeqs, reportId })) === "pending") return { state: "unavailable" };
      const row = await t.query<{ id: string }>(
        `insert into errand_instructions (own_conversation_id, max_seq, call_seqs, ask_run_id, outcome, errand_id, revision, matched_id)
         values ($1, $2, $3::bigint[], $4, 'extended', $5, $6, $7) returning id`,
        [ask.ownConversationId, ask.maxSeq, ask.callSeqs, ask.runId, thread.id, thread.revision + 1, y.id],
      );
      if (ask.record) await storeRecord(t, row.rows[0]!.id, { ...ask.record, strong });
      extended = true;
      return { state: "extended", errandId: thread.id };
    }
    if (ask.continuation !== undefined) return { state: "not_named" };

    // An open thread in this direction can continue. A conflicting one makes the pair busy.
    const live = await t.query<{ hidden: boolean }>(
          `select bool_and(state in ('drafting', 'holding') and (owner_id <> $3 or (initiator_id = $4 and target_id = $5))) as hidden from errands
            where least(initiator_id, target_id) = $1 and greatest(initiator_id, target_id) = $2 and state in ('drafting', 'holding', 'open')
           having count(*) > 0`,
          [lo, hi, ask.ownerId, x.id, y.id],
    );
    if (live.rows[0]) return { state: live.rows[0].hidden ? "unavailable" : "busy" };

    // The errand and its opening owed (084: an `errand_owed` row, was the marker `initiator_owed`), in one statement.
    const inserted = await t.query<{ id: string }>(
      `with e as (insert into errands (owner_id, initiator_id, target_id, target_owner_id, own_conversation_id, strong, state)
                  values ($1, $2, $3, $4, $5, $6, 'drafting') returning id, revision),
            owed as (insert into errand_owed (errand_id, side, kind, revision) select id, 'initiator', 'opening', revision from e)
       select id from e`,
      [ask.ownerId, x.id, y.id, targetOwner, ask.ownConversationId, strong],
    );
    const errandId = inserted.rows[0]!.id;
    // The four names as they are at the ask (fix round 4, A7): every notice delivered later and B's card use these.
    await storeAskNames(t, errandId);
    const instruction = await t.query<{ id: string }>(
      `insert into errand_instructions (own_conversation_id, max_seq, call_seqs, ask_run_id, outcome, errand_id, revision, matched_id)
       values ($1, $2, $3::bigint[], $4, 'started', $5, 0, $6) returning id`,
      [ask.ownConversationId, ask.maxSeq, ask.callSeqs, ask.runId, errandId, y.id],
    );
    if (ask.record) await storeRecord(t, instruction.rows[0]!.id, { ...ask.record, strong });
    await addDelivery(t, { errandId, ownerId: ask.ownerId, agentId: x.id, kind: "card" });
    created = true;
    return { state: "started", errandId };
  }
  if ((created || extended) && out.errandId !== undefined) deps.started?.(out.errandId);
  if (requestMade) {
    deps.push?.requestWaiting({ agentId: ask.targetId, subjectId: ask.agentId });
    deps.social?.emit([ask.ownerId, targetOwner], deps.log);
  }
  return out;
}

/**
 * What B's policy gives X on Y now, when X has no row `reach` passes (`no_access`), decided by THE add flow (`addContact`, which takes the
 * locks this transaction holds already: the pair locks, S's row, Y's row) so that the ask and the opening's post (A9) never decide it two
 * ways. Inside a savepoint: let in → everything the add wrote (the live row, S, `social_opened`) is rolled back and `let_in` answered — the
 * row is the post's to write (K4: 撤回 leaves no relationship behind); a request → kept (`created`: this call made it; false: one was
 * waiting already, nothing changed); a cooldown → `declined`, rolled back (B's decline: the ask answers it as the other side's closure,
 * `unavailable`, unless A's own block or stop also stands); anything else (`not_found`, `is_yours`) → `not_named`.
 */
async function policyGives(t: Tx, config: AskDeps["config"], x: string, y: string): Promise<"let_in" | "declined" | "not_named" | { created: boolean }> {
  await t.query("savepoint errand_policy");
  const added = await addContact(t, config, x, y);
  if ("refused" in added || added.state === "live") {
    await t.query("rollback to savepoint errand_policy");
    await t.query("release savepoint errand_policy");
    if (!("refused" in added)) return "let_in";
    return added.refused === "cooldown" ? "declined" : "not_named";
  }
  await t.query("release savepoint errand_policy");
  return { created: added.created };
}

export interface AskToolDeps extends AskDeps {
  judge: Judge | null;
  config: AskDeps["config"] & Pick<Config, "judge">;
  /** The instruction reservation's lease (tests shorten it); `RESERVATION_LEASE` by default. */
  lease?: { staleSeconds: number; renewMs: number };
}

/** The outcomes an instruction keeps (X23): everything but `unavailable`, `too_often`, `busy` and `not_now`, which a 重试 tries again. */
const STORED: ReadonlySet<ToolState> = new Set<StoredOutcome>([
  "started",
  "extended",
  "not_named",
  "ambiguous",
  "whose",
  "not_asked",
  "in_thread",
  "needs_approval",
  "declined",
  "limit",
]);
const isStored = (s: AskState): s is StoredOutcome => STORED.has(s as ToolState);

/** How long an ask-back can be answered, from the delivery of the reply that asked (R-f). */
export const ASK_BACK_MINUTES = 30;
/** R2 A: the ask-backs whose reply is read alone first (when a person is among their choices): which of several / many. */
const READ_ALONE: ReadonlySet<string> = new Set(["several", "many", "cap", "outside"]);
/** At most this many earlier turns join one instruction (A8: the chain holds at most two earlier turns; so does `unsentBefore`'s). */
const EARLIER_TURNS_MAX = 2;

/** The asking run as its row has it. */
interface AskingRun {
  conversation_id: string;
  agent_id: string;
  owner_id: string;
  caller_id: string | null;
  lane: string;
  call_seqs: string[];
  typed: string[];
  own: boolean;
  /** Its Agent is an external one: it asks Agents only (D6). */
  external: boolean;
}

/**
 * A's messages at `seqs` of conversation `conversationId`: the text of A's text messages, in order — A's typed words, nothing else (no
 * file, no quote of another message, no one else's) — and whether any of them is a message with files (design 2026-12-01 §7.2: such a
 * message is never an instruction, its caption is not read). One statement.
 */
async function typedBy(deps: AskDeps, conversationId: string, ownerId: string, seqs: readonly number[]): Promise<{ typed: string[]; files: boolean }> {
  const { rows } = await deps.db.query<{ kind: string; text: string | null }>(
    "select kind, body ->> 'text' as text from messages where conversation_id = $1 and seq = any($2::bigint[]) and sender_id = $3 and kind in ('text', 'file') order by seq",
    [conversationId, seqs, ownerId],
  );
  return { typed: rows.filter((r) => r.kind === "text").map((r) => r.text ?? ""), files: rows.some((r) => r.kind === "file") };
}

/**
 * What the tool answers: the seam's states (types.ts `ToolState`) and `with_files` (design 2026-12-01 §7.2) — the asking run's calls hold
 * the owner's messages with files and no text message: nothing is read, decided or stored (a 重试 answers it again). `with_files` belongs
 * in `ToolState` (types.ts, not this file's: the T6 report's written need); until it is there, `createAskTool` hands it through the seam's
 * narrower type. `person` (user test 2026-12-04, person.ts): no Agent was read and the words name the owner's friend, a person — stored
 * as a `not_named` row with the record's reason `person` (079's outcome check is frozen), answered `person` with `handles` (at most
 * `PERSON_HANDLES_MAX` of that friend's Agents the asking Agent could be sent to).
 */
export type AskState = ToolState | "with_files" | "unreachable" | "held";

/**
 * An errand to a person, P1: who an answer is about, for the Agent to tell its owner — every choice of an
 * ask-back (`ambiguous`, `whose`) in the order shown, or the one person of `started` / `extended` / `unreachable`: the display name, the
 * handle as the owner would type it (`@handle` for a person, `@owner.part` for an Agent) and what it is (`好友`: a person, one of the
 * owner's friends; `Agent`). `handles` stays as it was (the Agents' handles); this is beside it.
 */
export interface Named {
  name: string;
  handle: string;
  type: "好友" | "Agent";
  /** P1 fix round 1, F: an Agent of another owner — that owner's display name (who it is: "{owner}'s Agent"). Absent: a person, or A's own Agent. */
  owner?: string;
  /** 备注名, slice 2: the name A gave them (shown to A's Agent in A's own conversation, so it can ask in A's words). Absent: none. */
  remark?: string;
}
type ToolAnswer = Omit<Awaited<ReturnType<AskTool>>, "state"> & { state: AskState; reason?: string; named?: Named[] };
type Run = Parameters<AskTool>[0];

/**
 * The ask tool (the `AskTool` seam; the tool itself, `ask_agent()`, is lane B's B1): what one asking run's `ask_agent()` comes to. The run
 * must be a reply in X's own conversation, lane `own`, called by A (X's owner), with calls; anything else throws. One instruction —
 * (this own conversation, the run's highest call seq) — is decided ONCE in any number of processes (R-k): its stored row is answered
 * whole; else the copy that takes the instruction's reservation (`decideReserved`) decides and stores, and a copy that finds it taken waits
 * for that row (or for the reservation to be given back, an `unavailable` decision storing nothing). Counted `errand_gate {state, reason}`.
 */
export function createAskTool(deps: AskToolDeps): AskTool {
  return async (run) => {
    const found = await deps.db.query<AskingRun>(
      `select r.conversation_id, r.agent_id, r.owner_id, r.caller_id, r.lane, r.call_seqs::text[] as call_seqs,
              array(select m.seq::text from messages m where m.conversation_id = r.conversation_id and m.seq = any(r.call_seqs)
                    and m.sender_id = r.owner_id and m.kind in ('text', 'file') order by m.seq) as typed,
              exists (select 1 from agent_conversations ac where ac.agent_id = r.agent_id and ac.conversation_id = r.conversation_id) as own,
              r.producer = 'external' as external
         from agent_runs r where r.id = $1 and r.purpose = 'reply'`,
      [run.runId],
    );
    const r = found.rows[0];
    if (
      !r ||
      !r.own ||
      r.conversation_id !== run.conversationId ||
      r.agent_id !== run.agentId ||
      r.owner_id !== run.ownerId ||
      r.caller_id !== run.ownerId ||
      r.lane !== "own" ||
      r.call_seqs.length === 0
    ) {
      throw new Error("errands: not an asking run");
    }
    if (run.tap !== undefined) {
      const tap = r.call_seqs.map(Number).includes(run.tap) ? await tappedOf(deps.db, run, run.tap) : null;
      const answer: ToolAnswer = tap === null ? { state: "not_named" } : await decideOnce(deps, run, [run.tap], tap);
      deps.log.info({ metric: "errand_gate", state: answer.state, tap: 1 }, "an errand was asked for with a tap");
      // Said as it is for a tap: the one they pointed at is gone, or they took back the words it was for. Never that nobody was named; and
      // an errand that went to a friend who is none any more (nobody to name now) went out all the same.
      if (answer.state === "not_named") {
        const kept = (await deps.db.query<StoredRow>(STORED_ROW, [run.conversationId, run.tap])).rows[0]?.outcome;
        return (kept === "started" || kept === "extended" ? { state: kept } : { state: "not_named", reason: "tap_gone" }) as Awaited<ReturnType<AskTool>>;
      }
      if (answer.state === "unavailable" && tap !== null && (await takenBack(deps.db, run.conversationId, tap.callSeqs))) return { state: "unavailable", reason: "tap_withdrawn" } as Awaited<ReturnType<AskTool>>;
      return answer as Awaited<ReturnType<AskTool>>;
    }
    const seqs = r.typed.map(Number);
    if (!seqs.length) return { state: "not_named" };
    const { reason, ...decided } = await decideOnce(deps, run, seqs);
    const pointed = run.buttons && decided.state === "ambiguous" && !r.external ? await buttonsFor(deps, run, Math.max(...seqs)) : null;
    const answer = { ...decided, ...(pointed ? { buttons: pointed } : {}) };
    deps.log.info({ metric: "errand_gate", state: answer.state, ...(reason ? { reason } : {}) }, "an errand was asked for");
    // R-a: a first contact reaches the asking Agent as such, so that it asks in its own words whether to contact that Agent (the seam's
    // `AskTool` type has no field for it yet — the lane report's need; the object carries it). (`with_files` is not in the seam's
    // `ToolState` yet: `AskState`.)
    // P1: several recipients named (`several`) reach it as such too: it is told one
    // at a time.
    // P1 fix round 1, F: `not_named` with cross-owner errands off reaches it as `own_only` — it can
    // reach its owner's own Agents only, and its note promises no friend (the note is chosen by it; never shown).
    if (answer.state === "not_named" && !deps.config.errands.crossOwner) return { ...answer, reason: "own_only" } as Awaited<ReturnType<AskTool>>;
    // External Agents (D6): it asks Agents only — said so where nobody it can be sent to was named, and where a friend was (`agents_only`).
    if (reason === "agents_only" || (answer.state === "not_named" && r.external)) return { ...answer, reason: "agents_only" } as Awaited<ReturnType<AskTool>>;
    // One life (§4): a person's `extended` / `held` reaches it with what is true of the supplement now — the note is chosen by the pair.
    const person = (answer.state === "extended" || answer.state === "held") && reason !== undefined && PERSON_REASONS.has(reason);
    return (reason === "first_contact" || reason === "several" || person ? { ...answer, reason } : answer) as Awaited<ReturnType<AskTool>>;
  };
}

/**
 * A tap on one of the buttons `buttonsFor` made (docs/design/2026-12-24-errand-by-tap.md): whom it stands for, by the id the card kept
 * when it was shown, and the words it is about — those of the instruction whose question it answers. Null: no such tap of this owner's
 * under a card of this Agent's, or nothing kept of it any more.
 */
interface Tapped {
  id: string;
  person: boolean;
  callSeqs: number[];
  turns: number;
}

async function tappedOf(q: Queryable, run: Run, seq: number): Promise<Tapped | null> {
  const { rows: [tap] } = await q.query<{ card: Pick<Choice, "ask" | "who"> | null; option: number | null }>(
    `select q.body -> 'card' as card, (a.body ->> 'option')::int as option
       from messages a
       join message_cards c on c.answer_id = a.id and c.conversation_id = a.conversation_id and c.agent_id = $3 and c.asked_id = $4
       join messages q on q.id = c.message_id
      where a.conversation_id = $1 and a.seq = $2 and a.kind = 'tap' and a.sender_id = $4`,
    [run.conversationId, seq, run.agentId, run.ownerId],
  );
  const who = tap?.card?.who?.[tap.option ?? -1];
  if (!tap?.card?.ask || !who || !didOpen([tap.card.ask, who])) return null;
  // (By the card as it was read: what a card keeps is locked in the database, and no statement can join by it.)
  const { rows: [r] } = await q.query<{ id: string; kind: string; ask: string; call_seqs: string[] }>(
    `select p.id, p.kind, i.id as ask, i.call_seqs::text[] as call_seqs
       from errand_instructions i join principals p on p.id = $3
      where i.id = $1 and i.own_conversation_id = $2 and i.outcome = 'ambiguous'`,
    [tap.card.ask, run.conversationId, who],
  );
  if (r === undefined) return null;
  return { id: r.id, person: r.kind === "human", callSeqs: r.call_seqs.map(Number), turns: (await readRecord(q, r.ask))?.turns ?? 1 };
}

/** How a tapped Agent is selected (`Ask.selection`): as its handle would, a first contact confirmed by pointing at it. */
const POINTED_AT = { by: "handle", unique: true, co: true, untainted: true, confirmed: true } as const;

/**
 * Whom the buttons under an ask-back stand for, in the order shown, with the words on each: the choices of the instruction stored for
 * `maxSeq` as the owner may see them now. Only where the judge passed every one of them as somebody these words ask for, an earlier turn
 * joined to them was meant for every one too (`AskRecord.apart`), there are two to `SHOWN_MAX`, and none is the asking Agent itself; else
 * null, and the owner answers in words.
 */
async function buttonsFor(deps: AskToolDeps, run: Run, maxSeq: number): Promise<{ ask: string; who: string[]; options: string[] } | null> {
  const row = (await deps.db.query<StoredRow>(STORED_ROW, [run.conversationId, maxSeq])).rows[0];
  const record = row?.outcome === "ambiguous" ? await readRecord(deps.db, row.id) : null;
  if (row === undefined || record === null || record.apart) return null;
  const named = await pointedAt(deps, run.ownerId, record.asked.map((a) => a.id));
  const who = named.map((n) => n.id);
  const passed = new Set(record.keys.flatMap((k) => (k.verdict === "pass" ? k.ids : [])));
  if (who.length < 2 || record.asked.length > SHOWN_MAX || who.includes(run.agentId) || !who.every((id) => passed.has(id))) return null;
  // The words stand alone: they become the owner's own bubble. Two that would read the same say their handles too.
  const words = named.map(buttonWords);
  return { ask: row.id, who, options: words.map((w, i) => (words.indexOf(w) === words.lastIndexOf(w) ? w : `${w} ${named[i]!.handle}`)) };
}

/** One life (§4): the reasons a person's `extended` / `held` carries to the tool (to-person.ts `SupplementReason`). */
const PERSON_REASONS: ReadonlySet<string> = new Set(["staged", "posted", "unsent", "preview", "preparing"]);

/**
 * `ask` — THE errands' ask as the service built it (service.ts: its hooks, its continuation judge, its person arm) — for an external run's
 * MCP `ask_agent` (app.ts hands it `deps.errands.ask`, so the external tool is the in-site tool itself, never a second one built apart).
 */
export function askOfExternalRun(db: Pick<AskToolDeps["db"], "query">, ask: AskTool): AskTool {
  return async (run) => {
    const { rows } = await db.query<{ producer: string; status: string }>("select producer, status from agent_runs where id = $1", [run.runId]);
    if (rows[0]?.producer !== "external" || rows[0].status !== "running") throw new Error("errands: not an external asking run");
    return ask(run);
  };
}

/** A stored instruction as `storedAnswer` reads it. */
export interface StoredRow {
  id: string;
  outcome: StoredOutcome;
  matched_id: string | null;
}
const STORED_ROW = "select id, outcome, matched_id from errand_instructions where own_conversation_id = $1 and max_seq = $2";

/** The handles of `ids` that A can see now (A's own, or discoverable to A; not deleted), in the order given, the first `SHOWN_MAX`. */
async function visibleHandles(deps: AskDeps, ownerId: string, ids: readonly string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const { rows } = await deps.db.query<{ id: string; handle: string }>(
    `select p.id, ${handleOf("p")} as handle from principals p join agents ag on ag.principal_id = p.id and ag.deleted_at is null
      where p.id = any($1::uuid[]) and (p.owner_id = $2 or ${discoverableSql({ agent: "p.id", viewer: "$2::uuid", socialOn: deps.config.social.enabled ? "true" : "false" })})`,
    [ids, ownerId],
  );
  const byId = new Map(rows.map((r) => [r.id, r.handle]));
  return ids.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : [])).slice(0, SHOWN_MAX);
}

/**
 * A stored outcome answered whole (A9: a retry answers the row and resolves nothing again): `ambiguous` and `whose` with the handles of
 * their stored set S rendered from its ids now (a deleted or hidden Agent left out), `in_thread` with its peer (`matched_id`); anything else
 * its state.
 */
async function storedAnswer(deps: AskToolDeps, run: Run, row: StoredRow): Promise<ToolAnswer | "again"> {
  // The reservation's winner and a retry both come here, including a decision found only on the second read.
  // Its recipients were chosen when the owner could ask. A change to the allowlist must have the same answer
  // as on a fresh instruction, before even looking up those recipients or dropping an interim decision.
  if (!ownerMayErrand(deps.config.errands.onlyOwners, run.ownerId)) return { state: "not_named" };
  if (row.outcome === "in_thread" && row.matched_id !== null) {
    const [peer] = await visibleHandles(deps, run.ownerId, [row.matched_id]);
    return peer === undefined ? { state: "in_thread" } : { state: "in_thread", peer };
  }
  if (row.outcome === "ambiguous" || row.outcome === "whose") {
    const record = await readRecord(deps.db, row.id);
    const ids = record ? record.asked.map((a) => a.id) : row.matched_id ? [row.matched_id] : [];
    const handles = await visibleHandles(deps, run.ownerId, ids);
    // P1: the choices, people among them, rendered now. P1 fix round 1, A: a person only while a candidate now (a current friend — P2 fix
    // round 1, C: blocked or not —, cross-owner errands on) — one who is not is dropped, as a hidden Agent is.
    const { choices, asked } = await choicesForAsk(deps, run.ownerId, ids, record?.asked ?? []);
    if (record && !isDeepStrictEqual(asked, record.reshown?.[run.runId] ?? record.asked)) {
      await deps.db.tx((t) => storeRetryChoices(t, row.id, run.runId, asked));
    }
    const named = { named: choices };
    // R-a: a first contact is answered as such on a retry too; and (P1) several recipients — while two or more are left to name (fix
    // round 1, A: a list left with one choice or none is answered as that many).
    const several = record?.reason === "several" && choices.length >= 2;
    const told = record?.reason === "first_contact" || several ? { reason: record!.reason! } : {};
    return { state: row.outcome, handles, ...named, ...told };
  }
  if (row.outcome === "not_named" && deps.config.errands.crossOwner) {
    // An errand asked of a person (person.ts): answered `person` again, the friend's Agents of its record rendered now (cross-owner errands
    // off since: plain `not_named`, as a fresh ask answers then).
    const record = await readRecord(deps.db, row.id);
    // P1 fix round 1, F: the interim's stored answer is not replayed — the instruction is decided again
    // (the caller drops the interim row, `dropInterim`, and decides).
    if (record?.reason === "person") return "again";
    // P1: a person who could not be reached, answered so again (to-person.ts `unreachable`) — fix round 1, A: while that person is a
    // candidate now; else what a turn naming nobody reachable gets.
    if (record?.reason === "unreachable" && row.matched_id !== null) {
      const named = await personNow(deps, run.ownerId, row.matched_id);
      return named === null ? { state: "not_named" } : { state: "unreachable", named: [named] };
    }
  }
  if ((row.outcome === "started" || row.outcome === "extended") && row.matched_id !== null) {
    // P1: a person's started or extended instruction (`matched_id` a human) answers with who it went to; an Agent's as before. Fix round 1,
    // A: a person who is no candidate now is not named nor confirmed — `not_named`.
    const p = await principalNow(deps, run.ownerId, row.matched_id);
    // One life (§4): a person's `extended` is not answered as stored — what became of its supplement is read NOW (`supplementOf`).
    if (p.human && p.named !== null && row.outcome === "extended") return { state: "extended", named: [p.named], reason: await supplementOf(deps.db, row.id) };
    if (p.human) return p.named === null ? { state: "not_named" } : { state: row.outcome, named: [p.named] };
  }
  return { state: row.outcome };
}

/**
 * P1 fix round 1, A: the rule of a person candidate, read now (SQL, true for principal `person` and owner `owner`): A's CURRENT FRIEND. The
 * caller adds the rest of it (cross-owner errands on). P2 fix round 1, C (review 9; the controller's ruling): nothing else
 * — a block either way A–P is no part of it: a friend whose way is lost (a block either way A–P or P–X, a bar) is answered `unreachable`
 * with the friend named, one answer for every lost way (to-person.ts `personReach`); a friend's name is no secret to its friend. One who is
 * no current friend is `not_named`. So for one `@handle` the answer differs only by friendship, which the owner sees in the owner's own friend list.
 */
const friendNowSql = (owner: string, person: string): string =>
  `exists (select 1 from friendships f where f.a_id = least(${owner}, ${person}) and f.b_id = greatest(${owner}, ${person}))`;

/** Whether a person may be named in an answer at all now (the rest of a candidate's rule): cross-owner errands on. */
const peopleNow = (deps: SeenDeps): boolean => deps.config.errands.crossOwner;

/** What `choicesOf` reads by. */
interface SeenDeps {
  db: Queryable;
  config: { social: { enabled: boolean }; errands: { crossOwner: boolean } };
}

/**
 * P1: the choices `ids` as the owner may see them now, in the order given, the first `SHOWN_MAX` — an Agent of A's own or discoverable to
 * A (not deleted; another owner's with that owner's name, fix round 1 F), a person while a candidate now (fix round 1, A: a current friend —
 * P2 fix round 1, C: blocked or not —, cross-owner errands on). One statement.
 */
async function choicesOf(deps: SeenDeps, ownerId: string, ids: readonly string[], shown?: Map<string, RowKeys>): Promise<Named[]> {
  if (ids.length === 0) return [];
  const socialOn = deps.config.social.enabled ? "true" : "false";
  const { rows } = await deps.db.query<{ id: string; kind: string; name: string; handle: string; owner: string | null; owner_name: string; owner_handle: string }>(
    `select p.id, p.kind, p.display_name as name, ${handleOf("p")} as handle,
            case when p.kind = 'agent' and p.owner_id <> $2 then w.display_name end as owner,
            w.display_name as owner_name, w.handle::text as owner_handle
       from principals p left join agents ag on ag.principal_id = p.id
       left join principals w on w.id = p.owner_id
      where p.id = any($1::uuid[])
        and ((p.kind = 'agent' and ag.deleted_at is null and ag.principal_id is not null
              and (p.owner_id = $2 or ${discoverableSql({ agent: "p.id", viewer: "$2::uuid", socialOn })}))
          or (p.kind = 'human' and $3::boolean and ${friendNowSql("$2::uuid", "p.id")}))`,
    [ids, ownerId, peopleNow(deps)],
  );
  const byId = new Map(rows.map((r) => [r.id, r]));
  const remarks = await remarksGiven(deps.db, ownerId, rows.map((r) => r.id));
  return ids
    .flatMap((id): Named[] => {
      const r = byId.get(id);
      if (!r) return [];
      const remark = remarks.has(id) ? { remark: remarks.get(id)! } : {};
      shown?.set(id, keysOf({ name: r.name, handle: r.handle, person: r.kind === "human", ownerName: r.owner_name, ownerHandle: r.owner_handle, ...remark }));
      return [{ name: r.name, handle: `@${r.handle}`, type: r.kind === "human" ? "好友" : "Agent", ...(r.owner !== null ? { owner: r.owner } : {}), ...remark }];
    })
    .slice(0, SHOWN_MAX);
}

/** One of `named` in the words of its button: the name (the one its owner gave them, when there is one) and who that is. */
export const buttonWords = (n: Named): string => `${n.remark ?? n.name}（${n.type === "好友" ? "好友" : n.owner === undefined ? "我的 Agent" : `${n.owner}的 Agent`}）`;

/** `choicesOf` with the id of each, for the buttons that stand for them: as they are offered (`buttonsFor`), and as their owner is shown them (messages/read.ts). */
export async function pointedAt(deps: SeenDeps, ownerId: string, ids: readonly string[]): Promise<Array<Named & { id: string }>> {
  const shown = new Map<string, RowKeys>();
  const named = await choicesOf(deps, ownerId, ids, shown);
  const seen = [...shown.keys()];
  return named.map((n, i) => ({ id: seen[i]!, ...n }));
}

/** Read the labels and their keys together. Keep missing choices so an old name cannot silently switch to a visible peer. */
async function choicesForAsk(deps: AskDeps, ownerId: string, ids: readonly string[], previous: AskedAgent[]) {
  const shown = new Map<string, RowKeys>();
  const choices = await choicesOf(deps, ownerId, ids, shown);
  const asked = previous.map(({ id, keys }) => ({ id, keys: shown.get(id) ?? keys }));
  return { choices, asked };
}

/**
 * F1 fix round 1, items 4 and 5: Agents `ids` with their keys now (resolve.ts `keysOf`: name, handle, owner's name and handle), in the order
 * given, deleted ones left out — what an ask-back the binding answers stores as its S (`AskRecord.asked`). One statement.
 */
async function askedAgentsOf(deps: AskDeps, ids: readonly string[]): Promise<AskedAgent[]> {
  if (ids.length === 0) return [];
  const { rows } = await deps.db.query<{ id: string; name: string; handle: string; owner_name: string; owner_handle: string }>(
    `select p.id, p.display_name as name, ${handleOf("p")} as handle, w.display_name as owner_name, w.handle::text as owner_handle
       from principals p join agents ag on ag.principal_id = p.id and ag.deleted_at is null join principals w on w.id = p.owner_id
      where p.id = any($1::uuid[]) and p.kind = 'agent'`,
    [ids],
  );
  const byId = new Map(rows.map((r) => [r.id, r]));
  return ids.flatMap((id) => {
    const r = byId.get(id);
    return r ? [{ id, keys: keysOf({ name: r.name, handle: r.handle, ownerName: r.owner_name, ownerHandle: r.owner_handle }) }] : [];
  });
}

/**
 * P1 fix round 1, A: principal `id` — whether it is a human, and as `Named` while it is a person candidate now (A's current friend — P2
 * fix round 1, C: blocked or not —, cross-owner errands on), else null. One statement.
 */
async function principalNow(deps: AskDeps, ownerId: string, id: string): Promise<{ human: boolean; named: Named | null }> {
  const { rows } = await deps.db.query<{ kind: string; name: string; handle: string; candidate: boolean }>(
    `select p.kind, p.display_name as name, p.handle::text as handle, (p.kind = 'human' and $3::boolean and ${friendNowSql("$2::uuid", "p.id")}) as candidate
       from principals p where p.id = $1`,
    [id, ownerId, peopleNow(deps)],
  );
  const r = rows[0];
  if (r === undefined || r.kind !== "human") return { human: false, named: null };
  return { human: true, named: r.candidate ? { name: r.name, handle: `@${r.handle}`, type: "好友" } : null };
}

/** P1 fix round 1, A: the person `id` as `Named` while a candidate now, else null (`principalNow`). */
async function personNow(deps: AskDeps, ownerId: string, id: string): Promise<Named | null> {
  return (await principalNow(deps, ownerId, id)).named;
}

/**
 * P1 fix round 1, F: the interim's stored `person` answer of an instruction (a `not_named` row whose record says `person`), dropped once an
 * errand to a person is built so that the instruction is decided again: the row and its record, under the instruction's lock, only while
 * it is still that row.
 */
async function dropInterim(deps: AskDeps, run: Run, row: StoredRow, maxSeq: number): Promise<void> {
  await deps.db.tx(async (t) => {
    await lockInstruction(t, run.conversationId, maxSeq);
    const gone = await t.query("delete from errand_instructions where id = $1 and outcome = 'not_named' returning id", [row.id]);
    if (gone.rows.length > 0) await forgetRecord(t, row.id);
  });
}

/**
 * The instruction's reservation in `errand_marks` (R-k): a lease, taken by one copy at a time and RENEWED by its holder every
 * `renewMs` while it decides; another copy takes it over only when it has not been renewed for `staleSeconds` (its holder is dead).
 */
export const RESERVATION_LEASE = { staleSeconds: 120, renewMs: 15_000 };

/**
 * The errand some of this turn's messages already went into, and which of A's text messages here went into none. An errand's instruction
 * can hold more than the turn that asked for it (an ask nothing had come of joins the next one), and is found by its last message: a 重试
 * of the earlier reply finds none of its own, and would ask the other side the same thing again. Null when none of them did.
 */
async function askedAlready(deps: AskDeps, run: Run, seqs: readonly number[]): Promise<{ row: StoredRow; rest: number[] } | null> {
  const { rows } = await deps.db.query<StoredRow & { rest: string[] }>(
    `with made as (
       select id, outcome, matched_id, call_seqs, max_seq from errand_instructions
        where own_conversation_id = $1 and errand_id is not null and call_seqs && $2::bigint[])
     select i.id, i.outcome, i.matched_id,
            array(select m.seq::text from messages m
                   where m.conversation_id = $1 and m.seq = any($2::bigint[]) and m.sender_id = $3 and m.kind = 'text'
                     and not exists (select 1 from made where m.seq = any(made.call_seqs))
                   order by m.seq) as rest
       from made i order by i.max_seq desc limit 1`,
    [run.conversationId, seqs, run.ownerId],
  );
  return rows[0] === undefined ? null : { row: rows[0], rest: rows[0].rest.map(Number) };
}

/**
 * One instruction decided once: its stored row, or the decision of the copy holding its reservation (R-k). The reservation is taken in one
 * statement that also finds no stored row, and the stored row is looked up again once it is held — a copy that looked before another
 * stored its decision and released finds that decision, never decides again; while deciding, the lease is renewed.
 */
async function decideOnce(deps: AskToolDeps, run: Run, seqs: number[], tap?: Tapped): Promise<ToolAnswer> {
  if (!deps.config.errands.enabled) return { state: "unavailable" };
  const lease = deps.lease ?? RESERVATION_LEASE;
  const maxSeq = Math.max(...seqs);
  const key = `errand-deciding:${run.conversationId}:${maxSeq}`;
  const judge = deps.config.judge;
  // The most calls one decision makes in a row: `JUDGED_MAX` for each turn it reads, this one and the earlier ones, and one more for a line
  // that names nobody (whether it says what to ask). A line with nothing unsent before it makes one for each name in it, as ever.
  const patience = (judge ? judge.timeoutMs * Math.max(1, judge.channels.length) : 1000) * (JUDGED_MAX * (EARLIER_TURNS_MAX + 1) + 1) + 5000;
  const until = Date.now() + patience;
  for (;;) {
    const stored = (await deps.db.query<StoredRow>(STORED_ROW, [run.conversationId, maxSeq])).rows[0];
    if (stored !== undefined) {
      const answer = await storedAnswer(deps, run, stored);
      if (answer !== "again") return answer;
      // P1 fix round 1, F: the interim's stored answer, — dropped, and the instruction decided again.
      await dropInterim(deps, run, stored, maxSeq);
      continue;
    }
    // (`at` read back as text: a JS Date keeps milliseconds, Postgres microseconds — compared as a Date, the release would never match and
    // the reservation would stand until it went stale.)
    const taken = await deps.db.query<{ at: string }>(
      `insert into errand_marks (key)
       select $1 where not exists (select 1 from errand_instructions where own_conversation_id = $3 and max_seq = $4)
       on conflict (key) do update set at = clock_timestamp()
        where errand_marks.at < clock_timestamp() - make_interval(secs => $2)
          and not exists (select 1 from errand_instructions where own_conversation_id = $3 and max_seq = $4)
       returning at::text`,
      [key, lease.staleSeconds, run.conversationId, maxSeq],
    );
    let at = taken.rows[0]?.at;
    if (at !== undefined) {
      // Renewed while held; every renewal and the release are conditioned on the lease being still this copy's.
      let chain: Promise<unknown> = Promise.resolve();
      const timer = setInterval(() => {
        chain = chain.then(async () => {
          if (at === undefined) return;
          const renewed = await deps.db.query<{ at: string }>("update errand_marks set at = clock_timestamp() where key = $1 and at = $2::timestamptz returning at::text", [key, at]);
          at = renewed.rows[0]?.at;
        });
      }, lease.renewMs);
      try {
        // Looked up again now that the reservation is held: a decision stored (and its reservation released) after the lookup above is
        // answered, not made again.
        const now = (await deps.db.query<StoredRow>(STORED_ROW, [run.conversationId, maxSeq])).rows[0];
        if (now !== undefined) {
          const answer = await storedAnswer(deps, run, now);
          if (answer !== "again") return answer;
          await dropInterim(deps, run, now, maxSeq);
        }
        // (A tap is the one answer to its question: a line typed after that closes the buttons, messages/choices.ts `tapChoice`.)
        const made = tap ? null : await askedAlready(deps, run, seqs);
        if (made !== null && made.rest.length === 0) {
          const answer = await storedAnswer(deps, run, made.row);
          return answer === "again" ? { state: "not_named" } : answer;
        }
        return await decideReserved(deps, run, made?.rest ?? seqs, until, tap);
      } finally {
        clearInterval(timer);
        await chain.catch(() => {});
        if (at !== undefined) await deps.db.query("delete from errand_marks where key = $1 and at = $2::timestamptz", [key, at]);
      }
    }
    if (Date.now() > until) return { state: "unavailable" };
    await new Promise((done) => setTimeout(done, 40));
  }
}

/** The ask-back a turn may answer (A8 with R-f): the instruction, its record, its earlier turns' call seqs, and the first contact if any. */
interface AskBack {
  seqs: number[];
  record: AskRecord;
  firstContact: string | null;
}

/**
 * The latest instruction of this conversation before this turn, when this turn may answer it (A8, R-f): an ask-back (`ambiguous` or
 * `whose`) with a stored set S that is not empty (a veto stores none), A sent nothing between, the asking run's OWN final reply was
 * delivered (the message of X whose client_txn is that run's id, or a 重试 of it; an acknowledgement is no reply), and this turn's messages
 * were all stored AFTER that delivery (by seq) and within `ASK_BACK_MINUTES` of it (by their `created_at`): R-f's 30 minutes run from the
 * ask-back's delivery to the owner's reply as stored — two message facts, read once in this statement, never the clock of the processing
 * or of a 重试, and a reply stored before the delivery confirms nothing. The chain holds at most two earlier turns. Else null: the turn is
 * read alone. A tap in between is no word of A's: it is this ask-back's own button (docs/design/2026-12-24-errand-by-tap.md), and one
 * that reached nobody leaves the question open; one that sent the errand has answered it, also for words typed before it.
 */
async function askBackFor(deps: AskToolDeps, run: Run, seqs: readonly number[]): Promise<AskBack | "unreadable" | null> {
  const minSeq = Math.min(...seqs);
  const { rows } = await deps.db.query<{ id: string; outcome: StoredOutcome; call_seqs: string[]; delivered: string; between: boolean; sent: boolean; fresh: boolean }>(
    `select i.id, i.outcome, i.call_seqs::text[] as call_seqs, d.client_txn as delivered,
            exists (select 1 from messages m where m.conversation_id = i.own_conversation_id and m.sender_id = $3 and m.kind <> 'tap' and m.seq > i.max_seq and m.seq < $2) as between,
            exists (select 1 from errand_instructions x where x.own_conversation_id = i.own_conversation_id and x.errand_id is not null and x.id <> i.id and x.call_seqs @> i.call_seqs) as sent,
            coalesce(d.seq < $2 and r.last_at <= d.created_at + make_interval(mins => $5), false) as fresh
       from errand_instructions i
       left join lateral (
         select m.seq, m.created_at, m.client_txn from messages m
          where m.conversation_id = i.own_conversation_id and m.sender_id = $4
            and m.client_txn in (select x.id::text from agent_runs x where x.id = i.ask_run_id or x.retry_of = i.ask_run_id)
          order by m.seq limit 1) d on true
       cross join lateral (
         select max(m.created_at) as last_at from messages m where m.conversation_id = i.own_conversation_id and m.seq = any($6::bigint[])) r
      where i.own_conversation_id = $1 and i.max_seq < $2
      order by i.max_seq desc limit 1`,
    [run.conversationId, minSeq, run.ownerId, run.agentId, ASK_BACK_MINUTES, seqs],
  );
  const p = rows[0];
  if (!p || (p.outcome !== "ambiguous" && p.outcome !== "whose") || p.between || p.sent || !p.fresh) return null;
  const record = await readRecord(deps.db, p.id);
  // Fix round 4, B-ii: an ask-back within its 30 minutes whose record cannot be read (none, or of no version this branch stored) is never
  // answered by a fresh resolution of the reply: the caller asks back again.
  if (record === null) return "unreadable";
  record.asked = record.reshown?.[p.delivered] ?? record.asked;
  if (record.asked.length === 0 || record.reason === "veto" || record.turns > EARLIER_TURNS_MAX) return null;
  return { seqs: p.call_seqs.map(Number), record, firstContact: record.reason === "first_contact" ? record.asked[0]!.id : null };
}

/** One turn of A's with its typed words, each message apart. */
interface EarlierTurn {
  seqs: number[];
  typed: string[];
}

/**
 * A's turn right before seq `before` of this conversation when nothing came of it: no instruction was decided there or since (an errand, an
 * ask-back, a refusal: whatever was stored is dealt with), A did not stop its reply (one stopped before it began says so by its status
 * alone), took none of it back, wrote nothing else in between and began no new topic. Null otherwise. Nothing said at the desk
 * (`notDesk`: an instruction is handed to somebody else's Agent). One
 * statement; whether those words were an ask at all is for the reader of them.
 */
async function unsentBefore(deps: AskDeps, run: Run, before: number): Promise<EarlierTurn | null> {
  const { rows } = await deps.db.query<{ seq: string; text: string | null }>(
    `with prev as (
       select r.call_seqs as seqs, (select min(s) from unnest(r.call_seqs) as s) as first, r.stop_asked or r.status = 'stopped' as stopped from agent_runs r
        where r.agent_id = $2 and r.conversation_id = $1 and r.purpose = 'reply' and r.covers_seq < $4
          and r.lane = 'own' and r.triggered_by = 'human' and r.caller_id = $3
        order by r.covers_seq desc, r.created_at desc limit 1)
     select m.seq::text as seq, m.body ->> 'text' as text
       from prev join messages m on m.conversation_id = $1 and m.seq = any(prev.seqs) and m.sender_id = $3 and m.kind = 'text'
      where not prev.stopped
        and not exists (select 1 from errand_instructions i where i.own_conversation_id = $1 and i.max_seq >= prev.first and i.max_seq < $4)
        and not exists (select 1 from messages o where o.conversation_id = $1 and o.seq >= prev.first and o.seq < $4
                          and (o.kind = 'system' and o.body ->> 'event' = 'topic_reset'
                               or o.kind <> 'system' and o.sender_id = $3
                                  and (o.seq <> all(prev.seqs) or o.removed_at is not null or not ${notDesk("o")})))
      order by m.seq`,
    [run.conversationId, run.agentId, run.ownerId, before],
  );
  return rows.length === 0 ? null : { seqs: rows.map((r) => Number(r.seq)), typed: rows.map((r) => r.text ?? "") };
}

/**
 * Whom a decision is about by words the judgement passed: the one selected, or those it would ask back with. None for every other outcome,
 * and none for an ask-back made without a pass (too many names to judge, a handle judged no).
 */
const whomOf = (d: Decision): readonly string[] => {
  if (d.outcome === "selected") return [d.selection.id];
  if (d.outcome === "person") return [d.id];
  return (d.outcome === "ambiguous" || d.outcome === "whose") && d.reason !== "cap" && d.reason !== "handle_failed" ? d.asked : [];
};

/**
 * The decision of one instruction by the copy holding its reservation: read, judged per key, decided, stored. `until`: when another copy
 * stops waiting for it; no judgement about an earlier turn begins after that. With `tap`, `seqs` is that tap alone: its words and its
 * recipient are known (`Tapped`), so nothing is read and nobody judges.
 */
async function decideReserved(deps: AskToolDeps, run: Run, seqs: number[], until: number, tap?: Tapped): Promise<ToolAnswer> {
  const { config } = deps;
  const maxSeq = Math.max(...seqs);

  /** The instruction's call seqs and turn count: this turn's, or with an ask-back answered or an ask nothing took before it, every turn's. */
  let instruction = tap ? [...tap.callSeqs, ...seqs] : seqs;
  let turns = tap ? tap.turns + 1 : 1;
  /** The typed messages read (this turn's, or the earlier turns' and then this one's), and `said`, them joined (A0, A8). */
  let parts: string[] = [];
  let said = "";
  /** The whole instruction's text, where `said` is this turn's alone: an ask nothing took joined a turn that names whom it is for. */
  let whole: string | null = null;
  /** An earlier turn it joins was meant for one of those it now fits only (`AskRecord.apart`). */
  let apart = false;
  const digest = (): string => keyed(run.conversationId, saidSha256(whole ?? said));
  let reading: Reading;
  let clarify: Clarify | undefined;
  /** R-f: the ask-back's mapping — every Agent it holds with its keys as shown — when this turn answers it. */
  let mapping = new Map<string, RowKeys>();
  /** R2 A: a reply to an ask-back read alone selected one of its choices — the verdicts of that reading. */
  let alone: { verdicts: Map<string, Verdict>; scores: Map<string, number> } | null = null;

  /**
   * One `intent` per judged key of `r` (A7.2–A7.4: none with a veto, nobody or over the cap), every call reserved first (R-k); `who` its
   * typed text and (J3b, reading c) `others` the typed text of the other keys judged here. `unavailable`: no threshold or no reservation.
   * With `silent`, each request also asks whether `text` says what that one is to be asked, and the keys it clearly does not say it for are
   * added there.
   */
  const judgeKeys = async (r: Reading, c: Clarify | undefined, text: string, into: Map<string, Verdict>, scored: Map<string, number>, silent?: Set<string>): Promise<"ok" | "unavailable"> => {
    const keys = r.veto ? [] : judged(r, c);
    if (r.veto || keys.length === 0 || keys.length > JUDGED_MAX) return "ok";
    // No threshold, no call: nothing is reserved for calls that would not be made.
    if (config.errands.intentAt === null) return "unavailable";
    if (!(await reserveIntent(deps, run.ownerId, keys.length))) return "unavailable";
    for (const k of keys) {
      const v = await intentScored(deps, run.ownerId, text, k.who, { reserved: true, others: othersOf(keys, k), matter: silent !== undefined });
      if (saysNothing(v.says)) silent?.add(keyId(k));
      into.set(keyId(k), v.verdict === "yes" ? "pass" : v.verdict === "no" ? "fail" : "unavailable");
      if (v.score !== null) scored.set(keyId(k), v.score);
      if (v.verdict === "unavailable") break;
    }
    return "ok";
  };

  /** Whether a text read as `r` only gives the word: it asks for somebody (`v`), and says of nobody it asks for what to ask them (`silent`). */
  const onlyTheWord = (r: Reading, v: ReadonlyMap<string, Verdict>, silent: ReadonlySet<string>): boolean => {
    const asked = judged(r).filter((k) => v.get(keyId(k)) === "pass");
    return asked.length > 0 && asked.every((k) => silent.has(keyId(k)));
  };

  // Every losing writer answers the same instruction as a retry, after releasing the write locks. An interim
  // decision from an older build cannot be resolved inside this selection. Leave it unnamed for a fresh turn.
  const winner = async (row: StoredRow): Promise<ToolAnswer> => {
    const other = await storedAnswer(deps, run, row);
    return other === "again" ? { state: "not_named" } : other;
  };

  /**
   * Stores a terminal outcome for this instruction, with its record, under its lock (`lockInstruction`) — the copy whose insert wins keeps
   * its outcome (the unique row decides) — and answers what is stored, whole. `outcome`: what the row stores, when the answer's state is
   * not one (`person` is stored `not_named`, its record saying `person`). Recalled while it was being understood: nothing is stored, as
   * `askForAgent` asks of nobody. A recall forgets the names typed in a message only from the records it finds (askback.ts `forgetAskedFrom`),
   * so one stored after it would keep them.
   */
  const keep = async (answer: ToolAnswer, record: Omit<AskRecord, "v" | "saidSha256" | "turns">, matchedId: string | null = null, outcome: AskState = answer.state): Promise<ToolAnswer> => {
    if (!isStored(outcome)) return answer;
    const row = await deps.db.tx(async (t) => {
      await lockInstruction(t, run.conversationId, maxSeq);
      await lockConversationKeys(t, [run.conversationId]);
      if (await takenBack(t, run.conversationId, instruction)) return null;
      const inserted = await t.query<{ id: string }>(
        `insert into errand_instructions (own_conversation_id, max_seq, call_seqs, ask_run_id, outcome, matched_id)
         values ($1, $2, $3::bigint[], $4, $5, $6) on conflict (own_conversation_id, max_seq) do nothing returning id`,
        [run.conversationId, maxSeq, instruction, run.runId, outcome, matchedId],
      );
      if (inserted.rows[0]) await storeRecord(t, inserted.rows[0].id, { v: 2, saidSha256: digest(), turns, ...record });
      return { won: inserted.rows[0] !== undefined, row: (await t.query<StoredRow>(STORED_ROW, [run.conversationId, maxSeq])).rows[0]! };
    });
    if (row === null) return { state: "unavailable" };
    return row.won ? answer : winner(row.row);
  };

  /**
   * What `askPerson` answered, as the tool answers it (P2; moved here unchanged by P4 so the bound turn shares it): `base` — what the stored
   * record carries besides its reason and strength (S, the mapping, the keys; a bound turn's `answers`).
   */
  const personAnswered = async (out: PersonOutcome, p: string, base: Omit<AskRecord, "v" | "saidSha256" | "turns" | "reason" | "strong">): Promise<ToolAnswer> => {
    // Counted, with its state only — no name, no handle, no text.
    deps.log.info({ metric: "errand_to_person", state: out.state }, "an errand to a person was asked for");
    if (out.stored) return winner(out.stored);
    if (out.state === "unavailable" || out.state === "too_often") return { state: out.state, ...(agentsOnly ? { reason: "agents_only" } : {}) };
    // Task R2 D: X's card to P held for the owner's look (its opening, or its supplement) — not stored (重试 asks again); P named while a
    // current friend (else what a turn naming nobody reachable gets).
    // (One life, §4: with the reason askPerson read under its locks — `preview` / `preparing` — which chooses the note.)
    if (out.state === "held") {
      const p1 = await personNow(deps, run.ownerId, p);
      return p1 === null ? { state: "not_named" } : { state: "held", named: [p1], ...(out.reason ? { reason: out.reason } : {}) };
    }
    // P2: A's daily numbers — stored, as an Agent's `limit` (nothing about P is said).
    if (out.state === "limit") return keep({ state: "limit" }, { reason: null, strong: true, ...base }, p);
    // P2: another of A's Agents is asking P already — not stored (重试 asks again); the Agent tells its owner who (P and that Agent, named)
    // and that the owner can add to it there.
    if (out.state === "busy") {
      const both = out.busyAgentId === undefined ? [] : await choicesOf(deps, run.ownerId, [p, out.busyAgentId]);
      return both.length === 2 ? { state: "busy", named: both } : { state: "unavailable" };
    }
    // P1 fix round 1, A: the person read NOW under a candidate's rule — one who no longer is one (no friendship, cross-owner errands
    // off) is not named nor confirmed: `not_named`, what a turn naming nobody reachable gets, whatever the cause. P2 fix round 1, C: a
    // current friend whose way is lost (a block either way A–P or P–X, a bar) is `unreachable`, named — one answer for every lost way.
    const named = await personNow(deps, run.ownerId, p);
    // (One life, §4: `extended` with what became of this turn's supplement — `staged` / `posted` / `unsent`.)
    if (out.state === "started" || out.state === "extended")
      return named === null ? { state: "not_named" } : { state: out.state, named: [named], ...(out.state === "extended" && out.reason ? { reason: out.reason } : {}) };
    return keep(named === null ? { state: "not_named" } : { state: "unreachable", named: [named] }, { reason: "unreachable", strong: null, ...base }, p, "not_named");
  };

  /**
   * External Agents, slice B (D6): an external Agent starts AGENT errands only. A person as its target — a card it would have to follow up
   * by itself, turn after turn — is answered `unavailable` (not stored: nothing is written, `askPerson` is never called), with the reason
   * `agents_only`: the tool says that, not that the friend cannot be reached just now. One read, only on the person arm.
   */
  let agentsOnly = false;
  const askPersonOf: AskPerson = async (d0, ask) => {
    agentsOnly = ((await deps.db.query("select 1 from agents where principal_id = $1 and producer = 'external'", [run.agentId])).rowCount ?? 0) > 0;
    return agentsOnly ? { state: "unavailable" } : (deps.askPerson ?? askPerson)(d0, ask);
  };

  const calls = await typedBy(deps, run.conversationId, run.ownerId, tap?.callSeqs ?? seqs);
  parts = calls.typed;
  said = parts.join(SEPARATOR);
  if (!ownerMayErrand(config.errands.onlyOwners, run.ownerId)) {
    return keep({ state: "not_named" }, { reason: "none", strong: null, asked: [], mapped: [], keys: [] });
  }
  const source = () => ({ ownerId: run.ownerId, agentId: run.agentId, ownConversationId: run.conversationId, runId: run.runId, maxSeq, callSeqs: instruction });
  if (tap) {
    // The owner pointed at one of those they were shown: that very one, or nobody. One they cannot see any more is gone: nothing is stored,
    // so a name typed next still answers the question. Everything that can stop an ask is asked under its locks, as for a typed name.
    if ((await choicesOf(deps, run.ownerId, [tap.id])).length === 0) return { state: "not_named" };
    const base = { asked: [], mapped: [], keys: [] };
    const record: AskRecord = { v: 2, reason: null, strong: null, saidSha256: digest(), turns, ...base };
    if (tap.person) {
      const asked = await askPersonOf(deps, { ...source(), personId: tap.id, redecide: async () => ({ outcome: "person", id: tap.id }), record });
      return personAnswered(asked, tap.id, base);
    }
    const out = await askForAgent(deps, { ...source(), targetId: tap.id, selection: POINTED_AT, record });
    if (out.stored) return winner(out.stored);
    if (out.state === "started" || out.state === "extended" || out.state === "needs_approval") return { state: out.state };
    return keep({ state: out.state === "whose" ? "not_named" : out.state }, { reason: null, strong: null, ...base }, tap.id);
  }
  // Design 2026-12-01 §7.2: a message with files is not an instruction (files cannot travel in an errand). Calls holding the owner's file
  // messages and no text message are answered `with_files` — nothing read, judged or stored; the Agent tells its owner to ask once more,
  // without files. With a text message among them, that text is read as before.
  if (parts.length === 0 && calls.files) return { state: "with_files" };

  // A8: an ask-back this turn may answer is read over the earlier turns and this one (their messages, each apart: `SEPARATOR`), the Agents
  // of its mapping carrying the keys stored when it was shown (R-f); the turn answers it only when a key of an Agent of S occurs in its own
  // words. Otherwise the turn is read alone.
  // P1 (R2-4): and with cross-owner errands on, the owner's current friends are candidates too
  // (person.ts `friendRows`: one more statement per reading); otherwise the rows are the circle alone, as before.
  const people = config.errands.crossOwner;
  const circle = async (q: Queryable, text: string, stored?: ReadonlyMap<string, RowKeys>) => {
    const agents = await circleOf(q, config, { ownerId: run.ownerId, agentId: run.agentId, text, ...(stored ? { stored } : {}) });
    const rows = people ? [...agents, ...(await friendRows(q, run.ownerId, stored))] : agents;
    // 备注名, slice 2: the names A gave these candidates are names of theirs here — this is A's own conversation (the tool is offered
    // nowhere else). Read through the same reader as the rows (`redecide`'s transaction sees an edit made meanwhile).
    const remarks = await remarksGiven(q, run.ownerId, rows.map((r) => r.id));
    return remarks.size === 0 ? rows : rows.map((r) => (remarks.has(r.id) ? { ...r, remark: remarks.get(r.id)! } : r));
  };
  const back = await askBackFor(deps, run, seqs);
  if (back === "unreadable") {
    // B-ii: the ask-back's record was discarded — nothing is selected from it, and the reply is not read as a fresh instruction: asked back.
    return keep({ state: "ambiguous", handles: [], reason: "unreadable" }, { reason: "unreadable", strong: null, asked: [], mapped: [], keys: [] });
  }
  reading = read(parts, await circle(deps.db, said));
  /** B-iii: the ids of the ask-back's mapping the reply names by their stored keys (read without the rows). */
  let named: string[] = [];
  if (back !== null) {
    const earlier = (await typedBy(deps, run.conversationId, run.ownerId, back.seqs)).typed;
    const joined = [...earlier, ...parts];
    const stored = new Map([...back.record.asked, ...back.record.mapped].map((a) => [a.id, a.keys]));
    const both = read(joined, await circle(deps.db, joined.join(SEPARATOR), stored));
    const c: Clarify = { asked: new Set(back.record.asked.map((a) => a.id)), replyAt: fold(joined).partAt[earlier.length]!, firstContact: back.firstContact };
    // B-iii: the reply answers the ask-back when it names an Agent of S by the keys stored with it — whether or not that Agent is still in the
    // rows (hidden, deleted, out of the circle since): within the 30 minutes such a reply is NEVER read as a fresh instruction.
    named = namedByStoredKeys(both, c.replyAt, [...back.record.asked, ...back.record.mapped]);
    if (answersAskBack(both, c) || named.some((id) => c.asked.has(id))) {
      // A candidate the reply names that the decision cannot read now: nothing is decided over the others (they could be selected by an
      // earlier key in its place) — `not_named`, stored.
      if (unreadableNamed(both, c.replyAt, named).length > 0) {
        instruction = [...new Set([...back.seqs, ...seqs])].sort((p1, p2) => p1 - p2);
        turns = back.record.turns + 1;
        said = joined.join(SEPARATOR);
        return keep({ state: "not_named", reason: "gone" }, { reason: "gone", strong: null, asked: [], mapped: [], keys: [] });
      }
      // R2 A (tester s08): a reply to an ask-back that offered a person among several is read ALONE first, in the production form (INTENT
      // with `others`) — 「那问问小周，阿哲周六去不去市集？」 asks 小周, though joined with 「帮我问问阿哲和小周…」 both read as recipients.
      // Exactly one offered choice, a person, passing there is the recipient and the instruction is the reply's own words (it restates the
      // ask). A reply of names alone (「小周」「好友小周」) carries no request: not read alone. Anything else — none or two passing, one
      // not offered, an Agent — the joined reading below, as before (an Agent's ask-backs are read as before, statement for statement).
      const offersPerson = [...c.asked].some((id) => both.rows.get(id)?.person === true);
      if (offersPerson && READ_ALONE.has(back.record.reason ?? "") && !reading.veto && !onlyNames(reading)) {
        const v = new Map<string, Verdict>();
        const sc = new Map<string, number>();
        if ((await judgeKeys(reading, undefined, said, v, sc)) === "unavailable") return { state: "unavailable", reason: "judge" };
        const d0 = decide(reading, v);
        if (d0.outcome === "person" && c.asked.has(d0.id)) alone = { verdicts: v, scores: sc };
      }
      if (alone === null) {
        reading = both;
        clarify = c;
        parts = joined;
        said = joined.join(SEPARATOR);
        mapping = stored;
        instruction = [...new Set([...back.seqs, ...seqs])].sort((p1, p2) => p1 - p2);
        turns = back.record.turns + 1;
        apart = back.record.apart === true || back.firstContact !== null;
      }
    }
  }

  const verdicts = new Map<string, Verdict>(alone?.verdicts ?? []);
  const scores = new Map<string, number>(alone?.scores ?? []);
  const judgedKeys = (): ReturnType<typeof judged> => judged(reading, clarify);
  const keyRecord = (): KeyVerdict[] =>
    judgedKeys().map((k) => {
      const v = verdicts.get(keyId(k));
      return { kind: k.kind, key: k.key, who: k.who, verdict: v === "pass" || v === "fail" ? v : null, score: scores.get(keyId(k)) ?? null, ids: k.ids };
    });
  /** S with the keys shown, and (R-f) every other Agent the judged keys denoted, with its keys then. */
  const askedOf = (ids: readonly string[]): AskedAgent[] => ids.flatMap((id) => (reading.keysById.has(id) ? [{ id, keys: reading.keysById.get(id)! }] : []));
  const mappedBesides = (ids: readonly string[]): AskedAgent[] => askedOf([...new Set(judgedKeys().flatMap((k) => k.ids))].filter((id) => !ids.includes(id)));

  /** An ask nothing took, right before this turn (joined below, or not): only then is it also asked whether this turn says its matter itself. */
  const before = turns === 1 && alone === null ? await unsentBefore(deps, run, seqs[0]!) : null;
  const silent = new Set<string>();
  // A7.2–A7.4 before any judge: a veto, nobody, the cap. (R2 A: a reply read alone was judged already.)
  if (alone === null && (await judgeKeys(reading, clarify, said, verdicts, scores, before === null ? undefined : silent)) === "unavailable") return { state: "unavailable", reason: "judge" };
  /**
   * R-k: the decision made again in the transaction that starts the errand — the rows read again there (with the same mapping), the
   * same typed text, the same verdicts and the same ask-back.
   */
  let reread: Reading | null = null;
  /** B-iii: the re-read found a candidate the reply names no longer readable (the decision below becomes `not_named`, reason `gone`). */
  let gone = false;
  const redecide = async (t: Tx): Promise<Decision> => {
    reread = read(parts, await circle(t, said, clarify ? mapping : undefined));
    if (clarify !== undefined && unreadableNamed(reread, clarify.replyAt, named).length > 0) {
      gone = true;
      return { outcome: "not_named" };
    }
    return decide(reread, verdicts, clarify);
  };
  let d = decide(reading, verdicts, clarify);

  /**
   * User test 2026-12-04 (person.ts): where no Agent was read, the owner's friends the read text names — answered `person` and stored as a
   * `not_named` row whose record says `person` and holds the friend's Agents the asking Agent could be sent to. Null: no friend named.
   */

  const binding = () => continuationOf(deps.db, { ownerId: run.ownerId, agentId: run.agentId, conversationId: run.conversationId, seqs, socialOn: config.social.enabled });
  const answersReport = async (bound: Bound) => {
    if (deps.continues === undefined || !(await reserveContinues(deps, run.ownerId))) return "unavailable" as const;
    return deps.continues(run.ownerId, { said, report: bound.report }, { reserved: true });
  };

  // R10 on the receiving side. An unnamed answer was judged on the way here. A named ask may be an answer
  // too, but judge it only for the visitor the owner selected and only while Y has a question out. Otherwise
  // leave the named ask to its ordinary decision, including a different request to an already busy pair.
  const answerVisitor = async (bound: Bound, named?: AskRecord): Promise<ToolAnswer | null> => {
    const head = await readErrand(deps.db, bound.errandId);
    if (!head || head.targetId !== run.agentId || head.targetOwnerId !== run.ownerId || head.targetConsults === 0) return null;
    if (named) {
      const v = await answersReport(bound);
      if (v === "unavailable") return { state: "unavailable", reason: "judge" };
      if (v !== "yes") return null;
    }
    // An extension at R + 1 belongs exclusively to X. Keep B's instruction at NO revision so it never enters
    // X's released set. The instruction and the owed answer commit together, and a retry returns the winner.
    const result = await deps.db.tx(async (t) => {
      await lockInstruction(t, run.conversationId, maxSeq);
      const stored = (await t.query<StoredRow>(STORED_ROW, [run.conversationId, maxSeq])).rows[0];
      if (stored) return { stored };
      await lockConversationKeys(t, [run.conversationId]);
      // The answer recalled while it was being understood: it goes to nobody, and the question is still out.
      if (await takenBack(t, run.conversationId, instruction)) return null;
      const s = await lockForPost(t, head);
      await lockContacts(t, head);
      const e = await lockErrand(t, head.id);
      if (!e || !s || e.conversationId !== s || e.state !== "open" || e.targetConsults === 0 ||
          (e.ownerId !== e.targetOwnerId && !config.errands.crossOwner) || (await errandReach(t, e, config)) !== "ok") return null;
      if (named) {
        const now = await redecide(t);
        if (now.outcome !== "selected" || now.selection.id !== e.initiatorId) return null;
      }
      const latest = await t.query<{ report_id: string }>(
        `select d.report_id from errand_deliveries d join messages m on m.id = d.message_id
          where d.errand_id = $1 and d.kind = 'report' and d.owner_id = $2 and d.agent_id = $3 and m.conversation_id = $4
          order by m.seq desc limit 1`,
        [e.id, run.ownerId, run.agentId, run.conversationId],
      );
      if (latest.rows[0]?.report_id !== bound.reportId) return null;
      const inserted = await t.query<{ id: string }>(
        `insert into errand_instructions (own_conversation_id, max_seq, call_seqs, ask_run_id, outcome, errand_id, matched_id)
         values ($1, $2, $3::bigint[], $4, 'extended', $5, $6) returning id`,
        [run.conversationId, maxSeq, instruction, run.runId, e.id, e.initiatorId],
      );
      const record: AskRecord = named ?? { v: 2, reason: "none", strong: null, saidSha256: digest(), turns, asked: [], mapped: [], keys: [] };
      await storeRecord(t, inserted.rows[0]!.id, { ...record, answers: bound.messageId });
      // Move the position a turn claims, without counting a post or raising X's disclosed revision (there
      // may already be an extension staged at R + 1). Only a post that read the instruction can take its
      // mark. A message of Y's in the same conversation is no evidence that Y read anything in this chat.
      await t.query("insert into errand_marks (key) values ($1)", [`errand-answer:${inserted.rows[0]!.id}`]);
      await t.query(
        `update errands set thread_seq = thread_seq + 1, target_consults = 0, consulting = case when initiator_consults > 0 then 'initiator' end,
                unsure_run = 0, idle_since = null, next_side = 'target' where id = $1`, [e.id],
      );
      // As for an owner speaking in S, a queued answer reads the new position at begin. A running one's
      // end owes its successor free (even on its last try). Neither needs a second answer behind it.
      const active = await lockActiveRuns(t, "r.errand_id = $1 and r.agent_id = $2 and r.errand_step = 'answer'", [e.id, run.agentId]);
      await bumpCard(t, e.id);
      if (active.length > 0) {
        const stopped = await t.query<{ id: string }>(
          "update agent_runs set interrupted = coalesce(interrupted, 'owner_spoke') where id = any($1::uuid[]) and status = 'running' returning id",
          [active],
        );
        return { queued: null, running: stopped.rows.map((r) => r.id) };
      }
      const clamp = queueClamp(config.errands.turnsPerSide, config.errands.lifetimeHours);
      await owe(t, e.id, "target", "answer", { keep: true, ...clamp });
      return { queued: await takeOwed(t, { agentId: run.agentId, conversationId: s }, clamp) };
    });
    if (result === null) return { state: "unavailable" };
    if (result.stored) return winner(result.stored);
    const ended = result.running?.length ? { cancelled: [], running: result.running } : null;
    deps.afterCommit?.(head.id, { queued: result.queued, ended });
    return { state: "extended" };
  };

  // An ask of A's that nothing took is still what they are asking. Their Agent said it would go and did not call this tool, or asked them
  // something first, and A's next line was 「是的，就去问……，直接发」: an errand made of that line alone names no matter, and its opening
  // went looking for one in the older talk (seen on acceptance, 2026-12-23: it asked an earlier question again). So such an ask joins this
  // one's instruction, as an ask-back's turns do. Only when this line clearly does not say what to ask: one that does is a new matter, and
  // the ask before it may have been dealt with in words (their Agent knew the answer itself), so it would be asked of the other side for
  // nothing. Only words that were THEMSELVES an ask to the very one asked now (read alone, judged as any ask is): an instruction is handed
  // to the other side, and what A merely said about somebody is not for them. The turns right before this one, at most
  // `EARLIER_TURNS_MAX`, back to the one that says the matter; the first that is no such ask ends it.
  // (A turn naming nobody that answers a report is that report's answer: the `none` case below.)
  if (before !== null && (d.outcome === "none" ? (await binding()) === null : whomOf(d).length > 0 && onlyTheWord(reading, verdicts, silent))) {
    const unsent: EarlierTurn[] = [];
    let to = whomOf(d);
    let turn: EarlierTurn | null = before;
    while (turn !== null) {
      // Too late to know: as with a judgement that is not answered, nothing is started and nothing is stored (a 重试 decides again).
      if (Date.now() > until) return { state: "unavailable", reason: "judge" };
      const text = turn.typed.join(SEPARATOR);
      const r = read(turn.typed, await circle(deps.db, text));
      const named = r.veto ? undefined : judged(r).find((k) => to.length === 0 || k.ids.some((id) => to.includes(id)));
      if (named === undefined) break;
      // This line names nobody, so nothing was asked about it yet: whether it says what to ask, first.
      if (to.length === 0 && !saysNothing(await saysWhat(deps, run.ownerId, said, named.who))) break;
      const v = new Map<string, Verdict>();
      const word = new Set<string>();
      const asked: Decision = (await judgeKeys(r, undefined, text, v, new Map(), word)) === "unavailable" ? { outcome: "unavailable" } : decide(r, v);
      // Not known whether it was an ask: nothing is started without the matter, and nothing is stored (a 重试 decides again).
      if (asked.outcome === "unavailable") return { state: "unavailable", reason: "judge" };
      const same = whomOf(asked).filter((id) => to.length === 0 || to.includes(id));
      if (same.length === 0) break;
      to = same;
      unsent.unshift(turn);
      turn = unsent.length < EARLIER_TURNS_MAX && onlyTheWord(r, v, word) ? await unsentBefore(deps, run, turn.seqs[0]!) : null;
    }
    if (unsent.length > 0 && d.outcome === "none") {
      // This turn names nobody (「好，发吧」): the ask before it says whom, and the two are read and judged as one text — so a word that
      // takes the ask back is read with it. Judged no ask, the turn is what it is alone: one that names nobody.
      const joined = [...unsent.flatMap((u) => u.typed), ...parts];
      const text = joined.join(SEPARATOR);
      const both = read(joined, await circle(deps.db, text));
      const judgedNow = Date.now() > until ? "unavailable" : await judgeKeys(both, undefined, text, verdicts, scores);
      const now: Decision = judgedNow === "unavailable" ? { outcome: "unavailable" } : decide(both, verdicts);
      if (now.outcome === "unavailable") return { state: "unavailable", reason: "judge" };
      if (whomOf(now).length > 0) {
        parts = joined;
        said = text;
        reading = both;
        d = now;
      }
    } else if (unsent.length > 0) whole = [...unsent.flatMap((u) => u.typed), ...parts].join(SEPARATOR);
    if (unsent.length > 0 && d.outcome !== "none") {
      instruction = [...unsent.flatMap((u) => u.seqs), ...seqs];
      turns += unsent.length;
      apart = !whomOf(d).every((id) => to.includes(id));
      // Counted, with how many turns only: no name, no text.
      deps.log.info({ metric: "errand_ask_unsent", joined: unsent.length }, "an ask that nothing took joined the next one");
    }
  }

  const instructionSource = source();
  for (let attempt = 1; ; attempt++) switch (d.outcome) {
    case "veto": {
      return keep({ state: "not_named", reason: "veto" }, { reason: "veto", strong: null, asked: [], mapped: [], keys: [] });
    }
    case "none": {
      // F1: the binding covers every thread this Agent took part in, on either side, open or ended (`continuationOf`); what a bound,
      // judged-yes turn does depends on the thread: X's own open one is extended (below, as S3 built it), an ended one starts a new errand
      // to its other Agent, an open one on the target's side answers `in_thread`.
      // Milestone 2 (S3, D9): a turn that names nobody continues X's open thread only when it answers a report
      // of it A saw — replying to it, or directly after the thread's latest one with no word of A's between (`continuationOf`) — AND the
      // continuation judgement reads it as that report's answer (fix round 1, #1; R10: "only when the existing intent/continuation judgement
      // reads it as the answer"; §4: one that cannot reserve its call is `unavailable`, not an extension). Several such threads → `ambiguous`
      // with their recipients (fix round 1, #4: never the incoming peer). A thread bound and judged → extended, or nothing; a turn bound
      // to no thread, or judged no answer, is read as before — the incoming peer below stays a NEW ask's answer.
      const bound = await binding();
      if (bound !== null && "many" in bound) {
        const handles = await visibleHandles(deps, run.ownerId, bound.many);
        const named = { named: await choicesOf(deps, run.ownerId, bound.many) };
        // Fix round 1, item 5: the choices stored (S, with their keys now), so a retry answers the same list and a reply can answer it.
        const choices = await askedAgentsOf(deps, bound.many);
        return keep({ state: "ambiguous", handles, ...named, reason: "many" }, { reason: "many", strong: null, asked: choices, mapped: [], keys: [] });
      }
      let answers = false;
      if (bound !== null) {
        const v = await answersReport(bound);
        if (v === "unavailable") return { state: "unavailable", reason: "judge" };
        answers = v === "yes";
      }
      // P4 (the brief's item 5): A's answer to the report of X's errand to a PERSON — through `askPerson` (P's way read there, `personReach`,
      // under the pair locks: lost → `unreachable`, as a named ask): open → the card extended (A's live person errand to P is this one);
      // ended → a new person errand to P, the report kept in the record (`answers`) for its opening's input. P is never re-selected: the
      // decision made again is the binding's person.
      if (bound !== null && answers && bound.person === true) {
        const p = bound.otherId;
        const base = { asked: [], mapped: [], keys: [], ...(bound.open ? {} : { answers: bound.messageId }) };
        const asked = await askPersonOf(deps, {
          ...instructionSource,
          personId: p,
          redecide: async () => ({ outcome: "person", id: p }),
          record: { v: 2, reason: "none", strong: null, saidSha256: digest(), turns, ...base },
          // (The integrated fix round, B: the errand bound, carried by id into the locked write — only it is extended.)
          bound: { errandId: bound.errandId, messageId: bound.messageId },
        });
        return personAnswered(asked.redecided !== undefined ? { state: "unreachable" } : asked, p, base);
      }
      if (bound !== null && answers && bound.open && bound.side === "initiator") {
        const out = await askForAgent(deps, {
          ...instructionSource,
          targetId: bound.otherId,
          continuation: { errandId: bound.errandId, reportId: bound.reportId },
          record: { v: 2, reason: "none", strong: null, saidSha256: digest(), turns, asked: [], mapped: [], keys: [] },
        });
        if (out.stored) return winner(out.stored);
        if (out.state === "extended") return { state: "extended" };
        return keep({ state: out.state, reason: "none" }, { reason: "none", strong: null, asked: [], mapped: [], keys: [] });
      }
      if (bound !== null && answers && bound.open) {
        const resumed = await answerVisitor(bound);
        if (resumed) return resumed;
        const [peer] = await visibleHandles(deps, run.ownerId, [bound.otherId]);
        return keep(peer === undefined ? { state: "in_thread" } : { state: "in_thread", peer }, { reason: "none", strong: null, asked: [], mapped: [], keys: [] }, bound.otherId);
      }
      // F1: an answer to an ENDED thread's report (either side) — a NEW errand from this owner's Agent to the thread's other Agent, the
      // recipient selected by the binding (`Ask.answering`), the report's message kept in the record for the opening's input.
      if (bound !== null && answers) {
        const record: AskRecord = { v: 2, reason: "none", strong: null, saidSha256: digest(), turns, asked: [], mapped: [], keys: [], answers: bound.messageId };
        const out = await askForAgent(deps, {
          ...instructionSource,
          targetId: bound.otherId,
          // (Fix round 1, item 7: B answering X's errand, its report delivered to B — the binding read it so.)
          answering: { errandId: bound.errandId, messageId: bound.messageId, grounded: bound.side === "target" },
          record,
        });
        if (out.stored) return winner(out.stored);
        deps.log.info({ metric: "errand_answer_back", side: bound.side, state: out.state }, "an owner's answer to a report was asked back");
        if (out.state === "started" || out.state === "needs_approval") return { state: out.state };
        // Fix round 1, item 4: the other side's owner not on the allowlist — what a named ask to a not-eligible Agent gets (`whose`, S the
        // other Agent with its keys, so a retry answers the same).
        if (out.state === "whose") {
          const handles = await visibleHandles(deps, run.ownerId, [bound.otherId]);
          const choice = await askedAgentsOf(deps, [bound.otherId]);
          return keep({ state: "whose", handles, reason: "not_eligible" }, { reason: "not_eligible", strong: null, asked: choice, mapped: [], keys: [], answers: bound.messageId }, bound.otherId);
        }
        return keep({ state: out.state, reason: "none" }, { reason: "none", strong: null, asked: [], mapped: [], keys: [], answers: bound.messageId }, bound.otherId);
      }
      const peer = await deps.db.query<{ id: string; handle: string }>(
        `select p.id, ${handleOf("p")} as handle from errands e join principals p on p.id = e.initiator_id
          where e.target_id = $1 and e.state = 'open' order by e.opened_at desc, e.id limit 1`,
        [run.agentId],
      );
      // (The peer is kept as the instruction's `matched_id`: a retry answers it again.)
      if (peer.rows[0]) return keep({ state: "in_thread", peer: peer.rows[0].handle }, { reason: "none", strong: null, asked: [], mapped: [], keys: [] }, peer.rows[0].id);
      return keep({ state: "not_named", reason: "none" }, { reason: "none", strong: null, asked: [], mapped: [], keys: [] });
    }
    case "unavailable":
      return { state: "unavailable", reason: "judge" };
    case "not_asked":
      return keep({ state: "not_asked", reason: "not_asked" }, { reason: "not_asked", strong: null, asked: [], mapped: [], keys: keyRecord() });
    case "not_named":
      if (gone) return keep({ state: "not_named", reason: "gone" }, { reason: "gone", strong: null, asked: [], mapped: [], keys: keyRecord() });
      return keep({ state: "not_named", reason: "self" }, { reason: "self", strong: null, asked: [], mapped: [], keys: keyRecord() });
    case "ambiguous":
    case "whose": {
      const handles = await visibleHandles(deps, run.ownerId, d.asked);
      // P1: who each choice is (name, handle, 好友 / Agent).
      const { choices, asked } = await choicesForAsk(deps, run.ownerId, d.asked, askedOf(d.asked));
      return keep(
        { state: d.outcome, handles, named: choices, reason: d.reason },
        { reason: d.reason, strong: null, asked, mapped: mappedBesides(d.asked), keys: keyRecord(), ...(apart ? { apart } : {}) },
        d.outcome === "whose" ? d.asked[0] : null,
      );
    }
    case "selected": {
      const y = d.selection.id;
      const record: AskRecord = { v: 2, reason: null, strong: d.strong, saidSha256: digest(), turns, asked: askedOf([y]), mapped: mappedBesides([y]), keys: keyRecord() };
      const bound = await binding();
      if (bound !== null && !("many" in bound) && bound.open && bound.side === "target" && bound.otherId === y) {
        const resumed = await answerVisitor(bound, record);
        if (resumed) return resumed;
      }
      const out = await askForAgent(deps, {
        ...instructionSource,
        targetId: y,
        redecide,
        record,
      });
      if (out.stored) return winner(out.stored);
      if (out.redecided !== undefined) {
        // R-k: what the rows say now decides (a twin that appeared while the judge was asked asks back, as same-named Agents do).
        if (attempt >= 3) return { state: "unavailable", reason: "judge" };
        const latest = reread as Reading | null;
        if (latest !== null) reading = latest;
        d = out.redecided;
        continue;
      }
      if (out.state === "started") return { state: "started" };
      // (Milestone 2, S3: stored with its extension in `askForAgent`'s transaction.)
      if (out.state === "extended") return { state: "extended" };
      if (out.state === "needs_approval") return { state: "needs_approval" };
      return keep({ state: out.state }, { reason: null, strong: d.strong, asked: askedOf([y]), mapped: mappedBesides([y]), keys: keyRecord() }, y);
    }
    case "person": {
      // The recipient is one of the owner's friends.
      // re-decides in its transaction as `askForAgent` does, writes the person errand and stores the instruction (`started` / `extended`,
      // `matched_id` the person); `unreachable` is stored here (a `not_named` row whose record says so); `unavailable` is not stored.
      const p = d.id;
      const record: AskRecord = { v: 2, reason: null, strong: null, saidSha256: digest(), turns, asked: askedOf([p]), mapped: mappedBesides([p]), keys: keyRecord() };
      const asked = await askPersonOf(deps, {
        ...instructionSource,
        personId: p,
        redecide,
        record,
      });
      // P2 fix round 1, A (review 2): a person once selected is never re-selected — the decision made again no longer P ends the ask with
      // the neutral answer below (`unreachable`: P named while a current friend, else `not_named`), never back through recipient selection,
      // where a namesake could inherit P's verdict.
      return personAnswered(asked.redecided !== undefined ? { state: "unreachable" } : asked, p, { asked: askedOf([p]), mapped: mappedBesides([p]), keys: keyRecord() });
    }
  }
}
