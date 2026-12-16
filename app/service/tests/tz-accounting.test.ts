import { describe, expect, it } from "vitest";
import { freeUsedToday, freshAccountingDay, memoryUsedToday, nextSiteMidnight, siteDay } from "../src/accounts/store.ts";
import { TIME_ZONE_HEADER } from "../src/accounts/zone.ts";
import type { Db, Queryable, Tx } from "../src/db.ts";
import { errandJudgementsOn } from "../src/errands/judge.ts";
import { judgementsOn, memoryJudgementsOn } from "../src/judge/day.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { useApp } from "./helpers/harness.ts";

/**
 * The accounting day (task TZ, part a): when the free daily points refill, the errands' and the judges' day numbers, every daily budget —
 * one day for everybody, UTC by default (`SITE_TIMEZONE`, now "the accounting day" only), whatever zone a person is in. And the day the
 * default changes (Asia/Shanghai → UTC) on an existing database: the boundary moves once, as written below, and
 * `accounting:fresh-day` (`freshAccountingDay`) makes it the generous one.
 */
const { app, db } = useApp({ agentWorker: false });

const carried = async (who: Actor, zone: string) =>
  expect((await app.inject({ method: "GET", url: "/api/me", headers: { cookie: who.cookie, [TIME_ZONE_HEADER]: zone } })).statusCode).toBe(200);
const POINT = 1_000_000n;
const spend = (owner: string, day: string, points: bigint, table = "free_usage") =>
  db.query(`insert into ${table} (owner_id, day, used_micro) values ($1, $2::date, $3)`, [owner, day, (points * POINT).toString()]);

describe("the accounting day is UTC for everybody", () => {
  it("the default; a Tokyo and a Los Angeles account at an instant their dates differ: one day, one refill instant", async () => {
    expect(app.deps.config.siteTimezone).toBe("UTC");
    const tokyo = await signUp(app, "acc_tokyo");
    const la = await signUp(app, "acc_la");
    await carried(tokyo, "Asia/Tokyo");
    await carried(la, "America/Los_Angeles");
    // 2026-12-07 20:00 UTC: Tuesday 05:00 in Tokyo, Monday 12:00 in Los Angeles. The day is 2026-12-07 for both.
    const at = new Date("2026-12-07T20:00:00Z");
    expect(siteDay(at, app.deps.config.siteTimezone)).toBe("2026-12-07");
    expect(nextSiteMidnight(at, app.deps.config.siteTimezone).toISOString()).toBe("2026-12-08T00:00:00.000Z");
    await spend(tokyo.id, "2026-12-07", 50n);
    await spend(la.id, "2026-12-07", 70n);
    expect(await freeUsedToday(db, tokyo.id, at, app.deps.config.siteTimezone)).toBe(50n * POINT);
    expect(await freeUsedToday(db, la.id, at, app.deps.config.siteTimezone)).toBe(70n * POINT);
    // And the usage page names the same refill instant for both (each browser shows it in its own clock).
    const [t, l] = [await api(app, tokyo, "GET", "/api/usage"), await api(app, la, "GET", "/api/usage")];
    const nextUtcMidnight = nextSiteMidnight(new Date(), "UTC").toISOString();
    expect([t.json.free.resetsAt, l.json.free.resetsAt, t.json.memory.resetsAt]).toEqual([nextUtcMidnight, nextUtcMidnight, nextUtcMidnight]);
    // The use of others' replies names it too (the web words "… 恢复" from it).
    expect((await api(app, tokyo, "GET", "/api/me/others-use")).json.resetsAt).toBe(nextUtcMidnight);
  });
});

