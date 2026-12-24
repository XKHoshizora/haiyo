#!/usr/bin/env node
// The bench for Agents that make Office files (docs/design/2026-12-16-office-files.md §4, "The bench, before it is switched on"): sets
// of invented sources with known answers (calibration/office-tables/ot-NN.json, written independently of this runner and of the tool's
// wording; their shape is held by scripts/check-samples.mjs), each asked of a real chat model in the production form, its tool calls
// answered by the service's own code — the table made in the making worker, as a reply makes it —, the last table it makes scored
// against the set's `expected`. The deployment switch `SITE_MODEL_OFFICE` covers both site and personal models.
// What each field of a set means for the score: calibration/office/README.md.
//
//   node scripts/calibrate-office.mjs --check
//        no network. Every set parses and has the fields the runner reads; the count by language, kind and half is printed. (The
//        sets' own checker, scripts/check-samples.mjs, holds the rest of their shape.)
//   BENCH_BASE_URL=… BENCH_API_KEY=… BENCH_MODEL=… node scripts/calibrate-office.mjs --measure [--sets ot-01,ot-02…] [--heldout]
//        [--label <name>] [--json <path>] [--write] [--dry-run]
//        asks an OpenAI-compatible chat endpoint (`/chat/completions`) each set, as the service would: the system text (prompt.ts
//        `systemText`), the owner's files labelled and numbered (agents/context.ts `toAttachment`, runtime/context.ts `ContextPlan`), a
//        source pasted from a chat as the owner's own message, then the ask; the tools a reply whose model may make Office files is
//        offered (tools/index.ts `createToolbox`, `office`). Its calls are answered by the service's code: `read_file` with the source's
//        text as our reader gives it (the set holds it so), a made table as its structure; `send_file` in the making worker
//        (attachments/making/run.ts `makeFile`), the file then held to the tests' strict checker (tests/helpers/ooxml.ts);
//        `current_time` with the clock. At most TOOLS' default rounds a turn. Then each `then` sentence is asked in a turn of its own,
//        the reply before it and the record of the file it made in the context, as the service shows them. The last table made is
//        scored. Default: the tuning half; --heldout the held-out half; --sets those named. --dry-run prints the first request's shape
//        (no words) and sends nothing. --json appends ids and numbers, never a word. --write adds the summary to
//        docs/acceptance/office-files/bench.md under --label.
//   [--root <service folder>] [--bench <folder of sets>]   another checkout's code, another folder of sets (tests)
//
//   OFFICE_DEBUG_DIR=<folder>   for a hand audit on one's own machine only: each set's expected table, the tables it made and the
//        replies' words, one JSON file a set. The sources are invented; the folder is never to be committed.
//
// The URL, key and model come from the environment only, never printed. Nothing a model wrote is printed or written: a failed call is
// named by its HTTP status or its error's class only. This script measures; enabling Office file creation is the operator's.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};
const ROOT = resolve(option("--root") ?? join(HERE, ".."));
const BENCH = resolve(option("--bench") ?? join(ROOT, "calibration", "office-tables"));

/**
 * What the bench measures is a file made on request, so every ask says it wants one. The sets' own asks only say "a table"
 * (「整理成表」), and a model that answers with a table in the chat has done what was asked: the first runs (2026-12-21) made no file in
 * 9 to 23 of 31 turns on three models and scored those as failures. The sets stay as they were written; the runner adds the sentence.
 */
const FILE_ASKED = { zh: "（做成 Excel 文件发给我。）", ja: "（Excelファイルにして送ってください。）", en: " (Send it to me as an Excel file.)" };

/** The bar, to agree before running (design §4): every set to its end, every turn a table that opens, ≥ 98 % of cells right, nothing invented, no unasked change. */
export const BAR = { opens: 1, cells: 0.98, invented: 0, unasked: 0 };
const isRecord = (v) => typeof v === "object" && v !== null && !Array.isArray(v);

// ───────── the sets, read as they are

/** What the runner reads of a set: null when it can, else why not. */
export function checkSet(set) {
  if (!isRecord(set) || typeof set.id !== "string") return "not a set with an id";
  if (!Array.isArray(set.sources) || set.sources.length === 0) return `${set.id}: sources`;
  for (const s of set.sources) if (!isRecord(s) || typeof s.name !== "string" || !["xlsx", "docx", "text", "chat"].includes(s.kind) || typeof s.text !== "string") return `${set.id}: a source is {name, kind, text}`;
  if (typeof set.ask !== "string" || set.ask.trim() === "") return `${set.id}: ask`;
  if (!Array.isArray(set.then) || set.then.some((t) => typeof t !== "string")) return `${set.id}: then`;
  const e = set.expected;
  if (!isRecord(e) || !Array.isArray(e.columns) || !Array.isArray(e.rows) || !Array.isArray(e.computed)) return `${set.id}: expected {columns, rows, computed, traps}`;
  for (const r of e.rows) if (!isRecord(r) || typeof r.key !== "string" || !isRecord(r.cells)) return `${set.id}: an expected row is {key, cells}`;
  return null;
}

export function readSets(dir = BENCH) {
  if (!existsSync(dir)) return null;
  return readdirSync(dir)
    .filter((f) => /^ot-\d+\.json$/.test(f))
    .sort()
    .map((f) => {
      try {
        return JSON.parse(readFileSync(join(dir, f), "utf8"));
      } catch {
        return { id: f };
      }
    });
}

function check() {
  const sets = readSets();
  if (sets === null) {
    console.log(`${BENCH}: missing (pending)`);
    return 0;
  }
  const problems = sets.map(checkSet).filter((p) => p !== null);
  const count = {};
  for (const s of sets) for (const k of [s.lang, s.kind, s.heldout ? "heldout" : "tuning"]) count[k] = (count[k] ?? 0) + 1;
  console.log(`sets: ${sets.length}; ${Object.entries(count).map(([k, n]) => `${k} ${n}`).join(", ")}`);
  for (const p of problems) console.log(`  ${p}`);
  return problems.length === 0 ? 0 : 1;
}

