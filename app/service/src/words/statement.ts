import { bodyIsOpen, isReadableKey } from "./lock.ts";
import { isLockedColumn, JSON_WORDS, lockedIn } from "./plan.ts";

/**
 * What a statement writes into a locked column (docs/design/2026-12-23-sealed-at-rest.md): read from its own text, by the door (door.ts),
 * which then locks those parameters. So nobody who writes a statement has to think of the lock, today or next year, and there is one place
 * that locks. The statements are the service's own, never anybody's words, and each is read once.
 *
 * It reads as much of SQL as says where a parameter goes: `insert into … (columns) values/select … on conflict … do update set …` and
 * `update … set …`, wherever they stand. A statement that writes a locked column in a way it cannot follow is refused, with the reason: the
 * first run of it says so, and tests/words-statements.test.ts reads every statement of the source.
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
}
const NOTHING: GoingIn = { params: new Map(), own: new Set() };
const read = new Map<string, GoingIn>();
/** (The service has some thousands of statements; one that would be put together anew each time must not fill the memory.) */
const REMEMBERED = 10_000;

function goingIn(sql: string): GoingIn {
  if (!/\b(insert\s+into|update)\b/i.test(sql)) return NOTHING;
  let found = read.get(sql);
  if (!found) {
    const { params, own } = new Reading(tokensOf(sql));
    found = { params, own };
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

const refused = (why: string): Error => new Error(`a statement writes locked words in a way the door cannot follow (src/words/statement.ts): ${why}`);

/** Where a list of values or of assignments ends, at its own depth. */
const ENDS = ["from", "where", "returning", "on", "union", "except", "intersect", "group", "order", "limit", "for"];
/** Calls whose result is what one of their arguments is; and those that take JSON as it is. (Any other makes something of a text.) */
const SAME = ["coalesce", "nullif"];
const TAKES_JSON = ["jsonb_set", "jsonb_insert"];
/** Behind one of these stands a key or a path of JSON, never words. */
const BEFORE_A_KEY = ["->", "->>", "#>", "#>>", "-", "#-", "?"];

class Reading {
  readonly params = new Map<number, Carries>();
  readonly own = new Set<string>();
  /** The places where those parameters are stored. */
  private readonly stored = new Set<number>();

  private readonly ts: readonly Token[];

  constructor(ts: readonly Token[]) {
    this.ts = ts;
    for (let i = 0; i < ts.length; i++) {
      if (isWord(ts[i], "insert") && isWord(ts[i + 1], "into")) this.insert(i + 2);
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
        this.give(table, columns, this.split(i + 2, end - 1));
        i = end;
      } while (isSign(this.ts[i], ","));
    } else if (isWord(this.ts[i], "select")) {
      const end = this.endOf(i + 1);
      this.give(table, columns, this.split(i + 1, end));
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
    for (const [a, b] of this.split(from, this.endOf(from))) {
      if (isSign(this.ts[a], "(")) {
        const several = this.split(a + 1, behindBracket(this.ts, a) - 1).map(([x]) => this.ts[x]!.text);
        if (several.some((c) => isLockedColumn(table, c))) throw refused(`several columns of ${table} set at once`);
        continue;
      }
      const { name: column, next } = this.name(a);
      if (isLockedColumn(table, column)) this.collect(table, column, next + 1, b);
    }
  }

  private give(table: string, columns: readonly string[], values: ReadonlyArray<readonly [number, number]>): void {
    if (values.length !== columns.length) throw refused(`insert into ${table} with ${columns.length} columns and ${values.length} values`);
    columns.forEach((column, k) => {
      if (isLockedColumn(table, column)) this.collect(table, column, ...values[k]!);
    });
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

  /**
   * The parameters that become part of what is stored in a locked column: every one in the expression, but in what is only asked (a
   * subquery, the condition of a `case`). And whether words stand there that are the statement's own: a key or a path of JSON is none.
   */
  private collect(table: string, column: string, from: number, to: number): void {
    const place = `${table}.${column}`;
    // What a parameter without a cast is, inside each bracket around it.
    const taken: Carries[] = [JSON_WORDS.has(place) ? "json" : "text"];
    for (let i = from; i < to; i++) {
      const t = this.ts[i]!;
      if (isSign(t, "(")) {
        const call = this.ts[i - 1];
        if (isWord(this.ts[i + 1], "select", "with")) i = behindBracket(this.ts, i) - 1;
        else taken.push(isWord(call, ...TAKES_JSON) ? "json" : call?.kind === "word" && i > from && !isWord(call, ...SAME, "then", "else") ? "text" : taken.at(-1)!);
      } else if (isSign(t, ")")) taken.pop();
      else if (isWord(t, "case", "when")) while (i + 1 < to && !isWord(this.ts[i + 1], t.text === "case" ? "when" : "then")) i += 1;
      else if (t.kind === "param") {
        if (JSON_WORDS.has(place) && (isSign(this.ts[i - 1], ...BEFORE_A_KEY) || this.staysReadable(i))) continue;
        const cast = isSign(this.ts[i + 1], "::") ? this.ts[i + 2]!.text : null;
        if (cast !== null && !["text", "jsonb", "json"].includes(cast)) throw refused(`$${t.text}::${cast} in ${place}`);
        const carries: Carries = cast === null ? taken.at(-1)! : cast === "text" ? "text" : "json";
        const n = Number(t.text);
        if ((this.params.get(n) ?? carries) !== carries) throw refused(`$${n} is both a text and JSON in ${place}`);
        this.params.set(n, carries);
        this.stored.add(i);
      } else if (hasWords(t) && !isSign(this.ts[i - 1], ...BEFORE_A_KEY) && !(taken.at(-1) === "json" && /^\{[\w,]*\}$/.test(t.text))) this.own.add(place);
    }
  }

  /** Whether the statement itself gives the parameter at `i` under a key whose value stays readable: `'expiresAt', $1`, or `'{expiresAt}', to_jsonb($1)`. */
  private staysReadable(i: number): boolean {
    const before = isSign(this.ts[i - 1], "(") && isWord(this.ts[i - 2], "to_jsonb") ? i - 3 : i - 1;
    const key = this.ts[before - 1];
    return isSign(this.ts[before], ",") && key?.kind === "text" && isReadableKey(key.text.replace(/^\{(?:.*,)?|\}$/g, ""));
  }

  /** Two locked texts are never equal: a parameter that is locked can be asked nothing else but whether it is empty. */
  private usedForNothingElse(): void {
    this.ts.forEach((t, i) => {
      if (t.kind !== "param" || !this.params.has(Number(t.text)) || this.stored.has(i)) return;
      const behind = isSign(this.ts[i + 1], "::") ? i + 3 : i + 1;
      if (isSign(this.ts[behind], "=", "<>") && isEmptyText(this.ts[behind + 1])) return;
      if (isWord(this.ts[behind], "is")) return;
      throw refused(`$${t.text} is stored, and used for something else as well`);
    });
  }
}
