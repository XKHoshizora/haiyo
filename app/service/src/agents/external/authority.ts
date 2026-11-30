import type { Queryable, Tx } from "../../db.ts";
import { OWN_KEY_NOMINAL_MICRO } from "../../metering/others.ts";
import type { Askers, Caller, Lane, TriggeredBy } from "../runs.ts";

/**
 * Who authorised an external Agent's run, by which act, and what exactly the act asked it to answer (design 2026-12-01, revision 4,
 * §2.3, ruling C; task S3). An external Agent is a resident under the in-site rules; what this adds is the RECORDED authority the vendors'
 * terms require on a subscription: there only an owner's act makes a run, and the act freezes its ACTIONABLE PART — the conversation's
 * sequences (and revisions) it asks to answer and the caller it answers for — never the context, which stays the Agent's full projection.
 * A call no act covers becomes a 留言 (S4, `ExternalSeam.leaveWaiting`), because of the terms, not privacy.
 *
 * The in-site path never reaches this module's statements: `runs.ts` asks it only for an Agent whose standing says it is external
 * (`standingOf`), and the standing comes from the seam (`ExternalSeam`, `config.external`, wired by S1) or from the Agent row itself
 * (`AgentRow & { external }`, when S1 reads it with the row). With neither, every function here returns the in-site answer and runs.ts
 * makes exactly the statements it made before.
 */

/** `agent_runs.authority` (migration 081): the act, or standing, a run of an external Agent exists by. */
export const AUTHORITIES = [
  "owner_message",
  "owner_errand",
  "owner_release",
  "owner_retry",
  "owner_schedule",
  "owner_interjection",
  "key_standing",
  "hosted_standing",
  "test",
] as const;
export type Authority = (typeof AUTHORITIES)[number];

/** The standings: a run by them is not an owner's act, but others' calls run automatically under them (a key, seen; a hosted vendor). */
export const STANDINGS: ReadonlySet<Authority> = new Set(["key_standing", "hosted_standing"]);

/** `external_agents.form` (§4.5): what the product's experiment earned. Only `full` answers anyone but its owner. */
export type Form = "full" | "owner_only" | "unconfined";

/**
 * What runs.ts needs to know of an external Agent (`external_agents` and its connection, S1's): its family (`hosted`: an MCP assistant
 * the vendor pays for), its declared billing and what the last self-check saw, its form, and whether it is bound (`canReply`, §2.2: a
 * connection of a live generation — unbound, it behaves as an in-site Agent without a model).
 */
export interface ExternalStanding {
  hosted: boolean;
  /** Declared at connect (§8.2); a hosted assistant's is `vendor`. */
  billing: "subscription" | "key" | "vendor";
  /** From the latest self-check (§4.5); `unknown` until one has read it. */
  billingSeen: "subscription" | "key" | "unknown";
  form: Form;
  bound: boolean;
}

/** A call made a 留言 (S4's `external_waiting`), as runs.ts hands it over: the call's identity, whose message, the seqs it carries. */
export interface WaitingCall {
  agent: { id: string; ownerId: string };
  conversationId: string;
  /** The calls (oldest first): one for a fresh call, an assignment's for calls that waited (`takeDeferred`). */
  seqs: readonly number[];
  /** The call's identity (`Caller`): the item's sender is its caller (the person behind a relay; null for nobody). */
  caller: Caller;
  triggeredBy: TriggeredBy;
  askers: Askers;
}

/** What S4 did with a `WaitingCall`: kept (a new item or an append), or refused `too_often` (200 open items, §2.6 Overflow). */
export type WaitingOutcome = "kept" | "too_often";

/**
 * The seam runs.ts reaches external Agents through (`config.external`). Absent — as today, and for every in-site deployment's tests — the
 * trigger, fold, retry and interjection paths are the in-site ones, statement for statement. S1 supplies `standings` (from
 * `external_agents` / `external_connections`), S4 `leaveWaiting` and `appendsLastMinute` (from `external_waiting`).
 */
export interface ExternalSeam {
  /** The standings of those of `agentIds` that are external (an in-site Agent is absent from the map). */
  standings(q: Queryable, agentIds: readonly string[]): Promise<ReadonlyMap<string, ExternalStanding>>;
  /** A call no act covers: a 留言 (S4), in the send's transaction, after access and the caller's minute (§2.6). */
  leaveWaiting(t: Tx, call: WaitingCall): Promise<WaitingOutcome>;
  /** The 留言 appends `callerId` made in the last minute: `calledLastMinute` counts them (§2.6). */
  appendsLastMinute(t: Tx, callerId: string): Promise<number>;
}

/** What carries the seam: runs.ts's `RunLimits` (and the configs built on it) take it as an optional member. */
export interface WithExternal {
  external?: ExternalSeam;
}

/** An Agent object that may carry its standing already (S1 may read it with the row): `null` there means in-site, without a lookup. */
export type MaybeExternal = { id: string; external?: ExternalStanding | null };

const NONE: ReadonlyMap<string, ExternalStanding> = new Map();

