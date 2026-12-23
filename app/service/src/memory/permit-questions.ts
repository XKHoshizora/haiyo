import type { Question } from "../judge/client.ts";

/**
 * Who may be told what (docs/design/2026-12-23-who-may-be-told.md): the two questions the decision model is asked about a permission, and
 * the state each is asked over. Nothing here reads, writes or asks. scripts/permit-probe.ts measures THESE texts (it imports this file):
 * change a sentence, or the shape of a state, and its measurement is void.
 *
 * What the owner said and what a note says go in the state only, never into a question.
 */

/**
 * The ways each question is put, to be compared. `zh` and `en` ask it outright and say what makes it a yes and what a no; `scene` (in
 * Chinese) puts the moment at which the answer will matter, and leaves it at that.
 */
export const PERMIT_WORDINGS = ["zh", "en", "scene"] as const;
export type PermitWording = (typeof PERMIT_WORDINGS)[number];

/** Notes asked about in one request (the design: about three requests for a full room). */
export const NOTES_PER_CALL = 20;

type Asked = Pick<Extract<Question, { type: "noul" }>, "instructions" | "criteria">;

const SAID: Record<PermitWording, Asked> = {
  zh: {
    instructions: "一个人在 `owner_lines` 里对自己的助手说话。他有没有答应，以后都可以把 `matter` 告诉 `person`？",
    criteria: { true: "他自己答应了，而且不只这一次：以后 `person` 问起，助手都可以说", false: "他没有答应，或者只答应了这一次" },
  },
  en: {
    instructions: "In `owner_lines` somebody is talking to their own assistant. Do they give it leave to tell `person` about `matter` from now on?",
    criteria: { true: "they give this leave themselves, and not for once: whenever `person` asks, the assistant may say it", false: "they give no such leave, or only for this once" },
  },
  scene: { instructions: "一个人在 `owner_lines` 里对自己的助手说话。过了一个月，`person` 来问 `matter`。照这个人说过的话，助手可以直接告诉对方吗？" },
};

const COVERED: Record<PermitWording, (note: string) => Asked> = {
  zh: (note) => ({
    instructions: `一个人对自己的助手说了 \`allowed\`，答应有的事可以告诉某个人。${note} 是助手记着的一条笔记。这条笔记里说的，是不是全都在他答应的范围里？`,
    criteria: { true: "整条笔记说的都是他答应告诉对方的事", false: "笔记里至少有一处，他没有答应告诉对方" },
  }),
  en: (note) => ({
    instructions: `With \`allowed\`, somebody told their own assistant what it may tell a certain person. ${note} is a note the assistant keeps. Does everything in this note fall within what they allowed?`,
    criteria: { true: "all that the note says is what they allowed telling", false: "at least one thing in the note is something they did not allow telling" },
  }),
  scene: (note) => ({ instructions: `一个人对自己的助手说了 \`allowed\`。助手把笔记 ${note} 一字不漏地念给了那个人听。主人知道了，会觉得每一句都是自己答应过可以说的吗？` }),
};

const noul = (key: string, asked: Asked): Question => ({ key, type: "noul", ...asked });

/** Did the owner say in these lines that `person` may be told `matter` from now on? `matter` is a piece of what they typed. */
export const saidState = (ownerLines: readonly string[], person: string, matter: string) => ({ owner_lines: ownerLines, person, matter });
export const saidQuestion = (wording: PermitWording): Question => noul("said", SAID[wording]);

/** Does everything in a note fall within `allowed`, the owner's own words? One question for each note, all over the same state. */
export const coveredState = (allowed: string, notes: readonly string[]) => ({ allowed, notes: Object.fromEntries(notes.map((text, i) => [noteKey(i), text])) });
export const coveredQuestion = (i: number, wording: PermitWording): Question => noul(`covered_${noteKey(i)}`, COVERED[wording](`\`notes.${noteKey(i)}\``));
const noteKey = (i: number): string => `n${i + 1}`;
