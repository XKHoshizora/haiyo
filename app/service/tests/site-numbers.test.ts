import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { Config } from "../src/config.ts";
import { pictureQuote, type Pictures } from "../src/images/pipeline.ts";
import { inRange, isPending, nextDay, parseSiteNumbers, siteNumber, storedOn, typedTwice, type SiteNumbers } from "../src/site-numbers.ts";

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

  it("the next reset's day is the accounting zone's tomorrow", () => {
    // 2026-12-16 23:30 in Shanghai is 15:30 UTC: Shanghai's next day is the 17th, UTC's next day the 17th too; at 16:30 UTC Shanghai is on the 17th.
    expect(nextDay(new Date("2026-12-16T15:30:00Z"), "Asia/Shanghai")).toBe("2026-12-17");
    expect(nextDay(new Date("2026-12-16T16:30:00Z"), "Asia/Shanghai")).toBe("2026-12-18");
    expect(nextDay(new Date("2026-12-16T16:30:00Z"), "UTC")).toBe("2026-12-17");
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
});

describe("typing errors", () => {
  it("the range of each number, whole points for a daily amount", () => {
    expect([inRange("freeDaily", 49n * 1_000_000n), inRange("freeDaily", 50n * 1_000_000n), inRange("freeDaily", 2000n * 1_000_000n), inRange("freeDaily", 2001n * 1_000_000n)]).toEqual([false, true, true, false]);
    expect([inRange("freeDaily", 300_500_000n), inRange("searchPrice", 7_500_000n), inRange("searchPrice", 0n), inRange("searchPrice", 100_000_001n)]).toEqual([false, true, true, false]);
    expect([inRange("memoryDaily", 0n), inRange("othersDaily", 9n * 1_000_000n), inRange("picturePrice", 500n * 1_000_000n)]).toEqual([true, false, true]);
  });

  it("more than threefold either way, or from or to 0, is typed twice", () => {
    expect([typedTwice(200n, 600n), typedTwice(200n, 601n), typedTwice(300n, 100n), typedTwice(300n, 99n)]).toEqual([false, true, false, true]);
    expect([typedTwice(0n, 1n), typedTwice(13n, 0n), typedTwice(0n, 0n), typedTwice(5n, 5n)]).toEqual([true, true, false, false]);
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
