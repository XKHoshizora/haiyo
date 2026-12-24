import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";
import { AppError } from "../errors.ts";

/**
 * What people write is locked where it lies (docs/design/2026-12-23-sealed-at-rest.md): the lock itself. `seal` turns words into a
 * token that stands exactly where the words stood; the service's database client (door.ts) locks what goes into a locked column and opens
 * every token it reads. Nothing here touches the database, and nothing here ever puts a key or a word in an error or a log.
 *
 * A token: a mark nobody types, `t` (words) or `j` (a whole value kept as one piece), the number of the key, a dot, then nonce, tag
 * and ciphertext in base64url, and an end mark. All of it is plain characters to Postgres, JSON and an array's literal, so a token can
 * stand in the middle of a string and be glued to others by SQL.
 *
 * The three signs are noncharacters, which Unicode keeps for a program's own use: no encoding, font or keyboard gives one, and text that
 * is typed or read loses them where it is cleaned (schemas.ts). A private-use character would not do: old encodings have their own there.
 */
export const MARK = "\uFDD0";
const END = "\uFDD1";
/** Stands behind what is shown for a token that did not open. The client refuses the two together: see `refuseUnopened`. */
export const UNOPENED_MARK = "\uFDD2";
const SENTENCE = "（这段内容打不开了）";
/** What a reader sees where words did not open (a one-piece value is absent instead). */
export const UNOPENED = `${SENTENCE}${UNOPENED_MARK}`;
/** Whether everything in a text or a JSON value that was read did open. One that did not is left as it lies: a key put back may still open it. */
export const didOpen = (value: unknown): boolean => !(typeof value === "string" ? value : (JSON.stringify(value) ?? "")).includes(UNOPENED);
/**
 * `value` with the sentence for good where words did not open, which can be written. For the one entry that has to lose somebody's words or
 * name: what nobody can read may hold them, so it goes, and a key put back does not bring it back.
 */
export const givenUp = <T>(value: T): T => (didOpen(value) ? value : (JSON.parse(JSON.stringify(value).replaceAll(UNOPENED_MARK, "")) as T));
/**
 * Whether a text says that something did not open, with the mark or without: a model writes the sentence as it read it, and a form sends it
 * back cleaned. For where such a text would stand for the words themselves; a chat may quote the sentence as it likes.
 */
export const saysUnopened = (text: string): boolean => text.includes(SENTENCE);
/** Whether `given` is `stored` as a form that showed it sends it back: the very words, or, where they did not open, the sentence for them. */
export const sentBack = (given: string | null, stored: string | null): boolean => given === stored || (stored !== null && !didOpen(stored) && given?.trim() === SENTENCE);
/** A text without the two marks: somebody typed them, or it quotes a sentence for words that did not open. (An end mark alone says nothing.) */
const unsigned = (text: string): string => text.replace(/[\uFDD0\uFDD2]/g, "");

const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

/**
 * Written behind the mark by `seal` and taken off by the client: only this process can make a token the client lets in. Somebody with a
 * stolen backup could otherwise paste a token from it into their own name and have the service open it for them.
 */
const OWN = randomBytes(16).toString("base64url");

/** A whole token as it is stored: at least one byte of words behind its nonce and tag. The SQL function of migration 177 has the same. */
export const WHOLE_TOKEN = "\\uFDD0[tj][0-9]{1,4}\\.[A-Za-z0-9_-]{39,}\\uFDD1";
const whole = new RegExp(WHOLE_TOKEN, "g");
/** A token or what is left of one that was cut: both are shown as words that do not open, never as a line of letters. */
const anyToken = /\uFDD0([tj])([0-9]{1,4})\.([A-Za-z0-9_-]*)(\uFDD1?)/g;

// ───────── the keys

interface Key {
  words: Buffer;
  files: Buffer;
  hashes: Buffer;
}
/** The keys of `TEXT_KEYS`: every one opens, the last one locks. */
export interface TextKeys {
  readonly locking: number;
  readonly byNumber: ReadonlyMap<number, Key>;
}

/** Each use of a key has a key of its own derived from it, so a value made for one use never opens in the other. */
const derived = (key: Buffer, use: string): Buffer => Buffer.from(hkdfSync("sha256", key, Buffer.alloc(0), use, KEY_BYTES));

/**
 * `TEXT_KEYS`: `1:<32 random bytes in base64>`, more of them behind commas. Its errors name an entry by its place, never what stands
 * in it.
 */
