import type { EndedRuns } from "../agents/group-leave.ts";
import { lockAgents } from "../agents/store.ts";
import { lockConversation, lockConversationKeys } from "../conversations/store.ts";
import type { Db, Tx } from "../db.ts";
import { takeFinals } from "./engine.ts";
import { closePerson } from "./person-close.ts";
import { endErrand, haltedEnding, haltedPrefix, isPerson, lockErrand } from "./store.ts";
import type { ErrandRow } from "./types.ts";

/**
 * THE ending's locks (I3-4): A's own conversation with X `for key share`, S's row when the errand has one, both Agents in id order, then
 * the errand — its row as it stands under them. The one helper of End, the limits, the sweep and `endDeferred`. The key comes first for
 * the reason said at basis.ts `lockForPost`: an ending writes the errand more than once. (That conversation is written once with the
 * errand and never changes: read without a lock.)
 */
export async function lockForEnding(t: Tx, e: Pick<ErrandRow, "id" | "conversationId" | "initiatorId" | "targetId">): Promise<ErrandRow | null> {
  const own = await t.query<{ id: string }>("select own_conversation_id as id from errands where id = $1", [e.id]);
  await lockConversationKeys(t, own.rows.map((r) => r.id));
  if (e.conversationId !== null) await lockConversation(t, e.conversationId);
  await lockAgents(t, [e.initiatorId, e.targetId]);
  return lockErrand(t, e.id);
}

/**
 * I3-4 (design v3): the ending a caller without S's row handed on (store.ts `endOrHalt`: the errand's runs halted, the errand marked
 * with the ending it decided) — made here, in a transaction of its own, under the ending's locks. The mark is read first without a lock
 * (one statement; no mark → null, nothing else): so every `AfterCommit` of a lifted build may ask. Under the locks the errand is read
 * again: still open, it ends through `endErrand` with the reason, cause and side its mark carries — exactly what the caller's own
 * transaction wrote before I3, one commit later (the reason is NOT asked again: a pause lifted or an access given back in between ended
 * the errand before I3 too). No longer open (ended or settled meanwhile by a holder of its locks): nothing. The mark goes either way.
 * The conversation of an open errand never changes, so it is safe to read its id before locking.
 */
export async function endDeferred(deps: { db: Db }, errandId: string): Promise<EndedRuns | null> {
  const prefix = haltedPrefix(errandId);
  const marked = await deps.db.query("select 1 from errand_marks where starts_with(key, $1) limit 1", [prefix]);
  if ((marked.rowCount ?? 0) === 0) return null;
  return deps.db.tx(async (t) => {
    const head = await t.query<{ id: string; conversationId: string | null; initiatorId: string; targetId: string }>(
      `select id, conversation_id as "conversationId", initiator_id as "initiatorId", target_id as "targetId" from errands where id = $1`,
      [errandId],
    );
    const h = head.rows[0];
    const e = h ? await lockForEnding(t, h) : null;
    if (h && e && e.conversationId !== h.conversationId) return null;
    const gone = await t.query<{ key: string }>("delete from errand_marks where starts_with(key, $1) returning key", [prefix]);
    const key = gone.rows.map((r) => r.key).sort()[0];
    if (!e || e.state !== "open" || key === undefined) return null;
    const { reason, ...o } = haltedEnding(key);
    // (One life, §1: a person card halted by `haltPerson` closes through THE close, under these locks — its supplement told, its one
    // final iff P said something unreported.)
    if (isPerson(e)) return (await closePerson(t, e, { reason, ...o }))?.ended ?? null;
    // (I3 step 4: the ending closes the thread — both finals owed, B's line by the ending — and, S's row held here, each side's final is
    // queued when its Agent is free; the worker's next claim finds it.)
    const ended = await endErrand(t, e.id, reason, { ...o });
    if (ended !== null) await takeFinals(t, e.id, { turnsPerSide: 1 });
    return ended;
  });
}
