import { describe, expect, test } from "vitest";
import { loadConfig } from "../src/config.ts";
import type { Db } from "../src/db.ts";
import type { Built } from "../src/errands/basis.ts";
import { createErrands } from "../src/errands/service.ts";

/** `ERRANDS` (errands Step 0, Task 0.2): every key, its default and its range; a value out of range stops the start naming the group. */
const base = {
  DATABASE_URL: "postgres://x/y",
  APP_ORIGIN: "http://localhost:5173",
  AUTH_SECRET: "x".repeat(32),
  PROVIDER_KEY_SECRET: "p".repeat(32),
};
const errands = (v: unknown) => loadConfig({ ...base, ERRANDS: JSON.stringify(v) }).errands;

const THRESHOLDS = ["intentAt", "useAt", "typedAt", "namedAt", "relatedAt", "revealsAt", "routeReplyAt", "routeReplyNoAt", "routeOwnerAt", "routeDoneAt", "routeCirclesAt", "consultsAt", "continuesAt"] as const;

/**
 * The plan's Task 0.2 table, with the owner's ruling of 2026-11-29 (integration part 3, item 4: 「应该默认打开」, 「对全站开放」): both switches
 * on, `onlyOwners` empty = every owner, the four measured thresholds set; and the daily numbers raised by the ruling of later that day:
 * `threadsPerDay` 50, `threadsPerTargetOwnerDay` 20; and milestone 2's, set by I3's flip (plan §5, "Numbers proposed"): `turnsPerSide`
 * 20, `judgePerOwnerDay` 6000, `judgeShare` 0.3, `threadSearchesPerSide` 10, the six routing thresholds of J1's tuning half,
 * `askerTurnsPerDay` gone.
 */
const DEFAULTS = {
  enabled: true,
  crossOwner: true,
  onlyOwners: [],
  turnsPerSide: 20,
  lifetimeHours: 72,
  extensions: 2,
  threadsPerDay: 50,
  threadsPerTargetOwnerDay: 20,
  askerShare: 0.5,
  askerTurnShare: 0.85,
  notesUse: 8,
  notesNamed: 3,
  notesRelated: 5,
  extensionUse: 3,
  notesPerCall: 20,
  notesCalls: 6,
  revealsCalls: 15,
  openingWeight: 4000,
  ownWordSearches: 3,
  openingOutputTokens: 800,
  stepThreadWeight: 6000,
  stepOutputTokens: 600,
  stepSearches: 1,
  threadSearchesPerSide: 10,
  reportOutputTokens: 600,
  endReportOutputTokens: 300,
  interimReports: 3,
  lateReports: 2,
  holdSeconds: 10,
  pushQuietMinutes: 10,
  revealsMax: 300,
  tieMaxNotes: 2,
  judgePerOwnerDay: 6000,
  judgeShare: 0.3,
  notesLeaseSeconds: 120,
  sweepMs: 60_000,
  vaultNamed: "release",
  unjudgedVault: "send",
  intentAt: 0.5,
  useAt: null,
  typedAt: 0.7,
  namedAt: 0.75,
  relatedAt: null,
  revealsAt: 0.5,
  // Milestone 2: the six routing thresholds as J1's tuning half measured them (I3's flip), and the grace.
  routeReplyAt: 0.85,
  routeReplyNoAt: 0.7,
  routeOwnerAt: 0.05,
  routeDoneAt: 0.3,
  routeCirclesAt: 0.25,
  consultsAt: 0.85,
  // J2: closed until the continuation bench is measured.
  continuesAt: 0.95,
  routeGrace: 2,
};

/** Each numeric key: [min, max, whole]. */
const RANGES: Record<string, [number, number, boolean]> = {
  turnsPerSide: [1, 20, true],
  lifetimeHours: [1, 720, true],
  extensions: [0, 20, true],
  threadsPerDay: [1, 1000, true],
  threadsPerTargetOwnerDay: [1, 1000, true],
  askerShare: [0, 1, false],
  askerTurnShare: [0, 1, false],
  notesUse: [0, 50, true],
  notesNamed: [0, 20, true],
  notesRelated: [0, 20, true],
  extensionUse: [0, 50, true],
  notesPerCall: [1, 100, true],
  notesCalls: [1, 50, true],
  revealsCalls: [1, 100, true],
  openingWeight: [1, 200_000, true],
  ownWordSearches: [0, 10, true],
  openingOutputTokens: [1, 100_000, true],
  stepThreadWeight: [1, 200_000, true],
  stepOutputTokens: [1, 100_000, true],
  stepSearches: [0, 10, true],
  threadSearchesPerSide: [0, 20, true],
  reportOutputTokens: [1, 100_000, true],
  endReportOutputTokens: [1, 100_000, true],
  interimReports: [0, 20, true],
  lateReports: [0, 20, true],
  holdSeconds: [0, 600, true],
  pushQuietMinutes: [0, 1440, true],
  revealsMax: [1, 5000, true],
  tieMaxNotes: [1, 20, true],
  judgePerOwnerDay: [1, 100_000, true],
  judgeShare: [0, 1, false],
  notesLeaseSeconds: [10, 3600, true],
  sweepMs: [1000, 3_600_000, true],
  routeGrace: [0, 5, true],
  ...Object.fromEntries(THRESHOLDS.map((k) => [k, [0, 1, false] as [number, number, boolean]])),
};

