import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { siteNumberClear, siteNumberSet } from "../src/admin/commands/site-numbers.ts";
import type { Config } from "../src/config.ts";
import { pictureQuote, type Pictures } from "../src/images/pipeline.ts";
import { nextSiteMidnight, siteDay } from "../src/accounts/store.ts";
import {
  inRange,
  isPending,
  nextDay,
  parseSiteNumbers,
  readableEntry,
  republishSiteNumbers,
  searchesAgainstBound,
  searchRoom,
  siteNumber,
  storedOn,
  typedTwice,
  type SiteNumbers,
} from "../src/site-numbers.ts";

/**
 * 每日额度 without a database (src/site-numbers.ts): what an entry stores for a site day, what the commands take, and that EVERY reader in
 * the service goes through `siteNumber` — the source is held to it here, so a reader added later cannot read the deployment's value of one
 * of these numbers past the back office.
 */

const M = 1_000_000;
const TODAY = "2026-12-16";
const TOMORROW = "2026-12-17";
/** A configuration with the deployment's five values: 200 a day, 300 for others, 20 for memory, 13 a search, 25 a picture. */
const config = (siteNumbers: SiteNumbers = {}) =>
  ({
    freeDailyMicro: 200n * 1_000_000n,
    others: { pointsPerDay: 300 },
    memory: { freeDailyPoints: 20 },
    tools: { web: { pointsMicroPerSearch: 13 * M } },
    images: { model: { pointsMicro: 25 * M } },
    siteNumbers,
  }) as unknown as Config;

describe("each number as the day and the back office make it", () => {
  it("a daily change is the deployment's (or the earlier value) until its first day, then the new one; a price is in effect at once", () => {
    const c = config({ freeDaily: { value: 300 * M, from: TOMORROW, earlier: null }, othersDaily: { value: null, from: TOMORROW, earlier: 150 * M }, searchPrice: { value: 7 * M } });
    expect([siteNumber(c, "freeDaily", TODAY), siteNumber(c, "freeDaily", TOMORROW)]).toEqual([200n * 1_000_000n, 300n * 1_000_000n]);
    // A restore waiting for the next reset: the back office's today, the deployment's from tomorrow.
    expect([siteNumber(c, "othersDaily", TODAY), siteNumber(c, "othersDaily", TOMORROW)]).toEqual([150n * 1_000_000n, 300n * 1_000_000n]);
    expect(siteNumber(c, "memoryDaily", TODAY)).toBe(20n * 1_000_000n);
    expect(siteNumber(c, "searchPrice")).toBe(7n * 1_000_000n);
    expect(siteNumber(c, "picturePrice")).toBe(25n * 1_000_000n);
    // A configuration a test built by hand without the published numbers is the deployment's.
    expect(siteNumber({ freeDailyMicro: 5n }, "freeDaily", TODAY)).toBe(5n);
    // A picture's price while the deployment prices no picture: none, whatever is stored (pictures are then off).
    expect(siteNumber({ images: { model: { pointsMicro: null } } as unknown as Config["images"], siteNumbers: { picturePrice: { value: 9 } } }, "picturePrice")).toBeNull();
    expect(siteNumber({ siteNumbers: {} }, "picturePrice")).toBeNull();
  });

  it("what an entry stores for a day, and whether it waits for a later one", () => {
    const waiting = { value: 300 * M, from: TOMORROW, earlier: 250 * M };
    expect([storedOn(waiting, TODAY), storedOn(waiting, TOMORROW), storedOn(waiting, "2027-01-01")]).toEqual([250 * M, 300 * M, 300 * M]);
    expect([isPending(waiting, TODAY), isPending(waiting, TOMORROW), isPending({ value: 1 }, TODAY), isPending(null, TODAY)]).toEqual([true, false, false, false]);
    expect([storedOn({ value: 4 }, undefined), storedOn(null, TODAY)]).toEqual([4, null]);
  });

  it("the next reset's day is the accounting zone's tomorrow by the calendar, also where that day has no midnight", () => {
    // 2026-12-16 23:30 in Shanghai is 15:30 UTC: Shanghai's next day is the 17th, UTC's next day the 17th too; at 16:30 UTC Shanghai is on the 17th.
    expect(nextDay(new Date("2026-12-16T15:30:00Z"), "Asia/Shanghai")).toBe("2026-12-17");
    expect(nextDay(new Date("2026-12-16T16:30:00Z"), "Asia/Shanghai")).toBe("2026-12-18");
    expect(nextDay(new Date("2026-12-16T16:30:00Z"), "UTC")).toBe("2026-12-17");
    // Beirut's summer time starts at 00:00 on 2026-03-29: the clock goes from 23:59:59 to 01:00. The next day is still the 29th, and it
    // begins at that jump (22:00 UTC) — never an instant of the 28th.
    expect(nextDay(new Date("2026-03-28T12:00:00Z"), "Asia/Beirut")).toBe("2026-03-29");
    const reset = nextSiteMidnight(new Date("2026-03-28T12:00:00Z"), "Asia/Beirut");
    expect([reset.toISOString(), siteDay(reset, "Asia/Beirut"), siteDay(new Date(reset.getTime() - 1000), "Asia/Beirut")]).toEqual(["2026-03-28T22:00:00.000Z", "2026-03-29", "2026-03-28"]);
    // An ordinary midnight is where it always was.
    expect(nextSiteMidnight(new Date("2026-12-16T05:00:00Z"), "Asia/Shanghai").toISOString()).toBe("2026-12-16T16:00:00.000Z");
    expect(nextSiteMidnight(new Date("2026-03-08T02:00:00Z"), "America/New_York").toISOString()).toBe("2026-03-08T05:00:00.000Z");
  });

  it("the stored value is read entry by entry: an unreadable entry, a scheduled price or an unknown name is the deployment's", () => {
    const warned: string[] = [];
    const log = { warn: (d: Record<string, unknown>) => void warned.push(String(d.metric)) };
    expect(
      parseSiteNumbers({ freeDaily: { value: 300 * M }, memoryDaily: { value: -1 }, searchPrice: { value: 7, from: TOMORROW, earlier: null }, gone: { value: 1 }, othersDaily: { value: 5, extra: 1 } }, log),
    ).toEqual({ freeDaily: { value: 300 * M } });
    expect(warned).toEqual(["site_number_unreadable", "site_number_unreadable", "site_number_unreadable", "site_number_unreadable"]);
    expect(parseSiteNumbers([], log)).toEqual({});
  });

  it("a stored entry is held to what the page could have saved: the range, whole points for a daily amount, a day of the calendar", () => {
    expect(readableEntry("freeDaily", { value: 300 * M, from: TOMORROW, earlier: 250 * M })).toEqual({ value: 300 * M, from: TOMORROW, earlier: 250 * M });
    for (const bad of [
      { value: 10 * M },
      { value: 300 * M + 1 },
      { value: 300 * M, from: "2026-02-30", earlier: null },
      { value: 300 * M, from: TOMORROW, earlier: 50_000 * M },
      { value: null, from: "2026-13-01", earlier: null },
    ]) {
      expect([bad, readableEntry("freeDaily", bad)]).toEqual([bad, null]);
    }
    expect([readableEntry("searchPrice", { value: 7_250_000 }), readableEntry("searchPrice", { value: 101 * M }), readableEntry("picturePrice", { value: 0 })]).toEqual([{ value: 7_250_000 }, null, { value: 0 }]);
    expect(parseSiteNumbers({ freeDaily: { value: 1 * M }, memoryDaily: { value: 30 * M } })).toEqual({ memoryDaily: { value: 30 * M } });
  });
});

