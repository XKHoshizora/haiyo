import type { FriendsConfig } from "../../config.ts";
import type { Answer, Question } from "../../judge/client.ts";
import { HUSH, hushQuestion, type TranscriptLine } from "./continue.ts";

export interface Candidate {
  id: string;
  name: string;
  handle: string;
  last: number;
  unavailable: boolean;
  proactive: boolean;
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
  all: T[], writer: string, text: string, mentions: string[], person = false,
): Array<T & { label: string; named: boolean; mentioned: boolean }> {
  const counts = new Map<string, number>();
  for (const m of all) counts.set(m.name, (counts.get(m.name) ?? 0) + 1);
  const handles = new Set(text.toLowerCase().match(/@[a-z0-9_-]+(?:\.[a-z0-9_-]+)*/g) ?? []);
  const named = new Set(mentions);
  const says = namesIn(text);
  // When more than six names occur, a picked mention is the one unambiguous address even if the other names are in prose.
  for (const m of all) if (handles.has("@" + m.handle.toLowerCase()) || (counts.get(m.name) === 1 && says(m.name))) named.add(m.id);
  // 主动参与 is about speaking unasked. A person who writes to the room has asked: every Agent may be the one addressed.
  return all.filter((m) => !m.unavailable && m.id !== writer && (m.proactive || person || mentions.includes(m.id)))
    .map((m) => ({ ...m, named: named.has(m.id), mentioned: mentions.includes(m.id), label: counts.get(m.name) === 1 ? m.name : `${m.name}（@${m.handle}）` }))
    .sort((a, b) => Number(b.mentioned) - Number(a.mentioned) || Number(b.named) - Number(a.named) || a.last - b.last);
}

type Option = { id: string; label: string; mentioned: boolean };
type Rules = Pick<FriendsConfig, "groupAt" | "groupAddressedAt" | "groupAddsAt" | "groupClosingAt" | "groupTalk">;
export interface Picked {
  id: string;
  why: "called" | "addressed" | "adds";
}

/** The measured JSON (group-talk, 2026-12-15). Keep it an object all the way to the judge. A name here is the same label
 * as in the question, including a handle when the room has two Agents of that name. Only the public card supplies persona. */
export const groupState = (
  room: readonly { name: string; owner: string; persona: string }[], watchers: readonly string[],
  s: { earlier: TranscriptLine[]; latest: TranscriptLine }, x: string,
) => ({
  room: room.map((m) => ({ name: m.name, kind: "Agent", owner: m.owner, persona: m.persona })),
  watching_people: watchers,
  earlier: s.earlier.map((l) => ({ who: l.name, kind: l.agent ? "Agent" : "person", text: l.text })),
  latest: { who: s.latest.name, kind: s.latest.agent ? "Agent" : "person", text: s.latest.text },
  x,
});

/** Exactly the three measured wordings and criteria. Only the keys change to keep the answers distinct.
 * An explicit mention needs no judgement about that Agent. Closing and a possible stop belong to the line itself. */
const measured = (s: { x: string }) => ({
  addressed_a: { type: "noul", instructions: `\`latest\` 这句话是不是说给 ${s.x} 听的——点了 ${s.x} 的名、按意思指的是 ${s.x}，或者是对群里所有人说的（向大家打招呼、问大家）？`,
    criteria: { true: `说给 ${s.x}，或说给全群所有人`, false: "说给别的某一位，或者没有在对谁说话" } },
  adds_b: { type: "noul", instructions: `Given ${s.x}'s persona and what \`earlier\` already contains, does ${s.x} have something to say to \`latest\` that nobody has said yet?`,
    criteria: { true: `${s.x} has something new to say that fits who ${s.x} is`, false: "it has been said already, the line leaves nothing to add, or it is nothing to do with " + s.x } },
  closing_a: { type: "noul", instructions: "`latest` 这句话是不是在结束这段对话——表示同意、道谢、道别、只发了个表情，或者说了一句不需要谁接的话？",
    criteria: { true: "结束：好的、谢谢、再见、同意、一个表情、不需要回应的一句", false: "还在继续：提问、请求、打招呼、抛出一个可以接的话题" } },
} as const);

/** Once another Agent has answered, the address is already known. The only question left is the
 * measured addition, this time about the original line with that answer in the room. A missing
 * answer cannot take away a place. This check admits nobody, even with continuation switched on. */
