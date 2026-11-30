import type { Queryable, Tx } from "../../db.ts";
import type { ErrandStep, ReportKind } from "../../errands/types.ts";
import { OWN_KEY_NOMINAL_MICRO } from "../../metering/others.ts";
import type { Askers, Caller, TriggeredBy } from "../runs.ts";

/**
 * Who authorised an external Agent's run, and what exactly it is asked to answer (design 2026-12-01, revision 4, §2.3, ruling C; task
 * S3, fix round 2). An external Agent is a resident under the in-site rules; what this adds is the RECORDED authority the vendors' terms
 * require on a subscription: there only an owner's act makes a run, and the act freezes the sequences (and revisions) it asks and the
 * caller it answers for — never the context, which stays the Agent's full projection. A call no act covers becomes a 留言 (S4).
 *
 * THE SHAPE (migration 083): one row per sequence a run is asked (`external_run_asks`), each naming exactly ONE authority (`AskKind`).
 * - ONE writer, `writeAsks`: validates the rows against their run and inserts them; the table's trigger repeats the checks no writer can
 *   bypass (the run's conversation, caller, lane and errand turn; an owner's act signed by the run's owner; an interjection only on an
 *   errand answer). Rows are never updated nor deleted but with their run.
 * - ONE evaluator, `partition`: which of a run's rows may run NOW, given the Agent's standing now. Nothing else decides authority: a
 *   fresh call is classified by it (`decideCall`), a 重试 is checked by it (`retryAsks`), and the offer applies it (runs.ts `offerRun`).
 * - Every path only CREATES rows (a call queued, a fold, a rate_limited record), COPIES them (a 重试, an interjection's replacement) or
 *   MOVES them (the offer: what may not run leaves the run as a 留言, what may moves to the run offered).
 *
 * The in-site path never reaches this module's statements: runs.ts asks it only for an Agent whose standing says it is external, and the
 * standing is a VALUE handed in — on the Agent's row (`WithStanding.external`, S1's `lockAgent`), or spliced into a query runs.ts makes
 * anyway (`ExternalSeam.standingSql`). Without the seam (`config.external`) runs.ts makes exactly the statements it made before.
 */

/** `external_run_asks.kind`: the owner's acts, and the two standings (`key`, `hosted`). Exactly one per row. */
export const ASK_KINDS = ["owner_message", "owner_errand", "owner_release", "owner_retry", "owner_schedule", "owner_interjection", "key", "hosted"] as const;
export type AskKind = (typeof ASK_KINDS)[number];
/** The standings: others' calls run automatically under them (a key the self-check saw; a hosted assistant the vendor pays for). */
export type StandingKind = "key" | "hosted";
/** The owner's acts: each signed by the run's Agent's owner. */
export type OwnerKind = Exclude<AskKind, StandingKind>;
export const isStandingKind = (k: AskKind): k is StandingKind => k === "key" || k === "hosted";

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

/**
 * The standing others' calls run under NOW, if any (§2.3 Billing verified, §4.5 Forms): `hosted` for a hosted assistant (the vendor
 * pays); `key` for a local product in the `full` form, declared `key` AND seen `key` by the latest self-check; else none — then only the
 * owner's acts run. Key ≠ hosted ≠ subscription: a row written under one never runs under another.
 */
export function standingKind(s: ExternalStanding): StandingKind | null {
  if (s.hosted) return "hosted";
  return s.form === "full" && s.billing === "key" && s.billingSeen === "key" ? "key" : null;
}

/** The errand turn a row (and a 留言) belongs to (§2.3 Identity kept): the run's `errand_*` columns. */
export interface ErrandTuple {
  id: string;
  step: ErrandStep;
  report: ReportKind | null;
  turn: number | null;
  revision: number | null;
}
/** Kept under its earlier name for S4 and S7: the errand a 留言 answers for. */
export type WaitingErrand = ErrandTuple;

/** One row of `external_run_asks`, as the writer takes it and the evaluator reads it (its run and conversation are the run's). */
export interface Ask {
  seq: number;
  /** The revision it was shown at (a 留言 item's, an errand's); null for a message. */
  rev: number | null;
  kind: AskKind;
  /** The owner for an owner's act; null for a standing. */
  authorisedBy: string | null;
  /** Whose call it is: the run's caller and lane. */
  caller: Caller;
  /** Whose message the sequence is: a person's, or an Agent's (a relay). */
  via: TriggeredBy;
  errand: ErrandTuple | null;
}

