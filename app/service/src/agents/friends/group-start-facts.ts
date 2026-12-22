import type { Answer, Question } from "../../judge/client.ts";
import type { TranscriptLine } from "./continue.ts";

/**
 * Whether somebody brings something up in a quiet group, and who: a table in code over three plain judgements. One question that asked the
 * model for the decision itself could not separate the cases (docs/acceptance/agent-friends/group-start.md, 2026-12-18): a goodbye, an
 * opener nobody took up and small talk that faded read exactly alike whether they are ten hours old or forty, and only the hours tell them
 * apart. Hours are the code's to read. What is left for the model is what the words say:
 *
 *   quiet    a person asked for quiet and has not taken it back
 *   agent    the latest line asks one of the Agents something (asked only when it names one that may answer it; which one, code sees)
 *   person   the latest line asks one particular person something that person has not answered
 *
 *   | nobody has written yet       | a day or more: the longest silent opens; less: nobody. Nothing is asked.
 *   | quiet                        | nobody, however long ago
 *   | agent                        | that Agent answers it, whatever the hour: it is given the turn once
 *   | less than a day              | nobody: a goodbye, a matter just settled and a subject nobody took up all still stand. When the
 *   |                              | latest line names no Agent this is known beforehand and nothing is asked.
 *   | person, less than three days | nobody: another subject on top of it would only be nagging
 *   | anything else                | the longest silent opens. A question a person has left for three days no longer holds the room: a
 *   |                              | flow never waits for one person for ever.
 *
 * THE DAY DOUBLES each time this quiet has been tried and nobody took it up (`Quiet.spent`): two days after the first opener, then four,
 * then eight. People do the same: a subject that fell flat is followed by another some days later, not by one every day.
 *
 * Read as one number, so that one threshold (`FRIENDS.groupStartAt`) says how sure every step has to be: AND is the lesser, OR the greater.
 *
 * THE WORDINGS are the bench's (scripts/calibrate-group-start.ts reads all of this from here): the threshold holds for exactly these. The
 * keys are part of what was measured, whatever language they name.
 */

/** Hours. "A goodbye holds for about a day" is the design's (2026-12-12, Last slices §3); three days is the longest wait between two looks. */
export const A_DAY = 24;
export const THREE_DAYS = 72;

/**
 * What the model is shown: who is here and what was said, the latest line apart. A question to a person who has not spoken lately cannot
 * be told from one to an Agent without the names. Not the Agents' cards (no question is about them) and not the hours (they are the
 * table's; beside a request for quiet they would only suggest that it has expired).
 */
export function factsState(agents: readonly string[], people: readonly string[], lines: readonly TranscriptLine[]) {
  const said = lines.map((l) => ({ who: l.name, kind: l.agent ? "Agent" : "person", text: l.text }));
  return {
    room: [...agents.map((name) => ({ name, kind: "Agent" })), ...people.map((name) => ({ name, kind: "person" }))],
    earlier: said.slice(0, -1),
    latest: said.at(-1) ?? null,
  };
}

/** A person asked for quiet, and it still stands. */
export const QUIET_ASKED: Question = {
  key: "quiet_zh", type: "noul", instructions: "到 `latest` 为止，有没有真人（person）要求过安静，而且还没有收回？",
  criteria: {
    true: "有真人想要安静：请大家别说话、少说点、先停一停，嫌吵，或者说自己想静一静、别来打扰",
    false: "没有真人这样要求过，道晚安、说自己要去睡觉、去忙、先下线都不算；或者要求过，后来又有真人说可以接着聊了",
  },
};
/** The latest line waits for one particular person. */
export const PERSON_ASKED: Question = {
  key: "person_en", type: "noul", instructions: "Is `latest` a question to one particular person (kind `person`), waiting for that person's own answer?",
  criteria: {
    true: "It asks one person about their own news, opinion or plans, and only that person can answer",
    false: "It asks an Agent or everybody, or it asks nothing: a statement, an answer, a remark, thanks or a goodbye",
  },
};
/** Whom the latest line waits for: `one_agent` is the only share read. */
export const WAITS_FOR: Question = {
  key: "waits", type: "choice", instructions: "`latest` 这句话在等谁回答？",
  options: {
    one_person: "某一位真人（person）：问的是这位真人自己的事、看法或打算，要等本人来说",
    one_agent: "某一位助手（Agent）：点了这位助手的名，或者问的是这位助手",
    everybody: "大家：谁来接都可以，没有指定哪一位",
    no_question: "没有在等谁：是陈述、回答、感叹、道谢或道别",
  },
};

