import type { EndedRuns } from "../agents/group-leave.ts";
import type { Config } from "../config.ts";
import type { Queryable, Tx } from "../db.ts";
import { BUILT, lockForPost, type Built, type QueueClamp } from "./basis.ts";
import { bumpCard, republishCards } from "./deliver.ts";
import { pastLifetime, takeFinals } from "./engine.ts";
import { removeSupplement } from "./extension.ts";
import type { PostDeps } from "./opening.ts";
import { personReach } from "./person-reach.ts";
import { addDelivery, endErrand, endOrHalt, haltedPrefix, isHalted, isPerson, lockErrand, oweFinal, personNews, personReplied, readErrand } from "./store.ts";
import type { EndCause, EndReason, ErrandRow, Fuse, LineCode, QueuedTurn, Side } from "./types.ts";

/**
 * A person card has ONE life (docs/design/2026-12-08-person-card-one-life.md, Revision 2, §1): `drafting → holding → open → ended`, never
 * `done` by this code. Three rules, each one function, and nothing else decides:
 *  - R-open, `personOpen`: whether the card is open to an act now — asked under the errand's lock by every act on it;
 *  - R-close, `closePerson`: THE one real close (the caller holds S's row, X's and the errand's); `haltPerson` hands one on from a caller
 *    without S's row (deferred.ts `endDeferred` makes it); `closePersonNow` makes one in its own transaction after a refused act rolled back;
 *  - R-deadline: `engine.ts pastLifetime` on `coalesce(person_last_at, opened_at)` (migration 097; `tagMessage` its one writer).
 * Nothing here logs a name, a handle or a word.
 */

/** How a person card closes (§1's table): its ending, by whom, and A's line — the reason's own when absent, none when null. */
export interface How {
  reason: EndReason;
  by?: string;
  cause?: EndCause;
  side?: Side;
  line?: LineCode | null;
  fuse?: Fuse;
}

/** What R-open says of a card: open to the act; closed (nothing to do); or still open but due to close `how` (the caller closes it). */
export type PersonOpen = "ok" | { closed: true } | { close: How };

/**
 * R-open (§1): person card `e` (its row read under its lock by the caller) is open to an act at `now` (ms) only when it is a person errand,
 * `open`, not halted (`isHalted`), before its deadline (`pastLifetime`: `coalesce(person_last_at, opened_at) + lifetimeHours`), errands,
 * Agent social and `crossOwner` on, X neither deleted, disabled nor paused, and P reachable (`personReach`). Anything not open, or halted:
 * `{ closed: true }`. Open but a reason found: `{ close: how }` — the deadline (P never replied: `no_reply`; P replied: no line, A reads
 * 已办完), a switch, X's side (as `postToPerson` reads it: deleted, disabled, paused), P unreachable. Reads only; at most four statements.
 */
export async function personOpen(t: Queryable, e: ErrandRow, now: number, deps: { config: Pick<Config, "errands" | "social"> }): Promise<PersonOpen> {
  if (!isPerson(e) || e.state !== "open") return { closed: true };
  if (await isHalted(t, e.id)) return { closed: true };
  const E = deps.config.errands;
  if (pastLifetime(e, E.lifetimeHours, now)) {
    return (await personReplied(t, e.id)) ? { close: { reason: "expired", line: null } } : { close: { reason: "expired", cause: "no_reply", side: "target" } };
  }
  if (!E.enabled || !deps.config.social.enabled || !E.crossOwner) return { close: { reason: "unavailable", cause: "switch" } };
  const x = (
    await t.query<{ paused: boolean; deleted: boolean; disabled: boolean }>(
      "select paused, deleted_at is not null as deleted, disabled_at is not null as disabled from agents where principal_id = $1",
      [e.initiatorId],
    )
  ).rows[0];
  if (!x || x.deleted) return { close: { reason: "unavailable", cause: "deleted", side: "initiator" } };
  // (X disabled by the operator: `declined` on X's side, as opening.ts ends it — A reads `unavailable_self`.)
  if (x.disabled) return { close: { reason: "declined", side: "initiator" } };
  if (x.paused) return { close: { reason: "unavailable", cause: "paused", side: "initiator" } };
  if ((await personReach(t, { ownerId: e.ownerId, agentId: e.initiatorId, personId: e.targetId })) !== "ok") {
    return { close: { reason: "unavailable", cause: "unreachable", side: "target" } };
  }
  return "ok";
}

/**
 * The queue's clamp right after a close: what is built, and no turns at all (`turnsPerSide` 0). A closed card owes no `step` — its
 * ending dropped every obligation with no endpoint — and a `final` or a `late` is never held back by the turns' cap (basis.ts
 * `heldBackSql` reads it of `step` / `answer` only), so the configured cap is not needed here, and none is pretended.
 */
const finalsClamp = (built: Built): QueueClamp => ({ built, turnsPerSide: 0 });

