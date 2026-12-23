import { bodyIsOpen, READABLE_KEYS } from "../../src/words/lock.ts";
import { JSON_WORDS, LOCKED_COLUMNS } from "../../src/words/plan.ts";
import { behindBracket, hasWords, isSign, isWord, tokensOf, type Token } from "../../src/words/statement.ts";

/**
 * Finds, in a statement or a part of one, what no statement can do any more with words that are locked: cut, measure, compare, search, sort
 * or group them, or put open words beside them (docs/design/2026-12-23-sealed-at-rest.md, "What moves out of SQL"). It goes by names: a
 * column of a locked name, of a table that is named in the text or, in a part of a statement, of no table it knows; the names such a value
 * is given with `as`; and in JSON the keys behind it, for those that stay readable. What it cannot tell is on the test's list.
 */
export interface Use {
  /** What stands there, as written, and what is done to it. */
  what: string;
  how: string;
}

const lockedColumns = new Map<string, Set<string>>();
for (const place of LOCKED_COLUMNS) {
  const [table, column] = place.split(".") as [string, string];
  lockedColumns.set(column, (lockedColumns.get(column) ?? new Set()).add(table));
}
const readable: ReadonlySet<string> = new Set(READABLE_KEYS);

/**
 * Calls that look into a text or a JSON value for its words. (`jsonb_typeof`, `jsonb_array_length` and `coalesce` ask its shape;
 * `string_agg`, `concat_ws` and `||` put texts beside each other, which the door opens each by itself. In what is stored, nothing open may
 * stand beside a locked one: the door refuses the statement's own words there, and a column that is not locked is found here.)
 */
const LOOKS_IN = new Set(
  "left right substr substring char_length character_length length octet_length position strpos lower upper initcap md5 sha256 digest hashtext hashtextextended trim btrim ltrim rtrim split_part starts_with regexp_replace regexp_match regexp_matches regexp_like regexp_count regexp_split_to_array regexp_split_to_table regexp_substr replace translate overlay reverse lpad rpad format string_to_array similarity word_similarity to_tsvector min max mode normalize unaccent ascii encode decode".split(" "),
);
const COMPARES = ["=", "<>", "!=", "<", ">", "<=", ">=", "~", "~*", "!~", "!~*", "~~", "~~*", "!~~", "!~~*", "%", "@>", "<@"];
const COMPARING_WORDS = ["like", "ilike", "similar", "in", "between", "collate"];
/** A cast to one of these says that there are no words. */
const NO_WORDS = ["int", "integer", "bigint", "smallint", "numeric", "boolean", "bool", "uuid", "timestamptz", "date", "real", "float8"];
const KEYWORDS = new Set("select from where and or not as on in is null case when then else end join left right inner outer full cross lateral order by group having limit offset union all except intersect distinct exists any some with recursive returning values set into update insert delete using for of over partition asc desc nulls first last like ilike between true false default conflict do nothing key share skip locked interval array filter within materialized only".split(" "));

export function usesOf(sql: string): Use[] {
  const ts = tokensOf(sql);
  const found: Use[] = [];
  // Which table each name stands for.
  const tables = new Map<string, string>();
  const named = (i: number): string | null => (ts[i]?.kind === "word" && !KEYWORDS.has(ts[i]!.text) ? ts[i]!.text : null);
  ts.forEach((t, i) => {
    if (!isWord(t, "from", "join", "into", "update", "using") && !(isSign(t, ",") && ts[i + 1]?.kind === "word")) return;
    const table = named(i + 1);
    if (table === null || isSign(ts[i + 2], ".", "(") || (isSign(t, ",") && named(i + 2) === null && !isWord(ts[i + 2], "as"))) return;
    const alias = named(isWord(ts[i + 2], "as") ? i + 3 : i + 2);
    tables.set(alias ?? table, table);
    if (!isSign(t, ",")) tables.set(table, table);
  });
  const known = new Set(tables.values());
  const whole = known.size > 0 && ts.some((t) => isWord(t, "select", "update", "insert", "delete"));

  /** The names given to a locked value inside this statement, and whether each is JSON. */
  const given = new Map<string, boolean>();
  const place = (i: number): { json: boolean; from: number } | null => {
    const t = ts[i]!;
    if (t.kind !== "word" || isSign(ts[i + 1], ".", "(") || isWord(ts[i - 1], "as") || isSign(ts[i - 1], "::")) return null;
    const owner = isSign(ts[i - 1], ".") ? (ts[i - 2]?.text ?? "") : null;
    const from = owner === null ? i : i - 2;
    const columns = lockedColumns.get(t.text);
    if (columns) {
      const table = owner === null ? null : (tables.get(owner) ?? null);
      const candidates = table !== null && (known.has(table) || lockedColumns.has(table)) && !isDerived(table) ? (columns.has(table) ? [table] : []) : owner === null && whole ? [...columns].filter((c) => known.has(c)) : [...columns];
      if (candidates.length > 0) return { json: candidates.some((c) => JSON_WORDS.has(`${c}.${t.text}`)), from };
    }
    if (given.has(t.text)) return { json: given.get(t.text)!, from };
    return null;
  };
  // (A name that is no table of the service's: a `with`, a subquery, a list.)
  const isDerived = (table: string): boolean => table === "x_" || ts.some((t, i) => t.text === table && isWord(ts[i + 1], "as") && isSign(ts[i + 2], "("));

  for (let round = 0; round < 3; round++) {
    const before = given.size;
    for (let i = 0; i < ts.length; i++) {
      const at = place(i);
      if (!at) continue;
      const value = valueAt(ts, i, at.json);
      if (value.readable) continue;
      const alias = isWord(ts[value.to], "as") ? ts[value.to + 1]?.text : undefined;
      if (alias && !lockedColumns.has(alias) && !given.has(alias)) given.set(alias, value.json);
    }
    if (given.size === before) break;
  }

  for (let i = 0; i < ts.length; i++) {
    const at = place(i);
    if (!at) continue;
    const value = valueAt(ts, i, at.json);
    if (value.readable) continue;
    for (const how of done(ts, at.from, value, (j) => place(j) !== null)) found.push({ what: ts.slice(at.from, value.to).map((t) => (t.kind === "text" ? `'${t.text}'` : t.text)).join(""), how });
  }
  return found;
}

