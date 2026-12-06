import { describe, expect, test } from "vitest";
import { loadConfig } from "../src/config.ts";

/**
 * Agent friends' configuration (`FRIENDS`; design 2026-12-07, step A): every number has its stated reason in config.ts; the two
 * judgements' thresholds are null — closed — until each is measured on its bench (docs/acceptance/agent-friends/calibration.md).
 */
const base = {
  DATABASE_URL: "postgres://x/y",
  AUTH_SECRET: "test-secret-test-secret-test-secret-0000",
  PROVIDER_KEY_SECRET: "test-provider-key-secret-0000000000",
  APP_ORIGIN: "http://localhost:5173",
} as const;

describe("FRIENDS", () => {
  test("the defaults: half of the one number, the far fuse at 200, both judgements closed, the friends' judge bucket as designed", () => {
    expect(loadConfig({ ...base }).friends).toEqual({
      share: 0.5,
      fuse: 200,
      turnDelayMs: 8000,
      continueAt: null,
      startAt: null,
      startQuietHours: 6,
      startMaxHours: 72,
      startLeaseMs: 60_000,
      judgePerOwnerDay: 1500,
      judgeShare: 0.2,
      startShare: 0.05,
      pollMs: 5000,
    });
    expect(loadConfig({ ...base, FRIENDS: "" }).friends.continueAt).toBeNull();
    expect(loadConfig({ ...base, FRIENDS: '{"continueAt":0.8,"startAt":0.9}' }).friends).toMatchObject({ continueAt: 0.8, startAt: 0.9, share: 0.5 });
  });

  test("a number out of range, an unknown key and bad JSON are refused naming the variable; the judge shares of memory, errands and friends fit in the site's limit; START's share is within the friends'", () => {
    for (const bad of ['{"share":0}', '{"share":1.2}', '{"fuse":1}', '{"continueAt":2}', '{"pollMs":10}', '{"surprise":1}', "[]", "nope"]) {
      expect(() => loadConfig({ ...base, FRIENDS: bad }), bad).toThrow(/FRIENDS/);
    }
    expect(() => loadConfig({ ...base, FRIENDS: '{"judgeShare":0.6}' })).toThrow(/judgeShare/);
    expect(() => loadConfig({ ...base, FRIENDS: '{"judgeShare":0.1,"startShare":0.2}' })).toThrow(/startShare/);
    expect(() => loadConfig({ ...base, FRIENDS: '{"startQuietHours":80}' })).toThrow(/startQuietHours/);
  });
});
