import { sign } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { expect } from "vitest";
import { claim, makeKey, status, type StubPost } from "../../../connector-stub/pair.mjs";
import type { Db } from "../../src/db.ts";
import { insertMessage, type MessageBody } from "../../src/messages/model.ts";
import { signUp, type Actor } from "./actors.ts";

/**
 * What the tests of the plugin page's signed requests share (agents/external/chat.ts; docs/design/2026-12-11-dsh-plugin-own-chat.md and
 * docs/design/2026-12-12-dsh-native-session.md): a computer paired through the real routes, an external Agent made on it, and a request's
 * body signed by that computer's key — the signed message built here from the wire contract's words, not from the site's helper. `app` and
 * `db` are a file's `useApp` (read only inside tests); `prefix` keeps one file's handles apart from another's.
 */
export type Key = ReturnType<typeof makeKey>;
export interface Paired {
  connectionId: string;
  generation: number;
  key: Key;
}
export interface Made {
  id: string;
  conversationId: string;
  name: string;
}
export type Answer = { status: number; json: any };

/** The wire contract's signed message, built from its words: `haiyo-connector-chat\n<path>\n<payload>`, UTF-8. */
export const signedBy = (key: Key, path: string, payload: string): string => sign(null, Buffer.from(`haiyo-connector-chat\n${path}\n${payload}`, "utf8"), key.privateKey).toString("base64");

export function ownerChatKit(app: FastifyInstance, db: Db, prefix = "oc") {
  const call = async (actor: Actor, method: "GET" | "POST" | "DELETE" | "PATCH" | "PUT", url: string, body?: unknown): Promise<Answer> => {
    const res = await app.inject({ method, url, headers: { cookie: actor.cookie }, ...(body === undefined ? {} : { payload: body as object }) });
    return { status: res.statusCode, json: res.body ? JSON.parse(res.body) : null };
  };
  const post: StubPost = async (path, body) => {
    const res = await app.inject({ method: "POST", url: path, payload: body as object });
    return { status: res.statusCode, json: res.body ? JSON.parse(res.body) : null };
  };

  let n = 0;
  const tag = () => `${++n}x${Math.floor(Math.random() * 1e6)}`;
  const person = (): Promise<Actor> => signUp(app, `${prefix}${tag()}`);

  /** A computer paired through the real routes: claims `products`, 确认 binds `product` (with what else `confirm` carries). */
  async function pair(a: Actor, o: { products?: string[]; product?: string; agentId?: string; confirm?: Record<string, unknown> } = {}): Promise<Paired> {
    const made = await call(a, "POST", "/api/external/pairings", o.agentId === undefined ? {} : { agentId: o.agentId });
    expect(made.status).toBe(201);
    const key = makeKey();
    const c = await claim(post, { code: made.json.code, key, machine: "书房的电脑", os: "windows", products: o.products ?? ["deepseek_harness"] });
    if (!c.ok) throw new Error(`claim refused ${c.status}`);
    const ok = await call(a, "POST", `/api/external/pairings/${made.json.code}/confirm`, { check: c.check, product: o.product ?? "deepseek_harness", ...o.confirm });
    expect(ok.status).toBe(200);
    const s = await status(post, made.json.code, key);
    if (!s.ok || s.state !== "confirmed") throw new Error("pairing not confirmed");
    return { connectionId: ok.json.connectionId as string, generation: s.generation, key };
  }

  /** An external Agent on `p` (DeepSeek Harness unless said), its creation carrying `ownerChat` (and `persona`) when given. */
  async function agentOn(a: Actor, p: Paired, o: { ownerChat?: boolean; product?: string; name?: string; persona?: string } = {}): Promise<Made> {
    const name = o.name ?? `深深${n}`;
    const made = await call(a, "POST", "/api/external/agents", {
      connectionId: p.connectionId,
      product: o.product ?? "deepseek_harness",
      billing: "subscription",
      namePart: `${prefix}${Math.floor(Math.random() * 1e6)}`,
      name,
      ...(o.persona === undefined ? {} : { persona: o.persona }),
      ...(o.ownerChat === undefined ? {} : { ownerChat: o.ownerChat }),
    });
    expect(made.status, JSON.stringify(made.json)).toBe(201);
    return { id: made.json.id, conversationId: made.json.conversationId, name };
  }
  const grantOf = async (agentId: string): Promise<boolean> => (await db.query<{ g: boolean }>("select owner_chat as g from external_agents where agent_id = $1", [agentId])).rows[0]!.g;

  /** A request's body: `fields` (with the connection, its generation and now), signed by `p`'s key unless `o` says otherwise. */
  function body(path: string, p: Paired, fields: Record<string, unknown>, o: { key?: Key; at?: string; generation?: number; connectionId?: string } = {}) {
    const payload = JSON.stringify({ connectionId: o.connectionId ?? p.connectionId, generation: o.generation ?? p.generation, at: o.at ?? new Date().toISOString(), ...fields });
    return { payload, sig: signedBy(o.key ?? p.key, path, payload) };
  }
  async function raw(path: string, b: unknown): Promise<Answer> {
    const res = await app.inject({ method: "POST", url: path, payload: b as object });
    return { status: res.statusCode, json: res.body ? JSON.parse(res.body) : null };
  }
  /** `fields` signed for `path` by `p` and sent there. */
  const signed = (path: string, p: Paired, fields: Record<string, unknown>, o: Parameters<typeof body>[3] = {}) => raw(path, body(path, p, fields, o));

  /** A message stored straight in conversation `conversationId` (what the site's other writers store). Its seq. */
  async function put(conversationId: string, senderId: string, kind: "text" | "file" | "system", b: MessageBody): Promise<number> {
    return db.tx(async (t) => (await insertMessage(t, conversationId, senderId, kind, b, null)).seq);
  }
  const messageCount = async (conversationId: string) => Number((await db.query<{ n: string }>("select count(*) as n from messages where conversation_id = $1", [conversationId])).rows[0]!.n);

  return { call, post, person, pair, agentOn, grantOf, body, raw, signed, put, messageCount, counter: () => n };
}
