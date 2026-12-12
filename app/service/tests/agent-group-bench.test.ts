import { execFileSync } from "node:child_process";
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
