import type { Queryable, Tx } from "../../db.ts";
import type { ErrandStep, ReportKind } from "../../errands/types.ts";
import { chainsCountSql, countsNominalSql, OWN_KEY_NOMINAL_MICRO } from "../../metering/others.ts";
import type { Askers, Caller, TriggeredBy } from "../runs.ts";
import type { LaunchBilling } from "./contracts.ts";

/**
 * Who authorised an external Agent's run, and what exactly it is asked to answer (design 2026-12-01, revision 4, §2.3, ruling C; task
 * S3, fix round 2). An external Agent is a resident under the in-site rules; what this adds is the RECORDED authority the vendors' terms
 * require on a subscription: there only an owner's act makes a run, and the act freezes the sequences (and revisions) it asks and the
 * caller it answers for — never the context, which stays the Agent's full projection. A call no act covers becomes a 留言 (S4).
 *
 * THE SHAPE (migration 100): one row per sequence a run is asked (`external_run_asks`), each naming exactly ONE authority (`AskKind`).
 * - ONE writer, `writeAsks`: validates the rows against their run and inserts them; the table's trigger repeats the checks no writer can
 *   bypass (the run's conversation, caller, lane and errand turn; an owner's act signed by the run's owner; an interjection only on an
 *   errand answer). Rows are never updated nor deleted but with their run.
 * - ONE evaluator, `partition`: which of a run's rows may run NOW, given the Agent's standing now. Nothing else decides authority: a
 *   fresh call is classified by it (`decideCall`), a 重试 is checked by it (`retryAsks`), and the offer applies it (runs.ts `offerRun`).
 * - Every path only CREATES rows (a call queued, a fold, a rate_limited record), COPIES them (a 重试, an interjection's replacement) or
 *   MOVES them (the offer: what may not run LEAVES the run as a 留言 — `external_run_asks_left`, insert-only — and the same run is
 *   offered asking exactly what is left). A waiting call's kind is kept as it is accepted (`external_deferred_asks`) and decides it when
 *   it is taken (`decideWaitedCall`).
 *
 * The in-site path never reaches this module's statements: runs.ts asks it only for an Agent whose standing says it is external, and the
 * standing is a VALUE handed in — on the Agent's row (`WithStanding.external`, S1's `lockAgent`), or spliced into a query runs.ts makes
 * anyway (`ExternalSeam.standingSql`). Without the seam (`config.external`) runs.ts makes exactly the statements it made before.
 */

/** `external_run_asks.kind`: the owner's acts, and the two standings (`key`, `hosted`). Exactly one per row. */
export const ASK_KINDS = ["owner_message", "owner_errand", "owner_release", "owner_retry", "owner_schedule", "owner_interjection", "owner_test", "key", "hosted"] as const;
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

/**
 * WHO MAY PAY for an offered run's launch (key billing D2, F6; contracts.ts `LaunchBilling`), from the Agent's standing, its owner and the
 * rows the run is asked — decided here, beside the evaluator, never by the connector:
 * - a row of the key standing (a stranger's call) → `key`: only the key launch, which cannot read a login;
 * - an Agent declared on a subscription → `subscription`: only its login;
 * - its connection check (`owner_test` alone) while the key is seen → `key`: it tests what strangers' calls will run on;
 * - another person's words under the owner's act (a released 留言, a schedule's tick, a 重试 of a stranger's run) while the standing is
 *   `key` (the window holds the key) → `key`: they are answered on the key, as the stranger's own call would have been;
 * - only the owner's own words (`ownersOwnWords`), or another person's while the window holds no key → `owner`: the login when the
 *   computer has one, else the key;
 * - (the errands page D5, F4; slice B) a row of an errand ANOTHER owner is the other side of (`others`: `othersErrands`), on any turn
 *   but its opening — a report, whoever's act it runs by (the owner's errand, a released 留言, a 重试) — carries that side's words: on an
 *   Agent whose standing is `key` (the window holds the key) → `key`, strict. While the window holds no key it falls to the line
 *   above (`owner`), as a released 留言 does: a `key` offer there would lapse unseen and the owner would read 「已发给」 for a day over
 *   an errand he started himself (review B1, 2026-12-08). The opening carries its owner's instruction alone and stays the owner's own words. A launch
 *   rule only: no row is redefined (`ownersOwnWords` and THE evaluator read the rows as before).
 */
