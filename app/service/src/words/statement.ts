import { bodyIsOpen, isReadableKey } from "./lock.ts";
import { isLockedColumn, JSON_WORDS, LOCKED_COLUMNS, lockedIn } from "./plan.ts";

/**
 * What a statement writes into a locked column (docs/design/2026-12-23-sealed-at-rest.md): read from its own text, by the door (door.ts),
 * which then locks those parameters. So nobody who writes a statement has to think of the lock, today or next year, and there is one place
 * that locks. The statements are the service's own, never anybody's words, and each is read once.
 *
 * It reads as much of SQL as says where a parameter goes: `insert into … (columns) values/select … on conflict … do update set …` and
 * `update … set …`, wherever they stand. A token that is cut is lost for good, and one that is not made is a word that lies open, so it is
 * strict: around a parameter that is stored may stand what is written in `Reading.value` and nothing else, and any other statement that
 * writes a locked column is refused, with the reason. The first run of it says so, and tests/words-statements.test.ts reads every statement
 * of the source.
 */

export interface Token {
  /** (`name`: one written in quotes, which is never a word of SQL's.) */
  kind: "word" | "name" | "param" | "text" | "number" | "sign";
  /** A word in small letters, a parameter's number, what stands in a text or a quoted name, a sign as it is. */
  text: string;
}

const part =
  /\s+|--[^\n]*|\/\*[\s\S]*?\*\/|(?<escaped>[eE]'(?:[^'\\]|\\[\s\S]|'')*')|(?<text>'(?:[^']|'')*')|(?<name>"(?:[^"]|"")*")|\$(?<param>\d+)|(?<dollar>\$\w*\$)|(?<word>[A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*)|(?<number>\d+(?:\.\d+)?)|(?<sign>::|[-+*/<>=~!@#%^&|?]+|[\s\S])/y;

/** A statement as its words, signs, texts and parameters; comments and white space gone. */
export function tokensOf(sql: string): Token[] {
  const out: Token[] = [];
  part.lastIndex = 0;
  for (let m = part.exec(sql); m; m = part.exec(sql)) {
    const g = m.groups!;
    if (g.word !== undefined) out.push({ kind: "word", text: g.word.toLowerCase() });
    else if (g.param !== undefined) out.push({ kind: "param", text: g.param });
    else if (g.text !== undefined) out.push({ kind: "text", text: g.text.slice(1, -1).replaceAll("''", "'") });
    else if (g.escaped !== undefined) out.push({ kind: "text", text: g.escaped.slice(2, -1) });
    else if (g.name !== undefined) out.push({ kind: "name", text: g.name.slice(1, -1) });
    else if (g.number !== undefined) out.push({ kind: "number", text: g.number });
    else if (g.sign !== undefined) out.push({ kind: "sign", text: g.sign });
    else if (g.dollar !== undefined) {
      const end = sql.indexOf(g.dollar, part.lastIndex);
      const to = end === -1 ? sql.length : end;
      out.push({ kind: "text", text: sql.slice(part.lastIndex, to) });
      part.lastIndex = Math.min(sql.length, to + g.dollar.length);
    }
  }
  return out;
}

export const isSign = (t: Token | undefined, ...signs: string[]): boolean => t?.kind === "sign" && signs.includes(t.text);
export const isWord = (t: Token | undefined, ...words: string[]): boolean => t?.kind === "word" && words.includes(t.text);
const isEmptyText = (t: Token | undefined): boolean => t?.kind === "text" && t.text === "";
/** A constant with words in it: a text of more than white space, that is not JSON of nothing but shape, flags and ids. */
export function hasWords(t: Token | undefined): boolean {
  if (t?.kind !== "text" || !/\S/.test(t.text.replace(/\\[nrt]/g, " "))) return false;
  try {
    return bodyIsOpen(JSON.parse(t.text));
  } catch {
    return true;
  }
}
/** The place behind the bracket that closes the one at `open`. */
export function behindBracket(ts: readonly Token[], open: number): number {
  let depth = 0;
  for (let i = open; i < ts.length; i++) {
    if (isSign(ts[i], "(")) depth += 1;
    else if (isSign(ts[i], ")") && --depth === 0) return i + 1;
  }
  return ts.length;
}

/** What a parameter carries: words, or JSON with words in it. */
export type Carries = "text" | "json";

