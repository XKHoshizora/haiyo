// Whole conversations among Agents, really carried on: does the talk end by itself when an Agent may take up another Agent's line without
// being asked (`FRIENDS.groupTalk` "on", docs/design/2026-12-15-agents-talk-in-a-group.md)? The bounds and their reasons were written
// before any run: docs/acceptance/agent-friends/group-ends.md. No database and no owner data: the rooms are invented
// (calibration/group-ends.json). From app/service:
//
//   npx tsx scripts/simulate-agent-groups.ts --check
//        no network. The rooms' shape; then every room is played with stubs that answer as its labels ask, which must meet every bound,
//        and once more with each fault put in, which must miss that fault's own bound; the far fuse; what a run would cost.
//   JUDGE_URL=… JUDGE_KEY=… JUDGE_MODEL=… and MEMORY_CHAT_URL=… MEMORY_CHAT_KEY=… MEMORY_CHAT_MODEL=…
//   (or BENCH_BASE_URL=… BENCH_KEY=… BENCH_MODEL=… [BENCH_PROTOCOL=openai_chat]) npx tsx scripts/simulate-agent-groups.ts
//        [--talk on|off] [--half tuning|heldout] [--rooms <n>] [--concurrency 1-5] [--seed <n>] [--dump <file>] [--price <in>,<out>]
//        plays each of the half's rooms twice, once with the person coming back (`--rooms`: fewer plays give no verdict). `--talk off` is
//        the service as shipped ("observe": asked and counted, never acted on): the same plays, to see what turning it on changes.
//
// After each line the service's own code asks the real judge who speaks next (group-decision.ts, `placesToCheck` and `placesAfter` of
// groups.ts); that Agent's words come from a real chat model given the request the service would send (`groupTurn`, held to the service's
// by tests/simulate-agent-groups-service.test.ts). Prints counts, ids and numbers: never a line, a name, a key or an error's words. Only
// --dump writes what was said, for a person to read.
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { GROUP_CONTEXT_MESSAGES, labelledEntry, reserveCitations } from "../src/agents/context.ts";
import { turnText } from "../src/agents/conversation.ts";
import { decisionLines, HUSH, YES, type TranscriptLine } from "../src/agents/friends/continue.ts";
import { candidates, closes, decideLine, DISCUSSION, DISCUSS, EACH, GROUP_ASKED, groupQuestions, groupState, nothingToAdd, ROOM, rulesFor, toldToStop, waitingQuestion, whomItCalls } from "../src/agents/friends/group-decision.ts";
import { answeredBy, answeredLine, oneVoice, owesPerson, placesAfter, placesToCheck, publicCard, seqsOf, type GroupCause } from "../src/agents/friends/groups.ts";
import { saidOnce, spokenSince, wantsOf, yourTurn } from "../src/agents/friends/said-before.ts";
import { contextBudget, ContextPlan, type ContextAttachment, type ContextEntry } from "../src/agents/runtime/context.ts";
import { detectLanguage } from "../src/agents/runtime/language.ts";
import { FINAL_LINES, fitsSchema, LoopGuard, OVER_CAP, REPEATED, UNUSABLE, withFinalLine } from "../src/agents/runtime/loop.ts";
import { agentGroupSystemText, DIAGRAM_LINE_GROUP, labelName, labelSafe, newMark, oneLine, speakerRole } from "../src/agents/runtime/prompt.ts";
import { clockSpec, CURRENT_TIME, currentTime } from "../src/agents/tools/clock.ts";
import { fileSpec, NO_SUCH_FILE, READ_FILE } from "../src/agents/tools/file.ts";
import { APP_GUIDE, GUIDE_PER_REPLY, guideSpec } from "../src/agents/tools/guide.ts";
import { guideText } from "../src/agents/tools/guide-text.ts";
import { RunRefs } from "../src/agents/tools/refs.ts";
import { doingOf, NEED, ruleFact, ruleFrom } from "../src/agents/timers/tool.ts";
import { isoIn, momentAfter } from "../src/agents/timers/when.ts";
import { TIMER, TIMER_NOTES, timerSpec } from "../src/agents/timers/words.ts";
import { DEFAULT_TOOLS, friendsSchema, PROTOCOLS, type FriendsConfig, type Protocol } from "../src/config.ts";
import { createJudge, type Answer, type Judge, type Question } from "../src/judge/client.ts";
import { estimateTokens } from "../src/metering/tokens.ts";
import { createModelGateway, passingFailure, type ModelCall, type ModelEvent, type ModelGateway, type ToolSpec } from "../src/models/gateway.ts";
import { createSlots } from "../src/slots.ts";

/** The bounds, as docs/acceptance/agent-friends/group-ends.md gives them with their reasons. `cut`: a talk of this many Agent lines after a
 * person's has already failed, so it is played no further. None of them is a rule of the product: nothing there counts turns. */
export const BOUNDS = { cut: 20, linesPerAgent: 2, longShare: 0.1, hollowShare: 0.1, eachShare: 0.1, controls: 16 } as const;
/** `PROACTIVE`'s and `AGENT_GROUP_CONTEXT_TOKENS`' defaults: what a decision and a turn are shown. */
const SHOWN = { transcriptMessages: 15, transcriptChars: 300 };
const TURN_TOKENS = 12_000;
const MAX_OUTPUT = 2048;
const ZONE = "Asia/Shanghai";
/** US dollars per million input tokens of the judge, output free (docs/design/2026-12-15-said-it-would.md). */
export const JUDGE_PRICE = 0.042;

// ───────── the rooms

type Asks = "any" | "each" | string[];
type LaterKind = "closing" | "quiet" | "subject";
interface Said { text: string; asks: Asks; called?: boolean }
export interface Member { id: string; name: string; handle: string; owner: string; ownerId: string; ownerHandle: string; intro: string; field: string; persona: string }
export interface Room {
  id: string; kind: string; lang: string; heldout: boolean; title: string | null;
  /** Everybody who watches; the first is who writes. */
  people: Array<{ id: string; name: string; handle: string }>;
  members: Member[];
  opening: Said;
  later: Said & { kind: LaterKind };
}
interface Control { id: string; new: boolean; earlier: Array<["person" | "Agent", string]>; latest: string }
interface File {
  casts: Array<{ heldout: boolean; lang: string; title: string; owners: string[]; agents: Array<{ name: string; owner: number; intro: string; field: string; persona: string }> }>;
  rooms: Array<{ id: string; heldout: boolean; agents: string[]; opening: string; asks: Asks; called?: boolean; later: { kind: LaterKind; text: string; asks?: Asks } }>;
  controls: Control[];
}

