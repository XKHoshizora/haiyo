import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import type { Queryable } from "../src/db.ts";
import { useApp } from "./helpers/harness.ts";
import { sqlOf } from "./helpers/migrations.ts";
import { signUp } from "./helpers/actors.ts";

const { app, db } = useApp({ agentWorker: false });
const [up, down] = sqlOf("report_handled");

it("a report can be closed as handled; undone, such a report stays closed, as dismissed, and none can be closed so", async () => {
  const [a, b] = [await signUp(app, "mrh_a"), await signUp(app, "mrh_b")];
  const outcomes = async (q: Queryable) => (await q.query<{ outcome: string }>("select outcome from agent_reports order by created_at")).rows.map((r) => r.outcome);
  const close = (q: Queryable, outcome: string) =>
    q.query("insert into agent_reports (id, reporter_id, target_kind, person_id, reason, handled_at, outcome) values ($1, $2, 'person', $3, 'other', now(), $4)", [randomUUID(), a.id, b.id, outcome]);
  await db.tx(async (t) => {
    await close(t, "handled");
    await t.query(down);
    expect(await outcomes(t)).toEqual(["dismissed"]);
    await t.query("savepoint before");
    await expect(close(t, "handled")).rejects.toThrow(/agent_reports_outcome_check/);
    await t.query("rollback to savepoint before");
    await t.query(up);
    await close(t, "handled");
    expect((await outcomes(t)).sort()).toEqual(["dismissed", "handled"]);
  });
});
