import { sign } from "node:crypto";
import type { StoredKey } from "../../connector/src/protocol/key.ts";
import {
  isId,
  isSeq,
  readAnswerOf,
  readOutcome,
  selfAnswerOf,
  sendOutcome,
  turnAnswerOf,
  type ChatAgent,
  type DeskRefusal,
  type ReadAnswer,
  type Refusal,
  type Refused,
  type SelfReply,
  type SendAnswer,
  type TurnAnswer,
} from "./chat-shape.ts";
import { TURN_BODY_MAX, turnBodyBytes, turnFields } from "./desk-wire.ts";
import { isRecord } from "./protocol.ts";

/**
 * THE OWNER'S OWN CHAT, the worker's side (docs/design/2026-12-11-dsh-plugin-own-chat.md, revision 2): the page asks, the worker makes
 * one of two signed requests to the configured site — `POST /api/connector/chat/read`, `/api/connector/chat/send` — and hands back the
 * site's answer or `{refused}`. Each request's body is `{payload, sig}`: `payload` the JSON of the connection, its generation, the time
 * and the operation; `sig` the pairing key's Ed25519 signature of `haiyo-connector-chat\n<path>\n<payload>`. Only the configured site's
 * origin is ever asked (a redirect is a failure, never followed), no cookie is sent, each page call ends within `CHAT_MS`. Nothing is
 * written to disk; nothing of a request or an answer is logged — an outcome's code only.
 *
 * THE DESK SESSION's two (docs/design/2026-12-12-dsh-native-session.md), asked by the main thread, never by the page, signed the same
 * way: `/chat/self` (who the Agent is, through the connection it came from — the same key selection as a read) and `/chat/turn` (a
 * finished desk turn, signed with EXACTLY the connection and generation it was made under — third review ruling 6: never the Agent's key
 * of now, which may be another binding's).
 */

export const CHAT_READ_PATH = "/api/connector/chat/read";
export const CHAT_SEND_PATH = "/api/connector/chat/send";
export const CHAT_SELF_PATH = "/api/connector/chat/self";
export const CHAT_TURN_PATH = "/api/connector/chat/turn";
export const CHAT_DESK_PATH = "/api/connector/chat/desk";
export type ChatPath = typeof CHAT_DESK_PATH | typeof CHAT_READ_PATH | typeof CHAT_SEND_PATH | typeof CHAT_SELF_PATH | typeof CHAT_TURN_PATH;
/** One page call's bound: every request it makes (a list of the Agents first included) ends within it. */
export const CHAT_MS = 10_000;

/** The network as this side uses it (Node's `fetch`; the tests stand in for it). */
export type ChatFetch = (
  url: string,
  init: { method: "POST"; headers: Record<string, string>; body: string; signal: AbortSignal; redirect: "error" },
) => Promise<{ status: number; text(): Promise<string> }>;

/** The bytes signed: the request's kind, its path and the payload exactly as sent. */
export const chatMessage = (path: ChatPath, payload: string): Buffer => Buffer.from(`haiyo-connector-chat\n${path}\n${payload}`, "utf8");

/** A request's body for `path` and `op`, signed with `key` (`at` is `now`). */
export function signedBody(key: StoredKey, path: ChatPath, op: Record<string, unknown>, now: Date): string {
  const payload = JSON.stringify({ connectionId: key.connectionId, generation: key.generation, at: now.toISOString(), ...op });
  const sig = sign(null, chatMessage(path, payload), key.privateKey).toString("base64");
  return JSON.stringify({ payload, sig });
}