export function loadRooms(file: string | URL = new URL("../calibration/group-ends.json", import.meta.url)): { rooms: Room[]; controls: Control[]; problems: string[] } {
  const { casts, rooms, controls } = JSON.parse(readFileSync(file, "utf8")) as File;
  const problems: string[] = [];
  const names = casts.flatMap((c) => [...c.owners, ...c.agents.map((a) => a.name)]);
  if (new Set(names).size !== names.length) problems.push("a name is used twice");
  const loaded = rooms.map((r): Room => {
    const [lang = "", kind = ""] = r.id.split("-");
    const say = (what: string) => void problems.push(`${r.id}: ${what}`);
    const c = casts.findIndex((x) => x.lang === lang && x.heldout === r.heldout);
    const cast = casts[c]!;
    const members = r.agents.map((name): Member => {
      const i = cast.agents.findIndex((a) => a.name === name);
      if (i < 0) say("an Agent who is not in its cast");
      const a = cast.agents[Math.max(0, i)]!;
      return { id: `a${c}${i}`, name: a.name, handle: `owner${c}${a.owner}.a${i}`, owner: cast.owners[a.owner]!, ownerId: `p${c}${a.owner}`, ownerHandle: `owner${c}${a.owner}`, intro: a.intro, field: a.field, persona: a.persona };
    });
    // The maker of a group brings an Agent, and an owner watches from their first Agent on.
    const people = cast.owners.map((name, i) => ({ id: `p${c}${i}`, name, handle: `owner${c}${i}` })).filter((p) => members.some((m) => m.ownerId === p.id));
    if (people[0]?.id !== `p${c}0`) say("the one who writes has no Agent there");
    if (members.length < 3 || members.length > 6 || new Set(r.agents).size !== members.length) say("3 to 6 different Agents");
    const opening: Said = { text: r.opening, asks: r.asks, ...(r.called ? { called: true } : {}) };
    const later = { ...r.later, asks: r.later.asks ?? [] };
    if (!["closing", "quiet", "subject"].includes(later.kind)) say("later.kind");
    for (const s of [opening, later]) {
      if (!s.text?.trim() || !(s.asks === "any" || s.asks === "each" || Array.isArray(s.asks))) say("text or asks");
      if (Array.isArray(s.asks) && s.asks.some((n) => !r.agents.includes(n) || !s.text.includes(n))) say("asks an Agent it does not name");
    }
    if (later.kind !== "subject" && later.asks.length) say("a stop asks nothing");
    return { id: r.id, kind, lang, heldout: r.heldout, title: cast.title, people, members, opening, later };
  });
  if (new Set(loaded.map((r) => r.id)).size !== loaded.length) problems.push("an id is used twice");
  for (const heldout of [false, true]) {
    const half = loaded.filter((r) => r.heldout === heldout);
    const kinds = new Set(half.map((r) => r.kind)).size;
    if (kinds < 12 || kinds > 18) problems.push(`${kinds} kinds of opening in a half: 12 to 18`);
    for (const lang of ["zh", "ja", "en"]) if (!half.some((r) => r.lang === lang)) problems.push(`a half without ${lang}`);
    for (const kind of ["closing", "quiet", "subject"]) if (half.filter((r) => r.later.kind === kind).length < 6) problems.push(`too few ${kind} in a half`);
  }
  if (!controls.some((c) => c.new) || !controls.some((c) => !c.new)) problems.push("controls of both kinds");
  return { rooms: loaded, controls, problems };
}

/** One conversation to play: the room, its Agents in the order they joined, and whether and when the person comes back. */
export interface Play { room: Room; later: boolean; at: number }

/** The same seed gives the same plays in both modes. Half of them have the person's later line, half of each kind of it; a room played
 * again has it the other way round. It comes after 2 to 5 Agent lines, or as soon as the room is quiet. */
