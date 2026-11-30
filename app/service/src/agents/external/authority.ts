import type { Queryable, Tx } from "../../db.ts";
import type { ErrandStep, ReportKind } from "../../errands/types.ts";
import { OWN_KEY_NOMINAL_MICRO } from "../../metering/others.ts";
import type { Askers, Caller, TriggeredBy } from "../runs.ts";

/**
 * Who authorised an external Agent's run, by which act, and what exactly the act asked it to answer (design 2026-12-01, revision 4,
 * §2.3, ruling C; task S3). An external Agent is a resident under the in-site rules; what this adds is the RECORDED authority the vendors'
 * terms require on a subscription: there only an owner's act makes a run, and the act freezes its ACTIONABLE PART — the conversation's
 * sequences (and revisions) it asks to answer and the caller it answers for — never the context, which stays the Agent's full projection.
 * A call no act covers becomes a 留言 (S4, `ExternalSeam.leaveWaiting`), because of the terms, not privacy.
 *
 * The in-site path never reaches this module's statements: `runs.ts` asks it only for an Agent whose standing says it is external, and the
 * standing is a VALUE handed in — on the Agent's row (`WithStanding.external`, which S1's `lockAgent` selects with the row it locks), or
 * spliced into a query runs.ts makes anyway (`ExternalSeam.standingSql`) — never a statement of its own. Without the seam
 * (`config.external`) every function here returns the in-site answer and runs.ts makes exactly the statements it made before.
 *
 * Columns (S1's migration, §2.1, now numbered 083), all on `agent_runs`: `producer`, `authority`, `authorised_by`, `authorised_seqs`,
 * `authorised_revs`, `release_id`, `billing`, `offered_at`; and two this task needs that §2.1 does not name (fix round 1): `standing_seqs
 * bigint[]` (the calls folded into an owner's act's run that relied on the Agent's standing, not on the act: findings 2) and
 * `interjected_seq bigint` (on an errand run cancelled by its owner's words: the message of the owner's act its replacement carries).
 */

/** `agent_runs.authority`: the act, or standing, a run of an external Agent exists by. */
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
export type StandingAuthority = "key_standing" | "hosted_standing";
export const STANDINGS: ReadonlySet<Authority> = new Set<Authority>(["key_standing", "hosted_standing"]);
const isStanding = (a: string | null): a is StandingAuthority => a === "key_standing" || a === "hosted_standing";

/** What a call itself comes to (`authorityOfCall`): the owner's own message, or a standing. */
export type CallAuthority = "owner_message" | StandingAuthority;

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

const BILLINGS = new Set(["subscription", "key", "vendor"]);
const SEEN = new Set(["subscription", "key", "unknown"]);
const FORMS = new Set(["full", "owner_only", "unconfined"]);

/**
 * A standing as `ExternalSeam.standingSql` yields it (a `jsonb` object of `ExternalStanding`'s fields, or null for an in-site Agent),
 * checked: anything else is S1's bug, thrown.
 */
export function parseStanding(v: unknown): ExternalStanding | null {
  if (v === null || v === undefined) return null;
  const s = v as Record<string, unknown>;
  if (typeof s.hosted !== "boolean" || typeof s.bound !== "boolean" || !BILLINGS.has(s.billing as string) || !SEEN.has(s.billingSeen as string) || !FORMS.has(s.form as string)) {
    throw new Error("external: a standing that is not one");
  }
  return { hosted: s.hosted, billing: s.billing as ExternalStanding["billing"], billingSeen: s.billingSeen as ExternalStanding["billingSeen"], form: s.form as Form, bound: s.bound };
}

/** The errand a 留言 answers for (§2.3 Identity kept: a late report owed to an external X keeps its errand identity), as S7 hands it over. */
export interface WaitingErrand {
  id: string;
  step: ErrandStep;
  report: ReportKind | null;
  turn: number | null;
  revision: number | null;
}

/** A call made a 留言 (S4's `external_waiting`), as it is handed over: the call's identity, whose message, the seqs it carries. */
export interface WaitingCall {
  agent: { id: string; ownerId: string };
  conversationId: string;
  /** The calls (oldest first): one for a fresh call, an assignment's for calls that waited (`takeDeferred`), a run's at its offer. */
  seqs: readonly number[];
  /** The call's identity (`Caller`): the item's sender is its caller (the person behind a relay; null for nobody). */
  caller: Caller;
  triggeredBy: TriggeredBy;
  askers: Askers;
  /** The errand identity it keeps (S7's late report on a subscription, §2.3); null for every call runs.ts hands over. */
  errand: WaitingErrand | null;
}

