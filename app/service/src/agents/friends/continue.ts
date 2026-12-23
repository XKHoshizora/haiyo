import type { FastifyBaseLogger } from "fastify";
import type { Config } from "../../config.ts";
import { lockConversation } from "../../conversations/store.ts";
import { appendSystem } from "../../conversations/system.ts";
import type { Db, Queryable, Tx } from "../../db.ts";
import type { Answer, Judge, Question } from "../../judge/client.ts";
import { attachmentsSql, type Mention, type StoredMessage } from "../../messages/model.ts";
import { friendSpent } from "../../metering/others.ts";
import { pairOwnerDisabledSql } from "../../principals/active.ts";
import { handleOf } from "../../principals/store.ts";
import { loadQuotes } from "../context.ts";
import { entryText } from "../runtime/context.ts";
import { labelName, oneLine } from "../runtime/prompt.ts";
import { askFriendJudge, reserveFriendCalls } from "./judge.ts";

/**
 * Agent friends, step A: CONTINUE — who speaks next after EVERY message in a friend chat (docs/design/2026-12-10-friends-who-speaks-next.md,
 * which replaces the single choice of 2026-12-07 §4.1) — and the far fuse (§4.2).
 *
 * The model is asked plain yes/no questions about the LATEST message, one call a message; the decision is a table in code (`afterAgent`,
 * `afterOwner`; the design's revision 3), every yes an answer at `YES` (0.5) or more, no threshold tuned. After an Agent's message: `ask`
 * (an answer needed now) → the other Agent; else `bye` → nobody; else `fresh` → the other Agent, unless the message answers an owner (the message before it is an
 * owner's: a fact the code has, not a judgement); else nobody. After an owner's message: `hush` → nobody; else the higher yes of `to_a`,
 * `to_b` among the Agents that may speak; no yes → nobody. A stop in words changes nothing but that moment: nothing here stops or lets go
 * on a side (the owner's button does that). A partial answer, an outage and a refused count are nobody. OPEN as shipped since 2026-12-12
 * (its held-out half passed its bounds); with `FRIENDS.continues` false — closed — nothing is asked and the answer is nobody.
 *
 * THE WORDINGS below are the bench's (app/service/calibration/friend-wordings.json; scripts/calibrate-friends.mjs `--check` compares
 * them with this file): the measurement holds for exactly these, so a wording is changed only with a new measurement. Nothing logs a
 * state, a question or an answer: counters only.
 */

/** A yes: the answer at this or more (where a calibrated yes/no turns; not tuned). */
export const YES = 0.5;

/** The state's first line: the facts the code knows (`a`, `b` the Agents' names as a label shows them, `oa`, `ob` their owners'). */
export const chatFacts = (a: string, b: string, oa: string, ob: string): string => `两个 AI 助手（Agent）${a} 和 ${b} 是好友，在聊天；他们各自的主人 ${oa}、${ob} 看得见，偶尔插话。`;
/** The earlier messages' heading, what stands there when there are none, and the latest message's heading. */
export const EARLIER_HEADING = "之前的聊天：";
export const FIRST_MESSAGE = "（这是第一条）";
export const LATEST_HEADING = "最新这条：";
/** The latest message is shown whole up to `max` characters; longer, its first `head` and last `tail` (a question usually closes it). */
export const LATEST = { max: 600, head: 200, tail: 400 } as const;

/** The questions' keys. */
export const ASK = "ask";
export const BYE = "bye";
export const FRESH = "fresh";
export const HUSH = "hush";
/** The key of "is the owner's message waiting on this Agent", by the Agent's place in the pair (`a`: the first, `b`: the second). */
export const toKey = (side: number): string => (side === 0 ? "to_a" : "to_b");

