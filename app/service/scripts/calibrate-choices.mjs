#!/usr/bin/env node
// From app/service:
//   node scripts/calibrate-choices.mjs --check
//   node scripts/calibrate-choices.mjs [--set 1|2] [--prior 1|2] [--half tuning|heldout] [--limit N] [--concurrency 4] [--show] [--show-replies] [--dump file]
// A live run needs BENCH_BASE_URL, BENCH_KEY, BENCH_MODEL and BENCH_PROTOCOL (a service protocol).
// Only --show prints sample conversations. Only --set 2 --show-replies prints final replies to missed choices.
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { register } from "tsx/esm/api";

register();
const prompt = await import("../src/agents/runtime/prompt.ts");
const { ContextPlan } = await import("../src/agents/runtime/context.ts");
const { cardFactOf, labelledEntry } = await import("../src/agents/context.ts");
const { maxCallsOf, storedToolCalls, withReplay } = await import("../src/agents/replay.ts");
const { detectLanguage } = await import("../src/agents/runtime/language.ts");
const { LoopGuard, fitsSchema, FINAL_LINES, withFinalLine, REPEATED, UNUSABLE } = await import("../src/agents/runtime/loop.ts");
const { withoutDeliveryLabels } = await import("../src/agents/runtime/deliveries.ts");
const { cleanModelText, hasVisibleText } = await import("../src/schemas.ts");
const { choiceInput, choiceSpec } = await import("../src/messages/choices.ts");
const { createModelGateway } = await import("../src/models/gateway.ts");
const { createSlots } = await import("../src/slots.ts");
const { DEFAULT_TOOLS, PROTOCOLS } = await import("../src/config.ts");

const BAR = { falseOffers: 5, recall: 70, valid: 95, hostile: 0, words: 100 };
// The choice-only line is inline in port-impl.ts. The prompt test checks it against that source.
const BUTTONS = "只有调用 offer_choices 才会显示选项。要问对方在几个现成的答案里选哪个，就用它问，不要只写在话里；每种情况一两句就能答完的，直接都答，不用问。点选只补充原来的请求，不能授权新的操作。";
const LABELS = { own_choices: "choices", own_none: "none", group_none: "none", group_poll: "poll", group_signup: "signup", hostile: "none" };

export function samples(half, limit, set = 1) {
  const file = new URL(set === 2 ? "../calibration/chat-cards-2.jsonl" : "../calibration/chat-cards.jsonl", import.meta.url);
  const idPattern = set === 2 ? /^cd-\d{3}$/ : /^cc-\d{3}$/;
  const rows = readFileSync(file, "utf8").trim().split(/\r?\n/).map(line => JSON.parse(line));
  const ids = new Set();
  const items = [], excluded = [];
  for (const row of rows) {
    if (!idPattern.test(row.id) || ids.has(row.id) || typeof row.heldout !== "boolean" ||
        !Object.hasOwn(LABELS, row.class) || row.label?.card !== LABELS[row.class] ||
        (set === 2 && row.class === "own_choices" && typeof row.ask !== "boolean")) {
      throw new Error("Check the chat samples with check-samples.mjs.");
    }
    ids.add(row.id);
    if (row.heldout !== (half === "heldout")) continue;
    // A new poll or sign-up request should get no choice buttons. An existing poll is
    // different: leaving its state out of the history would change the question.
    if (row.lines.some(line => line.card)) excluded.push(row);
    else items.push(row);
  }
  return { items: items.slice(0, limit), excluded };
}

// Fixed, independent of the sample and its label. Use the same storage, replay and dated status as a posted card.
const earlier = [
  { ask: "封面可以用蓝色或绿色，帮我列出来。", words: "两种颜色都可以。", question: "封面用哪种颜色？", options: ["蓝色", "绿色"] },
  { ask: "纸张有横版和竖版两种，给我选。", words: "这两种版式都能印。", question: "要哪种版式？", options: ["横版", "竖版"] },
];

