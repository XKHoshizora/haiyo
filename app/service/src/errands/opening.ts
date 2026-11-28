import type { EndedRuns } from "../agents/group-leave.ts";
import { lockAgents } from "../agents/store.ts";
import type { Config } from "../config.ts";
import { lockConversation } from "../conversations/store.ts";
import { exactTs } from "../memory/write.ts";
import { republishCards, type DeliverDeps } from "./deliver.ts";
import { guardHit, guardItems, reveals, type GuardDeps, type GuardItem } from "./guard.ts";
import type { AfterCommit } from "./seams.ts";
import { addDelivery, endErrand, errandOfRun, lockErrand, owe } from "./store.ts";

/**
 * Errands (托办), lane A: the opening — accepted (A7b), held, withdrawn or posted (A9) (docs/design/2026-11-28-errands-plan.md, "The opening
 * run in A's own conversation"; v2 §3.2 "Checks before anything leaves"). Nothing here logs a text: counters only.
 */

export interface OpeningDeps extends GuardDeps {
  config: GuardDeps["config"] & Pick<Config, "social">;
  /** After commit: an ending's runs, and what the errand's state change owes (the outbox): the `AfterCommit` seam. */
  afterCommit?: AfterCommit;
  /** A delivered card pushed to its owner again (X17). */
  realtime?: DeliverDeps["realtime"];
  /** After an opening was held (committed): its post is due at `holdUntil` (the service's timer, A9). */
  held?: (errandId: string, holdUntil: Date) => void;
  /** The service's clock (ms): the hold window is on it, and so is the `Date` of every answer. Default `Date.now`. */
  now?: () => number;
}

/** Of the guard's items, those `text` hits verbatim (each item alone): what the ladder's second hit offers on the vault card. */
const guardHits = (text: string, items: readonly GuardItem[]): GuardItem[] => items.filter((i) => guardHit(text, [i]));

/**
 * `acceptOpening(runId, cleanedText)` (the `AcceptOpening` seam; A7b): the opening run's "post", which writes no message.
 *  1. the run must be an `opening` run of a `drafting` errand at the errand's revision (else `ended`: nothing more for the run);
 *  2. the verbatim guard (`guardItems` at the run's revision; counted `errand_guard {at: "opening"}`), then — only when it passed —
 *     `reveals` on the site judge; `no_count` (the judge count used up) → `endErrand(unavailable, judge)` → `ended`;
 *  3. clean → in one transaction (A's own conversation's row → X's → the errand's): `opening_text`, `drafting → holding`, `hold_until` =
 *     now + `holdSeconds` on the service's clock (the same owner: now), `requeued = false` → after commit the card drawn again and the
 *     hold timed (`held`) → `held`;
 *  4. a hit on attempt 1 → `opening_attempt = 2`, `requeued = false`, `owe(initiator, 'rewrite')` (taken at this run's own end) →
 *     `rewrite`; on attempt 2 → `endErrand(private)`, and the vault notes hit (a guard hit: those the text holds verbatim; else those
 *     `reveals` named) listed `related` at the errand's revision with a vault-card delivery → `private`.
 * Every ending hands its `EndedRuns` to `AfterCommit` after commit.
 */
export async function acceptOpening(deps: OpeningDeps, runId: string, cleanedText: string): Promise<"held" | "rewrite" | "private" | "ended"> {
  const E = deps.config.errands;
  const run = await errandOfRun(deps.db, runId);
  if (!run || run.step !== "opening") throw new Error("errands: not an opening run");
  const errandId = run.errandId;
  const before = (await deps.db.query<{ state: string; revision: number; owner_id: string; opening_attempt: 1 | 2 }>(
    "select state, revision, owner_id, opening_attempt from errands where id = $1",
    [errandId],
  )).rows[0];
  if (!before || before.state !== "drafting" || (run.revision !== null && run.revision !== before.revision)) return "ended";
  const revision = run.revision ?? before.revision;

  const items = await guardItems(deps.db, errandId, revision);
  const verbatim = guardHits(cleanedText, items);
  let hits: GuardItem[] = verbatim;
  if (verbatim.length > 0) {
    deps.log.info({ metric: "errand_guard", at: "opening" }, "an errand's text met the verbatim guard");
  } else {
    const judged = await reveals(deps, { id: errandId, ownerId: before.owner_id }, cleanedText, revision);
    if (judged.verdict === "no_count") {
      const ended = await deps.db.tx((t) => endErrand(t, errandId, "unavailable", { cause: "judge" }));
      deps.afterCommit?.(errandId, { ended });
      return "ended";
    }
    hits = judged.hits;
  }

  const now = new Date((deps.now ?? Date.now)());
  let ended: EndedRuns | null = null;
  let holdUntil: Date | null = null;
  const outcome = await deps.db.tx(async (t): Promise<"held" | "rewrite" | "private" | "ended"> => {
    const head = await t.query<{ own_conversation_id: string; initiator_id: string }>("select own_conversation_id, initiator_id from errands where id = $1", [errandId]);
    const h = head.rows[0]!;
    await lockConversation(t, h.own_conversation_id);
    await lockAgents(t, [h.initiator_id]);
    const e = await lockErrand(t, errandId);
    // Changed meanwhile (withdrawn, ended, a newer revision, a rewrite already recorded): nothing more for this run.
    if (!e || e.state !== "drafting" || e.revision !== revision || e.openingAttempt !== before.opening_attempt) return "ended";
    if (hits.length === 0) {
      holdUntil = e.targetOwnerId === e.ownerId ? now : new Date(now.getTime() + E.holdSeconds * 1000);
      await t.query("update errands set opening_text = $2, state = 'holding', hold_until = $3, requeued = false where id = $1", [errandId, cleanedText, holdUntil]);
      return "held";
    }
    if (e.openingAttempt === 1) {
      await t.query("update errands set opening_attempt = 2, requeued = false where id = $1", [errandId]);
      await owe(t, errandId, "initiator", "rewrite");
      return "rewrite";
    }
    ended = await endErrand(t, errandId, "private");
    const notes = hits.filter((i) => i.kind !== "hearsay");
    if (notes.length > 0) {
      await t.query(
        `insert into errand_notes (errand_id, revision, note_kind, note_id, note_version, vault, how)
         select $1, $2, x.kind, x.id, n.version, true, 'related'
           from unnest($3::text[], $4::uuid[]) as x (kind, id)
           join lateral (
             select ${exactTs("o.updated_at")} as version from owner_notes o where x.kind = 'owner' and o.id = x.id and o.owner_id = $5
             union all
             select ${exactTs("g.updated_at")} from agent_notes g where x.kind = 'self' and g.id = x.id and g.agent_id = $6
           ) n on true
         on conflict (errand_id, note_kind, note_id) do update set how = 'related', note_version = excluded.note_version, vault = true, revision = excluded.revision
           where errand_notes.how <> 'unsaid'`,
        [errandId, e.revision, notes.map((i) => i.kind), notes.map((i) => i.id), e.ownerId, e.initiatorId],
      );
      await addDelivery(t, { errandId, ownerId: e.ownerId, agentId: e.initiatorId, kind: "vault", n: e.revision });
    }
    return "private";
  });
  if (outcome === "held") {
    await republishCards(deps, errandId);
    deps.held?.(errandId, holdUntil!);
  } else if (outcome === "rewrite") {
    await republishCards(deps, errandId);
  } else if (outcome === "private") {
    deps.afterCommit?.(errandId, { ended });
  }
  return outcome;
}