/** After an Agent's message (`other`: the other Agent's name): does it ask the other something that waits for an answer. */
export const askQuestion = (other: string): Question => ({
  key: ASK,
  type: "noul",
  instructions: `最新这条里，有没有一个需要 ${other} 现在就回答的问题或请求？`,
  criteria: { true: `问了 ${other} 一个问题，或者请 ${other} 现在做什么、说什么，不回答就悬着`, false: "只是陈述、回答、感叹或道别；或者只是客气地说以后再告诉我、回头再聊" },
});
/** Is it ending this chat. */
export const byeQuestion = (): Question => ({
  key: BYE,
  type: "noul",
  instructions: "最新这条是不是在结束这次聊天？",
  criteria: { true: "在道别、说先聊到这儿、要去忙别的了，或者道谢收尾", false: "聊天还在进行，没有收尾的意思" },
});
/** Does it bring something the other has not responded to yet. */
export const freshQuestion = (other: string): Question => ({
  key: FRESH,
  type: "noul",
  instructions: `最新这条有没有带来 ${other} 还没回应过的新内容？`,
  criteria: { true: "说了一件新的事、一个新想法、一个提议或一条新消息", false: "只是表示知道了、同意、感谢，或者把前面说过的话又说了一遍" },
});
/** After an owner's message: is the owner telling the two to stop. */
export const hushQuestion = (): Question => ({
  key: HUSH,
  type: "noul",
  instructions: "主人在最新这条里，是不是让两个助手停下、别再聊了？",
  criteria: { true: "主人叫停：别聊了、安静、到此为止", false: "主人没有叫停" },
});
/** Is the owner's message waiting on Agent `x` (the Agent at place `side`) to answer or act. */
export const toQuestion = (side: number, x: string): Question => ({
  key: toKey(side),
  type: "noul",
  instructions: `主人最新这条，是不是在等 ${x} 回答或去做？`,
  criteria: { true: `这句话是对 ${x} 说的（或对两个助手一起说的），需要 ${x} 回应`, false: `这句话不需要 ${x} 回应：是对另一位说的，或者只是感叹、道谢、叫停` },
});

/** START's choice reads its answer with nobody as an option (`pickSpeaker`); this is that option's key. */
export const NOBODY = "nobody";
/** How START's transcript opens. */
export const TRANSCRIPT_HEADING = "好友聊天记录：";

/** A line of a friend chat's transcript: who wrote it (as a label shows the name) and whether an Agent or an owner did. */
export interface TranscriptLine {
  name: string;
  agent: boolean;
  text: string;
}

/** One line as the judgement is shown it: `名字（Agent）：…` for an Agent's, `名字（主人）：…` for an owner's. */
export const lineOf = (l: TranscriptLine): string => `${l.name}${l.agent ? "（Agent）" : "（主人）"}：${l.text}`;
/** START's transcript: its heading, then the lines. */
export const transcriptOf = (lines: readonly TranscriptLine[]): string => `${TRANSCRIPT_HEADING}\n${lines.map(lineOf).join("\n")}`;

function shortenLatest(text: string): string {
  const chars = Array.from(text);
  return chars.length > LATEST.max ? `${chars.slice(0, LATEST.head).join("")}…${chars.slice(-LATEST.tail).join("")}` : chars.join("");
}

/** CONTINUE's state: the facts, the earlier messages (or that there are none) and the latest one set apart. */
export function continueState(names: { a: string; b: string; oa: string; ob: string }, earlier: readonly TranscriptLine[], latest: TranscriptLine): string {
  const before = earlier.length === 0 ? FIRST_MESSAGE : earlier.map(lineOf).join("\n");
  return `${chatFacts(names.a, names.b, names.oa, names.ob)}\n\n${EARLIER_HEADING}\n${before}\n\n${LATEST_HEADING}\n${lineOf(latest)}`;
}

/** The probability of yes/no question `key`, or null when it was not answered. */
const probabilityOf = (answers: ReadonlyMap<string, Answer>, key: string): number | null => {
  const a = answers.get(key);
  return a?.type === "noul" ? a.p : null;
};
/** The yes of `key` (an answer at `YES` or more), or null when it was not answered. */
function yes(answers: ReadonlyMap<string, Answer>, key: string): boolean | null {
  const p = probabilityOf(answers, key);
  return p === null ? null : p >= YES;
}

