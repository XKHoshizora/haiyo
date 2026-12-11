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
  return { seq: v.seq, from: v.from, text: v.text, at: v.at, attachments };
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