export function launchBillingOf(s: ExternalStanding, asks: readonly Ask[], ownerId: string, others: ReadonlySet<string>): LaunchBilling {
  if (asks.some((a) => a.kind === "key")) return "key";
  if (s.billing !== "key") return "subscription";
  if (asks.some((a) => a.errand !== null && a.errand.step !== "opening" && others.has(a.errand.id)) && standingKind(s) === "key") return "key";
  if (asks.length > 0 && asks.every((a) => a.kind === "owner_test")) return s.billingSeen === "key" ? "key" : "owner";
  if (asks.some((a) => a.kind !== "owner_test" && !ownersOwnWords(a, ownerId)) && standingKind(s) === "key") return "key";
  return "owner";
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
  typed?: boolean;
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
export const ownersOwnWords = (a: Ask, ownerId: string): boolean => a.caller.id === ownerId && a.caller.lane === "own" && ((a.via === "human" && a.typed !== false) || a.errand !== null);

/**
 * What the owner's act of starting an errand (`owner_errand`) covers of that errand (design §2.3's table: "the opening (and redraft); the
 * one final report"; the errands page D5, D6, slice B) — and, for an errand of the owner's own Agent TO this one, its answers (D1: both
 * sides are the owner's). Nothing else: a step, an extension and an interim would answer the other side's words by themselves (the
 * multi-round step is slice C), and a late report carries what the other side said AFTER the thread settled — it waits as a 留言 its
 * owner releases (`owner_release`, a row of another kind, which runs).
 */
export const errandActCovers = (e: ErrandTuple): boolean => e.step === "opening" || e.step === "answer" || (e.step === "report" && e.report === "final");

/**
 * THE EVALUATOR — the one place that decides which of a run's rows may run now (`s`: the Agent's standing now):
 * - an owner's act (`owner_*`) always — in a reduced form (`owner_only`, `unconfined`) only the owner's own words (`ownersOwnWords`);
 *   the act of starting an errand (`owner_errand`) only for what that act covers (`errandActCovers`: never a step, an extension, an
 *   interim or a late report — those carry the other side's later words, which no act of the owner's asked for);
 * - a standing's row only while the standing NOW is the same kind it was written under (`standingKind`: key ≠ hosted ≠ subscription);
 * - everything else waits: it becomes a 留言 carrying its caller and its errand turn.
 * Whether the Agent can reply at all (bound) is `canReply`'s, asked before.
 */
export function partition(run: AskedRun, s: ExternalStanding): { run: Ask[]; wait: Ask[] } {
  const now = standingKind(s);
  const out = { run: [] as Ask[], wait: [] as Ask[] };
  for (const a of run.asks) {
    const runs = a.kind === "owner_message" && a.typed === false ? false : isStandingKind(a.kind)
      ? a.kind === now
      : (a.kind !== "owner_errand" || a.errand === null || errandActCovers(a.errand)) && (s.form === "full" || ownersOwnWords(a, run.ownerId));
    (runs ? out.run : out.wait).push(a);
  }
  return out;
}

/**
 * The errands among `asks`' that Agent `agentId` was ASKED in — their target (slice A, A2; the errands page D4, ruling R2): an incoming
 * errand's rows never become a 留言 (runs.ts `authoriseRows`, `leaveAsWaiting`, hub.ts `keyRefused`). Nothing read for rows of no errand.
 */
export async function incomingErrands(q: Queryable, agentId: string, asks: readonly Ask[]): Promise<Set<string>> {
  const ids = [...new Set(asks.flatMap((a) => (a.errand === null ? [] : [a.errand.id])))];
  if (ids.length === 0) return new Set();
  const { rows } = await q.query<{ id: string }>("select id from errands where id = any($1::uuid[]) and target_id = $2", [ids, agentId]);
  return new Set(rows.map((r) => r.id));
}

/**
 * The errands among `asks`' that ANOTHER owner is a side of (the errands page D5, F4; `launchBillingOf`): a run of such an errand past
 * its opening carries that owner's or their Agent's words. Nothing read for rows of no errand.
 */
export async function othersErrands(q: Queryable, ownerId: string, asks: readonly Ask[]): Promise<Set<string>> {
  const ids = [...new Set(asks.flatMap((a) => (a.errand === null ? [] : [a.errand.id])))];
  if (ids.length === 0) return new Set();
  const { rows } = await q.query<{ id: string }>("select id from errands where id = any($1::uuid[]) and (owner_id <> $2 or target_owner_id is distinct from $2)", [ids, ownerId]);
  return new Set(rows.map((r) => r.id));
}

/** A call as the rules read it: its identity and whose message made it. */
export interface CallIdentity {
  typed?: boolean;
  by: Caller;
  triggeredBy: TriggeredBy;
}

/**
 * Whether a call is the owner's own act (§2.3 Folding): a person's message (`triggered_by` `human`) whose caller, in the owner's lane, IS
 * the Agent's owner `ownerId` (the principal's owner, read with the Agent's row) — never merely a caller labelled `own`. An Agent's relay
 * is never one. The writer and the table bind it to the act itself too: an `owner_message` row's sequence is a message the owner sent.
 */
export const isOwnerMessage = (call: CallIdentity, ownerId: string): boolean =>
  call.triggeredBy === "human" && call.typed !== false && call.by.lane === "own" && call.by.id !== null && call.by.id === ownerId;

/**
 * What a fresh call on an external Agent comes to (§2.3's table), decided by THE evaluator on the row it would write: the owner's own
 * message → an `owner_message` row; anyone else's call (any relay) → a row of the standing now (`standingKind`), when there is one and
 * `partition` lets it run; else `waiting` (a 留言). `none` for a reply nobody asked for (never an external Agent's, §2.7). `ownerId` is the
 * Agent's owner as its principal says (S1's `lockAgent`, or the trigger's own read of `principals`).
 */
export function decideCall(s: ExternalStanding, ownerId: string, call: CallIdentity, seq: number): Ask | "waiting" | "none" {
  if (call.by.lane === "proactive") return "none";
  const kind: AskKind | null = isOwnerMessage(call, ownerId) ? "owner_message" : standingKind(s);
  if (kind === null) return "waiting";
  const ask: Ask = { seq, rev: null, kind, authorisedBy: isStandingKind(kind) ? null : ownerId, caller: call.by, via: call.triggeredBy, ...(call.typed === false ? { typed: false } : {}), errand: null };
  return partition({ ownerId, asks: [ask] }, s).run.length === 1 ? ask : "waiting";
}

/** The kind a waiting call was accepted under (`external_deferred_asks`): its kind and signer, fixed then. */
export interface DeferredAsk {
  kind: "owner_message" | StandingKind;
  authorisedBy: string | null;
}

/**
 * A call that waited (`deferred_calls`), taken now: decided by THE evaluator on the row of the kind it was ACCEPTED under (`stored`,
 * never reconstructed now — a key call deferred and taken under a hosted standing stays a key row, which does not run there). No stored
 * kind (a call that waited before its Agent was external): nothing authorises it — `waiting`.
 */
export function decideWaitedCall(s: ExternalStanding, ownerId: string, stored: DeferredAsk | undefined, call: CallIdentity, seq: number): Ask | "waiting" | "none" {
  if (call.by.lane === "proactive") return "none";
  if (stored === undefined) return "waiting";
  const ask: Ask = { seq, rev: null, kind: stored.kind, authorisedBy: stored.authorisedBy, caller: call.by, via: call.triggeredBy, ...(call.typed === false ? { typed: false } : {}), errand: null };
  return partition({ ownerId, asks: [ask] }, s).run.length === 1 ? ask : "waiting";
}

/** The kind a call that will wait is accepted under (`decideCall`'s row): what `external_deferred_asks` keeps. */
export function deferredAskOf(a: Ask): DeferredAsk {
  if (a.kind !== "owner_message" && !isStandingKind(a.kind)) throw new Error(`external: a waiting call of kind ${a.kind}`);
  return { kind: a.kind, authorisedBy: a.authorisedBy };
}

/** Keeps the kind of the call at `seq` waiting for `agentId` (its `deferred_calls` row, just made) — written once, read at its dequeue. */
export async function writeDeferredAsk(t: Tx, agentId: string, conversationId: string, seq: number, d: DeferredAsk): Promise<void> {
  await t.query("insert into external_deferred_asks (agent_id, conversation_id, message_seq, kind, authorised_by) values ($1, $2, $3, $4, $5)", [
    agentId,
    conversationId,
    seq,
    d.kind,
    d.authorisedBy,
  ]);
}

/** The kinds of the calls waiting for `agentId` in `conversationId`, by seq (read before their dequeue deletes them with their calls). */
export async function deferredAsksOf(q: Queryable, agentId: string, conversationId: string, choices = false): Promise<Map<number, DeferredAsk>> {
  const { rows } = await q.query<{ seq: string; kind: DeferredAsk["kind"]; authorised_by: string | null }>(
    `select message_seq::text as seq, kind, authorised_by from external_deferred_asks where agent_id = $1 and conversation_id = $2${choices
      ? " and exists(select 1 from messages m where m.conversation_id=$2 and m.seq=external_deferred_asks.message_seq and m.kind in ('text','file'))" : ""}`,
    [agentId, conversationId],
  );
  return new Map(rows.map((r) => [Number(r.seq), { kind: r.kind, authorisedBy: r.authorised_by }]));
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

/**
 * What the exact replacement of an answer the owner's interjection cancelled is asked (§2.3: "the replaced run's part and the owner's
 * message"): EVERY row of the cancelled answer, each COPIED as the owner's interjection (`owner_interjection`, signed by the owner who
 * interjected: the signer of the interjection's own row) — same seq, revision, caller, whose message and errand turn. So the question
 * the replaced answer was asked under a standing (`key`) is covered by the owner's act and is not dropped if that standing is gone at the
 * offer. Refused (thrown) without an interjection's row among them.
 */
export function replacementAsks(cancelled: readonly Ask[]): Ask[] {
  const act = cancelled.find((a) => a.kind === "owner_interjection");
  if (act === undefined) throw new Error("external: a replacement with no interjection it carries");
  return cancelled.map((a) => ({ ...a, kind: "owner_interjection", authorisedBy: act.authorisedBy }));
}

/** How rows join a run (`writeAsks`): which runs may take them. */
export type WriteMode =
  /** A run just made (queued, or recorded failed `rate_limited`): it has no rows yet. */
  | "new"
  /** A fold: a queued run never claimed nor offered (or the owner's reusable `rate_limited` record). */
  | "fold"
  /** An interjection's row on the errand answer it cancelled: the owner's message, which the owner sent. */
  | "interjection"
  /**
   * The exact replacement of that answer (`replacementAsks`): a queued answer with no rows yet, of the same Agent, turn, caller and lane
   * as a cancelled (`owner_spoke`) predecessor carrying the interjection's row — the only rows an interjection's kind is written on but
   * the act's own. Each row only for a (seq, revision) pair that predecessor was asked (fix round 4, item A): a message it did not carry
   * (one written in between) gets no owner's row here — it is a call like any other, a 留言 on a subscription.
   */
  | "replacement";

/**
 * The run as the writer checks it — one statement, the run's row LOCKED (`for update`: two writers of one run, a "new" and a fold, are
 * one after the other, so "no rows yet" is never read by both). Its Agent's owner is the PRINCIPAL's (`principals.owner_id`), never a
 * column the caller's path filled in; with it, the evidence of each owner's act the writer can see: which of the sequences `$2` are
 * messages the owner sent (`owner_message`, and the interjection's own row), whether the run's errand is one the owner started with this
 * Agent in it (`owner_errand`), whether the run is the owner's 重试 (`owner_retry`), and — for a replacement — the (seq, revision) PAIRS
 * a cancelled predecessor of the same turn that carries an interjection is asked (its own rows, less those that left it: `replaced`, each
 * `seq:rev`, `rev` empty for none). A replacement's row is accepted only for one of those pairs (fix round 4, item A): the act authorises
 * exactly what it replaces, never every row written for the replacement.
 */
const RUN_FOR_WRITE = `select p.owner_id, r.conversation_id, r.caller_id, r.lane, r.status, r.error, r.owner_retry, r.offered_at is not null as offered, r.held_back_by is not null as held,
         r.errand_id, r.errand_step, r.errand_report, r.errand_turn, r.errand_revision,
         exists (select 1 from external_run_asks k where k.run_id = r.id) as has_asks,
         array(select m.seq::text from messages m where m.conversation_id = r.conversation_id and m.seq = any($2::bigint[]) and m.sender_id = p.owner_id and m.kind in ('text','file')) as owners_seqs,
         exists (select 1 from errands e where e.id = r.errand_id and e.owner_id = p.owner_id and r.agent_id in (e.initiator_id, e.target_id)) as owners_errand,
         array(select q.seq::text || ':' || coalesce(q.rev::text, '')
                 from agent_runs c join external_run_asks q on q.run_id = c.id
                where c.agent_id = r.agent_id and c.conversation_id = r.conversation_id and c.id <> r.id
                  and c.status = 'cancelled' and c.error = 'owner_spoke' and c.created_at <= r.created_at
                  and c.lane = r.lane and c.caller_id is not distinct from r.caller_id
                  and c.errand_id = r.errand_id and c.errand_step = r.errand_step and c.errand_report is not distinct from r.errand_report
                  and c.errand_turn is not distinct from r.errand_turn and c.errand_revision is not distinct from r.errand_revision
                  and exists (select 1 from external_run_asks k where k.run_id = c.id and k.kind = 'owner_interjection')
                  and not exists (select 1 from external_run_asks_left l where l.run_id = q.run_id and l.seq = q.seq)) as replaced
    from agent_runs r join principals p on p.id = r.agent_id where r.id = $1 for update of r`;

/** A row's (seq, revision) pair as `RUN_FOR_WRITE`'s `replaced` spells it. */
const pairOf = (a: { seq: number; rev: number | null }): string => `${a.seq}:${a.rev ?? ""}`;

const sameErrand = (a: ErrandTuple | null, r: Record<string, unknown>): boolean =>
  a === null
    ? r.errand_id === null
    : a.id === r.errand_id && a.step === r.errand_step && a.report === (r.errand_report ?? null) && a.turn === (r.errand_turn ?? null) && a.revision === (r.errand_revision ?? null);

/**
 * THE WRITER — the only way rows join a run: `asks` on run `runId`, after checking them against the run (one statement, the run locked)
 * — its conversation, caller, lane and errand turn on every row; an owner's act signed by the owner of the run's AGENT (the principal's)
 * and bound to the act itself where it is on record (`owner_message`: a message the owner sent, a person's; `owner_errand`: an errand the
 * owner started — never the target owner's signature on someone else's errand before that owner acted; `owner_retry`: the owner's 重试);
 * a standing signed by nobody; an interjection's kind only on an errand answer — the act's own row on the answer it cancelled
 * (`interjection`), or the copy on that answer's exact replacement (`replacement`), never elsewhere; and the run in a state `mode`
 * allows. Anything else throws and nothing is written. Then one insert (the table's trigger checks the same again: nothing reaches the
 * table around this). Each seq once per run.
 */
export async function writeAsks(t: Tx, runId: string, asks: readonly Ask[], mode: WriteMode): Promise<void> {
  if (asks.length === 0) throw new Error("external: no rows to write");
  const { rows } = await t.query<Record<string, unknown>>(RUN_FOR_WRITE, [runId, asks.map((a) => a.seq)]);
  const r = rows[0];
  if (!r) throw new Error("external: rows for a run that does not exist");
  const answer = r.errand_id !== null && r.errand_step === "answer";
  const replaced = new Set(r.replaced as string[]);
  const ok =
    mode === "new"
      ? !r.has_asks && (r.status === "queued" || (r.status === "failed" && r.error === "rate_limited"))
      : mode === "fold"
        ? (r.status === "queued" && !r.offered && !r.held) || (r.status === "failed" && r.error === "rate_limited")
        : mode === "interjection"
          ? answer && r.status === "cancelled" && r.error === "owner_spoke"
          : answer && r.status === "queued" && !r.has_asks && replaced.size > 0;
  if (!ok) throw new Error(`external: run ${runId} takes no rows (${mode})`);
  const owners = new Set((r.owners_seqs as string[]).map(Number));
  const seqs = new Set<number>();
  for (const a of asks) {
    if (!(ASK_KINDS as readonly string[]).includes(a.kind)) throw new Error("external: not an authority");
    // The test turn (pairing.ts; wiring §2 "the test turn at connect") answers no message: its one row is at seq 0, alone, on a new run
    // of the owner's own lane — and seq 0 is nobody else's (migration 107's check and trigger say the same).
    const test = a.kind === "owner_test";
    if (test && !(a.seq === 0 && asks.length === 1 && mode === "new" && a.rev === null && a.caller.lane === "own" && a.caller.id === r.owner_id && a.via === "human" && a.errand === null)) {
      throw new Error("external: a test turn is the owner's one row at seq 0 on a new run");
    }
    if (!Number.isSafeInteger(a.seq) || (test ? a.seq !== 0 : a.seq <= 0) || seqs.has(a.seq)) throw new Error("external: a seq that is not one, or twice");
    seqs.add(a.seq);
    if (a.caller.id !== r.caller_id || a.caller.lane !== r.lane) throw new Error("external: a row of another caller than its run's");
    if (!sameErrand(a.errand, r)) throw new Error("external: a row of another errand turn than its run's");
    if (isStandingKind(a.kind) ? a.authorisedBy !== null : a.authorisedBy !== r.owner_id) throw new Error("external: an act signed by someone else than the Agent's owner");
    // The interjection's kind is the interjection's and the replacement's alone, and they take no other.
    if ((a.kind === "owner_interjection") !== (mode === "interjection" || mode === "replacement")) throw new Error("external: an interjection's row belongs to an errand answer it replaces only");
    if ((a.kind === "owner_message" || mode === "interjection") && !owners.has(a.seq)) throw new Error("external: an owner's message the owner did not send");
    // A replacement's row: only a (seq, revision) pair the cancelled predecessor carried — the act's own row among them.
    if (mode === "replacement" && !replaced.has(pairOf(a))) throw new Error("external: an interjection's copy of a row the answer it replaces was not asked");
    if (a.kind === "owner_message" && a.via !== "human") throw new Error("external: an owner's message is a person's");
    if (a.kind === "owner_errand" && r.owners_errand !== true) throw new Error("external: an owner's errand the owner did not start");
    if (a.kind === "owner_retry" && r.owner_retry !== true) throw new Error("external: an owner's 重试 on a run that is none");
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

/**
 * The rows that LEFT run `runId` at its offer (`seqs`: they became a 留言) — recorded, never deleted (`external_run_asks_left`): the run
 * keeps them as history, and nothing reads them as asked any more (`asksOf`: a re-offer, a 重试, an interjection's copy).
 */
export async function leaveAsks(t: Tx, runId: string, seqs: readonly number[]): Promise<void> {
  if (seqs.length === 0) return;
  await t.query("insert into external_run_asks_left (run_id, seq) select $1, s from unnest($2::bigint[]) as x (s)", [runId, [...seqs]]);
}

/**
 * The rows runs `runIds` are asked now (one statement), each run's by seq — less the rows that left it (`leaveAsks`); a run with none (an
 * in-site run) is absent.
 */
export async function asksOf(q: Queryable, runIds: readonly string[]): Promise<Map<string, Ask[]>> {
  const out = new Map<string, Ask[]>();
  if (runIds.length === 0) return out;
  const { rows } = await q.query<Record<string, unknown>>(
    `select exists(select 1 from messages m where m.conversation_id=k.conversation_id and m.seq=k.seq
                       and m.sender_id=k.caller_id and m.kind in ('text','file')) as typed,
            k.run_id, k.seq::text as seq, k.rev, k.kind, k.authorised_by, k.caller_id, k.lane, k.via, k.errand_id, k.errand_step, k.errand_report, k.errand_turn, k.errand_revision
       from external_run_asks k
      where k.run_id = any($1::uuid[]) and not exists (select 1 from external_run_asks_left l where l.run_id = k.run_id and l.seq = k.seq)
      order by k.run_id, k.seq`,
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
      ...(r.via === "human" && r.errand_id === null && Number(r.seq) > 0 && !r.typed ? { typed: false } : {}),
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

/**
 * The owner's notice a 留言 may be due (§2.6): of the Agent's inbox (S4R: never of a group, which has no identity), for one sender in one
 * place. Decided and stored AFTER the send's commit, in its own short transaction (`ExternalSeam.pushAfterCommit`: S4R fix round 2, T4 —
 * the send's transaction never asks for the Agent's row for it, so a path holding accounts never waits on that row), then pushed.
 */
export interface WaitingNotice {
  ownerId: string;
  agentId: string;
  conversationId: string;
  /** The person the notice names (the calls' `receipt_to`); null for nobody. */
  senderId: string | null;
  /**
   * (Review BLOCK 5) Their messages (seqs) whose call became a 留言 only after the message was published — a run's calls converted at its
   * deadline, its offer or a refused key — so their receipt changed under a message they already have: pushed to `senderId` again after
   * commit (`ExternalSeam.pushAfterCommit`), at that moment, without a reload. Absent: none (a fresh call's message carries it as it is sent).
   */
  receipts?: readonly number[];
  /** Only `receipts` to push: the owner was told of these calls already (a released call waiting again), no notice is due. */
  receiptOnly?: true;
}

/**
 * What S4 did with a `WaitingCall`: kept (one waiting row per call; `notices` the owner's notices it may be due — one per distinct sender
 * of the calls kept — to decide and push after commit), or refused `too_often` (200 waiting calls, §2.6 Overflow: fresh calls only).
 */
export type WaitingResult = { outcome: "kept"; notices: WaitingNotice[] } | { outcome: "too_often" };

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
  /**
   * S4: after commit, the owner's notices the 留言 kept may be due (§2.6 "pushed after commit"): decided and stored in a transaction of
   * their own (S4R fix round 2, T4), then pushed; runs.ts's `actOnTriggered` calls it (and does not wait for it). Never throws.
   */
  pushAfterCommit(notices: readonly WaitingNotice[]): Promise<void>;
  /**
   * S4 (S4R fix round 2, T1): the owner's 重试 (`retryRun`) of failed run `failedId`, in the 重试's transaction (the conversation's row and
   * the Agent's held; `standing` read with that row), BEFORE its run is queued. Each of `seqs` that is a call that once WAITED (a lineage:
   * S4's row released into that run) is decided by S4's one claim function alone, per seq — its lineage's CURRENT live row claimed for
   * this 重试, or not (`RetryClaim.eligible`); a seq with no lineage is S3's own (absent from `eligible`). `bind` makes the claimed calls
   * part of the run the 重试 queues.
   */
  claimForRetry(t: Tx, failedId: string, agent: { id: string; ownerId: string }, standing: ExternalStanding, seqs: readonly number[]): Promise<RetryClaim>;
  /** S4: what `claimForRetry` would decide now, read only (`groupRuns`' offer of 重试): each lineage seq → whether it could be claimed. */
  retryLineage(q: Queryable, failedId: string, seqs: readonly number[]): Promise<ReadonlyMap<number, boolean>>;
}

/** What S4's claim decided for a 重试 (`ExternalSeam.claimForRetry`). */
export interface RetryClaim {
  /** Each seq of the failed run that is a call that once waited → whether the 重试 may ask it (claimed, or held by the form). */
  eligible: ReadonlyMap<number, boolean>;
  /** The claimed calls made part of run `runId` (the 重试's, just queued). */
  bind(runId: string): Promise<void>;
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
 * `retry_of`: runs.ts's external 重试 sets it to the chain's first run) in lane `others` that THE counting rule counts (metering/others.ts
 * `countsNominalSql`, the one predicate every reader shares: `source` `external` with its persisted billing `key` or `vendor` — an
 * external Agent's runs are never `provider`); such chains have no usage rows — or, when more, what their product reported they cost
 * (metering/others.ts `chainsCountSql`, key billing D5). One statement, only for an external Agent.
 */
export async function externalChainNominal(q: Queryable, agentId: string, conversationId: string, since: number): Promise<bigint> {
  const { rows } = await q.query<{ n: string }>(
    `select ${chainsCountSql(
      `select coalesce(r.retry_of, r.id) as chain, r.external_cost_micro as cost
         from agent_runs r
        where r.agent_id = $1 and r.conversation_id = $2 and r.purpose = 'reply' and r.covers_seq > $3
          and r.lane = 'others' and ${countsNominalSql("r")}`,
      "$4",
    )}::text as n`,
    [agentId, conversationId, since, OWN_KEY_NOMINAL_MICRO.toString()],
  );
  return BigInt(rows[0]!.n);
}

/**
 * Whether members are told an external Agent's run is replying (§2.5): only once it is running (accepted or claimed) — a queued one may
 * wait for a computer that is asleep. An in-site run's state is unchanged.
 */
export const replyingFor = (status: string, external: boolean): boolean => (external ? status === "running" : status === "queued" || status === "running");

/** Whether run `runId` is its owner's connection check (pairing.ts: one `owner_test` row, at seq 0). One indexed read. */
export async function isTestTurn(q: Queryable, runId: string): Promise<boolean> {
  return ((await q.query("select 1 from external_run_asks where run_id = $1 and kind = 'owner_test' limit 1", [runId])).rowCount ?? 0) > 0;
}