/** The refusals the site says, each only with its own status; anything else is `unavailable`. */
const REFUSED: Readonly<Record<number, readonly Refusal[]>> = { 400: ["invalid"], 403: ["not_allowed", "account"], 429: ["limited"] };
export function refusalOf(status: number, body: unknown): Refusal {
  const said = isRecord(body) ? body.refused : undefined;
  return REFUSED[status]?.find((r) => r === said) ?? "unavailable";
}
/**
 * A desk request's refusal: the chat's, the site's 403 `paused` for an Agent its owner paused (a turn waits; a start says so), and its
 * 409 `order` for a continuation whose predecessor it has not recorded (the turn is sent again from its first part).
 */
export function deskRefusalOf(status: number, body: unknown): DeskRefusal {
  const said = isRecord(body) ? body.refused : undefined;
  if (status === 403 && said === "paused") return "paused";
  if (status === 409 && said === "order") return "order";
  return refusalOf(status, body);
}

// ---- what the page may ask -------------------------------------------------------------------------------------------------------

type ReadOp = { agentId?: string; after?: number; before?: number };
type SendOp = { agentId: string; clientTxn: string; text: string };

/** A read as the page asked it: only the contract's fields, each of its type; null when it is not one. */
export function readOpOf(v: unknown): ReadOp | null {
  if (v === undefined || v === null) return {};
  if (!isRecord(v)) return null;
  if (v.agentId === undefined) return {};
  if (!isId(v.agentId)) return null;
  const op: ReadOp = { agentId: v.agentId };
  for (const k of ["after", "before"] as const) {
    const c = v[k];
    if (c === undefined || c === null) continue;
    if (!isSeq(c)) return null;
    op[k] = c;
  }
  return op;
}

/** A send as the page asked it; null when it is not one (no Agent, no transaction id, or nothing to say). */
export function sendOpOf(v: unknown): SendOp | null {
  if (!isRecord(v) || !isId(v.agentId) || !isId(v.clientTxn) || typeof v.text !== "string" || v.text.trim() === "") return null;
  return { agentId: v.agentId, clientTxn: v.clientTxn, text: v.text };
}

/** `self` as the main thread asks it: the Agent alone; null when it is not one. */
export function selfOpOf(v: unknown): { agentId: string } | null {
  return isRecord(v) && isId(v.agentId) ? { agentId: v.agentId } : null;
}

/** One continuation of a desk turn as the main thread asks it: the binding it was made under, and the request's own fields. */
export interface TurnOp {
  requestId?: string;
  end?: "completed" | "stopped" | "failed";
  last?: boolean;
  connectionId: string;
  generation: number;
  agentId: string;
  turn: string;
  more: number;
  endedAt: string;
  said: string;
  answer: string | null;
}
/** A turn's identity (`<session id>/<turn id>`): a few hundred characters at most. */
const isTurnId = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 400;

/** A turn's continuation as asked; null when it is not one. */
export function turnOpOf(v: unknown): TurnOp | null {
  if (!isRecord(v) || !isId(v.connectionId) || !isSeq(v.generation) || !isId(v.agentId) || !isTurnId(v.turn) || !isSeq(v.more)) return null;
  if (typeof v.endedAt !== "string" || typeof v.said !== "string" || (v.answer !== null && typeof v.answer !== "string")) return null;
  const linked: Partial<TurnOp> = {};
  if (v.requestId !== undefined) {
    if (typeof v.requestId !== "string" || typeof v.last !== "boolean" || (v.end !== "completed" && v.end !== "failed" && v.end !== "stopped")) return null;
    Object.assign(linked, { requestId: v.requestId, end: v.end, last: v.last });
  }
  return { ...linked, connectionId: v.connectionId, generation: v.generation, agentId: v.agentId, turn: v.turn, more: v.more, endedAt: v.endedAt, said: v.said, answer: v.answer };
}

// ---- the requests ------------------------------------------------------------------------------------------------------------------

type Posted<R = Refusal> = { ok: true; body: unknown } | { ok: false; why: R };
type Refuse<R> = (status: number, body: unknown) => R;

