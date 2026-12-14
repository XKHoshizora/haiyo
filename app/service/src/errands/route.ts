import type { FastifyBaseLogger } from "fastify";
import type { Config } from "../config.ts";
import { onSnapshot, type Db, type Queryable } from "../db.ts";
import { askRoute, type ErrandJudgeDeps } from "./judge.ts";
import type { AskRoute, Route, RouteChecks } from "./seams.ts";
import { isPerson, readErrand } from "./store.ts";
import { withoutLinksAndCalls } from "./text.ts";
import type { CounterChange, ErrandRow, ErrandStep, RouteOutcome, RouteScores, Side } from "./types.ts";

/**
 * Errands (托办), milestone 2, S1: a post's routing (docs/design/2026-12-01-errands-m2-plan.md, D2; §2 J1 and J2). `createRouteChecks`
 * is the seam `RouteChecks` (R3 calls it for an Agent's post in an open thread, BEFORE the post's transaction): it shows the judge
 * (`AskRoute`: judge.ts `askRoute`, wired by service.ts) the thread's topic, the last ≤ 4 cleaned messages and the post, and reads its scores against
 * D2's thresholds. `routeCounters` and `routeEnd` are D2's "what each does", for R3's claim; `logRoute` is the one `errand_route` count.
 * Routing never stops a post: whatever goes wrong is an unsure outcome (O2). Reads only, on one read-only snapshot closed before the
 * judge's call; no lock; no text is logged.
 */

/** D2: a side's consecutive unanswered consultations that settle the thread provisionally (no configuration key: the plan's number). */
export const CONSULTS_LIMIT = 2;

/** How many messages of the thread before the post the judge is shown (§2 J1: "the last ≤ 4"). */
const PREVIOUS = 4;

/** The runs whose post is routed: every Agent post of an open thread except the opening (D1); a report is posted elsewhere. */
const ROUTED: ReadonlySet<ErrandStep> = new Set<ErrandStep>(["step", "answer", "extension"]);

export interface RouteDeps {
  db: Db;
  config: Pick<Config, "errands">;
  /** Unused by the checks themselves (they log nothing); `logRoute` is R3's, at post. */
  log: Pick<FastifyBaseLogger, "info">;
  askRoute: AskRoute;
}

type Thresholds = Pick<Config["errands"], "routeReplyAt" | "routeReplyNoAt" | "routeOwnerAt" | "routeDoneAt" | "routeCirclesAt" | "consultsAt">;

/** `p ≥ at`, false when the threshold is null (a null threshold's rule never holds). */
const atLeast = (p: number, at: number | null): boolean => at !== null && p >= at;
/** `p ≤ at`, false when the threshold is null. */
const atMost = (p: number, at: number | null): boolean => at !== null && p <= at;

/** Whether no threshold is set (as shipped until I3's flip): every outcome is unsure and `consults` never yes, whatever the judge says. */
const allNull = (e: Thresholds): boolean =>
  [e.routeReplyAt, e.routeReplyNoAt, e.routeOwnerAt, e.routeDoneAt, e.routeCirclesAt, e.consultsAt].every((t) => t === null);

const KEYS = ["reply", "owner", "done", "circles", "consults"] as const;
/** Whole scores: every key a number from 0 to 1. Anything else (a cut-off or malformed answer) is no answer. */
const whole = (s: unknown): s is RouteScores =>
  typeof s === "object" && s !== null && KEYS.every((k) => {
    const v = (s as Record<string, unknown>)[k];
    return typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;
  });

/**
 * D2's outcome of scores `s`, the first rule that holds: 1 circles (P(circles) ≥ `routeCirclesAt`, P(reply) ≤ `routeReplyNoAt`); 2 reply
 * (P(reply) ≥ `routeReplyAt`); 3 owner (P(owner) ≥ `routeOwnerAt`, P(reply) ≤ `routeReplyNoAt`); 4 done (P(done) ≥ `routeDoneAt`,
 * P(reply) ≤ `routeReplyNoAt`); else `unsure_low`. `consults`: P(consults) ≥ `consultsAt`, independently.
 */