describe("typing errors", () => {
  it("the range of each number, whole points for a daily amount", () => {
    // Every amount in use or under discussion fits (300, 1 000 and 5 000), and each with one digit too many from 5 000 up does not.
    expect([49n, 50n, 300n, 1000n, 5000n, 10_000n, 10_001n, 50_000n].map((points) => inRange("freeDaily", points * 1_000_000n))).toEqual([false, true, true, true, true, true, false, false]);
    expect([inRange("freeDaily", 300_500_000n), inRange("searchPrice", 7_500_000n), inRange("searchPrice", 0n), inRange("searchPrice", 100_000_001n)]).toEqual([false, true, true, false]);
    expect([inRange("memoryDaily", 0n), inRange("othersDaily", 9n * 1_000_000n), inRange("picturePrice", 500n * 1_000_000n)]).toEqual([true, false, true]);
  });

  it("more than threefold either way, or from or to 0, is typed twice", () => {
    expect([typedTwice(200n, 600n), typedTwice(200n, 601n), typedTwice(300n, 100n), typedTwice(300n, 99n)]).toEqual([false, true, false, true]);
    expect([typedTwice(0n, 1n), typedTwice(13n, 0n), typedTwice(0n, 0n), typedTwice(5n, 5n)]).toEqual([true, true, false, false]);
  });
});

describe("the search price never changes a ceiling", () => {
  const tools = (maxPoints: number, deployed: number) => ({ tools: { maxPoints, web: { pointsMicroPerSearch: deployed } } }) as unknown as Config;
  it("a reply's room for searches is a number of them, the deployment's bound over the deployment's price, at least one", () => {
    expect([searchRoom(tools(20, 13 * M)), searchRoom(tools(30, 13 * M)), searchRoom(tools(5, 13 * M)), searchRoom(tools(20, 0))]).toEqual([1, 2, 1, Number.POSITIVE_INFINITY]);
  });

  it("between rounds the searches count against the bound at no more than the deployment's price: a dearer search takes no more room, a reply without one is untouched", () => {
    // 13 a search (the deployment's): what they were charged, as before.
    expect(searchesAgainstBound(tools(20, 13 * M), 1, 13n * 1_000_000n)).toBe(13n * 1_000_000n);
    expect(searchesAgainstBound(tools(20, 13 * M), 1, 7n * 1_000_000n)).toBe(7n * 1_000_000n);
    // 100 a search: still 13 of the bound; none: nothing, whatever the price.
    expect(searchesAgainstBound(tools(20, 13 * M), 1, 100n * 1_000_000n)).toBe(13n * 1_000_000n);
    expect(searchesAgainstBound(tools(20, 13 * M), 0, 0n)).toBe(0n);
  });
});

