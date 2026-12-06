import { describe, expect, it } from "vitest";
import { freeUsedToday, freshAccountingDay, memoryUsedToday, nextSiteMidnight, siteDay } from "../src/accounts/store.ts";
import { TIME_ZONE_HEADER } from "../src/accounts/zone.ts";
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
});
