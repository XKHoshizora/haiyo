import { describe, expect, it } from "vitest";
import { formatSpend, readSpend } from "../src/memory/spend.ts";
import { signUp } from "./helpers/actors.ts";
import { useApp } from "./helpers/harness.ts";

/**
 * T0.0 of 越用越懂你 (docs/design/2026-12-08-knows-you-better.md): what memory really spends of the 20 points a day, measured
 * read-only from `memory_usage`, the memory runs' usage records and the counters. Synthetic rows only; the output holds numbers and
 * nothing else.
 */
const { app, db } = useApp({ agentWorker: false });

const POINT = 1_000_000;
async function usedOn(owner: string, day: string, pts: number): Promise<void> {
  await db.query("insert into memory_usage (owner_id, day, used_micro) values ($1, $2::date, $3)", [owner, day, Math.round(pts * POINT)]);
}
async function call(owner: string, pts: number, at: string): Promise<void> {
  const run = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, owner_id, status, started_at, finished_at, caller_id, lane, source, model, charge_to, hold_micro, money_rule)
     values ('memory', $1, 'done', $2::timestamptz, $2::timestamptz, $1, 'own', 'site', 'fast', 'memory', 0, 1) returning id`,
    [owner, at],
  );
  await db.query(
    `insert into usage_records (owner_id, run_id, purpose, source, model, cost_micro, memory_micro, outcome, created_at)
     values ($1, $2, 'memory', 'site', 'fast', $3, $3, 'done', $4::timestamptz)`,
    [owner, run.rows[0]!.id, Math.round(pts * POINT), at],
  );
}

describe("memory-spend: what memory used of the daily allowance", () => {
  it("nothing recorded: says so, and every number is zero", async () => {
    const r = await readSpend(db, 30, 20);
    expect(r).toMatchObject({ ownerDays: 0, owners: 0, median: 0, p95: 0, max: 0, atCap: 0, calls: 0 });
    expect(formatSpend(r)).toBe("no memory spend recorded yet");
  });

  it("the four numbers of a known set of owner-days, one call's cost, and the counters of the same days", async () => {
    const a = (await signUp(app, "spend_a")).id;
    const b = (await signUp(app, "spend_b")).id;
    const c = (await signUp(app, "spend_c")).id;
    // Five owner-days inside the window: 1, 2, 3, 4 and 19.9 points; one far outside it, and one that used nothing.
    await usedOn(a, "2026-11-30", 1);
    await usedOn(a, "2026-12-01", 2);
    await usedOn(b, "2026-12-01", 3);
    await usedOn(b, "2026-12-02", 4);
    await usedOn(c, "2026-12-02", 19.9);
    await usedOn(c, "2026-10-01", 20);
    await usedOn(a, "2026-12-02", 0);
    // Three memory calls in the window (0.1, 0.2, 0.6 points), one long before it, and a reply's record that is no memory call.
    await call(a, 0.1, "2026-12-01T03:00:00Z");
    await call(b, 0.2, "2026-12-01T04:00:00Z");
    await call(c, 0.6, "2026-12-02T05:00:00Z");
    await call(c, 9, "2026-10-01T05:00:00Z");
    await db.query("insert into usage_records (owner_id, purpose, source, model, cost_micro, free_micro, outcome, created_at) values ($1, 'reply', 'site', 'fast', 5000000, 5000000, 'done', '2026-12-01T03:00:00Z')", [a]);
    await db.query(
      `insert into memory_stats (day, name, n) values ('2026-12-01', 'review_run', 7), ('2026-12-02', 'review_run', 4), ('2026-12-02', 'memory_refused_allowance', 2),
                                                     ('2026-12-01', 'hearsay_call', 3), ('2026-10-01', 'review_run', 100), ('2026-12-02', 'note_added', 50)`,
    );

    const r = await readSpend(db, 7, 20);
    // The median of 1, 2, 3, 4, 19.9 is 3; the 95th percentile (interpolated) 4 + 0.8 × 15.9 = 16.72; the most 19.9.
    expect(r).toMatchObject({ days: 7, freeDailyPoints: 20, ownerDays: 5, owners: 3, median: 3, p95: 16.72, max: 19.9 });
    // One call: the median of 0.1, 0.2, 0.6 is 0.2; p95 0.2 + 0.9 × 0.4 = 0.56; 19.9 >= 20 - 0.56, so one owner-day is at the allowance.
    expect(r).toMatchObject({ calls: 3, callMedian: 0.2, callP95: 0.56, callMax: 0.6, atCap: 1 });
    expect(r).toMatchObject({ reviewRuns: 11, hearsayCalls: 3, summaryRuns: 0, refused: 2 });

    const out = formatSpend(r);
    expect(out).toContain("median 3   p95 16.72   max 19.9");
    expect(out).toContain("owner-days at the allowance  1");
    expect(out).toContain("room left at the p95 day     3.28 points");
    // Numbers only: no id of anyone is printed.
    for (const id of [a, b, c]) expect(out).not.toContain(id);
  });

  it("writes nothing: the read runs in a read-only transaction", async () => {
    const o = (await signUp(app, "spend_ro")).id;
    await usedOn(o, "2026-12-02", 5);
    await db.tx(async (t) => {
      await t.query("set transaction read only");
      expect((await readSpend(t, 30, 20)).ownerDays).toBe(1);
    });
  });
});