export interface ChatOptions {
  /** The configured site's origin: the only place asked. */
  site: string;
  /** The keys kept here for that site, of this plugin's product (read at every call: a disconnect or a new pairing counts at once). */
  keys(): StoredKey[];
  /**
   * The key kept here for exactly this connection and generation, or null when there is none (a desk turn's binding). THROWS when the
   * key store cannot be read now — a passing failure, never "gone" (which would leave that binding's turns unsent for good).
   * Absent: looked up in `keys()`.
   */
  exactKey?(connectionId: string, generation: number): StoredKey | null;
  fetch?: ChatFetch;
  now?: () => Date;
  /** A page call's bound (default `CHAT_MS`). */
  ms?: number;
  /** An outcome's code only. */
  log?(text: string): void;
}

export class OwnChat {
  private readonly o: ChatOptions;
  /** Which connection each Agent came from, as the last list said (memory only; a list is made again when one is missing). */
  private readonly via = new Map<string, string>();
  /** The last outcome said of the polled kinds (a read; a desk turn retried with a back-off): each said once while it lasts. */
  private readonly last = new Map<"read" | "turn", string>();

  constructor(o: ChatOptions) {
    this.o = o;
  }

  /** `chat-read`: without `agentId` the Agents of every connection here, merged; with it, that Agent's rows. Never rejects. */
  async read(payload: unknown): Promise<ReadAnswer | Refused> {
    try {
      const op = readOpOf(payload);
      if (op === null) return { refused: "invalid" };
      const signal = AbortSignal.timeout(this.o.ms ?? CHAT_MS);
      if (op.agentId === undefined) return this.told("read", await this.list(signal));
      const r = await this.ask(op.agentId, CHAT_READ_PATH, op, signal);
      if (!r.ok) return this.told("read", { refused: r.why });
      const answer = readOutcome(r.body);
      return this.told("read", answer.ok ? answer.value : { refused: answer.why });
    } catch {
      return { refused: "unavailable" };
    }
  }

  /** `chat-send`: the owner's message to that Agent, through the connection it came from. Never rejects. */
  async send(payload: unknown): Promise<SendAnswer | Refused> {
    try {
      const op = sendOpOf(payload);
      if (op === null) return { refused: "invalid" };
      const signal = AbortSignal.timeout(this.o.ms ?? CHAT_MS);
      const r = await this.ask(op.agentId, CHAT_SEND_PATH, { agentId: op.agentId, clientTxn: op.clientTxn, text: op.text }, signal);
      if (!r.ok) return this.told("send", { refused: r.why });
      const sent = sendOutcome(r.body);
      return this.told("send", sent.ok ? { seq: sent.value } : { refused: sent.why });
    } catch {
      return { refused: "unavailable" };
    }
  }

  /**
   * `self` (the desk's start): who the Agent is, read through the connection it came from — and that connection and its generation, which
   * the main thread keeps with the session (every turn of it is sent under them). Never rejects.
   */
  async self(payload: unknown): Promise<SelfReply | { refused: DeskRefusal }> {
    try {
      const op = selfOpOf(payload);
      if (op === null) return { refused: "invalid" };
      const signal = AbortSignal.timeout(this.o.ms ?? CHAT_MS);
      let used: StoredKey | null = null;
      const r = await this.ask(op.agentId, CHAT_SELF_PATH, { agentId: op.agentId }, signal, deskRefusalOf, (k) => void (used = k));
      const who = r.ok ? selfAnswerOf(r.body) : null;
      const key = used as StoredKey | null;
      if (!r.ok) return this.told("self", { refused: r.why });
      if (who === null || key === null) return this.told("self", { refused: "unavailable" });
      return this.told("self", { ...who, connectionId: key.connectionId, generation: key.generation });
    } catch {
      return { refused: "unavailable" };
    }
  }

