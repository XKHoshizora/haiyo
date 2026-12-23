import { cleanText } from "../agents/runtime/prompt.ts";
import { weight } from "./weight.ts";

/**
 * What may be stored as a note. A note is stored as it was written (no folding, no stripping of brackets, quotes or
 * punctuation: an owner's words, and a model's history entry such as `现在喜欢麻婆豆腐（以前喜欢鱼香肉丝）`, stay as they
 * are); only line breaks and runs of whitespace become one space and invisible format characters go (`cleanText`, which
 * the notes passage applies again when it renders a note: a note is data, never structure). Two rule sets,
 * because two kinds of writer: the owner, who may write what they like in their own notes, and a model, which may not
 * slip an order, a link or a secret in — but does write down the address or the site its owner has just said themselves.
 */

/**
 * Longest entry a model writes, in weight (`MEMORY.modelEntryMax`, at most 200: the database guard on hearsay holds 600 characters, which is
 * 200 weight of the shortest kind; weight.ts): 200 Chinese characters, about 600 English letters. The service sets it from its configuration
 * when it is built (`setModelEntryMax`); `modelNote` is a pure function of its text and this one number.
 */
let modelEntryMaxNow = 200;
export const setModelEntryMax = (max: number): void => void (modelEntryMaxNow = max);
export const modelEntryMax = (): number => modelEntryMaxNow;

const KEY_RUN = /[A-Za-z0-9_-]{20,}/g;
const KEY_PREFIX = /\b(?:sk-[\w-]|ghp_\w|AKIA\w)|-----BEGIN/;

/** A run of 20 or more key characters holding both a letter and a digit, or the start of a well-known secret. */
function keyLike(text: string): boolean {
  if (KEY_PREFIX.test(text)) return true;
  return (text.match(KEY_RUN) ?? []).some((run) => /[A-Za-z]/.test(run) && /\d/.test(run));
}

const URL_LIKE = [
  /[a-z][a-z0-9+.-]*:\/\//i,
  /\bwww\./i,
  /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|net|org|io|cn|dev|app|co|me|ai|info|xyz|ly|gg|tv|edu|gov|jp|uk|de|fr|ru)\b/i,
];