/** The owner's notice of a 留言 S4 stored in the send's transaction (§2.6), pushed after commit (`ExternalSeam.pushAfterCommit`). */
export interface WaitingNotice {
  ownerId: string;
  agentId: string;
  /** S4's `external_waiting` row. */
  itemId: string;
}

/**
 * What S4 did with a `WaitingCall`: kept (a new item or an append; `notice` the owner's notice it stored, to push after commit, null when
 * none is due), or refused `too_often` (200 open items, §2.6 Overflow).
 */
export type WaitingResult = { outcome: "kept"; notice: WaitingNotice | null } | { outcome: "too_often" };

/**
 * The seam runs.ts reaches external Agents through (`config.external`). Absent — as today, and for every in-site deployment's tests — the
 * trigger, fold, retry and interjection paths are the in-site ones, statement for statement.
 */
export interface ExternalSeam {
  /**
   * S1: a SQL expression (a correlated subquery over `external_agents` and `external_connections`) yielding the standing of the Agent
   * whose id is the SQL expression `agentId` — a `jsonb` object of `ExternalStanding`'s fields — or null for an in-site Agent. Spliced into
   * statements runs.ts makes anyway (`groupRuns`, `triggerFromAgent`'s targets, `interjection`'s cancelled runs); S1's `lockAgent` selects
   * the same expression with the row it locks and sets `AgentRow.external` (`WithStanding`). Never a statement of its own.
   */
  standingSql(agentId: string): string;
  /** S4: a call no act covers made a 留言, in the send's transaction, after access and the caller's minute (§2.6). */
  leaveWaiting(t: Tx, call: WaitingCall): Promise<WaitingResult>;
  /** S4: the 留言 appends `callerId` made in the last minute (`calledLastMinute` counts them, §2.6). */
  appendsLastMinute(t: Tx, callerId: string): Promise<number>;
  /** S4: after commit, the owner's notices of the 留言 kept (§2.6 "pushed after commit"); runs.ts's `actOnTriggered` calls it. */
  pushAfterCommit(notices: readonly WaitingNotice[]): void;
}

/** What carries the seam: runs.ts's `RunLimits` (and the configs built on it) take it as an optional member. */
export interface WithExternal {
  external?: ExternalSeam;
}

/**
 * An Agent object as S1's `lockAgent` returns it once the seam is wired: `external` its standing, null for an in-site Agent. Absent
 * (`undefined`) only where no seam is given.
 */
export interface WithStanding {
  external?: ExternalStanding | null;
}

/**
 * The standing of `agent`, a value handed in with its row (`WithStanding`): null without a seam (every Agent in-site, no statement). With
 * a seam the row must carry it — S1's `lockAgent` selects it — and a row that does not is a wiring error, thrown (never looked up here:
 * a lookup would be a statement more, before or after the row lock, on every in-site path).
 */
export function standingOf(agent: { id: string } & WithStanding, seam: ExternalSeam | undefined): ExternalStanding | null {
  if (seam === undefined) return null;
  if (agent.external === undefined) throw new Error("external: the seam is given but the Agent's row carries no standing (S1's lockAgent)");
  return agent.external;
}

/**
 * §2.2 `canReply(agent)` — THE one signature (S1's `kind.ts` re-exports it; `errands/ask.ts:257` calls it): whether the Agent can produce
 * a reply — an in-site Agent while it has a model, an external one (`agent.external` a standing) while it is bound.
 */
export const canReply = (agent: { model: unknown } & WithStanding): boolean =>
  agent.external === undefined || agent.external === null ? agent.model !== null : agent.external.bound;

/**
 * Whether others' calls on it run without an owner's act (§2.3 Billing verified, §4.5 Forms): a hosted assistant always (the vendor
 * pays); a local product only in the `full` form, declared `key` AND seen `key` by the latest self-check.
 */
export const othersRunAutomatically = (s: ExternalStanding): boolean =>
  s.hosted || (s.form === "full" && s.billing === "key" && s.billingSeen === "key");