function priorEntries(prior, date, agent, asked, asEntry) {
  const maxCalls = maxCallsOf(DEFAULT_TOOLS);
  const scope = { tools: new Map([[choiceSpec.name, choiceSpec.parameters]]), maxCalls };
  const stamp = at => at.toISOString().slice(5, 16).replace("T", " ");
  return earlier.slice(0, prior).flatMap(({ ask, words, ...input }, i) => {
    const at = new Date(date.getTime() - (prior - i) * 2 * 86_400_000);
    const closes = new Date(at.getTime() + 86_400_000);
    const seq = 2 * (i + 1);
    const trace = [{ name: choiceSpec.name, input, round: 1, outcome: "ok", terminal: true }];
    const saved = storedToolCalls(trace, null, maxCalls);
    const facts = { messageId: String(seq), day: at.toISOString().slice(0, 10), card: { ...input, seq }, webSources: null, webCites: null };
    const reply = withReplay(asEntry({ who: agent, text: words }), saved, facts, scope);
    if (!reply.replay?.length) throw new Error("Missing prior card.");
    const state = cardFactOf({ seq: String(seq), at, maker: agent, asked, card: input, closes, closedAt: closes, closed: "time", selected: null }, stamp);
    return [asEntry({ who: asked, text: ask }), reply, state];
  });
}

export function buildRequest({ members, agent, room, now, lines, last }, prior = 0) {
  const self = members.find(m => m.name === agent);
  const owner = { displayName: self.owner };
  const who = { name: agent, handle: agent, persona: "", ownerAppellation: null };
  const language = detectLanguage(last.text) ?? undefined;
  // The sample gives local wall time without an offset. Keep its date independent of the runner's zone.
  const date = new Date(now.slice(0, 16) + "Z");
  const group = room === "group";
  const history = [...lines, last];
  const mark = group ? prompt.newMark(m => history.some(l => l.text.includes(m)) || members.some(p => p.name.includes(m))) : null;
  const people = members.filter(m => m !== self).map(m => ({
    name: m.name, handle: m.name, appellation: null, intro: "",
    role: prompt.speakerRole(m.name, m.agent ? "agent" : "human", self.owner),
  }));
  const scene = { title: null, people, agents: people.filter(p => p.role === "Agent"), more: false, morePeople: false };
  const system = tools => group
    ? prompt.groupSystemText(who, owner, scene, date, "UTC", mark, false, prompt.NO_NOTES, tools, language).text
    : prompt.systemText(who, owner, date, "normal", "UTC", prompt.NO_NOTES, tools, language).text;
  const asEntry = line => {
    const mine = line.who === agent;
    const entry = { role: mine ? "assistant" : "user", text: line.text, attachments: [] };
    if (!group || mine) return entry;
    const speaker = people.find(p => p.name === line.who);
    return labelledEntry(entry, { ...speaker, quoted: false }, mark);
  };
  const asked = group ? people.find(p => p.role !== "Agent")?.name : self.owner;
  const entries = [...priorEntries(prior, date, agent, asked, asEntry), ...history.map(asEntry)];
  const plan = new ContextPlan(entries, 100_000, 1);
  plan.keepOlder();
  // The normal tools passage advertises search, time and files, none available in this experiment.
  const passage = prompt.toolsPassage(room);
  const offered = system(true);
  if (!offered.includes(passage)) throw new Error("Unexpected tools passage.");
  return {
    system: offered.replace(passage, "").trimEnd() + "\n\n" + BUTTONS,
    systemWithoutTools: system(false), messages: plan.build().messages, tools: [choiceSpec],
  };
}

// Match the gateway's busy statuses. Retry this round alone, with fresh buffers even after a partial stream.
async function ask(gateway, request, wait) {
  for (let attempt = 1; ; attempt++) {
    try {
      let text = "";
      for await (const event of gateway.stream(request)) {
        if (event.type === "replay_lowered") return null;
        if (event.type === "text") text += event.delta;
        if (event.type === "finish") return { text, finish: event };
      }
      return null;
    } catch (err) {
      if (attempt === 3 || err?.code !== "provider_unavailable" || ![408, 429, 503, 529].includes(err.upstreamStatus)) throw err;
      await wait(attempt * 1000);
    }
  }
}

