// The web build floor (pictures in chat, design 2026-12-07 §10): `GET /api/site` may say `minWebBuild`; a tab whose bundle is older
// reloads itself — at load and at every reconnect (the sync engine asks the site on each connection) — at most once in a while.
import { describe, expect, it, vi } from "vitest";
import { WEB_BUILD } from "../src/build.js";
import { RELOAD_GUARD_MS, buildTooOld, reloadForBuild } from "../src/staleBuild.js";
import { start } from "../src/data/sync.js";
import { initial } from "../src/data/model.js";
import { fakeTimers, fakeTransport, settle } from "./fixtures.js";

// The reload itself, watched where the sync engine's own `onSite` calls it (the real one runs: with no window here it reloads nothing).
vi.mock("../src/staleBuild.js", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, reloadForBuild: vi.fn(actual.reloadForBuild) };
});

const storageOf = () => {
  const held = new Map();
  return { getItem: (k) => held.get(k) ?? null, setItem: (k, v) => void held.set(k, String(v)) };
};

describe("buildTooOld", () => {
  it("only a whole number above this bundle's build asks for a reload; nothing, garbage or an older floor do not", () => {
    expect(WEB_BUILD).toBeGreaterThanOrEqual(2);
    expect(buildTooOld({ minWebBuild: WEB_BUILD + 1 })).toBe(true);
    for (const res of [{ minWebBuild: WEB_BUILD }, { minWebBuild: 1 }, {}, null, undefined, { minWebBuild: "9" }, { minWebBuild: 2.5 }, { minWebBuild: Number.NaN }]) expect(buildTooOld(res)).toBe(false);
  });
});

describe("reloadForBuild", () => {
  it("reloads once, then not again within the guard (a page that stays old cannot loop), and again after it", () => {
    const storage = storageOf();
    const reload = vi.fn();
    let now = 1_000_000;
    const o = { storage, now: () => now, reload };
    expect(reloadForBuild(o)).toBe(true);
    expect(reloadForBuild(o)).toBe(false);
    now += RELOAD_GUARD_MS + 1;
    expect(reloadForBuild(o)).toBe(true);
    expect(reload).toHaveBeenCalledTimes(2);
  });

  it("does nothing when it cannot remember that it reloaded", () => {
    const reload = vi.fn();
    const storage = { getItem: () => null, setItem: () => { throw new Error("no storage"); } };
    expect(reloadForBuild({ storage, now: () => 1, reload })).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });
});

describe("the sync engine", () => {
  it("hands every connection's site answer to `onSite`: the first and each reconnect", async () => {
    const transport = fakeTransport();
    let floor = 1;
    transport.getSite = vi.fn(async () => ({ mailDelivered: false, termsRequired: true, attachmentsPerMessage: 1, minWebBuild: floor }));
    const box = { model: initial() };
    const timers = fakeTimers();
    const seen = [];
    const engine = start(transport, { getModel: () => box.model, setModel: (m) => (box.model = m), timers, now: timers.now, random: () => 0.5, onSite: (res) => seen.push(res?.minWebBuild) });
    await settle();
    expect(seen).toEqual([1]);
    floor = 7;
    transport.socket.drop(1006);
    timers.advance(60_000);
    await settle();
    expect(seen).toEqual([1, 7]);
    engine.stop();
  });

  it("with the production `onSite` (none passed), a reconnect whose answer names a newer build asks for the reload; an answer at this build does not", async () => {
    const transport = fakeTransport();
    let floor = WEB_BUILD;
    transport.getSite = vi.fn(async () => ({ mailDelivered: false, termsRequired: true, attachmentsPerMessage: 1, minWebBuild: floor }));
    const box = { model: initial() };
    const timers = fakeTimers();
    reloadForBuild.mockClear();
    const engine = start(transport, { getModel: () => box.model, setModel: (m) => (box.model = m), timers, now: timers.now, random: () => 0.5 });
    await settle();
    expect(transport.getSite).toHaveBeenCalledTimes(1);
    expect(reloadForBuild).not.toHaveBeenCalled();
    floor = WEB_BUILD + 1;
    transport.socket.drop(1006);
    timers.advance(60_000);
    await settle();
    expect(transport.getSite).toHaveBeenCalledTimes(2);
    expect(reloadForBuild).toHaveBeenCalledTimes(1);
    engine.stop();
  });
});
