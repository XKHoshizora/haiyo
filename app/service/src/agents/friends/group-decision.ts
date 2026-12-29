import type { FriendsConfig } from "../../config.ts";
import type { Answer, Question } from "../../judge/client.ts";
import { labelled } from "../mentions.ts";
import { callName, sameNamed, type Namesakes } from "../runtime/prompt.ts";
import { HUSH, hushQuestion, YES, type TranscriptLine } from "./continue.ts";

export interface Candidate {
  id: string;
  name: string;
  handle: string;
  last: number;
  unavailable: boolean;
  proactive: boolean;
}
/** How many Agents one line may give a turn, beyond those it called: as among friends, not everybody answers. */
export const GROUP_OPTIONS = 6;
/** How many are asked about a line, one small request each. More than may answer it, for a line that wants one from each reaches them all.
 * (The benches of single lines keep to `GROUP_OPTIONS`: their samples are labelled for six.) */
export const GROUP_ASKED = 12;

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

/** Whose full handle stands in the words, and whose name, over the whole roster. A name with its account beside it is read first, and as one
 * (mentions.ts `labelled`): written as a call it is that account's handle, else that account's name and no namesake's (`sure`). */
function written<T extends Candidate>(all: readonly T[], text: string): { byHandle: T[]; byName: T[]; sure: ReadonlySet<string> } {
  const labels = labelled(text, all);
  let rest = "", from = 0;
  for (const { start, end } of labels) {
    rest += `${text.slice(from, start)} `;
    from = end;
  }
  rest += text.slice(from);
  const meant = (called: boolean): Set<string> => new Set(labels.flatMap((l) => (l.who !== null && l.called === called ? [l.who.id] : [])));
  const at = meant(true), sure = meant(false);
  const handles = new Set(rest.toLowerCase().match(/@[a-z0-9_-]+(?:\.[a-z0-9_-]+)*/g) ?? []);
  const says = namesIn(rest);
  return {
    byHandle: all.filter((m) => at.has(m.id) || handles.has("@" + m.handle.toLowerCase())),
    byName: all.filter((m) => sure.has(m.id) || says(m.name)), sure,
  };
}

/**
 * Whom a line calls, by id: the picked mentions; without any, the full handles in it; without those, the names in its words. Settled over
 * the WHOLE roster, before anybody is left out as stopped, spent, closed to the writer or come in after the line: a call to somebody who
 * cannot answer is still theirs, and the next name in 「@小明 小红上次推荐的那家店怎么样？」 is only what it is about. Nobody calls
 * themselves; a name that two Agents share counts them both, so that neither is taken for the one that was meant, unless its account
 * stands beside it (`written`).
 */
export function whomItCalls(all: readonly Candidate[], writer: string, text: string, mentions: readonly string[]): string[] {
  if (mentions.length) return [...new Set(mentions)];
  const { byHandle, byName, sure } = written(all, text);
  const handles = byHandle.filter((m) => m.id !== writer);
  const called = handles.length ? handles : byName.filter((m) => m.id !== writer || !sure.has(m.id) && byName.some((o) => o.id !== writer && o.name === m.name));
  return called.map((m) => m.id);
}

/** In order to ask about them, BEFORE the owner's share is read. Count equal names across the whole roster first: a stop, or
 * being the writer, does not make the other Agent of that name the one the message meant. A picked mention names its id, even when
 * the text alone would be ambiguous. Agent posts carry no picked mentions, so a written full handle counts too. `namesakes`: those of the
 * whole group, a person or one who has left included (`namesakesHere`); absent, those among `all`. */
export function candidates<T extends Candidate>(
  all: T[], writer: string, text: string, mentions: string[], person = false, namesakes: Namesakes = sameNamed(all),
): Array<T & { label: string; named: boolean; mentioned: boolean }> {
  const counts = new Map<string, number>();
  for (const m of all) counts.set(m.name, (counts.get(m.name) ?? 0) + 1);
  // When more than six names occur, a picked mention is the one unambiguous address even if the other names are in prose.
  const { byHandle, byName, sure } = written(all, text);
  const named = new Set([...mentions, ...[...byHandle, ...byName.filter((m) => sure.has(m.id) || counts.get(m.name) === 1)].map((m) => m.id)]);
  // 主动参与 is about speaking unasked. A person who writes to the room has asked: every Agent may be the one addressed.
  return all.filter((m) => !m.unavailable && m.id !== writer && (m.proactive || person || mentions.includes(m.id)))
    .map((m) => ({ ...m, named: named.has(m.id), mentioned: mentions.includes(m.id), label: callName(m, namesakes) }))
    .sort((a, b) => Number(b.mentioned) - Number(a.mentioned) || Number(b.named) - Number(a.named) || a.last - b.last);
}