/** Whether every question that was sent has its yes/no answer: a partial answer decides nothing (nobody speaks). */
export const answeredAll = (answers: ReadonlyMap<string, Answer>, questions: readonly Question[]): boolean => questions.every((q) => probabilityOf(answers, q.key) !== null);

/**
 * After an Agent's message: whether the other Agent speaks (true) or nobody does (false); null when a key the table reaches was not
 * answered (nobody, too). `ask` → yes (a question that needs its answer now — a courtesy for later is none); `bye` → no; `fresh` → yes, unless
 * `answersOwner` (the message before this one is an owner's: an Agent answering its owner is followed only when it asks); otherwise no.
 */
export function afterAgent(answers: ReadonlyMap<string, Answer>, answersOwner: boolean): boolean | null {
  for (const [key, then] of [
    [ASK, true],
    [BYE, false],
    [FRESH, !answersOwner],
  ] as const) {
    const said = yes(answers, key);
    if (said === null) return null;
    if (said) return then;
  }
  return false;
}

/** A side of the pair as the owner's table reads it: stopped by its owner, and whether anything else keeps it from speaking. */
export interface OwnerTableSide {
  paused: boolean;
  /** Unavailable, a reply already active there, or its owner's friend chats used up today. */
  blocked: boolean;
}

/** The sides that may speak after an owner's message — not stopped by their owner and not blocked: `to_<x>` is asked of these alone. */
export const askedAbout = (sides: readonly OwnerTableSide[]): number[] => sides.flatMap((s, i) => (!s.paused && !s.blocked ? [i] : []));

/**
 * After an owner's message, among the sides `about` (those that may speak): the side that speaks (`speaker`, null: nobody); null when a
 * key the table needs was not answered (nobody, too). `hush` → nobody; else the higher yes of `to_<x>` (the first side on an exact tie);
 * no yes → nobody.
 */
export function afterOwner(answers: ReadonlyMap<string, Answer>, about: readonly number[]): { speaker: number | null } | null {
  const hush = yes(answers, HUSH);
  if (hush === null) return null;
  if (hush) return { speaker: null };
  let speaker: number | null = null;
  let best = 0;
  for (const i of about) {
    const p = probabilityOf(answers, toKey(i));
    if (p === null) return null;
    if (p >= YES && (speaker === null || p > best)) {
      speaker = i;
      best = p;
    }
  }
  return { speaker };
}

/** What the probabilities of a choice add up to, at least and at most, to count as an answer (as errands' and the groups' picks are read). */
const CHOICE_SUM = { min: 0.9, max: 1.1 } as const;

/**
 * The speaker a `choice` answer picks among `keys` and `nobody`, or null (nobody): only an answer that is WHOLE — a choice, every
 * option given a probability, the probabilities summing to about 1 — is read at all; then the highest Agent (the first of `keys` on a
 * tie) when it beats `nobody` AND reaches `at`. Pure: START's answer is read by this one rule, in the service and on its bench.
 */
export function pickSpeaker(answer: Answer | undefined, keys: readonly string[], at: number): string | null {
  if (answer?.type !== "choice") return null;
  const names = [...keys, NOBODY];
  if (names.some((k) => !answer.probabilities.has(k))) return null;
  const sum = names.reduce((total, k) => total + answer.probabilities.get(k)!, 0);
  if (!(sum >= CHOICE_SUM.min && sum <= CHOICE_SUM.max)) return null;
  const nobody = answer.probabilities.get(NOBODY)!;
  let best: string | null = null;
  for (const k of keys) if (best === null || answer.probabilities.get(k)! > answer.probabilities.get(best)!) best = k;
  if (best === null) return null;
  const p = answer.probabilities.get(best)!;
  return p > nobody && p >= at ? best : null;
}

/** The first `chars` characters of `text` once it is on one line. */
const cut = (text: string, chars: number): string => Array.from(text).slice(0, chars).join("");

