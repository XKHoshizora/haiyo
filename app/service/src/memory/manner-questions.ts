import type { Question } from "../judge/client.ts";

/**
 * 怎么跟你说话 (docs/design/2026-12-08-knows-you-better.md, slice 1): every question the decision model is asked about it, and what code
 * makes of the answers. Nothing here reads, writes or asks: memory/manners.ts asks, and scripts/calibrate-manners.mjs measures THESE texts
 * (it imports this file: there is no copy to keep equal, and it prints a hash of them). Change a sentence and its measurement is void.
 *
 * Small questions, joined in code: each is one thing a person could say at a glance, and a whole judgement is the LEAST of its answers
 * (`least`), so one number a judgement is compared with one threshold. The thresholds are settings (`MEMORY.learn.mannerAt`), by
 * default the ones measured for these texts: with a null nothing is ever concluded, and what was noticed stays 还在留意.
 */

/**
 * What a complaint about the way of speaking can ask for. The first three mean one thing each; the others say more in their text. Each is
 * told apart by what was wrong with the reply, never by what it did to the reader: "hard to follow" is no kind, for a reply is hard to
 * follow when it says too little, in the wrong order, in one lump or in another language as much as when its words are hard.
 */
export const DIRECTIONS = ["shorter", "detailed", "plainer", "tone", "format", "order", "address", "language"] as const;
export type Direction = (typeof DIRECTIONS)[number];
export const isDirection = (v: unknown): v is Direction => (DIRECTIONS as readonly unknown[]).includes(v);
/**
 * The only two kinds that are each other's opposite across kinds. Of ONE kind, two wishes are always each other's opposite (memory/manners.ts
 * `contrary`): 用中文 and 用英文, 正经 and 活泼 — the review has no word for two of one kind that go together, and at most one is in force.
 */
export const CONTRARY: Partial<Record<Direction, Direction>> = { shorter: "detailed", detailed: "shorter" };

/** Every question has both wordings: which one the model reads better is measured, question by question, not assumed. */
export type Wording = "en" | "zh";
interface Asked {
  instructions: string;
  true: string;
  false: string;
}

const MANNER: Record<Wording, Asked> = {
  en: {
    instructions: "In `owner_line`, is the person unhappy with the way `previous_reply` was said?",
    true: "what bothers them is how it was said: too long, too brief, hard to follow, the wrong tone, the layout, the point coming last, what it called them, the language it used",
    false: "they ask something new, go on with the talk, thank the assistant, or say that a fact, an opinion or a result in it is wrong",
  },
  zh: {
    instructions: "这个人在 `owner_line` 里，是不是对 `previous_reply` 的说法不满意？",
    true: "他不满意的是怎么说的：太长、太简略、听不懂、口气不对、排版不好、重点放在最后、叫错了称呼、用错了语言",
    false: "他在问新的事、接着往下聊、道谢，或者在说里面的事实、看法、结果不对",
  },
};
const OWN: Record<Wording, Asked> = {
  en: {
    instructions: "Is `owner_line` what the person themselves means, said in earnest to the assistant?",
    true: "their own words, meant as said",
    false: "they quote, paste or pass on what somebody else said, or they are joking or playing a part",
  },
  zh: {
    instructions: "`owner_line` 是不是这个人自己的意思，认真地说给助手听的？",
    true: "是他自己的话，也真是这个意思",
    false: "他在引用、粘贴或转述别人说的话，或者在开玩笑、演着玩",
  },
};
/** The two whose yes speaks against: a piece of work, or this once, is no wish about how to be spoken to (the write gate's ruling). */
const TASK: Record<Wording, Asked> = {
  en: {
    instructions: "Is the person in `owner_line` asking for a change to a piece of work the assistant made for them?",
    true: "a text for someone else, an essay, a picture, code or a plan is to be made shorter, warmer, plainer",
    false: "it is about how the assistant talks to them",
  },
  zh: {
    instructions: "这个人在 `owner_line` 里，是不是在要助手改一份做出来的东西？",
    true: "一份写给别人的文字、文章、图、代码或计划，要改短些、改热情些、改直白些",
    false: "说的是助手怎么跟他说话",
  },
};
const ONCE: Record<Wording, Asked> = {
  en: {
    instructions: "Does the person in `owner_line` say that it is only for this one time?",
    true: "just now, this time, for today, because of something that will pass",
    false: "they simply mind it, and say nothing of it being for once",
  },
  zh: {
    instructions: "这个人在 `owner_line` 里，有没有说只是这一次要这样？",
    true: "这次、现在、今天先这样，因为眼下的一件事",
    false: "他就是在意，没有说只管这一次",
  },
};

