import { expect, it } from "vitest";
import type { Judge } from "../src/judge/client.ts";

const bench = await import(new URL("../scripts/calibrate-hollow.mjs", import.meta.url).href);

it("checks both halves offline and prints only counts and sample ids even on a missing answer", async () => {
  const lines: string[] = [];
  const write = (line: string) => lines.push(line);
  let calls = 0;
  const judge: Judge = {
    async ask(state, questions, _signal, format) {
      calls++;
      expect(questions.map(q => q.key)).toEqual(["unkept_b", "hollow"]);
      expect(format).toBe("json");
      expect(Object.keys(JSON.parse(state)).sort()).toEqual(["agent_can", "agent_reply", "person_said", "tools_used_in_this_reply"]);
      if (calls === 1) throw new Error("private");
      return new Map([["hollow", { type: "noul", p: 0.8 }]]);
    },
  };
  expect(await bench.main(["--check"], {}, write, judge)).toBe(0);
  expect(calls).toBe(0);
  expect(await bench.main(["--measure", "--heldout"], {}, write, judge)).toBe(1);
  expect(calls).toBe(30);
  const rows = lines.map(line => JSON.parse(line)).filter(r => r.at !== undefined);
  expect(rows.length).toBeGreaterThan(2);
  for (const row of rows) {
    expect(row.missing).toEqual(["hc-031"]);
    expect(row.tp + row.tn + row.fp.length + row.fn.length).toBe(29);
    expect(row.tp + row.fp.length).toBe(row.at <= 0.8 ? 29 : 0);
    expect(Object.values(row).every(v => typeof v === "number" || (Array.isArray(v) && v.every(id => /^hc-\d{3}$/.test(id))))).toBe(true);
  }
});
