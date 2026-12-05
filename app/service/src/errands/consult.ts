import type { Config } from "../config.ts";
import type { Queryable } from "../db.ts";
import type { ConsultOwner } from "./seams.ts";

/**
 * Milestone 2, D4 (F1, item 4): the `ConsultOwner` seam (seams.ts) — what `consult_owner({about})` answers. The consultation itself is made
 * at the post (the port hands `consulted` to the post's claim when this answered `noted`; engine.ts `consults`), so nothing is written here
 * and `about` is neither stored nor logged:
 *  - `unavailable` when errands are off (`ERRANDS.enabled`);
 *  - `noted` when run `run.runId` is a `step` or `answer` run of an errand, of `run.agentId` in `run.conversationId`, still running and not
 *    interrupted, its errand `open` in that conversation (S) — a run whose message will post;
 *  - `not_now` for anything else (an ordinary reply, a report or extension run, a run interrupted or ended, a thread no longer open).
 * One statement.
 */
export function createConsultOwner(deps: { db: Queryable; config: Pick<Config, "errands"> }): ConsultOwner {
  return async (run) => {
    if (!deps.config.errands.enabled) return "unavailable";
    const { rows } = await deps.db.query(
      `select 1 from agent_runs r join errands e on e.id = r.errand_id
        where r.id = $1 and r.agent_id = $2 and r.conversation_id = $3 and r.errand_step in ('step', 'answer')
          and r.status = 'running' and r.interrupted is null
          and e.state = 'open' and e.conversation_id = r.conversation_id and r.agent_id in (e.initiator_id, e.target_id)`,
      [run.runId, run.agentId, run.conversationId],
    );
    return rows.length > 0 ? "noted" : "not_now";
  };
}