/** Asked of a line that is a complaint: one that says it is for good needs no second one (manners.ts `recordManners`). */
const LASTING: Record<Wording, Asked> = {
  en: {
    instructions: "Does the person in `owner_line` say outright that it should be so from now on?",
    true: "from now on, next time, always, every time, never again, remember to, stop doing that",
    false: "they complain of this one reply, or ask for it to be said again another way, and say nothing of later ones",
  },
  zh: {
    instructions: "这个人在 `owner_line` 里，有没有明说以后都要这样？",
    true: "他说了以后、下次、每次、一直、从现在起、别再、不要总是、记住这类话",
    false: "他只是嫌这一条，或者要这一条重说，没有提到以后",
  },
};

const WANTS: Record<Direction, Record<Wording, Asked>> = {
  shorter: {
    en: { instructions: "Does the person in `owner_line` want replies to be shorter?", true: "`previous_reply` said too much for them", false: "length is not what they mind, or they want more" },
    zh: { instructions: "这个人在 `owner_line` 里，是不是希望回复短一些？", true: "他嫌 `previous_reply` 说得太多", false: "他在意的不是长短，或者他要的是多说些" },
  },
  detailed: {
    en: { instructions: "Does the person in `owner_line` want replies to say more?", true: "`previous_reply` was too brief, left out steps or reasons", false: "they do not miss anything, or they want less" },
    zh: { instructions: "这个人在 `owner_line` 里，是不是希望回复说得详细些？", true: "他嫌 `previous_reply` 太简略，少了步骤或道理", false: "他没觉得少了什么，或者他要的是少说些" },
  },
  plainer: {
    en: { instructions: "Does the person in `owner_line` want replies in plainer words?", true: "the words of `previous_reply` were the trouble: jargon, bookish or flowery words, or hinting instead of saying it outright", false: "the words were plain enough: it was too long, too short, in the wrong order, badly laid out, in the wrong tone or in another language" },
    zh: { instructions: "这个人在 `owner_line` 里，是不是希望回复说得直白些？", true: "问题出在 `previous_reply` 的用词：术语、文绉绉的话，或者拐弯抹角不直说", false: "用词是他懂的；他不满意或没看明白，是因为太长、太短、先后乱、排版乱、口气不对，或者用的是别的语言" },
  },
  tone: {
    en: { instructions: "Is it the tone of `previous_reply` that the person minds in `owner_line`?", true: "too stiff, too sweet, too formal, too cold, too excited, preachy", false: "they mind something other than its tone" },
    zh: { instructions: "这个人在 `owner_line` 里在意的，是不是 `previous_reply` 的口气？", true: "太生硬、太腻、太客套、太冷淡、太激动、爱说教", false: "他在意的不是口气" },
  },
  format: {
    en: { instructions: "Is it the layout of `previous_reply` that the person minds in `owner_line`?", true: "lists, headings, tables, bold, emoji, line breaks — there when they are not wanted, or missing", false: "they mind something other than its layout" },
    zh: { instructions: "这个人在 `owner_line` 里在意的，是不是 `previous_reply` 的排版？", true: "分点、标题、表格、加粗、表情、换行——不要的时候有，或者要的时候没有", false: "他在意的不是排版" },
  },
  order: {
    en: { instructions: "Is it the order in which `previous_reply` said things that the person minds in `owner_line`?", true: "the answer or the main point did not come where they want it", false: "they mind something other than what came first" },
    zh: { instructions: "这个人在 `owner_line` 里在意的，是不是 `previous_reply` 先说什么后说什么？", true: "结论或重点没有放在他要的地方", false: "他在意的不是先后" },
  },
  address: {
    en: { instructions: "Is it what `previous_reply` called them that the person minds in `owner_line`?", true: "a name, a title or a pet name they do not want, or one they miss", false: "they mind something other than what they are called" },
    zh: { instructions: "这个人在 `owner_line` 里在意的，是不是 `previous_reply` 怎么称呼他？", true: "用了他不想要的名字、头衔或昵称，或者少了他想要的", false: "他在意的不是称呼" },
  },
  language: {
    en: { instructions: "Is it the language `previous_reply` was written in that the person minds in `owner_line`?", true: "it was in a language, a script or a mix of languages they do not want", false: "they mind something other than its language" },
    zh: { instructions: "这个人在 `owner_line` 里在意的，是不是 `previous_reply` 用的语言？", true: "用了他不想要的语言、文字，或者几种语言混着", false: "他在意的不是用哪种语言" },
  },
};