/** The standings of `agentIds` through `seam`; none (every Agent in-site) without one, with no statement. */
export async function standingsOf(q: Queryable, agentIds: readonly string[], seam: ExternalSeam | undefined): Promise<ReadonlyMap<string, ExternalStanding>> {
  if (seam === undefined || agentIds.length === 0) return NONE;
  return seam.standings(q, agentIds);
}

/** One Agent's standing: the one it carries (`MaybeExternal`), else the seam's; null for an in-site Agent (no statement without a seam). */
export async function standingOf(q: Queryable, agent: MaybeExternal, seam: ExternalSeam | undefined): Promise<ExternalStanding | null> {
  if (agent.external !== undefined) return agent.external;
  return (await standingsOf(q, [agent.id], seam)).get(agent.id) ?? null;
}

/**
 * Whether the Agent can produce a reply (§2.2 `canReply`, at the `model === null` sites of runs.ts): an in-site Agent while it has a
 * model; an external one while it is bound.
 */
export const canReply = (agent: { model: unknown }, standing: ExternalStanding | null): boolean =>
  standing === null ? agent.model !== null : standing.bound;

/**
 * Whether others' calls on it run without an owner's act (§2.3 Billing verified, §4.5 Forms): a hosted assistant always (the vendor
 * pays); a local product only in the `full` form, declared `key` AND seen `key` by the latest self-check.
 */
export const othersRunAutomatically = (s: ExternalStanding): boolean =>
  s.hosted || (s.form === "full" && s.billing === "key" && s.billingSeen === "key");

/** A call as the authority rules read it: its identity and whose message made it. */
export interface CallIdentity {
  by: Caller;
  triggeredBy: TriggeredBy;
}

/**
 * Whether a call is the owner's own act (§2.3 Folding): a person's message whose sender is the owner — `triggered_by` `human` in the
 * owner's lane (`callerOf` makes a person's call `own` only when its sender is the owner). An Agent's relay is never one, the owner's own
 * Agent's relaying under `behindAgentMessage` = owner included.
 */
export const isOwnerMessage = (call: CallIdentity): boolean => call.triggeredBy === "human" && call.by.lane === "own" && call.by.id !== null;

/**
 * What a call on an external Agent comes to (§2.3's table): `owner_message` for the owner's own message; else, others' calls (and any
 * relay) by the standing — `hosted_standing`, or `key_standing` while `othersRunAutomatically` — else `waiting` (a 留言). `none` for a
 * reply nobody asked for (lane `proactive`: never for an external Agent, §2.7).
 */
export function authorityOfCall(s: ExternalStanding, call: CallIdentity): Authority | "waiting" | "none" {
  if (call.by.lane === "proactive") return "none";
  if (isOwnerMessage(call)) return "owner_message";
  if (s.hosted) return "hosted_standing";
  return othersRunAutomatically(s) ? "key_standing" : "waiting";
}

/**
 * The fold rule (§2.3 Folding) for a call of the run's own identity on an external Agent's queued run (the in-site conditions —
 * `pairsOf`'s `foldable`, the same identity, nothing waiting — hold already): into an `owner_message` run, on a subscription only the
 * owner's own message, on a key or hosted as in-site; into a standing's run, as in-site while the standing still holds; into any other
 * act's run (errand, release, retry, schedule, interjection, test) never — what an act authorised is frozen with it.
 */
export function mayFold(s: ExternalStanding, active: Authority | null, call: CallIdentity): boolean {
  if (active === "owner_message") return othersRunAutomatically(s) || isOwnerMessage(call);
  if (active !== null && STANDINGS.has(active)) return othersRunAutomatically(s);
  return false;
}

/** The frozen ask of a run (§2.3, ruling C), beside the identity its row holds already (caller, lane, askers, errand). */
export interface ActionablePart {
  authority: Authority;
  /** The owner whose act it is; null for a standing. */
  authorisedBy: string | null;
  /** The sequences it is asked to answer (`authorised_seqs`): its `asked` part (§4.3) and `callsSeen`'s pinned calls. */
  seqs: readonly number[];
  /** The revisions shown at the act (a 留言 item's, an errand's), when the act names any. */
  revs?: readonly number[] | null;
  /** The release (S4) a released item's run belongs to. */
  releaseId?: string | null;
}

/** The part of a standing's run: its calls, nobody's act. */
export const standingPart = (authority: Authority, seqs: readonly number[]): ActionablePart => ({ authority, authorisedBy: null, seqs });

/** The part of an owner's act. */
export const ownerPart = (authority: Authority, ownerId: string, seqs: readonly number[], revs: readonly number[] | null = null): ActionablePart => ({
  authority,
  authorisedBy: ownerId,
  seqs,
  revs,
});

/** The part an authority of a call makes (`authorityOfCall` gave a run's). */
export const partOfCall = (authority: Authority, ownerId: string, seqs: readonly number[]): ActionablePart =>
  STANDINGS.has(authority) ? standingPart(authority, seqs) : ownerPart(authority, ownerId, seqs);