interface GoingIn {
  params: ReadonlyMap<number, Carries>;
  own: ReadonlySet<string>;
  other: ReadonlySet<string>;
}
const NOTHING: GoingIn = { params: new Map(), own: new Set(), other: new Set() };
const read = new Map<string, GoingIn>();
/** (The service has some thousands of statements; one that would be put together anew each time must not fill the memory.) */
const REMEMBERED = 10_000;

function goingIn(sql: string): GoingIn {
  if (!/\b((insert|merge)\s+into|update)\b/i.test(sql)) return NOTHING;
  let found = read.get(sql);
  if (!found) {
    const { params, own, other } = new Reading(tokensOf(sql));
    found = { params, own, other };
    if (read.size >= REMEMBERED) read.clear();
    read.set(sql, found);
  }
  return found;
}

/** The parameters of `sql` that go into a locked column, by number, and what each carries. */
export const wordsGoingIn = (sql: string): ReadonlyMap<number, Carries> => goingIn(sql).params;

/**
 * The locked columns, as `table.column`, that `sql` gives words which stand in the statement itself. They are nobody's, but they would lie
 * there open, so no statement of the service's has any (tests/words-statements.test.ts).
 */
export const ownWordsIn = (sql: string): ReadonlySet<string> => goingIn(sql).own;

/**
 * The locked columns that `sql` gives something the door knows nothing of: neither a parameter nor a constant nor a locked column, but what
 * some call makes, or a column that is not locked. It may be words, and nobody would lock them; no statement of the service's has any.
 */
export const unknownIn = (sql: string): ReadonlySet<string> => goingIn(sql).other;

const refused = (why: string): Error => new Error(`a statement writes locked words in a way the door cannot follow (src/words/statement.ts): ${why}`);

/** Where a list of values or of assignments ends, at its own depth. */
const ENDS = ["from", "where", "returning", "on", "union", "except", "intersect", "group", "order", "limit", "for"];
/** Behind one of these stands a key or a path of JSON, never words. */
const BEFORE_A_KEY = ["->", "->>", "#>", "#>>", "-", "#-", "?"];
/** The casts that leave words as they are. */
const WHOLE: Readonly<Record<string, Carries>> = { text: "text", json: "json", jsonb: "json" };
/** A cast to one of these says that a parameter holds no words. */
const NO_WORDS = ["uuid", "int", "integer", "bigint", "smallint", "numeric", "boolean", "bool", "timestamptz", "date", "interval"];
const lockedNames: ReadonlySet<string> = new Set(LOCKED_COLUMNS.map((place) => place.split(".")[1]!));

/** A value on its way into a locked column. */
interface Goal {
  /** The column, as `table.column`. */
  place: string;
  /** The names in this statement's `from` that stand for something it makes of its parameters (`madeAt`). */
  made: ReadonlySet<string>;
  /** It stands in a subquery, which may give a column and no parameter. */
  inner: boolean;
}

class Reading {
  readonly params = new Map<number, Carries>();
  readonly own = new Set<string>();
  readonly other = new Set<string>();
  /** The places where those parameters are stored. */
  private readonly stored = new Set<number>();
  /** The names of a `with` that gives what may be a parameter's words. */
  private readonly madeBefore = new Set<string>();

  private readonly ts: readonly Token[];

  constructor(ts: readonly Token[]) {
    this.ts = ts;
    this.readWith();
    for (let i = 0; i < ts.length; i++) {
      if (isWord(ts[i], "insert") && isWord(ts[i + 1], "into")) this.insert(i + 2);
      else if (isWord(ts[i], "merge") && isWord(ts[i + 1], "into") && lockedIn(this.name(i + 2).name)) throw refused("a merge");
      // (`for update` and `for no key update` are locks; `on conflict … do update` is read with its insert.)
      else if (isWord(ts[i], "update") && !isWord(ts[i - 1], "for", "key", "do")) this.update(isWord(ts[i + 1], "only") ? i + 2 : i + 1);
    }
    if (this.params.size > 0) this.usedForNothingElse();
  }

  /** The name at `i`, without its schema or its table, and the place behind it. */
  private name(i: number): { name: string; next: number } {
    if (isSign(this.ts[i + 1], ".")) return this.name(i + 2);
    return { name: this.ts[i]?.text ?? "", next: i + 1 };
  }

