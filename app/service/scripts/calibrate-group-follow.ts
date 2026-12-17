// From app/service, with tsx. Only --tune and --heldout contact the judge.
//   npx tsx scripts/calibrate-group-follow.ts --check
//   npx tsx scripts/calibrate-group-follow.ts --tune
//   npx tsx scripts/calibrate-group-follow.ts --heldout --at 0.8 --wording zh
// Choose the wording and threshold on tune only. The number above is an example.
// Use JUDGE_URL, JUDGE_KEY and JUDGE_MODEL from the environment. Never log them.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import { groupLine, groupRecord } from "../src/agents/proactive/candidates.ts";
import { FOLLOW, FOLLOW_WORDING, followQuestion, followScore } from "../src/agents/proactive/follow.ts";
import { createJudge, type Judge } from "../src/judge/client.ts";

const yes = ["correction", "refine", "answer", "question", "again", "complaint"];
const classes = [...yes, "thanks", "laugh", "turn", "third", "topic", "earlier"];
const wordings = ["zh", "en"] as const;
type Wording = typeof wordings[number];
const field = z.string().trim().min(1);
const schema = z.strictObject({
  id: z.string().regex(/^gf\d{3}$/), class: z.string(), lang: z.enum(["zh", "ja", "en"]), heldout: z.boolean(),
  agent: field, tail: z.array(z.tuple([field, field])).min(3).max(8), sender: field, message: field,
  quote: z.int().nonnegative().optional(), label: z.enum(["yes", "no"]),
});
type Item = z.infer<typeof schema>;
class BenchError extends Error {}
const fail = (reason: string): never => { throw new BenchError(reason); };

function read() {
  const lines = readFileSync(new URL("../calibration/group-follow.jsonl", import.meta.url), "utf8").trim().split(/\r?\n/);
  const items = lines.map((line, i) => {
    try { return schema.parse(JSON.parse(line)); } catch { return fail(`Invalid sample at line ${i + 1}`); }
  });
  const counts = {
    items: items.length, heldout: items.filter(i => i.heldout).length, yes: items.filter(i => i.label === "yes").length,
    zh: items.filter(i => i.lang === "zh").length, ja: items.filter(i => i.lang === "ja").length, en: items.filter(i => i.lang === "en").length,
  };
  if (counts.items !== 120 || counts.heldout !== 60 || counts.yes !== 60 || counts.zh !== 80 || counts.ja !== 25 || counts.en !== 15) fail("Wrong sample counts");
  const ids = new Set<string>();
  const messages = new Set<string>();
  const halves = new Map<string, boolean>();
  for (const item of items) {
    const { agent, sender, tail, message, quote, heldout } = item;
    const previous = tail.findLastIndex(([who]) => who !== sender);
    if (ids.has(item.id) || messages.has(message) || !classes.includes(item.class) || yes.includes(item.class) !== (item.label === "yes")
      || sender === agent || message.includes("@" + agent) || (quote !== undefined ? tail[quote]?.[0] !== agent
        : tail[previous]?.[0] !== agent || tail[previous - 1]?.[0] !== sender || !tail[previous - 1]?.[1].includes("@" + agent))) {
      fail(`Invalid context, duplicate or label at ${item.id}`);
    }
    ids.add(item.id);
    messages.add(message);
    for (const s of [...tail.flat(), sender, agent, message]) {
      const key = s.normalize("NFKC").toLowerCase().replace(/[\p{P}\s]+/gu, "");
      if (key && halves.get(key) === !heldout) fail(`Overlap between halves at ${item.id}`);
      halves.set(key, heldout);
    }
  }
  for (const kind of classes) for (const half of [false, true]) {
    if (items.filter(i => i.class === kind && i.heldout === half).length !== 5) fail("Unbalanced class");
  }
  return { items, counts };
}

function request(item: Item, wording: Wording) {
  const lines = item.tail.map(([who, text], i) => groupLine(who, who === item.agent, text, false, 300, i === item.quote));
  lines.push(groupLine(item.sender, false, item.message, true, 300));
  return { state: groupRecord(lines), question: followQuestion(item.agent, wording) };
}