export function decideRoute(e: Thresholds, s: RouteScores): Route {
  const lowReply = atMost(s.reply, e.routeReplyNoAt);
  const outcome: RouteOutcome =
    atLeast(s.circles, e.routeCirclesAt) && lowReply
      ? "circles"
      : atLeast(s.reply, e.routeReplyAt)
        ? "reply"
        : atLeast(s.owner, e.routeOwnerAt) && lowReply
          ? "owner"
          : atLeast(s.done, e.routeDoneAt) && lowReply
            ? "done"
            : "unsure_low";
  return { outcome, consults: atLeast(s.consults, e.consultsAt) };
}

/**
 * The thread's messages before the post (§2 J1), oldest first: at most `PREVIOUS` of errand `e`'s thread in S from its opening message
 * (also the topic; among the last four it is shown again, so a post repeating it reads as `circles`, fix round 1) and before the next
 * opening posted in S (another errand's thread), by message sequence — text messages and
 * file captions of the errand's four principals, never fixed or system ones; each through `withoutLinksAndCalls`, an empty one passed over.
 * None while the opening is not in S.
 */
async function previousOf(q: Queryable, e: ErrandRow): Promise<string[]> {
  // (P4, N3: a person errand's thread is its tagged messages alone — never P's untagged chat with X. Spliced only for a person errand, so
  // an Agent's statement names no column a schema before 086 lacks.)
  const person = isPerson(e) ? "\n          and m.errand_reply_of = $1::uuid" : "";
  const found: string[] = [];
  let before: string | null = null;
  for (;;) {
    const { rows }: { rows: Array<{ seq: string; text: string | null }> } = await q.query<{ seq: string; text: string | null }>(
      `with o as (select m.seq from messages m
                   where m.conversation_id = $2 and m.sender_id = $3 and m.client_txn = 'errand:' || $1::text || ':opening'),
            nx as (select min(m.seq) as seq from errands n
                     join messages m on m.conversation_id = n.conversation_id and m.sender_id = n.initiator_id
                                    and m.client_txn = 'errand:' || n.id::text || ':opening'
                    where n.conversation_id = $2 and n.id <> $1::uuid and m.seq > (select seq from o))
       select m.seq::text as seq, m.body ->> 'text' as text
         from messages m
        where m.conversation_id = $2 and m.seq >= (select seq from o)
          and m.seq < coalesce((select seq from nx), 9223372036854775807)
          and ($5::bigint is null or m.seq < $5::bigint)
          and m.kind in ('text', 'file') and (m.body -> 'fixed') is distinct from 'true'::jsonb
          and m.sender_id = any($4::uuid[])
          and nullif(btrim(m.body ->> 'text'), '') is not null${person}
        order by m.seq desc
        limit 20`,
      [e.id, e.conversationId, e.initiatorId, [e.initiatorId, e.targetId, e.ownerId, e.targetOwnerId], before],
    );
    for (const m of rows) {
      const text = withoutLinksAndCalls(m.text ?? "").trim();
      if (text !== "") found.push(text);
      if (found.length === PREVIOUS) return found.reverse();
    }
    if (rows.length < 20) return found.reverse();
    before = rows.at(-1)!.seq;
  }
}

/**
 * The seam `RouteChecks` (D2): the routing of the post `cleanedText` of `run`'s errand, for R3 to apply in the post's claim. The judge is
 * asked on A's count (`ownerId` = the errand's owner) with `{topic: the opening as displayed, previous, text}` and nothing else; it is not
 * asked at all while every threshold is null (`unsure_low`, nothing spent). Its answer: scores (D2's rules), `failed` → `unsure_failed`,
 * `spent` → `unsure_spent`; a call that throws or scores that are not whole → `unsure_failed`; `consults` is then no. An errand that is not
 * open, or has no S or no opening, asks nothing: `unsure_failed` (the post itself is refused at its own re-check); so does a read that
 * fails (no answer, never a rejection). With every threshold null nothing is read. The opening and reports
 * are never routed: asked for one, it rejects.
 */