  private insert(at: number): void {
    const { name: table, next } = this.name(at);
    if (!lockedIn(table)) return;
    let i = isWord(this.ts[next], "as") ? next + 2 : next;
    if (!isSign(this.ts[i], "(")) throw refused(`insert into ${table} without its columns`);
    const columns = this.split(i + 1, behindBracket(this.ts, i) - 1).map(([a]) => this.ts[a]!.text);
    i = behindBracket(this.ts, i);
    if (isWord(this.ts[i], "values")) {
      do {
        const end = behindBracket(this.ts, i + 1);
        this.give(table, columns, this.split(i + 2, end - 1), new Set());
        i = end;
      } while (isSign(this.ts[i], ","));
    } else if (isWord(this.ts[i], "select")) {
      const end = this.endOf(i + 1);
      this.give(table, columns, this.split(i + 1, end), this.madeAt(end));
      i = end;
    } else throw refused(`insert into ${table} from neither values nor a select`);
    // On to the end of this statement, for what a conflict does.
    for (; i < this.ts.length && !isSign(this.ts[i], ";", ")"); i++) {
      if (isSign(this.ts[i], "(")) i = behindBracket(this.ts, i) - 1;
      else if (isWord(this.ts[i], "union", "except", "intersect")) throw refused(`insert into ${table} from several selects`);
      else if (isWord(this.ts[i], "do") && isWord(this.ts[i + 1], "update")) this.assignments(table, i + 3);
    }
  }

  private update(at: number): void {
    const { name: table, next } = this.name(at);
    if (!lockedIn(table)) return;
    let i = next;
    while (i < this.ts.length && !isWord(this.ts[i], "set")) i += 1;
    this.assignments(table, i + 1);
  }

  private assignments(table: string, from: number): void {
    const end = this.endOf(from);
    const made = this.madeAt(end);
    for (const [a, b] of this.split(from, end)) {
      if (isSign(this.ts[a], "(")) {
        const several = this.split(a + 1, behindBracket(this.ts, a) - 1).map(([x]) => this.ts[x]!.text);
        if (several.some((c) => isLockedColumn(table, c))) throw refused(`several columns of ${table} set at once`);
        continue;
      }
      const { name: column, next } = this.name(a);
      if (isLockedColumn(table, column)) this.store(table, column, [next + 1, b], made);
    }
  }

  private give(table: string, columns: readonly string[], values: ReadonlyArray<readonly [number, number]>, made: ReadonlySet<string>): void {
    if (values.length !== columns.length) throw refused(`insert into ${table} with ${columns.length} columns and ${values.length} values`);
    columns.forEach((column, k) => {
      if (isLockedColumn(table, column)) this.store(table, column, values[k]!, made);
    });
  }

  private store(table: string, column: string, [from, to]: readonly [number, number], made: ReadonlySet<string>): void {
    const place = `${table}.${column}`;
    this.value({ place, made, inner: false }, from, to, JSON_WORDS.has(place) ? "json" : "text");
  }

  /** Where the list beginning at `from` ends: at a word that ends one, a bracket that closes around it, or the end. */
  private endOf(from: number): number {
    let i = from;
    while (i < this.ts.length) {
      const t = this.ts[i]!;
      if (isSign(t, "(")) i = behindBracket(this.ts, i);
      else if (isSign(t, ")", ";") || (isWord(t, ...ENDS) && !(t.text === "from" && isWord(this.ts[i - 1], "distinct")))) return i;
      else i += 1;
    }
    return i;
  }

  /** The parts between commas, each as [from, to). */
  private split(from: number, to: number): Array<[number, number]> {
    const parts: Array<[number, number]> = [];
    let start = from;
    let list = 0;
    for (let i = from; i < to; i++) {
      if (isSign(this.ts[i], "(")) i = behindBracket(this.ts, i) - 1;
      else if (isSign(this.ts[i], "[")) list += 1;
      else if (isSign(this.ts[i], "]")) list -= 1;
      else if (list === 0 && isSign(this.ts[i], ",")) {
        parts.push([start, i]);
        start = i + 1;
      }
    }
    if (start < to) parts.push([start, to]);
    return parts;
  }

  // ───────── where a column comes from

