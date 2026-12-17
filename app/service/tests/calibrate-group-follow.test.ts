import { expect, it, vi } from "vitest";
import { calibrate } from "../scripts/calibrate-group-follow.ts";
import { scriptedJudge } from "./helpers/judge.ts";

it("validates both wordings and both halves offline and refuses an incomplete measurement", async () => {
  const offline = vi.fn(() => { throw new Error("unexpected judge"); });
  const emit = vi.fn();
  await calibrate(["--check"], emit, offline);
  expect(emit).toHaveBeenCalledWith({ event: "group_follow_check", items: 120, heldout: 60, yes: 60, zh: 80, ja: 25, en: 15, wordings: ["zh", "en"] });
  for (const args of [["--heldout"], ["--heldout", "--at", "1.01"], ["--tune", "--heldout"], ["--tune", "--at", "0.5"]]) {
    await expect(calibrate(args, emit, offline)).rejects.toThrow(/Use --check/);
  }
  expect(offline).not.toHaveBeenCalled();
});

it("sweeps tuning twice and evaluates the disjoint held-out half only at the chosen threshold", async () => {
  const judge = scriptedJudge().answer(() => ({ follow: 0.7 }));
  const rows: Record<string, unknown>[] = [];
  const run = (...args: string[]) => calibrate(args, r => rows.push(r), () => judge);
  expect(await run("--tune")).toBe(true);
  expect(judge.calls).toHaveLength(120);
  expect(new Set(judge.calls.map(c => c.state)).size).toBe(60);
  expect(rows.filter(r => r.event === "group_follow_tune")).toHaveLength(42);
  const tuning = new Set(rows.map(r => r.id));
  rows.length = 0;
  expect(await run("--heldout", "--at", "0.7", "--wording", "en")).toBe(true);
  expect(rows).toHaveLength(61);
  expect(rows.slice(0, -1).every(r => !tuning.has(r.id))).toBe(true);
  expect(new Set(judge.calls.map(c => c.state)).size).toBe(120);
  expect(rows.at(-1)).toMatchObject({ event: "group_follow_heldout", wording: "en", at: 0.7, tp: 30, fp: 30, unanswered: 0 });
  judge.answer(() => new Error("test failure"));
  expect(await run("--heldout", "--at", "0.4")).toBe(false);
  expect(rows.at(-1)?.unanswered).toBe(60);
  expect(JSON.stringify(rows).includes("test failure")).toBe(false);
});