export function parseTextKeys(raw: string): TextKeys {
  const byNumber = new Map<number, Key>();
  let locking = 0;
  raw.split(",").forEach((entry, i) => {
    const m = /^\s*([1-9][0-9]{0,3}):([A-Za-z0-9+/_-]{43}=?)\s*$/.exec(entry);
    const key = m ? Buffer.from(m[2]!, "base64") : null;
    if (!m || key?.length !== KEY_BYTES) throw new Error(`TEXT_KEYS: entry ${i + 1} is not <number>:<32 random bytes in base64> (openssl rand -base64 32)`);
    locking = Number(m[1]);
    if (byNumber.has(locking)) throw new Error(`TEXT_KEYS: the number ${locking} is there twice`);
    byNumber.set(locking, { words: derived(key, "haiyo/words/v1"), files: derived(key, "haiyo/files/v1"), hashes: derived(key, "haiyo/hashes/v1") });
  });
  return { locking, byNumber };
}

/** This process's keys: one site, one ring, whoever makes the pool or writes the words. */
let ring: TextKeys | null = null;
export const useTextKeys = (keys: TextKeys): void => void (ring = keys);
export const haveTextKeys = (): boolean => ring !== null;

/** Whether new words are locked, or only opened (`TEXT_SEAL=read`: known.ts). Asked by the door, for every parameter. */
let locks = true;
export const lockNewWords = (on: boolean): void => void (locks = on);
export const locksNewWords = (): boolean => locks;

/** The keys, for a use that cannot go on without them. */
export function textKeys(): TextKeys {
  if (ring === null) throw new Error("TEXT_KEYS is not set: what people write can be neither locked nor opened");
  return ring;
}
export const lockingKeyNumber = (): number => textKeys().locking;

// ───────── what did not open

/** Called with a key's number and how many tokens of it did not open since the last call. */
type Heard = (key: number, tokens: number) => void;
let heard: Heard | null = null;
const failed = new Map<number, number>();
let said = 0;
const SAY_EVERY_MS = 60_000;

/** Who is told that tokens did not open (the app's log), at most once a minute: a page of them is one event. */
export function onUnopened(tell: Heard | null): void {
  heard = tell;
  said = 0;
  failed.clear();
}

export function countUnopened(key: number): void {
  failed.set(key, (failed.get(key) ?? 0) + 1);
  if (heard === null || Date.now() - said < SAY_EVERY_MS) return;
  said = Date.now();
  for (const [number, tokens] of failed) heard(number, tokens);
  failed.clear();
}

// ───────── one token

const boundTo = (kind: string, key: number): Buffer => Buffer.from(`haiyo/words/v1\u0000${kind}\u0000${key}`, "utf8");

/** One token as `seal` hands it out: with this process's own word behind the mark. */
function token(kind: "t" | "j", plain: string): string {
  const { locking, byNumber } = textKeys();
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", byNumber.get(locking)!.words, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(boundTo(kind, locking));
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return `${MARK}${OWN}${kind}${locking}.${Buffer.concat([nonce, cipher.getAuthTag(), body]).toString("base64url")}${END}`;
}

/** What a token holds, or null when it does not open: another key, cut, or changed. */
function opened(kind: string, number: string, payload: string, end: string): string | null {
  const key = Number(number);
  const bytes = Buffer.from(payload, "base64url");
  const secret = ring?.byNumber.get(key)?.words;
  if (secret && end !== "" && bytes.length > NONCE_BYTES + TAG_BYTES) {
    try {
      const decipher = createDecipheriv("aes-256-gcm", secret, bytes.subarray(0, NONCE_BYTES), { authTagLength: TAG_BYTES });
      decipher.setAAD(boundTo(kind, key));
      decipher.setAuthTag(bytes.subarray(NONCE_BYTES, NONCE_BYTES + TAG_BYTES));
      return decipher.update(bytes.subarray(NONCE_BYTES + TAG_BYTES), undefined, "utf8") + decipher.final("utf8");
    } catch {
      // (Falls through: said below, once, without a word of what it was.)
    }
  }
  countUnopened(key);
  return null;
}

// ───────── locking

/** What `seal` made in this process: the one thing the client lets through with its mark. */
const own = new RegExp(`${MARK}${OWN}[tj][0-9]{1,4}\\.[A-Za-z0-9_-]{39,}${END}`, "g");

/**
 * A text that is about to be stored holds the sentence for words that did not open, with its mark: it was read, and is being written
 * back over words that a restored key could still open. Refused, whoever writes it. (The mark by itself is nobody's sentence: it goes.)
 */
export function refuseUnopened(text: string): void {
  if (text.includes(UNOPENED)) throw new AppError(409, "words_unopened");
}
/** The same for a column of words that is written whole: the sentence alone is what a form sent back, cleaned of its mark. */
export function refuseSentence(text: string): void {
  if (text.trim() === SENTENCE) throw new AppError(409, "words_unopened");
}