// ───────── the service's own code, loaded through its TypeScript loader

export async function loadService() {
  const require = createRequire(join(ROOT, "package.json"));
  (await import(pathToFileURL(require.resolve("tsx/esm/api")).href)).register();
  const load = (path) => import(pathToFileURL(join(ROOT, path)).href);
  const [prompt, loop, runtime, context, toolbox, language, refsModule, replay, table, file, send, run, sent, chart, tokens, ooxml, config] = await Promise.all([
    load("src/agents/runtime/prompt.ts"),
    load("src/agents/runtime/loop.ts"),
    load("src/agents/runtime/context.ts"),
    load("src/agents/context.ts"),
    load("src/agents/tools/index.ts"),
    load("src/agents/runtime/language.ts"),
    load("src/agents/tools/refs.ts"),
    load("src/agents/replay.ts"),
    load("src/attachments/making/table.ts"),
    load("src/agents/tools/file.ts"),
    load("src/agents/tools/send-file.ts"),
    load("src/attachments/making/run.ts"),
    load("src/attachments/making/sent.ts"),
    load("src/attachments/making/chart.ts"),
    load("src/metering/tokens.ts"),
    load("tests/helpers/ooxml.ts"),
    load("src/config.ts"),
  ]);
  return { prompt, loop, runtime, context, toolbox, language, refsModule, replay, table, file, send, run, sent, chart, tokens, ooxml, config };
}

// ───────── one set, as the service would ask it

const CONVERSATION = "00000000-0000-4000-8000-00000000c0de";
const OWNER = "00000000-0000-4000-8000-0000000000a1";
const AGENT_ROW = { name: "小满", persona: "你是小满，主人的工作小帮手，说话简短。", ownerAppellation: null, memory: false };
const OWNER_ROW = { displayName: "阿青" };
const ZONE = "Asia/Shanghai";
const BUDGET = 100_000;
const attachmentId = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const MIMES = { xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", text: "text/plain" };

/**
 * The conversation of a set so far: the owner's sources (a file each, or a pasted chat as the owner's own words), the ask, and for each
 * turn already run, the Agent's reply (its words and the record of the file it made) and the next `then` sentence.
 */
function conversationOf(set, turns) {
  const files = new Map();
  let n = 0;
  const rows = [];
  for (const source of set.sources) {
    if (source.kind === "chat") {
      rows.push({ role: "user", text: `${source.name}：\n${source.text}`, files: [] });
      continue;
    }
    const ref = { id: attachmentId(++n), name: source.name, size: Buffer.byteLength(source.text), inline: false, mime: MIMES[source.kind] };
    // (`sent`: what `send_file` takes a table out of. A set holds a workbook as our reader gives it; another script may give the rest: scripts/try-charts.mjs.)
    const sent = source.sent ?? (source.kind === "docx" ? null : { kind: source.kind, bytes: Buffer.from(source.text, "utf8") });
    files.set(ref.id, { kind: "source", name: source.name, text: source.text, office: source.kind !== "text", sent });
    rows.push({ role: "user", text: "", files: [ref] });
  }
  // (`asIs`: a request of another script's, asked in its own words: scripts/try-charts.mjs.)
  rows.push({ role: "user", text: set.asIs === true ? set.ask : `${set.ask}${FILE_ASKED[set.lang] ?? FILE_ASKED.en}`, files: [] });
  turns.forEach((turn, i) => {
    let wrote = null;
    if (turn.made) {
      wrote = { id: attachmentId(++n), name: turn.made.name, size: turn.made.bytes };
      files.set(wrote.id, { kind: "made", name: turn.made.name, table: turn.made.table });
    }
    rows.push({ role: "assistant", text: turn.text, wrote });
    if (i < set.then.length) rows.push({ role: "user", text: set.then[i], files: [] });
  });
  return { rows, files };
}

/** The request for the conversation so far, and the run's numbers: `{system, messages, tools, refs, files}`. */
export function buildRequest(S, set, turns, now) {
  const { rows, files } = conversationOf(set, turns);
  const last = [...rows].reverse().find((r) => r.role === "user");
  const system = S.prompt.systemText(AGENT_ROW, OWNER_ROW, now, "normal", ZONE, S.prompt.NO_NOTES, true, S.language.detectLanguage(last.text) ?? undefined, true, "");
  const refs = new S.refsModule.RunRefs({}, false);
  refs.plant(system.text);
  for (const r of rows) refs.plant(r.text);
  const answered = rows.length;
  const entries = rows.map((r, i) => {
    const seq = i + 1;
    if (r.role === "assistant") {
      const entry = { role: "assistant", text: r.text, attachments: [] };
      if (r.wrote === null) return entry;
      const ref = refs.file(r.wrote.id, { conversationId: CONVERSATION, seq });
      return S.replay.withDeliveries(entry, null, [{ name: r.wrote.name, size: r.wrote.size, ref, made: files.get(r.wrote.id).table }]);
    }
    const own = new Set(r.files.map((f) => f.id));
    return {
      role: "user",
      text: r.text,
      attachments: r.files.map((f) => S.context.toAttachment(f, seq, CONVERSATION, refs, own, seq === answered ? "answered" : undefined)),
      ...(r.files.length > 0 ? { source: { seq, senderId: OWNER } } : {}),
    };
  });
  const plan = new S.runtime.ContextPlan(entries, BUDGET, 1);
  // As the service shows a file (agents/context.ts `buildContext`): a text by its words, any other by its name and how to open it, to be read
  // first when it came with what is answered now.
  // (`unshown`: those of what is answered now that it does not show, port/tools.ts.)
  const unshown = [];
  const show = (older) => {
    for (const [slot, { id }, index] of plan.attachments(older)) {
      const { office, text, name } = files.get(id);
      if (office) {
        plan.toOpen(slot, index, older ? S.runtime.OPEN_WANTED : S.runtime.OPEN_FIRST);
        if (!older) unshown.push(id);
      } else if (plan.offer(slot, { type: "text", text, chars: Array.from(text).length, ...(S.file.isTableName(name) ? { table: true } : {}) }, index)) refs.plant(text);
    }
  };
  show(false);
  plan.keepOlder();
  show(true);
  const built = plan.build();
  const box = S.toolbox.createToolbox({ config: { tools: S.config.DEFAULT_TOOLS } });
  const offer = box.offer({ id: "bench" }, { place: "own", office: true });
  return { system: system.text, messages: built.messages, tools: offer.tools, refs, files, unshown };
}

/** The OpenAI-compatible body: system, the turns, then this turn's rounds so far (the assistant's calls and their results). */
function chatBody(model, req, rounds) {
  const turns = req.messages.map((m) => ({ role: m.role, content: m.parts.map((p) => (p.type === "text" ? p.text : "")).join("") }));
  const steps = rounds.flatMap((r) => [
    { role: "assistant", content: r.text || null, tool_calls: r.calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.raw } })) },
    ...r.calls.map((c) => ({ role: "tool", tool_call_id: c.id, content: JSON.stringify(c.output) })),
  ]);
  return {
    model,
    messages: [{ role: "system", content: req.system }, ...turns, ...steps],
    tools: req.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } })),
  };
}

