// The web addresses a text writes out: with a scheme (`https://a.example/b`) or, as people type them, without (`example.org/books`,
// `www.example.org`). One rule for all who read one: the web client, which makes them links in a person's message (ui/MentionText.jsx) and
// in an Agent's reply (ui/markdownPipeline.js), and the service, which decides which links of a reply open anything
// (app/service/src/messages/links.ts). What the page opens is exactly what the service has seen: written-address-cases.json, which the
// tests of both read.
//
// Where it ends: Chinese and Japanese put no space around an address. A mark that is not ASCII (，。、）」“…) always ends it. A letter that is
// not ASCII belongs to it only in its path or query and only where a word begins there, after `/ = _ -` or a percent-escape
// (`…/wiki/北京`, `?q=北京&x=1`), and then all that goes on without a space does; anywhere else the address ends before it
// (`https://example.com看看`, `…/books很好`). An accented letter goes on in its word (`…/café`). A host holds none: rather than a link to a
// part of it, there is none (`https://bücher.de`). A full stop, a comma, a bracket that closes what stands around it are the sentence's; so is
// the comma or semicolon between two addresses written without a space (`https://a.example/x,https://b.example/y`), unless the first one holds
// an address already: then it is a list of its own (`https://a.example/?feeds=https://b.example/x,https://c.example/y`).
//
// Without a scheme it has to look like nothing else a chat holds: a file (`report.md`, `main.cc`), a version (`1.2.3`), a name in code or
// of a product (`logger.info`, `java.io`, `ASP.NET`), an e-mail address. So its ending is one of these lists', in small letters where
// nothing but the host is written, and nothing that would make it part of a longer name touches it.
//
// It reads whatever people and files hold, on the service's main thread: every step goes forward, so its time grows with the text alone.
//
// The page makes links of the e-mail addresses too (`writtenLinks`): the service has nothing to decide there, for they open no page.

import { addressRanges } from "./mention-addresses.mjs";

/** Endings that are hardly ever anything else. */
const ENDINGS = "com|net|org|edu|gov|cn|hk|tw|jp|kr|sg|uk|us|eu|de|fr|nl|ch|ca|au|ru|ai|co|tv|xyz|biz|vip|ltd|wang|club";
/** Endings that are also words of programs and files: an address only with a path after them (`t.me/haiyo`) or `www.` before. */
const WORDS = "io|dev|app|me|cc|info|top|site|online|store|shop|tech|cloud|link|wiki|blog|news|page|live|pro|fun|space|ink|art|website|world";