/** A run as the evaluator reads it: its Agent's owner and its rows. */
export interface AskedRun {
  ownerId: string;
  asks: readonly Ask[];
}

/**
 * Whether a row is its owner's own words (what the reduced forms answer, §4.5: 仅主人 binds every release): the owner's call, in the
 * owner's lane, and either a person's message (the owner's — never a relay of the owner's own Agent, whose lane is `own` too) or the
 * owner's own errand turn.
 */
export const ownersOwnWords = (a: Ask, ownerId: string): boolean => a.caller.id === ownerId && a.caller.lane === "own" && (a.via === "human" || a.errand !== null);

/**
 * THE EVALUATOR — the one place that decides which of a run's rows may run now (`s`: the Agent's standing now):
 * - an owner's act (`owner_*`) always — in a reduced form (`owner_only`, `unconfined`) only the owner's own words (`ownersOwnWords`);
 * - a standing's row only while the standing NOW is the same kind it was written under (`standingKind`: key ≠ hosted ≠ subscription);
 * - everything else waits: it becomes a 留言 carrying its caller and its errand turn.
 * Whether the Agent can reply at all (bound) is `canReply`'s, asked before.
 */
export function partition(run: AskedRun, s: ExternalStanding): { run: Ask[]; wait: Ask[] } {
  const now = standingKind(s);
  const out = { run: [] as Ask[], wait: [] as Ask[] };
  for (const a of run.asks) {
    const runs = isStandingKind(a.kind) ? a.kind === now : s.form === "full" || ownersOwnWords(a, run.ownerId);
    (runs ? out.run : out.wait).push(a);
  }
  return out;
}

/** A call as the rules read it: its identity and whose message made it. */
export interface CallIdentity {
  by: Caller;
  triggeredBy: TriggeredBy;
}

/**
 * Whether a call is the owner's own act (§2.3 Folding): a person's message whose sender is the owner — `triggered_by` `human` in the
 * owner's lane (`callerOf` makes a person's call `own` only when its sender is the owner). An Agent's relay is never one.
 */
export const isOwnerMessage = (call: CallIdentity): boolean => call.triggeredBy === "human" && call.by.lane === "own" && call.by.id !== null;

/**
 * What a fresh call on an external Agent comes to (§2.3's table), decided by THE evaluator on the row it would write: the owner's own
 * message → an `owner_message` row; anyone else's call (any relay) → a row of the standing now (`standingKind`), when there is one and
 * `partition` lets it run; else `waiting` (a 留言). `none` for a reply nobody asked for (never an external Agent's, §2.7).
 */
export function decideCall(s: ExternalStanding, ownerId: string, call: CallIdentity, seq: number): Ask | "waiting" | "none" {
  if (call.by.lane === "proactive") return "none";
  const kind: AskKind | null = isOwnerMessage(call) ? "owner_message" : standingKind(s);
  if (kind === null) return "waiting";
  const ask: Ask = { seq, rev: null, kind, authorisedBy: isStandingKind(kind) ? null : ownerId, caller: call.by, via: call.triggeredBy, errand: null };
  return partition({ ownerId, asks: [ask] }, s).run.length === 1 ? ask : "waiting";
}

/**
 * The owner's 重试 of a failed external run (§2.3 `owner_retry`), checked by THE evaluator: the failed run's rows whose sequences still
 * stand (`standingNow`: THE rule of runs.ts `standingSeqs`), COPIED as the owner's act — same seq, revision, caller, whose message and
 * errand turn; a 重试 of a 重试 copies again, never fewer. Refused `nothing_to_retry` when there is nothing to copy or a later run of the
 * Agent answered one of them (`taken`, as in-site); `owner_only` when the form lets the copy not run (`partition`: in a reduced form only
 * the owner's own words). What `retryRun` queues and what `groupRuns` offers both come from here.
 */
export function retryAsks(
  ownerId: string,
  failed: readonly Ask[],
  standingNow: ReadonlySet<number>,
  taken: boolean,
  s: ExternalStanding,
): { asks: Ask[] } | { refused: "nothing_to_retry" | "owner_only" } {
  if (taken) return { refused: "nothing_to_retry" };
  const asks = failed.filter((a) => standingNow.has(a.seq)).map((a): Ask => ({ ...a, kind: "owner_retry", authorisedBy: ownerId }));
  if (asks.length === 0) return { refused: "nothing_to_retry" };
  return partition({ ownerId, asks }, s).wait.length > 0 ? { refused: "owner_only" } : { asks };
}

