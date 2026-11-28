/**
 * Errands (托办), lane A: the specific tie's WORDS (v2 §3.2; R3-I1; controller ruling a of fix round 2). The tie between A's instruction and
 * a vault note is a shared word, never a window of characters: 「买菜的时候注意一下」 and 「服药的时候要休息」 share the window 的时, but
 * no word but the stoplisted 时候.
 *
 * THE RULE (`tieWords`): both texts are segmented with `Intl.Segmenter` at word granularity, ONCE PER SUPPORTED LANGUAGE (`TIE_LANGUAGES`:
 * Chinese, Japanese, English — the code does not know a text's language), and only word-like segments count. A segment is a tie word of a
 * text when, in its compared form (NFKC, then lower case: case folding), it
 *  - has at least 2 CJK characters — Han or katakana (a loanword: アレルギー, ピーナッツ); HIRAGANA DOES NOT COUNT (Japanese hiragana-only
 *    words are particles, endings and auxiliaries: です, ます, について; the few content words written in hiragana, そば, じんましん, tie
 *    nothing, which only ever withholds a release); Hangul and other scripts do not count either —, or at least 4 Latin letters (DIGITS DO
 *    NOT COUNT as letters: 2026 ties nothing, a number is the guard's business; covid19 has 5 letters and may tie);
 *  - is not in the stoplist (`TIE_STOPLIST`: function words and filler per language);
 *  - is a word of the text under EVERY one of the three segmentations (the intersection: the stricter reading, as the tie only ever opens
 *    a release; on the ICU that Node ships the three segment alike).
 * The caller (`notes.ts` `specificTie`) adds the two rules that need the errand: not a name (`nameWord`) and rare (`tieMaxNotes`).
 *
 * WHAT IT IS FOR: the tie is a COARSE FILTER, not a guarantee (fix round 2 leftover f). It stops vague pointers (「那件事」, "that thing")
 * and notes unrelated to the instruction's words; it cannot tell an ordinary word the two texts happen to share (朋友, 仕事, weekend) from
 * a pointer. What bounds a wrong `named` release is the judge (`named` at `namedAt`) plus: a strongly resolved recipient, a note not about
 * the recipient's side, at most `notesNamed` (3), each listed on the owner's card.
 */

/** The languages a text is segmented in, each once. */
export const TIE_LANGUAGES = ["zh", "ja", "en"] as const;

/**
 * Function words and filler, per language: what never ties, however rare. Small on purpose (a word outside it still has to be shared and
 * rare); compared after NFKC and case folding. Japanese hiragana-only words never tie anyway; the common ones are listed for the reader.
 */
export const STOPWORDS: Readonly<Record<(typeof TIE_LANGUAGES)[number], readonly string[]>> = {
  zh: [
    "主人", "我们", "你们", "他们", "她们", "它们", "咱们", "自己", "大家", "别人", "人家",
    "一下", "时候", "什么", "这个", "那个", "这些", "那些", "这件", "那件", "这边", "那边", "一些", "一点", "有点",
    "可以", "需要", "知道", "告诉", "转告", "注意", "记得", "看看", "问问", "说说", "帮忙", "麻烦", "谢谢", "联系", "商量",
    "还有", "因为", "所以", "如果", "但是", "而且", "或者", "然后", "只是", "其实", "已经", "没有", "不是", "就是", "还是",
    "怎么", "怎样", "这样", "那样", "的话", "关于", "一起", "一定", "一直", "应该", "可能",
    "时间", "东西", "事情", "问题", "情况", "现在", "今天", "明天", "昨天",
  ],
  ja: [
    "です", "ます", "でした", "ました", "ですが", "こと", "もの", "ため", "よう", "これ", "それ", "あれ", "どれ", "について",
    "自分", "私達", "皆さん", "今日", "明日", "昨日", "時間", "事情", "問題", "予定", "連絡", "必要", "大丈夫", "一緒", "場合", "本当",
    "全部", "何か", "伝え", "相談", "確認", "お願い",
  ],
  en: [
    "about", "also", "been", "could", "does", "done", "each", "even", "from", "have", "here", "into", "just", "know", "like", "make",
    "maybe", "might", "more", "much", "must", "need", "only", "over", "please", "said", "says", "should", "some", "something", "anything",
    "everything", "still", "stuff", "such", "sure", "tell", "than", "that", "their", "them", "then", "there", "these", "they", "thing",
    "things", "this", "those", "time", "today", "tomorrow", "yesterday", "very", "want", "were", "what", "when", "where", "which", "will",
    "with", "would", "your", "yours", "okay", "thanks", "talk", "matter",
  ],
};

/** A word's compared form: NFKC, then lower case (case folding of Latin; CJK is unchanged). */
export const tieForm = (s: string): string => s.normalize("NFKC").toLowerCase();

/** Every stopword, in the compared form. */
export const TIE_STOPLIST: ReadonlySet<string> = new Set(Object.values(STOPWORDS).flat().map(tieForm));

const SEGMENTERS = TIE_LANGUAGES.map((lang) => new Intl.Segmenter(lang, { granularity: "word" }));
const CJK_COUNTED = /[\p{Script=Han}\p{Script=Katakana}]/gu;
const LATIN_LETTER = /\p{Script=Latin}/gu;

/** Whether a word (compared form) has the shape of a tie word: 2 Han or katakana characters, or 4 Latin letters. */
export function tieShaped(word: string): boolean {
  return (word.match(CJK_COUNTED)?.length ?? 0) >= 2 || (word.match(LATIN_LETTER)?.length ?? 0) >= 4;
}

/** The word-like segments of `text` under one segmenter, in the compared form. */
function wordsBy(segmenter: Intl.Segmenter, text: string): Set<string> {
  const out = new Set<string>();
  for (const s of segmenter.segment(text.normalize("NFKC"))) if (s.isWordLike) out.add(tieForm(s.segment));
  return out;
}

/** The tie words of `text` (the rule above, without names and rarity): shaped, not stoplisted, a word under every segmentation. */
export function tieWords(text: string): Set<string> {
  const [first, ...rest] = SEGMENTERS.map((s) => wordsBy(s, text));
  const out = new Set<string>();
  for (const w of first!) if (tieShaped(w) && !TIE_STOPLIST.has(w) && rest.every((words) => words.has(w))) out.add(w);
  return out;
}

/**
 * Whether tie word `word` is a name's (`names`: display names and handles, of the recipient, its owner, the asking owner and the asking
 * Agent): it equals a name or lies inside one (a part of 小林子 is not specific), or a name of 2 characters or more lies inside it.
 */
export function nameWord(word: string, names: readonly string[]): boolean {
  return names.some((raw) => {
    const name = tieForm(raw);
    return name !== "" && (name.includes(word) || (Array.from(name).length >= 2 && word.includes(name)));
  });
}