type Read = { item: Item; p: number | null };
function table(reads: Read[], at: number) {
  let tp = 0, fp = 0, tn = 0, fn = 0, unanswered = 0;
  for (const { item, p } of reads) {
    if (p === null) unanswered++;
    else if (p >= at) {
      if (item.label === "yes") tp++;
      else fp++;
    } else if (item.label === "yes") fn++;
    else tn++;
  }
  return { at, tp, fp, tn, fn, unanswered, precision: tp + fp ? tp / (tp + fp) : null, recall: tp + fn ? tp / (tp + fn) : null };
}

function fromEnvironment(): Judge {
  const { JUDGE_URL, JUDGE_KEY, JUDGE_MODEL } = process.env;
  if (!JUDGE_URL || !JUDGE_KEY || !JUDGE_MODEL) return fail("JUDGE_URL, JUDGE_KEY and JUDGE_MODEL are needed");
  return createJudge({ model: JUDGE_MODEL, channels: [{ url: JUDGE_URL, apiKeyEnv: "JUDGE_KEY" }], timeoutMs: 10000, dailyLimit: 1000 });
}

export async function calibrate(args: string[], emit: (row: Record<string, unknown>) => void, makeJudge = fromEnvironment) {
  const { values } = parseArgs({ args, options: {
    check: { type: "boolean" }, tune: { type: "boolean" }, heldout: { type: "boolean" },
    at: { type: "string" }, wording: { type: "string" },
  } });
  const { check, tune, heldout } = values;
  const at = Number(values.at);
  const chosen = values.wording ?? FOLLOW_WORDING;
  if ([check, tune, heldout].filter(Boolean).length !== 1 || (heldout
    ? !values.at?.trim() || !(at >= 0 && at <= 1) || (chosen !== "zh" && chosen !== "en")
    : values.at !== undefined || values.wording !== undefined)) {
    fail("Use --check | --tune | --heldout --at <probability> [--wording zh|en]");
  }
  const { items, counts } = read();
  if (check) {
    for (const wording of wordings) {
      const rows = items.map(item => {
        const { question, state } = request(item, wording);
        if (question.key !== FOLLOW || question.type !== "noul" || !state.includes(item.message)) fail("Request mismatch");
        return { item, p: followScore({ type: "noul", p: item.label === "yes" ? 0.8 : 0.79 }) };
      });
      const t = table(rows, 0.8);
      if (t.tp !== 60 || t.tn !== 60) fail("Scoring mismatch");
    }
    emit({ event: "group_follow_check", ...counts, wordings });
    return true;
  }
  const judge = makeJudge();
  let complete = true;
  for (const wording of wordings) {
    if (heldout && wording !== chosen) continue;
    const hash = createHash("sha256").update(JSON.stringify(followQuestion("{name}", wording))).digest("hex").slice(0, 16);
    const reads: Read[] = [];
    for (const item of items.filter(i => i.heldout === !!heldout)) {
      const { state, question } = request(item, wording);
      const answers = await judge.ask(state, [question]).catch(() => null);
      const p = followScore(answers?.get(FOLLOW));
      if (p === null) complete = false;
      reads.push({ item, p });
      emit({ id: item.id, class: item.class, lang: item.lang, wording, p });
    }
    for (const step of heldout ? [at] : Array.from({ length: 21 }, (_, i) => i / 20)) {
      emit({ event: heldout ? "group_follow_heldout" : "group_follow_tune", wording, hash, ...table(reads, step) });
    }
  }
  return complete;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    if (!await calibrate(process.argv.slice(2), row => console.log(JSON.stringify(row)))) process.exitCode = 1;
  } catch (err) {
    // Even a malformed environment URL can appear in an exception. Only print our own diagnostics.
    console.error(err instanceof BenchError ? err.message : "Calibration failed");
    process.exitCode = 1;
  }
}