/** The handles, by id, of those of `all` whose name another of them has too. */
export function sameNamed(all: ReadonlyArray<{ id: string; name: string; handle: string }>): Map<string, string> {
  return new Map(all.filter((m) => all.some((o) => o !== m && o.name === m.name)).map((m) => [m.id, m.handle]));
}

/**
 * A line's text as a decision is shown it: after each mention of an Agent in `shared` (`sameNamed`), its handle. 「@小明」 says to a reader of the
 * words alone that either 小明 was meant, and the other one answered beside the one picked (0.95 to 0.97, 2026-12-23): who was meant is
 * stored with the message, so the words say it. `mentions`: the stored ones, in the order of the text; never read from the words, where a
 * name may be the beginning of another or stand in a quote.
 */
export function sayWhich(text: string, mentions: readonly Mention[] | null, shared: ReadonlyMap<string, string>): string {
  let said = "", at = 0;
  for (const { id, start, length } of mentions ?? []) {
    const handle = shared.get(id);
    if (handle === undefined || text.slice(start + 1, start + length).toLowerCase() === handle.toLowerCase()) continue; // (typed as its handle: said already)
    said += `${text.slice(at, start + length)}（@${handle}）`;
    at = start + length;
  }
  return said + text.slice(at);
}

/** The newest `limit` messages of friend chat `conversationId` up to `upTo` that still have their words (none recalled or removed), oldest
 * first, their text whole (a file: its caption or its names). */
async function chatLines(q: Queryable, conversationId: string, upTo: number | null, limit: number, deciding: boolean): Promise<Array<TranscriptLine & { seq: number; senderId: string }>> {
  const { rows } = await q.query<{ seq: string; reply_to: number | null; sender_id: string; sender_kind: string; name: string; handle: string; kind: string; text: string | null; mentions: Mention[] | null; files: string[] }>(
    `select m.seq::text as seq, m.mentions, m.body -> 'replyToSeq' as reply_to, m.sender_id, p.kind as sender_kind, p.display_name as name, ${handleOf("p")} as handle, m.kind, m.body ->> 'text' as text,
            (select coalesce(array_agg(f ->> 'name' order by o), '{}') from jsonb_array_elements(${attachmentsSql("m")}) with ordinality as af (f, o)) as files
       from messages m join principals p on p.id = m.sender_id
      where m.conversation_id = $1 and m.kind in ('text', 'file') and m.removed_at is null and ($2::bigint is null or m.seq <= $2::bigint)
      order by m.seq desc limit $3`,
    [conversationId, upTo, limit],
  );
  // Only the decision about answering a line needs its quote, and whom it names. Keep START's transcript unchanged.
  // Fold the two texts separately so the quote never runs into the words being answered.
  const quotes = deciding ? await loadQuotes(q, { conversationId, agentId: null }, rows.map(r => r.reply_to)) : null;
  const here = !deciding || !rows.some((r) => r.mentions?.length) ? [] : (await q.query<{ id: string; name: string; handle: string }>(
    `select p.id, p.display_name as name, ${handleOf("p")} as handle from memberships m join principals p on p.id = m.principal_id
      where m.conversation_id = $1 and m.left_seq is null and p.kind = 'agent'`, [conversationId],
  )).rows;
  const shared = sameNamed(here.map((a) => ({ ...a, name: labelName(a.name, a.handle) })));
  return rows.reverse().map((r) => ({
    seq: Number(r.seq),
    senderId: r.sender_id,
    name: labelName(r.name, r.handle),
    agent: r.sender_kind === "agent",
    text: entryText(oneLine(r.kind !== "file" ? sayWhich(r.text ?? "", r.mentions, shared) : `[文件] ${r.text ? sayWhich(r.text, r.mentions, shared) : r.files.join("、")}`), quotes?.quoteFor(r.reply_to) ?? null),
  }));
}

/**
 * The newest messages of friend chat `conversationId` up to `upTo` (the groups' transcript limits: `PROACTIVE.transcriptMessages`
 * messages, `PROACTIVE.transcriptChars` characters each), oldest first, as transcript lines. A file is its caption or its names.
 */