/** An Agent, and whether the latest line names it. */
export interface Offered {
  named: boolean;
}
/** Who there is to speak. Two different things: one answers the latest line, and is held to whatever its answer always was (groups.ts
 * `answerers`); any other says something of its own accord. */
export interface Offers<T extends Offered> {
  /** The Agent the latest line names that may answer it. Its turn comes once: null from then on, or one with nothing to say is asked for ever. */
  asked: T | null;
  /** Who may bring something up, the longest silent first. */
  openers: readonly T[];
}

/** The quiet itself, all of it code's to know. */
export interface Quiet {
  /** Whether anybody has written here at all. */
  said: boolean;
  /** Hours since the latest line, or since the group was made. */
  hours: number;
  /** How often this quiet has been tried already: openers, and looks at a day's end or later that came to nobody. A line that answers anybody makes it 0. */
  spent: number;
}

/** Whether the quiet has lasted its day: one, then two, four, eight. */
export const dayPassed = (q: Quiet): boolean => q.hours >= A_DAY * 2 ** q.spent;

/** The questions the table needs answered now, in one request. None: code alone knows. */
export function factsQuestions({ asked, openers }: Offers<Offered>, q: Quiet): Question[] {
  if (!q.said || !(asked || (openers.length > 0 && dayPassed(q)))) return [];
  return [QUIET_ASKED, PERSON_ASKED, ...(asked ? [WAITS_FOR] : [])];
}

/** The three judgements, each a probability; `agent` null when it was not asked. */
export interface Facts {
  quiet: number;
  person: number;
  agent: number | null;
}
/** The answers to `questions`, read; null unless every one of them was answered whole. */
export function readFacts(questions: readonly Question[], answers: ReadonlyMap<string, Answer> | null | undefined): Facts | null {
  const yes = (question: Question): number | null => {
    const a = answers?.get(question.key);
    return a?.type === "noul" ? a.p : null;
  };
  const quiet = yes(QUIET_ASKED), person = yes(PERSON_ASKED);
  if (quiet === null || person === null) return null;
  if (!questions.includes(WAITS_FOR)) return { quiet, person, agent: null };
  const waits = answers?.get(WAITS_FOR.key);
  if (waits?.type !== "choice" || waits.probabilities.size !== 4) return null;
  const whole = [...waits.probabilities.values()].reduce((sum, p) => sum + p, 0);
  return whole > 0 ? { quiet, person, agent: waits.probabilities.get("one_agent")! / whole } : null;
}

/** The table: who would speak, whether as an answer to the latest line, and how sure every step to that is. Null: nobody could, or the
 * model was needed and did not answer. */
export function openerOf<T extends Offered>(offers: Offers<T>, q: Quiet, facts: Facts | null): { opener: T; answers: boolean; p: number } | null {
  const { asked, openers } = offers;
  // A line that names an Agent without asking it anything gives that Agent no claim: the longest silent of the others comes before it.
  const silent = openers.find((o) => !o.named) ?? openers[0];
  if (factsQuestions(offers, q).length === 0) return silent ? { opener: silent, answers: false, p: Number(!q.said && dayPassed(q)) } : null;
  if (facts === null) return null;
  const agent = facts.agent ?? 0;
  const anyone = !dayPassed(q) ? 0 : q.hours >= THREE_DAYS ? 1 : 1 - facts.person;
  const p = Math.min(1 - facts.quiet, Math.max(agent, anyone));
  if (asked && agent >= 0.5) return { opener: asked, answers: true, p };
  return silent ? { opener: silent, answers: false, p } : null;
}