/** `proactive` false: it takes no part by itself, so it volunteers nothing (absent: it does). `named`: the line has its name (`candidates`). */
type Option = { id: string; label: string; mentioned: boolean; named?: boolean; proactive?: boolean };
type Rules = Pick<FriendsConfig, "groupAt" | "groupAddressedAt" | "groupAddsAt" | "groupClosingAt" | "groupTalk" | "groupRoomAt" | "groupEachAt"> & {
  /** The line only forwards what somebody else said (`rulesFor`): nobody is asked whether it wants quiet. */
  forwarded?: true;
};
export interface Picked {
  id: string;
  why: "called" | "addressed" | "adds";
  /** The line is said to it and asks each for an answer of their own (`EACH`). */
  each?: true;
  /** The line is said to it and asks them to talk something over among themselves (`DISCUSSION`). */
  discuss?: true;
  /** A person's line names it (`whomItCalls`), or is said to nobody else: a question of its own, not one put to them all. */
  named?: true;
}

/** The measured JSON (group-talk, 2026-12-15). Keep it an object all the way to the judge. A name here is the same label
 * as in the question, and as who said each line, including a handle when two here have that name. Only the public card supplies persona. */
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

/**
 * Whether a person's line leaves an answer to whoever here wants to give it: asked of the line once, beside `closing` and a possible stop.
 * "Is this said to X" cannot find that out. A question to the room is said to nobody in particular, so each Agent comes out half addressed
 * (0.58 to 0.75 for an open question on the live site, 2026-12-23), below the bar that keeps a line to nobody from drawing everybody, and
 * nobody answered. Wordings to choose from by measuring (scripts/calibrate-group-follow.ts --room; docs/acceptance/agent-friends/groups.md):
 * the service asks `ROOM_WORDING`, and nothing at all while `groupRoomAt` is null. `noReply` asks for the consequence, not the kind of line.
 * `zh` was asked until 2026-12-27: it hears questions and requests for words, and half hears a thing to DO (「一个小时后叫我去收衣服」 0.44 to
 * 0.74), so that among Agents that do not speak by themselves nobody took it.
 */
export const ROOM = "room";
export const ROOM_WORDINGS = {
  zh: { instructions: "`latest` 这句话，是不是在向群里的 Agent 问一件事、要一样东西，而且没有指定谁，哪一位来回应都行？",
    criteria: { true: "问知识、问意见、求推荐、请人帮忙想点什么或者写点什么，谁接都可以", false: "不等回应的一句话（说近况、感叹、反问、道谢），或者只说给某一位真人、某一位 Agent" } },
  task: { instructions: "`latest` 这句话，是不是在向群里的 Agent 问一件事、要一样东西，或者让人替他做一件事，而且没有指定谁，哪一位来接都行？",
    criteria: { true: "问知识、问意见、求推荐、请人帮忙想点什么或者写点什么、要人到点提醒他，谁接都可以", false: "不等回应的一句话（说近况、说自己打算做什么、感叹、反问、道谢），或者只说给某一位真人、某一位 Agent" } },
  en: { instructions: "Does `latest` ask for something that any one of the Agents in `room` may take up: an answer, an opinion, an idea, a hand?",
    criteria: { true: "a question or a request left open to whoever wants to answer", false: "a remark, an exclamation, thanks or a rhetorical question that waits for no answer, or a line to one particular person or one particular Agent" } },
  noReply: { instructions: "如果群里的 Agent 谁都不回应 `latest`，说这句话的人会不会觉得自己问了却没人理？",
    criteria: { true: "会：他在等群里的 Agent 给个回应，哪一位都行", false: "不会：这句话没有回应也很自然，或者他等的是某一位真人、某一位 Agent" } },
} as const satisfies Record<string, { instructions: string; criteria: { true: string; false: string } }>;
export type RoomWording = keyof typeof ROOM_WORDINGS;
/** What a line is held to, given whom it calls (`whomItCalls`). It is not put to the room when it picked somebody, or when one it calls is
 * not among those asked about (`options`: stopped, spent, closed to the writer, come in later): the question is that one's. An Agent asked
 * about that is only named needs no rule: `addressed` tells a call from 「小红推荐的那家店大家觉得怎么样？」. (An Agent with something of its
 * own to add may still say it, as beside one that answers.)
 *
 * `forwarded`: the line is somebody else's words, passed on (messages/forwarded.ts). What they ask for, quiet, an answer from each, a
 * discussion, anything of the room, whoever forwarded them did not ask: none of it is a question then. That something was forwarded can
 * still be said to an Agent, or give one something to add. */
