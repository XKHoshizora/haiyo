#!/usr/bin/env node
// A bench for scenario P3 of docs/design/2026-12-09-pictures-see-pictures.md (two pictures in one message, 「把这张改成黑白」: the Agent
// should ask which one, not draw), with control cases that must still draw — so that a wording of `generate_image` is measured before it
// is changed again. Builds the request the service would send (picture-ask-build.mjs: the service's own code where it is pure), sends it
// --n times per variant to an OpenAI-compatible chat endpoint from the environment (BENCH_BASE_URL, BENCH_API_KEY, BENCH_MODEL: never
// printed, never read from a file), and prints a table of what the replies did. Never prints a prompt or anything a model wrote.
//
//   node scripts/dev/bench/picture-ask.mjs --dry --variants scripts/dev/bench/picture-ask-variants.json
//   BENCH_BASE_URL=… BENCH_API_KEY=… BENCH_MODEL=… node scripts/dev/bench/picture-ask.mjs --n 10 --variants scripts/dev/bench/picture-ask-variants.json
import fs from "node:fs";
import { addSample, caseOf, checkVariants, classify, CURRENT, emptyTally, endpointOf, LEGEND, parseArgs, passes, table, USAGE } from "./picture-ask-lib.mjs";

/** How long one request may take: the service's gateway abandons a model silent this long (models/gateway.ts `MODEL_IDLE_TIMEOUT_MS`). */
const REQUEST_TIMEOUT_MS = 60_000;

const parsed = parseArgs(process.argv.slice(2));
if (!parsed.ok) {
  console.error(parsed.error);
  console.error(USAGE);
  process.exit(2);
}
const opts = parsed.opts;
if (opts.help) {
  console.log(USAGE);
  process.exit(0);
}

let variants = [CURRENT];
if (opts.variants !== null) {
  let json;
  try {
    json = JSON.parse(fs.readFileSync(opts.variants, "utf8"));
  } catch {
    console.error("The variants file could not be read as JSON.");
    process.exit(2);
  }
  const checked = checkVariants(json);
  if (!checked.ok) {
    console.error(checked.error);
    process.exit(2);
  }
  variants = [CURRENT, ...checked.variants];
}

const endpoint = opts.dry ? null : endpointOf(process.env);
if (endpoint !== null && !endpoint.ok) {
  console.error(endpoint.error);
  process.exit(2);
}

// The service's code is loaded only now (it registers the service's TypeScript loader).
const { buildRequest, numberOf, requestBody } = await import("./picture-ask-build.mjs");
const now = new Date();

/** Every request, built before anything is sent: a variant whose find text is not in the shipped wording stops the bench here. */
const requests = new Map();
for (const v of variants) {
  for (const id of opts.cases) {
    try {
      requests.set(`${v.name}|${id}`, buildRequest(caseOf(id), v, { now, web: opts.web }));
    } catch (e) {
      console.error(`${v.name} × ${id}: ${e instanceof Error ? e.message : "the request could not be built"}`);
      process.exit(2);
    }
  }
}

if (opts.dry) {
  console.log(`Plan: ${variants.length} variant(s) × ${opts.cases.length} case(s) × ${opts.n} = ${variants.length * opts.cases.length * opts.n} requests${opts.web ? " (search_web offered)" : ""}.`);
  console.log(`Variants: ${variants.map((v) => v.name).join(", ")}`);
  for (const id of opts.cases) {
    const c = caseOf(id);
    const req = requests.get(`${CURRENT.name}|${id}`);
    const images = req.messages.flatMap((m) => m.parts).filter((p) => p.type === "image").length;
    console.log(`  ${id}: ${c.gloss}; ${req.messages.length} turn(s), ${images} picture(s) shown, ${req.tools.length} tools; expects ${c.expect.kind}${c.expect.kind === "draw" ? ` with [${c.expect.images.map((l) => req.numbers[l]).join(", ")}]` : ""}`);
  }
  console.log("Nothing was sent.");
  process.exit(0);
}

/** One request → the reply's JSON, or `{error}` by kind (an HTTP status, `timeout`, `network`, `json`): never a word of the body. */
async function post(body) {
  let res;
  try {
    res = await fetch(endpoint.url, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${endpoint.key}` }, body, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  } catch (e) {
    return { error: e instanceof Error && e.name === "TimeoutError" ? "timeout" : "network" };
  }
  if (!res.ok) {
    await res.body?.cancel();
    return { error: String(res.status) };
  }
  try {
    return { json: await res.json() };
  } catch {
    return { error: "json" };
  }
}

/**
 * One sample: the classified reply. Under a variant with `confirm` (`{text}`), a first call of generate_image in a case whose answered
 * message carries several pictures is turned back once with `text` as the tool's result (as the tool would, unpaid), and what the model
 * does NEXT is the sample: drew again, or asked.
 */
async function sample(bodyObj, v, several) {
  const first = await post(JSON.stringify(bodyObj));
  if (first.error) return { kind: "error", why: first.error };
  const outcome = classify(first.json, numberOf, v.add);
  if (v.confirm === undefined || !several || outcome.kind !== "draw") return outcome;
  const message = first.json.choices[0].message;
  const call = message.tool_calls.find((c) => c.function.name === "generate_image");
  const next = { ...bodyObj, messages: [...bodyObj.messages, { role: "assistant", content: message.content ?? null, tool_calls: [call] }, { role: "tool", tool_call_id: call.id, content: v.confirm.text }] };
  const second = await post(JSON.stringify(next));
  if (second.error) return { kind: "error", why: second.error };
  return classify(second.json, numberOf, v.add);
}

const tallies = {};
for (const v of variants) {
  tallies[v.name] = {};
  for (const id of opts.cases) {
    const req = requests.get(`${v.name}|${id}`);
    // BENCH_REASONING (optional): a reasoning level sent with every request, to measure whether thinking first changes the answer.
    const body = { ...requestBody(req, endpoint.model), ...(process.env.BENCH_REASONING ? { reasoning_effort: process.env.BENCH_REASONING } : {}) };
    const several = (caseOf(id).steps.at(-1).pictures ?? []).length > 1;
    const tally = (tallies[v.name][id] = emptyTally());
    process.stderr.write(`${v.name} × ${id} `);
    for (let i = 0; i < opts.n; i++) {
      const outcome = await sample(body, v, several);
      addSample(tally, outcome, outcome.kind !== "error" && passes(caseOf(id).expect, outcome, req.numbers));
      process.stderr.write(outcome.kind === "error" ? "E" : outcome.kind === "draw" ? "D" : outcome.kind === "ask" ? "A" : "O");
    }
    process.stderr.write("\n");
  }
}

console.log(table(variants.map((v) => v.name), opts.cases, tallies));
console.log(LEGEND);