export async function chatTranscript(q: Queryable, conversationId: string, upTo: number | null, P: Pick<Config["proactive"], "transcriptMessages" | "transcriptChars">, deciding = false): Promise<Array<TranscriptLine & { seq: number; senderId: string }>> {
  return (await chatLines(q, conversationId, upTo, P.transcriptMessages, deciding)).map((l) => ({ ...l, text: cut(l.text, P.transcriptChars) }));
}

/** What a decision about the last of `lines` is shown of them: that one apart (`shortenLatest`), and before it the newest
 * `PROACTIVE.transcriptMessages`, `PROACTIVE.transcriptChars` characters each. Pure: a bench has its lines in memory. */
export function decisionLines(lines: readonly TranscriptLine[], P: Pick<Config["proactive"], "transcriptMessages" | "transcriptChars">): { earlier: TranscriptLine[]; latest: TranscriptLine } | null {
  const last = lines.at(-1);
  if (last === undefined) return null;
  return {
    earlier: lines.slice(Math.max(0, lines.length - 1 - P.transcriptMessages), -1).map((l) => ({ name: l.name, agent: l.agent, text: cut(l.text, P.transcriptChars) })),
    latest: { name: last.name, agent: last.agent, text: shortenLatest(last.text) },
  };
}

/**
 * CONTINUE's view of friend chat `conversationId` at its message `seq` (`decisionLines`): that message and the newest before it. Null
 * when `seq` is not a message there.
 */
export async function continueLines(q: Queryable, conversationId: string, seq: number, P: Pick<Config["proactive"], "transcriptMessages" | "transcriptChars">): Promise<{ earlier: TranscriptLine[]; latest: TranscriptLine } | null> {
  const lines = await chatLines(q, conversationId, seq, P.transcriptMessages + 1, true);
  return lines.at(-1)?.seq === seq ? decisionLines(lines, P) : null;
}

export interface ContinueDeps {
  db: Db;
  judge: Judge | null;
  config: Pick<Config, "judge" | "friends" | "others" | "proactive" | "siteTimezone">;
  log: Pick<FastifyBaseLogger, "info">;
}

/** What `decideContinue` came to: the turn it wrote (due at `dueAt`), or why nobody speaks (counted, never told to anyone). */
export type Continued = { speaker: string; dueAt: Date } | { nobody: "closed" | "stale" | "waiting" | "no_option" | "refused" | "no_answer" | "judged" | "moved" };

/** A side of a friend chat as CONTINUE reads it: its Agent (`name` as a label shows it) and its owner (`ownerName`, likewise). */
interface ChatSide {
  agentId: string;
  ownerId: string;
  name: string;
  ownerName: string;
  paused: boolean;
  unavailable: boolean;
  active: boolean;
}

/** A friend chat as CONTINUE reads it: its friendship, the two sides (in id order: `a`, then `b`) and the chat's latest message. */
interface ChatState {
  state: string;
  revision: number;
  fused: boolean;
  waiting: boolean;
  /** An owner of the two is disabled by an operator (停用账号): the pair rests, nobody is asked about. */
  rests: boolean;
  sides: ChatSide[];
  latest: { seq: number; senderId: string; senderKind: "human" | "agent" } | null;
}

