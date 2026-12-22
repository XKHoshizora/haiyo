import type { Answer, Question } from "../../judge/client.ts";
import type { TranscriptLine } from "./continue.ts";

/**
 * Whether somebody brings something up in a quiet group, as a table in code over three plain judgements. The one question of group-start.ts
 * asked the model for the decision itself and could not separate the cases (docs/acceptance/agent-friends/group-start.md, 2026-12-18): on
 * its bench a goodbye, an opener nobody took up and small talk that faded read exactly alike whether they are ten hours old or forty, and
 * only the hours tell them apart. Hours are the code's to read. What is left for the model is what the words say:
 *
 *   quiet    a person asked for quiet and has not taken it back
 *   agent    the latest line asks THIS Agent something it has not answered (asked only about an Agent the line names, which code sees)
 *   person   the latest line asks one particular person something that person has not answered
 *
 *   | nobody has written yet      | a day or more: the longest silent opens; less: nobody. Nothing is asked.
 *   | quiet                       | nobody, however long ago
 *   | agent                       | that Agent opens, whatever the hour
 *   | less than a day             | nobody: a goodbye, a matter just settled and a subject nobody took up all still stand. When the
 *   |                             | latest line names no Agent this is known beforehand and nothing is asked.
 *   | person, less than three days| nobody: another subject on top of it would only be nagging
 *   | anything else               | the longest silent opens. A question a person has left for three days no longer holds the room: a
 *   |                             | flow never waits for one person for ever.
 *
 * Read as one number, so that one threshold (`FRIENDS.groupStartAt`) says how sure every step has to be: AND is the lesser, OR the greater.
 *
 * NOT YET WHAT THE SERVICE ASKS (group-start.ts is): the wordings below are candidates which scripts/calibrate-group-start.ts
 * `--variant facts` compares in one request. The chosen ones stay and take the old question's place; the others go.
 */

/** Hours. "A goodbye holds for about a day" is the design's (2026-12-12, Last slices §3); three days is the longest wait between two looks. */
export const A_DAY = 24;
export const THREE_DAYS = 72;

type Answers = ReadonlyMap<string, Answer>;

/**
 * What the model is shown: who is here and what was said, the latest line apart. A person who has not spoken lately was nowhere in the old
 * state, so a question to them could not be told from one to an Agent. Not the cards (no question is about them) and not the hours (they
 * are the table's; beside a request for quiet they would only suggest that it has expired).
 */
export function factsState(agents: readonly string[], people: readonly string[], lines: readonly TranscriptLine[]) {
  const said = lines.map((l) => ({ who: l.name, kind: l.agent ? "Agent" : "person", text: l.text }));
  return {
    room: [...agents.map((name) => ({ name, kind: "Agent" })), ...people.map((name) => ({ name, kind: "person" }))],
    earlier: said.slice(0, -1),
    latest: said.at(-1) ?? null,
  };
}

/** One way to ask a judgement: its questions, and its answers as one probability (null: not answered). */
export interface Wording {
  ask: readonly Question[];
  read(answers: Answers): number | null;
}

const noul = (key: string, instructions: string, yes: string, no: string): Question => ({ key, type: "noul", instructions, criteria: { true: yes, false: no } });
const yesOf = (answers: Answers, key: string): number | null => {
  const a = answers.get(key);
  return a?.type === "noul" ? a.p : null;
};
const one = (q: Question): Wording => ({ ask: [q], read: (answers) => yesOf(answers, q.key) });

/** Whom the latest line waits for, as one choice: a third way to ask both `person` and `agent`. */
const waits: Question = {
  key: "waits", type: "choice", instructions: "`latest` 这句话在等谁回答？",
  options: {
    one_person: "某一位真人（person）：问的是这位真人自己的事、看法或打算，要等本人来说",
    one_agent: "某一位助手（Agent）：点了这位助手的名，或者问的是这位助手",
    everybody: "大家：谁来接都可以，没有指定哪一位",
    no_question: "没有在等谁：是陈述、回答、感叹、道谢或道别",
  },
};
const waitsFor = (option: string): Wording => ({
  ask: [waits],
  read(answers) {
    const a = answers.get(waits.key);
    const shares = a?.type === "choice" ? a.probabilities : null;
    if (shares === null || shares.size !== 4) return null;
    const whole = [...shares.values()].reduce((sum, p) => sum + p, 0);
    return whole > 0 ? shares.get(option)! / whole : null;
  },
});

/** A person asked for quiet, and it still stands. */
export const QUIET = {
  zh: one(noul("quiet_zh", "到 `latest` 为止，有没有真人（person）要求过安静，而且还没有收回？",
    "有真人想要安静：请大家别说话、少说点、先停一停，嫌吵，或者说自己想静一静、别来打扰",
    "没有真人这样要求过，道晚安、说自己要去睡觉、去忙、先下线都不算；或者要求过，后来又有真人说可以接着聊了")),
  en: one(noul("quiet_en", "Has a person (kind `person`) asked for quiet in this group, without taking it back since?",
    "A person asked the others to stop talking, talk less, pause or keep it down, or asked to be left alone for a while",
    "No person asked for that (saying good night, or going to bed, to work or offline, is not asking for it), or a person said afterwards that the chat may go on")),
  // The same in two halves: that it was asked for, and that it was taken back.
  two: {
    ask: [
      noul("quiet_said", "`earlier` 和 `latest` 里，有没有真人（person）请大家安静、少说话或者别打扰？",
        "有真人请别人别说话、少说点、先停一停，嫌吵，或者说自己想静一静",
        "真人只是在聊天、提问，或者道别、说自己要去睡觉、去忙、先下线"),
      noul("quiet_lifted", "`earlier` 和 `latest` 里，有没有真人（person）在请大家安静之后，又说可以接着聊了？",
        "先请过大家安静，后来又有真人说自己回来了、可以聊了",
        "没有人请过安静；或者请过以后，没有真人再说可以聊"),
    ],
    read(answers) {
      const said = yesOf(answers, "quiet_said"), lifted = yesOf(answers, "quiet_lifted");
      return said === null || lifted === null ? null : Math.min(said, 1 - lifted);
    },
  },
} satisfies Record<string, Wording>;

