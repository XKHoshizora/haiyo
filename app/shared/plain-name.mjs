/**
 * A name as people say and type it: 「小林」 for the friend who goes by 「小林🌸」. The signs in a name that are no letters or digits (emoji,
 * stars, hearts, their joined and coloured kinds, the wave some put behind a name) are not looked at when somebody is looked for by name:
 * by the service (errands/resolve.ts, agents/tell/tool.ts, principals/remarks.ts) and by the page's searches.
 */
const SIGN = String.raw`[\p{So}\p{Extended_Pictographic}\p{Emoji_Modifier}\u{20E3}~\u{FF5E}\u{301C}]`;
/** (A sign that is written out in letters or digits by the fold, like ㊙ or ℃, is one of those.) */
const isLetters = (c) => /[\p{L}\p{N}]/u.test(c.normalize("NFKD"));
const ONE = new RegExp(`^${SIGN}$`, "u");
/** One sign and what belongs to it: the choice of its picture before or after it, what joins it to the next, the letters of a flag. */
const WITH_ITS_OWN = new RegExp(`\\u{FE0F}?(${SIGN})[\\u{FE0E}\\u{FE0F}\\u{200D}\\u{E0020}-\\u{E007F}]*`, "gu");

/** Whether the character `c` is such a sign. */
export const isSign = (c) => ONE.test(c) && !isLetters(c);

/** `text` without its signs, and without the space they leave at its ends. A name of nothing else keeps them. */
export const plainName = (text) => text.replace(WITH_ITS_OWN, (all, sign) => (isLetters(sign) ? all : "")).trim() || text;

/** Whether `name` stands in `text`, as both are written or without the signs of either. */
export const namedIn = (text, name) => text.includes(name) || plainName(text).includes(plainName(name));
