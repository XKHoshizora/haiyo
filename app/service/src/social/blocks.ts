import { endWaitingWhere } from "../agents/external/waiting.ts";
import type { EndedRuns } from "../agents/group-leave.ts";
import { appendDirectNotice } from "../conversations/store.ts";
import type { Tx } from "../db.ts";
import type { Built } from "../errands/basis.ts";
import type { StoredMessage } from "../messages/model.ts";
import { endUnreachable } from "../errands/person-reach.ts";
import { endGrants, liftBlockBar, setBar, withPersonEndings } from "./agent-contacts.ts";
import { endFriendshipsOnBlock } from "./friendships.ts";
import { lockPair } from "./pair.ts";

// The read-only pair questions live in relations.ts (a leaf module conversations can import).
export { areFriends, blockBetween, canDirectSend } from "./relations.ts";

export interface BlockResult {
  /** False when the block already existed. */
  created: boolean;
  /** Live pending requests this block cancelled (withdrawn if the blocker sent it, rejected if received). */
  cancelledRequestIds: string[];
  /** The "blocked" notice in the pair's direct conversation, when the block is new and they have one. */
  notices: StoredMessage[];
  /**
   * The replies a new block stopped (a block of an Agent ends its blocker's row on it, `left`): the caller runs `announceEnded`. With
   * `errands`, the errands it ended (`declined`, errands A13a): for `AfterCommit` (else the sweep delivers their lines).
   */
  ended: EndedRuns & { errands?: string[] };
}

const SAME_PAIR =
  "least(from_id, to_id) = least($1::uuid, $2::uuid) and greatest(from_id, to_id) = greatest($1::uuid, $2::uuid)";

/**
 * Blocking is one-directional, leaves any friendship alone, and cancels live pending requests between the
 * pair. A pending request already past its deadline is recorded as what it already reads as: expired.
 * Nothing changes (and nothing is to be announced) when the block existed already: `created` is false and
 * no request is cancelled, since none can be sent while it exists.
 */
export async function blockPrincipal(t: Tx, blocker: string, blocked: string, built?: Built, people = true): Promise<BlockResult> {
  await lockPair(t, blocker, blocked);
  const ins = await t.query(
    "insert into blocks (blocker_id, blocked_id) values ($1, $2) on conflict do nothing",
    [blocker, blocked],
  );
  await t.query(
    `update friend_requests set status = 'expired', resolved_at = now()
      where status = 'pending' and expires_at < now() and ${SAME_PAIR}`,
    [blocker, blocked],
  );
  const cancelled = await t.query<{ id: string }>(
    `update friend_requests
        set status = case when from_id = $1 then 'withdrawn' else 'rejected' end, resolved_at = now()
      where status = 'pending' and ${SAME_PAIR}
      returning id`,
    [blocker, blocked],
  );
  const created = (ins.rowCount ?? 0) > 0;
  const notice = created ? await appendDirectNotice(t, { event: "blocked", actorId: blocker, principalId: blocked }) : null;
  // After the notice (the lock order). Blocking a person writes the bar, through the one writer, in this transaction, and it ends
  // every row between the two sides. Blocking an Agent ends the blocker's own row on it, `left`, and stops what they called on it;
  // it writes no bar (a bar is between two people).
  let ended: BlockResult["ended"] = { cancelled: [], running: [] };
  if (created) {
    const kind = (await t.query<{ kind: "human" | "agent" }>("select kind from principals where id = $1", [blocked])).rows[0]?.kind;
    // (Errands A13a: the blocker's live errands toward that Agent end `declined` with it, whichever of the blocker's Agents asked, and so
    // do that Agent's live errands toward the blocker's Agents (fix round 5); the rows of the blocker's Agents on it are left as they were —
    // see the lane report on D22. The blocker is the actor: for the other errands' owners it is the other side's ending, fix round 5 item 1.)
    // (An errand to a person, P2: a person's block of the asking Agent ends it at once, after the grants — errands/person-reach.ts; a
    // block between two people goes through `setBar`, which ends it the same way. `people`: whether person errands are looked for at all —
    // errands/person-reach.ts `personEndingsOn`, the route's; off, no statement of theirs.)
    // (P3 fix round 1, I: the person errands between the two are locked inside `endGrants`, before any run row — `persons` —, then ended.)
    if (kind === "agent") ended = withPersonEndings(await endGrants(t, { agentId: blocked, subjectIds: [blocker] }, "left", { errandsOf: blocker, actor: blocker, ...(built ? { built } : {}), ...(people ? { persons: [blocker, blocked] as const } : {}) }), await endUnreachable(t, blocker, blocked, people));
    else if (kind === "human") ended = await setBar(t, blocker, blocked, "block", built, people);
    // Agent friends (step A §2.3): the blocker's own Agents are no longer that Agent's friends (`barred`), after its row was taken above.
    if (kind === "agent") await endFriendshipsOnBlock(t, blocker, blocked);
    // The 留言 between the two sides, wherever they wait — a group's too (the review of 2026-12-16; a social conversation's went with its
    // row above): the blocker's own left for that Agent, or for an Agent of that person's, are withdrawn, and so are that person's left
    // for the blocker's Agents — on purpose: blocking someone means no longer receiving from them, as in WeChat, so what they left waiting
    // for the blocker's Agents ends too (the controller's ruling of 2026-12-16). Set aside as an ignored one is
    // (agents/external/waiting.ts `endWaitingWhere`); nobody else's is touched. A block made before this ran is met at the release.
    await endWaitingWhere(
      t,
      kind === "agent"
        ? "r.agent_id = $1 and $2 in (r.caller_id, r.receipt_to)"
        : "(r.owner_id = $1 and $2 in (r.caller_id, r.receipt_to)) or (r.owner_id = $2 and $1 in (r.caller_id, r.receipt_to))",
      [blocked, blocker],
    );
  }
  return { created, cancelledRequestIds: cancelled.rows.map((r) => r.id), notices: notice ? [notice] : [], ended };
}

/** Whether a block call changed anything others should hear about. */
export const blockChanged = (r: BlockResult): boolean => r.created || r.cancelledRequestIds.length > 0;

/**
 * The one way a block goes (the core of `unblockPrincipal`; the demo's reset calls it too, without the notice): the block row and,
 * in the same transaction, the `block` bar row of this blocker, and nothing else: the other person's block and anybody's stop
 * stay. Whether a block was removed.
 */
export async function deleteBlock(t: Tx, blocker: string, blocked: string): Promise<boolean> {
  await lockPair(t, blocker, blocked);
  const del = await t.query("delete from blocks where blocker_id = $1 and blocked_id = $2", [blocker, blocked]);
  const removed = (del.rowCount ?? 0) > 0;
  if (removed) await liftBlockBar(t, blocker, blocked);
  return removed;
}

/** Restores nothing but the ability to interact. Returns whether a block was removed, and its notice. */
export async function unblockPrincipal(
  t: Tx,
  blocker: string,
  blocked: string,
): Promise<{ removed: boolean; notices: StoredMessage[] }> {
  const removed = await deleteBlock(t, blocker, blocked);
  const notice = removed ? await appendDirectNotice(t, { event: "unblocked", actorId: blocker, principalId: blocked }) : null;
  return { removed, notices: notice ? [notice] : [] };
}