/** The open stretches of `text` locked, its own tokens left as they are; white space between two of them is nobody's words. */
function sealAround(text: string): string {
  let out = "";
  let from = 0;
  const stretch = (s: string) => {
    const words = unsigned(s);
    return /[^ \t\r\n]/.test(words) ? token("t", words) : words;
  };
  for (const m of text.matchAll(own)) {
    out += stretch(text.slice(from, m.index)) + m[0];
    from = m.index + m[0].length;
  }
  return out + stretch(text.slice(from));
}

/**
 * `text` locked. The door calls it for every parameter that goes into a locked column; nobody else has to. What it gives carries this
 * process's own word, which the client takes off on the way in, and nobody else may see: it is for a parameter of a statement, nowhere
 * else. Empty stays empty and null stays null, and white space alone is nobody's words and stays too: so a statement that asks whether
 * anything is left when it is trimmed goes on being right. Sealed twice is sealed once.
 */
export function seal(text: string): string;
export function seal(text: string | null): string | null;
export function seal(text: string | null | undefined): string | null | undefined;
export function seal(text: string | null | undefined): string | null | undefined {
  if (text === null || text === undefined || text === "") return text;
  refuseUnopened(text);
  // (A mark somebody pasted goes, as the client drops it from a text that is not locked: the rest stays the gibberish it is.)
  return sealAround(text);
}

/** `value` locked whole, its shape included: one token in its place. For what no statement looks into. */
export function sealPiece(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  const json = JSON.stringify(value);
  if (json === undefined) return undefined;
  // What holds tokens of this process already is locked string by string: what comes out of a token is never opened again.
  if (json.includes(MARK + OWN)) return walk(value, "");
  // A piece opens whole or is absent, so a sentence for words that did not open, in one, is another row's and only quoted: it is kept
  // without its mark, and the reply whose tools read it is not lost.
  return token("j", unsigned(json));
}

/**
 * The keys whose strings stay readable, wherever they stand in a JSON column with words: ids, kinds and times, which statements look
 * for. Every other string is locked, so a key somebody adds next year is locked without their thinking of it. The SQL function of
 * migration 177 has the same list (`public.words_readable_keys`), and tests/words-list.test.ts holds the two together: a key added here
 * needs a migration that writes the function and its indexes again. Never a key somebody's words can stand under.
 */
export const READABLE_KEYS = [
  // who and which
  "actorId",
  "agentId",
  "agentIds",
  "changeId",
  "conversationId",
  "digestId",
  "errandId",
  "file",
  "friendId",
  "id",
  "ledgerId",
  "memberIds",
  "newCreatorId",
  "noteId",
  "ownerId",
  "ownerIds",
  "principalId",
  "proposalId",
  "senderId",
  "speakerId",
  // what kind
  "event",
  "kind",
  "mime",
  "op",
  "repeat",
  "status",
  "type",
  "unkept",
  // when, and which version (a moment)
  "at",
  "expiresAt",
  "saidAt",
  "version",
  // a number of points, kept as text
  "lookOffer",
] as const;
const readable: ReadonlySet<string> = new Set(READABLE_KEYS);
export const isReadableKey = (key: string): boolean => readable.has(key);

/** Keys whose whole value is one piece: what a reply's tools were given and gave, which no statement looks into. */
const ONE_PIECE: ReadonlySet<string> = new Set(["toolCalls", "queries", "material"]);

/**
 * A JSON value with every string in it locked, but those under a key of `READABLE_KEYS` (its list's too): its shape, its keys, its
 * numbers and its flags stay, so whatever a statement asks of the shape goes on working. For a parameter alone, as `seal` is.
 */
export function sealBody<T>(body: T): T {
  return walk(body, "") as T;
}

function walk(value: unknown, key: string): unknown {
  if (typeof value === "string") return readable.has(key) ? value : seal(value);
  if (typeof value !== "object" || value === null) return value;
  // (What JSON would call for by itself — a Date — said first, or its string would be written open.)
  const { toJSON } = value as { toJSON?: unknown };
  if (typeof toJSON === "function") return walk((toJSON as (k: string) => unknown).call(value, key), key);
  if (Array.isArray(value)) return value.map((v) => walk(v, key));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, ONE_PIECE.has(k) ? sealPiece(v) : walk(v, k)]));
}

/** Whether `value`, as it is written, has a string in it that `sealBody` would lock. (The question migration 177's function answers.) */
export function bodyIsOpen(value: unknown, key = ""): boolean {
  if (typeof value === "string") return !readable.has(key) && /[^ \t\r\n]/.test(value.replace(whole, ""));
  if (Array.isArray(value)) return value.some((v) => bodyIsOpen(v, key));
  if (typeof value !== "object" || value === null) return false;
  return Object.entries(value).some(([k, v]) => bodyIsOpen(v, k));
}