interface Value {
  /** The place behind it. */
  to: number;
  json: boolean;
  /** It leads to a key that stays readable, or is cast to what no words are. */
  readable: boolean;
}

/** The value that begins with the column at `i`: with the keys behind it, and its casts. */
function valueAt(ts: readonly Token[], i: number, isJson: boolean): Value {
  let to = i + 1;
  let json = isJson;
  let readableKey = false;
  for (;;) {
    if (json && isSign(ts[to], "->", "->>", "#>", "#>>")) {
      const key = ts[to + 1];
      const last = key?.kind === "text" ? key.text.replace(/[{}]/g, "").split(",").at(-1)! : "";
      readableKey = key?.kind === "text" && readable.has(last);
      json = !isSign(ts[to], "->>", "#>>");
      to += 2;
    } else if (isSign(ts[to], "::")) {
      if (isWord(ts[to + 1], ...NO_WORDS)) return { to: to + 2, json: false, readable: true };
      if (isWord(ts[to + 1], "text")) json = false;
      to += 2;
      while (isSign(ts[to], "[", "]")) to += 1;
    } else if (json && isSign(ts[to], "-") && ts[to + 1]?.kind === "text") to += 2;
    else break;
  }
  return { to, json, readable: readableKey };
}

/** What is done to the value in [from, value.to) that it no longer bears. */
function* done(ts: readonly Token[], from: number, value: Value, locked: (i: number) => boolean): Generator<string> {
  let [a, b] = [from, value.to];
  const stores = isStored(ts, from);
  // (A parameter there is locked by the door, with its cast; a constant without words is nobody's.)
  const lockedToo = (i: number): boolean => ts[i]?.kind === "param" || isSign(ts[i - 1], "::") || (ts[i]?.kind === "text" && !hasWords(ts[i])) || locked(i) || (isSign(ts[i + 1], ".") && locked(i + 2));
  // Outwards, bracket by bracket.
  for (let level = 0; level < 12; level++) {
    const [before, behind, next] = [ts[a - 1], ts[b], ts[b + 1]];
    if (behind?.kind === "sign" && COMPARES.includes(behind.text) && !noWords(next) && !assigns(ts, b)) yield behind.text;
    if (before?.kind === "sign" && COMPARES.includes(before.text) && !noWords(ts[a - 2]) && !assigns(ts, a - 1)) yield before.text;
    if (stores && isSign(behind, "||") && !lockedToo(b + 1)) yield "||";
    if (stores && isSign(before, "||") && !lockedToo(a - 2)) yield "||";
    if (isWord(behind, ...COMPARING_WORDS) || (isWord(behind, "not") && isWord(next, ...COMPARING_WORDS))) yield behind!.text;
    const distinct = b + (isWord(next, "not") ? 2 : 1);
    if (isWord(behind, "is") && isWord(ts[distinct], "distinct") && !noWords(ts[distinct + 2])) yield "is distinct from";
    if (isWord(before, "from") && isWord(ts[a - 2], "distinct") && !isWord(ts[a - 3], "select")) yield "is distinct from";
    if (isWord(before, "distinct")) yield "distinct";
    // The clause it stands in, at this depth.
    let open = a - 1;
    let clause: string | null = null;
    let selected = false;
    for (let depth = 0; open >= 0; open--) {
      if (isSign(ts[open], ")")) depth += 1;
      else if (isSign(ts[open], "(") && depth-- === 0) break;
      else if (depth === 0 && clause === null && isWord(ts[open], "by") && isWord(ts[open - 1], "order", "group", "partition")) clause = `${ts[open - 1]!.text} by`;
      else if (depth === 0 && clause === null && isWord(ts[open], "select")) [clause, selected] = [isWord(ts[open + 1], "distinct") ? "select distinct" : "", true];
      else if (depth === 0 && clause === null && isWord(ts[open], "where", "from", "having", "set", "limit", "values", "on", "returning")) clause = "";
    }
    if (clause) yield clause;
    if (selected && foldsRows(ts, open + 1)) yield "union";
    if (open < 0) return;
    const call = ts[open - 1];
    // A subquery: what it gives is what stands in its place. One that is only asked whether it is there gives nothing.
    if (isWord(ts[open + 1], "select", "with")) {
      if (isWord(call, "exists", "from", "join", "lateral", "as", "in") || isSign(call, ",") || !inSelectList(ts, open + 1, a)) return;
    } else if (call?.kind === "word" && LOOKS_IN.has(call.text) && !(call.text === "left" && isWord(ts[open - 2], "join"))) {
      // (Whether anything is left of it when white space is taken off: a text of nothing else is never locked, lock.ts `seal`.)
      if (!["trim", "btrim"].includes(call.text) || !asksForWords(ts, open - 1)) yield `${call.text}()`;
      return;
    } else if (call?.kind === "word" && !["coalesce", "nullif", "then", "else", "when", "and", "or", "not", "where", "select", "on", "by"].includes(call.text)) return;
    b = behindBracket(ts, open);
    a = call?.kind === "word" && ["coalesce", "nullif"].includes(call.text) ? open - 1 : open;
    while (isSign(ts[b], "::")) {
      if (isWord(ts[b + 1], ...NO_WORDS)) return;
      b += 2;
    }
    // `(body -> 'attachment') ->> 'id'`
    if (value.json || isSign(ts[b], "->", "->>")) {
      const last = isSign(ts[b], "->", "->>") ? ts[b + 1] : undefined;
      if (last?.kind === "text" && readable.has(last.text)) return;
      if (last) b += 2;
    }
  }
}

