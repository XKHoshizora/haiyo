import path from "node:path";
import { stripUnsafeText } from "../../schemas.ts";
import { inflated, ReadError, type Zip } from "./zip.ts";

export { ReadError } from "./zip.ts";

/**
 * The counting XML scanner and the page's characters (design 2026-12-09 §4), inside the reading child: erasable TypeScript only.
 *
 * The scanner is fed text in pieces and calls `XmlEvents` with local names (the prefix dropped), attributes read only when asked,
 * and text with its five entities and character references resolved. It builds nothing: it counts depth (at most
 * `XML_MAX_DEPTH`) and the length of one tag (at most `XML_MAX_TAG`) before it holds more, and refuses a document type or entity
 * declaration anywhere — so no entity is ever expanded. Comments, processing instructions and CDATA are streamed, never held.
 */

/** How deep elements may nest. */
export const XML_MAX_DEPTH = 256;
/** How long one tag (from `<` to `>`) may be, in characters. */
export const XML_MAX_TAG = 64 * 1024;
/** How long an entity or character reference may be. */
const REFERENCE_MAX = 16;

const damaged = (why: string) => new ReadError("damaged", why);

/** A tag's attributes, read the first time one is asked for. Names as written (with their prefix). */
export class Attrs {
  private readonly raw: string;
  private read: Map<string, string> | null = null;
  constructor(raw: string) {
    this.raw = raw;
  }
  get(name: string): string | undefined {
    return this.all().get(name);
  }
  /** The value of an attribute named `prefix:local` for any prefix (a relationship id is `r:id`, whatever the prefix). */
  prefixed(local: string): string | undefined {
    for (const [name, value] of this.all()) {
      const colon = name.indexOf(":");
      if (colon > 0 && name.slice(colon + 1) === local) return value;
    }
    return undefined;
  }
  /** The namespace prefixes this tag declares (`xmlns:prefix="uri"`), each with its URI; none read when it declares none. */
  declared(): Array<[prefix: string, uri: string]> {
    if (!this.raw.includes("xmlns:")) return [];
    const out: Array<[string, string]> = [];
    for (const [name, value] of this.all()) if (name.startsWith("xmlns:")) out.push([name.slice("xmlns:".length), value]);
    return out;
  }
  private all(): Map<string, string> {
    if (this.read === null) {
      this.read = new Map();
      for (const m of this.raw.matchAll(/([^\s=/>]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) this.read.set(m[1]!, decode(m[2] ?? m[3] ?? ""));
    }
    return this.read;
  }
}

export interface XmlEvents {
  open(name: string, attrs: Attrs, empty: boolean): void;
  close(name: string): void;
  text(s: string): void;
}

/** Events that do nothing: a counting pass. */
export const NOTHING: XmlEvents = { open() {}, close() {}, text() {} };

const local = (name: string): string => name.slice(name.indexOf(":") + 1);

function reference(ref: string): string {
  switch (ref) {
    case "lt":
      return "<";
    case "gt":
      return ">";
    case "amp":
      return "&";
    case "quot":
      return '"';
    case "apos":
      return "'";
  }
  let cp = Number.NaN;
  if (/^#x[0-9a-fA-F]{1,6}$/.test(ref)) cp = Number.parseInt(ref.slice(2), 16);
  else if (/^#[0-9]{1,7}$/.test(ref)) cp = Number.parseInt(ref.slice(1), 10);
  if (!(cp >= 1 && cp <= 0x10ffff) || (cp >= 0xd800 && cp <= 0xdfff)) throw damaged("an unknown reference");
  return String.fromCodePoint(cp);
}

/** `s` with its references resolved; one that is not one of XML's own is damaged (there is no document type to define it). */
function decode(s: string): string {
  let amp = s.indexOf("&");
  if (amp < 0) return s;
  let out = "";
  let last = 0;
  while (amp >= 0) {
    const semi = s.indexOf(";", amp);
    if (semi < 0 || semi - amp > REFERENCE_MAX) throw damaged("a broken reference");
    out += s.slice(last, amp) + reference(s.slice(amp + 1, semi));
    last = semi + 1;
    amp = s.indexOf("&", last);
  }
  return out + s.slice(last);
}

/** Where the tag starting at `i` ends (its `>`, outside quotes), looking no further than one tag may be long; -1: not in `b` yet. */
function tagEnd(b: string, i: number): number {
  let quote = 0;
  const limit = Math.min(b.length, i + XML_MAX_TAG + 1);
  for (let k = i + 1; k < limit; k++) {
    const c = b.charCodeAt(k);
    if (quote !== 0) {
      if (c === quote) quote = 0;
    } else if (c === 0x22 || c === 0x27) quote = c;
    else if (c === 0x3e) return k;
  }
  return -1;
}

const TEXT = 0;
const COMMENT = 1;
const CDATA = 2;
const INSTRUCTION = 3;
const ENDS = ["", "-->", "]]>", "?>"];

export class XmlScanner {
  private readonly events: XmlEvents;
  private readonly stack: string[] = [];
  private buf = "";
  private state = TEXT;
  private started = false;
  constructor(events: XmlEvents) {
    this.events = events;
  }

  feed(chunk: string): void {
    if (!this.started && chunk.length > 0) {
      this.started = true;
      if (chunk.charCodeAt(0) === 0xfeff) chunk = chunk.slice(1);
    }
    this.buf += chunk;
    this.run(false);
  }

  /** The input has ended: what is left must be nothing, every element closed. */
  end(): void {
    this.run(true);
    if (this.state !== TEXT || this.buf.length > 0 || this.stack.length > 0) throw damaged("it ends in the middle");
  }

  private run(final: boolean): void {
    const b = this.buf;
    let i = 0;
    for (;;) {
      if (this.state !== TEXT) {
        const term = ENDS[this.state]!;
        const at = b.indexOf(term, i);
        if (at < 0) {
          if (final) throw damaged("an unended comment, instruction or CDATA");
          const keep = Math.max(i, b.length - (term.length - 1));
          if (this.state === CDATA && keep > i) this.events.text(b.slice(i, keep));
          i = keep;
          break;
        }
        if (this.state === CDATA && at > i) this.events.text(b.slice(i, at));
        i = at + term.length;
        this.state = TEXT;
        continue;
      }
      const lt = b.indexOf("<", i);
      const stop = lt < 0 ? b.length : lt;
      if (stop > i) {
        let upto = stop;
        if (lt < 0 && !final) {
          // A reference cut by the end of this piece waits for the next.
          const amp = b.lastIndexOf("&", stop - 1);
          if (amp >= i && b.indexOf(";", amp) < 0) {
            if (stop - amp > REFERENCE_MAX) throw damaged("a broken reference");
            upto = amp;
          }
        }
        if (upto > i) this.events.text(decode(b.slice(i, upto)));
        i = upto;
      }
      if (lt < 0) break;
      if (b.length - i < 2) {
        if (final) throw damaged("a cut tag");
        break;
      }
      const c = b.charCodeAt(i + 1);
      if (c === 0x21) {
        if (b.startsWith("<!--", i)) {
          this.state = COMMENT;
          i += 4;
          continue;
        }
        if (b.startsWith("<![CDATA[", i)) {
          this.state = CDATA;
          i += 9;
          continue;
        }
        const head = b.slice(i, i + 9);
        if (!final && head.length < 9 && ("<![CDATA[".startsWith(head) || "<!--".startsWith(head))) break;
        throw damaged("a declaration (DOCTYPE, ENTITY, …)");
      }
      if (c === 0x3f) {
        this.state = INSTRUCTION;
        i += 2;
        continue;
      }
      const close = tagEnd(b, i);
      if (close < 0) {
        if (final || b.length - i > XML_MAX_TAG) throw damaged("a tag too long, or cut");
        break;
      }
      if (close + 1 - i > XML_MAX_TAG) throw damaged("a tag too long");
      this.tag(b.slice(i, close + 1));
      i = close + 1;
    }
    this.buf = b.slice(i);
  }

  private tag(t: string): void {
    if (t.charCodeAt(1) === 0x2f) {
      const name = t.slice(2, -1).trim();
      if (this.stack.pop() !== name) throw damaged("a close that does not match");
      this.events.close(local(name));
      return;
    }
    const empty = t.charCodeAt(t.length - 2) === 0x2f;
    const inner = t.slice(1, empty ? -2 : -1);
    const name = /^[^\s/>]+/.exec(inner)?.[0];
    if (name === undefined) throw damaged("a tag without a name");
    const attrs = new Attrs(inner.slice(name.length));
    if (!empty) {
      if (this.stack.length >= XML_MAX_DEPTH) throw damaged("too deep");
      this.stack.push(name);
    }
    this.events.open(local(name), attrs, empty);
    if (empty) this.events.close(local(name));
  }
}

/**
 * Scans the part `name` of `zip` as it is inflated (zip.ts `inflated`: never past its declared size), decoded as UTF-8 (a part in
 * UTF-16, or bytes that are not UTF-8, are damaged). A part the file names but does not hold is damaged.
 */
export async function scanPart(zip: Zip, name: string, events: XmlEvents): Promise<void> {
  const entry = zip.entries.get(name);
  if (entry === undefined) throw damaged("a part it names is missing");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const scanner = new XmlScanner(events);
  let first = true;
  const text = (bytes: Uint8Array, stream: boolean): string => {
    try {
      return decoder.decode(bytes, { stream });
    } catch {
      throw damaged("not UTF-8");
    }
  };
  for await (const chunk of inflated(zip, entry)) {
    if (first && chunk.length >= 2) {
      first = false;
      if ((chunk[0] === 0xff && chunk[1] === 0xfe) || (chunk[0] === 0xfe && chunk[1] === 0xff)) throw damaged("UTF-16");
    }
    scanner.feed(text(chunk, true));
  }
  scanner.feed(text(new Uint8Array(0), false));
  scanner.end();
}

/** A relationship of a part (Open Packaging): what it is (`type`, its URI's last segment) and the part it points to. */
export interface Relationship {
  type: string;
  part: string;
}

/**
 * The relationships of the part `of` (its `_rels/<name>.rels`), by id: the internal ones only, each target resolved against `of`'s
 * folder. None when the file has no such part. The targets of the others (a link's address) go into `external` when it is given.
 */
export async function relationships(zip: Zip, of: string, external?: Map<string, string>): Promise<Map<string, Relationship>> {
  const folder = path.posix.dirname(of);
  const rels = path.posix.join(folder, "_rels", `${path.posix.basename(of)}.rels`);
  const out = new Map<string, Relationship>();
  if (!zip.entries.has(rels)) return out;
  await scanPart(zip, rels, {
    open(name, attrs) {
      if (name !== "Relationship") return;
      const id = attrs.get("Id");
      const target = attrs.get("Target");
      if (id === undefined || target === undefined) return;
      if (attrs.get("TargetMode") === "External") {
        external?.set(id, target);
        return;
      }
      const part = target.startsWith("/") ? target.slice(1) : path.posix.normalize(path.posix.join(folder, target));
      out.set(id, { type: (attrs.get("Type") ?? "").split("/").at(-1)!, part });
    },
    close() {},
    text() {},
  });
  return out;
}

// --- the page ---------------------------------------------------------------------------------------------------------

/** Thrown by `Emitter.emit` when the text goes on past the page: the reader stops there. */
export class Stop extends Error {
  constructor() {
    super("the page is full");
  }
}

/** Code units of the code point at `i`: 2 for a surrogate pair. */
const width = (s: string, i: number): number => {
  const c = s.charCodeAt(i);
  return c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00 ? 2 : 1;
};

/** From `i`, up to `n` code points of `s`: where that ends, and how many there were. */
function advance(s: string, i: number, n: number): [number, number] {
  let k = 0;
  while (i < s.length && k < n) {
    i += width(s, i);
    k++;
  }
  return [i, k];
}

/**
 * The extracted text, as the readers produce it, kept only for the characters `[from, chars)`. A character is a code point of the
 * text as `read_file` shows a text file (runtime/context.ts `fileText`): what message text may not hold (`stripUnsafeText`) is taken
 * out before it is counted, so `from` and `next` mean the same in a text file and here. When the text goes on past `chars` (which
 * the service never sets above `FILE_READ_MAX_CHARS`), `emit` throws `Stop` before writing a character more.
 */
export class Emitter {
  readonly from: number;
  readonly chars: number;
  page = "";
  count = 0;
  constructor(from: number, chars: number) {
    this.from = from;
    this.chars = chars;
  }

  emit(raw: string): void {
    if (raw === "") return;
    const s = stripUnsafeText(raw);
    let i = 0;
    if (this.count < this.from) {
      const [j, n] = advance(s, 0, this.from - this.count);
      this.count += n;
      i = j;
      if (i >= s.length) return;
    }
    const room = this.chars - this.count;
    if (room <= 0) {
      if (i < s.length) throw new Stop();
      return;
    }
    const [j, n] = advance(s, i, room);
    this.page += s.slice(i, j);
    this.count += n;
    if (j < s.length) throw new Stop();
  }
}
