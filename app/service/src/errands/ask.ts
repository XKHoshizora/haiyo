import type { FastifyBaseLogger } from "fastify";
import { calledLastMinute, lockAccounts, overLaneLimit } from "../agents/runs.ts";
import { agentModelOf, lockAgents } from "../agents/store.ts";
import type { Config } from "../config.ts";
import { lockConversation, lockConversationKeys } from "../conversations/store.ts";
import type { Db, Tx } from "../db.ts";
import { modelUsable } from "../models/resolve.ts";
import type { Notifier } from "../push/notify.ts";
import { addContact } from "../social/agent-contacts.ts";
import type { SocialEvents } from "../social/events.ts";
import { orderedPair, lockPairs } from "../social/pair.ts";
import type { Judge } from "../judge/client.ts";
import { handleOf } from "../principals/store.ts";
import { discoverable, discoverableSql, reach } from "../social/reach.ts";
import { intent } from "./judge.ts";
import { threadsReached } from "./limits.ts";
import { reducedText, resolveRecipient, type Resolution } from "./recipient.ts";
import type { AskTool } from "./seams.ts";
import { addDelivery } from "./store.ts";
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
  /** After an ask that made a request to B has committed: B's phone is told someone waits (as the add route does; never waited for). */
  push?: Pick<Notifier, "requestWaiting">;
  /** After an ask that made a request to B has committed: A and B refetch their lists. */
  social?: Pick<SocialEvents, "emit">;
}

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
  /** How Y was resolved (A1): a handle, a name with its owner's, or A's own Agent. */
  strong: boolean;
}

export type AskOutcome = { state: ToolState; errandId?: string };

/**
 * The lock of one instruction (A's own conversation, its highest call seq), for the rest of transaction `t`: every writer of its stored
 * outcome takes it (`askAgent`, the tool's `keep`), so its outcome is decided once. Nothing else takes it.
 */
async function lockInstruction(t: Tx, ownConversationId: string, maxSeq: number): Promise<void> {
  await t.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`errand-instruction:${ownConversationId}:${maxSeq}`]);
}

interface AgentFacts {
  id: string;
  owner_id: string;
  paused: boolean;
  deleted: boolean;
  model_source: "site" | "provider" | null;
  site_model_id: string | null;
  provider_id: string | null;
  provider_model: string | null;
}

/**
 * The ask's one transaction (the tool runs it with no other transaction open; A's own conversation's row is NOT taken for update, L1). In
 * the lock order: the pair locks of (A, B) and (X, Y) → A's own conversation `for key share` (what the inserts' foreign keys take; taken
 * first, conversations/store.ts `lockConversationKeys`) → S's row when the pair has one → both Agents' rows, in one statement → accounts.
 * Before it, one statement: an unknown id, a deleted Agent and another owner's Agent hidden from A or X → `not_named`, with no lock (I-5).
 *  0. an instruction stored already for (A's own conversation, `maxSeq`) → its outcome, nothing written (two copies of one ask);
 *  1. X deleted or paused → throws; Y gone (no Agent, deleted), or another owner's Y not discoverable to A and to X → `not_named`;
 *  2. another owner's Y (A5): `crossOwner` off → `not_named`; `reach(X, Y, 'social')`: `gone` → `not_named`, `blocked` / `barred` →
 *     `declined`; A's daily numbers reached (`threadsReached`: threads that reached `open` today, 10 in all or 2 toward B's Agents) →
 *     `limit`; `ok` goes on; `no_access` → what B's policy gives X now (`policyGives`): let in → goes on, no row written (the post writes
 *     it, A9); a request → made here, `needs_approval` (after commit B is pushed when this ask made it, and A and B refetch); a cooldown →
 *     `declined`;
 *  3. Y paused, with no model, or its model not there to call → `unavailable`;
 *  4. the accounts of A and B in id order; another owner's Y: A's daily numbers read again under A's account row, drafts counted as
 *     promised (`limit`; ruling h: the day's last unit is promised once); the same owner: A's own minute (`overLaneLimit`); else A's calls a minute on others' Agents →
 *     `too_often`;
 *  5. a live thread on the pair, either direction → `busy` (A14, M2, makes X's own open one an extension);
 *  6. the errand `drafting`, `strong` as resolved, no S, the opening owed (`initiator_owed = 'opening'`); the instruction `started` at
 *     revision 0; A's card into the outbox.
 * After commit, `started` → `deps.started(errandId)` (the notes pass). Only step 6 writes, and step 2's request with its instruction
 * (`needs_approval`, stored in the same transaction: finding 11 of the block 2 review).
 */