export const rulesFor = <R extends Pick<Rules, "groupRoomAt" | "forwarded">>(rules: R, line: { picked: readonly string[]; called: readonly string[]; forwarded?: boolean }, options: ReadonlyArray<{ id: string }>): R =>
  line.forwarded ? { ...rules, groupRoomAt: null, groupEachAt: null, forwarded: true }
    : line.picked.length || line.called.some((id) => !options.some((m) => m.id === id)) ? { ...rules, groupRoomAt: null } : rules;
export const ROOM_WORDING: RoomWording = "task";
export const roomQuestion = (wording: RoomWording = ROOM_WORDING, key = ROOM): Question => ({ key, type: "noul", ...ROOM_WORDINGS[wording] });

/**
 * Whether a person's line asks each of those it is said to for an answer of their own, also asked of the line once. Whether a waiting Agent
 * still has something to add cannot find that out: after two books from others a third is hardly new, and of six Agents asked for one each
 * three gave their places up (0.81 to 0.84), beside rooms where one answer had settled it at the same scores (2026-12-23,
 * docs/acceptance/agent-friends/groups.md). Who is meant stays with `addressed`, at this question's number (`decideLine`),
 * so 「你们俩都说说」 reaches two; and the places it makes last (groups.ts `placesToCheck`). Wordings to choose from by measuring (scripts/calibrate-group-follow.ts
 * --each): the service asks `EACH_WORDING`, and nothing while `groupEachAt` is null. `others` asks for the consequence, not the kind of line.
 * `zhDiscuss` and `several` hear 「你们一起讨论一下」 as such a line too; they are measured against a question of its own (`DISCUSSION`, --discuss).
 */
export const EACH = "each";
export const EACH_WORDINGS = {
  zh: { instructions: "`latest` 这句话，是不是要听到的 Agent 每一位都给出自己的一份回答？",
    criteria: { true: "要的是一人一份：轮流说、各自报一个、各投一票，有一位不出声就缺了一份", false: "有一位答了就够：问知识、求推荐、请人帮忙、随口问问大家怎么看，或者要大家一起拿出一个结果" } },
  en: { instructions: "Does `latest` ask every Agent it is said to for an answer of that Agent's own?",
    criteria: { true: "one from each of them: taking turns, each naming something, each casting a vote, so that one is missing when one of them stays silent", false: "one answer will do, whoever gives it: something to know, a recommendation, a hand, what people think of it, or one result from all of them together" } },
  others: { instructions: "如果只有一位 Agent 回应了 `latest`，说这句话的人会不会接着问「其他几位呢」？",
    criteria: { true: "会：他要每一位都答，还没出声的他在等", false: "不会：有一位答了他就满意了，别的几位不说也没关系" } },
  zhDiscuss: { instructions: "`latest` 这句话，是不是要听到的 Agent 每一位都给出自己的一份回答？",
    criteria: { true: "要的是几位都开口：轮流说、各自报一个、各投一票，或者请他们一起讨论、商量、辩论一件事", false: "有一位答了就够：问知识、求推荐、请人帮忙、随口问问大家怎么看，或者只是说起一场讨论，没有请他们现在讨论" } },
  several: { instructions: "`latest` 这句话，是不是想听到群里的 Agent 有好几位开口，只有一位回答还不够？",
    criteria: { true: "想听好几位说：一人一份、轮流说、各投一票，或者请他们一起讨论、商量、辩论、出主意", false: "一位回答就够：问知识、求推荐、请人帮忙、随口问问大家怎么看、让某一位来总结或决定，或者只是说起一场讨论" } },
} as const satisfies Record<string, { instructions: string; criteria: { true: string; false: string } }>;
export type EachWording = keyof typeof EACH_WORDINGS;
export const EACH_WORDING: EachWording = "zh";
export const eachQuestion = (wording: EachWording = EACH_WORDING, key = EACH): Question => ({ key, type: "noul", ...EACH_WORDINGS[wording] });

