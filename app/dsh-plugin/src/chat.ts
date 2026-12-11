import { sign } from "node:crypto";
import type { StoredKey } from "../../connector/src/protocol/key.ts";
import { isId, isSeq, readAnswerOf, readOutcome, sendOutcome, type ChatAgent, type ReadAnswer, type Refusal, type Refused, type SendAnswer } from "./chat-shape.ts";
import { isRecord } from "./protocol.ts";

/**
 * THE OWNER'S OWN CHAT, the worker's side (docs/design/2026-12-11-dsh-plugin-own-chat.md, revision 2): the page asks, the worker makes
 * one of two signed requests to the configured site — `POST /api/connector/chat/read`, `/api/connector/chat/send` — and hands back the
 * site's answer or `{refused}`. Each request's body is `{payload, sig}`: `payload` the JSON of the connection, its generation, the time
 * and the operation; `sig` the pairing key's Ed25519 signature of `haiyo-connector-chat\n<path>\n<payload>`. Only the configured site's
 * origin is ever asked (a redirect is a failure, never followed), no cookie is sent, each page call ends within `CHAT_MS`. Nothing is
 * written to disk; nothing of a request or an answer is logged — an outcome's code only.
 */

export const CHAT_READ_PATH = "/api/connector/chat/read";
export const CHAT_SEND_PATH = "/api/connector/chat/send";
export type ChatPath = typeof CHAT_READ_PATH | typeof CHAT_SEND_PATH;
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

// ---- the requests ------------------------------------------------------------------------------------------------------------------

type Posted = { ok: true; body: unknown } | { ok: false; why: Refusal };

export interface ChatOptions {
  /** The configured site's origin: the only place asked. */
  site: string;
  /** The keys kept here for that site, of this plugin's product (read at every call: a disconnect or a new pairing counts at once). */
  keys(): StoredKey[];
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
  private lastRead: Refusal | "ok" = "ok";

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

  /** One request about `agentId`, signed with the key of the connection it came from (an Agent no connection here has: `not_allowed`). */
  private async ask(agentId: string, path: ChatPath, op: Record<string, unknown>, signal: AbortSignal): Promise<Posted> {
    const key = await this.keyFor(agentId, signal);
    // (review 2026-12-11) Not found because the list itself failed in passing (a timeout, a limit, after a worker restart): that failure,
    // never `not_allowed` — which ends the open chat for good.
    if (typeof key === "string") return { ok: false, why: key };
    if (key === null) return { ok: false, why: "not_allowed" };
    const r = await this.post(key, path, op, signal);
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

  /** One signed request to the configured site: its answer's body, or what it came to. Never rejects. */
  private async post(key: StoredKey, path: ChatPath, op: Record<string, unknown>, signal: AbortSignal): Promise<Posted> {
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
      return res.status === 200 ? { ok: true, body: json } : { ok: false, why: refusalOf(res.status, json) };
    } catch {
      return { ok: false, why: "unavailable" };
    }
  }

  /** `answer`, its outcome's code logged: a send's refusal each time, a read's only when it changed (a poll failing on is said once). */
  private told<T extends ReadAnswer | SendAnswer | Refused>(kind: "read" | "send", answer: T): T {
    const outcome: Refusal | "ok" = "refused" in answer ? (answer as Refused).refused : "ok";
    if (kind === "send" ? outcome !== "ok" : outcome !== this.lastRead) this.o.log?.(`chat ${kind} ${outcome}`);
    if (kind === "read") this.lastRead = outcome;
    return answer;
  }
}
