import { describe, expect, test } from "vitest";
import { loadConfig } from "../src/config.ts";

/**
 * Agent friends' configuration (`FRIENDS`; design 2026-12-07, step A; who speaks next, design 2026-12-10): every number has its stated
 * reason in config.ts; both judgements are open as shipped since 2026-12-12 (the owner's ruling) — CONTINUE (`continues` true: its held-out
 * half passed its bounds), START (`startAt` 0.6: the threshold its bench chose, both held-out bounds passed;
 * docs/acceptance/agent-friends/calibration.md). `continues: false` and `startAt: null` still close them.
 */
const base = {
  DATABASE_URL: "postgres://x/y",
  AUTH_SECRET: "test-secret-test-secret-test-secret-0000",
  PROVIDER_KEY_SECRET: "test-provider-key-secret-0000000000",
  APP_ORIGIN: "http://localhost:5173",
} as const;

describe("FRIENDS", () => {
  test("the defaults: half of the one number, the far fuse at 200, both judgements open (START at its measured 0.6), a quiet group's openers on at the measured 0.55, the friends' judge bucket as designed", () => {
    expect(loadConfig({ ...base }).friends).toEqual({
      groups: true,
      groupAt: 0.5,
      groupAddressedAt: 0.8,
      groupAddsAt: 0.85,
      groupClosingAt: 0.5,
      groupRoomAt: 0.65,
      groupEachAt: null,
      groupTalk: "observe",
      groupStart: "on",
      groupStartAt: 0.55,
      share: 0.5,
      fuse: 200,
      turnDelayMs: 8000,
      continues: true,
      startAt: 0.6,
      startQuietHours: 6,
      startMaxHours: 72,
      startLeaseMs: 60_000,
      judgePerOwnerDay: 1500,
      judgeShare: 0.2,
      startShare: 0.05,
      pollMs: 5000,
    });
    expect(loadConfig({ ...base, FRIENDS: '{"groups":true,"groupAt":0.8}' }).friends).toMatchObject({ groups: true, groupAt: 0.8, continues: true, startAt: 0.6 });
    expect(loadConfig({ ...base, FRIENDS: "" }).friends).toMatchObject({ continues: true, startAt: 0.6 });
    // An operator still closes either, or both: `continues: false` (nobody speaks after the hello), `startAt: null` (nobody opens).
    expect(loadConfig({ ...base, FRIENDS: '{"continues":false,"startAt":null}' }).friends).toMatchObject({ continues: false, startAt: null, share: 0.5 });
    expect(loadConfig({ ...base, FRIENDS: '{"continues":false}' }).friends).toMatchObject({ continues: false, startAt: 0.6 });
    expect(loadConfig({ ...base, FRIENDS: '{"startAt":null}' }).friends).toMatchObject({ continues: true, startAt: null });
    expect(loadConfig({ ...base, FRIENDS: '{"startAt":0.9}' }).friends).toMatchObject({ continues: true, startAt: 0.9, share: 0.5 });
  });

  test("a number out of range, an unknown key and bad JSON are refused naming the variable; START's share is within the friends'", () => {
    for (const bad of ['{"groupTalk":"yes"}', '{"groupClosingAt":0}', '{"groupEachAt":1.01}', '{"groupAddressedAt":1.01}', '{"groupAddsAt":-1}', '{"groupAt":0}', '{"groupAt":1.1}', '{"share":0}', '{"share":1.2}', '{"fuse":1}', '{"continues":1}', '{"continues":"yes"}', '{"pollMs":10}', '{"surprise":1}', "[]", "nope"]) {
      expect(() => loadConfig({ ...base, FRIENDS: bad }), bad).toThrow(/FRIENDS/);
    }
    // CONTINUE's old threshold is gone: an environment that still sets it is told what to do instead.
    for (const old of ['{"continueAt":0.8}', '{"continueAt":null}']) expect(() => loadConfig({ ...base, FRIENDS: old }), old).toThrow(/continueAt was removed.*continues: true/);
    expect(() => loadConfig({ ...base, FRIENDS: '{"judgeShare":0.1,"startShare":0.2}' })).toThrow(/startShare/);
    expect(() => loadConfig({ ...base, FRIENDS: '{"startQuietHours":80}' })).toThrow(/startQuietHours/);
    // At 0 an Agent would speak into a goodbye. A site that set the threshold of the question before this one starts as it did.
    expect(() => loadConfig({ ...base, FRIENDS: '{"groupStartAt":0}' })).toThrow(/groupStartAt/);
    expect(loadConfig({ ...base, FRIENDS: '{"groupStart":"on","groupStartAt":0.9}' }).friends).toMatchObject({ groupStart: "on", groupStartAt: 0.9 });
    expect(loadConfig({ ...base, FRIENDS: '{"groupStart":"observe"}' }).friends).toMatchObject({ groupStart: "observe", groupStartAt: 0.55 });
    // Null said "not measured yet" while it was not. It is now, and a site that still says so starts.
    for (const mode of ["on", "observe", "off"]) {
      expect(loadConfig({ ...base, FRIENDS: `{"groupStart":"${mode}","groupStartAt":null}` }).friends).toMatchObject({ groupStart: mode, groupStartAt: 0.55 });
    }
  });
});
