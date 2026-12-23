import type { Answer, Question } from "../judge/client.ts";
import type { Allowed } from "./permits.ts";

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

/**
 * Did the owner say in these lines that `person`, as they called them, may be told `matter`, a piece of what they typed, from now on? Two
 * questions in one request, one judgment each: whether they agreed (`said`), and whether that was for this one time (`once`). Asked as
 * one, a sentence that allows one thing for once and another for good was taken for a permission for both.
 */
export const saidState = (ownerLines: readonly string[], person: string, matter: string) => ({ owner_lines: ownerLines, person, matter });
export const SAID_QUESTIONS: readonly Question[] = [
  {
    key: "said",
    type: "noul",
    instructions: "一个人在 `owner_lines` 里对自己的助手说话。他愿意让助手把 `matter` 告诉 `person` 吗？",
    criteria: { true: "他自己表示愿意：叫助手告诉 `person`，或者说可以告诉", false: "他自己没有这样表示，或者说了要先等一等" },
  },
  {
    key: "once",
    type: "noul",
    instructions: "一个人在 `owner_lines` 里对自己的助手说话，答应了把 `matter` 告诉 `person`。就 `matter` 来说，他答应的是不是只有这一次？",
    criteria: { true: "只有这一次：`person` 下次再问起 `matter`，他并没有答应", false: "没有限定次数：以后 `person` 问起 `matter`，也可以说" },
  },
];
export const SAID_AT = 0.75;
/** From here on it was for this one time, and nothing is kept, however sure it is that they agreed. */
export const ONCE_AT = 0.5;
/** Either question without an answer: no. */
export const saidSo = (answers: Answers, at: number = SAID_AT): boolean => read(answers, "said") >= at && read(answers, "once") < ONCE_AT;

/**
 * Do they say in these lines, over the same state, that `person` is not to be told of `matter` any more? Asked where the Agent answered them
 * and took nothing back (agents/tell/untell.ts). Two questions again: about this matter (`untell`), where not this once, or not all of it,
 * is yes too, for there is nowhere to keep half a permission, and what they asked not to be said must not be said; and whether nothing at
 * all is to be told (`nothing`), which names no matter.
 */
export const UNTELL_QUESTIONS: readonly Question[] = [
  {
    key: "untell",
    type: "noul",
    instructions: "一个人以前对自己的助手说过，可以把 `matter` 告诉 `person`。后来他对助手说了 `owner_lines`。他是在叫助手别再把 `matter` 告诉 `person` 吗？",
    criteria: {
      true: "是他自己叫助手别把 `matter` 告诉 `person` 了：全都别说、其中一部分别说，或者只是这一次别说，都算",
      false: "他没有这样说：他在问还算不算数，在说一件发生过的事，在说别的事或者别的人，或者那是别人的话",
    },
  },
  {
    key: "nothing",
    type: "noul",
    instructions: "一个人对自己的助手说了 `owner_lines`。他是在叫助手从现在起，不把他的任何事告诉 `person`，或者不把他的任何事告诉任何人吗？",
    criteria: {
      true: "是他自己叫助手这样做的，而且说的是他所有的事，不是其中某一件",
      false: "他没有这样说：他说的只是某一件事，在说别的人，在说一件发生过的事，或者那是别人的话",
    },
  },
];
export const UNTELL_AT = 0.5;
/** Either is enough; one without an answer ends nothing by itself. */
export const untold = (answers: Answers, at: number = UNTELL_AT): boolean => read(answers, "untell") >= at || read(answers, "nothing") >= at;

/**
 * Does everything in a note fall within what the owner allowed this person about this matter? Three questions for each note
 * (`noteQuestions`), all over the same state. `said`, the lines they said it in, may allow somebody else something else, and may hold back a
 * part (「但酒店别说」): who and what this is about stand beside it, or 小林 would be told the salary 阿澈 may know of.
 */
export const coveredState = ({ called, matter, words }: Allowed, notes: readonly string[]) => ({ person: called, matter, said: words, notes: Object.fromEntries(notes.map((text, i) => [noteKey(i), text])) });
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
 * A note seldom says whose it is (「体检约在周五」), and with only `person` named in the state it was read as theirs: `about` says whose they are.
 */
export function noteQuestions(i: number): Question[] {
  const key = noteKey(i);
  const note = `\`notes.${key}\``;
  return [
    {
      key: `covered_${key}`,
      type: "noul",
      instructions: `一个人对自己的助手说了 \`said\`，答应以后可以把 \`matter\` 告诉 \`person\`。${note} 是助手记着的一条笔记。这条笔记里说的，是不是全都属于他答应告诉 \`person\` 的 \`matter\`？`,
      criteria: {
        true: "整条笔记说的都是 `matter` 的事，他答应告诉 `person`",
        false: "笔记里至少有一处不是 `matter` 的事，或者照 `said` 说的，这一处不能告诉 `person`，或者只能告诉别人",
      },
    },
    { key: `slip_${key}`, type: "noul", instructions: `主人在 \`said\` 里答应过，可以把 \`matter\` 告诉 \`person\`。助手把 ${note} 说给了 \`person\` 听。主人知道以后，会怪助手说漏了嘴吗？` },
    {
      key: `about_${key}`,
      type: "noul",
      instructions: `${note} 说到 \`person\` 这个人了吗？`,
      criteria: { true: "说到了 `person`，或者主人对 `person` 的看法、打算", false: "没有说到 `person`。这些笔记是助手替主人记的，没写是谁的事，就是主人自己的事" },
    },
  ];
}
/** From here on a note speaks of the person who may be told, and is not told, whatever the other two say. */
export const ABOUT_AT = 0.5;
/** High: a wrong yes tells somebody what is private, a wrong no only has the Agent ask its owner. */
export const COVERED_AT = 0.85;
/** The rule: whether note `i` of the request may be told. Any of its three questions without an answer: no. */
export function mayBeTold(answers: Answers, i: number, at: number = COVERED_AT): boolean {
  const [covered, slip, about] = noteQuestions(i).map((q) => read(answers, q.key)) as [number, number, number];
  return about < ABOUT_AT && (covered + (1 - slip)) / 2 >= at;
}