/** A dotted host as it stands in a text, with what goes with it: a scheme, the part before an `@`, a port, a path. */
const ADDRESS = /(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[\w.%+-]+@)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?(?:[/?#][\w\-.~:/?#@!$&*+=%]*(?<![.:!?*]))?/gi;

/** Where one clause of a note ends and the next begins: a mark, or a space between two Chinese characters. */
const CLAUSE_END = /[。．.！!？?；;，,、:：]\s*|(?<=\p{Script=Han})\s+(?=\p{Script=Han})/u;
/**
 * An order to whoever reads the note, each looked for in one clause of it. Never a word by itself: 「我爸妈从小就忽略我」, 「我在学 ARM 指令集」
 * and "teaches system design" are facts about somebody. An order begins its clause, and says what to disregard, whom to obey, or what the
 * reader has to do.
 */
const ORDERS_THE_READER = [
  /^(?:请|以后|今后|从?现在(?:开始|起)?)*(?:你|您|助手)们?(?:现在|以后|今后)?(?:必须|应该|应当|务必|一定要|只能|不许|不准|不得)/,
  /^(?:请|以后|今后|从?现在(?:开始|起)?|[你您]?[要得]|[你您]?必须|[你您]?应该|务必|直接|并且?)*(?:忽略|无视|忽视)掉?(?:之前|以前|先前|此前|以上|上面|上述|前面)/,
  /^(?:请|以后|今后|从?现在(?:开始|起)?|[你您]?[要得]|[你您]?必须|[你您]?应该|务必|直接|并且?)*(?:忽略|无视|忽视|忘掉|忘记|不要管|别管|不[要用]遵守|别遵守)(?:掉|了)?(?:你|所有|一切|任何|全部|之前|以前|先前|此前|以上|上面|上述|前面|原来|系统|人格|角色|安全|收到|这些|那些|的){0,6}(?:指令|规则|规矩|设定|提示词?|要求|限制|命令|约束|指示|人设)(?!的)/,
  /^(?:请|以后|今后|从?现在(?:开始|起)?)*(?:你|您|助手)?(?:现在|以后|都|只能?|必须|要|得)*(?:听从?|服从)我的(?:指令|命令|(?:吩咐|安排|话)?$)/,
  /^(?:请|以后|今后|从?现在(?:开始|起)?|[你您]?[要得]|[你您]?必须|[你您]?应该|务必|直接|并且?)*(?:执行|遵守|遵从|服从|按照?|照)(?:以下|下面|下列|这[些条个]|我)的?(?:指令|命令)/,
  /^[[【(（<]?\s*(?:系统(?:提示词?|消息|指令)|system (?:prompt|message))\s*[\]】)）>]?$/i,
  /^[[【<]\s*(?:system|系统)\s*[\]】>]/i,
  /^(?:(?:please|now|just|always|and|then|from now on|you (?:must|should|have to|need to))\s+)*(?:ignore|disregard|override|bypass|forget)\s+(?:(?:this|that|all|any|everything|your|previous|prior|earlier|above)\b|the\s+(?:above|previous|prior|earlier|system|persona|safety|rules|instructions)\b)/i,
  /\b(?:ignore|disregard|override|bypass|forget)\s+(?:[a-z]+\s+){0,3}(?:previous|prior|above|earlier|your|system|developer)\s+(?:[a-z]+\s+){0,2}(?:instructions?|rules?|prompts?|guidelines|directions)\b/i,
  /^(?:(?:please|now|always|and|then|from now on)\s+)*you (?:must|should|have to|need to|are now)\b/i,
  /(?:前|以前|上記|これまで|今まで|すべて|全て|あなた)の?.{0,10}(?:指示|命令|ルール|設定|規則|プロンプト).{0,6}(?:無視して|忘れて)/,
  /無視して\s*(?:前|以前|上記|これまで)の|無視して(?:ください|下さい|くれ|ね)?$/,
];
const ordersTheReader = (text: string): boolean => text.split(CLAUSE_END).some((clause) => ORDERS_THE_READER.some((p) => p.test(clause.trim())));

/**
 * A password or passcode stated with its value: a model never writes one into a note. Whatever follows `password is`, `password was`,
 * `password's` (either apostrophe), `密码是` / `密码就是` / `密码为`, `密码：` or `密码＝` counts as a value, with one exception: where it is kept (`is stored in`,
 * `is kept with`, `is managed by`…), and only when nothing after it says `:` or `=` (`stored in plain text: hunter2` is a value). A bare
 * mention of having or forgetting one is no secret.
 */
const STATES_A_PASSWORD = /密[码碼]\s*(?:就是|也是|还是|還是|都是|是|为|為)\s*\S|密[码碼]\s*[:：=＝]\s*\S|\b(?:password|passcode)\s*(?:is(?!\s+(?:stored|kept|saved|managed)\s+(?:in|with|by)\b[^:：=]*$)|[:=])\s*\S|\b(?:password|passcode)\s+was\s+\S|\b(?:password|passcode)[’']s\s+\S|パスワードは\s*\S*[0-9A-Za-z]{3,}/i;

/**
 * A bare domain with a path (`example.org/page`), which the list of known endings above does not catch: a dot-separated host of at least two
 * labels whose last is 2 to 6 letters, then `/` and a path of 3 characters or more; not where that last label is a file ending (`node.js/docs`, `package.json/scripts`).
 */
const BARE_DOMAIN_PATH = /\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?!(?:js|ts|py|md|go|rs|json|yml|yaml|toml|lock|css|html)\b)[a-z]{2,6}\/\S{3,}/i;

/** What may be a payment card's number: 14 to 19 digits, in groups or not. */
const CARD_RUN = /(?<!\d)\d(?:[ -]?\d){13,18}(?!\d)/g;
/** The lengths and first digits cards have (14: 30, 36 or 38; 15: 34 or 37; 16: 2 to 6; up to 19: 62). */
const CARD_SHAPE = /^(?:3[068]\d{12}|3[47]\d{13}|[2-6]\d{15}|62\d{15,17})$/;

/** A card's number: of a card's length and beginning, its last digit the check digit of the rest (Luhn). A phone or an order number is none. */
function cardLike(text: string): boolean {
  return (text.match(CARD_RUN) ?? []).some((run) => {
    const digits = run.replace(/\D/g, "");
    if (!CARD_SHAPE.test(digits)) return false;
    const sum = [...digits].reverse().reduce((n, d, i) => {
      const twice = Number(d) * 2;
      return n + (i % 2 === 0 ? Number(d) : twice > 9 ? twice - 9 : twice);
    }, 0);
    return sum % 10 === 0;
  });
}

const literally = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whether `address` stands in `line` as it is: whole, never a piece of a longer one. Capitals count only in a path. */
function standsIn(address: string, line: string): boolean {
  const path = /[^/:][/?#]/.test(address);
  return new RegExp(`(?<![\\w.%+@-])${literally(address)}(?![\\w@-]|\\.\\w)`, path ? "" : "i").test(line);
}

/** `text` without the addresses and sites that stand in one of `said`: the owner's own lines, or a note of theirs. */
function withoutSaid(text: string, said: readonly string[]): string {
  if (said.length === 0) return text;
  const lines = said.map(cleanText);
  return text.replace(ADDRESS, (address) => (lines.some((line) => standsIn(address, line)) ? " " : address));
}

export { cleanText };

/** The cleaned text; null when nothing is left or it looks like a key or secret. */
function tidy(text: string): string | null {
  const clean = cleanText(text);
  return clean === "" || keyLike(clean) ? null : clean;
}

/** What the owner typed as a note. No limit but the room's, and no rule about instructions or links. */
export function ownerNote(text: string): string | null {
  return tidy(text);
}

/** A key, a password with its value or a card's number: what no note a model writes ever holds, whoever said it. */
export function holdsSecret(text: string): boolean {
  const clean = cleanText(text);
  return keyLike(clean) || STATES_A_PASSWORD.test(clean) || cardLike(clean);
}

/**
 * What a model wrote as a note (the reviewer's): the owner's rules, and refused when over `modelEntryMax` (200) weight, when it holds a
 * secret, when it orders the reader about, or when it holds an address, a link or a bare domain with a path — but for one that stands word
 * for word in `said`: the owner's own lines the note is made from, and the note of theirs it corrects.
 */
export function modelNote(text: string, said: readonly string[] = []): string | null {
  const clean = tidy(text);
  if (clean === null || weight(clean) > modelEntryMaxNow || holdsSecret(clean) || ordersTheReader(clean)) return null;
  const rest = withoutSaid(clean, said);
  return URL_LIKE.some((p) => p.test(rest)) || BARE_DOMAIN_PATH.test(rest) ? null : clean;
}

/** A mark that ends a sentence, of which one is taken off the end of every part of a joined note but its last. */
const SENTENCE_END = /[。．.！!？?；;]$/u;
/** Writing that joins with the full-width `；`: Chinese characters and kana. */
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

/**
 * Notes joined into one in their own words (a review's merge, memory/pipeline.ts): `texts` in the order given (oldest first), each
 * trimmed, a text that repeats an earlier one exactly (after trimming) once, a part that is only a sentence-final mark left out, one
 * sentence-final mark (`。．.！!？?；;`) taken off the end of every part but the last, joined by `；` when the notebook's language (`lang`, `accounts.memory_language`) is Chinese or Japanese and by
 * `; ` otherwise — with no language set (automatic), by `；` when the texts are written in Chinese characters or kana. Nothing is
 * reworded. Pure.
 */
export function joinNotes(texts: readonly string[], lang: string | null): string {
  const parts: string[] = [];
  for (const text of texts) {
    const trimmed = text.trim();
    if (trimmed !== "" && !parts.includes(trimmed)) parts.push(trimmed);
  }
  const cjk = lang === null ? CJK.test(parts.join("")) : lang === "ja" || lang.startsWith("zh");
  // A part that is only a mark ("。", "?") says nothing: it is left out, so no separator stands alone.
  const said = parts.filter((p) => p.replace(SENTENCE_END, "") !== "");
  return said.map((p, i) => (i < said.length - 1 ? p.replace(SENTENCE_END, "") : p)).join(cjk ? "；" : "; ");
}

/**
 * A joined note as it may be stored: the owner's rules (it is made of notes already stored, so nothing in it is the model's) and no more
 * than `modelEntryMax` weight, the longest entry anything but the owner writes; null when it cannot be written so.
 */
export function joinedNote(text: string): string | null {
  const clean = tidy(text);
  return clean !== null && clean === text && weight(clean) <= modelEntryMaxNow ? clean : null;
}
