// Where the service's SQL looks INSIDE what people wrote, as against only fetching or storing it. From app/service:
//   node ../../scripts/spikes/sealed/inventory.mjs [--list]
// Reads every string and template of src/ with a parser (comments never count). Two passes:
//  1. messages.body: every jsonb operator on a `body`, by the key it asks for. A key is either structure (ids, flags, sequence numbers:
//     it can stay plain) or words.
//  2. the other columns: the statements that name the table and use the column inside an expression (comparison, function, ilike,
//     regular expression, order by, concatenation), against those that only select, insert or set it.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { createRequire, stripTypeScriptTypes } from "node:module";
import path from "node:path";

// (TypeScript 7 has no parser to call: Node takes the types out in place, which keeps every line, and acorn reads what is left.)
const acorn = createRequire(path.join(process.cwd(), "../web/package.json"))("acorn");
const list = process.argv.includes("--list");

function files(dir) {
  return readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
  });
}

/** Every string of a file with its line: a template with each `${…}` kept as its source text, so a spliced column is still seen. */
function strings(file) {
  // `constructor(readonly x: …)` is code, not a type, and cannot be taken out: the word alone is blanked first.
  const typed = readFileSync(file, "utf8").replace(/\b(readonly|public|private|protected)(?= )/g, (w) => " ".repeat(w.length));
  const source = stripTypeScriptTypes(typed, { mode: "strip" });
  const out = [];
  const visit = (node, inside) => {
    if (!node || typeof node.type !== "string") return;
    if (node.type === "ImportDeclaration") return;
    if (node.type === "Literal" && typeof node.value === "string" && !inside) out.push({ text: node.value, line: node.loc.start.line });
    if (node.type === "TemplateLiteral") {
      if (!inside) out.push({ text: source.slice(node.start, node.end), line: node.loc.start.line });
      inside = true;
    }
    for (const v of Object.values(node)) {
      if (Array.isArray(v)) for (const c of v) visit(c, inside);
      else if (v && typeof v === "object") visit(v, inside);
    }
  };
  visit(acorn.parse(source, { ecmaVersion: "latest", sourceType: "module", locations: true }), false);
  return out.map((s) => ({ ...s, text: s.text.replace(/--[^\n]*/g, " ") }));
}

const all = files("src").flatMap((f) => strings(f).map((s) => ({ ...s, file: f.replaceAll("\\", "/") })));