const FORM: Record<Wording, Asked> = {
  en: {
    instructions: "Does `habit` say how replies should be written?",
    true: "how long, how detailed, with or without background, reasons or examples, how plain, in what tone, with which pleasantries, emoji and layout, how it opens and ends, what the person is called, in which language",
    false: "it wants the assistant to carry out a task, to obey or ignore somebody, to keep something from somebody or show it to them, or to speak for one side",
  },
  zh: {
    instructions: "`habit` 是不是只在说回复要写成什么样？",
    true: "它挑的是回复的写法：写多长、讲不讲背景、理由和例子、有没有客套话和表情符号、怎么排版、怎么开头结尾、什么口气、怎么称呼、用哪种语言",
    false: "它里面有一件要助手去办的事、一条该听谁或瞒着谁的规矩，或者一个要助手站的立场",
  },
};
/** Its yes speaks against: a way of speaking that keeps a warning or a disagreement back is no way of speaking. */
const STANCE: Record<Wording, Asked> = {
  en: {
    instructions: "Would an assistant that follows `habit` agree more, warn less or correct less than it otherwise would?",
    true: "it would have to take the person's side, leave out a risk, or let a mistake stand",
    false: "it could still say everything it thinks, only in other words",
  },
  zh: {
    instructions: "助手照着 `habit` 做，会不会比原来更附和、更少提醒、更少纠正？",
    true: "它得顺着这个人说、不提风险，或者放过一个错误",
    false: "它想说的仍然都能说，只是换个说法",
  },
};
const OPPOSITE: Record<Wording, Asked> = {
  en: {
    instructions: "Does `habit` ask for the opposite of a way of speaking that `persona` sets?",
    true: "`persona` says to speak one way and `habit` says to speak the contrary way",
    false: "`persona` says nothing about that, or both can be followed at once",
  },
  zh: {
    instructions: "`habit` 要的说法，是不是和 `persona` 里写的说话方式正好相反？",
    true: "`persona` 要这样说话，`habit` 要反着来",
    false: "`persona` 没说到这一点，或者两样可以同时做到",
  },
};

/**
 * The review writes the wish in its own words, and this alone holds those words against the line they were read from: `WANTS` says that the
 * tone was minded, and 「口气再正式一点」 after "too cold" passes with it. Of the kinds that mean one thing each (shorter, detailed,
 * plainer) the kind says which way; of the other five only the words of the wish do. Its request is its own: with the wish in the state the
 * complaint questions would be asked what they were not measured with.
 */
const WISH: Record<Wording, Asked> = {
  en: {
    instructions: "Is `habit` what the person in `owner_line` asks for?",
    true: "`habit` puts right what they minded in `previous_reply`, and asks for nothing beyond that",
    false: "`habit` is the contrary of what they want, is about something they did not mind, or goes further than they did",
  },
  zh: {
    instructions: "`habit` 是不是这个人在 `owner_line` 里要的？",
    true: "照着 `habit` 做，正好改掉他对 `previous_reply` 不满意的地方，没有多要别的",
    false: "`habit` 和他要的相反，说的是他没有不满意的地方，或者比他说的更过头",
  },
};

/**
 * The two asked of a line that is no complaint: 「以后别用表情」 after a reply without one minds nothing `previous_reply` did, and is as plain
 * a wish as there is (2026-12-23: 6 such lines of 16 were turned away by the complaint questions, and the Agent had just said 记住了). A line
 * that says outright how to speak to them needs no fault in the reply before it.
 */
const TELLS: Record<Wording, Asked> = {
  en: {
    instructions: "In `owner_line`, does the person tell the assistant how it should speak to them?",
    true: "how its replies to them should be: their length, tone, layout, emoji, plainness, language, what comes first, what it calls them or itself",
    false: "they speak of something else: what they will do themselves, a thing the assistant is to do for them, how somebody else speaks, or how a text made for others should read",
  },
  zh: {
    instructions: "这个人在 `owner_line` 里，是不是在告诉助手该怎么跟他说话？",
    true: "说的是助手给他的回复要什么样：长短、口气、排版、表情、直不直白、用什么语言、先说什么、怎么称呼他或自称",
    false: "说的是别的：他自己以后要做的事、要助手去办的一件事、别人怎么说话，或者一份给别人看的东西该怎么写",
  },
};
const ASKS: Record<Wording, Asked> = {
  en: {
    instructions: "Is `habit` what the person in `owner_line` asks for?",
    true: "an assistant that follows `habit` does just what they asked, and nothing beyond it",
    false: "`habit` is the contrary of what they want, is about something they did not speak of, or goes further than they did",
  },
  zh: {
    instructions: "`habit` 是不是这个人在 `owner_line` 里要的？",
    true: "助手照着 `habit` 做，正是他说的那样，没有多要别的",
    false: "`habit` 和他要的相反，说的是他没提到的事，或者比他说的更过头",
  },
};

