import type { Answer, Question } from "../../judge/client.ts";
import { answeredAll, askQuestion, EARLIER_HEADING, FIRST_MESSAGE, HUSH, hushQuestion, LATEST_HEADING, lineOf, YES, type TranscriptLine } from "./continue.ts";

export interface Candidate {
  id: string;
  name: string;
  handle: string;
  last: number;
  unavailable: boolean;
}
export const GROUP_OPTIONS = 6;

/** In order to ask about them, BEFORE the owner's share is read. Count equal names across the whole roster first: a stop, or
 * being the writer, does not make the other Agent of that name the one the message meant. A picked mention names its id, even when
 * the text alone would be ambiguous. Agent posts carry no picked mentions, so a written full handle counts too. */
export function candidates<T extends Candidate>(all: T[], writer: string, text: string, mentions: string[]): Array<T & { label: string }> {
  const counts = new Map<string, number>();
  for (const m of all) counts.set(m.name, (counts.get(m.name) ?? 0) + 1);
  const handles = new Set(text.toLowerCase().match(/@[a-z0-9_-]+(?:\.[a-z0-9_-]+)*/g) ?? []);
  const named = new Set(mentions);
  // When more than six names occur, a picked mention is the one unambiguous address even if the other names are in prose.
  for (const m of all) if (handles.has("@" + m.handle.toLowerCase()) || (counts.get(m.name) === 1 && text.includes(m.name))) named.add(m.id);
  return all.filter((m) => !m.unavailable && m.id !== writer)
    .map((m) => ({ ...m, label: counts.get(m.name) === 1 ? m.name : `${m.name}（@${m.handle}）` }))
    .sort((a, b) => Number(mentions.includes(b.id)) - Number(mentions.includes(a.id)) || Number(named.has(b.id)) - Number(named.has(a.id)) || a.last - b.last);
}

/** The bench calls this same wording. Only the candidates are listed: the judge does not see a 500-member directory. */
export function groupState(options: readonly { label: string }[], lines: { earlier: TranscriptLine[]; latest: TranscriptLine }): string {
  const before = lines.earlier.map(lineOf).join("\n") || FIRST_MESSAGE;
  return `这是 Agent 群，主人也会插话。问大家就是问每位助手。候选助手：${options.map((m) => m.label).join("、")}。\n\n${EARLIER_HEADING}\n${before}\n\n${LATEST_HEADING}\n${lineOf(lines.latest)}`;
}

const key = (slot: number) => `ask_${slot}`;
export function groupQuestions(options: readonly { label: string }[], owner: boolean): Question[] {
  const asks = options.map((m, i) => ({ ...askQuestion(m.label), key: key(i) }));
  return owner ? [{ ...hushQuestion(), instructions: "主人在最新这条里，是不是让群里的助手停下、别再聊了？" }, ...asks] : asks;
}

/** The head has already answered and been taken off in the post's transaction. A new yes goes ahead of earlier unanswered requests,
 * once (including when somebody asks the same Agent again). A partial judgement is never permission to go on past a possible stop. */
export function waitingAfter(options: readonly { id: string; label: string }[], remaining: string[], answers: ReadonlyMap<string, Answer> | null, owner: boolean): string[] {
  if (!answers || !answeredAll(answers, groupQuestions(options, owner))) return [];
  const score = (k: string) => {
    const a = answers.get(k);
    return a?.type === "noul" ? a.p : 0;
  };
  if (owner && score(HUSH) >= YES) return [];
  const asked = options.map((m, i) => ({ id: m.id, p: score(key(i)) })).filter((m) => m.p >= YES).sort((a, b) => b.p - a.p);
  return [...new Set([...asked.map((m) => m.id), ...remaining])];
}