/**
 * Whether a person's line asks the Agents to talk something over among themselves (「你们一起讨论一下」). `EACH` hears no such thing in it:
 * nobody is missing when one stays silent. As a question that one answer settles it got one answer and no discussion, for after that answer
 * nearly nobody has something new enough to say (`groupAddsAt`). Whoever it is said to is found as for `EACH` and speaks in turn, each
 * having read those before. Unlike one asked for each, it is a question put to all of them: it reaches six (`GROUP_OPTIONS`), words that only
 * end the exchange end it (groups.ts `placesAfter`), and once two have spoken (`oneVoice`) an Agent that clearly has nothing new (`newAt`)
 * gives its place up (`nothingToAdd`).
 *
 * `DISCUSSION`: the wording and the two numbers belong together and are set by one measurement (scripts/calibrate-group-follow.ts --discuss;
 * docs/acceptance/agent-friends/groups.md). `at` null: the question is not asked, and neither is it while `groupEachAt` is null.
 */
export const DISCUSS_WORDINGS = {
  zh: { instructions: "`latest` 这句话，是不是在请群里的 Agent 互相讨论一件事？",
    criteria: { true: "请他们一起讨论、商量、辩论、聊聊，或者一起出主意，要听到几位你一言我一语", false: "不是请他们讨论：问一个问题、求推荐、随口问问大家怎么看、交给一位做的事、让某一位总结或决定，或者只是说起一场讨论（别处的、已经结束的）" } },
  en: { instructions: "Does `latest` ask the Agents in `room` to talk something over among themselves?",
    criteria: { true: "it sets several of them talking about one matter: discuss it, debate it, put your heads together, chat about it among yourselves", false: "one answer will do: something to know, what people think of it, a task for one of them, a summary or a decision by one; or a discussion is only what the line tells of, elsewhere or already over" } },
} as const satisfies Record<string, { instructions: string; criteria: { true: string; false: string } }>;
export type DiscussWording = keyof typeof DISCUSS_WORDINGS;
export const DISCUSS = "discuss";
export const DISCUSSION: { wording: DiscussWording; at: number | null; newAt: number } = { wording: "zh", at: 0.5, newAt: 0.8 };
export const discussQuestion = (wording: DiscussWording = DISCUSSION.wording, key = DISCUSS): Question => ({ key, type: "noul", ...DISCUSS_WORDINGS[wording] });

/** Once another Agent has answered, the address is already known. The only question left is the
 * measured addition, this time about the original line with that answer in the room. A missing
 * answer cannot take away a place. This check admits nobody, even with continuation switched on. */
export const waitingQuestion = (x: string): Question => ({ key: "adds_waiting", ...measured({ x }).adds_b });

/** `discuss`: its place is in a discussion a person asked for. There one more voice is wanted, so only a clear no takes the place away. */
export function nothingToAdd(answers: ReadonlyMap<string, Answer> | null, rules: Pick<FriendsConfig, "groupAddsAt">, discuss = false): boolean {
  const answer = answers?.get("adds_waiting");
  return answer?.type === "noul" && answer.p < (discuss ? DISCUSSION.newAt : rules.groupAddsAt);
}

/** All 240 measured states have exactly one x, a member of room. Keep that invariant even with several
 * candidates. The first request carries the questions about the line. When every candidate was called
 * only the line needs judging, so the first name supplies x but no question about that Agent is asked. */
