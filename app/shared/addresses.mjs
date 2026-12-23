// The web addresses a text writes out: with a scheme (`https://a.example/b`) or, as people type them, without (`example.org/books`,
// `www.example.org`). Read by the web client, which makes them links, and by the service, which decides which links of an Agent's reply
// open anything (app/service/src/messages/links.ts): both must see the same ones.
//
// Without a scheme it has to look like nothing else a chat holds: a file (`report.md`, `main.cc`), a version (`1.2.3`), a name in code
// (`logger.info`, `java.io`), an e-mail address. So its ending is one of these lists', and nothing that would make it part of a longer
// name touches it. Chinese may stand right before and after it (去example.org看看); it ends where the Chinese begins.

/** Endings that are hardly ever anything else. */
const ENDINGS = "com|net|org|edu|gov|cn|hk|tw|jp|kr|sg|uk|us|eu|de|fr|nl|ch|ca|au|ru|ai|co|tv|xyz|biz|vip|ltd|wang|club";
/** Endings that are also words of programs and files: an address only with a path after them (`t.me/haiyo`) or `www.` before. */
const WORDS = "io|dev|app|me|cc|info|top|site|online|store|shop|tech|cloud|link|wiki|blog|news|page|live|pro|fun|space|ink|art|website|world";

const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
/** What an address is written with after its host: ASCII, without quotes, brackets of a tag or a list, a table's bar, a backslash. */
const REST = "[!#$%&'()*+,\\-./0-9:;=?@A-Z_a-z~]*";
const ADDRESS = new RegExp(
  `(?<![a-z0-9+.-])https?://${REST}` +
    `|(?<![\\p{Script=Latin}\\p{Script=Greek}\\p{Script=Cyrillic}\\p{N}_@./\\\\:$#%&+=~\`-])` +
    `(?:www\\.(?:${LABEL}\\.)+[a-z]{2,24}|(?:${LABEL}\\.)+(?:(?:${ENDINGS})|(?:${WORDS})(?=(?::[0-9]{1,5})?/)))` +
    `(?![\\p{Script=Latin}\\p{N}_@-]|\\.[a-z0-9])(?::[0-9]{1,5}(?![0-9]))?(?:[/?#]${REST})?`,
  "giu",
);
/** What a sentence puts after an address, not of it (what a Markdown reader leaves out too). */
export const AFTER = /[?!.,:;*_~'\]}]+$/u;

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
 * The addresses of `text` in order, each where it stands (`at`, `length` in UTF-16 units), as a link opens it (`href`; `http://` for one
 * without a scheme, as GFM opens `www.…`) and whether it was written without a scheme (`bare`).
 */
export function writtenAddresses(text) {
  const out = [];
  if (typeof text !== "string") return out;
  for (const match of text.matchAll(ADDRESS)) {
    const raw = match[0].slice(0, closedAt(match[0])).replace(AFTER, "");
    const bare = !/^https?:/i.test(raw);
    try {
      const url = new URL(bare ? `http://${raw}` : raw);
      if (url.username === "" && url.password === "") out.push({ at: match.index, length: raw.length, href: url.href, bare });
    } catch {
      // Not an address after all (a port past the last one).
    }
  }
  return out;
}