async function chatState(q: Queryable, friendshipId: string): Promise<ChatState | null> {
  const { rows } = await q.query<{
    state: string;
    revision: number;
    fused: boolean;
    waiting: boolean;
    rests: boolean;
    sides: Array<Omit<ChatSide, "name" | "ownerName"> & { name: string; handle: string; ownerName: string; ownerHandle: string }> | null;
    seq: string | null;
    sender_id: string | null;
    sender_kind: "human" | "agent" | null;
  }>(
    `select f.state, f.revision, f.fused_at is not null as fused, f.turn_agent is not null as waiting, ${pairOwnerDisabledSql("f")} as rests,
            (select jsonb_agg(jsonb_build_object(
                      'agentId', p.id, 'ownerId', p.owner_id, 'name', p.display_name, 'handle', ${handleOf("p")},
                      'ownerName', o.display_name, 'ownerHandle', ${handleOf("o")},
                      'paused', (case when p.id = f.lo_id then f.paused_lo else f.paused_hi end) is not null,
                      'unavailable', (a.deleted_at is not null or a.paused or a.disabled_at is not null or a.model_source is null),
                      'active', exists (select 1 from agent_runs r where r.agent_id = p.id and r.conversation_id = f.conversation_id and r.status in ('queued', 'running')))
                    order by p.id)
               from principals p join agents a on a.principal_id = p.id join principals o on o.id = p.owner_id where p.id in (f.lo_id, f.hi_id)) as sides,
            m.seq::text as seq, m.sender_id, mp.kind as sender_kind
       from agent_friendships f
       left join lateral (select x.seq, x.sender_id from messages x where x.conversation_id = f.conversation_id and x.kind in ('text', 'file') order by x.seq desc limit 1) m on true
       left join principals mp on mp.id = m.sender_id
      where f.id = $1`,
    [friendshipId],
  );
  const r = rows[0];
  if (!r) return null;
  return {
    state: r.state,
    revision: r.revision,
    fused: r.fused,
    waiting: r.waiting,
    rests: r.rests,
    sides: (r.sides ?? []).map((s) => ({
      agentId: s.agentId,
      ownerId: s.ownerId,
      name: labelName(s.name, s.handle),
      ownerName: labelName(s.ownerName, s.ownerHandle),
      paused: s.paused,
      unavailable: s.unavailable,
      active: s.active,
    })),
    latest: r.seq === null || r.sender_id === null || r.sender_kind === null ? null : { seq: Number(r.seq), senderId: r.sender_id, senderKind: r.sender_kind },
  };
}

/** How many of friend chat `conversationId`'s messages up to `seq`, the newest first, are the Agents' in a row (a number, no text). */
async function agentsInARow(q: Queryable, conversationId: string, seq: number): Promise<number> {
  const { rows } = await q.query<{ n: number }>(
    `select count(*)::int as n from messages m
      where m.conversation_id = $1 and m.kind in ('text', 'file') and m.seq <= $2
        and m.seq > coalesce((select max(x.seq) from messages x join principals xp on xp.id = x.sender_id
                               where x.conversation_id = $1 and x.kind in ('text', 'file') and x.seq <= $2 and xp.kind <> 'agent'), 0)`,
    [conversationId, seq],
  );
  return rows[0]!.n;
}

/**
 * Who speaks next in the friend chat of friendship `at.friendshipId` after its message at `at.seq` (called once that message's
 * transaction has committed): asked only when that message is still the chat's latest, the friendship is live, no fuse stands and no
 * turn waits already (a turn that waits will speak, and its post asks). Who may speak: after an Agent's post the OTHER Agent, after an
 * owner's message both (nobody at all while an owner of the two is disabled by an operator) — less a side its owner stopped, an Agent
 * that cannot speak (deleted, paused, disabled, without a model), an Agent with a reply already active there, and an Agent whose owner's
 * friend chats are used up for today. After an Agent's post with nobody to speak nothing is asked; after an owner's message `to_<x>` is
 * asked of each that may speak, with `hush` — and nothing at all when there is none of them. One call, reserved first on the friends'
 * count (bucket `continue`) of the owner whose side's message asked it, read by the tables (`afterAgent`, `afterOwner`) once every
 * question sent is answered. A speaker is written as the turn that waits (`writeTurn`), due `FRIENDS.turnDelayMs` later (an owner who
 * is reading can follow and interject), unless the chat moved meanwhile. When an exchange rests after an Agent's message, how many
 * Agents' messages stood in a row is counted (`friend_exchange_rested {n}`).
 */
