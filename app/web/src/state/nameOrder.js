// The order of names a person reads: lists of people sorted by the name shown to me (my 备注名 for them, else their own), as the
// platform's collation for the reader's language orders them — Chinese by pinyin, Japanese as the platform orders kana and readings,
// Latin letters among them, numbers by value. Never by account name or by id: for Chinese names that reads as no order at all.
import { ME } from "../data/identities.js";
import { isAgent, nameOf, ownerOf } from "./selectors.js";

/** The reader's language for ordering names: the first Chinese or Japanese one the browser names, else Chinese (the site's language). */
export function collationLanguage(languages = typeof navigator === "undefined" ? [] : navigator.languages ?? [navigator.language]) {
  return (languages ?? []).find((l) => typeof l === "string" && /^(zh|ja)\b/i.test(l)) ?? "zh-CN";
}

/**
 * The locale the collator is asked for: Chinese by pinyin, said explicitly (`-u-co-pinyin`) — zh-TW and zh-HK collate by stroke otherwise,
 * and every name would be filed under one letter; any other language as it is.
 */
export function collationLocale(language = collationLanguage()) {
  const base = String(language).split("-u-")[0];
  return /^zh\b/i.test(base) ? `${base}-u-co-pinyin` : base;
}

let collator = null;
/** One collator for the page (made on first use): base letters, numbers by value. */
export function nameCollator() {
  collator ??= new Intl.Collator(collationLocale(), { sensitivity: "base", numeric: true });
  return collator;
}

/**
 * For a Chinese reader, the letter a name is filed under, as a contact list's index files it: a Latin name under its first letter, a
 * Chinese one under its pinyin's (found with the collator itself, between the first characters of each letter's syllables — the platform
 * orders Chinese by pinyin, but puts every Latin name after every Chinese one), anything else under 「#」 at the end. A Japanese reader's
 * names keep the platform's own order (kana, then readings): one letter for all.
 */
/** The letters a pinyin syllable can start with (no I, U or V), each with the first character of its syllables. */
const LETTERS = "ABCDEFGHJKLMNOPQRSTWXYZ";
const FIRST_OF = "阿八嚓哒妸发旮哈讥咔垃妈拏噢妑七呥仨他屲夕丫帀";
/** Every letter a name can be filed under, in order: a Latin name may start with I, U or V (Ian, Uma, Vera). */
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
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
const letterRank = (letter) => (letter === "" ? 0 : letter === "#" ? 99 : ALPHABET.indexOf(letter) + 1);

/** `rows` ({id, name…}) sorted by their `name`: by its index letter, then as the collator orders them (ties by id, so the order is stable). */
export function rowsByName(rows) {
  const compare = nameCollator().compare;
  return rows
    .map((row) => ({ row, rank: letterRank(indexLetter(row.name)) }))
    .sort((a, b) => a.rank - b.rank || compare(a.row.name, b.row.name) || (a.row.id < b.row.id ? -1 : a.row.id > b.row.id ? 1 : 0))
    .map((k) => k.row);
}

/** `ids` sorted by the name shown for each (`rowsByName`). */
export const byShownName = (state, ids) => rowsByName(ids.map((id) => ({ id, name: nameOf(state, id) }))).map((row) => row.id);

/**
 * A group's members as 群资料 lists them (the owner's ruling, 2026-12-16): me first, then the creator, then the other people by
 * name; each Agent right after its owner (by name, when an owner has several), and an Agent whose owner is not a member at the end, by name.
 * `owners`: id → owner of Agents this page knows only from the conversation (an Agent group's, `conv.social.agents`), beside the held ones.
 */
export function groupMemberOrder(state, ids, creatorId, owners = null) {
  const present = new Set(ids);
  const isAgentId = (id) => Boolean(owners?.has(id)) || isAgent(state, id);
  const ownerOfId = (id) => (owners?.has(id) ? owners.get(id) : ownerOf(state, id));
  const people = ids.filter((id) => !isAgentId(id));
  const agents = ids.filter(isAgentId);
  const head = [ME, creatorId].filter((id, i, all) => id && present.has(id) && !isAgentId(id) && all.indexOf(id) === i);
  const rest = byShownName(state, people.filter((id) => !head.includes(id)));
  const out = [];
  for (const person of [...head, ...rest]) {
    out.push(person);
    out.push(...byShownName(state, agents.filter((a) => ownerOfId(a) === person)));
  }
  out.push(...byShownName(state, agents.filter((a) => !present.has(ownerOfId(a)) || isAgentId(ownerOfId(a)))));
  return out;
}

/**
 * The one order of a group's members, however the group began: `ids` (its members by default)
 * in `groupMemberOrder`, with the creator and the owners of an Agent group's Agents as the conversation says them (my own id read as me).
 */
export function groupMembers(state, conv, ids = conv.members) {
  const me = state.account?.id ?? null;
  const owners = new Map((conv.social?.agents ?? []).map((a) => [a.id, a.ownerId && a.ownerId === me ? ME : a.ownerId]));
  const creator = conv.creatorId ?? conv.memberRoles?.find((m) => m.isCreator)?.id ?? null;
  return groupMemberOrder(state, ids, creator && creator === me ? ME : creator, owners);
}