describe("the day the default changes (Asia/Shanghai → UTC) on an existing database", () => {
  it("deployed between 00:00 and 16:00 UTC: the day's label is the same, so the day's counter runs on — that day lasts 32 hours on one allowance", async () => {
    const p = await signUp(app, "acc_case_a");
    const deploy = new Date("2026-12-08T02:00:00Z"); // 10:00 in Shanghai, the same date
    expect([siteDay(deploy, "Asia/Shanghai"), siteDay(deploy, "UTC")]).toEqual(["2026-12-08", "2026-12-08"]);
    await spend(p.id, "2026-12-08", 150n); // spent since 2026-12-07 16:00 UTC (Shanghai's midnight)
    expect(await freeUsedToday(db, p.id, deploy, "UTC")).toBe(150n * POINT);
    // Before: refilled at 2026-12-08 16:00 UTC. After: at 2026-12-09 00:00 UTC.
    expect([nextSiteMidnight(deploy, "Asia/Shanghai").toISOString(), nextSiteMidnight(deploy, "UTC").toISOString()]).toEqual(["2026-12-08T16:00:00.000Z", "2026-12-09T00:00:00.000Z"]);
    expect(await freeUsedToday(db, p.id, new Date("2026-12-08T20:00:00Z"), "UTC")).toBe(150n * POINT);
    // The operator's fresh day: the counters of the changed day start at nothing — the generous side.
    const forgiven = await freshAccountingDay(db, deploy, "UTC");
    expect(forgiven.rows).toBeGreaterThanOrEqual(1);
    expect(await freeUsedToday(db, p.id, deploy, "UTC")).toBe(0n);
  });

  it("deployed between 16:00 and 24:00 UTC: the label goes back a day — the spent Shanghai day is read again until 00:00 UTC, then the next starts with what was spent since 16:00 UTC; the fresh day forgives both", async () => {
    const p = await signUp(app, "acc_case_b");
    const deploy = new Date("2026-12-07T20:00:00Z"); // 04:00 on 2026-12-08 in Shanghai
    expect([siteDay(deploy, "Asia/Shanghai"), siteDay(deploy, "UTC")]).toEqual(["2026-12-08", "2026-12-07"]);
    await spend(p.id, "2026-12-07", 200n); // Shanghai's 2026-12-07, all spent
    await spend(p.id, "2026-12-08", 30n); // since 16:00 UTC
    await spend(p.id, "2026-12-07", 4n, "memory_usage");
    expect(await freeUsedToday(db, p.id, deploy, "UTC")).toBe(200n * POINT);
    expect(await memoryUsedToday(db, p.id, deploy, "UTC")).toBe(4n * POINT);
    expect(await freeUsedToday(db, p.id, new Date("2026-12-08T01:00:00Z"), "UTC")).toBe(30n * POINT);
    const forgiven = await freshAccountingDay(db, deploy, "UTC");
    expect(forgiven.rows).toBeGreaterThanOrEqual(3);
    expect(await freeUsedToday(db, p.id, deploy, "UTC")).toBe(0n);
    expect(await memoryUsedToday(db, p.id, deploy, "UTC")).toBe(0n);
    expect(await freeUsedToday(db, p.id, new Date("2026-12-08T01:00:00Z"), "UTC")).toBe(0n);
  });

  it("the fresh day leaves the days before the changed one as they are (they are history)", async () => {
    const p = await signUp(app, "acc_old");
    await spend(p.id, "2026-12-01", 9n);
    await freshAccountingDay(db, new Date("2026-12-07T20:00:00Z"), "UTC");
    expect(await freeUsedToday(db, p.id, new Date("2026-12-01T12:00:00Z"), "UTC")).toBe(9n * POINT);
  });

  it("without the fresh day, case B costs a person who spent both Shanghai days 28 hours from a 20:00 UTC deploy (8 more than Shanghai's own refill)", async () => {
    const p = await signUp(app, "acc_case_b_wait");
    const deploy = new Date("2026-12-07T20:00:00Z");
    await spend(p.id, "2026-12-07", 200n); // Shanghai's 2026-12-07, all spent
    await spend(p.id, "2026-12-08", 200n); // Shanghai's 2026-12-08 since 16:00 UTC, all spent too
    // Under Shanghai it would come back at 2026-12-08 16:00 UTC (20 hours). Under UTC both rows are read in turn: nothing left until 2026-12-09 00:00 UTC.
    expect(nextSiteMidnight(deploy, "Asia/Shanghai").toISOString()).toBe("2026-12-08T16:00:00.000Z");
    for (const at of ["2026-12-07T23:59:00Z", "2026-12-08T16:00:00Z", "2026-12-08T23:59:00Z"]) expect([at, await freeUsedToday(db, p.id, new Date(at), "UTC")]).toEqual([at, 200n * POINT]);
    expect(await freeUsedToday(db, p.id, new Date("2026-12-09T00:00:00Z"), "UTC")).toBe(0n);
  });

  it("the fresh day leaves the errands' judgements: their sum is errands' share of the site's judge budget (as `judge_usage` is the site's); memory's, each owner's own day, starts afresh under the site's total", async () => {
    const p = await signUp(app, "acc_errand_judge");
    const day = "2026-12-07";
    await db.query("insert into errand_judge_usage (owner_id, day, calls) values ($1, $2::date, 40)", [p.id, day]);
    await db.query("insert into judge_usage (day, calls) values ($1::date, 100) on conflict (day) do update set calls = excluded.calls", [day]);
    await db.query("insert into memory_judge_usage (owner_id, day, calls) values ($1, $2::date, 7)", [p.id, day]);
    expect([await judgementsOn(db, day), await errandJudgementsOn(db, day), await memoryJudgementsOn(db, day)]).toEqual([100, 40, 7]);
    await freshAccountingDay(db, new Date("2026-12-07T20:00:00Z"), "UTC");
    expect([await judgementsOn(db, day), await errandJudgementsOn(db, day), await memoryJudgementsOn(db, day)]).toEqual([100, 40, 0]);
    // The owner's own memory judgements of the day start afresh.
    expect((await db.query("select count(*)::int as n from memory_judge_usage where owner_id = $1", [p.id])).rows[0].n).toBe(0);
  });

  it("one transaction: a failure part-way leaves every counter as it was — nobody is half refilled, and running it again is the first run", async () => {
    const p = await signUp(app, "acc_atomic");
    const deploy = new Date("2026-12-07T20:00:00Z");
    await spend(p.id, "2026-12-07", 200n);
    await spend(p.id, "2026-12-07", 4n, "memory_usage");
    await db.query("insert into memory_judge_usage (owner_id, day, calls) values ($1, '2026-12-07', 3)", [p.id]);
    // A database that fails at the per-owner memory judgements, after the money counters.
    const breaks = (sql: string) => /delete from memory_judge_usage/.test(sql);
    const wrap = (q: Queryable) => ({
      query: (sql: string, params?: unknown[]) => (breaks(sql) ? Promise.reject(new Error("interrupted")) : q.query(sql, params as unknown[])),
    });
    const flaky = { ...wrap(db), tx: <T>(fn: (t: Tx) => Promise<T>) => db.tx((t) => fn(wrap(t) as unknown as Tx)) };
    await expect(freshAccountingDay(flaky as unknown as Db, deploy, "UTC")).rejects.toThrow("interrupted");
    expect([await freeUsedToday(db, p.id, deploy, "UTC"), await memoryUsedToday(db, p.id, deploy, "UTC")]).toEqual([200n * POINT, 4n * POINT]);
    await freshAccountingDay(db, deploy, "UTC");
    expect([await freeUsedToday(db, p.id, deploy, "UTC"), await memoryUsedToday(db, p.id, deploy, "UTC")]).toEqual([0n, 0n]);
  });

  it("it runs once an accounting date: a second run that date changes nothing — what was spent since the first stays — and says when the first ran; another date is a run of its own", async () => {
    const p = await signUp(app, "acc_twice");
    await spend(p.id, "2026-12-08", 150n);
    const first = await freshAccountingDay(db, new Date("2026-12-08T02:00:00Z"), "UTC");
    expect([first.rows, first.already]).toEqual([1, null]);
    await spend(p.id, "2026-12-08", 20n); // spent since the first run
    const later = new Date("2026-12-08T05:00:00Z");
    const again = await freshAccountingDay(db, later, "UTC");
    expect(again.rows).toBe(0);
    expect(again.already).toBeInstanceOf(Date);
    expect(await freeUsedToday(db, p.id, later, "UTC")).toBe(20n * POINT);
    // The mark: the accounting date, the zone it ran under and how many counter rows went.
    expect((await db.query("select day::text as day, time_zone, removed from accounting_fresh_days")).rows).toEqual([{ day: "2026-12-08", time_zone: "UTC", removed: 1 }]);
    // Under another zone the same instant is another accounting date (2026-12-08 05:00 UTC is 12-08 in Tokyo too: refused; 12-07 in Los Angeles: its own).
    expect((await freshAccountingDay(db, later, "Asia/Tokyo")).already).toBeInstanceOf(Date);
    const la = await freshAccountingDay(db, later, "America/Los_Angeles");
    expect(la.already).toBeNull();
    expect((await db.query("select day::text as day, time_zone from accounting_fresh_days order by day")).rows).toEqual([
      { day: "2026-12-07", time_zone: "America/Los_Angeles" },
      { day: "2026-12-08", time_zone: "UTC" },
    ]);
  });

  it("the day's allowance reminders start afresh with it: a used-up one not said yet is never said to a refilled owner, and the day's may be said again", async () => {
    const p = await signUp(app, "acc_reminders");
    const remind = (day: string, threshold: string, delivered: boolean) =>
      db.query(`insert into allowance_reminders (owner_id, day, threshold, delivered_at) values ($1, $2::date, $3, ${delivered ? "now()" : "null"})`, [p.id, day, threshold]);
    await remind("2026-12-07", "empty", false);
    await remind("2026-12-07", "warn", true);
    await remind("2026-12-07", "balance", true);
    await freshAccountingDay(db, new Date("2026-12-07T20:00:00Z"), "UTC");
    // (A balance crossing is no allowance of the day: it stays.)
    expect((await db.query("select threshold from allowance_reminders where owner_id = $1 order by threshold", [p.id])).rows).toEqual([{ threshold: "balance" }]);
  });
});
