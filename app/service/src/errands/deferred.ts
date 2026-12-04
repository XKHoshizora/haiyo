import type { EndedRuns } from "../agents/group-leave.ts";
import { lockAgents } from "../agents/store.ts";
import type { Config } from "../config.ts";
import { lockConversation } from "../conversations/store.ts";
import type { Db, Tx } from "../db.ts";
import { reach } from "../social/reach.ts";
import { endClosed, endErrand, haltedKey, lockErrand } from "./store.ts";
import type { ErrandRow } from "./types.ts";

/**
 * THE ending's locks (I3-4): S's row when the errand has one, both Agents in id order, then the errand — its row as it stands under them.
 * The one helper of End, the limits, the sweep and `endDeferred`.
 */
export async function lockForEnding(t: Tx, e: Pick<ErrandRow, "id" | "conversationId" | "initiatorId" | "targetId">): Promise<ErrandRow | null> {
  if (e.conversationId !== null) await lockConversation(t, e.conversationId);
  await lockAgents(t, [e.initiatorId, e.targetId]);
  return lockErrand(t, e.id);
}

export interface DeferredDeps {
  db: Db;
  config: Pick<Config, "errands" | "social">;
}

/**
 * I3-4 (design v3): the ending a caller without S's row handed on (store.ts `endOrHalt`: the errand's runs halted, the errand marked) —
 * in its own transaction, under the ending's locks. The mark is read first without a lock (one statement; no mark → null, nothing else):
 * so every `AfterCommit` of a lifted build may ask. Under the locks the errand is read again and the REASON is read again, as an admission
 * reads it, in this order — a switch off (`unavailable`, `switch`); the initiator's Agent, then the target's, gone (`unavailable`,
 * `deleted`), disabled (`declined`) or paused (`unavailable`, `paused`), with its side; the way between the two closed (`endClosed`:
 * `declined`, the side whose setting closed it). The first that holds ends the errand through `endErrand`; none (the pause was lifted,
 * the access given back between the two commits) ends nothing — the thread stays open and what its halted run was for is the sweep's lost
 * turn. The mark goes either way, and with an errand no longer open. What the ending ended, or null.
 */
export async function endDeferred(deps: DeferredDeps, errandId: string): Promise<EndedRuns | null> {
  const key = haltedKey(errandId);
  const marked = await deps.db.query("select 1 from errand_marks where key = $1", [key]);
  if ((marked.rowCount ?? 0) === 0) return null;
  return deps.db.tx(async (t) => {
    const head = await t.query<{ id: string; conversationId: string | null; initiatorId: string; targetId: string }>(
      `select id, conversation_id as "conversationId", initiator_id as "initiatorId", target_id as "targetId" from errands where id = $1`,
      [errandId],
    );
    const h = head.rows[0];
    const e = h ? await lockForEnding(t, h) : null;
    // (An open errand's S never changes; one that is not open any more was ended or settled by a holder of its locks.)
    if (h && e && e.conversationId !== h.conversationId) return null;
    const gone = await t.query("delete from errand_marks where key = $1", [key]);
    if (!e || e.state !== "open" || (gone.rowCount ?? 0) === 0) return null;
    const { config } = deps;
    if (!config.errands.enabled || !config.social.enabled || (e.targetOwnerId !== e.ownerId && !config.errands.crossOwner)) {
      return endErrand(t, e.id, "unavailable", { cause: "switch" });
    }
    for (const side of ["initiator", "target"] as const) {
      const ag = (
        await t.query<{ paused: boolean; deleted: boolean; disabled: boolean }>(
          "select paused, deleted_at is not null as deleted, disabled_at is not null as disabled from agents where principal_id = $1",
          [side === "initiator" ? e.initiatorId : e.targetId],
        )
      ).rows[0];
      if (!ag || ag.deleted) return endErrand(t, e.id, "unavailable", { cause: "deleted", side });
      // (As an operator's disable has ended it: the other side's act for A only when the target's Agent is the one disabled.)
      if (ag.disabled) return endErrand(t, e.id, "declined", side === "target" ? { side } : {});
      if (ag.paused) return endErrand(t, e.id, "unavailable", { cause: "paused", side });
    }
    if ((await reach(t, e.initiatorId, e.targetId, "social", config)) !== "ok") return endClosed(t, e);
    return null;
  });
}