/** The Agent's standing as an authority: `hosted_standing` for a hosted assistant, else `key_standing` (whether it holds is another matter). */
export const standingAuthority = (s: ExternalStanding): StandingAuthority => (s.hosted ? "hosted_standing" : "key_standing");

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
export function authorityOfCall(s: ExternalStanding, call: CallIdentity): CallAuthority | "waiting" | "none" {
  if (call.by.lane === "proactive") return "none";
  if (isOwnerMessage(call)) return "owner_message";
  return othersRunAutomatically(s) ? standingAuthority(s) : "waiting";
}

/** What a fold rests on: the run's own authority (`act`), or the Agent's standing beside an owner's act (`standing`, `standing_seqs`). */
export type FoldBasis = "act" | "standing";

/** An external run as the fold rule reads it: its recorded authority, and whether it was offered (§2.4: then it takes no more). */
export interface FoldTarget {
  authority: Authority | null;
  offered: boolean;
}

/**
 * The fold rule (§2.3 Folding) for a call of the run's own identity on an external Agent's queued run (the in-site conditions — `pairsOf`'s
 * `foldable`, the same identity, nothing waiting — hold already): what the fold rests on, or null — then the call waits.
 * - An offered run is still active, but takes nothing more: what it was offered is what it answers.
 * - Into an `owner_message` run: the owner's own message as the act (`act`); a relay of the owner's own identity only while the standing
 *   holds (key seen, hosted), and recorded as resting on it (`standing`) so that it is never taken for the owner's act — on a subscription
 *   it is a 留言, never folded.
 * - Into a standing's run: a call that the SAME standing covers now (`act`); a key's never satisfies a hosted one's, nor the other way.
 * - Into any other act's run (errand, release, retry, schedule, interjection, test), or none recorded: never — what an act authorised is
 *   frozen with it.
 */
export function mayFold(s: ExternalStanding, target: FoldTarget, call: CallIdentity): FoldBasis | null {
  if (target.offered) return null;
  const own = authorityOfCall(s, call);
  if (target.authority === "owner_message") {
    if (own === "owner_message") return "act";
    return isStanding(own) ? "standing" : null;
  }
  if (isStanding(target.authority)) return own === target.authority ? "act" : null;
  return null;
}

/** One sequence an act asks to answer, with the revision it was shown at (an item's, an errand's), or null for a message. */
export interface AskedItem {
  seq: number;
  rev: number | null;
}

/** The frozen ask of a run (§2.3, ruling C), beside the identity its row holds already (caller, lane, askers, errand). */
export interface ActionablePart {
  authority: Authority;
  /** The owner whose act it is; null for a standing. */
  authorisedBy: string | null;
  /** What the authority covers (`authorised_seqs`, `authorised_revs`, aligned): its `asked` part (§4.3) and `callsSeen`'s pinned calls. */
  items: readonly AskedItem[];
  /** Calls asked beside an owner's act that rest on the Agent's standing (`standing_seqs`, `FoldBasis` `standing`), checked before the offer. */
  standing: readonly number[];
  /** The release (S4) a released item's run belongs to (`owner_release`; a schedule's tick when it makes one). */
  releaseId: string | null;
}

const messages = (seqs: readonly number[]): AskedItem[] => seqs.map((seq) => ({ seq, rev: null }));
const OWNER_ACTS: ReadonlySet<Authority> = new Set<Authority>(["owner_message", "owner_errand", "owner_retry", "owner_interjection"]);

function mustOwner(ownerId: string | null | undefined): string {
  if (typeof ownerId !== "string" || ownerId === "") throw new Error("external: an owner's act without its owner");
  return ownerId;
}

/** The part of a standing's run: its calls, nobody's act. Only `key_standing` / `hosted_standing`. */
export function standingPart(authority: StandingAuthority, seqs: readonly number[]): ActionablePart {
  if (!isStanding(authority)) throw new Error(`external: ${String(authority)} is no standing`);
  return { authority, authorisedBy: null, items: messages(seqs), standing: [], releaseId: null };
}

/**
 * The part of an owner's act that names no release: `owner_message`, `owner_errand`, `owner_retry`, `owner_interjection` (a release, a
 * schedule and the test turn have their own constructors). `standing`: calls beside it resting on the standing (`owner_message` only).
 */
