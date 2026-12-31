/**
 * The links of an Agent's message (`plainLinks`, `givenLinks`): which of the web addresses in its text a reader can tap. Pure text: what
 * its run had read is worked out by agents/given.ts, and how a link is drawn by web/src/ui/Markdown.jsx.
 */
import { closedAt, hrefOf, writtenAddresses } from "../../../shared/addresses.mjs";

/** Where Markdown is told an address, which it then opens whole, whatever letters it holds: `[菜单](https://a.example/菜单)`, `<https://…>`. */
const TARGET = /(?<=\]\([ \t]*<?)https?:\/\/[^\s<>]+|(?<=<)https?:\/\/[^\s<>]+(?=>)/giu;

/**
 * The web addresses of `text`, each where it stands (`at`, `length` in UTF-16 units) and as a link opens it: those written out, by the rule
 * the web client makes links by (app/shared/addresses.mjs), and the targets of Markdown's own links.
 */
export function addressesIn(text: string): Array<{ at: number; length: number; href: string }> {
  const targets = [...text.matchAll(TARGET)].flatMap(({ 0: raw, index: at }) => {
    const length = closedAt(raw);
    const href = hrefOf(raw.slice(0, length));
    return href === null ? [] : [{ at, length, href }];
  });
  const told = new Set(targets.map((t) => t.at));
  return [...targets, ...writtenAddresses(text).filter((a) => !told.has(a.at))];
}

/** The first web address of `text`, as it is written there; null when there is none. */
export function firstAddress(text: string): string | null {
  const first = addressesIn(text).reduce<{ at: number; length: number } | null>((a, b) => (a !== null && a.at <= b.at ? a : b), null);
  return first && text.slice(first.at, first.at + first.length);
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
    const written = text.slice(at as number, (at as number) + (length as number));
    const href = /^https?:/i.test(written) ? hrefOf(written) : writtenAddresses(written).find((a) => a.at === 0 && a.length === written.length)?.href;
    if (href != null) out.add(href);
  }
  return [...out];
}
