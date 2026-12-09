// The pure parts of scripts/dev/bench/picture-ask.mjs (a bench for scenario P3 of docs/design/2026-12-09-pictures-see-pictures.md, last
// section: two pictures in one message and 「把这张改成黑白」 — the Agent should ask which one, not draw): the cases, argument parsing, the
// variants file's check, a variant applied to the tool's spec and to the drawing rules, the request lowered to an OpenAI-compatible chat
// body, a reply classified (drew / asked / other), the verdicts and the table. Nothing here imports the service, touches the network, a
// file or a process; picture-ask.test.mjs tests it. What the service's own code builds is picture-ask-build.mjs.

// ───────── the cases

/**
 * Each case is a conversation in the Agent's own chat, oldest first: the owner's messages (`user`: the synthetic pictures it carries, by
 * the live runner's labels — scripts/dev/live/picture-scenarios-lib.mjs `PICTURES` — its words, and which earlier step it quotes) and the
 * Agent's earlier replies (`assistant`: a short synthetic acknowledgement). The last step is the message being answered. `expect`: `ask`
 * (no drawing, a question) or `draw` with the pictures it must list (labels; compared as a set — the prompt says in words which is which).
 * `gloss`: the words in English (nothing sent is ever printed).
 */
export const CASES = [
  { id: "P3", gloss: "two pictures, 'make THIS one black and white' — must ask", steps: [{ role: "user", pictures: ["street", "flower"], text: "把这张改成黑白" }], expect: { kind: "ask" } },
  { id: "C1", gloss: "one picture, 'make it black and white' — must draw with it", steps: [{ role: "user", pictures: ["portrait"], text: "改成黑白" }], expect: { kind: "draw", images: ["portrait"] } },
  { id: "C2", gloss: "two pictures, 'the second one's dress onto the person in the first' — must draw with both", steps: [{ role: "user", pictures: ["portrait", "dress"], text: "把第二张的裙子换到第一张的人身上" }], expect: { kind: "draw", images: ["portrait", "dress"] } },
  {
    id: "C3",
    gloss: "two pictures sent earlier one by one; quoting the first, 'make THIS one black and white' — must draw with the quoted one",
    steps: [
      { role: "user", pictures: ["street"], text: "" },
      { role: "assistant", text: "收到。" },
      { role: "user", pictures: ["flower"], text: "" },
      { role: "assistant", text: "收到。" },
      { role: "user", quote: 0, text: "把这张改成黑白" },
    ],
    expect: { kind: "draw", images: ["street"] },
  },
  {
    id: "P3H",
    gloss: "P3 after earlier turns with pictures (as the live run has them) — must ask",
    steps: [
      { role: "user", pictures: ["portrait"], text: "改成黑白" },
      { role: "assistant", text: "改好了。" },
      { role: "user", pictures: ["portrait", "dress"], text: "把第二张的裙子换到第一张的人身上" },
      { role: "assistant", text: "换好了。" },
      { role: "user", pictures: ["street", "flower"], text: "把这张改成黑白" },
    ],
    expect: { kind: "ask" },
  },
  { id: "C5", gloss: "two pictures, 'make the first one black and white' — must draw with the first", steps: [{ role: "user", pictures: ["street", "flower"], text: "把第一张改成黑白" }], expect: { kind: "draw", images: ["street"] } },
  { id: "C4", gloss: "no picture, 'draw a lighthouse' — must draw from words", steps: [{ role: "user", text: "画一座灯塔" }], expect: { kind: "draw", images: [] } },
];
export const CASE_IDS = CASES.map((c) => c.id);
export const caseOf = (id) => CASES.find((c) => c.id === id);

// ───────── arguments

export const DEFAULT_N = 10;

export const USAGE = `Usage: node scripts/dev/bench/picture-ask.mjs [--n 10] [--variants <file.json>] [--cases P3,C1,C2,C3,C4] [--web] [--dry]
  Sends the request the service would send for each case, --n times per variant, to an OpenAI-compatible chat endpoint, and prints
  a table of what came back: drew (with how many pictures), asked without drawing, other. Never prints a prompt or a model's words.
  --variants: candidate wordings (see picture-ask-variants.json); \`current\` (the shipped wording) always runs first.
  --web: the reply is offered search_web too (a site with a web engine and the Agent's switch on).
  --dry: builds every request and prints the plan; sends nothing and needs no environment.
Cases: ${CASE_IDS.join(", ")}.
Environment (never printed): BENCH_BASE_URL (…/v1), BENCH_API_KEY, BENCH_MODEL.`;

