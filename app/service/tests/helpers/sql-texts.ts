import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The SQL of the service's source, for the tests that read it (words-statements.test.ts): every text of it that is a statement or a part of
 * one, with what is put into it (`${…}`) as a word of its own, `x_`. A text that is no SQL may be among them; none that is SQL is missing.
 */
export interface SqlText {
  /** `file:line` under src. */
  at: string;
  sql: string;
}

const root = fileURLToPath(new URL("../../src/", import.meta.url));
export const sourceFiles = (dir = root): string[] =>
  readdirSync(dir).flatMap((name) => {
    const at = path.join(dir, name);
    return statSync(at).isDirectory() ? sourceFiles(at) : name.endsWith(".ts") ? [at] : [];
  });

/** Every text of a TypeScript source, in quotes or backticks, those inside a `${…}` too. */
export function textsOf(source: string): Array<{ line: number; text: string }> {
  const out: Array<{ line: number; text: string }> = [];
  let i = 0;
  let line = 1;
  // The last thing that was no white space: whether a `/` begins a regular expression or divides.
  let before = "(";
  const step = (n = 1) => {
    for (; n > 0; n--) if (source[i++] === "\n") line += 1;
  };
  const quoted = (quote: string) => {
    const from = line;
    let text = "";
    step();
    while (i < source.length && source[i] !== quote) {
      if (source[i] === "\\") {
        text += source[i + 1] === "\\" ? "\\" : source[i + 1] === "n" ? "\n" : source[i + 1];
        step(2);
      } else {
        text += source[i];
        step();
      }
    }
    step();
    out.push({ line: from, text });
  };
  const template = () => {
    const from = line;
    let text = "";
    step();
    while (i < source.length && source[i] !== "`") {
      if (source[i] === "\\") {
        text += source[i + 1] === "\\" ? "\\" : source[i + 1];
        step(2);
      } else if (source.startsWith("${", i)) {
        step(2);
        code(true);
        step();
        text += " x_ ";
      } else {
        text += source[i];
        step();
      }
    }
    step();
    out.push({ line: from, text });
  };
  const pattern = () => {
    let list = false;
    for (step(); i < source.length && (source[i] !== "/" || list); step()) {
      if (source[i] === "\\") step();
      else if (source[i] === "[") list = true;
      else if (source[i] === "]") list = false;
    }
    step();
  };
  /** Code up to its end, or to the bracket that closes a `${`. */
  function code(inside: boolean): void {
    for (let depth = 0; i < source.length; ) {
      const c = source[i]!;
      if (inside && c === "}" && depth === 0) return;
      if (source.startsWith("//", i)) while (i < source.length && source[i] !== "\n") step();
      else if (source.startsWith("/*", i)) step(source.indexOf("*/", i) + 2 - i);
      else if (c === '"' || c === "'") [before] = ["x", quoted(c)];
      else if (c === "`") [before] = ["x", template()];
      else if (c === "/" && /[(,=:[!&|?{};+*>~-]/.test(before)) [before] = ["x", pattern()];
      else if (/[\w$]/.test(c)) {
        const word = /^[\w$]+/.exec(source.slice(i, i + 200))![0];
        before = ["return", "case", "typeof", "in", "of", "await"].includes(word) ? "(" : "x";
        step(word.length);
      } else {
        if (c === "{") depth += 1;
        if (c === "}") depth -= 1;
        if (!/\s/.test(c)) before = c;
        step();
      }
    }
  }
  code(false);
  return out;
}

const SQL = /\b(select|insert into|update|delete from|from|join|where|on conflict|returning|exists|order by|group by|case when|is not null|coalesce)\b|->>?|\|\||\$\d|\b[a-z]\w*\.[a-z_]+\b/;
/**
 * A statement whose table is put into it (`insert into ${TABLE[room.kind]} (…)`), once for each table of `tables`: it may be any of them.
 * What a conflict does, where it is written apart (`do update set …`), behind an insert into each. Any other text as it is.
 */
export const forEachTable = (sql: string, tables: readonly string[]): string[] => {
  if (/^\s*do update set\s/i.test(sql)) return tables.map((t) => `insert into ${t} (id) values (null) on conflict (id) ${sql.replaceAll("$ x_ ", "$1 ")}`);
  const put = /\b(insert\s+into|update|from|join)\s+x_(?=\s)/gi;
  return sql.search(put) !== -1 ? tables.map((t) => sql.replace(put, (_, verb: string) => `${verb} ${t}`)) : [sql];
};
let all: SqlText[] | null = null;
/** Every text of src that is, or may be, SQL. */
export function sqlTexts(): SqlText[] {
  all ??= sourceFiles().flatMap((file) =>
    textsOf(readFileSync(file, "utf8")).flatMap(({ line, text }) => (SQL.test(text) ? [{ at: `${path.relative(root, file).replaceAll("\\", "/")}:${line}`, sql: text }] : [])),
  );
  return all;
}