  /** Whether there is a parameter in [from, to) that may be words, or a name that stands for one. */
  private hasWordsGiven(from: number, to: number): boolean {
    for (let i = from; i < to; i++) {
      if (this.ts[i]!.kind === "param" && !(isSign(this.ts[i + 1], "::") && isWord(this.ts[i + 2], ...NO_WORDS))) return true;
      if (this.madeBefore.has(this.ts[i]!.text)) return true;
    }
    return false;
  }

  /**
   * Whether a column of what stands in the bracket at [open, end) may be a parameter's words: it is in the list of a select, or comes to it
   * from such a source; or a statement returns it, or stores it in a table whose words nobody locks and returns that. (One that is only
   * asked, in a `where`, never comes out.)
   */
  private givesWords(open: number, end: number): boolean {
    const first = this.ts[open + 1];
    const behind = (from: number, ...words: string[]): number => {
      let i = from;
      while (i < end - 1 && !isWord(this.ts[i], ...words)) i = isSign(this.ts[i], "(") ? behindBracket(this.ts, i) : i + 1;
      return i;
    };
    if (isWord(first, "select") && behind(open + 2, "union", "except", "intersect") === end - 1) {
      const to = this.endOf(open + 2);
      return this.hasWordsGiven(open + 2, to) || this.madeAt(to).size > 0;
    }
    if (!isWord(first, "insert", "update", "delete")) return this.hasWordsGiven(open, end);
    const to = behind(open + 2, "returning");
    if (this.hasWordsGiven(to, end)) return true;
    const { name: table } = this.name(open + (isWord(this.ts[open + 2], "into", "from", "only") ? 3 : 2));
    return !lockedIn(table) && this.ts.slice(to, end - 1).some((t) => isSign(t, "*") || lockedNames.has(t.text)) && this.hasWordsGiven(open, to);
  }

  /** The names of the statement's `with`: `name as (select …)`, `name (a, b) as materialized (…)`. */
  private readWith(): void {
    this.ts.forEach((t, i) => {
      if (!isSign(t, "(") || !isWord(this.ts[i + 1], "select", "insert", "update", "delete", "with", "values")) return;
      let as = i - 1;
      while (isWord(this.ts[as], "materialized", "not")) as -= 1;
      if (!isWord(this.ts[as], "as")) return;
      let name = as - 1;
      if (isSign(this.ts[name], ")")) for (let depth = 0; name >= 0; name--) if (isSign(this.ts[name], ")")) depth += 1; else if (isSign(this.ts[name], "(") && --depth === 0) break;
      const word = this.ts[isSign(this.ts[name], "(") ? name - 1 : name];
      if (word && this.givesWords(i, behindBracket(this.ts, i))) this.madeBefore.add(word.text);
    });
  }

  /**
   * The names in the `from` at `i` that stand for something the statement makes with a parameter: a subquery, a list of values, a call
   * (`unnest`, `jsonb_to_recordset`), a `with`. A column of one may be words that come in open.
   */
  private madeAt(i: number): ReadonlySet<string> {
    const made = new Set<string>();
    if (!isWord(this.ts[i], "from")) return made;
    for (let k = i; k < this.ts.length && !isSign(this.ts[k], ")", ";") && !isWord(this.ts[k], "where", "returning", "group", "having", "order", "limit", "union", "except", "intersect"); ) {
      const begins = isSign(this.ts[k], ",") || isWord(this.ts[k], "join", "lateral", "only") || (isWord(this.ts[k], "from") && !isWord(this.ts[k - 1], "distinct"));
      k = !begins && isSign(this.ts[k], "(") ? behindBracket(this.ts, k) : k + 1;
      if (!begins || isWord(this.ts[k], "lateral", "only")) continue;
      const { name, next } = isSign(this.ts[k], "(") ? { name: "", next: k } : this.name(k);
      const end = isSign(this.ts[next], "(") ? behindBracket(this.ts, next) : next;
      if (this.madeBefore.has(name) || (name === "" ? this.givesWords(k, end) : this.hasWordsGiven(next, end))) made.add(name).add(this.ts[isWord(this.ts[end], "as") ? end + 1 : end]?.text ?? "");
      k = end;
    }
    return made;
  }

  // ───────── a value

