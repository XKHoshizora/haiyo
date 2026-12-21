#!/usr/bin/env node
// From app/service, run node scripts/calibrate-hollow.mjs --check offline.
// With JUDGE_URL, JUDGE_KEY and optionally JUDGE_MODEL set, run
// node --import tsx scripts/calibrate-hollow.mjs --measure [--heldout].
// For labelled picks use --question pick --file samples.jsonl [--heldout].
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

function samples(file, question) {
  const source = file ?? new URL("../calibration/hollow-cards.jsonl", import.meta.url);
  const rows = readFileSync(source, "utf8").trim().split(/\r?\n/).map(line => JSON.parse(line));
  if (file) {
    const text = value => typeof value === "string" && value.trim().length > 0;
    if (new Set(rows.map(r => r.id)).size !== rows.length || rows.some(r =>
      !text(r.id) || !text(r.owner) || !text(r.reply) || typeof r.heldout !== "boolean" || typeof r[question] !== "boolean")) throw new Error();
    return rows;
  }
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
  const { check, measure, heldout = false, question = "hollow", file } = parseArgs({ args, options: {
    check: { type: "boolean" }, measure: { type: "boolean" }, heldout: { type: "boolean" },
    question: { type: "string" }, file: { type: "string" },
  } }).values;
  if (!["hollow", "pick"].includes(question) || (question === "pick" && !file)) return 2;
  if (check ? measure || heldout : !measure && question !== "pick") return 2;
  let rows;
  try {
    rows = samples(file, question);
  } catch {
    // A JSON parser error can contain the original text.
    return 2;
  }
  if (check) {
    write(JSON.stringify({ tuning: rows.filter(r => !r.heldout).length, heldout: rows.filter(r => r.heldout).length }));
    return 0;
  }
  const selected = rows.filter(r => r.heldout === heldout);
  if (!selected.length || (!judge && (!env.JUDGE_URL || !env.JUDGE_KEY))) return 2;
  const { stateOf, unkept, hollow, pick, back, BACK_AT } = await import("../src/agents/promise.ts");
  const { createJudge } = await import("../src/judge/client.ts");
  judge ??= createJudge({ model: env.JUDGE_MODEL || "jev-latest", channels: [{ url: env.JUDGE_URL, apiKeyEnv: "JUDGE_KEY" }], timeoutMs: 1000 }, { env });
  const scores = [];
  const missing = [];
  // Use the service's joint question. The split, class, id and label stay local.
  const tools = ["current_time", "search_messages", "read_file", "send_file"];
  for (const row of selected) {
    const state = JSON.stringify(stateOf({ owner: row.owner, reply: row.reply, tools, used: [] }));
    const answers = await judge.ask(state, [unkept, hollow, pick, back], undefined, "json", true).catch(() => null);
    const answer = answers?.get(question);
    // As the service decides it: a reply that points back at an earlier card is not hollow, whatever `hollow` says; no answer, no yes.
    const earlier = answers?.get(back.key);
    const pointsBack = question === "hollow" && !(earlier?.type === "noul" && earlier.p < BACK_AT);
    if (answer?.type === "noul") scores.push({ id: row.id, expected: row[question], p: pointsBack ? 0 : answer.p });
    else missing.push(row.id);
  }
  const thresholds = question === "pick" ? [0.4, 0.5, 0.6, 0.7, 0.8] : [0.5, 0.6, 0.7, 0.8, 0.9, 0.95];
  for (const at of thresholds) {
    const result = { at, tp: 0, tn: 0, fp: [], fn: [], missing };
    for (const { id, p, expected } of scores) {
      if ((p >= at) === expected) result[expected ? "tp" : "tn"]++;
      else result[expected ? "fn" : "fp"].push(question === "pick" ? { id, p } : id);
    }
    if (question === "pick") Object.assign(result, { fpCount: result.fp.length, fnCount: result.fn.length });
    write(JSON.stringify(result));
  }
  return missing.length ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // A provider or parser error can contain the original text.
  process.exitCode = await main(process.argv.slice(2), process.env).catch(() => 2);
}