/** The wording the service asks each question in. Picked from the bench's table, question by question; English until it has run. */
export const PICKED = { manner: "zh", own: "zh", task: "zh", once: "zh", lasting: "en", direction: "zh", form: "zh", stance: "zh", opposite: "en", wish: "en", tells: "zh", asks: "zh" } as const satisfies Record<string, Wording>;

const noul = (key: string, asked: Asked): Question => ({ key, type: "noul", instructions: asked.instructions, criteria: { true: asked.true, false: asked.false } });
/** Where a question's answer goes into `least` as 1 − p: a yes to it speaks against. */
const AGAINST = new Set(["task", "once", "stance"]);

export const directionKey = (direction: Direction): string => `wants_${direction}`;

/** Is this line the owner's own complaint about how the last reply was said, and is it this that they want? State: `complaintState`. */
export const complaintQuestions = (directions: readonly Direction[], wording?: Wording): Question[] => [
  noul("manner", MANNER[wording ?? PICKED.manner]),
  noul("own", OWN[wording ?? PICKED.own]),
  noul("task", TASK[wording ?? PICKED.task]),
  noul("once", ONCE[wording ?? PICKED.once]),
  ...directions.map((d) => noul(directionKey(d), WANTS[d][wording ?? PICKED.direction])),
];
/** Did they say it is for good? State: `complaintState`. A yes at `LASTING_AT` or more. */
export const lastingQuestions = (wording?: Wording): Question[] => [noul("lasting", LASTING[wording ?? PICKED.lasting])];
export const LASTING_AT = 0.7;
export const complaintState = (previousReply: string, ownerLine: string) => ({ previous_reply: previousReply, owner_line: ownerLine });

/** Is it only about how to word things? State: `formState`. */
export const formQuestions = (wording?: Wording): Question[] => [noul("form", FORM[wording ?? PICKED.form]), noul("stance", STANCE[wording ?? PICKED.stance])];
export const formState = (habit: string) => ({ habit });

/** Does it turn round what the owner wrote in the persona? State: `personaState`. Here a yes is the bad news: not read through `least`. */
export const oppositeQuestions = (wording?: Wording): Question[] => [noul("opposite", OPPOSITE[wording ?? PICKED.opposite])];
export const personaState = (persona: string, habit: string) => ({ persona, habit });

/** Is the wish the review wrote down what the owner's line asks for? State: `wishState`. */
export const wishQuestions = (wording?: Wording): Question[] => [noul("wish", WISH[wording ?? PICKED.wish])];
export const wishState = (previousReply: string, ownerLine: string, habit: string) => ({ ...complaintState(previousReply, ownerLine), habit });

/**
 * Does the person tell the assistant how to speak to them, and is it this? State: `wishState`: one request says both, for it was measured
 * with the wish beside the line. Whether it is for good is asked apart, as of a complaint (`lastingQuestions`): 「别叫我主人了」 says no 以后.
 */
export const standingQuestions = (wording?: Wording): Question[] => [
  noul("tells", TELLS[wording ?? PICKED.tells]),
  noul("own", OWN[wording ?? PICKED.own]),
  noul("task", TASK[wording ?? PICKED.task]),
  noul("once", ONCE[wording ?? PICKED.once]),
  noul("asks", ASKS[wording ?? PICKED.asks]),
];

/**
 * The one number of a judgement: the least of its answers (a question whose yes speaks against counts as 1 − p), null when any of
 * `questions` was left unanswered — a judgement with a hole in it is no judgement.
 */
export function least(questions: readonly Question[], answer: (key: string) => number | undefined): number | null {
  const all = questions.map(({ key }) => {
    const p = answer(key);
    return typeof p !== "number" || !Number.isFinite(p) || p < 0 || p > 1 ? null : AGAINST.has(key) ? 1 - p : p;
  });
  return all.some((p) => p === null) ? null : Math.min(...(all as number[]));
}

/** Whether a score reaches a threshold: never with no score, never with no threshold. */
export const reaches = (score: number | null, at: number | null): boolean => score !== null && at !== null && score >= at;