export function ownerPart(
  authority: "owner_message" | "owner_errand" | "owner_retry" | "owner_interjection",
  ownerId: string,
  items: readonly AskedItem[],
  standing: readonly number[] = [],
): ActionablePart {
  if (!OWNER_ACTS.has(authority)) throw new Error(`external: ${String(authority)} is not an owner's act of this kind`);
  if (standing.length > 0 && authority !== "owner_message") throw new Error("external: only an owner's message has calls beside it on a standing");
  return { authority, authorisedBy: mustOwner(ownerId), items: [...items], standing: [...standing], releaseId: null };
}

/** 让它处理 / 全部让它处理 (S4): `owner_release`, the owner's, with its release, the listed items at the revisions shown. */
export function releasePart(ownerId: string, releaseId: string, items: readonly AskedItem[]): ActionablePart {
  if (typeof releaseId !== "string" || releaseId === "") throw new Error("external: a release without its release id");
  return { authority: "owner_release", authorisedBy: mustOwner(ownerId), items: [...items], standing: [], releaseId };
}

/** A schedule's tick (S4): `owner_schedule`, the owner's, the items open then at their revisions; its release when the tick makes one. */
export function schedulePart(ownerId: string, releaseId: string | null, items: readonly AskedItem[]): ActionablePart {
  return { authority: "owner_schedule", authorisedBy: mustOwner(ownerId), items: [...items], standing: [], releaseId };
}

/** The test turn at connect (S2): `test`, the owner's. */
export function testPart(ownerId: string, seqs: readonly number[]): ActionablePart {
  return { authority: "test", authorisedBy: mustOwner(ownerId), items: messages(seqs), standing: [], releaseId: null };
}

/** The part a call's authority makes (`authorityOfCall` gave a run's): the owner's message, or a standing; `standing` beside the former. */
export function callPart(authority: CallAuthority, ownerId: string, seqs: readonly number[], standing: readonly number[] = []): ActionablePart {
  return isStanding(authority) ? standingPart(authority, seqs) : ownerPart(authority, ownerId, messages(seqs), standing);
}

/**
 * The items sorted by seq, each seq once, each keeping its own revision (a seq given twice must carry one revision); the revisions as
 * `authorised_revs` (null when no item has one).
 */
export function alignItems(items: readonly AskedItem[]): { seqs: number[]; revs: Array<number | null> | null } {
  const by = new Map<number, number | null>();
  for (const { seq, rev } of items) {
    if (!Number.isSafeInteger(seq) || seq <= 0) throw new Error("external: an asked seq that is not one");
    if (by.has(seq) && by.get(seq) !== rev) throw new Error(`external: seq ${seq} asked at two revisions`);
    by.set(seq, rev);
  }
  const seqs = [...by.keys()].sort((a, b) => a - b);
  const revs = seqs.map((s) => by.get(s)!);
  return { seqs, revs: revs.every((r) => r === null) ? null : revs };
}

/** The run a frozen ask is written on, as the caller made it: the row must match all of it. */
export interface RunTarget {
  runId: string;
  conversationId: string;
  caller: Caller;
}

/**
 * Writes run `target`'s producer and actionable part, ONCE, in the transaction that queued it (or recorded it failed): the row must be
 * that run in that conversation with that caller and lane, and carry no authority yet — anything else (a second write, another run's
 * tuple) throws, and nothing is written. The items stay with their revisions (`alignItems`); a part must ask something. ONE statement, only
 * for an external Agent's run.
 */
export async function recordAuthority(t: Tx, target: RunTarget, part: ActionablePart): Promise<void> {
  if (!(AUTHORITIES as readonly string[]).includes(part.authority)) throw new Error("external: not an authority");
  if ((part.authorisedBy === null) !== isStanding(part.authority)) throw new Error("external: an act without its owner, or a standing with one");
  if (part.authority === "owner_release" && !part.releaseId) throw new Error("external: a release without its release id");
  const { seqs, revs } = alignItems(part.items);
  if (seqs.length === 0 && part.authority !== "test") throw new Error("external: a frozen ask that asks nothing");
  const standing = [...new Set(part.standing)].filter((s) => !seqs.includes(s)).sort((a, b) => a - b);
  const { rowCount } = await t.query(
    `update agent_runs set producer = 'external', authority = $5, authorised_by = $6, authorised_seqs = $7::bigint[], authorised_revs = $8::int[],
            standing_seqs = $9::bigint[], release_id = $10
      where id = $1 and conversation_id = $2 and caller_id is not distinct from $3::uuid and lane = $4 and authority is null`,
    [target.runId, target.conversationId, target.caller.id, target.caller.lane, part.authority, part.authorisedBy, seqs, revs, standing.length > 0 ? standing : null, part.releaseId],
  );
  if (rowCount !== 1) throw new Error("external: the frozen ask is written once, on the run it was made for");
}