export async function askAgent(deps: AskDeps, ask: Ask): Promise<AskOutcome> {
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
  const out = await deps.db.tx(async (t): Promise<AskOutcome> => {
    const got = await inTx(t);
    // `needs_approval` is stored IN THIS transaction (finding 11): the request made to B (step 2's one write) and the instruction's
    // outcome commit together, so no crash between them can leave an instruction that a retry, once B approved, would start an errand
    // from without A asking again. (`started` is stored with its errand below; the other refusals write nothing here and are stored by the
    // tool, `keep`; a stored outcome found again changes nothing.)
    if (got.state === "needs_approval") {
      await t.query(
        `insert into errand_instructions (own_conversation_id, max_seq, call_seqs, ask_run_id, outcome, matched_id)
         values ($1, $2, $3::bigint[], $4, $5, $6) on conflict (own_conversation_id, max_seq) do nothing`,
        [ask.ownConversationId, ask.maxSeq, ask.callSeqs, ask.runId, got.state, ask.targetId],
      );
    }
    return got;
  });
  async function inTx(t: Tx): Promise<AskOutcome> {
    requestMade = false;
    created = false;
    // Every writer of this instruction's outcome, one after the other (fix round 1, I-3): a copy that stores a refusal (`keep`) cannot
    // commit between this transaction's lookup of a stored outcome and its insert. Taken first: only copies of this instruction take it.
    await lockInstruction(t, ask.ownConversationId, ask.maxSeq);
    await lockPairs(t, [
      [ask.ownerId, targetOwner],
      [ask.agentId, ask.targetId],
    ]);
    // The rows this transaction will insert point at A's own conversation (`errands`, `errand_instructions`): the key share those inserts
    // take is taken HERE, before any Agent's row (fix round 1, I-1). A pause or delete of X holds that conversation `for update` and then
    // asks for X's row (agents/store.ts `lockAgent`); taken after X's row, the two would wait on each other.
    await lockConversationKeys(t, [ask.ownConversationId]);
    const [lo, hi] = orderedPair(ask.agentId, ask.targetId);
    const social = await t.query<{ conversation_id: string }>("select conversation_id from social_pairs where a_id = $1 and b_id = $2", [lo, hi]);
    if (social.rows[0]) await lockConversation(t, social.rows[0].conversation_id);
    await lockAgents(t, [ask.agentId, ask.targetId]);

    const stored = await t.query<{ outcome: StoredOutcome; errand_id: string | null }>(
      "select outcome, errand_id from errand_instructions where own_conversation_id = $1 and max_seq = $2",
      [ask.ownConversationId, ask.maxSeq],
    );
    if (stored.rows[0]) return { state: stored.rows[0].outcome, ...(stored.rows[0].errand_id ? { errandId: stored.rows[0].errand_id } : {}) };

    const facts = await t.query<AgentFacts>(
      `select a.principal_id as id, p.owner_id, a.paused, a.deleted_at is not null as deleted, a.model_source, a.site_model_id, a.provider_id, a.provider_model
         from agents a join principals p on p.id = a.principal_id where a.principal_id = any($1::uuid[])`,
      [[ask.agentId, ask.targetId]],
    );
    const x = facts.rows.find((r) => r.id === ask.agentId);
    const y = facts.rows.find((r) => r.id === ask.targetId);
    if (!x || x.deleted || x.paused || x.owner_id !== ask.ownerId) throw new Error("errands: the asking Agent cannot ask now");
    if (!y || y.deleted) return { state: "not_named" };
    if (cross && !((await discoverable(t, y.id, ask.ownerId, config)) && (await discoverable(t, y.id, x.id, config)))) return { state: "not_named" };

    if (cross) {
      if (!config.errands.crossOwner) return { state: "not_named" };
      const r = await reach(t, x.id, y.id, "social", config);
      if (r === "gone") return { state: "not_named" };
      if (r === "blocked" || r === "barred") return { state: "declined" };
      if (await threadsReached(t, config, ask.ownerId, targetOwner, new Date())) return { state: "limit" };
      if (r === "no_access") {
        const given = await policyGives(t, config, x.id, y.id);
        if (given === "not_named" || given === "declined") return { state: given };
        if (given !== "let_in") {
          requestMade = given.created;
          return { state: "needs_approval" };
        }
      }
    }

    if (y.paused) return { state: "unavailable" };
    const model = agentModelOf(y);
    if (model === null || !(await modelUsable(t, config, { ownerId: y.owner_id, model }))) return { state: "unavailable" };

    await lockAccounts(t, [ask.ownerId, targetOwner]);
    // A's daily numbers again, now under A's account row (every ask of A's takes it before its draft; ruling h): two asks on different
    // pairs cannot both take the day's last unit (the draft this transaction writes counts as promised for the next).
    if (cross && (await threadsReached(t, config, ask.ownerId, targetOwner, new Date()))) return { state: "limit" };
    if (cross ?(await calledLastMinute(t, ask.ownerId)) >= config.agentCallerRunsPerMinute : await overLaneLimit(t, ask.ownerId, "own", config)) {
      return { state: "too_often" };
    }

    const live = await t.query(
      `select 1 from errands where least(initiator_id, target_id) = $1 and greatest(initiator_id, target_id) = $2 and state in ('drafting', 'holding', 'open')`,
      [lo, hi],
    );
    if ((live.rowCount ?? 0) > 0) return { state: "busy" };

    const inserted = await t.query<{ id: string }>(
      `insert into errands (owner_id, initiator_id, target_id, target_owner_id, own_conversation_id, strong, state, initiator_owed)
       values ($1, $2, $3, $4, $5, $6, 'drafting', 'opening') returning id`,
      [ask.ownerId, x.id, y.id, targetOwner, ask.ownConversationId, ask.strong],
    );
    const errandId = inserted.rows[0]!.id;
    await t.query(
      `insert into errand_instructions (own_conversation_id, max_seq, call_seqs, ask_run_id, outcome, errand_id, revision, matched_id)
       values ($1, $2, $3::bigint[], $4, 'started', $5, 0, $6)`,
      [ask.ownConversationId, ask.maxSeq, ask.callSeqs, ask.runId, errandId, y.id],
    );
    await addDelivery(t, { errandId, ownerId: ask.ownerId, agentId: x.id, kind: "card" });
    created = true;
    return { state: "started", errandId };
  }
  if (created && out.errandId !== undefined) deps.started?.(out.errandId);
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
 * waiting already, nothing changed); a cooldown → `declined`, rolled back; anything else (`not_found`, `is_yours`) → `not_named`.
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
const isStored = (s: ToolState): s is StoredOutcome => STORED.has(s);