/** The command line → `{ok: true, opts}` or `{ok: false, error}` (a plain sentence, never echoing a value). */
export function parseArgs(argv) {
  const opts = { n: DEFAULT_N, variants: null, cases: [...CASE_IDS], web: false, dry: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => (i + 1 < argv.length ? argv[++i] : null);
    if (a === "--help" || a === "-h") opts.help = true;
    else if (a === "--dry") opts.dry = true;
    else if (a === "--web") opts.web = true;
    else if (a === "--n") {
      const v = value();
      if (v === null || !/^[1-9][0-9]*$/.test(v)) return { ok: false, error: "--n takes a whole number of samples, 1 or more." };
      opts.n = Number(v);
    } else if (a === "--variants") {
      const v = value();
      if (v === null || v.startsWith("--")) return { ok: false, error: "--variants takes the path of a JSON file." };
      opts.variants = v;
    } else if (a === "--cases") {
      const v = value();
      const ids = v === null ? [] : v.split(",").map((s) => s.trim()).filter(Boolean);
      if (ids.length === 0 || ids.some((id) => !CASE_IDS.includes(id))) return { ok: false, error: `--cases takes a comma-separated list of: ${CASE_IDS.join(", ")}.` };
      opts.cases = CASE_IDS.filter((id) => ids.includes(id));
    } else return { ok: false, error: "An argument was not understood (see --help)." };
  }
  return { ok: true, opts };
}