export function groupQuestions(options: readonly Option[], person: boolean, rules: Pick<Rules, "groupTalk" | "groupRoomAt" | "groupEachAt" | "forwarded">, discussAt = DISCUSSION.at) {
  const requests: Array<{ x: string; questions: Question[] }> = [];
  for (const [i, m] of options.entries()) {
    if (m.mentioned) continue;
    const q = measured({ x: m.label });
    const questions: Question[] = [{ key: `addressed_${i}`, ...q.addressed_a }];
    if (person || rules.groupTalk !== "off") questions.push({ key: `adds_${i}`, ...q.adds_b });
    requests.push({ x: m.label, questions });
  }
  if (requests.length === 0 && options.length) requests.push({ x: options[0]!.label, questions: [] });
  const first = requests[0];
  if (first) {
    if (person && !rules.forwarded) first.questions.unshift({ ...hushQuestion(), instructions: "主人在最新这条里，是不是让群里的助手停下、别再聊了？" });
    first.questions.push({ key: "closing", ...measured(first).closing_a });
    // Whoever is called answers: then nobody has to be found.
    if (person && rules.groupRoomAt !== null && !options.some((m) => m.mentioned)) first.questions.push(roomQuestion());
    // A call keeps its place anyway, so of one that is called there is nothing to learn. Several are told whether the line wants more than
    // one voice (said-before.ts `yourTurn`), called or not.
    if (person && rules.groupEachAt !== null && options.some((m, i) => i > 0 || !m.mentioned)) first.questions.push(eachQuestion(), ...(discussAt === null ? [] : [discussQuestion()]));
  }
  return requests;
}

/** Whether a person's line asks for quiet. Null when nobody could say: then only those the line calls answer it (`decideLine`). */
export function toldToStop(answers: ReadonlyMap<string, Answer> | null, rules: Pick<FriendsConfig, "groupAt">): boolean | null {
  const hush = answers?.get(HUSH);
  return hush?.type === "noul" ? hush.p >= rules.groupAt : null;
}

/** Whether a line ends the exchange: thanks, agreement, a goodbye, words that want no answer. Not when nobody could say. */
export function closes(answers: ReadonlyMap<string, Answer> | null, rules: Pick<FriendsConfig, "groupClosingAt">): boolean {
  const closing = answers?.get("closing");
  return closing?.type === "noul" && closing.p >= rules.groupClosingAt;
}

/** The one of `options` a line put to all of them suits best: how far it is said to that Agent and how sure that Agent has something of its
 * own to say count alike, and an even score goes by the candidates' order. It is put to them, so it is an address, whether or not they take
 * part by themselves; but to all of them, so it is not this one's alone (`named`). */
export function bestSuited(options: readonly { id: string }[], answers: ReadonlyMap<string, Answer> | null): Picked[] {
  const score = (key: string) => {
    const a = answers?.get(key);
    return a?.type === "noul" ? a.p : 0;
  };
  return options.map((m, i) => ({ id: m.id, p: score(`addressed_${i}`) + score(`adds_${i}`) })).sort((a, b) => b.p - a.p).slice(0, 1).map(({ id }) => ({ id, why: "addressed" }));
}

/** Decide only NEW places. An unanswered judgement cannot take an older place away. Observation counts just the extra
 * speakers an addition would admit. It cannot change even the order of two Agents who were both addressed. A tie keeps
 * the candidates' order (picked mentions, names in prose, then time since speaking). */
