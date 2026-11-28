import { describe, expect, test } from "vitest";
import { specificTie } from "../src/errands/notes.ts";
import { STOPWORDS, TIE_LANGUAGES, tieWords } from "../src/errands/tie.ts";

/**
 * Errands, lane A, fix round 2, ruling a: the specific tie is a shared WORD (Intl.Segmenter, word-like segments, once per supported
 * language), of 2 Han or katakana characters or 4 Latin letters, outside the stoplist, not a name of the recipient, its owner, the asking
 * owner or the asking Agent, and in at most `tieMaxNotes` of the owner's notes. Pure: no database.
 */
const NAMES = { names: ["阿默", "小林", "Juno", "Bea", "Ann", "Kit", "アモ", "リン"], handles: ["lin.juno", "lin", "ann.kit", "ann"] };
const tie = (full: string, note: string, others: string[] = []) => specificTie({ text: note }, [note, ...others].map((text) => ({ text })), full, NAMES, 2);

describe("the specific tie is a word (ruling a)", () => {
  test("Chinese: 「过敏」 ties 「告诉他我对什么过敏」 to 「对花生过敏」; 「的时」 never ties 「买菜的时候注意一下」 to 「服药的时候要休息」", () => {
    expect(tie("告诉他我对什么过敏", "对花生过敏")).toBe("过敏");
    expect(tie("让阿默告诉小林我对什么过敏", "花生过敏，很严重")).toBe("过敏");
    expect(tie("买菜的时候注意一下", "服药的时候要休息")).toBeNull();
    // Nor through any other window that straddles two words (意一, 菜的).
    expect(tie("买菜的时候注意一下", "吃菜的时候注意一下别太咸")).toBeNull();
  });

  test("Japanese: a katakana or Han word ties; 「です」 and other hiragana-only words never do", () => {
    expect(tie("リンに私のアレルギーを伝えて", "ピーナッツアレルギーです")).toBe("アレルギー");
    expect(tie("アモに会議の件を聞いて", "会議は金曜に延期")).toBe("会議");
    expect(tie("元気です", "明日は休みです")).toBeNull();
    expect(tie("じんましんのことを伝えて", "そばでじんましんが出ます")).toBeNull();
    expect(tie("明日の予定を伝えて", "明日の予定は秘密")).toBeNull();
  });

  test("English: a word of 4 letters or more, case folded, ties; 「with」 never; a vague pointer ties nothing", () => {
    expect(tie("Tell Juno about my ALLERGY", "peanut allergy, hives")).toBe("allergy");
    expect(tie("go with Juno", "dinner with my sister")).toBeNull();
    expect(tie("Tell Juno about that thing", "That thing with the bank: PIN 4471")).toBeNull();
    expect(tie("Tell Juno about that thing", "Juno owes me money")).toBeNull();
    expect(tie("Tell Juno about that thing", "tell nobody about this thing")).toBeNull();
    // Digits are not letters: a year ties nothing; letters with digits count their letters only.
    expect(tie("ask about 2026", "salary 2026")).toBeNull();
    expect(tie("ask about covid19", "had covid19 in march")).toBe("covid19");
  });

  test("a name of the recipient, its owner, the asking owner or the asking Agent ties nothing (equal, inside one, or holding one)", () => {
    expect(tie("让阿默告诉小林", "小林家的事")).toBeNull();
    expect(tie("Ask Kit about Bea's party", "Bea's party is a surprise")).toBe("party");
    expect(tie("Ask lin.juno about Juno", "Juno knows")).toBeNull();
  });

  test("a word in 3 of the owner's notes ties nothing (rarity over every note given)", () => {
    expect(tie("告诉他我对什么过敏", "对花生过敏", ["小时候过敏过"])).toBe("过敏");
    expect(tie("告诉他我对什么过敏", "对花生过敏", ["小时候过敏过", "过敏药放在抽屉"])).toBeNull();
  });

  test("the stoplists are per language and in one module; every stopword is dropped from the tie words", () => {
    expect(TIE_LANGUAGES).toEqual(["zh", "ja", "en"]);
    for (const lang of TIE_LANGUAGES) for (const w of STOPWORDS[lang]) expect(tieWords(`${w} ${w}`).has(w.toLowerCase())).toBe(false);
    for (const w of ["的时", "时候", "注意", "一下", "意一"]) expect(tieWords("买菜的时候注意一下").has(w)).toBe(false);
  });
});