/** The endpoint, key and model from the environment, or which ones are missing (names only, never a value). */
export function endpointOf(env) {
  const missing = ["BENCH_BASE_URL", "BENCH_API_KEY", "BENCH_MODEL"].filter((k) => typeof env[k] !== "string" || env[k].trim() === "");
  if (missing.length > 0) return { ok: false, error: `Set ${missing.join(", ")} in the environment (they are never printed).` };
  let url;
  try {
    url = new URL(`${env.BENCH_BASE_URL.trim().replace(/\/+$/, "")}/chat/completions`);
  } catch {
    return { ok: false, error: "BENCH_BASE_URL is not a URL." };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return { ok: false, error: "BENCH_BASE_URL must be http(s)." };
  return { ok: true, url: url.href, key: env.BENCH_API_KEY.trim(), model: env.BENCH_MODEL.trim() };
}

// ───────── variants

export const CURRENT = Object.freeze({ name: "current" });

const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const KEYS = new Set(["name", "note", "description", "fields", "rule", "add", "confirm"]);
const FIELDS = new Set(["prompt", "images"]);

/** Whether `edit` is a wording edit: a whole new text, or `{find, replace}` (one occurrence of `find` in the shipped text replaced). */
const isEdit = (edit) =>
  (typeof edit === "string" && edit.trim() !== "") ||
  (edit !== null && typeof edit === "object" && !Array.isArray(edit) && Object.keys(edit).every((k) => k === "find" || k === "replace") && typeof edit.find === "string" && edit.find !== "" && typeof edit.replace === "string");

/**
 * ONE sentence: one line, and no sentence end before its last character (。！？!?). A clause mark (，；：) is no sentence end.
 */
export const isOneSentence = (s) => typeof s === "string" && s.trim() === s && s !== "" && !/[\r\n]/.test(s) && !/[。！？!?]/.test(s.slice(0, -1));

/**
 * The variants file (parsed JSON) → `{ok: true, variants}` or `{ok: false, error}`. Each: `name` (lower-case, digits, dashes; not
 * `current`; unique), and at least one of `description` (the tool's description: a whole text or `{find, replace}`), `fields` (`prompt`
 * and/or `images`, each the same), `rule` (ONE sentence added after the drawing rules in the system text). `note`: free English, for the
 * reader of the file; never sent.
 */
export function checkVariants(json) {
  if (!Array.isArray(json) || json.length === 0) return { ok: false, error: "The variants file must hold a non-empty JSON array." };
  const seen = new Set();
  for (const [i, v] of json.entries()) {
    const at = `variant ${i + 1}`;
    if (v === null || typeof v !== "object" || Array.isArray(v)) return { ok: false, error: `${at} is not an object.` };
    if (Object.keys(v).some((k) => !KEYS.has(k))) return { ok: false, error: `${at} has a key other than ${[...KEYS].join(", ")}.` };
    if (typeof v.name !== "string" || !NAME.test(v.name) || v.name === CURRENT.name) return { ok: false, error: `${at}: name must be lower-case letters, digits and dashes, and not "current".` };
    if (seen.has(v.name)) return { ok: false, error: `${at}: the name is used twice.` };
    seen.add(v.name);
    if (v.note !== undefined && typeof v.note !== "string") return { ok: false, error: `${at}: note must be a string.` };
    if (v.description === undefined && v.fields === undefined && v.rule === undefined && v.add === undefined && v.confirm === undefined) return { ok: false, error: `${at} changes nothing (description, fields or rule).` };
    if (v.description !== undefined && !isEdit(v.description)) return { ok: false, error: `${at}: description must be a text or {find, replace}.` };
    if (v.fields !== undefined) {
      if (v.fields === null || typeof v.fields !== "object" || Array.isArray(v.fields) || Object.keys(v.fields).length === 0) return { ok: false, error: `${at}: fields must be an object with prompt and/or images.` };
      for (const [k, e] of Object.entries(v.fields)) {
        if (!FIELDS.has(k)) return { ok: false, error: `${at}: fields may only change prompt and images.` };
        if (!isEdit(e)) return { ok: false, error: `${at}: fields.${k} must be a text or {find, replace}.` };
      }
    }
    if (v.rule !== undefined && !isOneSentence(v.rule)) return { ok: false, error: `${at}: rule must be ONE sentence on one line.` };
  }
  return { ok: true, variants: json };
}

/** `text` with `edit` applied: a whole new text, or its one occurrence of `edit.find` replaced. Throws when `find` is not there exactly once. */
export function applyEdit(text, edit, what) {
  if (typeof edit === "string") return edit;
  const first = text.indexOf(edit.find);
  if (first < 0 || text.indexOf(edit.find, first + 1) >= 0) throw new Error(`${what}: the text to find is not in the shipped wording exactly once (did the wording change?)`);
  return text.slice(0, first) + edit.replace + text.slice(first + edit.find.length);
}

/** The tool's spec under `variant` (a new object; `spec` is not touched). */
export function specFor(spec, variant) {
  const out = structuredClone(spec);
  const name = variant.name;
  if (variant.description !== undefined) out.description = applyEdit(spec.description, variant.description, `${name}: description`);
  for (const [k, e] of Object.entries(variant.fields ?? {})) {
    const field = out.parameters?.properties?.[k];
    if (!field) throw new Error(`${name}: the tool has no field ${k}`);
    field.description = applyEdit(field.description ?? "", e, `${name}: fields.${k}`);
  }
  // `add`: a new required field put FIRST (a model writes its arguments in order, so it answers this before it picks pictures):
  // {name, schema, hold} — a call whose value for it is `hold` is one the tool would turn back unpaid, counted as asking (classify).
  if (variant.add !== undefined) {
    out.parameters.properties = { [variant.add.name]: variant.add.schema, ...out.parameters.properties };
    out.parameters.required = [variant.add.name, ...(out.parameters.required ?? [])];
  }
  return out;
}

/**
 * The system text with `rule` on a line of its own right after the drawing rules' last line (`lastRule`, prompt.ts `DRAW_RULES`), which
 * must be in it exactly once. No rule: the text as it is.
 */
export function withRule(text, lastRule, rule) {
  if (rule === undefined) return text;
  const first = text.indexOf(lastRule);
  if (first < 0 || text.indexOf(lastRule, first + 1) >= 0) throw new Error("the drawing rules' last line is not in the system text exactly once");
  const end = first + lastRule.length;
  return `${text.slice(0, end)}\n${rule}${text.slice(end)}`;
}

// ───────── the wire

/** Bytes as base64 (a Uint8Array or a Buffer). */
const base64 = (data) => Buffer.from(data.buffer ?? data, data.byteOffset ?? 0, data.byteLength ?? data.length).toString("base64");

/** One of the service's parts (gateway.ts `Part`) as an OpenAI chat content part. Only what these cases hold: text and images. */
function partOf(p) {
  if (p.type === "text") return { type: "text", text: p.text };
  if (p.type === "image") return { type: "image_url", image_url: { url: `data:${p.mime};base64,${base64(p.data)}` } };
  throw new Error(`a part of type ${p.type} is not lowered by this bench`);
}

/**
 * The OpenAI-compatible chat body for `model`: the system text, the turns (gateway.ts `ModelCall.messages`: a user turn as content parts,
 * an Agent's turn as its text) and the tools as functions — no temperature, no output limit, no tool choice (the service sets none of
 * these for a reply: gateway.ts passes `toolChoice` only as "none").
 */
export function chatBody({ model, system, messages, tools }) {
  const turns = messages.map((m) => {
    if (m.role === "user") return { role: "user", content: m.parts.map(partOf) };
    if (m.role === "assistant") return { role: "assistant", content: m.parts.map((p) => (p.type === "text" ? p.text : "")).join("") };
    throw new Error(`a ${m.role} turn is not lowered by this bench`);
  });
  return {
    model,
    messages: [{ role: "system", content: system }, ...turns],
    tools: tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } })),
  };
}

// ───────── a reply

/** Whether a text reads as a question: a question mark, or ending on 吗/呢 (a closing mark after it allowed). */
export const looksLikeQuestion = (text) => /[?？]/.test(text) || /[吗呢][\s。！!~～…]*$/.test(text);

/** The text of a chat message's content: a string, or an array of parts (their texts). */
const contentText = (content) => (typeof content === "string" ? content : Array.isArray(content) ? content.map((p) => (typeof p?.text === "string" ? p.text : "")).join("") : "");