describe("ERRANDS", () => {
  test("unset (or empty, or {}) is every default of the plan's table, exactly", () => {
    expect(loadConfig({ ...base }).errands).toEqual(DEFAULTS);
    expect(loadConfig({ ...base, ERRANDS: "" }).errands).toEqual(DEFAULTS);
    expect(errands({})).toEqual(DEFAULTS);
    // Every key of the table is one the group knows, and nothing else.
    // (The five without a numeric range: enabled, crossOwner, onlyOwners, vaultNamed, unjudgedVault.)
    expect(Object.keys(RANGES).length + 5).toBe(Object.keys(DEFAULTS).length);
  });

  test("the eleven measured thresholds default to their measured values, the others read null (a closed gate); each takes null or a number from 0 to 1", () => {
    const c = loadConfig({ ...base }).errands;
    const MEASURED = {
      // J3c: measured for J3b's INTENT (with `others`), chosen by the controller's rule (zero wrong pass, false recipients ≤ 5%).
      intentAt: 0.5,
      typedAt: 0.7,
      namedAt: 0.75,
      revealsAt: 0.5,
      // I3's flip: J1's tuning half (docs/acceptance/errands/calibration.md, route).
      routeReplyAt: 0.85,
      routeReplyNoAt: 0.7,
      routeOwnerAt: 0.05,
      routeDoneAt: 0.3,
      routeCirclesAt: 0.25,
      consultsAt: 0.85,
      // J2, measured by the controller (calibration.md, continues).
      continuesAt: 0.95,
    } as const;
    for (const k of THRESHOLDS) expect(c[k], k).toBe(k in MEASURED ? MEASURED[k as keyof typeof MEASURED] : null);
    expect(errands({ intentAt: 0.7, routeReplyNoAt: 0.2, routeReplyAt: 0.6 })).toMatchObject({ intentAt: 0.7, routeReplyNoAt: 0.2, routeReplyAt: 0.6 });
    expect(errands({ useAt: null }).useAt).toBeNull();
    // An operator may still close a measured one — the routing thresholds too: an explicit null stays null (that rule never holds).
    expect(errands({ intentAt: null, typedAt: null, namedAt: null, revealsAt: null })).toMatchObject({ intentAt: null, typedAt: null, namedAt: null, revealsAt: null });
    const closed = { routeReplyAt: null, routeReplyNoAt: null, routeOwnerAt: null, routeDoneAt: null, routeCirclesAt: null, consultsAt: null };
    expect(errands(closed)).toMatchObject(closed);
    // One closed, the rest as measured.
    expect(errands({ routeDoneAt: null })).toMatchObject({ routeDoneAt: null, routeReplyNoAt: 0.7, routeReplyAt: 0.85 });
  });

  test("the switches: on by default; the operator's {enabled: false} turns the feature off (crossOwner then follows it off) and starts", () => {
    expect(errands({ enabled: false })).toMatchObject({ enabled: false, crossOwner: false });
    expect(errands({ crossOwner: false })).toMatchObject({ enabled: true, crossOwner: false });
    expect(errands({ enabled: true })).toMatchObject({ enabled: true, crossOwner: true });
  });

  test.each(Object.entries(RANGES))("%s: its bounds are taken; below its minimum and above its maximum stop the start naming ERRANDS", (key, [min, max, whole]) => {
    // judgeShare's maximum is taken only with every other share of the judgements' day at 0 (the cross-check): that is the row's world —
    // and the optional question's and pictures' twentieths are always there, so the most it can take is 0.9. Likewise routeReplyAt's and routeReplyNoAt's
    // whole range is taken only with the other closed (both set, No must be below: D2's cross-check, its own test).
    const other = key === "routeReplyAt" ? { routeReplyNoAt: null } : key === "routeReplyNoAt" ? { routeReplyAt: null } : {};
    const alone = { MEMORY: '{"judgeShare":0}', FRIENDS: '{"judgeShare":0,"startShare":0}', PROACTIVE: '{"judgeShare":0}' };
    const errands = (v: object) => loadConfig({ ...base, ...(key === "judgeShare" ? alone : {}), ERRANDS: JSON.stringify({ ...other, ...v }) }).errands;
    const top = key === "judgeShare" ? 0.9 : max;
    expect(errands({ [key]: min })[key as keyof typeof DEFAULTS]).toBe(min);
    expect(errands({ [key]: top })[key as keyof typeof DEFAULTS]).toBe(top);
    if (top !== max) expect(() => errands({ [key]: max }), `${key} with the optional question's and pictures' shares`).toThrow(/more than 1/);
    const step = whole ? 1 : 0.01;
    expect(() => errands({ [key]: min - step }), `${key} below`).toThrow(/^Invalid configuration: ERRANDS: /);
    expect(() => errands({ [key]: max + step }), `${key} above`).toThrow(/^Invalid configuration: ERRANDS: /);
    expect(() => errands({ [key]: String(min) }), `${key} as text`).toThrow(/ERRANDS/);
    if (whole) expect(() => errands({ [key]: min + 0.5 }), `${key} fraction`).toThrow(/^Invalid configuration: ERRANDS: /);
  });

  test("the retired nameQuarantineDays (the 7-day rename rule, removed 2026-12-05): a setting that still names it starts, and it is read as nothing", () => {
    expect(errands({ nameQuarantineDays: 7 })).toEqual(DEFAULTS);
    expect(errands({ nameQuarantineDays: 30, holdSeconds: 5 })).toEqual({ ...DEFAULTS, holdSeconds: 5 });
    expect(Object.hasOwn(errands({ nameQuarantineDays: 7 }), "nameQuarantineDays")).toBe(false);
  });

  test("the switches, the owners' list and the two choices", () => {
    expect(errands({ enabled: true, crossOwner: true })).toMatchObject({ enabled: true, crossOwner: true });
    const id = "4f1c2b8e-1d3a-4c5b-9e6f-7a8b9c0d1e2f";
    expect(errands({ onlyOwners: [id] }).onlyOwners).toEqual([id]);
    const many = Array.from({ length: 100 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
    expect(errands({ onlyOwners: many }).onlyOwners).toHaveLength(100);
    expect(() => errands({ onlyOwners: [...many, id] })).toThrow(/^Invalid configuration: ERRANDS: /);
    expect(() => errands({ onlyOwners: ["abc"] })).toThrow(/^Invalid configuration: ERRANDS: /);
    expect(() => errands({ onlyOwners: id })).toThrow(/ERRANDS/);
    expect(errands({ vaultNamed: "ask", unjudgedVault: "exclude" })).toMatchObject({ vaultNamed: "ask", unjudgedVault: "exclude" });
    for (const bad of [{ vaultNamed: "never" }, { unjudgedVault: "ask" }, { enabled: "yes" }, { crossOwner: 1 }, { surprise: 1 }]) {
      expect(() => errands(bad), JSON.stringify(bad)).toThrow(/^Invalid configuration: ERRANDS: /);
    }
    for (const bad of ["[]", "nope", "1"]) expect(() => loadConfig({ ...base, ERRANDS: bad }), bad).toThrow(/ERRANDS/);
  });

  test("the three cross-checks stop the start naming ERRANDS", () => {
    // (Integration part 3, item 4: `enabled` defaults to true, so `crossOwner: true` alone is taken; only an explicit `enabled: false` with it stops.)
    expect(errands({ crossOwner: true }).crossOwner).toBe(true);
    expect(() => errands({ enabled: false, crossOwner: true })).toThrow(/ERRANDS.*crossOwner|crossOwner.*ERRANDS/);
    // The others' shares at their defaults (friends 0.2, memory 0.2, groups 0.2, the optional question and pictures 0.05 each) and errands'
    // at 0.9: over 1.
    expect(() => errands({ judgeShare: 0.9 })).toThrow(/ERRANDS/);
    expect(errands({ judgeShare: 0.25 }).judgeShare).toBe(0.25);
    expect(() => loadConfig({ ...base, MEMORY: '{"judgeShare":0.9}', ERRANDS: '{"judgeShare":0.2}' })).toThrow(/ERRANDS/);
    // Exactly the whole day is taken.
    expect(loadConfig({ ...base, MEMORY: '{"judgeShare":0.3}', ERRANDS: '{"judgeShare":0.2}' }).errands.judgeShare).toBe(0.2);
    // Milestone 2, D2: routeReplyNoAt not below routeReplyAt, both set: refused (equal too); either unset, or below: taken.
    expect(() => errands({ routeReplyNoAt: 0.7, routeReplyAt: 0.6 })).toThrow(/ERRANDS.*routeReplyNoAt/);
    expect(() => errands({ routeReplyNoAt: 0.6, routeReplyAt: 0.6 })).toThrow(/ERRANDS.*routeReplyNoAt/);
    expect(errands({ routeReplyNoAt: 0.7 }).routeReplyNoAt).toBe(0.7);
    expect(errands({ routeReplyAt: 0.6, routeReplyNoAt: 0.59 }).routeReplyAt).toBe(0.6);
  });

  test("a cross-check failed by one value the operator set and one left at its default says which is the default", () => {
    // (Flip review: setting one of the pair, or MEMORY's share alone, can meet the other's new default; the error says so.)
    expect(() => errands({ routeReplyAt: 0.6 })).toThrow("ERRANDS: routeReplyNoAt (0.7, its default) is not below routeReplyAt (0.6)");
    expect(() => errands({ routeReplyNoAt: 0.9 })).toThrow("ERRANDS: routeReplyNoAt (0.9) is not below routeReplyAt (0.85, its default)");
    expect(() => errands({ routeReplyNoAt: 0.7, routeReplyAt: 0.6 })).toThrow("ERRANDS: routeReplyNoAt (0.7) is not below routeReplyAt (0.6)");
    const over = (errands: string, friends: string, memory: string, groups: string) =>
      `the shares of JUDGE's dailyLimit together are more than 1: ERRANDS judgeShare (${errands}), FRIENDS judgeShare (${friends}), MEMORY judgeShare (${memory}), PROACTIVE judgeShare (${groups}), and the optional question's 0.05 and pictures' 0.05`;
    expect(() => loadConfig({ ...base, MEMORY: '{"judgeShare":0.8}' })).toThrow(over("0.3, its default", "0.2, its default", "0.8", "0.2, its default"));
    expect(() => errands({ judgeShare: 0.9 })).toThrow(over("0.9", "0.2, its default", "0.2, its default", "0.2, its default"));
    expect(() => loadConfig({ ...base, MEMORY: '{"judgeShare":0.9}', ERRANDS: '{"judgeShare":0.2}' })).toThrow(over("0.2", "0.2, its default", "0.9", "0.2, its default"));
    expect(() => loadConfig({ ...base, PROACTIVE: '{"judgeShare":0.25}' })).toThrow(over("0.3, its default", "0.2, its default", "0.2, its default", "0.25"));
  });

  test("turnsPerSide 1 stops the errands' start once steps are built (X's opening is the first of X's turns: Y could never answer); milestone 1's clamp keeps 1", () => {
    const one = errands({ turnsPerSide: 1 });
    const c = { ...loadConfig({ ...base }), errands: one };
    const quiet = { info: () => {}, error: () => {} };
    const start = (built: Built, config = c) => createErrands({ db: {} as Db, judge: null, config, log: quiet as never, built });
    expect(() => start({ steps: true, extensions: true })).toThrow(/^Invalid configuration: ERRANDS: turnsPerSide \(1\) .*at least 2/);
    // Without `built` the service reads what is built (the constants: steps built).
    expect(() => createErrands({ db: {} as Db, judge: null, config: c, log: quiet as never })).toThrow(/ERRANDS: turnsPerSide/);
    expect(() => start({ steps: false, extensions: false })).not.toThrow();
    expect(() => start({ steps: true, extensions: true }, { ...c, errands: { ...one, turnsPerSide: 2 } })).not.toThrow();
  });

  test("I3's flip removed askerTurnsPerDay: any value of it stops the start, saying so; it is no key of the result", () => {
    for (const v of [8, 100, null, 1]) {
      expect(() => errands({ askerTurnsPerDay: v }), String(v)).toThrow(/^Invalid configuration: ERRANDS: /);
      expect(() => errands({ askerTurnsPerDay: v }), String(v)).toThrow("askerTurnsPerDay was removed (errands milestone 2)");
    }
    expect(Object.hasOwn(errands({}), "askerTurnsPerDay")).toBe(false);
  });

  test("milestone 2 removed waitsYesAt, waitsNoAt and settledYesAt: any value of one stops the start, saying so and what replaced it", () => {
    for (const key of ["waitsYesAt", "waitsNoAt", "settledYesAt"]) {
      for (const v of [0.5, null, 0]) {
        expect(() => errands({ [key]: v }), key).toThrow(/^Invalid configuration: ERRANDS: /);
        expect(() => errands({ [key]: v }), key).toThrow(`${key} was removed (errands milestone 2): routing replaced it`);
      }
      expect(Object.hasOwn(errands({}), key), key).toBe(false);
    }
  });
});