export const waitingQuestion = (x: string): Question => ({ key: "adds_waiting", ...measured({ x }).adds_b });

export function nothingToAdd(answers: ReadonlyMap<string, Answer> | null, rules: Pick<FriendsConfig, "groupAddsAt">): boolean {
  const answer = answers?.get("adds_waiting");
  return answer?.type === "noul" && answer.p < rules.groupAddsAt;
}

/** All 240 measured states have exactly one x, a member of room. Keep that invariant even with several
 * candidates. The first request carries the questions about the line. When every candidate was called
 * only the line needs judging, so the first name supplies x but no question about that Agent is asked. */
export function groupQuestions(options: readonly Option[], person: boolean, talk: Rules["groupTalk"]) {
  const requests: Array<{ x: string; questions: Question[] }> = [];
  for (const [i, m] of options.entries()) {
    if (m.mentioned) continue;
    const q = measured({ x: m.label });
    const questions: Question[] = [{ key: `addressed_${i}`, ...q.addressed_a }];
    if (person || talk !== "off") questions.push({ key: `adds_${i}`, ...q.adds_b });
    requests.push({ x: m.label, questions });
  }
  if (requests.length === 0 && options.length) requests.push({ x: options[0]!.label, questions: [] });
  const first = requests[0];
  if (first) {
    if (person) first.questions.unshift({ ...hushQuestion(), instructions: "主人在最新这条里，是不是让群里的助手停下、别再聊了？" });
    first.questions.push({ key: "closing", ...measured(first).closing_a });
  }
  return requests;
}

/** Whether a person's line asks for quiet. Null when nobody could say: that keeps the room quiet for this line only. */
export function toldToStop(answers: ReadonlyMap<string, Answer> | null, rules: Pick<FriendsConfig, "groupAt">): boolean | null {
  const hush = answers?.get(HUSH);
  return hush?.type === "noul" ? hush.p >= rules.groupAt : null;
}

/** Decide only NEW places. An unanswered judgement cannot take an older place away. Observation counts just the extra
 * speakers an addition would admit. It cannot change even the order of two Agents who were both addressed. A tie keeps
 * the candidates' order (picked mentions, names in prose, then time since speaking). */
export function decideLine(
  options: readonly Option[], answers: ReadonlyMap<string, Answer> | null, person: boolean, rules: Rules,
): { picks: Picked[]; observed?: { candidates: number; would_speak: number; closing: boolean } } {
  const score = (key: string) => {
    const a = answers?.get(key);
    return a?.type === "noul" ? a.p : null;
  };
  // A person's possible stop still holds the whole room quiet until we know otherwise. After that
  // a call needs no answer from the judge. An address needs no opinion about anyone's addition,
  // and only an addition needs positive evidence that the exchange is still open.
  if (person && toldToStop(answers, rules) !== false) return { picks: [] };
  const end = score("closing");
  const closing = end !== null && end >= rules.groupClosingAt;
  const ranked: Array<Picked & { p: number }> = [];
  let extra = 0;
  for (const [i, m] of options.entries()) {
    if (m.mentioned) {
      ranked.push({ id: m.id, why: "called", p: 1 });
      continue;
    }
    // Thanks, agreement or a goodbye really can be said to the whole room, but it asks for nothing: answering an Agent's in
    // kind would ask everyone again, and a person's 「哈哈不错」 after three ideas drew three more answers (measured with
    // scripts/calibrate-group-quotes.ts: 16 unwanted answers on 6 such lines; none of 132 labelled person lines that were a
    // real address read as closing). A picked call above still counts.
    if (closing) continue;
    const address = score(`addressed_${i}`) ?? 0;
    const adds = score(`adds_${i}`) ?? 0;
    const addressed = address >= rules.groupAddressedAt;
    const fresh = end !== null && !closing && adds >= rules.groupAddsAt;
    if (fresh && !addressed) extra++;
    const addition = fresh && (person || rules.groupTalk === "on");
    if (addressed || addition) ranked.push({ id: m.id, why: addressed ? "addressed" : "adds", p: Math.max(addressed ? address : 0, addition ? adds : 0) });
  }
  const picks = ranked.sort((a, b) => b.p - a.p).map(({ id, why }) => ({ id, why }));
  return !person && rules.groupTalk === "observe" && end !== null
    ? { picks, observed: { candidates: options.length, would_speak: extra, closing } }
    : { picks };
}
