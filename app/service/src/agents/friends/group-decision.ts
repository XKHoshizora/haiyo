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

// A JavaScript word boundary does not recognise a Han letter. Segment the message once, including the gaps between words in
// Chinese and Japanese. Both ends must be boundaries: a short name in a longer word is no reason to displace the sixth Agent.
// Look for the name literally (it may itself contain several words, punctuation or a character special to a regular expression).
const words = new Intl.Segmenter(undefined, { granularity: "word" });
function namesIn(text: string): (name: string) => boolean {
  const boundaries = new Set([text.length]);
  for (const word of words.segment(text)) boundaries.add(word.index);
  return (name) => {
    if (!name) return false;
    for (let at = text.indexOf(name); at !== -1; at = text.indexOf(name, at + 1)) {
      if (boundaries.has(at) && boundaries.has(at + name.length)) return true;
    }
    return false;
  };
}

/** In order to ask about them, BEFORE the owner's share is read. Count equal names across the whole roster first: a stop, or
 * being the writer, does not make the other Agent of that name the one the message meant. A picked mention names its id, even when
 * the text alone would be ambiguous. Agent posts carry no picked mentions, so a written full handle counts too. */
export function candidates<T extends Candidate>(
  all: T[], writer: string, text: string, mentions: string[],
): Array<T & { label: string; named: boolean; mentioned: boolean }> {
  const counts = new Map<string, number>();
  for (const m of all) counts.set(m.name, (counts.get(m.name) ?? 0) + 1);
  const handles = new Set(text.toLowerCase().match(/@[a-z0-9_-]+(?:\.[a-z0-9_-]+)*/g) ?? []);
  const named = new Set(mentions);
  const says = namesIn(text);
  // When more than six names occur, a picked mention is the one unambiguous address even if the other names are in prose.
  for (const m of all) if (handles.has("@" + m.handle.toLowerCase()) || (counts.get(m.name) === 1 && says(m.name))) named.add(m.id);
  return all.filter((m) => !m.unavailable && m.id !== writer)
    .map((m) => ({ ...m, named: named.has(m.id), mentioned: mentions.includes(m.id), label: counts.get(m.name) === 1 ? m.name : `${m.name}（@${m.handle}）` }))
    .sort((a, b) => Number(b.mentioned) - Number(a.mentioned) || Number(b.named) - Number(a.named) || a.last - b.last);
}

/** The bench calls this same wording. Only the candidates are listed: the judge does not see a 500-member directory. */
export function groupState(options: readonly { label: string; mentioned?: boolean }[], lines: { earlier: TranscriptLine[]; latest: TranscriptLine }): string {
  // A picked @ can be written with a shared display name. The id settled at send time tells the judge WHICH handle
  // it means. Candidate order alone would leave two equal names in the question and no way to tell them apart.
  const addressed = options.filter((m) => m.mentioned).map((m) => m.label);
  const mentions = addressed.length ? `最新这条里提到的候选助手：${addressed.join("、")}。` : "";
  const before = lines.earlier.map(lineOf).join("\n") || FIRST_MESSAGE;
  return `这是 Agent 群，主人也会插话。问大家就是问每位助手。候选助手：${options.map((m) => m.label).join("、")}。${mentions}\n\n${EARLIER_HEADING}\n${before}\n\n${LATEST_HEADING}\n${lineOf(lines.latest)}`;
}

const key = (slot: number) => `ask_${slot}`;
export function groupQuestions(options: readonly { label: string }[], owner: boolean): Question[] {
  const asks = options.map((m, i) => ({ ...askQuestion(m.label), key: key(i) }));
  return owner ? [{ ...hushQuestion(), instructions: "主人在最新这条里，是不是让群里的助手停下、别再聊了？" }, ...asks] : asks;
}

/** The head has already answered and been taken off in the post's transaction. A new yes goes ahead of earlier unanswered requests,
 * once (including when somebody asks the same Agent again). Only the owner could have asked for silence. Failing to read an
 * Agent's new request gives nobody a new turn, but cannot take an earlier request away from somebody who has yet to answer. */
export function waitingAfter(
  options: readonly { id: string; label: string }[],
  remaining: string[],
  answers: ReadonlyMap<string, Answer> | null,
  owner: boolean,
  threshold = YES,
): string[] {
  if (!answers || !answeredAll(answers, groupQuestions(options, owner))) return owner ? [] : remaining;
  const score = (k: string) => {
    const a = answers.get(k);
    return a?.type === "noul" ? a.p : 0;
  };
  if (owner && score(HUSH) >= threshold) return [];
  const asked = options.map((m, i) => ({ id: m.id, p: score(key(i)) })).filter((m) => m.p >= threshold).sort((a, b) => b.p - a.p);
  return [...new Set([...asked.map((m) => m.id), ...remaining])];
}
