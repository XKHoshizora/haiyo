// The order of names a person reads: lists of people sorted by the name shown to me (my 备注名 for them, else their own), as the
// platform's collation for the reader's language orders them — Chinese by pinyin, Japanese as the platform orders kana and readings,
// Latin letters among them, numbers by value. Never by account name or by id: for Chinese names that reads as no order at all.
import { ME } from "../data/identities.js";
import { isAgent, nameOf, ownerOf } from "./selectors.js";

/** The reader's language for ordering names: the first Chinese or Japanese one the browser names, else Chinese (the site's language). */
export function collationLanguage(languages = typeof navigator === "undefined" ? [] : navigator.languages ?? [navigator.language]) {
  return (languages ?? []).find((l) => typeof l === "string" && /^(zh|ja)\b/i.test(l)) ?? "zh-CN";
}

let collator = null;
/** One collator for the page (made on first use): base letters, numbers by value. */
export function nameCollator() {
  collator ??= new Intl.Collator(collationLanguage(), { sensitivity: "base", numeric: true });
  return collator;
}

/**
 * For a Chinese reader, the letter a name is filed under, as a contact list's index files it: a Latin name under its first letter, a
 * Chinese one under its pinyin's (found with the collator itself, between the first characters of each letter's syllables — the platform
 * orders Chinese by pinyin, but puts every Latin name after every Chinese one), anything else under 「#」 at the end. A Japanese reader's
 * names keep the platform's own order (kana, then readings): one letter for all.
 */
const LETTERS = "ABCDEFGHJKLMNOPQRSTWXYZ";
const FIRST_OF = "阿八嚓哒妸发旮哈讥咔垃妈拏噢妑七呥仨他屲夕丫帀";
export function indexLetter(name) {
  if (!collationLanguage().toLowerCase().startsWith("zh")) return "";
  const first = Array.from(String(name ?? "").trim())[0] ?? "";
  if (/^[a-z]$/i.test(first)) return first.toUpperCase();
  if (!/^\p{Script=Han}$/u.test(first)) return "#";
  const compare = nameCollator().compare;
  let letter = "#";
  for (let i = 0; i < LETTERS.length; i += 1) if (compare(first, FIRST_OF[i]) >= 0) letter = LETTERS[i];
  return letter;
}
const letterRank = (letter) => (letter === "" ? 0 : letter === "#" ? 99 : LETTERS.indexOf(letter) + 1);

/** `ids` sorted by the name shown for each: by its index letter, then as the collator orders them (ties by id, so the order is stable). */
export function byShownName(state, ids) {
  const compare = nameCollator().compare;
  const keyed = ids.map((id) => {
    const name = nameOf(state, id);
    return { id, name, rank: letterRank(indexLetter(name)) };
  });
  keyed.sort((a, b) => a.rank - b.rank || compare(a.name, b.name) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return keyed.map((k) => k.id);
}

/**
 * A group's members as 群资料 lists them (the owner's ruling, 2026-12-16): me first, then the creator, then the other people by name;
 * each Agent right after its owner (by name, when an owner has several), and an Agent whose owner is not a member at the end, by name.
 */
export function groupMemberOrder(state, ids, creatorId) {
  const present = new Set(ids);
  const isAgentId = (id) => isAgent(state, id);
  const people = ids.filter((id) => !isAgentId(id));
  const agents = ids.filter(isAgentId);
  const head = [ME, creatorId].filter((id, i, all) => id && present.has(id) && !isAgentId(id) && all.indexOf(id) === i);
  const rest = byShownName(state, people.filter((id) => !head.includes(id)));
  const out = [];
  for (const person of [...head, ...rest]) {
    out.push(person);
    out.push(...byShownName(state, agents.filter((a) => ownerOf(state, a) === person)));
  }
  out.push(...byShownName(state, agents.filter((a) => !present.has(ownerOf(state, a)) || isAgentId(ownerOf(state, a)))));
  return out;
}