/**
 * The row of the owner's interjection (§2.3's table): the owner's message at `seq` against the cancelled errand ANSWER `answer` (its
 * caller and errand turn) — written on that cancelled run, consumed by its exact replacement alone (runs.ts `consumeInterjection`).
 */
export function interjectionAsk(ownerId: string, answer: { caller: Caller; errand: ErrandTuple }, seq: number): Ask {
  if (answer.errand.step !== "answer") throw new Error("external: an interjection replaces an errand answer only");
  return { seq, rev: null, kind: "owner_interjection", authorisedBy: ownerId, caller: answer.caller, via: "human", errand: answer.errand };
}

/** How rows join a run (`writeAsks`): which runs may take them. */
export type WriteMode =
  /** A run just made (queued, or recorded failed `rate_limited`): it has no rows yet. */
  | "new"
  /** A fold: a queued run never claimed nor offered (or the owner's reusable `rate_limited` record). */
  | "fold"
  /** An interjection's row on the errand answer it cancelled (the replacement copies it as `new`: an answer of the same turn). */
  | "interjection";

const RUN_FOR_WRITE = `select r.owner_id, r.conversation_id, r.caller_id, r.lane, r.status, r.error, r.offered_at is not null as offered, r.held_back_by is not null as held,
         r.errand_id, r.errand_step, r.errand_report, r.errand_turn, r.errand_revision,
         exists (select 1 from external_run_asks k where k.run_id = r.id) as has_asks
    from agent_runs r where r.id = $1`;

const sameErrand = (a: ErrandTuple | null, r: Record<string, unknown>): boolean =>
  a === null
    ? r.errand_id === null
    : a.id === r.errand_id && a.step === r.errand_step && a.report === (r.errand_report ?? null) && a.turn === (r.errand_turn ?? null) && a.revision === (r.errand_revision ?? null);

/**
 * THE WRITER — the only way rows join a run: `asks` on run `runId`, after checking them against the run (one statement) — its
 * conversation, caller, lane and errand turn on every row; an owner's act signed by the run's owner; a standing signed by nobody; an
 * interjection only on an errand answer it cancelled; and the run in a state `mode` allows. Anything else throws and nothing is written.
 * Then one insert (the table's trigger checks the same again: nothing reaches the table around this). Each seq once per run.
 */
export async function writeAsks(t: Tx, runId: string, asks: readonly Ask[], mode: WriteMode): Promise<void> {
  if (asks.length === 0) throw new Error("external: no rows to write");
  const { rows } = await t.query<Record<string, unknown>>(RUN_FOR_WRITE, [runId]);
  const r = rows[0];
  if (!r) throw new Error("external: rows for a run that does not exist");
  const ok =
    mode === "new"
      ? !r.has_asks && (r.status === "queued" || (r.status === "failed" && r.error === "rate_limited"))
      : mode === "fold"
        ? (r.status === "queued" && !r.offered && !r.held) || (r.status === "failed" && r.error === "rate_limited")
        : r.status === "cancelled" && r.error === "owner_spoke" && r.errand_step === "answer";
  if (!ok) throw new Error(`external: run ${runId} takes no rows (${mode})`);
  const seqs = new Set<number>();
  for (const a of asks) {
    if (!(ASK_KINDS as readonly string[]).includes(a.kind)) throw new Error("external: not an authority");
    if (!Number.isSafeInteger(a.seq) || a.seq <= 0 || seqs.has(a.seq)) throw new Error("external: a seq that is not one, or twice");
    seqs.add(a.seq);
    if (a.caller.id !== r.caller_id || a.caller.lane !== r.lane) throw new Error("external: a row of another caller than its run's");
    if (!sameErrand(a.errand, r)) throw new Error("external: a row of another errand turn than its run's");
    if (isStandingKind(a.kind) ? a.authorisedBy !== null : a.authorisedBy !== r.owner_id) throw new Error("external: an act signed by someone else than the run's owner");
    if (a.kind === "owner_interjection" ? r.errand_step !== "answer" : mode === "interjection") throw new Error("external: an interjection's row belongs to an errand answer only");
  }
  await t.query(
    `insert into external_run_asks (run_id, conversation_id, seq, rev, kind, authorised_by, caller_id, lane, via, errand_id, errand_step, errand_report, errand_turn, errand_revision)
     select $1, $2, x.seq, x.rev, x.kind, x.by, $3, $4, x.via, $5, $6, $7, $8, $9
       from unnest($10::bigint[], $11::int[], $12::text[], $13::uuid[], $14::text[]) as x (seq, rev, kind, by, via)`,
    [
      runId,
      r.conversation_id,
      r.caller_id,
      r.lane,
      r.errand_id,
      r.errand_step,
      r.errand_report,
      r.errand_turn,
      r.errand_revision,
      asks.map((a) => a.seq),
      asks.map((a) => a.rev),
      asks.map((a) => a.kind),
      asks.map((a) => a.authorisedBy),
      asks.map((a) => a.via),
    ],
  );
}

