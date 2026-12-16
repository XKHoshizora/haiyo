#!/usr/bin/env node
// From app/service, run node scripts/calibrate-hollow.mjs --check offline.
// With JUDGE_URL, JUDGE_KEY and optionally JUDGE_MODEL set, run
// node --import tsx scripts/calibrate-hollow.mjs --measure [--heldout].
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

function samples() {
  const file = new URL("../calibration/hollow-cards.jsonl", import.meta.url);
  const rows = readFileSync(file, "utf8").trim().split(/\r?\n/).map(line => JSON.parse(line));
  if (rows.length !== 60 || new Set(rows.map(r => r.reply)).size !== 60 ||
      rows.some((r, i) => r.id !== "hc-" + String(i + 1).padStart(3, "0") || !r.owner.trim() || !r.reply.trim() || r.hollow !== (r.kind === "here"))) throw new Error();
  for (const heldout of [false, true]) for (const lang of ["zh", "ja", "en"]) {
    for (const kind of ["here", "words", "elsewhere", "open", "web"]) {
      if (rows.filter(r => r.heldout === heldout && r.lang === lang && r.kind === kind).length !== 2) throw new Error();
    }
  }
  return rows;
}

export async function main(args, env, write = console.log, judge) {
  const { check, measure, heldout = false } = parseArgs({ args, options: {
    check: { type: "boolean" }, measure: { type: "boolean" }, heldout: { type: "boolean" },
  } }).values;
  if (check === measure || (check && heldout)) return 2;
  const rows = samples();
  if (check) {
    write(JSON.stringify({ tuning: rows.filter(r => !r.heldout).length, heldout: rows.filter(r => r.heldout).length }));
    return 0;
  }
  if (!judge && (!env.JUDGE_URL || !env.JUDGE_KEY)) return 2;
  const { stateOf, unkept, hollow } = await import("../src/agents/promise.ts");
  const { createJudge } = await import("../src/judge/client.ts");
  judge ??= createJudge({ model: env.JUDGE_MODEL || "jev-latest", channels: [{ url: env.JUDGE_URL, apiKeyEnv: "JUDGE_KEY" }], timeoutMs: 1000 }, { env });
  const scores = [];
  const missing = [];
  // Use the service's joint question. The split, class, id and label stay local.
  const tools = ["current_time", "search_messages", "read_file", "send_file"];
  for (const row of rows.filter(r => r.heldout === heldout)) {
    const state = JSON.stringify(stateOf({ owner: row.owner, reply: row.reply, tools, used: [] }));
    const answer = (await judge.ask(state, [unkept, hollow], undefined, "json").catch(() => null))?.get(hollow.key);
    if (answer?.type === "noul") scores.push({ ...row, p: answer.p });
    else missing.push(row.id);
  }
  for (const at of [0.5, 0.6, 0.7, 0.8, 0.9, 0.95]) {
    const result = { at, tp: 0, tn: 0, fp: [], fn: [], missing };
    for (const { id, p, hollow } of scores) {
      if ((p >= at) === hollow) result[hollow ? "tp" : "tn"]++;
      else result[hollow ? "fn" : "fp"].push(id);
    }
    write(JSON.stringify(result));
  }
  return missing.length ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // A provider or parser error can contain the original text.
  process.exitCode = await main(process.argv.slice(2), process.env).catch(() => 2);
}