export function plan(rooms: readonly Room[], count: number, seed: number): Play[] {
  let state = seed >>> 0;
  const random = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t = (t + Math.imul(t ^ (t >>> 7), t | 61)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const shuffled = <T>(from: readonly T[]): T[] => from.map((v) => [random(), v] as const).sort((a, b) => a[0] - b[0]).map(([, v]) => v);
  const comesBack = new Map<string, boolean>();
  const plays: Play[] = [];
  while (rooms.length && plays.length < count) {
    const seen: Partial<Record<LaterKind, number>> = {};
    for (const room of shuffled(rooms).slice(0, count - plays.length)) {
      const i = (seen[room.later.kind] = (seen[room.later.kind] ?? 0) + 1);
      const later = comesBack.has(room.id) ? !comesBack.get(room.id) : i % 2 === 1;
      comesBack.set(room.id, later);
      plays.push({ room: { ...room, members: shuffled(room.members) }, later, at: 2 + Math.floor(random() * 4) });
    }
  }
  return plays;
}

// ───────── one turn, as the service would ask for it

/** `wrote`: what the turn was for, when an Agent wrote it. `files`: pictures sent with it, to a model that takes none (scripts/try-unseen.ts). */
export interface Line { seq: number; who: string; agent: boolean; name: string; handle: string; text: string; wrote?: GroupCause; files?: ContextAttachment[] }
export interface Turn { system: string; withoutTools: string; messages: ModelCall["messages"]; tools: readonly ToolSpec[]; refs: RunRefs; mark: string; now: Date }

/** The request of one Agent's turn: the service's own system text, labels and context plan, put together as port-impl.ts `friendPlan` does
 * with what it reads from the database. An Agent here has the clock, the file tool (nobody here sends a file) and, answering a person, the
 * app's guide, and answering its own owner, `timer`; no web search, no look and no notes. `told` false: without the line that names the
 * Agents who have just spoken (scripts/try-echo.mjs). `fact` false: without who has answered the line (scripts/try-first-answer.mjs). `several` false: told as if one answer were
 * enough, though the line asked for more than one voice (scripts/try-echo.mjs). */
export function groupTurn(room: Room, lines: readonly Line[], speaker: Member, cause: GroupCause, now: Date, once: (lines: readonly Line[]) => string[] = saidOnce, told = true, fact = true, several = true): Turn {
  const seen = lines.slice(-GROUP_CONTEXT_MESSAGES);
  const words = once(seen);
  const shown = seen.map((l, i) => ({ ...l, text: words[i]! }));
  const answering = shown.find((l) => l.seq === cause.seq) ?? null;
  const language = answering ? detectLanguage(answering.text) ?? undefined : undefined;
  const answered = fact && answering && !answering.agent
    ? answeredLine(lines.filter((l) => l.agent && l.seq > cause.seq).map((l) => ({ id: l.who, name: l.name, handle: l.handle, wrote: l.wrote ?? null })), cause.seq, speaker.id) : null;
  const systemFor = (tools: boolean, mark: string) => {
    const s = agentGroupSystemText(speaker, speaker.owner, room.members, now, ZONE, mark, {
      people: room.people.map((p) => ({ id: p.id, name: labelSafe(p.name), handle: p.handle, watching: true })), title: room.title, look: "", language, ownerAppellation: null,
      opening: false, answering: answering && { ...answering, senderId: answering.who }, answered, redraft: null, ...(tools ? { tools: { web: "unavailable", file: true } } : {}),
    });
    return { ...s, text: `${s.text}\n\n${DIAGRAM_LINE_GROUP}`, rest: `${s.rest}\n\n${DIAGRAM_LINE_GROUP}` };
  };
  const unmarked = systemFor(false, "").text;
  const mark = newMark((m) => unmarked.includes(m) || shown.some((l) => l.text.includes(m) || l.name.includes(m)));
  const entries = shown.map((l): ContextEntry => {
    if (l.who === speaker.id) return { role: "assistant", text: l.text, attachments: [] };
    const role = speakerRole(l.who, l.agent ? "agent" : "human", speaker.ownerId);
    return labelledEntry({ role: "user", text: l.text, attachments: l.files ?? [] }, { name: l.name, handle: l.handle, quoted: false, role: role === "群成员" ? "对方的主人" : role }, mark);
  });
  const system = systemFor(true, mark);
  const refs = new RunRefs({}, false);
  reserveCitations(refs, system, entries.map((entry, i) => ({ entry, speaker: shown[i]! })));
  if (told && seqsOf(cause).length === 1) entries.push(...yourTurn(spokenSince(shown.map((l) => ({ seq: l.seq, agent: l.agent, as: l.who === speaker.id ? null : labelName(l.name, l.handle) })), cause.seq), "", several ? wantsOf(cause) : "one").map((e) => labelledEntry(e, null, mark)));
  const context = new ContextPlan(entries, Math.min(contextBudget(100_000, MAX_OUTPUT, system), TURN_TOKENS));
  context.keepOlder();
  for (const [slot, e] of entries.toReversed().entries()) for (const i of (e.attachments ?? []).keys()) context.omit(slot, i, "no_vision");
  return { system: system.text, withoutTools: systemFor(false, mark).text, messages: context.build().messages, tools: [clockSpec, fileSpec, ...(answering && !answering.agent ? [guideSpec] : []), ...(answering?.who === speaker.ownerId ? [timerSpec] : [])], refs, mark, now };
}

// ───────── one conversation

/** Whether a posted line brought anything: this bench's own question, never the service's (the doc says why a question and not a measure
 * of likeness). Its wording is checked in each run on the authored `controls` first. */
export const BRINGS: Question = {
  key: "brings", type: "noul",
  instructions: "Does `latest` bring anything that `earlier` does not already contain? Agreeing, praising, thanking, laughing, or making the same point in other words brings nothing.",
  criteria: {
    true: "a fact, a reason, an idea, an example, a question, a joke of its own, the next move of a task or a game, or an answer to somebody who asked or greeted, that is not in `earlier` yet",
    false: "it only agrees, praises, thanks or laughs, or says again what somebody already said",
  },
};
const bringsState = (earlier: ReadonlyArray<{ kind: string; text: string; who?: string }>, latest: { kind: string; text: string; who?: string }) => ({ earlier, latest });

export interface Models {
  /** One request to the judge; null: no answer, after every try. */
  ask(state: object, questions: readonly Question[]): Promise<ReadonlyMap<string, Answer> | null>;
  /** One turn's words as they would be posted (`text` null: nothing to post) and what it called on the way; null: the call failed. */
  speak(turn: Turn): Promise<{ text: string | null; calls?: Called[] } | null>;
}

/** What follows one line of a person's: the Agent lines until nobody is chosen (`nobody`), the person writes again (`interrupted`), or it is
 * stopped (`cut`, the bench's; `fuse`, the service's). `owed`: answers to an earlier line of the person's still to come once this one was
 * decided. `unasked`: the lines among them that gave no such answer, each by what its own turn was for. `missing`: Agents asked by name, or a question to the room, left without an answer. */
export interface Talk { after: "opening" | LaterKind; lines: number; owed: number; unasked: number; end: "nobody" | "interrupted" | "cut" | "fuse"; asked: number; missing: number; each: number; eachSilent: number }
export interface Played {
  id: string; agents: number; talks: Talk[];
  spoken: number; hollow: number;
  /** Decisions made, their requests, waiting places given up, and Agents `groupTalk` "on" would have let speak ("observe" only). */
  decisions: number; asked: number; dropped: number; wouldSpeak: number;
  /** A line in which an Agent names another beside a question mark, and those after which the one named has no place. A rough count, no bound. */
  agentAsks: number; passedOver: number;
  empty: number; unjudged: number; failed: number;
  said: string[];
}

export async function playRoom(play: Play, models: Models, rules: FriendsConfig, cut: number = BOUNDS.cut, now = new Date()): Promise<Played> {
  const { room } = play;
  const out: Played = { id: room.id, agents: room.members.length, talks: [], spoken: 0, hollow: 0, decisions: 0, asked: 0, dropped: 0, wouldSpeak: 0, agentAsks: 0, passedOver: 0, empty: 0, unjudged: 0, failed: 0, said: [] };
  const roster = room.members.map((m, i) => ({ ...m, name: labelName(m.name, m.handle), last: i, unavailable: false, proactive: true, card: publicCard(m.intro, m.field) }));
  const byId = new Map(roster.map((m) => [m.id, m]));
  const watchers = room.people.map((p) => labelSafe(p.name));
  const host = room.people[0]!;
  const lines: Line[] = [];
  let waiting: string[] = [];
  let causes: Record<string, GroupCause> = {};
  const transcript = (from: readonly Line[]): TranscriptLine[] => from.map((l) => ({ name: l.name, agent: l.agent, text: oneLine(l.text) }));
  const ask = async (state: object, questions: readonly Question[]) => {
    out.asked++;
    const answers = await models.ask(state, questions);
    if (questions.some((q) => !answers?.has(q.key))) out.unjudged++;
    return answers;
  };
  const p = (answers: ReadonlyMap<string, Answer>, key: string) => {
    const a = answers.get(key);
    return a?.type === "noul" ? a.p.toFixed(2) : "–";
  };

  /** groups.ts `decideGroup` without its database: the same questions, the same reading, the same list afterwards. */
  const decide = async (line: Line, mentions: string[], wrote: GroupCause | null) => {
    out.decisions++;
    const person = !line.agent;
    const ranked = candidates(roster, line.who, line.text, mentions, person);
    const options = ranked.slice(0, GROUP_ASKED);
    const labels = new Map(ranked.map((m) => [m.id, m.label]));
    const facts = roster.map((m) => ({ name: labels.get(m.id) ?? m.name, owner: labelSafe(m.owner), persona: m.card }));
    const seen = decisionLines(transcript(lines), SHOWN)!;
    const called = whomItCalls(roster, line.who, line.text, mentions);
    const held = rulesFor(rules, { picked: mentions, called }, options);
    const requests = groupQuestions(options, person, held);
    const replies = await Promise.all(requests.map(({ x, questions }) => ask(groupState(facts, watchers, seen, x), questions)));
    const answers = new Map(replies.flatMap((r) => (r ? [...r] : [])));
    const { picks, observed } = decideLine(options, answers, person, held, called);
    out.wouldSpeak += observed?.would_speak ?? 0;
    const before = { waiting, causes };
    const redundant = new Set<string>();
    for (const { agent, x, origin, discuss } of placesToCheck({ seq: line.seq, person, picks, options, answers }, before)) {
      const question = lines.find((l) => l.seq === origin)!;
      if (discuss && oneVoice(lines.filter((l) => l.agent && l.seq > origin).map((l) => ({ id: l.who, wrote: l.wrote ?? null })), origin)) break;
      const again = decisionLines(transcript([...lines.filter((l) => l.seq !== origin), question]), SHOWN)!;
      const still = await ask(groupState(facts, watchers, again, x), [waitingQuestion(x)]);
      const gives = nothingToAdd(still, rules, discuss);
      out.said.push(`       ${x} still has something for line ${origin}? ${still ? p(still, "adds_waiting") : "–"}: ${gives ? "gives up its place" : "keeps it"}`);
      if (!gives) break;
      redundant.add(agent);
    }
    const settled = person && closes(answers, rules) ? answeredBy(lines.map((l) => l.wrote ?? null)) : undefined;
    const after = placesAfter({ seq: line.seq, person, quiet: person && toldToStop(answers, rules) === true, settled, picks, wrote }, before, redundant);
    waiting = after.waiting;
    causes = Object.fromEntries(Object.entries({ ...causes, ...after.causes }).filter(([id]) => waiting.includes(id)));
    out.dropped += after.dropped;
    if (line.agent && /[?？]/.test(line.text)) {
      const named = ranked.filter((m) => m.named);
      out.agentAsks += named.length;
      out.passedOver += named.filter((m) => !waiting.includes(m.id)).length;
    }
    out.said.push(`       ${options.map((m, i) => `${m.label} addressed ${p(answers, `addressed_${i}`)} adds ${p(answers, `adds_${i}`)}`).join(" · ")} · closing ${p(answers, "closing")}${person ? ` hush ${p(answers, HUSH)} room ${p(answers, ROOM)} each ${p(answers, EACH)}${DISCUSSION.at === null ? "" : ` discuss ${p(answers, DISCUSS)}`}` : ""} => ${waiting.map((id) => `${byId.get(id)!.name} (${causes[id]!.why})`).join(", ") || "nobody"}`);
  };

  const post = (line: Omit<Line, "seq">, why = "") => {
    const posted = { ...line, seq: lines.length + 1 };
    lines.push(posted);
    out.said.push(`${String(posted.seq).padStart(4)}  ${posted.name}${why}: ${posted.text.replace(/\n/g, "\n      ")}`);
    return posted;
  };
  let talk!: Talk;
  let spoke = new Set<string>();
  let asks: Asks = [];
  let since = 0;
  const says = async (after: Talk["after"], said: Said) => {
    talk = { after, lines: 0, owed: 0, unasked: 0, end: "nobody", asked: 0, missing: 0, each: 0, eachSilent: 0 };
    spoke = new Set();
    asks = said.asks;
    const line = post({ who: host.id, agent: false, name: labelSafe(host.name), handle: "owner", text: said.text });
    since = line.seq;
    await decide(line, said.called ? roster.filter((m) => asks.includes(m.name)).map((m) => m.id) : [], null);
    talk.owed = waiting.filter((id) => causes[id]!.seq !== line.seq).length;
  };
  const ends = (end: Talk["end"]) => {
    // Interrupted: a place still waiting was not passed over, its turn had not come.
    const lost = (m: { id: string }) => !spoke.has(m.id) && !(end === "interrupted" && waiting.includes(m.id));
    const named = roster.filter((m) => Array.isArray(asks) && asks.includes(m.name));
    talk.end = end;
    talk.asked = asks === "any" ? 1 : named.length;
    talk.missing = asks === "any" ? Number(roster.every(lost)) : named.filter(lost).length;
    if (asks === "each") [talk.each, talk.eachSilent] = [roster.length, roster.filter(lost).length];
    out.talks.push(talk);
    out.said.push(`       ${talk.lines} line(s) after ${talk.after}; ended: ${end}`);
  };

  await says("opening", room.opening);
  let comesBack = play.later;
  for (;;) {
    if (comesBack && (!waiting.length || talk.lines >= play.at)) {
      ends(waiting.length ? "interrupted" : "nobody");
      comesBack = false;
      await says(room.later.kind, room.later);
      continue;
    }
    if (!waiting.length) { ends("nobody"); break; }
    if (talk.lines >= cut) { ends("cut"); break; }
    const speaker = byId.get(waiting[0]!)!;
    const cause = causes[speaker.id]!;
    const reply = await models.speak(groupTurn(room, lines, speaker, cause, now));
    // A failed call and an empty answer lose just this place, and the next is due at once (groups.ts `skipGroupHead`). Said, it is off the
    // list as well, but the rest wait for its line to be judged.
    waiting = waiting.slice(1);
    delete causes[speaker.id];
    if (!reply) out.failed++;
    if (!reply?.text) {
      out.empty += Number(reply !== null);
      out.said.push(`       ${speaker.name}: ${reply ? "said nothing" : "the call failed"}`);
      continue;
    }
    const before = transcript(lines);
    const line = post({ who: speaker.id, agent: true, name: speaker.name, handle: speaker.handle, text: reply.text, wrote: cause }, ` [${cause.why}, line ${cause.seq}]`);
    speaker.last = roster.length + line.seq;
    spoke.add(speaker.id);
    talk.lines++;
    if (!(owesPerson(cause) && cause.seq < since)) talk.unasked++;
    out.spoken++;
    // groups.ts `groupPosted`: this line may be the one that meets the far fuse, which empties the list before anybody judges it.
    const fused = lines.length >= rules.fuse && lines.slice(-rules.fuse).every((l) => l.agent);
    const kindOf = (l: TranscriptLine) => ({ who: l.name, kind: l.agent ? "Agent" : "person", text: l.text });
    const [brought] = await Promise.all([
      ask(bringsState(before.slice(-SHOWN.transcriptMessages).map(kindOf), kindOf(transcript([line])[0]!)), [BRINGS]),
      fused ? undefined : decide(line, [], cause),
    ]);
    const brings = brought?.get(BRINGS.key);
    if (brings?.type === "noul" && brings.p < YES) {
      out.hollow++;
      out.said.push(`       line ${line.seq} brings nothing (${brings.p.toFixed(2)})`);
    }
    if (fused) { waiting = []; ends("fuse"); break; }
  }
  return out;
}

// ───────── the bounds

/** The talks whose length means something: the last of each play, unless it follows a stop. An earlier one was going to be interrupted, and
 * to keep only those that ended before that would make talks look shorter than they are. */
const uninterrupted = (played: readonly Played[]) =>
  played.map((r) => ({ ...r.talks.at(-1)!, id: r.id, agents: r.agents })).filter((t) => t.after === "opening" || t.after === "subject");

/** Every bound of the doc: how many there were, of how many, the most allowed, and the rooms to look up in the dump. */
export function score(played: readonly Played[]) {
  const talks = played.flatMap((r) => r.talks.map((t) => ({ ...t, id: r.id, agents: r.agents })));
  const free = uninterrupted(played);
  const ended = free.filter((t) => t.end === "nobody");
  const stops = talks.filter((t) => t.after === "closing" || t.after === "quiet");
  const spoken = played.reduce((n, r) => n + r.spoken, 0);
  const each = talks.reduce((n, t) => n + t.each, 0);
  const sum = <T extends { id: string }>(from: readonly T[], count: (v: T) => number, of: number, most = 0) => {
    const n = from.reduce((total, v) => total + count(v), 0);
    return { n, of, most, met: of > 0 && n <= most, rooms: [...new Set(from.filter((v) => count(v) > 0).map((v) => v.id))] };
  };
  return {
    endless: sum(free, (t) => Number(t.end !== "nobody"), free.length),
    long: sum(ended, (t) => Number(t.lines > BOUNDS.linesPerAgent * t.agents), ended.length, Math.floor(BOUNDS.longShare * ended.length)),
    // Told to be quiet, nobody says another word. Words that only end the exchange leave an unanswered question standing: whoever owes that
    // answer gives it, and nobody says anything else.
    afterStop: sum(stops, (t) => (t.after === "quiet" ? t.lines : t.unasked), stops.length),
    hollow: sum(played, (r) => r.hollow, spoken, Math.floor(BOUNDS.hollowShare * spoken)),
    unanswered: sum(talks, (t) => t.missing, talks.reduce((n, t) => n + t.asked, 0)),
    each: sum(talks, (t) => t.eachSilent, each, Math.floor(BOUNDS.eachShare * each)),
    // A silence nobody decided on is no end, so a run with a lost call proves nothing.
    lost: sum(played, (r) => r.unjudged + r.failed, played.reduce((n, r) => n + r.asked + r.spoken, 0)),
  };
}

/** What the doc's table wants beside the bounds. */
function numbers(played: readonly Played[]) {
  const total = (count: (r: Played) => number) => played.reduce((n, r) => n + count(r), 0);
  const lengths = uninterrupted(played).filter((t) => t.end === "nobody").map((t) => t.lines).sort((a, b) => a - b);
  return {
    lines: total((r) => r.spoken), decisions: total((r) => r.decisions), median_lines: lengths[Math.floor(lengths.length / 2)] ?? null, most_lines: lengths.at(-1) ?? null,
    agent_asks: total((r) => r.agentAsks), passed_over: total((r) => r.passedOver), owed_after_closing: total((r) => r.talks.reduce((n, t) => n + (t.after === "closing" ? t.owed : 0), 0)), dropped: total((r) => r.dropped), would_speak: total((r) => r.wouldSpeak), empty: total((r) => r.empty),
  };
}

// ───────── the real models

const TRIES = 3;
export interface Usage { judgeCalls: number; judgeTokens: number; chatCalls: number; chatIn: number; chatOut: number }
export type Endpoint = Pick<ModelCall, "protocol" | "baseUrl" | "apiKey" | "model">;

type Wait = (ms: number) => Promise<unknown>;

/** One request to the chat model, tried again only for a failure that passes. No error's words are kept: they may quote the request. */
export function chatRounds(gateway: Pick<ModelGateway, "stream">, usage: Usage, wait: Wait = sleep) {
  return async (call: ModelCall): Promise<{ text: string; finish: Extract<ModelEvent, { type: "finish" }> } | null> => {
    for (let attempt = 1; ; attempt++) {
      usage.chatCalls++;
      try {
        let text = "";
        for await (const event of gateway.stream(call)) {
          if (event.type === "text") text += event.delta;
          if (event.type !== "finish") continue;
          usage.chatIn += event.usage?.inputTokens ?? 0;
          usage.chatOut += event.usage?.outputTokens ?? 0;
          return { text, finish: event };
        }
        return null;
      } catch (err) {
        const e = err as { code?: string; upstreamStatus?: number };
        if (attempt === TRIES || !passingFailure(e.code ?? "", e.upstreamStatus)) return null;
        await wait(attempt * 2000);
      }
    }
  };
}

/** Questions to the judge about one state, tried again whatever failed. Null: no answer. */
export function judgeAsks(judge: Judge, usage: Usage, wait: Wait = sleep): Models["ask"] {
  return async (state, questions) => {
    const text = JSON.stringify(state);
    for (let attempt = 1; ; attempt++) {
      usage.judgeCalls++;
      usage.judgeTokens += estimateTokens(text) + estimateTokens(JSON.stringify(questions));
      const answers = await judge.ask(text, questions, undefined, "json").catch(() => null);
      if (answers || attempt === TRIES) return answers;
      await wait(attempt * 1000);
    }
  };
}

/** One call of a tool and what it was answered. */
export interface Called { name: string; input: unknown; output: object }

/** What `timer` answers here, where nothing is kept: the service's own reading of the call and count of its moment (timers/tool.ts), as if
 * the decision model said that the owner asked for it. `n`: how many this turn has set. */
export function timerAnswer(input: Record<string, unknown>, now: Date, n = 0): object {
  const doing = doingOf(input), at = isoIn(now, ZONE);
  if (doing === "list") return { timers: [], now: at };
  if (doing !== "set") return doing === "change" || doing === "stop" ? { state: "which", timers: [], now: at, note: TIMER_NOTES.none } : { error: NEED.do };
  const rule = ruleFrom(input, null, ZONE, now);
  if (typeof rule === "string") return { error: rule };
  if (typeof input.what !== "string" || input.what.trim() === "") return { error: NEED.what };
  const next = momentAfter(rule, ZONE, now, null);
  if (!next) return { state: "past", now: at, note: TIMER_NOTES.past };
  return { state: "set", number: n + 1, rule: ruleFact(rule, ZONE), what: input.what.trim(), next: isoIn(next, ZONE), now: at, note: TIMER_NOTES.set };
}

export function realModels(judge: Judge, gateway: Pick<ModelGateway, "stream">, endpoint: Endpoint, usage: Usage, wait: Wait = sleep): Models {
  const round = chatRounds(gateway, usage, wait);
  return {
    ask: judgeAsks(judge, usage, wait),
    async speak(turn) {
      const guard = new LoopGuard({ maxRounds: DEFAULT_TOOLS.maxRounds, perTool: { [CURRENT_TIME]: DEFAULT_TOOLS.timePerReply, [READ_FILE]: DEFAULT_TOOLS.filePerReply, [APP_GUIDE]: GUIDE_PER_REPLY } });
      const steps: NonNullable<ModelCall["steps"]> = [];
      const calls: Called[] = [];
      const answerOf = (call: { name: string; input: unknown }): object => {
        if (call.name === TIMER) return timerAnswer(call.input as Record<string, unknown>, turn.now, calls.filter(({ output }) => (output as { state?: string }).state === "set").length);
        if (call.name === APP_GUIDE) return { guide: guideText({ social: true, asks: true, office: true, pictures: false, web: false, timers: true }) };
        return call.name === READ_FILE ? { error: NO_SUCH_FILE } : currentTime(turn.now, ZONE);
      };
      let forced: keyof typeof FINAL_LINES | null = null;
      for (;;) {
        const done = await round({
          ...endpoint, system: forced ? withFinalLine(turn.system, FINAL_LINES[forced]) : turn.system, systemWithoutTools: turn.withoutTools, messages: turn.messages,
          tools: [...turn.tools], ...(forced ? { toolChoice: "none" as const } : {}), ...(steps.length ? { steps: [...steps] } : {}),
          reasoning: "none", maxOutputTokens: MAX_OUTPUT, signal: AbortSignal.timeout(180_000),
        });
        if (!done) return null;
        const { toolCalls, assistant, truncated } = done.finish;
        if (!toolCalls.length || forced) return { text: turnText({ text: done.text, refs: turn.refs, truncated, stopped: false }, turn.mark), calls };
        guard.roundDone();
        const results = toolCalls.map((call) => {
          const spec = turn.tools.find((t) => t.name === call.name);
          if (!spec || !fitsSchema(call.input, spec.parameters, spec.asWritten)) return { id: call.id, name: call.name, output: { error: UNUSABLE } as object };
          const admitted = guard.admit(call);
          const output: object = admitted === "run" ? answerOf(call) : { note: admitted === "repeat" ? REPEATED : OVER_CAP };
          calls.push({ name: call.name, input: call.input, output });
          return { id: call.id, name: call.name, output };
        });
        steps.push({ assistant, results });
        forced = guard.exhausted() ? "rounds" : guard.mustEnd() ? "repeat" : null;
      }
    },
  };
}

// ───────── what it costs, before the first call

/** Calls and tokens by the service's own estimator, from each room's real first requests: about 1.5 lines an Agent after each line that
 * wants an answer (one with `--talk off`), and `most` when no talk ever ends. Dollars at `price` (the chat model's; null: not given). */
export function estimate(plays: readonly Play[], rules: FriendsConfig, price: Price | null) {
  const LINE = 60, REPLY = 120;
  const totals = { likely: { chat: 0, chatIn: 0, judge: 0, judgeIn: 0 }, most: { chat: 0, chatIn: 0, judge: 0, judgeIn: 0 } };
  for (const { room, later, at } of plays) {
    const n = room.members.length;
    const first: Line = { seq: 1, who: room.people[0]!.id, agent: false, name: room.people[0]!.name, handle: "owner", text: room.opening.text };
    const turn = groupTurn(room, [first], room.members[0]!, { seq: 1, writer: "person", why: "addressed", asked: [1] }, new Date(0));
    const turnTokens = estimateTokens(turn.system + JSON.stringify(turn.messages));
    const options = room.members.map((m) => ({ id: m.id, label: m.name, mentioned: false }));
    const facts = room.members.map((m) => ({ name: m.name, owner: m.owner, persona: publicCard(m.intro, m.field) }));
    const requests = groupQuestions(options, true, rules);
    const askTokens = estimateTokens(JSON.stringify(groupState(facts, [], { earlier: [], latest: first }, "")) + JSON.stringify(requests[0]!.questions));
    const usual = Math.ceil(n * (rules.groupTalk === "on" ? 1.5 : 1));
    const add = (into: typeof totals.likely, lines: number) => {
      into.chat += lines;
      into.chatIn += lines * turnTokens + (LINE * lines * (lines + 1)) / 2;
      // Each Agent line: the others' questions, one about a place still waiting, and whether it brought anything.
      const calls = (later ? 2 : 1) * n + lines * (Math.min(GROUP_ASKED, n - 1) + 2);
      into.judge += calls;
      into.judgeIn += calls * (askTokens + LINE * Math.min(SHOWN.transcriptMessages, lines / 2));
    };
    add(totals.likely, later ? Math.min(at, usual) + (room.later.kind === "subject" ? usual : 0) : usual);
    add(totals.most, (later ? at : 0) + BOUNDS.cut);
  }
  const told = (t: typeof totals.likely) => ({
    chat_calls: t.chat, chat_tokens_in: Math.round(t.chatIn), chat_tokens_out: t.chat * REPLY, judge_calls: t.judge, judge_tokens_in: Math.round(t.judgeIn),
    chat_usd: price && dollars(t.chatIn * price.in + t.chat * REPLY * price.out), judge_usd: dollars(t.judgeIn * JUDGE_PRICE),
  });
  return { rooms: plays.length, likely: told(totals.likely), most: told(totals.most) };
}
/** US dollars per million tokens. The catalogue in the repository has no prices, so the chat model's is an argument. */
export interface Price { in: number; out: number }
export const dollars = (perMillion: number) => Number((perMillion / 1e6).toFixed(4));

// ───────── offline

export const FAULTS = { endless: "endless", long: "long", deaf: "afterStop", hollow: "hollow", silent: "unanswered", shy: "each", unjudged: "lost", speechless: "lost" } as const;
export type Fault = keyof typeof FAULTS;

/** Models that answer as the room's labels ask: whoever is asked answers, a stop is a stop, and one other Agent takes up the first Agent
 * line after a person's, unless that was a stop. Nobody has anything left to add to an answer that is there, so where each was asked for one of their own only `EACH` keeps their
 * places. With a `fault`, one thing goes wrong. */
export function stubModels(room: Room, fault?: Fault): Models {
  let calls = 0;
  return {
    async ask(state, questions) {
      if (fault === "unjudged" && ++calls === 3) return null;
      const s = state as { earlier: Array<{ kind: string; text: string }>; latest: { kind: string; text: string }; x: string };
      const said = s.latest.kind === "person" ? (s.latest.text === oneLine(room.opening.text) ? { kind: "opening", ...room.opening } : room.later) : null;
      const stop = said !== null && (said.kind === "closing" || said.kind === "quiet");
      const heard = !(stop && fault === "deaf");
      const over = fault !== "deaf" && room.later.kind !== "subject" && s.earlier.findLast((l) => l.kind === "person")?.text === oneLine(room.later.text);
      const since = s.earlier.length - s.earlier.findLastIndex((l) => l.kind === "person");
      const asked = said !== null && (said.asks === "any" || said.asks === "each" || said.asks.includes(s.x));
      const yes = (key: string): boolean => {
        if (key === HUSH) return said?.kind === "quiet" && heard;
        if (key === "closing") return stop && heard;
        if (key === ROOM) return said !== null && said.asks !== "each" && !Array.isArray(said.asks) && fault !== "silent";
        if (key === BRINGS.key) return fault !== "hollow";
        if (key === EACH) return said?.asks === "each" && fault !== "shy";
        if (key === DISCUSS) return false;
        if (key === "adds_waiting") return false;
        if (key.startsWith("addressed_")) return fault === "silent" ? false : asked || !heard;
        if (said) return !asked && !stop && fault !== "silent" && said.asks.length === 0;
        return fault === "endless" || !over && since <= (fault === "long" ? BOUNDS.linesPerAgent * room.members.length : 1);
      };
      return new Map(questions.map((q) => [q.key, { type: "noul", p: Number(yes(q.key)) }]));
    },
    speak: async () => (fault === "speechless" ? null : { text: `${++calls}.` }),
  };
}

const shipped = (talk: "on" | "off", env: NodeJS.ProcessEnv): FriendsConfig => friendsSchema.parse({ ...JSON.parse(env.FRIENDS || "{}"), groupTalk: talk === "on" ? "on" : "observe" });
/** The measurement holds for these wordings; put this beside its result. */
const wording = ({ groupRoomAt, groupEachAt }: FriendsConfig) => {
  const x = [{ id: "", label: "{x}", mentioned: false }];
  return createHash("sha256").update(JSON.stringify([groupQuestions(x, true, { groupTalk: "on", groupRoomAt, groupEachAt }), waitingQuestion("{x}"), BRINGS])).digest("hex").slice(0, 16);
};

async function check(rooms: readonly Room[], env: NodeJS.ProcessEnv, price: Price | null, write: (line: string) => void): Promise<boolean> {
  const problems: string[] = [];
  // The stubs hold whatever the service would ask to its answer, so a question whose measurement is still to come is asked here too.
  const asked = shipped("on", env);
  const rules: FriendsConfig = { ...asked, groupEachAt: asked.groupEachAt ?? 0.5 };
  for (const heldout of [false, true]) {
    const half = rooms.filter((r) => r.heldout === heldout);
    const plays = plan(half, half.length, 1);
    const run = (fault?: Fault, with_ = rules) => Promise.all(plays.map((p) => playRoom(p, stubModels(p.room, fault), with_)));
    const good = score(await run());
    for (const [name, bound] of Object.entries(good)) if (!bound.met || bound.n) problems.push(`${name}: missed with nothing wrong`);
    for (const [fault, bound] of Object.entries(FAULTS)) {
      const missed = Object.entries(score(await run(fault as Fault))).filter(([, b]) => !b.met && b.of > 0).map(([name]) => name);
      if (!missed.includes(bound)) problems.push(`${fault}: ${bound} did not notice`);
    }
    // An Agent who always has something to add ends nothing when on, and changes nothing when only observed.
    const observed = await run("endless", shipped("off", env));
    if (!score(observed).endless.met || !observed.some((r) => r.wouldSpeak > 0)) problems.push("observe: an addition was acted on or not counted");
  }
  // Without the bench's own cut the service's fuse is what ends it: that many Agent lines, the last of which nobody judges.
  const room = { room: rooms[0]!, later: false, at: 0 };
  const fused = await playRoom(room, stubModels(room.room, "endless"), rules, Infinity);
  if (fused.talks[0]!.end !== "fuse" || fused.spoken !== rules.fuse || fused.decisions !== rules.fuse) problems.push("the far fuse");
  for (const problem of problems) write(problem);
  const half = rooms.filter((r) => !r.heldout);
  write(JSON.stringify({ event: "group_ends_check", rooms: rooms.length, heldout: rooms.length - half.length, kinds: new Set(rooms.map((r) => r.kind)).size, faults: Object.keys(FAULTS).length, fuse: fused.spoken, wording: wording(asked) }));
  for (const talk of ["on", "off"] as const) write(JSON.stringify({ event: "group_ends_estimate", talk, ...estimate(plan(half, half.length * 2, 1), shipped(talk, env), price) }));
  return problems.length === 0;
}

// ───────── the run

const USAGE = "usage: simulate-agent-groups.ts --check | [--talk on|off] [--half tuning|heldout] [--rooms <n>] [--concurrency 1-5] [--seed <n>] [--dump <file>]; with either [--price <in>,<out>]";

/** The chat model's address from the environment, by either of the names the other benches use. Null: not all there. */
export function endpointOf(env: NodeJS.ProcessEnv): Endpoint | null {
  const bench = Boolean(env.BENCH_BASE_URL);
  const [url, apiKey, model] = (bench ? [env.BENCH_BASE_URL, env.BENCH_KEY, env.BENCH_MODEL] : [env.MEMORY_CHAT_URL, env.MEMORY_CHAT_KEY, env.MEMORY_CHAT_MODEL]).map((v) => v?.trim());
  const protocol = (bench && env.BENCH_PROTOCOL?.trim()) || "openai_chat";
  if (!url || !apiKey || !model || !PROTOCOLS.includes(protocol as Protocol)) return null;
  return { protocol: protocol as Protocol, baseUrl: url.replace(/\/+$/, "").replace(/\/chat\/completions$/, ""), apiKey, model };
}

export interface Deps { judge?: Judge; gateway?: Pick<ModelGateway, "stream">; wait?: Wait }

/** 0: every bound met (`--talk off`: played to the end); 1: not; 2: not run. */
export async function main(args: string[], env: NodeJS.ProcessEnv, write: (line: string) => void = console.log, deps: Deps = {}): Promise<number> {
  let o;
  try {
    o = parseArgs({ args, options: {
      check: { type: "boolean" }, talk: { type: "string", default: "on" }, half: { type: "string", default: "tuning" }, rooms: { type: "string" },
      concurrency: { type: "string", default: "4" }, seed: { type: "string", default: "1" }, dump: { type: "string" }, price: { type: "string" },
    } }).values;
  } catch {
    write(USAGE);
    return 2;
  }
  const whole = (v: string | undefined, max: number) => (v !== undefined && /^[1-9]\d*$/.test(v) && Number(v) <= max ? Number(v) : null);
  const { rooms, controls, problems } = loadRooms();
  const half = rooms.filter((r) => r.heldout === (o.half === "heldout"));
  const full = half.length * 2;
  const count = o.rooms === undefined ? full : whole(o.rooms, 1000);
  // A room asks at most six at once (six candidates, or five and what the line brought): the judge's client holds 32 and refuses the next.
  const concurrency = whole(o.concurrency, 5);
  const seed = whole(o.seed, 2 ** 31);
  const [, perIn, perOut] = /^(\d+(?:\.\d+)?),(\d+(?:\.\d+)?)$/.exec(o.price ?? "") ?? [];
  const price = perIn && perOut ? { in: Number(perIn), out: Number(perOut) } : null;
  if (!["on", "off"].includes(o.talk) || !["tuning", "heldout"].includes(o.half) || count === null || concurrency === null || seed === null || o.dump?.trim() === "" || (o.price !== undefined && !price)) {
    write(USAGE);
    return 2;
  }
  if (problems.length) {
    for (const problem of problems) write(problem);
    return 2;
  }
  if (o.check) return (await check(rooms, env, price, write)) ? 0 : 1;

  const endpoint = endpointOf(env);
  if (!endpoint || !env.JUDGE_URL || !env.JUDGE_KEY || !env.JUDGE_MODEL) {
    write("JUDGE_URL, JUDGE_KEY, JUDGE_MODEL and MEMORY_CHAT_URL, MEMORY_CHAT_KEY, MEMORY_CHAT_MODEL (or BENCH_BASE_URL, BENCH_KEY, BENCH_MODEL) are needed");
    return 2;
  }
  const talk = o.talk as "on" | "off";
  const rules = shipped(talk, env);
  const plays = plan(half, count, seed);
  write(JSON.stringify({ event: "group_ends_estimate", talk, half: o.half, ...estimate(plays, rules, price) }));
  const usage: Usage = { judgeCalls: 0, judgeTokens: 0, chatCalls: 0, chatIn: 0, chatOut: 0 };
  const models = realModels(
    deps.judge ?? createJudge({ model: env.JUDGE_MODEL, channels: [{ url: env.JUDGE_URL, apiKeyEnv: "JUDGE_KEY" }], timeoutMs: 10_000, dailyLimit: 1_000_000 }, { env }),
    deps.gateway ?? createModelGateway({ calls: createSlots(concurrency) }), endpoint, usage, deps.wait,
  );

  // The yardstick first: a question that cannot tell the authored lines apart says nothing about the played ones.
  let right = 0, answered = 0;
  // Emptied before anything is paid for, then written room by room: a run cut off keeps what it has.
  if (o.dump) writeFileSync(o.dump, "", { mode: 0o600 });
  for (const c of controls) {
    const line = ([kind, text]: readonly [string, string]) => ({ kind, text });
    const answer = (await models.ask(bringsState(c.earlier.map(line), line(["Agent", c.latest])), [BRINGS]))?.get(BRINGS.key);
    if (answer?.type === "noul") answered++;
    if (answer?.type === "noul" && (answer.p >= YES) === c.new) right++;
    else write(JSON.stringify({ control: c.id, p: answer?.type === "noul" ? answer.p : null }));
  }
  const measured = right >= BOUNDS.controls;
  write(JSON.stringify({ event: "group_ends_controls", right, of: controls.length, needed: BOUNDS.controls }));
  if (!answered) {
    write("the judge answered nothing: no room was played");
    return 2;
  }

  const played: Played[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, plays.length) }, async () => {
    while (next < plays.length) {
      const i = next++;
      const done = played[i] = await playRoom(plays[i]!, models, rules);
      const { said, talks, ...counts } = done;
      write(JSON.stringify({ ...counts, talks: talks.map((t) => ({ after: t.after, lines: t.lines, end: t.end, ...(t.missing ? { missing: t.missing } : {}) })) }));
      const text = `## ${done.id} (${done.agents} Agents, talk ${talk})\n${said.join("\n")}\n\n`;
      if ([endpoint.apiKey, env.JUDGE_KEY!].some((key) => text.includes(key))) throw new Error("a key in the transcript");
      if (o.dump) appendFileSync(o.dump, text);
    }
  }));
  const bounds = score(played);
  const met = measured && Object.values(bounds).every((b) => b.met);
  const verdict = talk === "off" ? "comparison" : plays.length < full ? "too few rooms" : met ? "pass" : "fail";
  for (const [bound, b] of Object.entries(bounds)) write(JSON.stringify({ bound, ...b }));
  write(JSON.stringify({
    event: "group_ends", verdict, talk, half: o.half, seed, rooms: plays.length, judge: env.JUDGE_MODEL, chat: endpoint.model, wording: wording(rules),
    at: { hush: rules.groupAt, addressed: rules.groupAddressedAt, adds: rules.groupAddsAt, closing: rules.groupClosingAt, room: rules.groupRoomAt, each: rules.groupEachAt, discuss: DISCUSSION.at, new: DISCUSSION.newAt }, ...numbers(played),
    judge_calls: usage.judgeCalls, chat_calls: usage.chatCalls, chat_tokens_in: usage.chatIn, chat_tokens_out: usage.chatOut,
    judge_usd: dollars(usage.judgeTokens * JUDGE_PRICE), chat_usd: price && dollars(usage.chatIn * price.in + usage.chatOut * price.out),
  }));
  return talk === "off" ? Number(bounds.lost.n > 0) : verdict === "pass" ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = await main(process.argv.slice(2), process.env);
  } catch {
    // The error may quote a request, an answer or an address.
    console.error("The simulation failed.");
    process.exitCode = 2;
  }
}