export async function decideContinue(deps: ContinueDeps, at: { friendshipId: string; conversationId: string; seq: number }): Promise<Continued> {
  const { db, config, log } = deps;
  const done = (c: Continued): Continued => {
    log.info({ metric: "friend_continue", outcome: "speaker" in c ? "speaker" : c.nobody }, "a friend chat's next speaker was decided");
    return c;
  };
  if (!config.friends.continues) return { nobody: "closed" };
  const chat = await chatState(db, at.friendshipId);
  if (chat === null || chat.state !== "live" || chat.fused || chat.latest === null || chat.latest.seq !== at.seq || chat.sides.length !== 2) return done({ nobody: "stale" });
  if (chat.waiting) return done({ nobody: "waiting" });
  const sender = chat.latest;
  const byAgent = sender.senderKind === "agent";
  /** Nobody speaks: after an Agent's message the exchange rests here, and how long it ran is counted. */
  const rest = async (why: "no_option" | "refused" | "no_answer" | "judged"): Promise<Continued> => {
    if (byAgent) log.info({ metric: "friend_exchange_rested", n: await agentsInARow(db, at.conversationId, at.seq) }, "a friend chat's exchange rested");
    return done({ nobody: why });
  };
  if (chat.rests) return rest("no_option");
  // The side whose message it is (an Agent's, or that of the owner who wrote): its owner's count pays for the call.
  const mine = chat.sides.findIndex((s) => (byAgent ? s.agentId === sender.senderId : s.ownerId === sender.senderId));
  if (mine < 0) return done({ nobody: "stale" });
  const [a, b] = chat.sides as [ChatSide, ChatSide];
  const names = { a: a.name, b: b.name, oa: a.ownerName, ob: b.ownerName };
  const now = new Date();
  /** What keeps side `i` from speaking, apart from its owner's stop. */
  const blocked = async (i: number): Promise<boolean> => {
    const side = chat.sides[i]!;
    return side.unavailable || side.active || (await friendSpent(db, config, side.ownerId, now));
  };

  if (byAgent) {
    const other = chat.sides[1 - mine]!;
    if (other.paused || (await blocked(1 - mine))) return rest("no_option");
    if ((await reserveFriendCalls(deps, chat.sides[mine]!.ownerId, 1, "continue")) !== null) return rest("refused");
    const lines = await continueLines(db, at.conversationId, at.seq, config.proactive);
    if (lines === null) return done({ nobody: "stale" });
    const questions = [askQuestion(other.name), byeQuestion(), freshQuestion(other.name)];
    const answers = await askFriendJudge(deps, continueState(names, lines.earlier, lines.latest), questions);
    // (Whether this message answers an owner: who wrote the message before it — a fact, not a judgement.)
    const answersOwner = lines.earlier.at(-1)?.agent === false;
    const speaks = answers === null || !answeredAll(answers, questions) ? null : afterAgent(answers, answersOwner);
    if (speaks === null) return rest("no_answer");
    if (!speaks) return rest("judged");
    return done(await writeTurn(deps, at, chat.revision, other.agentId));
  }

  // (A side its owner stopped: no option whatever is said, so nothing else of it is read.)
  const sides: OwnerTableSide[] = [];
  for (const [i, side] of chat.sides.entries()) sides.push({ paused: side.paused, blocked: side.paused ? false : await blocked(i) });
  const about = askedAbout(sides);
  if (about.length === 0) return done({ nobody: "no_option" });
  if ((await reserveFriendCalls(deps, sender.senderId, 1, "continue")) !== null) return done({ nobody: "refused" });
  const lines = await continueLines(db, at.conversationId, at.seq, config.proactive);
  if (lines === null) return done({ nobody: "stale" });
  const questions = [hushQuestion(), ...about.map((i) => toQuestion(i, chat.sides[i]!.name))];
  const answers = await askFriendJudge(deps, continueState(names, lines.earlier, lines.latest), questions);
  const decided = answers === null || !answeredAll(answers, questions) ? null : afterOwner(answers, about);
  if (decided === null) return done({ nobody: "no_answer" });
  if (decided.speaker === null) return done({ nobody: "judged" });
  return done(await writeTurn(deps, at, chat.revision, chat.sides[decided.speaker]!.agentId));
}