export function createRouteChecks(deps: RouteDeps): RouteChecks {
  const unsure = (outcome: RouteOutcome): Route => ({ outcome, consults: false });
  return async (run, cleanedText) => {
    if (!ROUTED.has(run.step)) throw new Error(`routeChecks: a ${run.step} run's post is not routed`);
    const E = deps.config.errands;
    // Every threshold null: nothing to decide, so nothing is read and nothing asked.
    if (allNull(E)) return unsure("unsure_low");
    // The errand and its thread on ONE read-only snapshot, closed before the judge is called (fix round 1): a thread seen open is
    // read as it stood then, so a message written after an End committed later is never shown. A read that fails is no answer.
    let state: { e: ErrandRow; previous: string[] } | null;
    try {
      state = await onSnapshot(deps.db, async (t) => {
        const e = await readErrand(t, run.errandId);
        if (e === null || e.state !== "open" || e.conversationId === null || e.openingText === null) return null;
        return { e, previous: await previousOf(t, e) };
      });
    } catch {
      return unsure("unsure_failed");
    }
    if (state === null) return unsure("unsure_failed");
    const { e, previous } = state;
    let answer: RouteScores | "failed" | "spent";
    try {
      answer = await deps.askRoute(e.ownerId, { topic: e.openingText!, previous, text: cleanedText });
    } catch {
      answer = "failed";
    }
    if (answer === "spent") return unsure("unsure_spent");
    if (answer === "failed" || !whole(answer)) return unsure("unsure_failed");
    return decideRoute(E, answer);
  };
}

/**
 * J1: the seam `AskRoute` over the site judge — one post, one counted call (`askRoute` of judge.ts: the ROUTE choice question
 * and the CONSULTS noul question over `{topic, previous, text}`), its five scores read whole or not at all. `spent` when a
 * judge count refused it, `failed` otherwise. The thresholds are not read here: `createRouteChecks` reads D2's from the
 * configuration (null = the rule never holds; every one null = nothing is asked).
 */
export function createAskRoute(deps: ErrandJudgeDeps): AskRoute {
  return (ownerId, state) => askRoute(deps, ownerId, state);
}

/**
 * D2, what an outcome does to the counters of the post's claim (`claimTurn`'s `counters`; the fuse is the claim's own): a confident outcome
 * resets `unsure_run`, an unsure one adds one; an `owner` outcome, J2's `consults` yes or the run's `consult_owner` call (`consulted`) add
 * ONE unanswered consultation to the writer's side (once per message), and that side is being consulted now.
 * An extension's post (`step` `extension`, fix round 1) is A's answer reaching X: it resets `unsure_run` whatever its routing, and X's
 * unanswered consultations. If it consults A again, the one change of the claim cannot reset and add: it resets, and `consulting` is X
 * (the count under-reads that one consultation, never ending the thread on consultations A has just answered).
 */
export function routeCounters(route: Route, writer: Side, o: { consulted?: boolean; step?: ErrandStep } = {}): Omit<CounterChange, "fuse"> {
  const extension = o.step === "extension";
  const change: Omit<CounterChange, "fuse"> = { unsure: route.outcome.startsWith("unsure_") && !extension ? "add" : "reset" };
  const consults = route.outcome === "owner" || route.consults || o.consulted === true;
  if (extension) change.consults = { initiator: "reset" };
  if (consults) {
    if (!extension) change.consults = { [writer]: "add" };
    change.consulting = writer;
  }
  return change;
}

/**
 * D2, how the post ends the thread, read on the counters AFTER its claim: `consults` (provisional) when a side's unanswered consultations
 * reached `CONSULTS_LIMIT`; `grace` (provisional) when an unsure post brought `unsure_run` to `routeGrace` + 2; `settled` when it is a
 * confident `done` or `circles`; else null (the other side's turn). The endings that pre-empt these (an End, privacy, budget, the fuse) are
 * R3's, decided before.
 */
export function routeEnd(
  config: Pick<Config, "errands">,
  route: Route,
  after: { unsureRun: number; initiatorConsults: number; targetConsults: number },
): "consults" | "grace" | "settled" | null {
  if (after.initiatorConsults >= CONSULTS_LIMIT || after.targetConsults >= CONSULTS_LIMIT) return "consults";
  if (route.outcome === "done" && (after.initiatorConsults > 0 || after.targetConsults > 0)) return null;
  if (route.outcome.startsWith("unsure_")) return after.unsureRun >= config.errands.routeGrace + 2 ? "grace" : null;
  return route.outcome === "done" || route.outcome === "circles" ? "settled" : null;
}

/** §2: the one count of a routed post, `errand_route {outcome, end?}` exactly (`end` only for a provisional ending) — codes only. */
export function logRoute(log: Pick<FastifyBaseLogger, "info">, route: Route, end: "consults" | "grace" | "settled" | null): void {
  log.info(
    { metric: "errand_route", outcome: route.outcome, ...(end === "grace" || end === "consults" ? { end } : {}) },
    "an errand's post was routed",
  );
}