export function decideLine(
  options: readonly Option[], answers: ReadonlyMap<string, Answer> | null, person: boolean, rules: Rules, called: readonly string[] = [], discussAt = DISCUSSION.at,
): { picks: Picked[]; observed?: { candidates: number; would_speak: number; closing: boolean } } {
  const score = (key: string) => {
    const a = answers?.get(key);
    return a?.type === "noul" ? a.p : null;
  };
  // A person's request for quiet empties the room. While nobody can say whether the line was one, only those the person called (an @, a
  // handle or a name: `whomItCalls`) answer:
  // silence would leave them without a word for as long as the judge is away, and one answer too many to a 「别说了」 is the smaller harm.
  // An address needs no opinion about anyone's addition, and only an addition needs positive evidence that the exchange is still open.
  const stop = person && !rules.forwarded ? toldToStop(answers, rules) : false;
  if (stop === true) return { picks: [] };
  const end = score("closing");
  const closing = closes(answers, rules);
  // Asked for one from each, whoever the line is said to is found at that question's own, lower number. The higher one keeps Agents out of
  // remarks put to nobody, which such a line is not: 「One each, please」 is said to everybody at 0.73 to 0.81, and in 24 such lines those
  // it did not mean had 0.45 at the most (2026-12-23).
  const asks = (key: string, at: number | null) => {
    const p = score(key);
    return person && rules.groupEachAt !== null && at !== null && p !== null && p >= at;
  };
  // A line that asks for both wants one from each, and that is the stronger. To talk it over is no remark either: said to whom the same number finds.
  const each = asks(EACH, rules.groupEachAt), discuss = !each && asks(DISCUSS, discussAt);
  const saidAt = each || discuss ? Math.min(rules.groupAddressedAt, rules.groupEachAt!) : rules.groupAddressedAt;
  const ranked: Array<Picked & { p: number }> = [];
  let extra = 0;
  for (const [i, m] of options.entries()) {
    if (m.mentioned || (stop === null && called.includes(m.id))) {
      ranked.push({ id: m.id, why: "called", p: 1 });
      continue;
    }
    if (stop === null) continue;
    // Thanks, agreement or a goodbye really can be said to the whole room, but it asks for nothing: answering an Agent's in
    // kind would ask everyone again, and a person's 「哈哈不错」 after three ideas drew three more answers (measured with
    // scripts/calibrate-group-quotes.ts: 16 unwanted answers on 6 such lines; none of 132 labelled person lines that were a
    // real address read as closing). A picked call above still counts.
    if (closing) continue;
    const address = score(`addressed_${i}`);
    const adds = score(`adds_${i}`) ?? 0;
    const addressed = address !== null && address >= saidAt;
    const fresh = end !== null && !closing && adds >= rules.groupAddsAt;
    if (fresh && !addressed) extra++;
    const addition = fresh && (person || rules.groupTalk === "on") && m.proactive !== false;
    if (addressed || addition) ranked.push({ id: m.id, why: addressed ? "addressed" : "adds", p: Math.max(addressed ? address : 0, addition ? adds : 0) });
  }
  const addressed = ranked.filter((r) => r.why !== "adds");
  // Beside an @ a name in words calls nobody (`whomItCalls`), but 「@小明，和小红一起讨论」 asks for both of them by name. So it does where the line
  // is said to nobody but those it calls or names: in 「@小明，大家讨论一下小红的方案」 the name is only the matter.
  const calls = (r: Picked) => called.includes(r.id) || options.some((m) => m.id === r.id && (m.mentioned || m.named));
  const byName = discuss && addressed.every(calls);
  const named = new Set(person ? addressed.filter((r) => byName || called.includes(r.id) || addressed.length === 1).map((r) => r.id) : []);
  // Nobody answers so far, and the person asked the room for something. As among friends one of them takes it. A second is free to add.
  const room = score(ROOM);
  const asked = person && stop === false && !closing && rules.groupRoomAt !== null && room !== null && room >= rules.groupRoomAt;
  if (asked && !ranked.length) ranked.push(...bestSuited(options, answers).map((m) => ({ ...m, p: 1 })));
  ranked.sort((a, b) => b.p - a.p);
  // A remark nobody put to anyone is taken up by one, as among friends: 「闹钟响了三次我都没醒」 drew three answers at once. Whoever has
  // something to add to that answer is asked about it when it is there.
  const first = person ? ranked.find((r) => r.why === "adds") : undefined;
  // Was the room asked for something, though, and nobody in particular, then what that one has to add is the answer to it: a question of a
  // person's, which no round under way keeps waiting and no next line of theirs drops (groups.ts `goesFirst`, `owesPerson`).
  if (first && !addressed.length && asked) first.why = "addressed";
  // Six of them, beside whoever is called.
  let places = 0;
  const reached = ranked.filter((r) => each || r.why === "called" || places++ < GROUP_OPTIONS);
  // Some are asked to talk it over: nobody else opens it for them. What another has to add it can say when they have had their turn.
  const theirs = discuss && addressed.length > 0;
  const picks = reached.filter((r) => r.why !== "adds" || (!theirs && (!first || r === first))).map(({ id, why }): Picked => ({
    id, why, ...(why === "adds" ? {} : each ? { each } : { ...(discuss ? { discuss } : {}), ...(why === "addressed" && named.has(id) ? { named: true as const } : {}) }),
  }));
  return !person && rules.groupTalk === "observe" && end !== null
    ? { picks, observed: { candidates: options.length, would_speak: extra, closing } }
    : { picks };
}