/** Whether the selects from `start` on, to the end of their bracket, are put together by which rows are equal: a `union` and its like, without `all`. */
function foldsRows(ts: readonly Token[], start: number): boolean {
  for (let i = start, depth = 0; i < ts.length; i++) {
    if (isSign(ts[i], "(")) depth += 1;
    else if (isSign(ts[i], ")") && depth-- === 0) return false;
    else if (depth === 0 && isWord(ts[i], "union", "except", "intersect") && !isWord(ts[i + 1], "all")) return true;
  }
  return false;
}

/** A constant without words: empty, a flag, or JSON whose strings all stand under keys that stay readable. */
function noWords(t: Token | undefined): boolean {
  if (t?.kind !== "text") return false;
  if (t.text === "") return true;
  try {
    return !bodyIsOpen(JSON.parse(t.text));
  } catch {
    return false;
  }
}

/** Whether what the call at `i` gives is only asked for being there: `btrim(…) <> ''`, `nullif(btrim(…), '') is null`, `length(trim(…)) > 0`. */
function asksForWords(ts: readonly Token[], i: number): boolean {
  let end = behindBracket(ts, i + 1);
  if (isSign(ts[end], ",") && noWords(ts[end + 1]) && isSign(ts[end + 2], ")")) end += 3;
  if (isWord(ts[i - 2], "nullif") && isWord(ts[end], "is")) return true;
  if (isSign(ts[end], "<>", "=") && ts[end + 1]?.kind === "text" && ts[end + 1]!.text === "") return true;
  return isWord(ts[i - 2], "length", "char_length") && isSign(ts[end], ")") && isSign(ts[end + 1], ">") && ts[end + 2]?.text === "0";
}

/** Whether what stands at `i` is on its way into a column: behind a `=` of a `set`. */
function isStored(ts: readonly Token[], i: number): boolean {
  for (let j = i, depth = 0; j >= 0; j--) {
    if (isSign(ts[j], ")")) depth += 1;
    else if (isSign(ts[j], "(")) depth -= 1;
    else if (depth <= 0 && isWord(ts[j], "set")) return true;
    else if (depth <= 0 && isWord(ts[j], "where", "select", "returning", "from")) return false;
  }
  return false;
}

/** Whether the `=` at `i` gives a column its value: in the `set` of an update. */
function assigns(ts: readonly Token[], i: number): boolean {
  if (!isSign(ts[i], "=") || !(isWord(ts[i - 2], "set") || isSign(ts[i - 2], ","))) return false;
  for (let j = i - 1, depth = 0; j >= 0; j--) {
    if (isSign(ts[j], ")")) depth += 1;
    else if (isSign(ts[j], "(") && depth-- === 0) return false;
    else if (depth === 0 && isWord(ts[j], "set")) return true;
    else if (depth === 0 && isWord(ts[j], "where", "select", "from", "by", "returning", "having")) return false;
  }
  return false;
}

function inSelectList(ts: readonly Token[], select: number, at: number): boolean {
  for (let i = select + 1, depth = 0; i < at; i++) {
    if (isSign(ts[i], "(")) depth += 1;
    else if (isSign(ts[i], ")")) depth -= 1;
    else if (depth === 0 && isWord(ts[i], "from")) return false;
  }
  return true;
}