/**
 * Records run `runId`'s producer and actionable part (migration 081's columns), in the transaction that queued it. ONE statement, only
 * for an external Agent's run. The seqs are stored sorted, each once.
 */
export async function recordAuthority(t: Tx, runId: string, part: ActionablePart): Promise<void> {
  await t.query(
    `update agent_runs set producer = 'external', authority = $2, authorised_by = $3,
            authorised_seqs = array(select distinct s from unnest($4::bigint[]) as x (s) order by s), authorised_revs = $5::int[], release_id = $6
      where id = $1`,
    [runId, part.authority, part.authorisedBy, [...part.seqs], part.revs ? [...part.revs] : null, part.releaseId ?? null],
  );
}

/** A call folded into external run `runId` (`mayFold` allowed it): its seq joins what the run is asked (`authorised_seqs`). */
export async function authoriseFolded(t: Tx, runId: string, seq: number): Promise<void> {
  await t.query(
    "update agent_runs set authorised_seqs = array(select distinct s from unnest(coalesce(authorised_seqs, '{}'::bigint[]) || $2::bigint) as x (s) order by s) where id = $1",
    [runId, seq],
  );
}

/** A run's recorded part as a retry or an interjection reads it. */
export interface RecordedPart {
  id: string;
  authority: Authority | null;
  seqs: number[] | null;
  revs: number[] | null;
}

/** The recorded authority and part of `runIds` (external runs), by id. */
export async function recordedParts(q: Queryable, runIds: readonly string[]): Promise<Map<string, RecordedPart>> {
  if (runIds.length === 0) return new Map();
  const { rows } = await q.query<{ id: string; authority: Authority | null; seqs: string[] | null; revs: number[] | null }>(
    "select id, authority, authorised_seqs::text[] as seqs, authorised_revs as revs from agent_runs where id = any($1::uuid[])",
    [[...runIds]],
  );
  return new Map(rows.map((r) => [r.id, { id: r.id, authority: r.authority, seqs: r.seqs === null ? null : r.seqs.map(Number), revs: r.revs }]));
}

/**
 * The owner's 重试 of a failed external run (§2.3: `owner_retry` keeps the failed run's actionable part, caller, lane and errand
 * identity): asked what the failed run was asked and still stands — its recorded `authorised_seqs` within `standing` (the calls that stand
 * now, `standingSeqs`), or `standing` itself when nothing was recorded — at its recorded revisions; the owner's act.
 */
export function retryPart(ownerId: string, failed: RecordedPart | undefined, standing: readonly number[]): ActionablePart {
  const asked = failed?.seqs ?? null;
  const seqs = asked === null ? standing : standing.filter((s) => asked.includes(s));
  return ownerPart("owner_retry", ownerId, seqs, failed?.revs ?? null);
}

/**
 * The owner's interjection replacing their own Agent's queued errand run (§2.3's table, runs.ts `interjection`): the replaced run's part
 * and the owner's message (`seq`), the owner's act.
 */
export function interjectionPart(ownerId: string, replaced: RecordedPart | undefined, seq: number): ActionablePart {
  return ownerPart("owner_interjection", ownerId, [...(replaced?.seqs ?? []), seq], replaced?.revs ?? null);
}

/**
 * Whether a retry of a run in `lane` is refused by the Agent's form (§2.3: 仅主人 binds every release — a 重试 of someone else's call is
 * one): in `owner_only` and `unconfined` only the owner's own lane is retried.
 */
export const retryRefusedByForm = (s: ExternalStanding, lane: Lane): boolean => s.form !== "full" && lane !== "own";

/**
 * The group chain's nominal (§2.7 Counting, `chargedSince`): what an external Agent's chains in a group covering messages after seq `since`
 * count toward its chain budget — `OWN_KEY_NOMINAL_MICRO` for each chain (an original call and its retries) in lane `others` whose
 * `source` is `external` and whose persisted billing is `key` or `vendor`; such chains have no usage rows. Authority does not enter.
 * One statement, only for an external Agent.
 */
export async function externalChainNominal(q: Queryable, agentId: string, conversationId: string, since: number): Promise<bigint> {
  const { rows } = await q.query<{ n: string }>(
    `select ($4::bigint * count(distinct coalesce(r.retry_of, r.id)))::text as n
       from agent_runs r
      where r.agent_id = $1 and r.conversation_id = $2 and r.purpose = 'reply' and r.covers_seq > $3
        and r.lane = 'others' and r.source = 'external' and r.billing in ('key', 'vendor')`,
    [agentId, conversationId, since, OWN_KEY_NOMINAL_MICRO.toString()],
  );
  return BigInt(rows[0]!.n);
}

/**
 * Whether members are told an external Agent's run is replying (§2.5): only once it is running (accepted or claimed) — a queued one may
 * wait for a computer that is asleep. An in-site run's state is unchanged.
 */
export const replyingFor = (status: string, producer: string | null | undefined): boolean =>
  producer === "external" ? status === "running" : status === "queued" || status === "running";
