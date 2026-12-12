import { describe, expect, test } from "vitest";
import { loadConfig } from "../src/config.ts";

/**
 * Agent friends' configuration (`FRIENDS`; design 2026-12-07, step A; who speaks next, design 2026-12-10): every number has its stated
 * reason in config.ts; both judgements are closed as shipped — CONTINUE (`continues` false) until its held-out half passes, START (`startAt`
 * null) until its threshold is measured on its bench (docs/acceptance/agent-friends/calibration.md).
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
      groups: false,
      groupAt: 0.5,
      share: 0.5,
      fuse: 200,
      turnDelayMs: 8000,
      continues: false,
      startAt: null,
      startQuietHours: 6,
      startMaxHours: 72,
      startLeaseMs: 60_000,
      judgePerOwnerDay: 1500,
      judgeShare: 0.2,
      startShare: 0.05,
      pollMs: 5000,
    });
    expect(loadConfig({ ...base, FRIENDS: '{"groups":true,"groupAt":0.8}' }).friends).toMatchObject({ groups: true, groupAt: 0.8, continues: false });
    expect(loadConfig({ ...base, FRIENDS: "" }).friends.continues).toBe(false);
    expect(loadConfig({ ...base, FRIENDS: '{"continues":true,"startAt":0.9}' }).friends).toMatchObject({ continues: true, startAt: 0.9, share: 0.5 });
  });

  test("a number out of range, an unknown key and bad JSON are refused naming the variable; START's share is within the friends'", () => {
    for (const bad of ['{"groupAt":0}', '{"groupAt":1.1}', '{"share":0}', '{"share":1.2}', '{"fuse":1}', '{"continues":1}', '{"continues":"yes"}', '{"pollMs":10}', '{"surprise":1}', "[]", "nope"]) {
      expect(() => loadConfig({ ...base, FRIENDS: bad }), bad).toThrow(/FRIENDS/);
    }
    // CONTINUE's old threshold is gone: an environment that still sets it is told what to do instead.
    for (const old of ['{"continueAt":0.8}', '{"continueAt":null}']) expect(() => loadConfig({ ...base, FRIENDS: old }), old).toThrow(/continueAt was removed.*continues: true/);
    expect(() => loadConfig({ ...base, FRIENDS: '{"judgeShare":0.1,"startShare":0.2}' })).toThrow(/startShare/);
    expect(() => loadConfig({ ...base, FRIENDS: '{"startQuietHours":80}' })).toThrow(/startQuietHours/);
  });
});
