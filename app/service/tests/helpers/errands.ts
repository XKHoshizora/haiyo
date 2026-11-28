import type { FastifyInstance } from "fastify";
import { ensureSocial } from "../../src/conversations/store.ts";
import { readErrand } from "../../src/errands/store.ts";
import type { ErrandRow, ErrandState } from "../../src/errands/types.ts";
import type { Actor } from "./actors.ts";
import { mustCreateAgent } from "./agents.ts";

// Errands fixtures (plan, Step 0, Task 0.2). FROZEN from Step 0's merge: both errands lanes seed their errands through this function, so
// a change here is a change of what every lane's tests stand on.

export interface SeededErrand {
  errand: ErrandRow;
  /** A's Agent (the initiator). */
  x: string;
  /** The target Agent: B's when `b` was given, else a second of A's. */
  y: string;
  /** A's own conversation with X. */
  own: string;
  /** The social conversation of X and Y (`opened`), else null. */
  s: string | null;
}

/**
 * An errand of `a`'s Agent X toward Agent Y, written straight into the database: two Agents made through the API (Y `b`'s when given,
 * else a second of `a`'s), A's own conversation with X (the one its creation made), and with `opened` the social conversation of X and
 * Y through `ensureSocial` with the row for X on Y live (`agent_contacts`: Y's, its subject X, its person A, `approved`). The errand is
 * inserted in `state` (default `drafting`), `strong` (default true); every other column its default, except: with `opened`, S and
 * `opened_at` now; `ended`, `end_reason` `withdrawn`. `opened` defaults to whether `state` is `open` or `done` (the schema wants S then).
 */
export async function seedErrand(
  app: FastifyInstance,
  o: { a: Actor; b?: Actor; state?: ErrandState; strong?: boolean; opened?: boolean },
): Promise<SeededErrand> {
  const state = o.state ?? "drafting";
  const opened = o.opened ?? (state === "open" || state === "done");
  const xAgent = await mustCreateAgent(app, o.a);
  const yAgent = await mustCreateAgent(app, o.b ?? o.a);
  const x = xAgent.id as string;
  const y = yAgent.id as string;
  const own = xAgent.conversationId as string;
  const db = app.deps.db;
  const s = opened
    ? await db.tx(async (t) => {
        const { conversationId } = await ensureSocial(t, x, y);
        await t.query(
          `insert into agent_contacts (agent_id, subject_id, person_id, state, basis) values ($1, $2, $3, 'live', 'approved')
           on conflict do nothing`,
          [y, x, o.a.id],
        );
        return conversationId;
      })
    : null;
  const { rows } = await db.query<{ id: string }>(
    `insert into errands (owner_id, initiator_id, target_id, target_owner_id, own_conversation_id, conversation_id, strong, state, end_reason, opened_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, case when $8 = 'ended' then 'withdrawn' end, case when $6::uuid is not null then now() end)
     returning id`,
    [o.a.id, x, y, (o.b ?? o.a).id, own, s, o.strong ?? true, state],
  );
  const errand = await readErrand(db, rows[0]!.id);
  return { errand: errand!, x, y, own, s };
}