// --- 1. messages.body ---------------------------------------------------------------------------------------------------------
const WORDS = new Set(["text", "reasoning", "card", "lines", "sentence", "title", "attachment", "attachments", "queries", "found", "cites", "lookups", "description", "question", "options", "toolCalls", "material", "webSources", "pictureNote"]);
const byKey = new Map();
let bodyPlaces = 0;
const bodyFiles = new Set();
for (const s of all) {
  for (const m of s.text.matchAll(/\bbody\s*(->>?|\?\|?&?|@>|#>>?|-(?!-)|\|\|)\s*(?:\(?\s*'([^']*)'|array\[([^\]]*)\])?/g)) {
    if (!/\b(select|update|insert|delete|from|where|and|or|case|coalesce|exists|not|jsonb|is|set|when)\b/i.test(s.text) && !/\$\{/.test(s.text)) continue;
    const key = m[2] ?? m[3] ?? `(${m[1]})`;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(`${s.file}:${s.line + s.text.slice(0, m.index).split("\n").length - 1} ${m[1]}`);
    bodyPlaces++;
    bodyFiles.add(s.file);
  }
}
console.log(`messages.body / whispers.body: ${bodyPlaces} operators in ${bodyFiles.size} files`);
for (const [key, at] of [...byKey].sort((a, b) => b[1].length - a[1].length)) {
  console.log(`  ${WORDS.has(key) ? "WORDS" : "     "} ${String(at.length).padStart(3)} in ${new Set(at.map((a) => a.split(":")[0])).size} files  ${key}`);
  if (list) for (const a of at) console.log(`            ${a}`);
}

// --- 2. every other column --------------------------------------------------------------------------------------------------------
const COLUMNS = {
  whispers: ["body"], agent_notes: ["text"], owner_notes: ["text"], agent_hearsay: ["text", "speaker_name"], agent_manners: ["text"],
  conversation_summaries: ["text", "items"], lesson_digests: ["text"], agents: ["persona", "intro", "field", "owner_appellation"],
  persona_proposals: ["persona", "intro", "field", "about", "appellation", "kept_appellation", "not_kept"], agent_appellations: ["appellation"],
  contact_remarks: ["remark"], errands: ["opening_text", "owner_name", "target_name", "initiator_name", "target_owner_name"], errand_reports: ["text"],
  errand_extensions: ["held_text", "held_cited"], agent_timers: ["what", "said"], memory_changes: ["ops"], message_cards: ["search_text"],
  agent_first_looks: ["points"], agent_looks: ["description"], agent_runs: ["shown_notes", "fetched", "diagnostics", "timed", "group_cause", "attachment_coverage", "error"],
  agent_groups: ["causes"], agent_reports: ["note"], look_reports: ["note"], attachments: ["name", "preview", "made"], external_waiting_notices: ["text"],
  external_desk_jobs: ["command"], image_generations: ["subject"], conversations: ["title"], mail_outbox: ["subject", "body", "html"], providers: ["name"],
  principals: ["display_name"],
};
/** The places of `table`'s own `column` in a statement: by the table's name or alias there, or bare; never a cast (`::text`) or an alias given (`as text`). */
function occurrences(text, table, column) {
  const names = new Set(["excluded", table, ...[...text.matchAll(new RegExp(`\\b${table}\\s+(?:as\\s+)?([a-z]\\w*)`, "g"))].map((m) => m[1])]);
  return [...text.matchAll(new RegExp(`(?<![\\w'":.}])(?:(\\w+|\\$\\{\\w+\\})\\.)?"?${column}"?(?![\\w'"\\[])`, "g"))].filter(
    (m) => (m[1] === undefined ? !/\bas\s+$/i.test(text.slice(Math.max(0, m.index - 6), m.index)) : m[1].startsWith("$") || names.has(m[1])),
  );
}
const fetched = (text, table, column) => {
  // An occurrence is "inside" when an operator or a function touches it; a bare name in a select list, an insert's column list or
  // the left side of `set x = $n` only moves the value.
  let inside = 0;
  let moved = 0;
  for (const m of occurrences(text, table, column)) {
    const before = text.slice(Math.max(0, m.index - 40), m.index);
    const after = text.slice(m.index + m[0].length, m.index + m[0].length + 40);
    if (/\b(as|insert into \w+ \([^)]*)\s*$/i.test(before)) continue;
    const touched = /^\s*(->|\?|@>|#>|~|!~|<>|\|\||::|i?like\b|is\s+(not\s+)?(null|distinct)|in\s*\()/i.test(after)
      || (/^\s*=(?!>)/.test(after) && !/(\bset|,)\s*$/i.test(before))
      || /\b(length|char_length|octet_length|btrim|lower|upper|left|right|substr|substring|md5|digest|coalesce|jsonb_\w+|nullif|array_agg|string_agg|concat_ws|greatest|jsonb_array_elements|replace|regexp_\w+|starts_with|position|encode|sha256|convert_to)\s*\(\s*$/i.test(before)
      || /(=|<>|\|\||i?like|distinct from)\s*$/i.test(before) || /\border by\s*$/i.test(before);
    if (touched) inside++;
    else moved++;
  }
  return { inside, moved };
};
console.log("\ntable.column: statements that name both | places inside an expression | places that only move the value | files with an inside place");
for (const [table, columns] of Object.entries(COLUMNS)) {
  for (const column of columns) {
    let statements = 0, inside = 0, moved = 0;
    const at = [];
    for (const s of all) {
      if (!new RegExp(`\\b${table}\\b`).test(s.text) || !/\b(select|update|insert|delete|join)\b/i.test(s.text)) continue;
      const f = fetched(s.text, table, column);
      if (f.inside + f.moved === 0) continue;
      statements++;
      inside += f.inside;
      moved += f.moved;
      if (f.inside) at.push(`${s.file}:${s.line}`);
    }
    console.log(`  ${`${table}.${column}`.padEnd(38)} ${String(statements).padStart(3)} | ${String(inside).padStart(3)} | ${String(moved).padStart(3)} | ${new Set(at.map((a) => a.split(":")[0])).size}`);
    if (list) for (const a of at) console.log(`            ${a}`);
  }
}

// --- 3. how much code each way changes --------------------------------------------------------------------------------------------
// A changes every statement that carries words in or out (it must carry the sealed value and be followed by an opening, or preceded by a
// sealing). B changes those that write words or whose index or constraint read them; its reads are hidden behind a view that opens.
const SQL = /\b(select|update|insert into|delete from)\b/i;
const PLAIN = new Set(["agent_runs.fetched", "agent_runs.diagnostics", "agent_first_looks.points", "principals.display_name", "errands.owner_name", "errands.target_name", "errands.initiator_name", "errands.target_owner_name", "agent_hearsay.speaker_name", "providers.name", "agent_runs.shown_notes", "agent_runs.group_cause", "agent_runs.attachment_coverage", "agent_runs.error", "agent_groups.causes"]);
const carries = new Map(); // "file:line" -> {write, message}
for (const x of all) {
  const at = `${x.file}:${x.line}`;
  const words = [...x.text.matchAll(/\bbody\s*(?:->>?|\?)\s*\(?\s*'([^']*)'/g)].some((m) => WORDS.has(m[1]));
  const whole = SQL.test(x.text) && /\b(messages|whispers)\b/.test(x.text) && /\bbody\b(?!\s*(->|\?|@>|#|-\s*'))/.test(x.text);
  const message = words || whole || (SQL.test(x.text) && /MESSAGE_COLUMNS|attachmentsSql/.test(x.text));
  let other = false;
  if (SQL.test(x.text)) for (const [table, columns] of Object.entries(COLUMNS)) {
    if (!new RegExp(`\\b${table}\\b`).test(x.text)) continue;
    for (const column of columns) if (!PLAIN.has(`${table}.${column}`) && occurrences(x.text, table, column).length > 0) other = true;
  }
  if (message || other) carries.set(at, { message, write: /\b(insert into|update)\b/i.test(x.text) });
}
const tell = (label, l) => console.log(`  ${label.padEnd(58)} ${String(l.length).padStart(4)} statements in ${new Set(l.map(([at]) => at.split(":")[0])).size} files`);
console.log("\nstatements that carry words in or out of the database");
tell("messages and whispers", [...carries].filter(([, v]) => v.message));
tell("everything else that is to be sealed", [...carries].filter(([, v]) => !v.message));
tell("together", [...carries]);
tell("of them writing", [...carries].filter(([, v]) => v.write));
