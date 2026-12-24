#!/usr/bin/env node
// Whether words somebody is known to have written lie open in what is stored (docs/design/2026-12-23-sealed-at-rest.md, "Done when").
//
//   node scripts/dev/words-in-dump.mjs --words <file> [--dump <file.sql>] [--files <folder>]
//
//   --words  a word or a sentence a line, as it was written; empty lines and repeated ones do not count
//   --dump   a dump of the database in plain SQL: `pg_dump -d <db> -f af.sql`, or `pg_restore -f af.sql af.dump` of one made with -Fc
//   --files  a folder, everything under it: the stored files, a day of logs, mails
//
// It says how many of the words occur, table by table, and in how many rows; and for the folder in how many files, and how many of them
// begin as a locked file does. It never prints a word, a row, or a file's name. Exit code: 0 none was found, 1 some were, 2 it could not look.
//
// A word is looked for as it stands, whatever its case, and as bytes written in hex or base64 (a key of `errand_marks` once held names so).
// What lies inside a token of the lock, or behind the sign of a locked file, is not looked at: there a short word turns up by chance. A
// file that is compressed itself (a .docx, a .zip) hides its words from this look: that it is not locked is what the last number says.
import { createReadStream, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

/** A token of the lock (app/service/src/words/lock.ts), and how a locked file begins (files.ts). */
const TOKEN = /\uFDD0[tj]\d{1,4}\.[A-Za-z0-9_-]*\uFDD1/g;
const LOCKED_FILE = Buffer.from("\u0089haiyo\u0000", "latin1");
/** Fewer signs of base64 than this occur by chance. */
const BY_CHANCE = 8;

/** The word's bytes as base64 has them wherever they begin in what was written: the signs that hold nothing but them. */
function inBase64(word) {
  const bytes = Buffer.from(word, "utf8");
  return [0, 1, 2].flatMap((shift) => {
    const signs = Buffer.concat([Buffer.alloc(shift), bytes]).toString("base64").replace(/=+$/, "");
    const from = Math.ceil((shift * 8) / 6);
    const to = Math.floor(((shift + bytes.length) * 8) / 6);
    const sure = signs.slice(from, to);
    return sure.length < BY_CHANCE ? [] : [sure, sure.replaceAll("+", "-").replaceAll("/", "_")];
  });
}

/** What to look for: each word with every form of it. */
export function wordsOf(list) {
  const words = [...new Set(list.split(/\r?\n/).map((w) => w.trim()).filter((w) => w !== ""))];
  return words.map((word) => ({ plain: word.toLowerCase(), written: [...new Set([Buffer.from(word, "utf8").toString("hex"), ...inBase64(word)])].filter((w) => w.length >= BY_CHANCE) }));
}

/** The numbers of the words that occur in `text`. */
function found(words, text) {
  const small = text.toLowerCase();
  return words.flatMap((w, i) => (small.includes(w.plain) || w.written.some((form) => text.includes(form)) ? [i] : []));
}

/** A value of a dump as it was before COPY and JSON wrote their signs into it: a line break, a quotation mark, a sign by its number. */
const unwritten = (line) =>
  line
    .replace(/\\\\/g, "\\")
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(Number.parseInt(hex, 16)))
    .replace(/\\n/g, "\n").replace(/\\t/g, "\t").replace(/\\r/g, "\r")
    .replace(/\\(["\\/])/g, "$1");

const SCHEMA = "(not in a table)";

/** Of the dump whose lines these are: by table, which words occur and in how many rows. */
export async function inDump(lines, words) {
  const tables = new Map();
  let table = null;
  let copying = false;
  for await (const line of lines) {
    if (!copying) {
      const begins = /^(COPY|INSERT INTO) (?:ONLY )?((?:"[^"]*"|[\w$]+)(?:\.(?:"[^"]*"|[\w$]+))?)/.exec(line);
      if (begins) table = begins[2].replaceAll('"', "").replace(/^public\./, "");
      copying = begins?.[1] === "COPY" && line.endsWith("FROM stdin;");
      if (copying) continue;
      // (What stands between two statements is nobody's row. A row given by INSERT may go on over several lines.)
      if (!begins && /^(--|$|SET |ALTER |CREATE |SELECT )/.test(line)) table = null;
    } else if (line === "\\.") {
      [table, copying] = [null, false];
      continue;
    }
    const open = line.replace(TOKEN, "");
    const here = new Set([...found(words, open), ...(open.includes("\\") ? found(words, unwritten(open)) : [])]);
    if (here.size === 0) continue;
    const name = table ?? SCHEMA;
    const seen = tables.get(name) ?? { words: new Set(), rows: 0 };
    here.forEach((i) => seen.words.add(i));
    seen.rows += 1;
    tables.set(name, seen);
  }
  return tables;
}

/** Of everything under `folder`: which words occur, in how many files, and how many files there are and begin as a locked one does. */
export function inFolder(folder, words) {
  const all = { words: new Set(), hold: 0, files: 0, locked: 0 };
  for (const entry of readdirSync(folder, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    all.files += 1;
    const bytes = readFileSync(path.join(entry.parentPath, entry.name));
    if (bytes.subarray(0, LOCKED_FILE.length).equals(LOCKED_FILE)) {
      all.locked += 1;
      continue;
    }
    // (A log writes JSON: the same signs as a dump's.)
    const text = bytes.toString("utf8").replace(TOKEN, "");
    const here = new Set([...found(words, text), ...(text.includes("\\") ? found(words, unwritten(text)) : [])]);
    if (here.size === 0) continue;
    here.forEach((i) => all.words.add(i));
    all.hold += 1;
  }
  return all;
}

export async function main(argv, say) {
  let given;
  try {
    given = parseArgs({ args: argv, options: { words: { type: "string" }, dump: { type: "string" }, files: { type: "string" } } }).values;
  } catch {
    given = {};
  }
  if (!given.words || (!given.dump && !given.files)) {
    say("node scripts/dev/words-in-dump.mjs --words <file> [--dump <file.sql>] [--files <folder>]");
    return 2;
  }
  try {
    const words = wordsOf(readFileSync(given.words, "utf8"));
    if (words.length === 0) {
      say("the list has no words");
      return 2;
    }
    say(`${words.length} words are looked for`);
    let any = false;
    if (given.dump) {
      const head = createReadStream(given.dump, { end: 4 });
      const first = Buffer.concat(await Array.fromAsync(head));
      if (first.toString("latin1") === "PGDMP" || (first[0] === 0x1f && first[1] === 0x8b)) {
        say("this dump is packed, and nothing would be found in it: `pg_restore -f af.sql <dump>` writes it out as plain SQL");
        return 2;
      }
      const tables = await inDump(createInterface({ input: createReadStream(given.dump, "utf8"), crlfDelay: Number.POSITIVE_INFINITY }), words);
      for (const [name, seen] of [...tables].sort(([a], [b]) => (a < b ? -1 : 1))) say(`${name}: ${seen.words.size} words, in ${seen.rows} rows`);
      if (tables.size === 0) say("the dump: none of them");
      any ||= tables.size > 0;
    }
    if (given.files) {
      const seen = inFolder(given.files, words);
      say(`the folder: ${seen.words.size === 0 ? "none of them" : `${seen.words.size} words, in ${seen.hold} files`}; ${seen.files} files, ${seen.locked} of them locked`);
      any ||= seen.words.size > 0;
    }
    return any ? 1 : 0;
  } catch (err) {
    // (Its code alone: a path may be somebody's file.)
    say(`it could not look: ${err?.code ?? err?.name}`);
    return 2;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2), (line) => console.log(line));
