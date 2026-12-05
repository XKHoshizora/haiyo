import type { Config } from "../config.ts";
import type { Queryable } from "../db.ts";
import { reach, type Reach } from "../social/reach.ts";
import { readRecord } from "./askback.ts";
import type { ErrandRow } from "./types.ts";

/**
 * ERRANDS F1, fix round 1, item 7 (the brief's need 3; the controller's ruling): an answer needs no approval. Errand `e` (Y → X, B's) is an
 * ANSWER when its starting instruction answered a report (askback.ts `AskRecord.answers`, written by ask.ts for an unnamed turn bound to a
 * thread) and that report was one of an errand X → Y — the reverse pair — that OPENED (it was sent) and was DELIVERED to `e`'s own side
 * (B, through Y, in Y's own conversation). The errand X sent is the ground of Y's one answer to it (one answer errand per report: the
 * binding allows only the latest report of the newest thread). Three statements; read only where `reach` answered `no_access`.
 */
export async function answerGround(q: Queryable, errandId: string): Promise<boolean> {
  const started = await q.query<{ id: string }>("select id from errand_instructions where errand_id = $1 and outcome = 'started' and revision = 0 limit 1", [errandId]);
  if (!started.rows[0]) return false;
  const answers = (await readRecord(q, started.rows[0].id))?.answers;
  if (typeof answers !== "string") return false;
  const { rows } = await q.query(
    `select 1 from errands e
       join errand_deliveries d on d.message_id = $2::bigint and d.kind = 'report' and d.owner_id = e.owner_id and d.agent_id = e.initiator_id
       join messages m on m.id = d.message_id and m.conversation_id = e.own_conversation_id
       join errands g on g.id = d.errand_id and g.initiator_id = e.target_id and g.target_id = e.initiator_id and g.opened_at is not null
      where e.id = $1`,
    [errandId, answers],
  );
  return rows.length > 0;
}

/**
 * THE way of an errand's initiator to its target (`reach(X, Y, 'social')`, X's own row with Y), with item 7's one exception beside it: a
 * contact policy that would ask for approval (`no_access`: no live row of the target's for the initiator) does not hold an ANSWER errand
 * (`answerGround`). Everything else of reach still decides — a block, a bar, a deleted or disabled Agent, the switch — and no contact row
 * is created or changed by it. Every place that re-reads an errand's way (the post, a turn's post, the run's admission, a report's post,
 * an extension's post) reads it here.
 */
export async function errandReach(q: Queryable, e: Pick<ErrandRow, "id" | "initiatorId" | "targetId">, config: Pick<Config, "social">): Promise<Reach> {
  const r = await reach(q, e.initiatorId, e.targetId, "social", config);
  return r === "no_access" && (await answerGround(q, e.id)) ? "ok" : r;
}