/** What a turn after one of these outcomes reads of that turn too. */
const READ_BACK: ReadonlySet<StoredOutcome> = new Set<StoredOutcome>(["ambiguous", "whose", "not_named"]);

/** The asking run as its row has it. */
interface AskingRun {
  conversation_id: string;
  agent_id: string;
  owner_id: string;
  caller_id: string | null;
  lane: string;
  call_seqs: string[];
  own: boolean;
}

/** The text of A's text messages at `seqs` of conversation `conversationId`, in order: A's typed words, nothing else (no file, no quote of another message, no one else's). */
async function typedBy(deps: AskDeps, conversationId: string, ownerId: string, seqs: readonly number[]): Promise<string[]> {
  const { rows } = await deps.db.query<{ text: string | null }>(
    "select body ->> 'text' as text from messages where conversation_id = $1 and seq = any($2::bigint[]) and sender_id = $3 and kind = 'text' order by seq",
    [conversationId, seqs, ownerId],
  );
  return rows.map((r) => r.text ?? "");
}

type ToolAnswer = Awaited<ReturnType<AskTool>>;

/**
 * The ask tool (the `AskTool` seam; the tool itself, `ask_agent()`, is lane B's B1): what one asking run's `ask_agent()` comes to. The run
 * must be a reply in X's own conversation, lane `own`, called by A (X's owner), with calls; anything else throws. Then, in order:
 *  - `ERRANDS.enabled` off → `unavailable`;
 *  - an instruction stored for (this own conversation, the run's highest call seq) → its outcome again (an automatic retry, 重试, a second
 *    call of the same run);
 *  - `onlyOwners` set without A → `not_named`;
 *  - A1 on the reduced text of A's messages of the run's calls; when it names nobody, and the conversation's latest instruction was
 *    `ambiguous`, `whose` or `not_named` and belongs to the turn just before (no message of A's between, and X's reply to it reached A: a
 *    message of X's after it), that turn's own words are read with this one's (one turn back, never more): one match goes on — the
 *    instruction is then BOTH turns (its call seqs), two are `ambiguous`, anything else is nobody;
 *  - nobody, and X the target of an open thread → `in_thread` with the peer's handle; nobody → `not_named` (a continuation is A14's, M2);
 *  - two or more → `ambiguous` with their handles; `whose` → `whose` with the handle;
 *  - one → `intent` (A2): `no` → `not_asked`, `unavailable` → `unavailable`; `yes` → `askAgent` (A3).
 * Only terminal outcomes are stored (X23); `started` by `askAgent` itself, in its transaction. A stored outcome is answered whole
 * (`storedAnswer`: an `ambiguous` with its handles, a `whose` with its handle, an `in_thread` with its peer). The same instruction asked
 * twice at once is decided once (fix round 1, I-3): copies in this process share one decision (one judge call); every writer of its outcome
 * in any process holds its lock (`lockInstruction`). Counted `errand_gate {state}`, once a call.
 */