const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
/** Where an address begins: a scheme, `www.`, or a whole host with one of the endings. */
const BEGIN = new RegExp(
  "(?<![a-z])https?://" +
    "|(?<![\\p{Script=Latin}\\p{Script=Greek}\\p{Script=Cyrillic}\\p{N}@./\\\\:$#%&+=`-]|[\\p{L}\\p{N}]_)" +
    `(?:www\\.|(?:${LABEL}\\.)+(?:(?:${ENDINGS})|(?:${WORDS})(?=(?::[0-9]{1,5})?/))` +
    "(?![\\p{Script=Latin}\\p{N}_@-]|\\.[a-z0-9]|[a-z0-9.!$%&'*+=^_`{|}~-]{1,64}@))",
  "giu",
);
const SCHEME = /https?:\/\//iy;
const HAS_SCHEME = /^https?:\/\//i;
/** What a host is written with, a port and (to refuse it) a user's name included; what a path is: no quote, no bracket of a tag or a list, no table's bar, no backslash. */
const IN_HOST = /[a-z0-9_.:@-]/i;
const IN_PATH = /[a-z0-9!#$%&'()*+,\-./:;=?@^_{}~]/i;
const LETTER = /[\p{L}\p{M}\p{Nd}]/u;
/** What would be read as a piece of the host it stands in: an emoji and a character nobody sees too. */
const HOST_LETTER = /[\p{L}\p{M}\p{Nd}\p{So}\p{Cf}]/u;
/** One that goes on in a word of Latin letters. */
const ACCENTED = /(?![\uff00-\uffef])[\p{Script=Latin}\p{M}]/u;
/** A host that is whole, though a letter touches it: one of the endings, or a port. */
const WHOLE_HOST = new RegExp(`(?:\\.(?:${ENDINGS}|${WORDS})|:[0-9]+)[.:]*$`, "i");
/** `www.` and a whole name after it: not `www.anna`. */
const WWW = /^www\.(?:[a-z0-9_-]+\.)+[a-z][a-z0-9-]+(?:[/?#:]|$)/i;
/** What a sentence puts after an address, not of it (what a Markdown reader leaves out too). */
const AFTER = new Set("?!.,:;*_~']}");

/** Where the bracket closing what the address stands in is, else its end: `(https://a.example/b_(c))` keeps its own pair. */
export function closedAt(raw) {
  let open = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === "(") open += 1;
    else if (raw[i] === ")" && --open < 0) return i;
  }
  return raw.length;
}

/** `raw` without what is the sentence's: looked for from the end, so that a long run of dots takes no longer than any other text. */
function withoutAfter(raw) {
  let end = closedAt(raw);
  while (end > 0 && AFTER.has(raw[end - 1])) end -= 1;
  return raw.slice(0, end);
}

/**
 * What a link opens for an address as it is written: `http://` before one without a scheme, as GFM opens `www.…`; `&amp;`, which Markdown
 * reads as `&`, as that. Null when it is no address after all, or holds a user's name.
 */
export function hrefOf(raw) {
  try {
    const url = new URL((HAS_SCHEME.test(raw) ? raw : `http://${raw}`).replaceAll("&amp;", "&"));
    return (url.protocol === "http:" || url.protocol === "https:") && url.username === "" && url.password === "" ? url.href : null;
  } catch {
    return null;
  }
}

const schemeAt = (text, i) => {
  SCHEME.lastIndex = i;
  return SCHEME.test(text);
};

/**
 * Whether the address with a scheme that begins at `i` within another is one of its own: after any letter that is not ASCII, and after what
 * lists put between two when the other one `holds` no address yet.
 */
const isOwn = (text, i, holds) => text[i - 1] > "\x7f" || (!holds && (text[i - 1] === "," || text[i - 1] === ";"));

/**
 * From `at`, where a host begins, to where the address may go on no further: `end`, and whether there is one (`whole`; not when a letter
 * that is not ASCII stands inside its host: `end` is then after all that touches it, so that no part of it is taken for an address).
 * One without a scheme (`bare`) also stops where one with a scheme begins, as any does before one of its own (`isOwn`).
 */
function reach(text, at, bare) {
  let i = at;
  let path = false;
  let wide = false;
  let whole = true;
  let holds = false;
  while (i < text.length) {
    const c = text[i];
    if (c < "\x80") {
      path ||= whole && (c === "/" || c === "?" || c === "#");
      if (!(path || !whole ? IN_PATH : IN_HOST).test(c)) break;
      if ((c === "h" || c === "H") && schemeAt(text, i)) {
        if (bare || isOwn(text, i, holds)) break;
        holds = true;
      }
      i += 1;
      continue;
    }
    const letter = String.fromCodePoint(text.codePointAt(i));
    const inHost = !path && whole;
    if (!(inHost ? HOST_LETTER : LETTER).test(letter)) break;
    const accented = ACCENTED.test(letter);
    if (inHost) {
      if (!accented && WHOLE_HOST.test(text.slice(Math.max(at, i - 32), i))) break;
      whole = false;
    } else if (whole && !accented) {
      wide ||= /(?:[/=_-]|%[0-9a-f]{2})$/i.test(text.slice(Math.max(at, i - 3), i));
      if (!wide) break;
    }
    i += letter.length;
  }
  return { end: i, whole };
}

/** Whether what is written without a scheme, `begun` with `www.` or a whole host, is an address after all. */
function isBareAddress(raw, begun) {
  if (/^www\.$/i.test(begun)) return WWW.test(raw);
  // Nothing but a host: `ASP.NET`, `Co.Ltd`, `Thanks.De` are names and sentences.
  return /[/?#:]/.test(raw) || !/[A-Z]/.test(raw.slice(raw.lastIndexOf(".") + 1));
}

/** The addresses of `text` in order: where each stands (`at`, `length` in UTF-16 units) and what a link of it opens (`href`). */
export function writtenAddresses(text) {
  const out = [];
  if (typeof text !== "string") return out;
  for (BEGIN.lastIndex = 0; ; ) {
    const begin = BEGIN.exec(text);
    if (begin === null) return out;
    const at = begin.index;
    const bare = !HAS_SCHEME.test(begin[0]);
    const { end, whole } = reach(text, bare ? at : at + begin[0].length, bare);
    BEGIN.lastIndex = Math.max(end, at + begin[0].length);
    // `example.org/?to=https://…` is the beginning of an address that goes on: Markdown reads the second one, so that one is the link.
    if (!whole || (bare && schemeAt(text, end))) continue;
    const raw = withoutAfter(text.slice(at, end));
    const href = !bare || isBareAddress(raw, begin[0]) ? hrefOf(raw) : null;
    if (href !== null) out.push({ at, length: raw.length, href });
  }
}

const MAIL_LABEL = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?";
/** An e-mail address as nearly all are written. What touches it and may be a piece of it (`o'brien@…`, `…@github.com:a/b`) makes it none: rather than a letter to somebody else. */
const MAIL = new RegExp(
  "(?<![\\p{Script=Latin}\\p{N}._%+=@/-]|[\\p{Script=Latin}\\p{N}]['&!#$*^{|}~])" +
    `[A-Za-z0-9](?:[A-Za-z0-9._+-]{0,62}[A-Za-z0-9_])?@(?:${MAIL_LABEL}\\.)+[A-Za-z]{2,24}` +
    "(?![\\p{Script=Latin}\\p{N}_@/-]|[.:][A-Za-z0-9])",
  "gu",
);
const WHOLE_MAIL = new RegExp(`^${MAIL.source}$`, "u");

/** The e-mail address a link's target `href` begins a letter to; null for anything else, also with a subject or words to send after it. */
export function mailOf(href) {
  const address = typeof href === "string" && href.startsWith("mailto:") ? href.slice("mailto:".length) : "";
  return WHOLE_MAIL.test(address) ? address : null;
}

/** Everything in `text` that the page makes a link of, in order: its web addresses and its e-mail addresses, but none that is a piece of a web address. */
export function writtenLinks(text) {
  const web = writtenAddresses(text);
  const mails = typeof text === "string" && text.includes("@") ? [...text.matchAll(MAIL)] : [];
  if (mails.length === 0) return web;
  const taken = [...addressRanges(text), ...web.map(({ at, length }) => [at, at + length])].sort((a, b) => a[0] - b[0]);
  let next = 0;
  const free = mails.filter(({ index, 0: address }) => {
    while (next < taken.length && taken[next][1] <= index) next += 1;
    return next === taken.length || taken[next][0] >= index + address.length;
  });
  return [...web, ...free.map(({ index, 0: address }) => ({ at: index, length: address.length, href: `mailto:${address}` }))].sort((a, b) => a.at - b.at);
}
