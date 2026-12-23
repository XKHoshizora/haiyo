import { execFileSync, spawnSync } from "node:child_process";
import { expect, it } from "vitest";

// Both labelled halves run locally, with no judge or database. In particular, a picked ninth-or-later member is chosen by
// id, not a lucky draw, and reaching 200 consumes no judgement for the fused line. There are only counts in the output.
it("the offline bench replays the large groups, picked names and all three conversations that reach the fuse in each half", () => {
  const output = execFileSync(process.execPath, ["--import", "tsx", "scripts/calibrate-agent-groups.ts", "--check"], {
    encoding: "utf8", env: { ...process.env, FRIENDS: '{"groupAt":0.75}' },
  });
  const halves = output.trim().split(/\r?\n/).map((line) => JSON.parse(line));
  expect(halves).toHaveLength(2);
  for (const [half, row] of halves.entries()) {
    expect(row).toEqual({
      event: "group_check", half, conversations: 24, large: 3, picked: 3, fused: 3, judgements: 828,
      missed: 0, wrong: 0, unasked: 0, afterStop: 0, failed: 0,
    });
  }
}, 30_000);

const SCRIPT = ["--import", "tsx", "scripts/calibrate-agent-groups.ts"];
const { JUDGE_URL: _url, JUDGE_KEY: _key, JUDGE_MODEL: _model, ...bare } = process.env;

it("a measurement that cannot begin says what is missing, by name and never by value", () => {
  const none = spawnSync(process.execPath, [...SCRIPT, "--tune"], { encoding: "utf8", env: bare });
  expect([none.status, none.stdout, none.stderr.trim()]).toEqual([2, "", "calibrate-agent-groups: JUDGE_URL, JUDGE_KEY, JUDGE_MODEL not set: the judgement model a measurement asks"]);
  const half = spawnSync(process.execPath, [...SCRIPT, "--tune"], { encoding: "utf8", env: { ...bare, JUDGE_URL: "http://127.0.0.1:9", JUDGE_KEY: "a-secret" } });
  expect(half.stderr.trim()).toBe("calibrate-agent-groups: JUDGE_MODEL not set: the judgement model a measurement asks");
  expect(spawnSync(process.execPath, SCRIPT, { encoding: "utf8", env: bare }).stderr).toContain("--check (offline), --tune or --heldout");
}, 60_000);

it("a measurement prints its counts as it goes and its table at the end, and nothing it asked", () => {
  // No judge is reached: an address on this machine is refused before anything is sent (safe-fetch), so every judgement fails and is counted.
  const { status, stdout } = spawnSync(process.execPath, [...SCRIPT, "--tune"], {
    encoding: "utf8", env: { ...bare, JUDGE_URL: "http://127.0.0.1:9/", JUDGE_KEY: "a-secret", JUDGE_MODEL: "none" },
  });
  const rows = stdout.trim().split(/\r?\n/).map((line) => JSON.parse(line) as Record<string, number | string>);
  expect(rows.slice(0, -1).map((r) => [r.event, r.judgements])).toEqual(Array.from({ length: 16 }, (_, i) => ["group_so_far", (i + 1) * 50]));
  expect(rows.at(-1)).toMatchObject({ event: "group_measure", half: 0, conversations: 24, judgements: 828, failed: 828, wrong: 0 });
  for (const row of rows) expect(Object.values(row).filter((v) => typeof v !== "number")).toEqual([row.event]);
  expect(status).toBe(1);
}, 120_000);