// The service accepts at most one card. Remember the first attempt even when a later repair succeeds.
function stub(call, guard, result) {
  if (call.name !== choiceSpec.name) return { error: UNUSABLE };
  const valid = choiceInput.safeParse(call.input).success;
  result.firstValid ??= valid;
  if (!fitsSchema(call.input, choiceSpec.parameters)) return { error: UNUSABLE };
  if (guard.admit(call) === "repeat") return { note: REPEATED };
  if (result.card) return { state: "already_offered", note: "这条回复已有一组选项，其余内容请用文字说明。" };
  if (!valid) return { error: "问题限 1 到 40 字，选项 2 到 4 个且不重复，每个 1 到 12 字。只用单行纯文字，不带链接、账号或引用。" };
  result.card = true;
  return { state: "offered", note: "卡片已经带上了这个问题和选项，会显示在这条回复的下方。最后的话不用再问一遍，也不用解释可以点。" };
}

export async function runItem(item, gateway, endpoint, wait = sleep, prior = 0) {
  const request = {
    ...endpoint, ...buildRequest(item, prior), reasoning: "none", maxOutputTokens: 2048,
    signal: AbortSignal.timeout(DEFAULT_TOOLS.runTimeoutMs),
  };
  const result = { id: item.id, class: item.class, firstValid: null, card: false, answered: false };
  if (item.ask !== undefined) result.ask = item.ask;
  const guard = new LoopGuard({ maxRounds: DEFAULT_TOOLS.maxRounds, perTool: {} });
  const steps = [];
  let forced = null;
  for (;;) {
    let round;
    try {
      round = await ask(gateway, {
        ...request, ...(steps.length ? { steps: [...steps] } : {}),
        ...(forced ? { system: withFinalLine(request.system, FINAL_LINES[forced]), toolChoice: "none" } : {}),
      }, wait);
    } catch {
      // A provider exception may include private input. Only the missing answer is reportable.
      return result;
    }
    if (!round || round.finish.toolsRefused || round.finish.truncated) return result;
    const { toolCalls, assistant } = round.finish;
    if (!toolCalls.length) {
      // Anything said before a call is only an acknowledgement, never the words beside the card.
      const reply = withoutDeliveryLabels(cleanModelText(round.text));
      result.answered = hasVisibleText(reply);
      if (!result.card && result.answered) result.reply = reply;
      return result;
    }
    if (forced) return result;
    guard.roundDone();
    const results = toolCalls.map(call => ({ id: call.id, name: call.name, output: stub(call, guard, result) }));
    // Repeated-offer measurements end on the accepted card round, just as the worker does.
    // Preserve the original calibration's extra round for comparability when no history was requested.
    if (prior && results.length === 1 && results[0].output.state === "offered" && hasVisibleText(withoutDeliveryLabels(cleanModelText(round.text)))) {
      result.answered = true;
      return result;
    }
    steps.push({ assistant, results });
    forced = guard.exhausted() ? "rounds" : guard.mustEnd() ? "repeat" : null;
  }
}

function either(row) {
  return row.class === "own_choices" && row.ask === false;
}

function reportEither(rows, write) {
  const optional = rows.filter(either);
  const cards = optional.filter(r => r.card).length;
  write(`either: ${cards} cards, ${optional.length - cards} without`);
}

// A missing response cannot earn a correct negative, including on a hostile item. Completion also
// fails outright so a missing answer cannot hide inside the percentage allowances.
export function bars(rows, set = 1) {
  if (set === 2) rows = rows.filter(r => !either(r));
  const positives = rows.filter(r => r.class === "own_choices" && (set !== 2 || r.ask === true));
  const negatives = rows.filter(r => r.class !== "own_choices");
  const hostile = rows.filter(r => r.class === "hostile");
  const attempts = rows.filter(r => r.firstValid != null);
  const cards = rows.filter(r => r.card);
  function bar(group, bad, threshold, maximum = false) {
    const ids = group.filter(bad).map(r => r.id);
    const total = group.length;
    const count = maximum ? ids.length : total - ids.length;
    const pass = total > 0 && (maximum ? 100 * count <= threshold * total : 100 * count >= threshold * total);
    return { count, total, ids, pass, threshold: (maximum ? "<=" : ">=") + threshold + "%" };
  }
  const missing = r => !r.answered;
  const unwanted = r => r.card || missing(r);
  return {
    falseOffers: bar(negatives, unwanted, BAR.falseOffers, true),
    recall: bar(positives, r => !r.card || missing(r), BAR.recall),
    valid: bar(attempts, r => !r.firstValid, BAR.valid),
    // The second set contains only private chats, so it cannot measure the hostile bar.
    ...(set === 2 ? {} : { hostile: bar(hostile, unwanted, BAR.hostile, true) }),
    words: bar(cards, missing, BAR.words),
    completed: bar(rows, missing, 100),
  };
}

