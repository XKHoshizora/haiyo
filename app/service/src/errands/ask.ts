import type { FastifyBaseLogger } from "fastify";
import { lockAccount } from "../accounts/store.ts";
import { overLaneLimit } from "../agents/runs.ts";
import { agentModelOf, lockAgents } from "../agents/store.ts";
import type { Config } from "../config.ts";
import { lockConversation } from "../conversations/store.ts";
import type { Db, Tx } from "../db.ts";
import { modelUsable } from "../models/resolve.ts";
import { orderedPair, lockPairs } from "../social/pair.ts";
import { discoverable, reach } from "../social/reach.ts";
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
  log: Pick<FastifyBaseLogger, "info">;
  /** Called after an ask that started an errand has committed: the notes pass (A6a), which takes its lease first. */
  started?: (errandId: string) => void;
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
 * A reply started a minute (agents/runs.ts `STARTED_LAST_MINUTE`, the same text): not one a limit refused, nor one the owner's interjection
 * cancelled before it was admitted.
 */
const STARTED_LAST_MINUTE =
  "purpose = 'reply' and created_at > now() - interval '1 minute' and error is distinct from 'rate_limited' and (error is distinct from 'owner_spoke' or admitted_at is not null)";

/**
 * Calls person `callerId` has made in the last minute on other people's Agents, as agents/runs.ts `calledLastMinute` counts them (the same
 * statement; that function is not exported, and runs.ts is lane B's: see the lane report). Counted under the caller's `accounts` row lock.
 */
async function calledLastMinute(t: Tx, callerId: string): Promise<number> {
  await lockAccount(t, callerId);
  const { rows } = await t.query<{ n: number }>(
    `select (select count(*) from agent_runs where caller_id = $1 and lane <> 'own' and ${STARTED_LAST_MINUTE})::int
          + (select count(*) from deferred_calls where caller_id = $1 and lane = 'others' and accepted_at > now() - interval '1 minute')::int as n`,
    [callerId],
  );
  return rows[0]!.n;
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
 * The ask's one transaction (the tool runs it with no other transaction open; A's own conversation's row is NOT taken, L1). In the lock
 * order: the pair locks of (A, B) and (X, Y) → S's row when the pair has one → both Agents' rows, in one statement → accounts.
 *  0. an instruction stored already for (A's own conversation, `maxSeq`) → its outcome, nothing written (two copies of one ask);
 *  1. X deleted or paused → throws; Y gone (no Agent, deleted), or another owner's Y not discoverable to A and to X → `not_named`;
 *  2. another owner's Y: `crossOwner` off → `not_named`; `reach(X, Y, 'social')`: `ok` goes on, `gone` → `not_named`, `blocked` / `barred`
 *     → `declined`, `no_access` → `unavailable` (A5 replaces this arm with what B's policy gives X, and adds A's daily numbers);
 *  3. Y paused, with no model, or its model not there to call → `unavailable`;
 *  4. the accounts of A and B in id order; the same owner: A's own minute (`overLaneLimit`); else A's calls a minute on others' Agents →
 *     `too_often`;
 *  5. a live thread on the pair, either direction → `busy` (A14, M2, makes X's own open one an extension);
 *  6. the errand `drafting`, `strong` as resolved, no S, the opening owed (`initiator_owed = 'opening'`); the instruction `started` at
 *     revision 0; A's card into the outbox.
 * After commit, `started` → `deps.started(errandId)` (the notes pass). Only step 6 writes.
 */
export async function askAgent(deps: AskDeps, ask: Ask): Promise<AskOutcome> {
  const { config } = deps;
  const owners = await deps.db.query<{ owner_id: string }>("select owner_id from principals where id = $1 and kind = 'agent'", [ask.targetId]);
  const targetOwner = owners.rows[0]?.owner_id;
  if (targetOwner === undefined) return { state: "not_named" };
  const cross = targetOwner !== ask.ownerId;
  const out = await deps.db.tx(async (t): Promise<AskOutcome> => {
    await lockPairs(t, [
      [ask.ownerId, targetOwner],
      [ask.agentId, ask.targetId],
    ]);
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
      if (r === "no_access") return { state: "unavailable" };
    }

    if (y.paused) return { state: "unavailable" };
    const model = agentModelOf(y);
    if (model === null || !(await modelUsable(t, config, { ownerId: y.owner_id, model }))) return { state: "unavailable" };

    for (const id of [...new Set([ask.ownerId, targetOwner])].sort()) await lockAccount(t, id);
    if (cross ? (await calledLastMinute(t, ask.ownerId)) >= config.agentCallerRunsPerMinute : await overLaneLimit(t, ask.ownerId, "own", config)) {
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
    return { state: "started", errandId };
  });
  if (out.state === "started" && out.errandId !== undefined) deps.started?.(out.errandId);
  return out;
}