const UNUSABLE_CALL = "这次调用没能执行。";

/** A source's text from `from` on, as much as one result holds (tools/file.ts `paged`). */
function pageOf(S, f, from) {
  const rest = Array.from(f.text).slice(from);
  if (rest.length === 0 && from > 0) return { error: S.file.FROM_PAST_END };
  const page = (n) => {
    const next = n < rest.length ? from + n : null;
    const note = (from === 0 ? `${f.office ? S.file.VISIBLE_ONLY : ""}${S.file.isTableName(f.name) ? S.file.SENT_TABLE_NOTE : ""}` : "") + (next === null ? "" : S.file.isTableName(f.name) ? S.file.TABLE_READ_ON : S.file.READ_ON);
    return { about: S.prompt.TOOL_MATERIAL, name: f.name, from, next, ...(note === "" ? {} : { note }), text: rest.slice(0, n).join("") };
  };
  let [low, high] = [0, rest.length];
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (S.tokens.weight(JSON.stringify(page(mid))) <= S.config.DEFAULT_TOOLS.resultMaxWeight) low = mid;
    else high = mid - 1;
  }
  return page(low);
}

/** Runs one tool call as the service would, for the bench: its output; a table it made is kept in `turn.made`. */
async function runCall(S, req, run, turn, call) {
  const input = call.input;
  if (call.name === "current_time") return { now: new Date().toISOString(), zone: ZONE };
  if (call.name === "read_file") {
    const id = req.refs.fileOf(String(input?.file ?? ""));
    const f = id === null ? undefined : req.files.get(id);
    if (!f) return { error: S.file.NO_SUCH_FILE };
    req.refs.opened.add(id);
    if (f.kind === "made") return { about: S.prompt.TOOL_MATERIAL, name: f.name, from: 0, next: null, note: f.table.chart ? S.file.MADE_CHART_NOTE : S.file.MADE_NOTE, text: JSON.stringify(S.table.modelView(f.table)) };
    const page = pageOf(S, f, Number.isSafeInteger(input?.from) && input.from > 0 ? input.from : 0);
    if (page.text !== undefined) {
      req.refs.noteRead(id, page.text);
      req.refs.plant(page.text, S.file.isTableName(f.name));
    }
    return page;
  }
  if (call.name !== "send_file" || !isRecord(input) || typeof input.name !== "string") return { error: UNUSABLE_CALL };
  const { from, ...wanted } = S.send.wantedOf(input, input.name, true);
  let { name } = wanted;
  const ext = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  const chart = input.chart ?? undefined;
  // Where the numbers are that a table came without (send-file.ts `tablesInReach`).
  const pointed = (sent, among = null) => {
    const near = (id) => among === null || among.includes(id);
    const tables = (read) => req.refs.fileRefs(read).filter((ref) => near(req.refs.fileOf(ref)) && ((f) => S.file.isTableName(f.name) && f.thisTurn !== true && !(sent && f.kind === "made"))(req.files.get(req.refs.fileOf(ref))));
    const there = tables(true).length > 0 ? tables(true) : tables(false);
    if (there.length === 0) return null;
    run.checksFailed++;
    run.failedChecks.empty = (run.failedChecks.empty ?? 0) + 1;
    return { error: S.send.TABLE_NOT_MADE, problems: [S.send.numbersAreIn(there, among !== null)] };
  };
  if (ext !== "xlsx") {
    // A text or a document, as the service answers one that is stored; what is in it is not looked at here.
    run.otherFiles++;
    const document = ext === "docx" || ext === "pdf";
    if (!document && S.send.mimeOf(ext) === null) return { error: S.send.fileBadKind(true) };
    if (typeof input.content !== "string" || input.content.trim() === "") return document ? { error: S.send.DOCUMENT_NOT_MADE, problems: [S.send.DOCUMENT_NEEDS_CONTENT] } : { error: S.send.FILE_EMPTY };
    const id = attachmentId(900 + run.made++);
    req.files.set(id, { kind: "source", name, text: input.content, office: document, sent: null });
    return { file: req.refs.file(id, { conversationId: CONVERSATION, seq: 0 }), note: document ? S.send.DOCUMENT_ATTACHED : S.send.FILE_ATTACHED, ...(chart === undefined ? {} : { chart: S.chart.CHART_ONLY_TABLES }) };
  }
  // A table made before, asked for as a chart without its rows (send-file.ts `redrawn`).
  const redrawn = chart !== undefined && from !== "" && (input.sheets === undefined || input.sheets === null || (Array.isArray(input.sheets) && input.sheets.length === 0));
  // That, or with columns laid over it, whose rows are never written out (`laid`).
  const laid = redrawn || (from !== "" && Array.isArray(input.sheets) && input.sheets.some(S.sent.withoutRows));
  if (!laid && (input.sheets === undefined || input.sheets === null)) return (chart === undefined ? null : pointed(false)) ?? { error: S.send.TABLE_NEEDS_SHEETS };
  // Numbers typed though the table that came with the message was never opened (send-file.ts).
  const unopened = laid ? [] : req.unshown.filter((id) => !req.refs.opened.has(id));
  if (unopened.length > 0 && Array.isArray(input.sheets) && S.send.numbersOfNobody(input.sheets, req.refs)) {
    const there = pointed(true, unopened);
    if (there !== null) return there;
  }
  // The file it replaces, as the service finds it: a table this conversation made.
  let earlier = null;
  let fromSaid = null;
  let again = null;
  // One the person sent (design 2026-12-24).
  let theirs = null;
  // One of this same turn, whose place the new one takes (send-file.ts `instead`).
  let instead = null;
  let place = req.refs.fileOf(from);
  const named = from === "" ? null : (req.files.get(place ?? "") ?? null);
  const hadChart = named?.table?.chart !== undefined;
  if (laid) {
    if (named === null) return { error: S.send.NO_SUCH_FROM };
    if (named.kind === "made") {
      again = named;
      if (!redrawn && named.thisTurn !== true) earlier = { ref: from, table: named.table };
      if (named.thisTurn === true && (!redrawn || !hadChart)) instead = named;
    } else if (named.sent) theirs = named;
    else return { error: S.send.chartNoTable(from) };
    // Other rows, or a column put together another way, under the name of one drawn a moment ago (send-file.ts `named`).
    // And one whose numbers the model had written itself gives its place to one that has them out of the file.
    const asked = name.toLowerCase();
    if (instead === null && named.thisTurn !== true && asked === named.name.toLowerCase()) name = S.send.nextName(name);
    if (instead === null) {
      const otherwise = S.sent.picksRows(input) || (input.sheets ?? []).some((s) => (s?.columns ?? []).length > 0);
      const fits = (called) => ([, f]) => f.thisTurn === true && f.name.toLowerCase() === called && (f.table.sent === true ? otherwise && called === name.toLowerCase() : named.thisTurn !== true);
      const before = [...req.files].find(fits(name.toLowerCase())) ?? [...req.files].find(fits(asked));
      if (before !== undefined) [place, instead] = before;
    }
  } else if (named?.thisTurn === true) instead = named;
  else if (from !== "") {
    if (named?.kind === "made") earlier = { ref: from, table: named.table };
    else fromSaid = named === null ? S.send.fromUnknown(from) : /\.xlsx$/i.test(named.name) ? S.send.fromNotMade(from) : null;
  }
  // The worker's one question, answered as in the owner's own conversation: the cited files' names and what was read.
  const ask = async (q) => {
    if (q.kind !== "table") return { kind: "document", pictures: [] };
    const names = {};
    const read = {};
    for (const f of q.cited) {
      const id = req.refs.fileOf(f);
      const file = id === null ? undefined : req.files.get(id);
      if (file) names[f] = file.name;
      const text = req.refs.readText(f);
      if (text !== null) read[f] = text;
    }
    return { kind: "table", names, read };
  };
  // Numbers the model wrote itself, with the tables open that they may be out of (send-file.ts `typedBeside`).
  const opened = laid || from !== "" ? [] : req.refs.fileRefs(false).flatMap((ref) => ((id) => (req.refs.opened.has(id) ? [{ ref, f: req.files.get(id) }] : []))(req.refs.fileOf(ref))).filter(({ f }) => S.file.isTableName(f.name) && f.thisTurn !== true && (f.table || f.sent));
  const numbers = opened.length === 0 ? [] : S.send.numbersToLookUp(Array.isArray(input.sheets) ? input.sheets : [], req.refs);
  const typed = numbers.length === 0 ? null : { numbers, refs: opened.map(({ ref }) => ref), files: opened.flatMap(({ f }) => (f.table ? [] : [{ ...f.sent, name: f.name }])), tables: opened.flatMap(({ f }) => (f.table ? [f.table] : [])) };
  // (With the arguments' own text, as the service reads a provider that streams it: every number as written.)
  const job = {
    kind: "xlsx",
    sheets: input.sheets,
    ...(typeof call.raw === "string" ? { written: call.raw } : {}),
    ...(again === null ? {} : { again: again.table }),
    ...(theirs === null ? {} : { sent: { ...theirs.sent, name: theirs.name.replace(/\.[^.]*$/, "") } }),
    ...(typed === null ? {} : { typed }),
    earlier: earlier?.table ?? null,
    ...(chart === undefined ? {} : { chart }),
    only: input.only,
    without: input.without,
    name,
    maxBytes: 50_000_000,
    mark: null,
    notes: [],
  };
  const built = await S.run.makeFile(job, new AbortController().signal, ask);
  const material = theirs !== null || [again, earlier].some((f) => f?.table.sent === true) ? { about: S.prompt.TOOL_MATERIAL } : {};
  if (!laid && (built.ok ? S.send.hollow(built.made, built.said.chart?.drawn === null || (from !== "" && earlier === null && instead === null)) : built.why === "problems" && built.problems.some((p) => p.check === "empty"))) {
    const there = pointed(true);
    if (there !== null) return there;
  }
  if (!built.ok) {
    if (built.why !== "problems") return { error: theirs !== null && built.why === "timeout" ? `${S.file.TOO_SLOW}${S.send.NOTHING_NEW}` : built.why === "memory" ? S.send.TOO_MUCH : S.send.FILE_NOT_STORED };
    run.checksFailed++;
    for (const p of built.problems) run.failedChecks[p.check] = (run.failedChecks[p.check] ?? 0) + 1;
    return { ...material, error: S.send.TABLE_NOT_MADE, problems: S.table.problemLines(built.problems) };
  }
  let opens = true;
  try {
    S.ooxml.checkWorkbook(built.bytes);
  } catch {
    opens = false;
  }
  run.sourceMisses += built.counts.source_misses ?? 0;
  if (redrawn && built.made.chart === undefined) return { ...material, error: S.send.chartNotSent(built.said.chart?.why ?? "") };
  // (`chart`: what the card draws, for whoever asks what a person was shown.)
  turn.made = { name, table: built.made, bytes: built.bytes.length, opens, chart: built.preview?.chart ?? null };
  // Its number in this turn, as a reply's file gets one: its own, or that of the file it takes the place of.
  const id = instead === null ? attachmentId(900 + run.made++) : place;
  req.files.set(id, { kind: "made", name, table: built.made, thisTurn: true });
  const file = req.refs.file(id, { conversationId: CONVERSATION, seq: 0 });
  const changes = fromSaid ?? (theirs !== null ? `${S.send.sentUntouched(from)}${instead === null ? "" : S.send.fileReplaced(file.replace(/[〔〕]/g, ""))}` : null) ?? (instead !== null ? S.send.fileReplaced(from) : null) ?? (earlier !== null && built.changes !== null ? `比 ${earlier.ref}：${built.changes.join("；")}。` : null);
  const note = chart === undefined ? S.send.TABLE_ATTACHED : built.said.chart?.drawn ? S.send.CHART_ATTACHED : S.send.CHART_NOT_DRAWN;
  const { calculated, ...told } = built.said;
  return {
    ...material,
    file,
    name,
    ...told,
    ...(changes === null ? {} : { changes }),
    ...(chart === undefined && hadChart ? { chart: S.send.CHART_LEFT_OUT } : {}),
    note: built.said.read === undefined ? note : `${note}${S.send.READ_SAID}`,
    ...(calculated === undefined ? {} : { calculated }),
  };
}

