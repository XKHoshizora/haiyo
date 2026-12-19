import type { FastifyInstance } from "fastify";
import { ensureSocial } from "../../src/conversations/store.ts";
import type { Db, Queryable, Tx } from "../../src/db.ts";
import { refuseReport, refuseReports } from "../../src/errands/engine.ts";
import { addDelivery, addReport, lockErrand, owedSql, readErrand } from "../../src/errands/store.ts";
import type { ErrandRow, ErrandState, Owed, Side } from "../../src/errands/types.ts";
import type { Actor } from "./actors.ts";
import { mustCreateAgent } from "./agents.ts";

// Errands fixtures (plan, Step 0, Task 0.2; milestone 2's S0a added `owedColumn` and `setOwed`). FROZEN from Step 0's merge: both errands
// lanes seed their errands through this function, so a change here is a change of what every lane's tests stand on.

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
 * `opened_at` now; `ended`, `end_reason` `withdrawn`; `next_side` as `nextSide` says (default null). `opened` defaults to whether `state`
 * is `open` or `done` (the schema wants S then).
 * Fix round 1: `x` and `y` reuse two existing Agents (`x` one of `a`'s; `y` `b`'s when `b` is given, else `a`'s), so a second errand
 * on the same pair — and the same S — can be made; the errand's target owner is then `y`'s owner. Absent: two new Agents, as before.
 */
export async function seedErrand(
  app: FastifyInstance,
  o: { a: Actor; b?: Actor; state?: ErrandState; strong?: boolean; opened?: boolean; x?: string; y?: string; nextSide?: Side | null },
): Promise<SeededErrand> {
  const state = o.state ?? "drafting";
  const opened = o.opened ?? (state === "open" || state === "done");
  const db = app.deps.db;
  const x = o.x ?? ((await mustCreateAgent(app, o.a)).id as string);
  const y = o.y ?? ((await mustCreateAgent(app, o.b ?? o.a)).id as string);
  const own = (await db.query<{ c: string }>("select conversation_id as c from agent_conversations where agent_id = $1", [x])).rows[0]!.c;
  const targetOwner = (await db.query<{ o: string }>("select owner_id as o from principals where id = $1", [y])).rows[0]!.o;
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
    `insert into errands (owner_id, initiator_id, target_id, target_owner_id, own_conversation_id, conversation_id, strong, state, end_reason, opened_at, next_side)
     values ($1, $2, $3, $4, $5, $6, $7, $8, case when $8 = 'ended' then 'withdrawn' end, case when $6::uuid is not null then now() end, $9)
     returning id`,
    [o.a.id, x, y, targetOwner, own, s, o.strong ?? true, state, o.nextSide ?? null],
  );
  const errand = await readErrand(db, rows[0]!.id);
  return { errand: errand!, x, y, own, s };
}

/** Finish the report so the outbox can release the closing line for this owner. */
export async function writeFinal(t: Tx, errandId: string, uptoSeq: number): Promise<void> {
  await addReport(t, { errandId, side: "initiator", kind: "final", text: "OK", uptoSeq });
  // Match the stored report and its delivery to the attempt, as the port does on a successful post.
  await t.query(
    `with bound as (
       update errand_owed o set report_id = p.id from errand_reports p
       where o.errand_id = $1 and o.side = 'initiator' and o.kind = 'final'
         and p.errand_id = o.errand_id and p.side = o.side and p.kind = o.kind and p.upto_seq = o.upto_seq
       returning p.id, o.delivery_key
     ) update errand_deliveries d set owed_key = bound.delivery_key from bound where d.report_id = bound.id`,
    [errandId],
  );
}

export async function postFinal(db: Db, errandId: string): Promise<void> {
  await db.tx(async (t) => {
    const e = await lockErrand(t, errandId);
    if (e?.endSeq == null) throw new Error("postFinal needs a closed thread");
    await writeFinal(t, errandId, e.endSeq);
  });
}

/** An older ending can have the owner's notice but no pending report. */
export async function seedEnded(t: Tx, { errand, x }: SeededErrand): Promise<void> {
  await t.query(
    `update errands set state = 'ended', end_reason = 'cancelled', ended_at = now(), ended_by = owner_id, next_side = null,
       end_seq = (select coalesce(max(seq), 0) from messages where conversation_id = errands.conversation_id)
     where id = $1`,
    [errand.id],
  );
  await addDelivery(t, { errandId: errand.id, ownerId: errand.ownerId, agentId: x, kind: "line", code: "ended_self" });
}

