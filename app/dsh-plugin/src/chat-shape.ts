import { isRecord } from "./protocol.ts";

/**
 * The owner's own chat as plain data (docs/design/2026-12-11-dsh-plugin-own-chat.md): the site's answers, as the worker hands them on and
 * the page reads them. Both read through these same functions — the worker what the site said, the page what the worker said — so a
 * field the contract does not have, or one of another type, goes no further than the first of them. No Node module here: the page's
 * bundle takes it too.
 */

/** What a call came to when the site did not answer with the thing asked for. */
export const REFUSALS = ["not_allowed", "account", "limited", "invalid", "unavailable"] as const;
export type Refusal = (typeof REFUSALS)[number];
export interface Refused {
  refused: Refusal;
}

export interface ChatAgent {
  agentId: string;
  name: string;
}
export interface ChatRow {
  seq: number;
  from: "owner" | "agent";
  text: string;
  at: string;
  attachments: string[];
  /** Said at the desk, in a DeepSeek Harness session of the Agent (docs/design/2026-12-12-dsh-native-session.md): the page marks it. */
  desk: boolean;
}
/** A read's answer. Without an Agent asked for only `agents` is meaningful. */
export interface ReadAnswer {
  agents: ChatAgent[];
  messages: ChatRow[];
  older: boolean;
  latest: number | null;
}
export interface SendAnswer {
  seq: number;
}

/** An id as the contract carries one (an Agent's, a transaction's). */
export const isId = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 200;
/** A message's place in the conversation (and a cursor). */
export const isSeq = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

function rowOf(v: unknown): ChatRow | null {
  if (!isRecord(v) || !isSeq(v.seq) || (v.from !== "owner" && v.from !== "agent") || typeof v.text !== "string" || typeof v.at !== "string") return null;
  const attachments = Array.isArray(v.attachments) ? v.attachments.filter((a): a is string => typeof a === "string") : [];
  // (A site from before the desk mark says none: such a row was not said at the desk.)
  return { seq: v.seq, from: v.from, text: v.text, at: v.at, attachments, desk: v.desk === true };
}

/** A read answer in the contract's shape (an entry that is not one left out); null when it is not one at all. */
export function readAnswerOf(v: unknown): ReadAnswer | null {
  if (!isRecord(v)) return null;
  const agents: ChatAgent[] = [];
  for (const a of Array.isArray(v.agents) ? v.agents : []) {
    if (isRecord(a) && isId(a.agentId) && typeof a.name === "string" && !agents.some((x) => x.agentId === a.agentId)) agents.push({ agentId: a.agentId, name: a.name });
  }
  const messages = (Array.isArray(v.messages) ? v.messages : []).map(rowOf).filter((r): r is ChatRow => r !== null);
  return { agents, messages, older: v.older === true, latest: isSeq(v.latest) ? v.latest : null };
}

/** The refusal `v` says (one that is none of the contract's: `unavailable`); null when it says none. */
export function refusalIn(v: unknown): Refusal | null {
  if (!isRecord(v) || v.refused === undefined) return null;
  return REFUSALS.find((r) => r === v.refused) ?? "unavailable";
}

export type Outcome<T> = { ok: true; value: T } | { ok: false; why: Refusal };

/** A read's outcome: its answer, or why not. */
export function readOutcome(v: unknown): Outcome<ReadAnswer> {
  const why = refusalIn(v);
  if (why !== null) return { ok: false, why };
  const answer = readAnswerOf(v);
  return answer === null ? { ok: false, why: "unavailable" } : { ok: true, value: answer };
}

/** A send's outcome: the message's `seq`, or why not. */
export function sendOutcome(v: unknown): Outcome<number> {
  const why = refusalIn(v);
  if (why !== null) return { ok: false, why };
  return isRecord(v) && isSeq(v.seq) ? { ok: true, value: v.seq } : { ok: false, why: "unavailable" };
}

// ---- the desk session (docs/design/2026-12-12-dsh-native-session.md) ------------------------------------------------------------------

/**
 * What a desk request came to when the site did not answer with the thing asked for: the chat's refusals, and three of its own —
 * `paused` (the site's word for an Agent its owner paused: a turn waits for it, a start says it), `order` (the site's word for a
 * continuation whose predecessor it has not recorded: the turn goes again from its first part) and `gone` (the key list here, read, has no
 * key for the binding a turn was made under: disconnected here, or paired again — that turn can never be sent).
 */
export const DESK_REFUSALS = [...REFUSALS, "paused", "order", "gone"] as const;
export type DeskRefusal = (typeof DESK_REFUSALS)[number];

/** The desk refusal `v` says (one that is none of them: `unavailable`); null when it says none. */
export function deskRefusalIn(v: unknown): DeskRefusal | null {
  if (!isRecord(v) || v.refused === undefined) return null;
  return DESK_REFUSALS.find((r) => r === v.refused) ?? "unavailable";
}

/** Who the Agent is, as `/chat/self` says it: what the desk session's one prompt section is made of. */
export interface SelfAnswer {
  name: string;
  persona: string;
  /** How the Agent calls its owner; null when the owner set none. */
  appellation: string | null;
  ownerName: string;
  /** The site's passage that follows any persona; "" from a site that does not send one yet. */
  care: string;
  /** The site's own notes passage for the owner's own chat (empty when there is nothing, or memory is off). */
  notes: string;
}
/** …and the binding it was read through, as the worker hands it to the main thread (the snapshot keeps both). */
export interface SelfReply extends SelfAnswer {
  connectionId: string;
  generation: number;
}

/** `/chat/self`'s answer in the contract's shape; null when it is not one. */
export function selfAnswerOf(v: unknown): SelfAnswer | null {
  if (!isRecord(v)) return null;
  const { name, persona, appellation, ownerName, care = "", notes } = v;
  if (typeof name !== "string" || name.trim() === "" || typeof persona !== "string" || typeof ownerName !== "string" || typeof notes !== "string") return null;
  if ((appellation !== null && typeof appellation !== "string") || typeof care !== "string") return null;
  return { name, persona, appellation, ownerName, care, notes };
}

/** A self reply as the worker hands it on; null when it is not one. */
export function selfReplyOf(v: unknown): SelfReply | null {
  const who = selfAnswerOf(v);
  if (who === null || !isRecord(v) || !isId(v.connectionId) || !isSeq(v.generation)) return null;
  return { ...who, connectionId: v.connectionId, generation: v.generation };
}

/** `/chat/turn`'s answer: the `seq`s the site stored the turn's messages at, and the topic the turn landed in (none from an older site). */
export interface TurnAnswer {
  seqs: number[];
  topic?: number;
}
export function turnAnswerOf(v: unknown): TurnAnswer | null {
  if (!isRecord(v) || !Array.isArray(v.seqs) || !v.seqs.every(isSeq)) return null;
  return { seqs: [...(v.seqs as number[])], ...(isSeq(v.topic) ? { topic: v.topic } : {}) };
}

export type DeskOutcome<T> = { ok: true; value: T } | { ok: false; why: DeskRefusal };

/** A desk answer's outcome, decoded with `of`: its value, or why not (a shape that is none: `unavailable`). */
export function deskOutcome<T>(v: unknown, of: (v: unknown) => T | null): DeskOutcome<T> {
  const why = deskRefusalIn(v);
  if (why !== null) return { ok: false, why };
  const value = of(v);
  return value === null ? { ok: false, why: "unavailable" } : { ok: true, value };
}