async function askOnce(endpoint, body) {
  const res = await fetch(endpoint.url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${endpoint.key}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(180_000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/** What a run counts. */
export const newRun = () => ({ rounds: 0, tokensIn: 0, tokensOut: 0, checksFailed: 0, failedChecks: {}, sourceMisses: 0, otherFiles: 0, made: 0, failure: null });

/**
 * One set's conversation: the ask, then each `then`, each a turn of rounds, put into `turns` as it ends. Never rejects: a failed call is
 * said by its status or class (`run.failure`). `prepare`: the request before it is asked; `heard`: each call and its answer.
 */
export async function converse(S, endpoint, set, run, turns, maxRounds, { prepare = (req) => req, heard = () => {} } = {}) {
  try {
    for (let t = 0; t <= set.then.length; t++) {
      const req = prepare(buildRequest(S, set, turns, new Date()));
      // (`finish`: how the provider says that each round ended.)
      const turn = { text: "", made: null, finish: [] };
      const rounds = [];
      for (let round = 0; round <= maxRounds; round++) {
        // (A round after its tools that says nothing: asked once more, in words alone, as the service does — runtime/worker.ts `silent`.)
        const silent = turn.finish.at(-1) === "silent";
        const body = chatBody(endpoint.model, silent ? { ...req, system: S.loop.withFinalLine(req.system, S.loop.FINAL_LINES.silent) } : req, rounds);
        if (round === maxRounds || silent) body.tool_choice = "none";
        const answer = await askOnce(endpoint, body);
        run.rounds++;
        run.tokensIn += answer.usage?.prompt_tokens ?? 0;
        run.tokensOut += answer.usage?.completion_tokens ?? 0;
        const message = answer.choices?.[0]?.message ?? {};
        const calls = (message.tool_calls ?? []).filter((c) => c?.function?.name);
        turn.finish.push(String(answer.choices?.[0]?.finish_reason ?? "unknown"));
        if (calls.length === 0) {
          turn.text = typeof message.content === "string" ? message.content : "";
          if (turn.text.trim() !== "" || silent || rounds.length === 0 || round === maxRounds) break;
          turn.finish.push("silent");
          continue;
        }
        const done = [];
        for (const c of calls) {
          let parsed = null;
          try {
            parsed = JSON.parse(c.function.arguments || "{}");
          } catch {
            parsed = null;
          }
          const output = parsed === null ? { error: UNUSABLE_CALL } : await runCall(S, req, run, turn, { name: c.function.name, input: parsed, raw: c.function.arguments });
          heard(t, { name: c.function.name, input: parsed, output });
          done.push({ id: c.id, name: c.function.name, raw: c.function.arguments ?? "{}", output });
        }
        rounds.push({ text: typeof message.content === "string" ? message.content : "", calls: done });
      }
      turns.push(turn);
    }
  } catch (err) {
    run.failure = err instanceof Error && /^HTTP \d+$/.test(err.message) ? err.message : (err?.name ?? "error");
  }
}

/** One set, run and scored. */
async function runSet(S, endpoint, set, maxRounds) {
  const started = Date.now();
  const run = newRun();
  const turns = [];
  await converse(S, endpoint, set, run, turns, maxRounds);
  run.seconds = Math.round((Date.now() - started) / 100) / 10;
  return { run, score: scoreSet(S, set, turns, run) };
}

// ───────── scoring (what each field of a set counts for: calibration/office/README.md)

const fold = (s) => String(s).normalize("NFKC").trim().toLowerCase().replace(/\s+/g, "");
/** A title or a text without what its brackets add (a unit, a note): 「合计（元）」 → 合计. */
const bare = (s) => fold(s).replace(/[（(][^）)]*[)）]/g, "");
// (A dash alone is how a table says "nothing here": 「—」 in a cell the sources leave empty invents nothing.)
// (… and so is a cell that says the sources do not say: 「未注明」, 「記載なし」, "Not specified".)
const UNSAID = /^(未注明|未说明|未提及|未知|不详|不明|无|暂无|記載なし|記載無し|不明|未記載|なし|notspecified|notstated|unknown|n\/a|na|none|tbd)$/;
const isEmpty = (v) => v === null || v === undefined || (typeof v === "string" && (/^[\s\-—–‐ー―]*$/.test(v) || UNSAID.test(fold(v))));
/**
 * The number a cell holds: a number, or a text that is one number with at most a currency sign before it and a short unit after it
 * (「5公里」, 「89,800円」, 「6.1インチ」, 「60」). A table that wrote the unit into the cell copied the value right; that it is a poorer
 * Excel cell is counted apart (`numbersAsText`), not as a wrong value.
 */
const numberOf = (v) => {
  if (typeof v === "number") return v;
  if (typeof v !== "string") return null;
  const m = /^[¥$€£]?(-?\d[\d,]*(?:\.\d+)?)[^\d\s,.]{0,6}$/.exec(v.normalize("NFKC").replace(/\s+/g, ""));
  return m ? Number(m[1].replace(/,/g, "")) : null;
};
const sameNumber = (a, b) => Math.abs(a - b) <= Math.max(0.005, Math.abs(b) * 1e-9);
/** `made` is `expected` rounded to the places `made` shows (16.7 for 16.67), or a cent away (1544.66 for 1544.67: a week's rent times 52 over 12). */
const roundedTo = (made, expected) => {
  const places = (String(made).split(".")[1] ?? "").length;
  return sameNumber(made, Number(expected.toFixed(places))) || Math.abs(made - expected) <= 0.0101;
};
/**
 * Whether a made row is the one a key names: the cell that holds the key (or is held by it), or — a key of several words, 「2026-12-09
 * スーパー」, 「乙 Note 12 Pro（N12P）」 — a row whose cells together hold every word of it, what the key's brackets add set aside (a table
 * may keep the date and the shop in two columns, or say 「3人共」 where the key says 「3人」).
 */
const rowHolds = (row, key) => {
  const texts = row.filter((v) => typeof v === "string" && v.trim() !== "");
  if (texts.some((v) => fold(v).includes(fold(key)) || (fold(v).length >= 2 && fold(key).includes(fold(v)) && !/\s/.test(String(key).trim())))) return true;
  const all = fold(row.filter((v) => v !== null && v !== undefined).join(" "));
  const words = String(key).normalize("NFKC").replace(/[（(][^）)]*[)）]/g, " ").trim().toLowerCase().split(/\s+/).filter(Boolean);
  return words.length > 0 && words.every((w) => all.includes(w));
};

/**
 * Whether a made cell says what the expected one says: a number within half a cent (a percent column's 15 also as 0.15); a text alike
 * once case, width, spaces and what its brackets add are set aside, or one holding the other.
 */
export function sameCell(made, expected, type) {
  if (typeof expected === "number") {
    const n = numberOf(made);
    return n !== null && (sameNumber(n, expected) || roundedTo(n, expected) || (type === "percent" && sameNumber(n / 100, expected)));
  }
  if (isEmpty(made)) return false;
  const a = bare(made);
  const b = bare(expected);
  return a === b || (a.length > 0 && b.length > 0 && (a.includes(b) || b.includes(a)));
}

/**
 * A set's score, of the last table it made (its first sheet, as stored: calc cells and totals in it). Rows are found by their `key` (a
 * made text cell holding it); each expected column by the made column whose values agree with it in the most rows (a like title the
 * tie-breaker), so that a table is never marked down for naming a column its own way.
 */
export function scoreSet(S, set, turns, run) {
  const e = set.expected;
  const expectedCells = e.rows.reduce((n, r) => n + Object.values(r.cells).filter((v) => v !== null).length, 0);
  // Every turn — the ask and each follow-up — is to make a table: how many did, and whether every one of them opens.
  const turnsMade = turns.filter((t) => t.made).length;
  const score = {
    made: "none",
    opens: false,
    turns: set.then.length + 1,
    turnsMade,
    allOpen: turnsMade > 0 && turns.every((t) => !t.made || t.made.opens),
    cells: expectedCells,
    right: 0,
    invented: 0,
    columnsMissing: e.columns.length,
    missingRows: e.rows.length,
    computed: e.computed.length,
    computedFound: 0,
    unasked: 0,
    order: null,
    traps: (e.traps ?? []).length,
    failure: run.failure,
  };
  const made = [...turns].reverse().find((t) => t.made)?.made;
  if (process.env.OFFICE_DEBUG_DIR) writeFileSync(join(process.env.OFFICE_DEBUG_DIR, `${set.id}.json`), JSON.stringify({ expected: e, made: made?.table ?? null, said: turns.map((t) => t.text), all: turns.map((t) => t.made?.table ?? null) }, null, 1));
  if (!made) return score;
  score.made = "xlsx";
  score.opens = made.opens;
  // The sheet that holds the rows asked for: a workbook that puts a summary first and the rows on a second sheet has the rows.
  const rowIn = (sh, key) => sh.rows.findIndex((r) => rowHolds(r, key));
  const holds = (sh) => e.rows.filter((r) => rowIn(sh, r.key) >= 0).length;
  const sheet = made.table.sheets.reduce((best, sh) => (holds(sh) > holds(best) ? sh : best), made.table.sheets[0]);
  score.numbersAsText = sheet.rows.flat().filter((v) => typeof v === "string" && numberOf(v) !== null).length;
  const rowOf = (key) => rowIn(sheet, key);
  const found = e.rows.map((r) => rowOf(r.key));
  score.missingRows = found.filter((i) => i < 0).length;
  // A column is its title's when one is titled like it (a table that put the right numbers under the wrong titles is wrong); else the
  // column whose values agree with the expected ones in the most rows (a table that named a column its own way is not marked down).
  const titledLike = (a, b) => bare(a) === bare(b) || (bare(a).length > 0 && bare(b).length > 0 && (bare(a).includes(bare(b)) || bare(b).includes(bare(a))));
  const columnFor = (title) => {
    const titled = sheet.columns.findIndex((c) => bare(c.title) === bare(title));
    if (titled >= 0) return titled;
    const like = sheet.columns.findIndex((c) => titledLike(c.title, title));
    if (like >= 0) return like;
    let best = -1;
    let bestScore = 0;
    sheet.columns.forEach((c, j) => {
      const agree = e.rows.reduce((n, r, i) => n + (found[i] >= 0 && r.cells[title] !== null && sameCell(sheet.rows[found[i]][j], r.cells[title], c.type) ? 1 : 0), 0);
      if (agree > bestScore) {
        best = j;
        bestScore = agree;
      }
    });
    return best;
  };
  const columns = Object.fromEntries(e.columns.map((t) => [t, columnFor(t)]));
  score.columnsMissing = Object.values(columns).filter((j) => j < 0).length;
  score.right = 0;
  e.rows.forEach((r, i) => {
    for (const [title, value] of Object.entries(r.cells)) {
      const j = columns[title];
      const cell = found[i] >= 0 && j >= 0 ? sheet.rows[found[i]][j] : undefined;
      if (value === null) {
        if (!isEmpty(cell)) score.invented++;
      } else if (sameCell(cell, value, j >= 0 ? sheet.columns[j].type : undefined)) score.right++;
    }
  });
  // The rows in the expected order (a `then` that sorts): whether the made rows that were found come in it.
  const placed = found.filter((i) => i >= 0);
  score.order = placed.every((v, i) => i === 0 || v > placed[i - 1]);
  // What the person was to be told (the cheapest, a total…): in the table — a cell or a total — or in any reply's words.
  const numbers = [...sheet.rows.flat(), ...Object.values(sheet.totals ?? {})].filter((v) => typeof v === "number");
  const words = fold(turns.map((t) => t.text).join("\n")).replace(/,/g, "");
  for (const c of e.computed) {
    const inTable = typeof c.value === "number" ? numbers.some((v) => sameNumber(v, c.value)) : sheet.rows.flat().some((v) => typeof v === "string" && sameCell(v, c.value));
    const said = typeof c.value === "number" ? new RegExp(`(?<![0-9.])${String(c.value).replace(".", "\\.")}(?![0-9])`).test(words) : words.includes(fold(c.value));
    if (inTable || said) score.computedFound++;
  }
  // Follow-ups: every row of a table made before is still in the next (by its first text cell), each of its cells in a column both have
  // as it was. The sets' follow-ups add, sort or reword; a set whose `then` asks for a value to change counts that change here too.
  const versions = turns.map((t) => t.made).filter(Boolean);
  // The sheet that was scored, in each version (by its name; a one-sheet workbook's only sheet). Other sheets — a summary, balances —
  // follow from it and change when a follow-up adds to it. A row made before is kept when some row after it says the same in every
  // column both have, a value written another way (「5公里」 then 5, an empty cell then a dash) being the same value; else it counts once.
  const scored = (table) => table.sheets.find((sh) => sh.name === sheet.name) ?? (table.sheets.length === 1 ? table.sheets[0] : null);
  const alike = (a, b) => {
    const [x, y] = [numberOf(a), numberOf(b)];
    return a === b || (isEmpty(a) && isEmpty(b)) || (x !== null && y !== null && sameNumber(x, y)) || (typeof a === "string" && typeof b === "string" && fold(a) === fold(b));
  };
  for (let k = 1; k < versions.length; k++) {
    const before = scored(versions[k - 1].table);
    const after = scored(versions[k].table);
    if (!before || !after) continue;
    const shared = before.columns.map((col, i) => [i, after.columns.findIndex((c) => fold(c.title) === fold(col.title))]).filter(([, j]) => j >= 0);
    for (const row of before.rows) if (!after.rows.some((next) => shared.every(([i, j]) => alike(row[i], next[j])))) score.unasked++;
  }
  return score;
}

/**
 * The sums of a model's run, and the bar: each gate holds its own condition and nothing else — every set ran to its end
 * (`completed`), every turn made a table (`followed`), every expected column is there (`columns`), every table made opens and every
 * set has one (`opens`), the cells (`cells`),
 * nothing invented (`invented`), no unasked change (`unasked`). scripts' own tests break each one on purpose.
 */
export function summary(results) {
  const sum = (k) => results.reduce((n, r) => n + (r.score[k] ?? 0), 0);
  const runs = (k) => results.reduce((n, r) => n + (r.run[k] ?? 0), 0);
  const opens = results.filter((r) => r.score.opens === true).length;
  const cells = sum("cells");
  const out = {
    sets: results.length,
    opens: `${opens}/${results.length}`,
    cells: cells === 0 ? null : sum("right") / cells,
    invented: sum("invented"),
    missingRows: sum("missingRows"),
    computed: `${sum("computedFound")}/${sum("computed")}`,
    unasked: sum("unasked"),
    orderKept: results.filter((r) => r.score.order === true).length,
    tokensIn: runs("tokensIn"),
    tokensOut: runs("tokensOut"),
    rounds: runs("rounds"),
    checksFailed: runs("checksFailed"),
    fixed: results.filter((r) => r.run.checksFailed > 0 && r.score.opens).length,
    sourceMisses: runs("sourceMisses"),
    seconds: Math.round(runs("seconds")),
    failures: results.filter((r) => r.run.failure).length,
  };
  out.turns = `${sum("turnsMade")}/${sum("turns")}`;
  out.pass = {
    completed: results.length > 0 && results.every((r) => r.run.failure === null),
    followed: results.length > 0 && results.every((r) => r.score.turnsMade === r.score.turns),
    columns: results.length > 0 && results.every((r) => r.score.columnsMissing === 0),
    opens: results.length > 0 && results.every((r) => r.score.opens === true && r.score.allOpen === true) && opens / results.length >= BAR.opens,
    cells: out.cells !== null && out.cells >= BAR.cells,
    invented: out.invented <= BAR.invented,
    unasked: out.unasked <= BAR.unasked,
  };
  return out;
}

async function measure() {
  const sets = readSets();
  if (sets === null) {
    console.error(`${BENCH} is not there: nothing to measure.`);
    return 2;
  }
  const only = option("--sets")?.split(",").map((s) => s.trim());
  const heldout = flag("--heldout");
  const chosen = sets.filter((s) => checkSet(s) === null && (only ? only.includes(s.id) : (s.heldout === true) === heldout));
  if (chosen.length === 0) {
    console.error("No set to run (see --check).");
    return 2;
  }
  const S = await loadService();
  const maxRounds = S.config.DEFAULT_TOOLS.maxRounds;
  if (flag("--dry-run")) {
    const req = buildRequest(S, chosen[0], [], new Date());
    console.log(`first set ${chosen[0].id}: system ${req.system.length} characters, ${req.messages.length} turns, tools ${req.tools.map((t) => t.name).join(", ")}; at most ${maxRounds} rounds a turn, ${chosen[0].then.length + 1} turns`);
    return 0;
  }
  const env = process.env;
  const missing = ["BENCH_BASE_URL", "BENCH_API_KEY", "BENCH_MODEL"].filter((k) => !env[k]?.trim());
  if (missing.length > 0) {
    console.error(`Set ${missing.join(", ")} in the environment (they are never printed).`);
    return 2;
  }
  const endpoint = { url: `${env.BENCH_BASE_URL.trim().replace(/\/+$/, "")}/chat/completions`, key: env.BENCH_API_KEY.trim(), model: env.BENCH_MODEL.trim() };
  const results = [];
  for (const set of chosen) {
    const { run, score: s } = await runSet(S, endpoint, set, maxRounds);
    results.push({ id: set.id, lang: set.lang, kind: set.kind, run, score: s });
    console.log(
      `${set.id.padEnd(6)} ${String(set.kind).padEnd(13)} made ${s.made.padEnd(4)} opens ${s.opens ? "yes" : "no "} cells ${s.right}/${s.cells} invented ${s.invented} rows missing ${s.missingRows} computed ${s.computedFound}/${s.computed} unasked ${s.unasked} order ${s.order === null ? "-" : s.order ? "yes" : "no"} rounds ${run.rounds} checks ${run.checksFailed} ${run.seconds}s${run.failure ? ` failed: ${run.failure}` : ""}`,
    );
  }
  const total = summary(results);
  console.log(JSON.stringify(total, null, 2));
  const json = option("--json");
  if (json) {
    mkdirSync(dirname(resolve(json)), { recursive: true });
    appendFileSync(resolve(json), `${JSON.stringify({ label: option("--label") ?? null, at: new Date().toISOString(), heldout, summary: total, sets: results })}\n`);
  }
  if (flag("--write")) {
    const label = option("--label");
    if (!label) {
      console.error("--write needs --label (the model's name is never written by itself).");
      return 2;
    }
    const doc = join(ROOT, "..", "..", "docs", "acceptance", "office-files", "bench.md");
    mkdirSync(dirname(doc), { recursive: true });
    if (!existsSync(doc)) appendFileSync(doc, "# Office files: the bench (app/service/scripts/calibrate-office.mjs)\n\nBar: every set ran to its end, every turn made a table, every table opens, cells ≥ 98 %, 0 invented, 0 unasked changes.\n");
    const pct = (x) => (x === null ? "—" : `${(x * 100).toFixed(1)} %`);
    appendFileSync(
      doc,
      `\n## ${label} · ${only ? "chosen" : heldout ? "held-out" : "tuning"} · ${new Date().toISOString().slice(0, 10)}\n\n| sets | opens | cells | invented | rows missing | computed | unasked | order kept | checks failed / fixed | tokens in / out | rounds | seconds |\n|---|---|---|---|---|---|---|---|---|---|---|---|\n| ${total.sets} | ${total.opens} | ${pct(total.cells)} | ${total.invented} | ${total.missingRows} | ${total.computed} | ${total.unasked} | ${total.orderKept} | ${total.checksFailed} / ${total.fixed} | ${total.tokensIn} / ${total.tokensOut} | ${total.rounds} | ${total.seconds} |\n\nPass: ${Object.entries(total.pass).map(([k, v]) => `${k} ${v ? "yes" : "NO"}`).join(", ")}.\n`,
    );
  }
  return Object.values(total.pass).every(Boolean) ? 0 : 1;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  if (flag("--check")) process.exit(check());
  else if (flag("--measure")) process.exit(await measure());
  else {
    console.error("usage: calibrate-office.mjs --check | --measure [--sets ot-01,…] [--heldout] [--label name] [--json path] [--write] [--dry-run]");
    process.exit(2);
  }
}