/** What a close did: the runs its ending ended, and X's final when it was queued now (for the caller to announce). */
export interface Closed {
  ended: EndedRuns;
  queued: QueuedTurn | null;
}

/**
 * R-close (§1): THE close of person card `e` (its row locked by the caller, who holds S's row and X's before it: [pairs →] S → X → errand),
 * `how` as §1's table says. In this order: (1) an unposted supplement removed (extension.ts `removeSupplement`) and A told once
 * (`supplement_unsent`); (2) `endErrand` — never `built`: its delete names only the unfixed obligations, `end_seq` frozen, A's line by
 * `how` (`line: null`: none); (3) the turns' fuse recorded when `how.fuse`; (4) one final of X's iff P said something no written report of
 * X's covers (store.ts `personNews`) — owed at the frozen endpoint and queued when X has no run in S (engine.ts `takeFinals`); (5) the halt
 * mark and the acceptance marks gone, the card's push marked. A closing line is held until the final or its told refusal (deliver.ts
 * `CLOSING_HELD`). A card not yet opened (`drafting`, `holding`: no S) ends by plain `endErrand`. Not live → null, nothing written.
 */
export async function closePerson(t: Tx, e: ErrandRow, how: How, deps: { built?: Built } = {}): Promise<Closed | null> {
  const built = deps.built ?? BUILT;
  const o = {
    ...(how.by !== undefined ? { by: how.by } : {}),
    ...(how.cause !== undefined ? { cause: how.cause } : {}),
    ...(how.side !== undefined ? { side: how.side } : {}),
    ...(how.line !== undefined ? { line: how.line } : {}),
  };
  if (e.state === "drafting" || e.state === "holding") {
    const ended = await endErrand(t, e.id, how.reason, o);
    return ended === null ? null : { ended, queued: null };
  }
  if (!isPerson(e) || e.state !== "open") return null;
  if (await removeSupplement(t, e)) {
    await addDelivery(t, { errandId: e.id, ownerId: e.ownerId, agentId: e.initiatorId, kind: "line", code: "supplement_unsent" });
  }
  const ended = await endErrand(t, e.id, how.reason, { ...o, viaClose: true });
  if (ended === null) return null;
  if (how.fuse !== undefined) await t.query("update errands set fuse = $2 where id = $1", [e.id, how.fuse]);
  let queued: QueuedTurn | null = null;
  if (await personNews(t, e.id)) {
    await oweFinal(t, e.id, "initiator");
    queued = await takeFinals(t, e.id, finalsClamp(built));
  }
  await t.query("delete from errand_marks where starts_with(key, $1) or starts_with(key, $2)", [haltedPrefix(e.id), `errand-accepted:${e.id}:`]);
  await bumpCard(t, e.id, built);
  return { ended, queued };
}

/**
 * The halt (§1): a close asked by a caller WITHOUT S's row (an unfriending, a block, a bar, a pause, a delete, a disable) — store.ts
 * `endOrHalt`'s open branch: the card's runs halted and the card marked with `how` (`errand-halted:<id>|reason|cause|side`), so R-open
 * bars every act at once; the caller's `AfterCommit` → deferred.ts `endDeferred` (the sweep, after a crash) closes it through
 * `closePerson`. A card not yet opened ends at once (`endErrand`). The caller holds the errand's row.
 */
export async function haltPerson(t: Tx, id: string, how: Pick<How, "reason" | "by" | "cause" | "side">): Promise<EndedRuns | null> {
  return endOrHalt(t, id, how.reason, { ...(how.by !== undefined ? { by: how.by } : {}), ...(how.cause !== undefined ? { cause: how.cause } : {}), ...(how.side !== undefined ? { side: how.side } : {}) }, true);
}

/**
 * A close found by an act that could not close it itself (it held no S row, or it was refused and rolled back): in a transaction of its
 * own under the post's locks (pairs → S → X's row → the errand), R-open asked again — still due to close → `closePerson` with what R-open
 * says now. After commit A's card drawn again and the ending to `AfterCommit`. (Today's `endPersonUnreachable`, generalised.) Whether it closed.
 */
export async function closePersonNow(deps: PostDeps, errandId: string): Promise<boolean> {
  const head = await readErrand(deps.db, errandId);
  if (!head || !isPerson(head)) return false;
  let closed: Closed | null = null;
  await deps.db.tx(async (t) => {
    closed = null;
    await lockForPost(t, head);
    const e = await lockErrand(t, errandId);
    if (!e) return;
    const open = await personOpen(t, e, (deps.now ?? Date.now)(), deps);
    if (typeof open === "string" || !("close" in open)) return;
    closed = await closePerson(t, e, open.close, deps.built ? { built: deps.built } : {});
  });
  const c = closed as Closed | null;
  if (c === null) return false;
  await republishCards(deps, errandId);
  deps.afterCommit?.(errandId, { ended: c.ended, queued: c.queued });
  return true;
}