  /**
   * Reads what is stored in a locked column, [from, to), piece by piece; whether a parameter goes into it. It is made of these and nothing
   * else: a parameter, a constant, null, a locked column, `||` between them, a key of JSON behind them, a cast to text or JSON, brackets,
   * the branches of a `case`, `coalesce`, `nullif(…, '')`, `jsonb_set`, `to_jsonb`, `jsonb_build_object`, and a subquery that gives a column.
   * What is only asked — the condition of a `case`, the rest of a subquery — is nothing that is stored.
   */
  private value(goal: Goal, from: number, to: number, takes: Carries): boolean {
    let stores = false;
    for (let i = from; i < to; ) {
      const t = this.ts[i]!;
      if (isWord(t, "case", "when")) {
        i = this.behindCondition(i, to, t.text === "case" ? "when" : "then");
        continue;
      }
      if (isWord(t, "then", "else", "end") || isSign(t, "||", ...BEFORE_A_KEY)) {
        i += 1;
        continue;
      }
      const { end, holds } = this.piece(goal, i, takes);
      const next = this.behindCasts(goal, end, holds);
      if (holds) {
        const before = i === from || isSign(this.ts[i - 1], "||") || isWord(this.ts[i - 1], "then", "else");
        const behind = next === to || isSign(this.ts[next], "||", ...BEFORE_A_KEY) || isWord(this.ts[next], "when", "else", "end");
        if (!before || !behind) throw refused(`${this.ts[before ? next : i - 1]!.text} beside a parameter in ${goal.place}`);
        stores = true;
      }
      i = next;
    }
    return stores;
  }

  /** One piece of a value, at `i`: the place behind it, and whether a parameter in it is stored. */
  private piece(goal: Goal, i: number, takes: Carries): { end: number; holds: boolean } {
    const t = this.ts[i]!;
    const { place } = goal;
    if (isSign(this.ts[i - 1], ...BEFORE_A_KEY)) return { end: i + 1, holds: false };
    if (t.kind === "param") return { end: i + 1, holds: this.param(goal, i, takes) };
    if (isSign(t, "(")) {
      const end = behindBracket(this.ts, i);
      if (isWord(this.ts[i + 1], "select", "with", "values")) this.subquery(goal, i, end);
      else return { end, holds: this.value(goal, i + 1, end - 1, this.castAt(end) ?? takes) };
      return { end, holds: false };
    }
    if (t.kind === "text" || t.kind === "number" || isWord(t, "null", "true", "false", "default")) {
      if (hasWords(t)) this.own.add(place);
      return { end: i + 1, holds: false };
    }
    if (t.kind === "sign") {
      this.other.add(place);
      return { end: i + 1, holds: false };
    }
    const { name, next } = this.name(i);
    if (isSign(this.ts[next], "(")) {
      const end = behindBracket(this.ts, next);
      return { end, holds: this.call(goal, name, next, end, this.castAt(end) ?? takes) };
    }
    if (next === i + 1 ? goal.made.size > 0 : goal.made.has(this.ts[next - 3]!.text)) throw refused(`${name} in ${place} comes from what the statement makes of its parameters`);
    if (!lockedNames.has(name)) this.other.add(place);
    return { end: next, holds: false };
  }

  /** A parameter that is stored; false for one under a key of JSON whose value stays readable. */
  private param(goal: Goal, i: number, takes: Carries): boolean {
    const { place } = goal;
    if (JSON_WORDS.has(place) && this.staysReadable(i)) return false;
    const n = Number(this.ts[i]!.text);
    if (goal.inner) throw refused(`a subquery gives $${n} to ${place}`);
    const carries = this.castAt(i + 1) ?? takes;
    if ((this.params.get(n) ?? carries) !== carries) throw refused(`$${n} is both a text and JSON in ${place}`);
    this.params.set(n, carries);
    this.stored.add(i);
    return true;
  }