/** Start a report test with an existing closed thread. Each test supplies the obligations under examination. */
export async function seedDone(t: Tx, id: string, o: { provisional?: boolean; fuse?: "turns" | "hours" } = {}): Promise<boolean> {
  const result = await t.query(
    `update errands set state = 'done', ended_at = now(), next_side = null, listening_until = opened_at + interval '72 hours',
       end_seq = (select coalesce(max(seq), 0) from messages where conversation_id = errands.conversation_id),
       provisional = $2, fuse = $3
     where id = $1 and state = 'open'`,
    [id, o.provisional ?? false, o.fuse ?? null],
  );
  return result.rowCount === 1;
}

// ---------- what an errand owes (milestone 2's migration 084: `errand_owed` rows, where milestone 1 had the columns `initiator_owed` and
// `target_owed`). Fixtures that set or read a marker go through these two, so they say what they said before.

/**
 * SQL, a select-list item of a statement on the table `errands` (unaliased; `alias` when it has one): what `side` owes, as the column
 * `<side>_owed` (the store's rule, `owedSql`: the side's highest-ranked obligation, null for none) — the dropped marker column, read the
 * same way.
 */
export const owedColumn = (side: Side, alias = "errands"): string => `${owedSql(side, alias)} as ${side}_owed`;

/**
 * Sets what `side` of errand `errandId` owes, as `update errands set <side>_owed = <kind>` did: `kind` replaces whatever that side owed
 * (null: it owes nothing). The row's revision is the errand's (+ 1 for an `extension`). No state check (a fixture writes what it means to).
 */
export async function setOwed(q: Queryable, errandId: string, side: Side, kind: Owed | null): Promise<void> {
  await q.query(
    `with gone as (delete from errand_owed where errand_id = $1 and side = $2 and kind is distinct from $3::text)
     insert into errand_owed (errand_id, side, kind, revision)
     select id, $2, $3::text, revision + case when $3::text = 'extension' then 1 else 0 end from errands where id = $1 and $3::text is not null
     on conflict do nothing`,
    [errandId, side, kind],
  );
}

/**
 * I3 step 1 (the lanes joined): report run `runId` refused as production records it — on its obligation, TOLD with its side's line
 * (engine.ts `refuseReport`; migration 084 admits no untold refusal). True iff the run is a report run of a party to its errand.
 */
export async function refuseRun(t: Tx, runId: string): Promise<boolean> {
  const { rows } = await t.query<{ errand_id: string; report: "final" | "late"; side: "initiator" | "target" }>(
    `select r.errand_id, r.errand_report as report, case when r.agent_id = e.initiator_id then 'initiator' else 'target' end as side
       from agent_runs r join errands e on e.id = r.errand_id
      where r.id = $1 and r.errand_step = 'report' and r.errand_report is not null and r.agent_id in (e.initiator_id, e.target_id)`,
    [runId],
  );
  const run = rows[0];
  if (!run) return false;
  const e = await lockErrand(t, run.errand_id);
  if (!e) return false;
  await refuseReport(t, e, { id: runId, report: run.report, side: run.side });
  return true;
}

/**
 * I3 step 3: `sides`' finals of errand `errandId` refused as production records a refusal — on the obligation row, TOLD with its side's
 * line (engine.ts `refuseReports`; migration 084 admits no bare `refused_at`). Only finals that are owed, unless `create` (then a side
 * that owes none is first made to owe it at the frozen endpoint, else 0).
 */
export async function refuseFinal(db: Db, errandId: string, sides: readonly Side[] = ["initiator", "target"], o: { create?: boolean } = {}): Promise<void> {
  await db.tx(async (t) => {
    const e = await lockErrand(t, errandId);
    if (!e) throw new Error("refuseFinal: no errand");
    for (const side of sides) {
      if (o.create) {
        await t.query(
          `insert into errand_owed (errand_id, side, kind, revision, upto_seq)
           select e.id, $2, 'final', e.revision, coalesce(e.end_seq, 0) from errands e
            where e.id = $1 and not exists (select 1 from errand_obligations x where x.errand_id = e.id and x.side = $2 and x.kind = 'final')`,
          [errandId, side],
        );
      }
      await refuseReports(t, e, undefined, side);
    }
  });
}