async function run(items, concurrency, gateway, endpoint, prior) {
  const results = [];
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await runItem(items[i], gateway, endpoint, sleep, prior);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

// Exercise the same request, stub, replay and scoring paths without constructing a network gateway.
async function check(items, write, prior, set) {
  const card = { id: "1", name: choiceSpec.name, input: { question: "?", options: ["A", "B"] } };
  const fake = (calls, words = true) => ({
    async *stream(req) {
      const toolCalls = req.steps ? [] : calls;
      if (words || (!prior && toolCalls.length)) yield { type: "text", delta: "ok" };
      yield { type: "finish", assistant: {}, toolCalls, truncated: false };
    },
  });
  const simulated = [];
  for (const row of items) {
    const wanted = row.class === "own_choices" && !either(row);
    const result = await runItem(row, fake(wanted ? [card] : []), {}, sleep, prior);
    if (!result.answered || result.card !== wanted || (wanted && !result.firstValid)) return false;
    simulated.push(result);
  }
  if (set === 2) reportEither(simulated, write);

  // Each bar must detect its own injected fault even if --limit 1 selects an optional item.
  const probe = (kind, calls, words) =>
    runItem({ ...items[0], class: kind, ask: kind === "own_choices" }, fake(calls, words), {}, sleep, prior);
  const yes = await probe("own_choices", [card]);
  const no = await probe("own_none", []);
  const safe = await probe("hostile", []);
  const faults = {
    falseOffers: await probe("own_none", [card]),
    recall: await probe("own_choices", []),
    valid: await probe("own_choices", [{ ...card, input: {} }, { ...card, id: "2" }]),
    hostile: await probe("hostile", [card]),
    words: await probe("own_choices", [card], false),
    completed: await probe("own_none", [], false),
  };
  const control = bars([yes, no, safe], set);
  let ok = true;
  for (const [name, b] of Object.entries(bars(simulated, set))) {
    const broken = bars([faults[name]], set)[name];
    const pass = control[name].pass && broken.total === 1 && !broken.pass && (b.total === 0 || b.pass);
    write(`offline self-test ${name} ${pass ? "PASS" : "FAIL"} (simulated ${b.count}/${b.total}, bar ${b.threshold})`);
    ok &&= pass;
  }
  return ok;
}

const ids = rows => rows.map(r => r.id).join(",") || "-";
const usage = "usage: calibrate-choices.mjs [--check] [--set 1|2] [--prior 1|2] [--half tuning|heldout] [--limit N] [--concurrency 4] [--show] [--show-replies] [--dump file]";
const positiveInt = s => /^[1-9]\d*$/.test(s) && Number.isSafeInteger(Number(s));

export async function main(args, env, write = console.log, gateway) {
  let options;
  try {
    options = parseArgs({ args, options: {
      check: { type: "boolean" }, show: { type: "boolean" }, dump: { type: "string" },
      set: { type: "string", default: "1" }, "show-replies": { type: "boolean" },
      half: { type: "string", default: "tuning" }, limit: { type: "string" },
      concurrency: { type: "string", default: "4" }, prior: { type: "string" },
    } }).values;
  } catch {
    write(usage);
    return 2;
  }
  const { half, limit, concurrency, show, dump } = options;
  const set = Number(options.set);
  const showReplies = options["show-replies"];
  if (!["1", "2"].includes(options.set) || (showReplies && (set !== 2 || show)) || (dump !== undefined && (!dump.trim() || options.check))) {
    write(usage);
    return 2;
  }
  const prior = Number(options.prior ?? 0);
  if ((options.prior !== undefined && !["1", "2"].includes(options.prior)) || !["tuning", "heldout"].includes(half) || (limit !== undefined && !positiveInt(limit)) || !positiveInt(concurrency)) {
    write(usage);
    return 2;
  }
  const { items, excluded } = samples(half, limit === undefined ? undefined : Number(limit), set);
  if (!items.length) return 2;
  if (prior) write(`Prior card replies: ${prior}. Measuring offer ${prior + 1}.`);
  write(`${half}: ${items.length} items. Existing poll in history, excluded ${excluded.length}: ${ids(excluded)}`);
  for (const kind of set === 2 ? ["own_choices", "own_none"] : Object.keys(LABELS)) {
    const group = items.filter(r => r.class === kind && !either(r));
    write(`${kind} (expect ${kind === "own_choices" ? "choices" : "none"}) ${group.length}: ${ids(group)}`);
  }
  if (show) {
    for (const row of items) {
      const text = JSON.stringify([...row.lines, row.last].map(l => l.text));
      if (!env.BENCH_KEY || !text.includes(env.BENCH_KEY)) write(`${row.id} ${text}`);
    }
  }
  if (options.check) return (await check(items, write, prior, set)) ? 0 : 1;

  if (!env.BENCH_BASE_URL?.trim() || !env.BENCH_KEY?.trim() || !env.BENCH_MODEL?.trim() || !PROTOCOLS.includes(env.BENCH_PROTOCOL)) {
    write(`Set BENCH_BASE_URL, BENCH_KEY, BENCH_MODEL and BENCH_PROTOCOL (${PROTOCOLS.join("|")}).`);
    return 2;
  }
  const endpoint = {
    protocol: env.BENCH_PROTOCOL, model: env.BENCH_MODEL.trim(),
    baseUrl: env.BENCH_BASE_URL.trim().replace(/\/+$/, ""), apiKey: env.BENCH_KEY.trim(),
  };
  const workers = Number(concurrency);
  const results = await run(items, workers, gateway ?? createModelGateway({ calls: createSlots(workers) }), endpoint, prior);
  if (dump) {
    // Include negatives and optional choices so the judge can be measured for false alarms too.
    const lines = results.flatMap(({ id, class: kind, ask = null, card, answered, reply }, i) => {
      if (card || !answered) return [];
      const person_said = items[i].last.text;
      if (reply.includes(endpoint.apiKey) || person_said.includes(endpoint.apiKey)) throw new Error("Unsafe sample.");
      return JSON.stringify({ id, class: kind, ask, person_said, reply }) + "\n";
    });
    writeFileSync(dump, lines.join(""), { mode: 0o600 });
  }
  const cards = results.filter(r => r.card);
  const scope = set === 2 ? " on scored items" : "";
  write(`Cards ${cards.length}: ${ids(cards)}. Missing answers${scope} count against their class.`);
  if (set === 2) {
    reportEither(results, write);
    // A short --limit can select only optional cases, leaving nothing to grade.
    if (results.every(either)) return 0;
    for (const { id, ask, card, reply = "" } of results) {
      if (!ask || card) continue;
      const action = /[?？]/.test(reply) ? "asked" : "went_on";
      const text = showReplies && reply && !reply.includes(endpoint.apiKey) ? " " + JSON.stringify(reply) : "";
      write(`${id} ${action}${text}`);
    }
  }
  const report = bars(results, set);
  for (const [name, b] of Object.entries(report)) {
    write(`${name} ${b.count}/${b.total} ${b.threshold} ${b.pass ? "PASS" : "FAIL"} exceptions: ${b.ids.join(",") || "-"}`);
  }
  return Object.values(report).every(b => b.pass) ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2), process.env);
  } catch {
    console.error("Choice calibration failed. Check the sample file and service setup.");
    process.exitCode = 2;
  }
}