/**
 * A call at `seq` folded into external run `runId` (`mayFold` gave `basis`; or, `into` `rate_limited`, coalesced into the owner's reusable
 * `rate_limited` record): it joins what the run is asked — the act's `authorised_seqs` (a message: no revision) or, resting on the
 * standing, `standing_seqs`. Only an external run with its authority, still queued and never offered (or that failed record): else throws.
 */
export async function authoriseFolded(t: Tx, runId: string, seq: number, basis: FoldBasis, into: "queued" | "rate_limited" = "queued"): Promise<void> {
  const col = basis === "act" ? "authorised_seqs" : "standing_seqs";
  const { rowCount } = await t.query(
    `update agent_runs set ${col} = array(select distinct s from unnest(coalesce(${col}, '{}'::bigint[]) || $2::bigint) as x (s) order by s),
            authorised_revs = case when authorised_revs is null or $3 <> 'act' or $2::bigint = any(authorised_seqs) then authorised_revs
                                   else array(select x.r from unnest(authorised_seqs || $2::bigint, authorised_revs || null::int) as x (s, r) order by x.s) end
      where id = $1 and producer = 'external' and authority is not null
        and (($4 = 'queued' and status = 'queued' and offered_at is null) or ($4 = 'rate_limited' and status = 'failed' and error = 'rate_limited'))`,
    [runId, seq, basis, into],
  );
  if (rowCount !== 1) throw new Error("external: a fold into a run that takes none");
}

/** A run's recorded ask as a retry, an interjection and the offer's check read it: ONE snapshot of the row. */
export interface RecordedAsk {
  id: string;
  producer: string;
  authority: Authority | null;
  authorisedBy: string | null;
  items: AskedItem[];
  standing: number[];
  releaseId: string | null;
  conversationId: string;
  ownerId: string;
  caller: Caller;
  callSeqs: number[] | null;
  errandId: string | null;
  offered: boolean;
}

/** The columns of `RecordedAsk`, of alias `r` (one statement's select list). */
export const RECORDED_ASK_COLUMNS = `r.id, r.producer, r.authority, r.authorised_by, r.authorised_seqs::text[] as authorised_seqs, r.authorised_revs,
  r.standing_seqs::text[] as standing_seqs, r.release_id, r.conversation_id, r.owner_id, r.caller_id, r.lane, r.call_seqs::text[] as call_seqs,
  r.errand_id, r.offered_at is not null as offered`;

/** A row of `RECORDED_ASK_COLUMNS` as a `RecordedAsk`. */
export function toRecordedAsk(r: Record<string, unknown>): RecordedAsk {
  const seqs = ((r.authorised_seqs as string[] | null) ?? []).map(Number);
  const revs = (r.authorised_revs as Array<number | null> | null) ?? null;
  return {
    id: r.id as string,
    producer: r.producer as string,
    authority: (r.authority as Authority | null) ?? null,
    authorisedBy: (r.authorised_by as string | null) ?? null,
    items: seqs.map((seq, i) => ({ seq, rev: revs?.[i] ?? null })),
    standing: ((r.standing_seqs as string[] | null) ?? []).map(Number),
    releaseId: (r.release_id as string | null) ?? null,
    conversationId: r.conversation_id as string,
    ownerId: r.owner_id as string,
    caller: { id: (r.caller_id as string | null) ?? null, lane: r.lane as Caller["lane"] },
    callSeqs: r.call_seqs === null || r.call_seqs === undefined ? null : (r.call_seqs as string[]).map(Number),
    errandId: (r.errand_id as string | null) ?? null,
    offered: r.offered === true,
  };
}

