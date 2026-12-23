/**
 * The links of an Agent's message (`plainLinks`, `givenLinks`): which of the web addresses in its text a reader can tap. Pure text: what
 * its run had read is worked out by agents/given.ts, and how a link is drawn by web/src/ui/Markdown.jsx.
 */
import { AFTER, closedAt, writtenAddresses } from "../../../shared/addresses.mjs";

/**
 * Where a web address with a scheme or `www.` may stand in a text, as the web client's Markdown reads one: up to white space, a quote, a
 * tag's bracket, a table's bar or a backslash — or to the Chinese right before the next one (`https://a.example/，再看https://b.example/`).
 */
const ADDRESS = /(?:https?:\/\/|(?<![\p{L}\p{N}/._@-])www\.)(?:(?![^\x21-\x7e]https?:\/\/)[^\s\p{Z}<>"`\\|])+/giu;
/** Whether `raw` is one address written without its scheme (`example.org/books`), as the web client makes it a link. */
const isBare = (raw: string): boolean => writtenAddresses(raw).some((a) => a.bare && a.at === 0 && a.length === raw.length);

/** `raw` as a link opens it — the web's own reading (web/src/ui/markdownRules.js `safeHref`): http(s), no user name — or null. */
function hrefOf(raw: string): string | null {
  try {
    const url = new URL((/^www\./i.test(raw) || isBare(raw) ? `http://${raw}` : raw).replaceAll("&amp;", "&"));
    return (url.protocol === "http:" || url.protocol === "https:") && url.username === "" && url.password === "" ? url.href : null;
  } catch {
    return null;
  }
}

/**
 * The web addresses of `text`, each where it stands (`at`, `length` in UTF-16 units) and as a link opens it. Where an address ends is a
 * reader's guess — before a full stop, a closing bracket, the Chinese that goes on right after it — so each is given with every end a
 * reader may see: one place more than once, never more of the text than the address and what touches it. One written without a scheme
 * is the web client's own link (app/shared/addresses.mjs): one end, the one it sees.
 */
export function addressesIn(text: string): Array<{ at: number; length: number; href: string }> {
  const out: Array<{ at: number; length: number; href: string }> = [];
  for (const match of text.matchAll(ADDRESS)) {
    const raw = match[0];
    const ends = new Set<number>();
    for (const whole of [raw.length, /[^\x21-\x7e]/u.exec(raw)?.index ?? raw.length]) {
      const closed = closedAt(raw.slice(0, whole));
      for (const end of [whole, closed]) for (const cut of [end, raw.slice(0, end).replace(AFTER, "").length]) ends.add(cut);
    }
    for (const length of [...ends].sort((a, b) => b - a)) {
      const href = hrefOf(raw.slice(0, length));
      if (href !== null) out.push({ at: match.index, length, href });
    }
  }
  const seen = new Set(out.map((a) => `${a.at} ${a.length}`));
  for (const { at, length, href, bare } of writtenAddresses(text)) if (bare && !seen.has(`${at} ${length}`)) out.push({ at, length, href });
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