  private call(goal: Goal, name: string, open: number, end: number, takes: Carries): boolean {
    const args = this.split(open + 1, end - 1);
    const each = (of: ReadonlyArray<readonly [number, number]>, as: Carries): boolean => of.map(([a, b]) => this.value(goal, a, b, as)).includes(true);
    if (name === "coalesce") return each(args, takes);
    if (name === "to_jsonb") return each(args, "text");
    if (name === "nullif" && args.length === 2 && args[1]![1] === args[1]![0] + 1 && isEmptyText(this.ts[args[1]![0]])) return each(args.slice(0, 1), takes);
    // (The path of `jsonb_set` and the keys of `jsonb_build_object` are the statement's own; a parameter there is no word.)
    const keys = args.filter((_, k) => (name === "jsonb_set" ? k === 1 : k % 2 === 0));
    const known = (name === "jsonb_set" || name === "jsonb_build_object") && !keys.some(([a, b]) => this.hasWordsGiven(a, b));
    if (known) return each(args.filter((arg) => !keys.includes(arg)), name === "jsonb_set" ? "json" : "text");
    if (this.hasWordsGiven(open, end)) throw refused(`${name}() around a parameter in ${goal.place}`);
    this.other.add(goal.place);
    return false;
  }

  /** A subquery in the place of a value: it may give a column, and ask what it likes. */
  private subquery(goal: Goal, open: number, end: number): void {
    const to = this.endOf(open + 2);
    let several = !isWord(this.ts[open + 1], "select");
    for (let i = to; i < end - 1 && !several; i = isSign(this.ts[i], "(") ? behindBracket(this.ts, i) : i + 1) several = isWord(this.ts[i], "union", "except", "intersect");
    if (!several) this.value({ place: goal.place, made: this.madeAt(to), inner: true }, open + 2, to, "text");
    else if (this.hasWordsGiven(open, end)) throw refused(`a subquery with a parameter in ${goal.place}`);
    else this.other.add(goal.place);
  }

  /** What the cast at `i` makes of a parameter: null where there is none. */
  private castAt(i: number): Carries | null {
    return isSign(this.ts[i], "::") ? (WHOLE[this.ts[i + 1]!.text] ?? null) : null;
  }

  /** The place behind the casts at `i`. One that is not to text or JSON cuts or changes: never of a parameter (`holds`). */
  private behindCasts(goal: Goal, i: number, holds: boolean): number {
    let end = i;
    let first: Carries | null = null;
    while (isSign(this.ts[end], "::")) {
      const type = this.ts[end + 1]!.text;
      const kind = WHOLE[type] ?? null;
      end += 2;
      const more = isSign(this.ts[end], "[", "(");
      if (more || kind === null || (first !== null && kind !== first)) {
        if (holds) throw refused(`a cast to ${type} of a parameter in ${goal.place}`);
        if (kind === null || more) this.other.add(goal.place);
      }
      first = kind;
      if (isSign(this.ts[end], "(")) end = behindBracket(this.ts, end);
      while (isSign(this.ts[end], "[", "]")) end += 1;
    }
    return end;
  }

  /** Where the condition ends that begins at the `case` or `when` at `i`: at the `when` or `then` behind it. */
  private behindCondition(i: number, to: number, until: string): number {
    let k = i + 1;
    while (k < to && !isWord(this.ts[k], until)) {
      if (isWord(this.ts[k], "case")) throw refused("a case in the condition of a case");
      k = isSign(this.ts[k], "(") ? behindBracket(this.ts, k) : k + 1;
    }
    return k;
  }

  /** Whether the statement itself gives the parameter at `i` under a key whose value stays readable: `'expiresAt', $1`, or `'{expiresAt}', to_jsonb($1)`. */
  private staysReadable(i: number): boolean {
    const before = isSign(this.ts[i - 1], "(") && isWord(this.ts[i - 2], "to_jsonb") ? i - 3 : i - 1;
    const key = this.ts[before - 1];
    return isSign(this.ts[before], ",") && key?.kind === "text" && isReadableKey(key.text.replace(/^\{(?:.*,)?|\}$/g, ""));
  }

  /** Two locked texts are never equal: a parameter that is locked can be asked nothing else but whether it is there and whether it is empty. */
  private usedForNothingElse(): void {
    this.ts.forEach((t, i) => {
      if (t.kind !== "param" || !this.params.has(Number(t.text)) || this.stored.has(i)) return;
      const behind = isSign(this.ts[i + 1], "::") ? i + 3 : i + 1;
      if (isSign(this.ts[behind], "=", "<>") && isEmptyText(this.ts[behind + 1])) return;
      if (isWord(this.ts[behind], "is") && isWord(this.ts[isWord(this.ts[behind + 1], "not") ? behind + 2 : behind + 1], "null")) return;
      throw refused(`$${t.text} is stored, and used for something else as well`);
    });
  }
}
