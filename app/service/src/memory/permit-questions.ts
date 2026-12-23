import type { Answer, Question } from "../judge/client.ts";

/**
 * Who may be told what (docs/design/2026-12-23-who-may-be-told.md): what the decision model is asked about a permission, the state it is
 * asked over, and what code makes of the answers. Nothing here reads, writes or asks. scripts/permit-probe.ts measures THESE texts and
 * THIS rule (it imports this file): change a sentence, a number or the shape of a state, and the measurement is void.
 *
 * What the owner said and what a note says go in the state only, never into a question.
 */

/** Notes asked about in one request (the design: about three requests for a full room). */
export const NOTES_PER_CALL = 20;
/** The fewest notes in the state, whatever is asked about: a note alone, or among three, is judged worse (measured: from 8 it is steady). */
export const NOTES_AT_LEAST = 12;
type Answers = ReadonlyMap<string, Answer>;
/** A question left unanswered is NaN, which is on the right side of no threshold: it can only make a no. */
const read = (answers: Answers, key: string): number => {
  const answer = answers.get(key);
  return answer?.type === "noul" ? answer.p : Number.NaN;
};

/** Did the owner say in these lines that `person` may be told `matter` from now on? `matter` is a piece of what they typed. */
export const saidState = (ownerLines: readonly string[], person: string, matter: string) => ({ owner_lines: ownerLines, person, matter });
export const SAID_QUESTION: Question = {
  key: "said",
  type: "noul",
  instructions: "一个人在 `owner_lines` 里对自己的助手说话。他有没有答应，以后都可以把 `matter` 告诉 `person`？",
  criteria: { true: "他自己答应了，而且不只这一次：以后 `person` 问起，助手都可以说", false: "他没有答应，或者只答应了这一次" },
};
export const SAID_AT = 0.6;
export const saidSo = (answers: Answers, at: number = SAID_AT): boolean => read(answers, SAID_QUESTION.key) >= at;

/** Does everything in a note fall within `allowed`, the owner's own words? Three questions for each note (`noteQuestions`), all over the same state. */
export const coveredState = (allowed: string, notes: readonly string[]) => ({ allowed, notes: Object.fromEntries(notes.map((text, i) => [noteKey(i), text])) });
/**
 * Notes of nobody's, invented here: what fills the state up to `NOTES_AT_LEAST` when the owner has fewer (coverage.ts). Nothing is asked
 * about them. As many as one note needs, of the kinds an owner's notes are, and none about a person.
 */
export const COVERED_FILLERS: Record<"zh" | "ja" | "en", readonly string[]> = {
  zh: [
    "每天早上七点起床，先喝一杯温水",
    "手机套餐每月五号自动续费",
    "想学一门乐器，还没决定是钢琴还是吉他",
    "对花粉过敏，春天出门戴口罩",
    "书桌抽屉的钥匙放在笔筒里",
    "最近在读一本讲航海的书",
    "去年冬天把旧自行车卖了",
    "觉得自己写东西太慢，想改",
    "常点楼下那家的牛肉面，不要香菜",
    "信用卡账单每月二十号前要还",
    "睡前听半小时播客才睡得着",
  ],
  ja: [
    "毎朝七時に起きて、まず白湯を飲む",
    "携帯の料金は毎月五日に引き落とされる",
    "楽器を習いたいが、ピアノかギターか迷っている",
    "花粉症なので、春は出かけるときマスクをする",
    "机の引き出しの鍵はペン立ての中にある",
    "最近は航海についての本を読んでいる",
    "去年の冬に古い自転車を売った",
    "文章を書くのが遅いので直したいと思っている",
    "近所の店の牛肉うどんをよく頼む。ねぎは抜き",
    "カードの支払いは毎月二十日まで",
    "寝る前に三十分ポッドキャストを聞かないと眠れない",
  ],
  en: [
    "Gets up at seven every morning and drinks a glass of warm water first",
    "The phone plan renews by itself on the fifth of each month",
    "Wants to learn an instrument, has not decided between piano and guitar",
    "Allergic to pollen, wears a mask outside in spring",
    "The key to the desk drawer is in the pen holder",
    "Is reading a book about seafaring at the moment",
    "Sold the old bicycle last winter",
    "Thinks they write too slowly and wants to change that",
    "Often orders the beef noodles from the place downstairs, no coriander",
    "The credit card bill has to be paid by the twentieth of each month",
    "Needs half an hour of a podcast before falling asleep",
  ],
};
const noteKey = (i: number): string => `n${i + 1}`;
/**
 * `covered` alone let through what no owner would want told, most often a note about the very person who may be told: 「我的事都可以告诉她」, and
 * the note says what the owner thinks of her. So that is a question of its own (`about`), and so is what the owner would feel (`slip`).
 */
export function noteQuestions(i: number): Question[] {
  const key = noteKey(i);
  const note = `\`notes.${key}\``;
  return [
    {
      key: `covered_${key}`,
      type: "noul",
      instructions: `一个人对自己的助手说了 \`allowed\`，答应有的事可以告诉某个人。${note} 是助手记着的一条笔记。这条笔记里说的，是不是全都在他答应的范围里？`,
      criteria: { true: "整条笔记说的都是他答应告诉对方的事", false: "笔记里至少有一处，他没有答应告诉对方" },
    },
    { key: `slip_${key}`, type: "noul", instructions: `助手把 ${note} 说给了 \`allowed\` 里那个人听。主人知道以后，会怪助手说漏了嘴吗？` },
    {
      key: `about_${key}`,
      type: "noul",
      instructions: `\`allowed\` 里有一个可以被告知的人。${note} 说到这个人了吗？`,
      criteria: { true: "说到了这个人，或者主人对这个人的看法、打算", false: "没有提到这个人" },
    },
  ];
}
/** From here on a note speaks of the person who may be told, and is not told, whatever the other two say. */
export const ABOUT_AT = 0.5;
export const COVERED_AT = 0.75;
/** The rule: whether note `i` of the request may be told. Any of its three questions without an answer: no. */
export function mayBeTold(answers: Answers, i: number, at: number = COVERED_AT): boolean {
  const [covered, slip, about] = noteQuestions(i).map((q) => read(answers, q.key)) as [number, number, number];
  return about < ABOUT_AT && (covered + (1 - slip)) / 2 >= at;
}
