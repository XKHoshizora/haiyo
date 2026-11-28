// The service's clock as this page knows it (api/serverClock.js): read from the `Date` header every answer of the service carries, so a
// window the service keeps (an errand's 撤回, fix round 1, finding 4) does not depend on the device's clock being right.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { noteServerDate, resetServerClock, serverNow } from "../src/api/serverClock.js";
import { request } from "../src/api/http.js";

const NOW = new Date(2026, 10, 16, 12, 0).getTime();
const header = (ms) => new Date(ms).toUTCString();

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  resetServerClock();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  resetServerClock();
});

describe("the service's clock", () => {
  it("is the device's until an answer says otherwise", () => {
    expect(serverNow()).toBe(NOW);
  });

  it("a device 5 s fast or 20 s slow reads the service's time within the answer's second", () => {
    noteServerDate(header(NOW - 5000), NOW, NOW);
    expect(Math.abs(serverNow() - (NOW - 5000))).toBeLessThanOrEqual(1000);
    noteServerDate(header(NOW + 20_000), NOW, NOW);
    expect(Math.abs(serverNow() - (NOW + 20_000))).toBeLessThanOrEqual(1000);
  });

  it("an answer that agrees with what is known (within its second and its round trip) changes nothing: no jitter", () => {
    noteServerDate(header(NOW - 5000), NOW, NOW);
    const first = serverNow();
    noteServerDate(header(NOW - 5000), NOW - 500, NOW);
    noteServerDate(header(NOW - 5000), NOW + 100, NOW + 300);
    expect(serverNow()).toBe(first);
  });

  it("an absent, unreadable or slow answer (round trip over 3 s) is not read", () => {
    noteServerDate(null, NOW, NOW);
    noteServerDate("not a date", NOW, NOW);
    noteServerDate(header(NOW + 60_000), NOW - 4000, NOW);
    expect(serverNow()).toBe(NOW);
  });

  it("every answer of request() is read (its Date header)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}", { status: 200, headers: { "Content-Type": "application/json", Date: header(NOW + 30_000) } })),
    );
    await request("GET", "/api/me");
    expect(Math.abs(serverNow() - (NOW + 30_000))).toBeLessThanOrEqual(1000);
  });
});