export function createAskTool(deps: AskToolDeps): AskTool {
  /** The decisions under way in this process, by instruction (A's own conversation and its highest call seq). */
  const deciding = new Map<string, Promise<ToolAnswer>>();
  return async (run) => {
    const found = await deps.db.query<AskingRun>(
      `select r.conversation_id, r.agent_id, r.owner_id, r.caller_id, r.lane, r.call_seqs::text[] as call_seqs,
              exists (select 1 from agent_conversations ac where ac.agent_id = r.agent_id and ac.conversation_id = r.conversation_id) as own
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
    const seqs = r.call_seqs.map(Number);
    const key = `${run.conversationId}:${Math.max(...seqs)}`;
    let decision = deciding.get(key);
    if (decision === undefined) {
      decision = decide(deps, run, seqs).finally(() => deciding.delete(key));
      deciding.set(key, decision);
    }
    const answer = await decision;
    deps.log.info({ metric: "errand_gate", state: answer.state }, "an errand was asked for");
    return answer;
  };
}

/** A stored instruction as `storedAnswer` reads it. */
interface StoredRow {
  outcome: StoredOutcome;
  matched_id: string | null;
  call_seqs: string[];
}

/**
 * A stored outcome answered whole: `whose` with its Agent's handle and `in_thread` with its peer's (both stored as `matched_id`);
 * `ambiguous` with the handles its words name now (its call seqs read again — `errand_instructions` has no column for them: the lane
 * report's need; the same words and the same Agents name the same handles); anything else its state.
 */
async function storedAnswer(deps: AskToolDeps, run: Parameters<AskTool>[0], row: StoredRow): Promise<ToolAnswer> {
  const handleOfId = async (id: string): Promise<string | undefined> =>
    (await deps.db.query<{ handle: string }>(`select ${handleOf("p")} as handle from principals p where p.id = $1`, [id])).rows[0]?.handle;
  if ((row.outcome === "whose" || row.outcome === "in_thread") && row.matched_id !== null) {
    const handle = await handleOfId(row.matched_id);
    if (handle === undefined) return { state: row.outcome };
    return row.outcome === "whose" ? { state: "whose", handles: [handle] } : { state: "in_thread", peer: handle };
  }
  if (row.outcome === "ambiguous") {
    const reduced = reducedText(await typedBy(deps, run.conversationId, run.ownerId, row.call_seqs.map(Number)));
    const r = await resolveRecipient(deps.db, deps.config, { ownerId: run.ownerId, agentId: run.agentId, reduced });
    return { state: "ambiguous", handles: "many" in r ? r.many : [] };
  }
  return { state: row.outcome };
}

async function decide(deps: AskToolDeps, run: Parameters<AskTool>[0], seqs: number[]): Promise<ToolAnswer> {
  const { config } = deps;
  if (!config.errands.enabled) return { state: "unavailable" };
  const maxSeq = Math.max(...seqs);
  const minSeq = Math.min(...seqs);
  const STORED_ROW = "select outcome, matched_id, call_seqs::text[] as call_seqs from errand_instructions where own_conversation_id = $1 and max_seq = $2";
  const already = (await deps.db.query<StoredRow>(STORED_ROW, [run.conversationId, maxSeq])).rows[0];
  if (already !== undefined) return storedAnswer(deps, run, already);

  /** The instruction's call seqs: this turn's, or with the turn read back, both turns' (what the notes pass and the card read, I-2). */
  let instruction = seqs;

  /**
   * Stores a terminal outcome for this instruction under its lock (`lockInstruction`: never between another copy's lookup and its insert)
   * — a copy that stored first keeps its outcome — and answers what is stored, whole.
   */
  const keep = async (answer: ToolAnswer, matchedId: string | null = null): Promise<ToolAnswer> => {
    if (!isStored(answer.state)) return answer;
    const row = await deps.db.tx(async (t) => {
      await lockInstruction(t, run.conversationId, maxSeq);
      await t.query(
        `insert into errand_instructions (own_conversation_id, max_seq, call_seqs, ask_run_id, outcome, matched_id)
         values ($1, $2, $3::bigint[], $4, $5, $6) on conflict (own_conversation_id, max_seq) do nothing`,
        [run.conversationId, maxSeq, instruction, run.runId, answer.state, matchedId],
      );
      return (await t.query<StoredRow>(STORED_ROW, [run.conversationId, maxSeq])).rows[0]!;
    });
    return row.outcome === answer.state && row.matched_id === matchedId ? answer : storedAnswer(deps, run, row);
  };

  const listed = config.errands.onlyOwners;
  if (listed.length > 0 && !listed.some((id) => id.toLowerCase() === run.ownerId.toLowerCase())) return keep({ state: "not_named" });

  const resolveOn = async (texts: string[]): Promise<{ reduced: string; r: Resolution }> => {
    const reduced = reducedText(texts);
    return { reduced, r: await resolveRecipient(deps.db, config, { ownerId: run.ownerId, agentId: run.agentId, reduced }) };
  };
  const texts = await typedBy(deps, run.conversationId, run.ownerId, seqs);
  let { reduced, r } = await resolveOn(texts);

  if ("none" in r) {
    // The turn before: its OWN words (its asking run's calls, never what it read back itself: one turn back, never more); read back only
    // when A wrote nothing between and X's reply to it reached A (a message of X's after it: a refusal A never saw asked nothing).
    const previous = await deps.db.query<{ outcome: StoredOutcome; turn_seqs: string[] | null; between: boolean; replied: boolean }>(
      `select i.outcome, (select r.call_seqs::text[] from agent_runs r where r.id = i.ask_run_id) as turn_seqs,
              exists (select 1 from messages m where m.conversation_id = i.own_conversation_id and m.sender_id = $3 and m.seq > i.max_seq and m.seq < $2) as between,
              exists (select 1 from messages m where m.conversation_id = i.own_conversation_id and m.sender_id = $4 and m.seq > i.max_seq and m.seq < $2) as replied
         from errand_instructions i where i.own_conversation_id = $1 and i.max_seq < $2
        order by i.max_seq desc limit 1`,
      [run.conversationId, minSeq, run.ownerId, run.agentId],
    );
    const p = previous.rows[0];
    if (p && READ_BACK.has(p.outcome) && !p.between && p.replied && p.turn_seqs !== null) {
      const before = p.turn_seqs.map(Number);
      const back = await resolveOn([...(await typedBy(deps, run.conversationId, run.ownerId, before)), ...texts]);
      if ("one" in back.r || "many" in back.r) {
        ({ reduced, r } = back);
        instruction = [...new Set([...before, ...seqs])].sort((p1, p2) => p1 - p2);
      }
    }
  }

  if ("none" in r) {
    const peer = await deps.db.query<{ id: string; handle: string }>(
      `select p.id, ${handleOf("p")} as handle from errands e join principals p on p.id = e.initiator_id
        where e.target_id = $1 and e.state = 'open' order by e.opened_at desc, e.id limit 1`,
      [run.agentId],
    );
    // (The peer is kept as the instruction's `matched_id`: a retry answers it again.)
    if (peer.rows[0]) return keep({ state: "in_thread", peer: peer.rows[0].handle }, peer.rows[0].id);
    return keep({ state: "not_named" });
  }
  if ("many" in r) return keep({ state: "ambiguous", handles: r.many });
  if ("whose" in r) {
    const handle = await deps.db.query<{ handle: string }>(`select ${handleOf("p")} as handle from principals p where p.id = $1`, [r.whose]);
    return keep({ state: "whose", handles: [handle.rows[0]!.handle] }, r.whose);
  }

  const one = r.one;
  const asked = await intent(deps, run.ownerId, reduced, one.span);
  if (asked === "unavailable") return { state: "unavailable" };
  if (asked === "no") return keep({ state: "not_asked" }, one.id);
  const out = await askAgent(deps, {
    ownerId: run.ownerId,
    agentId: run.agentId,
    targetId: one.id,
    ownConversationId: run.conversationId,
    runId: run.runId,
    maxSeq,
    callSeqs: instruction,
    strong: one.strong,
  });
  if (out.state === "started") return { state: "started" };
  return keep({ state: out.state }, one.id);
}
