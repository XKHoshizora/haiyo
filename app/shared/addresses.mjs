// The web addresses a text writes out: with a scheme (`https://a.example/b`) or, as people type them, without (`example.org/books`,
// `www.example.org`). One rule for all who read one: the web client, which makes them links in a person's message (ui/MentionText.jsx) and
// in an Agent's reply (ui/markdownPipeline.js), and the service, which decides which links of a reply open anything
// (app/service/src/messages/links.ts). What the page opens is exactly what the service has seen: written-address-cases.json, which the
// tests of both read.
//
// Where it ends: Chinese and Japanese put no space around an address, so it goes on only through ASCII and the letters of other scripts,
// and stops at Han, kana, hangul and at every mark that is not ASCII (，。、）」“…) — `https://example.org/books，很好`, `www.example.org的首页`.
// An address copied from a browser holds such letters percent-encoded. A full stop, a comma, a bracket that closes what stands around it
// are the sentence's.
//
// Without a scheme it has to look like nothing else a chat holds: a file (`report.md`, `main.cc`), a version (`1.2.3`), a name in code
// (`logger.info`, `java.io`), an e-mail address. So its ending is one of these lists', and nothing that would make it part of a longer
// name touches it.

/** Endings that are hardly ever anything else. */
const ENDINGS = "com|net|org|edu|gov|cn|hk|tw|jp|kr|sg|uk|us|eu|de|fr|nl|ch|ca|au|ru|ai|co|tv|xyz|biz|vip|ltd|wang|club";
/** Endings that are also words of programs and files: an address only with a path after them (`t.me/haiyo`) or `www.` before. */
const WORDS = "io|dev|app|me|cc|info|top|site|online|store|shop|tech|cloud|link|wiki|blog|news|page|live|pro|fun|space|ink|art|website|world";

const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
/** The letters an address stops at, and the blocks of their marks and full-width forms. */
const EAST_ASIAN = "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}\\p{Script=Bopomofo}\\u3000-\\u30ff\\uff00-\\uffef";
/** One character of an address: no quote, no bracket of a tag or a list, no table's bar, no backslash. */
const PART = `(?:[!#$%&'()*+,\\-./:;=?@^_{}~]|(?![${EAST_ASIAN}])[\\p{L}\\p{M}\\p{Nd}])`;
const SCHEME = "https?://";
/** (One without a scheme stops where one with a scheme begins: `writtenAddresses`.) */
const BARE_PART = `(?:(?!${SCHEME})${PART})`;
const ADDRESS = new RegExp(
  `(?<![a-z])${SCHEME}${PART}+` +
    `|(?<![\\p{Script=Latin}\\p{Script=Greek}\\p{Script=Cyrillic}\\p{N}@./\\\\:$#%&+=\`-]|[\\p{L}\\p{N}]_)` +
    `(?:www\\.${BARE_PART}+|(?:${LABEL}\\.)+(?:(?:${ENDINGS})|(?:${WORDS})(?=(?::[0-9]{1,5})?/))` +
    `(?![\\p{Script=Latin}\\p{N}_@-]|\\.[a-z0-9])(?::[0-9]{1,5}(?![0-9]))?(?:[/?#]${BARE_PART}*)?)`,
  "giu",
);
/** What a sentence puts after an address, not of it (what a Markdown reader leaves out too). */
const AFTER = /[?!.,:;*_~'\]}]+$/u;
/** `www.` and a whole name after it: not `www.anna`. */
const WWW = /^www\.(?:[^./?#:]+\.)+[^./?#:]{2}/iu;
const WITH_SCHEME = /^https?:\/\//i;

/** Where the bracket closing what the address stands in is, else its end: `(https://a.example/b_(c))` keeps its own pair. */
export function closedAt(raw) {
  let open = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === "(") open += 1;
    else if (raw[i] === ")" && --open < 0) return i;
  }
  return raw.length;
}

/**
 * What a link opens for an address as it is written: `http://` before one without a scheme, as GFM opens `www.…`; `&amp;`, which Markdown
 * reads as `&`, as that. Null when it is no address after all, or holds a user's name.
 */
export function hrefOf(raw) {
  try {
    const url = new URL((WITH_SCHEME.test(raw) ? raw : `http://${raw}`).replaceAll("&amp;", "&"));
    return (url.protocol === "http:" || url.protocol === "https:") && url.username === "" && url.password === "" ? url.href : null;
  } catch {
    return null;
  }
}

/** The addresses of `text` in order: where each stands (`at`, `length` in UTF-16 units) and what a link of it opens (`href`). */
export function writtenAddresses(text) {
  const out = [];
  if (typeof text !== "string") return out;
  for (const match of text.matchAll(ADDRESS)) {
    const raw = match[0].slice(0, closedAt(match[0])).replace(AFTER, "");
    if (!WITH_SCHEME.test(raw)) {
      // `example.org/?to=https://…` is the beginning of an address that goes on: Markdown reads the second one, so that one is the link.
      const end = match.index + match[0].length;
      if (WITH_SCHEME.test(text.slice(end, end + 8)) || (/^www\./i.test(raw) && !WWW.test(raw))) continue;
    }
    const href = hrefOf(raw);
    if (href !== null) out.push({ at: match.index, length: raw.length, href });
  }
  return out;
}