describe("a command samples the site day under the setting's lock", () => {
  afterEach(() => vi.useRealTimers());
  it("撤回 opened before midnight and taken once the lock comes after it is told the day changed, and changes nothing", async () => {
    // Shanghai: 23:59:59 on 2026-12-16, then the lock comes at 00:00:01 on the 17th, when the 300 it would take back is in effect.
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-16T15:59:59Z") });
    const entry = { value: 300 * M, from: "2026-12-17", earlier: null };
    const written: string[] = [];
    const t = {
      query: async (sql: string) => {
        if (sql.includes("pg_advisory_xact_lock")) vi.setSystemTime(new Date("2026-12-16T16:00:01Z"));
        if (sql.includes("from site_settings")) return { rows: [{ object: true, present: true, entry }], rowCount: 1 };
        written.push(sql);
        return { rows: [], rowCount: 0 };
      },
    } as never;
    const ctx = { config: { ...config(), siteTimezone: "Asia/Shanghai" }, auditId: async () => "1", afterCommit: () => {} } as never;
    await expect(siteNumberClear.run(t, ctx, { name: "freeDaily", expected: entry, day: "2026-12-16", action: "withdraw" })).rejects.toMatchObject({ code: "site_number_day_changed" });
    await expect(siteNumberSet.run(t, ctx, { name: "freeDaily", expected: entry, day: "2026-12-16", value: 250 * M })).rejects.toMatchObject({ code: "site_number_day_changed" });
    expect(written.filter((q) => /insert|update|delete/i.test(q))).toEqual([]);
  });
});

describe("publishing after a commit", () => {
  it("a failed publication is tried again until one succeeds", async () => {
    let calls = 0;
    const q = {
      query: async () => {
        calls += 1;
        if (calls < 3) throw Object.assign(new Error("busy"), { code: "57014" });
        return { rows: [{ value: { searchPrice: { value: 7 * M } } }], rowCount: 1 };
      },
    } as never;
    const config = { siteNumbers: {} } as { siteNumbers: SiteNumbers };
    const said: string[] = [];
    const log = { warn: (d: Record<string, unknown>) => void said.push(String(d.metric)), error: (d: Record<string, unknown>) => void said.push(String(d.metric)) };
    await republishSiteNumbers(q, config, log, [5, 5]);
    expect(config.siteNumbers).toEqual({});
    await expect.poll(() => config.siteNumbers, { timeout: 2000 }).toEqual({ searchPrice: { value: 7 * M } });
    expect([calls, said]).toEqual([3, ["site_numbers_publish_failed", "site_numbers_republished"]]);
  });
});

describe("a picture's quote", () => {
  it("at the price its reply was admitted at, else at the price in effect now; a price that is not the deployment's is named as the back office's", () => {
    const quote = { pointsMicro: 25n * 1_000_000n, costMicroUsd: 25_000n, model: "img", priceVersion: "2026-12" };
    const p = { quote, config: config({ picturePrice: { value: 30 * M } }) } as unknown as Pictures;
    expect(pictureQuote(p)).toEqual({ ...quote, pointsMicro: 30n * 1_000_000n, priceVersion: "back-office:30000000" });
    expect(pictureQuote(p, 25n * 1_000_000n)).toBe(quote);
    expect(pictureQuote({ quote, config: config() } as unknown as Pictures)).toBe(quote);
  });
});

/** Every `.ts` file under `dir`. */
function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? sources(full) : name.endsWith(".ts") ? [full] : [];
  });
}

describe("one reader", () => {
  it("no code but src/site-numbers.ts reads the deployment's value of a number the back office may change (comments aside)", () => {
    const src = new URL("../src", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1");
    // What reads a deployment's value: the free daily points, others' daily part, memory's daily amount, the search and the picture price.
    const reads = /\.freeDailyMicro\b|\.others\.pointsPerDay\b|\.memory\.freeDailyPoints\b|\.pointsMicroPerSearch\b|\.model\.pointsMicro\b/;
    // Where it may: the one reader; the configuration that loads them; the pictures' readiness and their deployment quote at start (a
    // picture's price is then read through `pictureQuote`, which asks `siteNumber`).
    const allowed = new Set(["site-numbers.ts", "config.ts", path.join("images", "settings.ts")]);
    const found: string[] = [];
    for (const file of sources(src)) {
      const rel = path.relative(src, file);
      if (allowed.has(rel)) continue;
      const code = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
      code.split("\n").forEach((line, i) => {
        if (reads.test(line)) found.push(`${rel}:${i + 1}`);
      });
    }
    expect(found).toEqual([]);
  });
});
