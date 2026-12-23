/**
 * The links of an Agent's message (`plainLinks`, `givenLinks`): which of the web addresses in its text a reader can tap. Pure text: what
 * its run had read is worked out by agents/given.ts, and how a link is drawn by web/src/ui/Markdown.jsx.
 */

/**
 * Where a web address may stand in a text: `http(s)://…` or `www.…`, up to white space, a quote, a tag's bracket, a table's bar or a
 * backslash — or to the Chinese right before the next one (`https://a.example/，再看https://b.example/`).
 */
const ADDRESS = /(?:https?:\/\/|(?<![\p{L}\p{N}/._@-])www\.)(?:(?![^\x21-\x7e]https?:\/\/)[^\s\p{Z}<>"`\\|])+/giu;
/** What a sentence puts after an address, not of it (what a Markdown reader leaves out too). */
const AFTER = new Set("?!.,:;*_~']}");
/** Where `raw` ends without it: looked for from the end, so that a long run of dots takes no longer than any other text. */
function endOf(raw: string): number {
  let end = raw.length;
  while (end > 0 && AFTER.has(raw[end - 1]!)) end -= 1;
  return end;
}

/** `raw` as a link opens it — the web's own reading (web/src/ui/markdownRules.js `safeHref`): http(s), no user name — or null. */
function hrefOf(raw: string): string | null {
  try {
    const url = new URL((/^www\./i.test(raw) ? `http://${raw}` : raw).replaceAll("&amp;", "&"));
    return (url.protocol === "http:" || url.protocol === "https:") && url.username === "" && url.password === "" ? url.href : null;
  } catch {
    return null;
  }
}

/** Where the bracket closing what the address stands in is, else its end: `(https://a.example/b_(c))` keeps its own pair. */
function closedAt(raw: string): number {
  let open = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === "(") open += 1;
    else if (raw[i] === ")" && --open < 0) return i;
  }
  return raw.length;
}

/**
 * The web addresses of `text`, each where it stands (`at`, `length` in UTF-16 units) and as a link opens it. Where an address ends is a
 * reader's guess — before a full stop, a closing bracket, the Chinese that goes on right after it — so each is given with every end a
 * reader may see: one place more than once, never more of the text than the address and what touches it.
 */
export function addressesIn(text: string): Array<{ at: number; length: number; href: string }> {
  const out: Array<{ at: number; length: number; href: string }> = [];
  for (const match of text.matchAll(ADDRESS)) {
    const raw = match[0];
    const ends = new Set<number>();
    for (const whole of [raw.length, /[^\x21-\x7e]/u.exec(raw)?.index ?? raw.length]) {
      const closed = closedAt(raw.slice(0, whole));
      for (const end of [whole, closed]) for (const cut of [end, endOf(raw.slice(0, end))]) ends.add(cut);
    }
    for (const length of [...ends].sort((a, b) => b - a)) {
      const href = hrefOf(raw.slice(0, length));
      if (href !== null) out.push({ at: match.index, length, href });
    }
  }
  return out;
}

/** What a post asks of what its run was given: whether it had somebody else's text in sight, and whether it was given this address. */
export interface GivenLinks {
  readonly foreign: boolean;
  has(href: string): boolean;
}

/**
 * What a message stores of its links. Written with somebody else's text in sight: `plainLinks`, and where in its text the addresses stand
 * that its run was given word for word (`givenLinks`: `[at, length]` — a place, so that nothing of the text is kept twice). Those can be
 * tapped; any other is shown as text, whole. Written with none in sight: nothing, and its links are links.
 */
export function linkFields(text: string, given: GivenLinks | undefined): { plainLinks?: true; givenLinks?: Array<[number, number]> } {
  if (given?.foreign !== true) return {};
  const places = addressesIn(text)
    .filter(({ href }) => given.has(href))
    .map(({ at, length }): [number, number] => [at, length]);
  return { plainLinks: true, ...(places.length > 0 ? { givenLinks: places } : {}) };
}

/** A stored `givenLinks` as a reader is sent it: the addresses, read out of the text it stands beside. */
export function givenLinksOf(value: unknown, text: string): string[] {
  if (!Array.isArray(value)) return [];
  const out = new Set<string>();
  for (const place of value) {
    const [at, length] = Array.isArray(place) ? (place as unknown[]) : [];
    if (!Number.isSafeInteger(at) || !Number.isSafeInteger(length) || (at as number) < 0) continue;
    const href = hrefOf(text.slice(at as number, (at as number) + (length as number)));
    if (href !== null) out.add(href);
  }
  return [...out];
}