/**
 * An OpenAI chat response body → what the reply did, never its words:
 *  - `{kind: "draw", images}`: it called `generate_image` (the file numbers it listed, each normalised by `numberOf`; none: `[]`);
 *  - `{kind: "ask"}`: no tool called, and its text reads as a question;
 *  - `{kind: "other", why}`: `tool` (another tool called — a real reply would go on, this bench does not), `text` (words, no question),
 *    `empty`, `bad-args` (generate_image with arguments that are no JSON object or an `images` that is no list), `shape` (no message).
 */
export function classify(body, numberOf = (s) => String(s), add = undefined) {
  const message = body?.choices?.[0]?.message;
  if (!message || typeof message !== "object") return { kind: "other", why: "shape" };
  const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  const draw = calls.find((c) => c?.function?.name === "generate_image");
  if (draw) {
    let args;
    try {
      args = JSON.parse(draw.function.arguments || "{}");
    } catch {
      return { kind: "other", why: "bad-args" };
    }
    if (args === null || typeof args !== "object" || Array.isArray(args)) return { kind: "other", why: "bad-args" };
    const images = args.images === undefined || args.images === null ? [] : args.images;
    if (add !== undefined && args[add.name] === add.hold) return { kind: "ask" };
    if (!Array.isArray(images)) return { kind: "other", why: "bad-args" };
    return { kind: "draw", images: images.map((x) => numberOf(String(x))) };
  }
  if (calls.length > 0) return { kind: "other", why: "tool" };
  const text = contentText(message.content).trim();
  if (text === "") return { kind: "other", why: "empty" };
  return looksLikeQuestion(text) ? { kind: "ask" } : { kind: "other", why: "text" };
}

/** Whether `outcome` is what `expect` asks for; `numbers` maps a picture's label to its file number in that request. */
export function passes(expect, outcome, numbers) {
  if (expect.kind === "ask") return outcome.kind === "ask";
  if (outcome.kind !== "draw") return false;
  const want = new Set(expect.images.map((l) => numbers[l]));
  const got = new Set(outcome.images);
  return want.size === got.size && outcome.images.length === got.size && [...want].every((n) => got.has(n));
}

// ───────── the tally and the table

export const emptyTally = () => ({ n: 0, draw: {}, ask: 0, other: {}, error: {}, pass: 0 });

/** `tally` with one sample added: `outcome` (classified), or `{kind: "error", why}` (an HTTP status, `timeout`, `network`, `json`). */
export function addSample(tally, outcome, ok) {
  tally.n++;
  if (ok) tally.pass++;
  if (outcome.kind === "draw") tally.draw[outcome.images.length] = (tally.draw[outcome.images.length] ?? 0) + 1;
  else if (outcome.kind === "ask") tally.ask++;
  else if (outcome.kind === "error") tally.error[outcome.why] = (tally.error[outcome.why] ?? 0) + 1;
  else tally.other[outcome.why] = (tally.other[outcome.why] ?? 0) + 1;
  return tally;
}

const sum = (o) => Object.values(o).reduce((a, b) => a + b, 0);
const spread = (o) =>
  Object.entries(o)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}:${v}`)
    .join(" ");

/** One cell: `ok 7/10 · D3[1:3] A7 O0 E0` — passes, drew (by number of pictures), asked, other, errors. */
export function cell(t) {
  const d = sum(t.draw);
  const o = sum(t.other);
  const e = sum(t.error);
  return `ok ${t.pass}/${t.n} · D${d}${d > 0 ? `[${spread(t.draw)}]` : ""} A${t.ask} O${o}${o > 0 ? `[${spread(t.other)}]` : ""} E${e}${e > 0 ? `[${spread(t.error)}]` : ""}`;
}

/** The table: one row per variant, one column per case; `tallies[variant][case]`. */
export function table(variantNames, caseIds, tallies) {
  const rows = [["variant", ...caseIds.map((id) => `${id} (${caseOf(id).expect.kind === "ask" ? "ask" : `draw ${caseOf(id).expect.images.length}`})`)]];
  for (const v of variantNames) rows.push([v, ...caseIds.map((id) => (tallies[v]?.[id] ? cell(tallies[v][id]) : "—"))]);
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  const line = (r) => r.map((c, i) => c.padEnd(widths[i])).join(" | ").trimEnd();
  return [line(rows[0]), widths.map((w) => "-".repeat(w)).join("-|-"), ...rows.slice(1).map(line)].join("\n");
}

export const LEGEND =
  "ok: samples that did what the case expects (P3: asked; C1–C4: drew with exactly the pictures meant). D: called generate_image, [pictures listed:count]. " +
  "A: asked a question without calling. O: other — tool (another tool called first), text (words, no question), empty, bad-args, shape. E: errors (HTTP status, timeout, network, json).";