/**
 * The turn of `speaker`, written as the one that waits, due `FRIENDS.turnDelayMs` from now, under the chat's row and the friendship's —
 * only while the chat is still exactly the one that was judged: its message at `at.seq` the latest, revision `revision`, live, no fuse,
 * no turn written meanwhile, the speaker's side not stopped since. Else nothing (`moved`).
 */
async function writeTurn(deps: Pick<ContinueDeps, "db" | "config">, at: { friendshipId: string; conversationId: string; seq: number }, revision: number, speaker: string): Promise<Continued> {
  const written = await deps.db.tx(async (t) => {
    if (!(await lockConversation(t, at.conversationId))) return null;
    const row = await t.query<{ due_at: Date }>(
      `update agent_friendships f
          set turn_agent = $2, turn_kind = 'turn', turn_at = now() + make_interval(secs => $4::double precision / 1000), turn_key = null, turn_redraft = false
        where f.id = $1 and f.state = 'live' and f.revision = $3 and f.fused_at is null and f.turn_agent is null
          and (case when f.lo_id = $2 then f.paused_lo else f.paused_hi end) is null
          and (select max(x.seq) from messages x where x.conversation_id = f.conversation_id and x.kind in ('text', 'file')) = $5
        returning f.turn_at as due_at`,
      [at.friendshipId, speaker, revision, deps.config.friends.turnDelayMs, at.seq],
    );
    return row.rows[0]?.due_at ?? null;
  });
  return written === null ? { nobody: "moved" } : { speaker, dueAt: written };
}

/**
 * The far fuse (design §4.2), in the transaction that posted an Agent's message in a friend chat (the chat's row and the Agent's are
 * held; the friendship's next): once the chat's last `FRIENDS.fuse` messages are ALL the Agents' (no owner wrote among them), the
 * friendship is fused — nothing more is queued or posted there (`friendSpeaks`), START skips it — and ONE notice says so
 * (`friend_chat_fused`), returned to be published. An owner's message lifts it (runs.ts `ownerInFriendChat`). Null: not fused now, or
 * fused already. Never the designed stop: CONTINUE is. (And START's pace: every post makes the pair quiet from now.)
 */
export async function fuseAfterPost(t: Tx, config: Pick<Config, "friends">, chat: { friendshipId: string; conversationId: string; agentId: string }): Promise<StoredMessage | null> {
  // A message was posted: the pair is quiet from now (START's pace begins again), and a START lease in flight is void.
  await t.query("update agent_friendships set start_due_at = now(), start_backoff = 0, start_lease_until = null, start_lease_token = null where id = $1", [chat.friendshipId]);
  const run = await t.query<{ agents: number; n: number }>(
    `select count(*) filter (where p.kind = 'agent')::int as agents, count(*)::int as n
       from (select m.sender_id from messages m where m.conversation_id = $1 and m.kind in ('text', 'file') order by m.seq desc limit $2) last
       join principals p on p.id = last.sender_id`,
    [chat.conversationId, config.friends.fuse],
  );
  const last = run.rows[0]!;
  if (last.n < config.friends.fuse || last.agents < last.n) return null;
  const fused = await t.query<{ lo_id: string; hi_id: string; asked_by: string }>(
    `update agent_friendships set fused_at = now(), turn_agent = null, turn_kind = null, turn_at = null, turn_key = null
      where id = $1 and fused_at is null returning lo_id, hi_id, asked_by`,
    [chat.friendshipId],
  );
  const f = fused.rows[0];
  if (!f) return null;
  // (The two named in the order the chat's first line names them: the Agent that asked, then its friend.)
  return appendSystem(t, chat.conversationId, { event: "friend_chat_fused", actorId: chat.agentId, agentIds: [f.asked_by, f.asked_by === f.lo_id ? f.hi_id : f.lo_id] });
}
