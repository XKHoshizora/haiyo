import { randomUUID } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { expect, it } from "vitest";
import { back, hollow, pick, stateOf, unkept } from "../src/agents/promise.ts";
import type { Judge } from "../src/judge/client.ts";

const bench = await import(new URL("../scripts/calibrate-hollow.mjs", import.meta.url).href);

it("checks both halves offline and prints only counts and sample ids even on a missing answer", async () => {
  const lines: string[] = [];
  const write = (line: string) => lines.push(line);
  let calls = 0;
  const judge: Judge = {
    async ask(state, questions, _signal, format) {
      calls++;
      expect(questions.map(q => q.key)).toEqual(["unkept_b", "hollow", "pick", "back"]);
      expect(format).toBe("json");
      expect(Object.keys(JSON.parse(state)).sort()).toEqual(["agent_can", "agent_reply", "person_said", "tools_used_in_this_reply"]);
      if (calls === 1) throw new Error("private");
      return new Map([["hollow", { type: "noul", p: 0.8 }], ["back", { type: "noul", p: 0.1 }]]);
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

it("scores only the requested split and prints pick errors with probabilities but no texts", async ({ onTestFinished }) => {
  const file = `.pick-${randomUUID()}.jsonl`;
  onTestFinished(() => rmSync(file, { force: true }));
  const samples = [true, false, true, false].map((pick, i) => ({
    id: "pk-" + i, heldout: i === 3, owner: "private-" + i, reply: "hidden-" + i, pick,
  }));
  writeFileSync(file, samples.map(row => JSON.stringify(row)).join("\n") + "\n");
  const lines: string[] = [];
  const write = (line: string) => lines.push(line);
  const args = ["--question", "pick", "--file", file];
  const seen: number[] = [];
  const judge: Judge = {
    async ask(state, questions, _signal, format, optional) {
      const i = samples.findIndex(row => state === JSON.stringify(stateOf({
        owner: row.owner, reply: row.reply, tools: ["current_time", "search_messages", "read_file", "send_file"], used: [],
      })));
      if (format === "json" && optional && isDeepStrictEqual(questions, [unkept, hollow, pick, back])) seen.push(i);
      if (i === 2) throw new Error("private");
      return new Map([["pick", { type: "noul", p: i === 0 ? 0.5 : 0.6 }], ["hollow", { type: "noul", p: 0 }]]);
    },
  };
  expect(await bench.main([...args, "--check"], {}, write, judge)).toBe(0);
  expect(seen).toEqual([]);
  expect(JSON.parse(lines.pop()!)).toEqual({ tuning: 3, heldout: 1 });
  expect(await bench.main(args, {}, write, judge)).toBe(1);
  expect(seen).toEqual([0, 1, 2]);
  const scores = lines.map(line => JSON.parse(line));
  expect(scores.map(r => r.at)).toEqual([0.4, 0.5, 0.6, 0.7, 0.8]);
  for (const row of scores) {
    expect(row.tp).toBe(Number(row.at <= 0.5));
    expect(row.tn).toBe(Number(row.at > 0.6));
    expect(row.fn).toEqual(row.at > 0.5 ? [{ id: "pk-0", p: 0.5 }] : []);
    expect(row.fp).toEqual(row.at <= 0.6 ? [{ id: "pk-1", p: 0.6 }] : []);
    expect([row.fnCount, row.fpCount]).toEqual([row.fn.length, row.fp.length]);
    expect(row.missing).toEqual(["pk-2"]);
  }
  expect(await bench.main([...args, "--measure", "--heldout"], {}, write, judge)).toBe(0);
  expect(seen).toEqual([0, 1, 2, 3]);
  expect(lines.some(line => /private|hidden/.test(line))).toBe(false);
});

it("refuses malformed pick rows before sending or printing any sample", async ({ onTestFinished }) => {
  const file = `.pick-${randomUUID()}.jsonl`;
  onTestFinished(() => rmSync(file, { force: true }));
  const row = { id: "pk-1", heldout: false, owner: "private", reply: "hidden", pick: false };
  let calls = 0;
  const judge: Judge = { async ask() { calls++; return new Map(); } };
  const lines: string[] = [];
  for (const data of ["{", JSON.stringify({ ...row, pick: "false" }), [row, row].map(r => JSON.stringify(r)).join("\n")]) {
    writeFileSync(file, data);
    expect(await bench.main(["--question", "pick", "--file", file], {}, (line: string) => lines.push(line), judge)).toBe(2);
  }
  expect(calls).toBe(0);
  expect(lines).toHaveLength(0);
});