  /** The Host alone asks. Resolve the binding once for a new switch, then sign only with that exact key. Never retry a take. */
  async exchange(payload: unknown): Promise<unknown> {
    if (!isRecord(payload) || !isId(payload.agentId)) return { refused: "invalid" };
    const { connectionId, generation, ...fields } = payload;
    const signal = AbortSignal.timeout(this.o.ms ?? CHAT_MS);
    // The page's key list is deliberately empty when reading it failed. Only a successful read of the recorder's exact
    // binding can tell the Host that a computer is gone. A passing failure leaves the next beat free to ask again.
    let key;
    try {
      if (connectionId === undefined) key = await this.keyFor(payload.agentId, signal);
      else if (isId(connectionId) && isSeq(generation)) key = this.o.exactKey ? this.o.exactKey(connectionId, generation)
        : this.o.keys().find((k) => k.connectionId === connectionId && k.generation === generation);
      else return { refused: "invalid" };
    } catch {
      return { refused: "unavailable" };
    }
    if (!key || typeof key === "string") return { refused: typeof key === "string" ? key : "gone" };
    const r = await this.post(key, CHAT_DESK_PATH, fields, signal, deskRefusalOf);
    // Refused for the connection it was found through: found again by the next list (as `ask` does).
    if (!r.ok && r.why === "not_allowed" && this.via.get(payload.agentId) === key.connectionId) this.via.delete(payload.agentId);
    if (!r.ok) return { refused: r.why };
    return isRecord(r.body) ? { ...r.body, connectionId: key.connectionId, generation: key.generation } : { refused: "unavailable" };
  }

  /**
   * `turn`: one continuation of a finished desk turn, signed with the key of exactly the connection and generation the turn was made under
   * (none kept here any more: `gone`). Its body is measured before anything is signed: one over the route's limit is never sent (the main
   * thread cuts a turn so none is). Never rejects.
   */
  async turn(payload: unknown): Promise<TurnAnswer | { refused: DeskRefusal }> {
    try {
      const op = turnOpOf(payload);
      if (op === null) return { refused: "invalid" };
      const fields = turnFields(op, op);
      if (turnBodyBytes(op.connectionId, op.generation, fields) > TURN_BODY_MAX) return this.told("turn", { refused: "invalid" });
      let key: StoredKey | null;
      try {
        key = this.o.exactKey ? this.o.exactKey(op.connectionId, op.generation) : (this.o.keys().find((k) => k.connectionId === op.connectionId && k.generation === op.generation) ?? null);
      } catch {
        return this.told("turn", { refused: "unavailable" });
      }
      if (key === null) return this.told("turn", { refused: "gone" });
      const r = await this.post(key, CHAT_TURN_PATH, fields, AbortSignal.timeout(this.o.ms ?? CHAT_MS), deskRefusalOf);
      if (!r.ok) return this.told("turn", { refused: r.why });
      const answer = turnAnswerOf(r.body);
      return this.told("turn", answer ?? { refused: "unavailable" });
    } catch {
      return { refused: "unavailable" };
    }
  }

  /**
   * One request about `agentId`, signed with the key of the connection it came from (an Agent no connection here has: `not_allowed`);
   * `refuse` maps the site's refusal, `using` is told the key it was signed with.
   */
  private async ask<R extends string = Refusal>(
    agentId: string,
    path: ChatPath,
    op: Record<string, unknown>,
    signal: AbortSignal,
    refuse: Refuse<R> = refusalOf as Refuse<string> as Refuse<R>,
    using?: (k: StoredKey) => void,
  ): Promise<Posted<R | Refusal>> {
    const key = await this.keyFor(agentId, signal);
    // (review 2026-12-11) Not found because the list itself failed in passing (a timeout, a limit, after a worker restart): that failure,
    // never `not_allowed` — which ends the open chat for good.
    if (typeof key === "string") return { ok: false, why: key };
    if (key === null) return { ok: false, why: "not_allowed" };
    using?.(key);
    const r = await this.post(key, path, op, signal, refuse);
    // Refused for this connection: found again by the next list (paired again, it may be another connection's now).
    if (!r.ok && r.why === "not_allowed") this.via.delete(agentId);
    return r;
  }

