import { execFile, execFileSync, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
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

it("a measurement prints its counts as it goes and its table at the end, and nothing it asked", async () => {
  // A judge that says no to everything: every question somebody was asked is counted as missed.
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d: Buffer) => (body += d.toString()));
    req.on("end", () => {
      const { questions } = JSON.parse(body) as { questions: Record<string, unknown> };
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ model: "stub", answers: Object.fromEntries(Object.keys(questions).map((key) => [key, { noul: 0 }])) }));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const output = await new Promise<string>((done) => {
      execFile(process.execPath, [...SCRIPT, "--tune"], { encoding: "utf8", env: { ...bare, JUDGE_URL: url, JUDGE_KEY: "a-secret", JUDGE_MODEL: "stub" } }, (_err, stdout) => done(stdout));
    });
    const rows = output.trim().split(/\r?\n/).map((line) => JSON.parse(line) as Record<string, number | string>);
    expect(rows.slice(0, -1).map((r) => [r.event, r.judgements])).toEqual(Array.from({ length: 16 }, (_, i) => ["group_so_far", (i + 1) * 50]));
    expect(rows.at(-1)).toMatchObject({ event: "group_measure", half: 0, conversations: 24, judgements: 828, failed: 0, wrong: 0 });
    expect(rows.at(-1)!.missed).toBeGreaterThan(0);
    for (const row of rows) expect(Object.values(row).filter((v) => typeof v !== "number")).toEqual([row.event]);
  } finally {
    server.close();
  }
}, 120_000);