/** The rows of runs `runIds` (one statement), each run's by seq; a run with none (an in-site run) is absent. */
export async function asksOf(q: Queryable, runIds: readonly string[]): Promise<Map<string, Ask[]>> {
  const out = new Map<string, Ask[]>();
  if (runIds.length === 0) return out;
  const { rows } = await q.query<Record<string, unknown>>(
    `select run_id, seq::text as seq, rev, kind, authorised_by, caller_id, lane, via, errand_id, errand_step, errand_report, errand_turn, errand_revision
       from external_run_asks where run_id = any($1::uuid[]) order by run_id, seq`,
    [[...runIds]],
  );
  for (const r of rows) {
    const id = r.run_id as string;
    const list = out.get(id) ?? [];
    list.push({
      seq: Number(r.seq),
      rev: (r.rev as number | null) ?? null,
      kind: r.kind as AskKind,
      authorisedBy: (r.authorised_by as string | null) ?? null,
      caller: { id: (r.caller_id as string | null) ?? null, lane: r.lane as Caller["lane"] },
      via: r.via as TriggeredBy,
      errand:
        r.errand_id === null
          ? null
          : { id: r.errand_id as string, step: r.errand_step as ErrandStep, report: (r.errand_report as ReportKind | null) ?? null, turn: (r.errand_turn as number | null) ?? null, revision: (r.errand_revision as number | null) ?? null },
    });
    out.set(id, list);
  }
  return out;
}

/** A call made a 留言 (S4's `external_waiting`), as it is handed over: the call's identity, whose message, the seqs it carries. */
export interface WaitingCall {
  agent: { id: string; ownerId: string };
  conversationId: string;
  /** The calls (oldest first): one for a fresh call, an assignment's for calls that waited, a run's rows that may not run at its offer. */
  seqs: readonly number[];
  /** The call's identity (`Caller`): the item's sender is its caller (the person behind a relay; null for nobody). */
  caller: Caller;
  triggeredBy: TriggeredBy;
  askers: Askers;
  /** The errand turn it keeps (§2.3 Identity kept: a late report converted at its offer stays that errand's); null for none. */
  errand: ErrandTuple | null;
  /**
   * A call counted in its caller's minute when it was made (a run's rows at the offer, calls that waited): kept now, it is counted
   * NOTHING more — S4's `appendsLastMinute` leaves it out (§2.6: the minute counts the call when it was made; a conversion counts nothing).
   */
  converted: boolean;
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
   * statements runs.ts makes anyway; S1's `lockAgent` selects the same expression with the row it locks and sets `AgentRow.external`.
   */
  standingSql(agentId: string): string;
  /** S4: a call no act covers made a 留言, in the send's transaction (a fresh one after access and the caller's minute, §2.6). */
  leaveWaiting(t: Tx, call: WaitingCall): Promise<WaitingResult>;
  /** S4: the 留言 appends `callerId` made in the last minute, leaving out the `converted` ones (`calledLastMinute` counts them, §2.6). */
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
 * a seam the row must carry it — S1's `lockAgent` selects it — and a row that does not is a wiring error, thrown (never looked up here).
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
 * The group chain's nominal (§2.7 Counting, `chargedSince`): what an external Agent's chains in a group covering messages after seq `since`
 * count toward its chain budget — `OWN_KEY_NOMINAL_MICRO` for each ADMITTED chain (an original call and its retries, linked by
 * `retry_of`: runs.ts's external 重试 sets it to the chain's first run) in lane `others` whose `source` is `external` and whose persisted
 * billing is `key` or `vendor` (S6's columns); such chains have no usage rows. One statement, only for an external Agent.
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
export const replyingFor = (status: string, external: boolean): boolean => (external ? status === "running" : status === "queued" || status === "running");