/** Run `runId`'s recorded ask (one statement), null when there is no such run. */
export async function recordedAsk(q: Queryable, runId: string): Promise<RecordedAsk | null> {
  const { rows } = await q.query(`select ${RECORDED_ASK_COLUMNS} from agent_runs r where r.id = $1`, [runId]);
  return rows[0] ? toRecordedAsk(rows[0]) : null;
}

/**
 * Whether a recorded ask is one a retry may reproduce (§2.3 `owner_retry`: "the failed run's actionable part"): an external run's, with
 * an authority and something asked, its revisions aligned. Missing or empty, there is nothing the owner authorised to ask again.
 */
export const validAsk = (a: RecordedAsk | null): a is RecordedAsk & { authority: Authority } =>
  a !== null && a.producer === "external" && a.authority !== null && (AUTHORITIES as readonly string[]).includes(a.authority) && a.items.length > 0;

/** What a recorded ask asks: its act's items and the calls beside it on the standing, by seq. */
export const askedSeqs = (a: RecordedAsk): number[] => [...new Set([...a.items.map((i) => i.seq), ...a.standing])].sort((x, y) => x - y);

/**
 * The owner's 重试 of a failed external run (§2.3: `owner_retry` keeps the failed run's actionable part, caller, lane and errand
 * identity): asked exactly what the failed run was asked (`askedSeqs`) of the calls that still stand (`standingNow`, `standingSeqs`), each
 * at its recorded revision; the owner's act covers them all (the owner asked again — as a release would). Null when none is left.
 */
export function retryPart(ownerId: string, failed: RecordedAsk, standingNow: readonly number[]): ActionablePart | null {
  const asked = new Map<number, number | null>([...failed.standing.map((s) => [s, null] as const), ...failed.items.map((i) => [i.seq, i.rev] as const)]);
  const items = standingNow.filter((s) => asked.has(s)).map((seq) => ({ seq, rev: asked.get(seq)! }));
  return items.length === 0 ? null : ownerPart("owner_retry", ownerId, items);
}

/**
 * The owner's interjection replacing their own Agent's queued errand run (§2.3's table): the replaced run's part — what it was asked, at
 * its revisions — and the owner's message (`seq`), the owner's act.
 */
export function interjectionPart(ownerId: string, replaced: RecordedAsk | null, seq: number): ActionablePart {
  const items: AskedItem[] = [...(replaced?.items ?? []), ...(replaced?.standing ?? []).map((s) => ({ seq: s, rev: null })), { seq, rev: null }];
  return ownerPart("owner_interjection", ownerId, items);
}

/**
 * Whether the Agent's form refuses an owner's re-asking of a run (§2.3: 仅主人 binds every release; a 重试 of anything but the owner's own
 * words is one): in `owner_only` and `unconfined`, unless what it asks is the owner's own words (`ownersOwnWordsSql`) — never merely
 * because its lane is `own` (a relay of the owner's own Agent is lane `own` too).
 */
export const retryRefusedByForm = (s: ExternalStanding, ownersOwnWords: boolean): boolean => s.form !== "full" && !ownersOwnWords;

/**
 * SQL (alias `r` of `agent_runs`): run `r` asks only its owner's own words — lane `own`, something asked, and every asked seq
 * (`authorised_seqs` and `standing_seqs`) a message its owner sent. What `retryRefusedByForm` reads, in `retryRun` and in `groupRuns`'
 * `retryable` alike, so the button and the route agree.
 */
export const ownersOwnWordsSql = (r: string): string =>
  `(${r}.lane = 'own' and cardinality(coalesce(${r}.authorised_seqs, '{}')) > 0
    and not exists (select 1 from unnest(coalesce(${r}.authorised_seqs, '{}') || coalesce(${r}.standing_seqs, '{}')) as q (s)
                     left join messages wm on wm.conversation_id = ${r}.conversation_id and wm.seq = q.s
                    where wm.sender_id is distinct from ${r}.owner_id))`;

/**
 * Whether an act re-asking someone else's call is refused by the form (an interjection on an errand turn answering another's caller): in
 * `owner_only` and `unconfined` only the owner's own lane.
 */
export const actRefusedByForm = (s: ExternalStanding, lane: Caller["lane"]): boolean => s.form !== "full" && lane !== "own";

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