/** The latest line waits for one particular person. */
export const PERSON = {
  zh: one(noul("person_zh", "`latest` 是不是在问某一位真人（person），等这位真人回答？",
    "问的是一位真人自己的事、看法或打算，要等这位真人自己来说",
    "不是在等哪位真人：问的是助手（Agent）或者大家，或者只是陈述、回答、感叹、道谢、道别")),
  en: one(noul("person_en", "Is `latest` a question to one particular person (kind `person`), waiting for that person's own answer?",
    "It asks one person about their own news, opinion or plans, and only that person can answer",
    "It asks an Agent or everybody, or it asks nothing: a statement, an answer, a remark, thanks or a goodbye")),
  waits: waitsFor("one_person"),
} satisfies Record<string, Wording>;

/** The latest line waits for Agent `x`, the `i`th of those offered. */
export const AGENT = {
  zh: (x: string, i: number) => one(noul(`agent_zh_${i}`, `\`latest\` 是不是在问 ${x}，等 ${x} 回答或去做？`,
    `向 ${x} 提了一个问题或请求，要 ${x} 来回应`,
    `没有在等 ${x}：问的是别人或者大家，或者只是提到 ${x}、谢 ${x}、和 ${x} 道别`)),
  en: (x: string, i: number) => one(noul(`agent_en_${i}`, `Is \`latest\` asking ${x} for something, and waiting for ${x} to answer or do it?`,
    `It puts a question or a request to ${x}, which ${x} has to respond to`,
    `It does not wait for ${x}: it asks somebody else or everybody, or it only mentions ${x}, thanks ${x} or says goodbye to ${x}`)),
  // Which Agent is code's to say: the one the line names.
  waits: () => waitsFor("one_agent"),
} satisfies Record<string, (x: string, i: number) => Wording>;

/** Which wording of each judgement. */
export interface Wordings {
  quiet: keyof typeof QUIET;
  person: keyof typeof PERSON;
  agent: keyof typeof AGENT;
}

/** An Agent that could open, in the keeper's order (`candidates`: whoever the latest line names first, then the longest silent). */
export interface Offered {
  name: string;
  named: boolean;
}

/** Whether the table needs the model at all: something was said, and either a day has passed or the latest line names an Agent. */
export const factsNeeded = (openers: readonly Offered[], said: boolean, quietHours: number): boolean =>
  openers.length > 0 && said && (quietHours >= A_DAY || openers.some((o) => o.named));

/** The questions of these wordings, each once: they go in one request, about one state. */
export function factsQuestions(openers: readonly Offered[], wordings: readonly Wordings[]): Question[] {
  const asked = new Map<string, Question>();
  for (const w of wordings) {
    const all = [QUIET[w.quiet], PERSON[w.person], ...openers.flatMap((o, i) => (o.named ? [AGENT[w.agent](o.name, i)] : []))];
    for (const q of all.flatMap((wording) => wording.ask)) asked.set(q.key, q);
  }
  return [...asked.values()];
}

/** The three judgements, each a probability; `agent` by opener (0 for one the latest line does not name). Null: not every one was answered. */
export interface Facts {
  quiet: number;
  person: number;
  agent: number[];
}
export function readFacts(openers: readonly Offered[], answers: Answers | null | undefined, w: Wordings): Facts | null {
  if (!answers) return null;
  const quiet = QUIET[w.quiet].read(answers), person = PERSON[w.person].read(answers);
  const agent = openers.map((o, i) => (o.named ? AGENT[w.agent](o.name, i).read(answers) : 0));
  return quiet === null || person === null || agent.includes(null) ? null : { quiet, person, agent: agent as number[] };
}

/** The table: who would open, and how sure every step to that is. Null: nobody could, or the model was needed and did not answer. */
export function openerOf<T extends Offered>(openers: readonly T[], said: boolean, quietHours: number, facts: Facts | null): { opener: T; p: number } | null {
  const first = openers[0];
  if (first === undefined) return null;
  const day = quietHours >= A_DAY;
  if (!factsNeeded(openers, said, quietHours)) return { opener: first, p: Number(day && !said) };
  if (facts === null) return null;
  const agent = Math.max(...facts.agent);
  const anyone = !day ? 0 : quietHours >= THREE_DAYS ? 1 : 1 - facts.person;
  return { opener: agent > 0 ? openers[facts.agent.indexOf(agent)]! : first, p: Math.min(1 - facts.quiet, Math.max(agent, anyone)) };
}