  /** Every connection asked for its Agents, together; their lists merged, each Agent remembered with its connection. */
  private async list(signal: AbortSignal): Promise<ReadAnswer | Refused> {
    const keys = this.o.keys();
    const live = new Set(keys.map((k) => k.connectionId));
    for (const [agentId, connectionId] of this.via) if (!live.has(connectionId)) this.via.delete(agentId);
    if (keys.length === 0) return { refused: "not_allowed" };
    const answers = await Promise.all(keys.map(async (k) => ({ k, r: await this.post(k, CHAT_READ_PATH, {}, signal) })));
    const agents: ChatAgent[] = [];
    const why: Refusal[] = [];
    for (const { k, r } of answers) {
      const answer = r.ok ? readAnswerOf(r.body) : null;
      if (answer === null) {
        why.push(r.ok ? "unavailable" : r.why);
        continue;
      }
      for (const a of answer.agents) {
        if (agents.some((x) => x.agentId === a.agentId)) continue;
        agents.push(a);
        this.via.set(a.agentId, k.connectionId);
      }
    }
    // One connection that answered is an answer; when none did, a passing failure wins over a lasting one (the page asks again).
    if (why.length === answers.length) return { refused: why.includes("unavailable") ? "unavailable" : why[0]! };
    return { agents, messages: [], older: false, latest: null };
  }

  /** The key of the connection `agentId` came from; when it is not known here (no list since this worker started), a list first. */
  private async keyFor(agentId: string, signal: AbortSignal): Promise<StoredKey | Refusal | null> {
    const find = (): StoredKey | null => {
      const connectionId = this.via.get(agentId);
      return connectionId === undefined ? null : (this.o.keys().find((k) => k.connectionId === connectionId) ?? null);
    };
    const known = find();
    if (known !== null) return known;
    const listed = await this.list(signal);
    const found = find();
    if (found !== null) return found;
    return "refused" in listed && listed.refused !== "not_allowed" ? listed.refused : null;
  }

  /** One signed request to the configured site: its answer's body, or what it came to (`refuse` maps a refusal). Never rejects. */
  private async post<R extends string = Refusal>(key: StoredKey, path: ChatPath, op: Record<string, unknown>, signal: AbortSignal, refuse: Refuse<R> = refusalOf as Refuse<string> as Refuse<R>): Promise<Posted<R | "unavailable">> {
    try {
      const body = signedBody(key, path, op, this.o.now?.() ?? new Date());
      const fetchFn = this.o.fetch ?? (globalThis.fetch as unknown as ChatFetch);
      const res = await fetchFn(new URL(path, this.o.site).href, { method: "POST", headers: { "content-type": "application/json" }, body, signal, redirect: "error" });
      let json: unknown = null;
      try {
        json = JSON.parse(await res.text());
      } catch {
        json = null;
      }
      return res.status === 200 ? { ok: true, body: json } : { ok: false, why: refuse(res.status, json) };
    } catch {
      return { ok: false, why: "unavailable" };
    }
  }

  /**
   * `answer`, its outcome's code logged: a send's or a start's refusal each time; a read's or a turn's only when it changed (a poll, or a
   * turn retried with a back-off, failing on is said once).
   */
  private told<T extends object>(kind: "read" | "send" | "self" | "turn", answer: T): T {
    const outcome = "refused" in answer ? String((answer as { refused: unknown }).refused) : "ok";
    if (kind === "read" || kind === "turn") {
      if (outcome !== (this.last.get(kind) ?? "ok")) this.o.log?.(`chat ${kind} ${outcome}`);
      this.last.set(kind, outcome);
    } else if (outcome !== "ok") this.o.log?.(`chat ${kind} ${outcome}`);
    return answer;
  }
}