// ───────── what must be equal for equal words

const mac = (key: Key, whose: string, of: string): string => createHmac("sha256", key.hashes).update(`${whose}\u0000${of}`, "utf8").digest("base64url");

/**
 * A hash of `of` — words, or a plain hash of them — for where something is found again by being equal, which no two tokens are. A plain hash
 * of words is found out by hashing likely ones; this one is made with a key, and with `whose` it is (an id), so that nobody learns either
 * that two people wrote the same. The number of its key stands before it.
 */
export function keyed(whose: string, of: string): string {
  const { locking, byNumber } = textKeys();
  return `${locking}.${mac(byNumber.get(locking)!, whose, of)}`;
}

/** Whether `stored` is `keyed` of `whose` and `hash`, by any key there is — or that very hash, from before hashes had a key. */
export function isKeyed(stored: string, whose: string, hash: string): boolean {
  const key = ring?.byNumber.get(Number(stored.slice(0, stored.indexOf("."))));
  return stored === hash || (key !== undefined && stored.endsWith(`.${mac(key, whose, hash)}`));
}

// ───────── opening

const ABSENT = Symbol("a piece that did not open");

/** A text with its tokens opened, each once: what comes out of a token is nobody's token. */
export const openText = (text: string): string =>
  text.includes(MARK) ? text.replace(anyToken, (_, kind: string, number: string, payload: string, end: string) => opened(kind, number, payload, end) ?? (kind === "j" ? "" : UNOPENED)) : text;

/**
 * A value the driver parsed, with every token in it opened. `pieces`: it is JSON, where a string that is one whole piece becomes the
 * value it was (absent when it did not open); in a text a piece is its JSON text.
 */
export function openValue(value: unknown, pieces: boolean): unknown {
  const out = openIn(value, pieces);
  return out === ABSENT ? null : out;
}

function openIn(value: unknown, pieces: boolean): unknown {
  if (typeof value === "string") {
    if (!pieces || !value.includes(MARK)) return openText(value);
    const piece = /^\uFDD0j([0-9]{1,4})\.([A-Za-z0-9_-]*)(\uFDD1?)$/.exec(value);
    if (!piece) return openText(value);
    const json = opened("j", piece[1]!, piece[2]!, piece[3]!);
    return json === null ? ABSENT : JSON.parse(json);
  }
  if (Array.isArray(value)) return value.map((v) => openValue(v, pieces));
  // (Rows, dates and buffers the driver made are not looked into: a JSON value and an array hold nothing but plain objects.)
  if (typeof value !== "object" || value === null || Object.getPrototypeOf(value) !== Object.prototype) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    const o = openIn(v, pieces);
    // (`__proto__` as a key of somebody's JSON is a key like any other: defined, never assigned.)
    if (o !== ABSENT) Object.defineProperty(out, openText(k), { value: o, enumerable: true, configurable: true, writable: true });
  }
  return out;
}

// ───────── what the client does to a parameter

const marks = new RegExp(`${MARK}(${OWN})?|${UNOPENED_MARK}`, "g");
/** The mark as JSON may spell it: Postgres makes the character of it when it reads the text as JSON. (Behind `\\\\` it is only letters.) */
const spelled = /(?<!\\)((?:\\\\)*)\\u[fF][dD][dD]0/g;

/**
 * A string as it may go into the database: the word of this process comes off its tokens, and every other mark goes — a whole token's
 * or half of one, which SQL could glue to its other half. Nobody meets an error: what was pasted stays the gibberish it is.
 */
export function admit(text: string): string {
  refuseUnopened(text);
  const signed = text.includes(MARK) || text.includes(UNOPENED_MARK);
  const own = signed ? text.replace(marks, (_, word: string | undefined) => (word === undefined ? "" : MARK)) : text;
  return own.includes("\\u") ? own.replace(spelled, "$1\\ufffd") : own;
}

// ───────── what is still open (the job)

/** A stored text or JSON value, read as it lies, with its whole tokens made this process's own again: `seal` and `sealBody` leave them. */
export const readmitText = (stored: string): string => (stored.includes(MARK) ? stored.replace(whole, (m) => MARK + OWN + m.slice(MARK.length)) : stored);
export function readmitBody(stored: unknown): unknown {
  if (typeof stored === "string") return readmitText(stored);
  if (Array.isArray(stored)) return stored.map(readmitBody);
  if (typeof stored !== "object" || stored === null) return stored;
  return Object.fromEntries(Object.entries(stored).map(([k, v]) => [k, readmitBody(v)]));
}
