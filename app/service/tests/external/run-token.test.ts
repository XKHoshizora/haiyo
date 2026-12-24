import { randomUUID } from "node:crypto";
import rateLimit from "@fastify/rate-limit";
import Fastify, { type FastifyInstance } from "fastify";
import { describe, expect, it } from "vitest";
import { AppError, registerErrorHandling } from "../../src/errors.ts";
import type { ExternalProfile } from "../../src/agents/external/profile.ts";
import { issueRunToken, ledgerLinks, parseLedger, type RunLedger } from "../../src/agents/external/tokens.ts";
import { nothingGiven, type Given } from "../../src/agents/given.ts";
import { OVER_CAP, UNUSABLE } from "../../src/agents/runtime/loop.ts";
import { CALL_ATTACHMENT_MAX_BYTES, CALL_FILE_MAX_CHARS, FILE_MAX_CHARS, IMAGES_PER_CALL } from "../../src/agents/runtime/context.ts";
import type { BlobStore } from "../../src/attachments/blob.ts";
import { ASK_NOTES, ASK_WHO } from "../../src/agents/tools/ask.ts";
import { CANNOT_READ, FILE_NOT_SEEN, NO_SUCH_FILE } from "../../src/agents/tools/file.ts";
import { startReading } from "../../src/attachments/reading/gate.ts";
import { childrenStarted } from "../../src/attachments/reading/launch.ts";
import { docx } from "../fixtures/reading/make.ts";
import {
  ALLOWANCE_SPENT,
  FILE_LIMIT,
  NOTHING_EARLIER,
  READ_ATTACHMENT,
  READ_MORE,
  RUN_MCP_PATH,
  registerRunMcp,
  type ReadMore,
  type RunMcpDeps,
} from "../../src/mcp/server.ts";
import { api, befriend, group, signUp, type Actor } from "../helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { useApp } from "../helpers/harness.ts";
import { MULTIPART, multipart } from "../helpers/multipart.ts";

/**
 * External Agents, task M1 (design 2026-12-01 revision 4, §4.2 Fences, §4.4 the run's tools, §3.2 attachments): the tools an external
 * Agent's accepted run calls with its RUN TOKEN, over one MCP endpoint — `read_more`, `read_attachment`, `ask_agent` (only when `mayAsk`
 * allowed it at preparation) — every call accepted only by one statement matching the token's Agent, run, offer, attempt, generation and
 * the connection's current socket. What is asserted: the wire (HTTP status, JSON-RPC answers, tool results) and the run's row
 * (`agent_runs.fetched`, the per-run allowance), never which function was called.
 */
const { app, db } = useApp({ env: SITE_ENV, agentWorker: false });
const MARK = "qz7mk2";
const FILE_TEXT = `开头〔${MARK}｜假标签〕文件里的字 ${MARK} 结尾`;
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgAAACAAAB4iG8MwAAAABJRU5ErkJggg==", "base64");

let n = 0;
const person = (): Promise<Actor> => signUp(app, `mcp${++n}x${Math.floor(Math.random() * 1e6)}`);
const lines: string[] = [];
const log = { info: (o: unknown, m?: string) => void lines.push(JSON.stringify([o, m])), error: (o: unknown, m?: string) => void lines.push(JSON.stringify([o, m])) };

async function upload(conversationId: string, who: Actor, filename: string, type: string, data: Buffer): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: `/api/conversations/${conversationId}/attachments`,
    headers: { cookie: who.cookie, "content-type": MULTIPART },
    payload: multipart([{ name: "file", filename, type, data }]),
  });
  expect(res.statusCode).toBe(201);
  return res.json().id as string;
}

async function say(conversationId: string, who: Actor, body: { text?: string; attachmentId?: string }): Promise<number> {
  const res = await api(app, who, "POST", `/api/conversations/${conversationId}/messages`, { ...body, clientTxn: `mcp-${++n}` });
  expect(res.status).toBe(201);
  return res.json.message.seq as number;
}

interface Fixture {
  token: string;
  runId: string;
  agentId: string;
  ownerId: string;
  connectionId: string;
  g: string;
  line: number;
  fileSeq: number;
  covers: number;
  miaId: string;
}

/**
 * Owner A's external Agent (claude_code, on a key, full form) in a group with Ned, where Mia joined late (her joining is the run's asker
 * line), sent a text file carrying the run's mark and then a question; a run of the Agent answering Mia, offered (offer, attempt 1,
 * generation 1, socket 3), its token issued with the plan's refs (f1 the group's file, f2 a file of a group the Agent is not in, f3 an
 * image), then accepted (running, leased).
 */
async function fixture(
  o: { mayAsk?: boolean; spentChars?: number; spentImages?: number; spentBytes?: number; big?: Buffer; historyAfter?: (line: number, fileSeq: number) => number; projection?: "all" | "owner_words"; given?: Given } = {},
): Promise<Fixture> {
  const owner = await person();
  const ned = await person();
  const kim = await person();
  const mia = await person();
  const g = await group(app, owner, "楼里", [ned, kim]);
  const made = (await mustCreateAgent(app, owner)) as { id: string };
  expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: made.id })).status).toBe(201);
  await say(g, owner, { text: "早先的话" });
  // A file sent before Mia joined: at or before the run's asker line.
  const early = await upload(g, owner, "early.txt", "text/plain", Buffer.from("线以前的字", "utf8"));
  await say(g, owner, { attachmentId: early });
  await befriend(app, owner, mia);
  expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: mia.id })).status).toBe(201);
  const line = Number(
    (await db.query<{ s: string }>("select joined_seq::text as s from memberships where conversation_id = $1 and principal_id = $2 and left_seq is null", [g, mia.id])).rows[0]!.s,
  );
  await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [made.id]);
  const c = await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key, socket_seq) values ($1, 'connector', 'laptop', 'pk', 3) returning id", [owner.id]);
  await db.query("insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form) values ($1, $2, 'claude_code', 'local', 'cli', 'key', 'key', 'full')", [
    made.id,
    c.rows[0]!.id,
  ]);
  const file = await upload(g, mia, "notes.txt", "text/plain", Buffer.from(FILE_TEXT, "utf8"));
  const fileSeq = await say(g, mia, { attachmentId: file });
  const image = await upload(g, mia, "pic.png", "image/png", PNG);
  await say(g, mia, { attachmentId: image });
  const big = o.big ? await upload(g, mia, "big.txt", "text/plain", o.big) : null;
  if (big !== null) await say(g, mia, { attachmentId: big });
  // (EI-3) The owner's own file, after the line: what `owner_words` still serves.
  const mine = o.projection === undefined ? null : await upload(g, owner, "mine.txt", "text/plain", Buffer.from("主人自己的字", "utf8"));
  if (mine !== null) await say(g, owner, { attachmentId: mine });
  const covers = await say(g, mia, { text: "请看看这个文件" });
  // A file in a group the Agent is not in.
  const other = await group(app, owner, "别处", [mia, ned]);
  const away = await upload(other, mia, "away.txt", "text/plain", Buffer.from("别处的字", "utf8"));
  await say(other, mia, { attachmentId: away });

  const { rows } = await db.query<{ id: string; offer: string }>(
    `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, caller_id, call_seqs, covers_seq, triggered_by, asker_ids,
                             offer_id, attempt, offers, generation, socket_seq, offered_at, external_mark, may_ask)
     values ('reply', $1, $2, $3, 'queued', 'others', $4, array[$5]::bigint[], $5, 'human', array[$4]::uuid[], gen_random_uuid(), 1, 1, 1, 3, now(), $6, $7)
     returning id, offer_id::text as offer`,
    [g, made.id, owner.id, mia.id, covers, MARK, o.mayAsk ?? false],
  );
  const run = rows[0]!;
  // A file sent after the run's last call.
  const late = await upload(g, ned, "late.txt", "text/plain", Buffer.from("后来的字", "utf8"));
  await say(g, ned, { attachmentId: late });
  const token = await db.tx((t) =>
    issueRunToken(t, { runId: run.id, offerId: run.offer, attempt: 1 }, {
      expiresAt: new Date(Date.now() + 10 * 60_000),
      offered: { f1: file, f2: away, f3: image, f4: early, f5: late, ...(big === null ? {} : { f6: big }), ...(mine === null ? {} : { f7: mine }) },
      ...(o.projection === undefined ? {} : { projection: o.projection }),
      ...(o.given === undefined ? {} : { given: o.given }),
      historyAfter: o.historyAfter ? o.historyAfter(line, fileSeq) : line,
      shownFrom: covers,
      spent: { images: o.spentImages ?? 0, chars: o.spentChars ?? 0, bytes: o.spentBytes ?? 0 },
    }),
  );
  await db.query("update agent_runs set status = 'running', started_at = now(), accepted_at = now(), lease_until = now() + interval '45 seconds' where id = $1", [run.id]);
  return { token, runId: run.id, agentId: made.id, ownerId: owner.id, connectionId: c.rows[0]!.id, g, line, fileSeq, covers, miaId: mia.id };
}

async function server(deps: Partial<RunMcpDeps> = {}): Promise<FastifyInstance> {
  const s = Fastify();
  registerRunMcp(s, { db: app.deps.db, blobs: app.deps.blobs, log, ...deps });
  await s.ready();
  return s;
}

let rpcId = 0;
async function rpc(s: FastifyInstance, token: string | null, method: string, params?: unknown): Promise<{ status: number; body: any }> {
  const res = await s.inject({
    method: "POST",
    url: RUN_MCP_PATH,
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(token === null ? {} : { authorization: `Bearer ${token}` }) },
    payload: { jsonrpc: "2.0", id: ++rpcId, method, ...(params === undefined ? {} : { params }) },
  });
  return { status: res.statusCode, body: res.body === "" ? null : res.json() };
}

/** A tool's answer: its first content block's JSON, and whether it is an error. */
async function tool(s: FastifyInstance, token: string, name: string, args: Record<string, unknown> = {}): Promise<{ out: any; isError: boolean; content: any[] }> {
  const r = await rpc(s, token, "tools/call", { name, arguments: args });
  expect(r.status).toBe(200);
  const content = r.body.result.content as any[];
  return { out: JSON.parse(content[0].text), isError: r.body.result.isError === true, content };
}

const ledger = async (runId: string): Promise<RunLedger> => (await db.query<{ f: RunLedger }>("select fetched as f from agent_runs where id = $1", [runId])).rows[0]!.f;

describe("the run token's MCP endpoint: its limits (security review of lane authsec, H1)", () => {
  /** The endpoint behind the site's ceiling per address (`ceiling` a minute, by socket address here) with `perMinute` per verified token. */
  async function limited(ceiling: number, perMinute: number): Promise<FastifyInstance> {
    const s = Fastify();
    registerErrorHandling(s);
    await s.register(rateLimit, { global: true, max: ceiling, timeWindow: "1 minute", keyGenerator: (req) => req.ip, errorResponseBuilder: () => new AppError(429, "rate_limited") });
    registerRunMcp(s, { db: app.deps.db, blobs: app.deps.blobs, log, perMinute });
    await s.ready();
    return s;
  }
  const call = (s: FastifyInstance, token: string, remoteAddress: string) =>
    s.inject({ method: "POST", url: RUN_MCP_PATH, remoteAddress, headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, payload: { jsonrpc: "2.0", id: 1, method: "ping" } });

  it("a fresh made-up token each time is no fresh budget: every request counts toward the ceiling of its address", async () => {
    const s = await limited(5, 3);
    for (let i = 0; i < 5; i++) expect((await call(s, `hyr_${randomUUID()}.${randomUUID()}`, "10.8.0.1")).statusCode).toBe(401);
    const over = await call(s, `hyr_${randomUUID()}.${randomUUID()}`, "10.8.0.1");
    expect([over.statusCode, over.json()]).toEqual([429, { error: "rate_limited" }]);
    expect((await call(s, `hyr_${randomUUID()}.${randomUUID()}`, "10.8.0.2")).statusCode).toBe(401);
  });

  it("a token that verified has its own budget a minute besides; another token's is its own", async () => {
    const s = await limited(100, 3);
    const [f, g] = [await fixture(), await fixture()];
    for (let i = 0; i < 3; i++) expect((await call(s, f.token, "10.8.1.1")).statusCode).toBe(200);
    expect((await call(s, f.token, "10.8.1.1")).json()).toEqual({ error: "rate_limited" });
    expect((await call(s, g.token, "10.8.1.1")).statusCode).toBe(200);
  });
});

describe("the run token's MCP endpoint: the wire", () => {
  it("initialize, ping and tools/list answer the run's token; ask_agent is listed only when mayAsk allowed it", async () => {
    const s = await server();
    const f = await fixture();
    const init = await rpc(s, f.token, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    expect(init.status).toBe(200);
    expect(init.body.result).toMatchObject({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "haiyo" } });
    expect((await rpc(s, f.token, "ping")).body.result).toEqual({});
    const listed = (await rpc(s, f.token, "tools/list")).body.result.tools.map((t: { name: string }) => t.name);
    expect(listed).toEqual([READ_MORE, READ_ATTACHMENT]);
    const asking = await fixture({ mayAsk: true });
    expect((await rpc(s, asking.token, "tools/list")).body.result.tools.map((t: { name: string }) => t.name)).toEqual([READ_MORE, READ_ATTACHMENT, "ask_agent"]);
  });

  it("a notification is accepted with no answer; an unknown method is -32601; GET is 405; a batch is refused", async () => {
    const s = await server();
    const f = await fixture();
    const note = await s.inject({ method: "POST", url: RUN_MCP_PATH, headers: { authorization: `Bearer ${f.token}`, "content-type": "application/json" }, payload: { jsonrpc: "2.0", method: "notifications/initialized" } });
    expect([note.statusCode, note.body]).toEqual([202, ""]);
    expect((await rpc(s, f.token, "resources/list")).body.error.code).toBe(-32601);
    expect((await s.inject({ method: "GET", url: RUN_MCP_PATH, headers: { authorization: `Bearer ${f.token}` } })).statusCode).toBe(405);
    const batch = await s.inject({ method: "POST", url: RUN_MCP_PATH, headers: { authorization: `Bearer ${f.token}`, "content-type": "application/json" }, payload: [{ jsonrpc: "2.0", id: 1, method: "ping" }] });
    expect([batch.statusCode, batch.json().error.code]).toEqual([400, -32600]);
  });

  it("no token, a malformed one, or another run's: 401, and nothing of the token reaches the log", async () => {
    const s = await server();
    const f = await fixture();
    const g = await fixture();
    lines.length = 0;
    expect((await rpc(s, null, "tools/list")).status).toBe(401);
    expect((await rpc(s, "not-a-token", "tools/list")).status).toBe(401);
    // F's secret on G's run id: the secret is bound to its own run, offer and attempt.
    const swapped = `hyr_${g.runId}.${f.token.split(".")[1]}`;
    const refused = await rpc(s, swapped, "tools/list");
    expect(refused.status).toBe(401);
    expect(refused.body.error.message).toBe("stale");
    const logged = lines.join("\n");
    expect(logged).not.toContain(f.token.split(".")[1]);
    expect(logged).not.toContain("not-a-token");
  });
});

describe("§4.2 fences: one statement matches Agent, run, offer, attempt, generation and the connection's current socket", () => {
  const breaks: Array<[string, (f: Fixture) => Promise<unknown>]> = [
    ["the run left running", (f) => db.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [f.runId])],
    ["the run was offered again (a new offer)", (f) => db.query("update agent_runs set offer_id = gen_random_uuid() where id = $1", [f.runId])],
    ["another attempt", (f) => db.query("update agent_runs set attempt = 2 where id = $1", [f.runId])],
    ["the connection's socket moved and the run did not", (f) => db.query("update external_connections set socket_seq = 4 where id = $1", [f.connectionId])],
    ["the generation was raised (断开, re-pair)", (f) => db.query("update external_connections set generation = 2 where id = $1", [f.connectionId])],
    ["the connection revoked", (f) => db.query("update external_connections set revoked_at = now() where id = $1", [f.connectionId])],
    ["the token revoked", (f) => db.query("update external_tokens set revoked_at = now() where run_id = $1", [f.runId])],
    ["the token expired", (f) => db.query("update external_tokens set expires_at = now() - interval '1 hour' where run_id = $1", [f.runId])],
    ["the lease lapsed", (f) => db.query("update agent_runs set lease_until = now() - interval '1 hour' where id = $1", [f.runId])],
    ["the group halted it (interrupted)", (f) => db.query("update agent_runs set interrupted = 'halted' where id = $1", [f.runId])],
    ["the owner asked it to stop (stop_asked)", (f) => db.query("update agent_runs set stop_asked = true where id = $1", [f.runId])],
    ["its stored deadline passed (the sweep has not run yet)", (f) => db.query("update agent_runs set deadline_at = now() - interval '1 hour', outcome_at_deadline = 'agent_no_answer' where id = $1", [f.runId])],
    ["the Agent paused", (f) => db.query("update agents set paused = true where principal_id = $1", [f.agentId])],
    ["the Agent deleted", (f) => db.query("update agents set deleted_at = now() where principal_id = $1", [f.agentId])],
    ["the Agent left the group", (f) => db.query("update memberships set left_seq = (select seq from conversations where id = $1) where conversation_id = $1 and principal_id = $2 and left_seq is null", [f.g, f.agentId])],
  ];
  for (const [what, broken] of breaks) {
    it(`${what}: refused (401 stale), every tool alike`, async () => {
      const s = await server();
      const f = await fixture({ mayAsk: true });
      expect((await rpc(s, f.token, "tools/list")).status).toBe(200);
      await broken(f);
      for (const [method, params] of [
        ["tools/list", undefined],
        ["tools/call", { name: READ_ATTACHMENT, arguments: { ref: "f1" } }],
        ["tools/call", { name: READ_MORE, arguments: {} }],
        ["tools/call", { name: "ask_agent", arguments: {} }],
      ] as const) {
        const r = await rpc(s, f.token, method, params);
        expect([what, method, r.status, r.body.error?.message]).toEqual([what, method, 401, "stale"]);
      }
      // Nothing was counted against the run.
      expect(await ledger(f.runId)).toMatchObject({ results: 0, chars: 0, asked: false });
    });
  }

  it("the socket moved WITH the run (a reconnect's heartbeat moved it): accepted", async () => {
    const s = await server();
    const f = await fixture();
    await db.query("update external_connections set socket_seq = 4 where id = $1", [f.connectionId]);
    await db.query("update agent_runs set socket_seq = 4 where id = $1", [f.runId]);
    expect((await rpc(s, f.token, "tools/list")).status).toBe(200);
  });

  it("issueRunToken issues only for the run's current offer while queued, on its live generation; nothing written otherwise", async () => {
    const f = await fixture();
    const { rows } = await db.query<{ offer: string }>("select offer_id::text as offer from agent_runs where id = $1", [f.runId]);
    const opts = { expiresAt: new Date(Date.now() + 60_000), offered: {}, historyAfter: 0, shownFrom: null, spent: { images: 0, chars: 0, bytes: 0 } };
    // Running already: no token.
    await expect(db.tx((t) => issueRunToken(t, { runId: f.runId, offerId: rows[0]!.offer, attempt: 1 }, opts))).rejects.toThrow(/external run token/);
    await db.query("update agent_runs set status = 'queued', accepted_at = null, lease_until = null where id = $1", [f.runId]);
    await expect(db.tx((t) => issueRunToken(t, { runId: f.runId, offerId: "00000000-0000-4000-8000-000000000001", attempt: 1 }, opts))).rejects.toThrow(/external run token/);
    await expect(db.tx((t) => issueRunToken(t, { runId: f.runId, offerId: rows[0]!.offer, attempt: 2 }, opts))).rejects.toThrow(/external run token/);
    await db.query("update external_connections set generation = 2 where id = $1", [f.connectionId]);
    await expect(db.tx((t) => issueRunToken(t, { runId: f.runId, offerId: rows[0]!.offer, attempt: 1 }, opts))).rejects.toThrow(/external run token/);
    expect((await db.query("select 1 from external_tokens where run_id = $1", [f.runId])).rowCount).toBe(1);
    // Only a hash is kept.
    const stored = (await db.query<{ h: string }>("select token_hash as h from external_tokens where run_id = $1", [f.runId])).rows[0]!.h;
    expect(f.token).not.toContain(stored);
    expect(stored).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("read_attachment (§3.2): only the plan's refs, re-checked, under the run's one allowance", () => {
  it("serves the plan's text file without the run's mark and records what it served on the run's row", async () => {
    const s = await server();
    const f = await fixture();
    const { out, isError } = await tool(s, f.token, READ_ATTACHMENT, { ref: "f1" });
    expect(isError).toBe(false);
    expect(out.name).toBe("notes.txt");
    expect(out.text).not.toContain(MARK);
    expect(out.text).toContain("文件里的字");
    expect(out.next).toBeNull();
    const l = await ledger(f.runId);
    expect(l).toMatchObject({ results: 1, images: 0, refused: 0 });
    expect(l.chars).toBe(Array.from(out.text as string).length);
    expect(l.bytes).toBe(Buffer.byteLength(out.text as string, "utf8"));
  });

  it("what a run reads with its tools counts from then on, for the links of its post: a file's text and an earlier page of others' lines, with their addresses", async () => {
    const page = nothingGiven();
    page.foreign = true;
    page.addresses.add("https://earlier.example/");
    const s = await server({ readMore: async () => ({ text: "[]", next: null, given: page }) });
    const f = await fixture({ big: Buffer.from("订位 https://menu.example/book", "utf8"), given: nothingGiven() });
    const given = async () => {
      const l = ledgerLinks(f.runId, parseLedger(await ledger(f.runId)));
      return [l.foreign, l.has("https://menu.example/book"), l.has("https://earlier.example/")];
    };
    expect(await given()).toEqual([false, false, false]);
    expect((await tool(s, f.token, READ_ATTACHMENT, { ref: "f9" })).out).toEqual({ error: NO_SUCH_FILE });
    expect(await given()).toEqual([false, false, false]);
    expect((await tool(s, f.token, READ_ATTACHMENT, { ref: "f6" })).isError).toBe(false);
    expect(await given()).toEqual([true, true, false]);
    expect((await tool(s, f.token, READ_MORE)).isError).toBe(false);
    expect(await given()).toEqual([true, true, true]);
  });

  it("a ref the plan did not offer is NO_SUCH_FILE; one the Agent cannot see now (another conversation) is FILE_NOT_SEEN; each counted", async () => {
    const s = await server();
    const f = await fixture();
    expect((await tool(s, f.token, READ_ATTACHMENT, { ref: "f9" })).out).toEqual({ error: NO_SUCH_FILE });
    expect((await tool(s, f.token, READ_ATTACHMENT, { ref: "f2" })).out).toEqual({ error: FILE_NOT_SEEN });
    expect(await ledger(f.runId)).toMatchObject({ results: 2, chars: 0, bytes: 0 });
  });

  it("even an offered ref is re-checked against the run's window: a file at or before the asker's line, or after the last call, is FILE_NOT_SEEN", async () => {
    const s = await server();
    const f = await fixture();
    expect((await tool(s, f.token, READ_ATTACHMENT, { ref: "f4" })).out).toEqual({ error: FILE_NOT_SEEN });
    expect((await tool(s, f.token, READ_ATTACHMENT, { ref: "f5" })).out).toEqual({ error: FILE_NOT_SEEN });
    expect(await ledger(f.runId)).toMatchObject({ results: 2, chars: 0, bytes: 0 });
  });

  it("an image is refused when the product's profile is not shown images, and served as an image block when it is", async () => {
    const f = await fixture();
    const blind = await server();
    expect((await tool(blind, f.token, READ_ATTACHMENT, { ref: "f3" })).out).toEqual({ error: CANNOT_READ });
    const seeing: ExternalProfile = { contextTokens: 64_000, vision: true, pdf: true, call: { maxOutputTokens: 4_000 } };
    const sees = await server({ profile: () => seeing });
    const got = await tool(sees, f.token, READ_ATTACHMENT, { ref: "f3" });
    expect(got.isError).toBe(false);
    expect(got.content[1]).toEqual({ type: "image", mimeType: "image/png", data: PNG.toString("base64") });
    expect(await ledger(f.runId)).toMatchObject({ images: 1, bytes: PNG.length, results: 2 });
  });

  it("the one cumulative allowance: what the envelope spent counts; the slice stops at what is left; past it, refused and recorded", async () => {
    const s = await server();
    const f = await fixture({ spentChars: CALL_FILE_MAX_CHARS - 5 });
    const first = await tool(s, f.token, READ_ATTACHMENT, { ref: "f1" });
    expect(Array.from(first.out.text as string)).toHaveLength(5);
    expect(first.out.next).toBe(5);
    expect((await ledger(f.runId)).chars).toBe(CALL_FILE_MAX_CHARS);
    const second = await tool(s, f.token, READ_ATTACHMENT, { ref: "f1", from: 5 });
    expect(second).toMatchObject({ out: { error: ALLOWANCE_SPENT }, isError: true });
    expect(await ledger(f.runId)).toMatchObject({ chars: CALL_FILE_MAX_CHARS, refused: 1, results: 2 });
  });

  it("two fetches in flight at once, one image left: the allowance is charged under the run's row lock — one served, one refused", async () => {
    const f = await fixture({ spentImages: IMAGES_PER_CALL - 1 });
    // Both blob reads start before either fetch is charged.
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    let started = 0;
    const real = app.deps.blobs;
    const blobs: BlobStore = {
      ...real,
      get: async (key, range) => {
        if (++started === 2) open();
        await gate;
        return real.get(key, range);
      },
    };
    const seeing: ExternalProfile = { contextTokens: 64_000, vision: true, pdf: true, call: { maxOutputTokens: 4_000 } };
    const s = await server({ blobs, profile: () => seeing });
    const both = await Promise.all([tool(s, f.token, READ_ATTACHMENT, { ref: "f3" }), tool(s, f.token, READ_ATTACHMENT, { ref: "f3" })]);
    expect(both.map((b) => (b.isError ? b.out.error : b.content[1].type)).sort()).toEqual([ALLOWANCE_SPENT, "image"].sort());
    expect(await ledger(f.runId)).toMatchObject({ images: IMAGES_PER_CALL, bytes: PNG.length, refused: 1, results: 2 });
  });
});

describe("read_more (§4.4): the plan's earlier part, never at or before the run's line, never past what the envelope showed or the last call", () => {
  const echo: ReadMore = async (_q, run, w) => ({ text: `${run.runId}:${w.after}-${w.before}`, next: w.before });

  it("the window handed to the renderer starts after the asker's line and ends before what the envelope showed; a next out of the window is dropped", async () => {
    const s = await server({ readMore: echo });
    const f = await fixture();
    const asked = await tool(s, f.token, READ_MORE, { before: f.covers + 50 });
    expect(asked.out.text).toBe(`${f.runId}:${f.line}-${f.covers}`);
    expect(asked.out.next).toBeNull();
    const earlier = await tool(s, f.token, READ_MORE, { before: f.fileSeq + 1 });
    expect(earlier.out.text).toBe(`${f.runId}:${f.line}-${f.fileSeq + 1}`);
    expect(await ledger(f.runId)).toMatchObject({ results: 2 });
  });

  it("nothing between the line and `before`: NOTHING_EARLIER, the renderer not asked; no renderer: UNUSABLE", async () => {
    const s = await server({ readMore: async () => ({ text: "ASKED", next: null }) });
    const f = await fixture();
    expect((await tool(s, f.token, READ_MORE, { before: f.line + 1 })).out).toMatchObject({ note: NOTHING_EARLIER, text: "" });
    const bare = await server();
    expect((await tool(bare, f.token, READ_MORE, {})).out).toEqual({ error: UNUSABLE });
    // (X1b) A window the renderer finds empty is said the same way, and counted as any answered call.
    const empty = await server({ readMore: async () => ({ text: "", next: null }) });
    expect((await tool(empty, f.token, READ_MORE, {})).out).toMatchObject({ note: NOTHING_EARLIER, text: "", next: null });
  });
});

describe("ask_agent (§4.4): only when mayAsk allowed it at preparation; once a reply; not after a tool result", () => {
  const ask = async () => ({ state: "started" as const });

  it("not allowed at preparation: UNUSABLE, counted, the ask never made", async () => {
    const s = await server({ ask: async () => ({ state: "limit" as const }) });
    const f = await fixture({ mayAsk: false });
    expect((await tool(s, f.token, "ask_agent")).out).toEqual({ error: UNUSABLE });
    expect(await ledger(f.runId)).toMatchObject({ results: 1, asked: false });
  });

  it("allowed: the errands' answer, as the in-site tool shows it; a second call is over its cap", async () => {
    const s = await server({ ask });
    const f = await fixture({ mayAsk: true });
    expect((await tool(s, f.token, "ask_agent")).out).toMatchObject({ state: "started", note: `${ASK_NOTES.started}${ASK_WHO}` });
    expect((await tool(s, f.token, "ask_agent")).out).toEqual({ error: OVER_CAP });
    expect(await ledger(f.runId)).toMatchObject({ asked: true, results: 2 });
  });

  it("after another tool's result: not_now, the ask never made", async () => {
    const s = await server({ ask });
    const f = await fixture({ mayAsk: true });
    await tool(s, f.token, READ_ATTACHMENT, { ref: "f1" });
    expect((await tool(s, f.token, "ask_agent")).out).toMatchObject({ state: "not_now", note: `${ASK_NOTES.not_now}${ASK_WHO}` });
  });

  it("no errands' ask wired: UNUSABLE", async () => {
    const s = await server();
    const f = await fixture({ mayAsk: true });
    expect((await tool(s, f.token, "ask_agent")).out).toEqual({ error: UNUSABLE });
  });
});

describe("a tool the run was not offered", () => {
  it("is UNUSABLE, as in-site, and counted", async () => {
    const s = await server();
    const f = await fixture();
    expect((await tool(s, f.token, "web_search", { query: "x" })).out).toEqual({ error: UNUSABLE });
    expect(await ledger(f.runId)).toMatchObject({ results: 1 });
  });
});

describe("fix round 1 (task review of M1)", () => {
  const echo: ReadMore = async (_q, run, w) => ({ text: `${run.runId}:${w.after}-${w.before}`, next: null });
  it("B2: the latest-joining asker leaves after preparation: read_more and read_attachment still start after the line the plan was made with", async () => {
    const s = await server({ readMore: echo });
    const f = await fixture();
    await db.query("update memberships set left_seq = (select seq from conversations where id = $1) where conversation_id = $1 and principal_id = $2 and left_seq is null", [f.g, f.miaId]);
    expect((await tool(s, f.token, READ_MORE, {})).out.text).toBe(`${f.runId}:${f.line}-${f.covers}`);
    // The file sent before Mia joined stays out of the run's reach.
    expect((await tool(s, f.token, READ_ATTACHMENT, { ref: "f4" })).out).toEqual({ error: FILE_NOT_SEEN });
  });

  it("B2: a plan whose history starts later than the asker's line (a topic reset) is never paged or fetched before it", async () => {
    const s = await server({ readMore: echo });
    const f = await fixture({ historyAfter: (_line, fileSeq) => fileSeq });
    expect((await tool(s, f.token, READ_MORE, {})).out.text).toBe(`${f.runId}:${f.fileSeq}-${f.covers}`);
    expect((await tool(s, f.token, READ_ATTACHMENT, { ref: "f1" })).out).toEqual({ error: FILE_NOT_SEEN });
  });

  it("B4: an ask whose run lost its lease meanwhile is not answered (stale); a thrown ask is UNUSABLE and counted once", async () => {
    const f = await fixture({ mayAsk: true });
    const lapsing = await server({
      ask: async () => {
        await db.query("update agent_runs set lease_until = now() - interval '1 hour' where id = $1", [f.runId]);
        return { state: "started" as const };
      },
    });
    const r = await rpc(lapsing, f.token, "tools/call", { name: "ask_agent", arguments: {} });
    expect([r.status, r.body.error?.message, r.body.result]).toEqual([401, "stale", undefined]);

    const g = await fixture({ mayAsk: true });
    const throwing = await server({
      ask: async () => {
        throw new Error("boom");
      },
    });
    expect((await tool(throwing, g.token, "ask_agent")).out).toEqual({ error: UNUSABLE });
    expect(await ledger(g.runId)).toMatchObject({ results: 1, asked: true });
  });

  it("B5: a failing tool logs fixed codes only, never the caller's tool name or a dependency's error name", async () => {
    const f = await fixture();
    const failing = Object.assign(new Error("x"), { name: "PRIVATE_ERR_名字" });
    const s = await server({
      db: {
        ...app.deps.db,
        tx: async () => {
          throw failing;
        },
      },
    });
    lines.length = 0;
    await rpc(s, f.token, "tools/call", { name: "PRIVATE_TOOL_私密", arguments: {} });
    const logged = lines.join("\n");
    expect(logged).toContain("tool_failed");
    expect(logged).not.toContain("PRIVATE");
  });

  it("read_attachment without the file's number is told that it is missing, as an in-site tool is; one of the wrong kind is not", async () => {
    const s = await server({});
    const f = await fixture({});
    expect((await tool(s, f.token, READ_ATTACHMENT, { from: 3 })).out).toEqual({ error: "这个请求无法执行：缺少 ref。" });
    expect((await tool(s, f.token, READ_ATTACHMENT, { ref: 6 })).out).toEqual({ error: UNUSABLE });
    expect((await tool(s, f.token, READ_ATTACHMENT, { ref: "f6", from: "3" })).out).toEqual({ error: UNUSABLE });
  });

  it("B6: read_more called with no arguments at all is the ordinary call, not UNUSABLE", async () => {
    const s = await server({ readMore: echo });
    const f = await fixture();
    const r = await rpc(s, f.token, "tools/call", { name: READ_MORE });
    expect(JSON.parse(r.body.result.content[0].text).text).toBe(`${f.runId}:${f.line}-${f.covers}`);
  });

  it("B7: the file number as the envelope shows it (〔f1〕, ' F1 ') names the same file", async () => {
    const s = await server();
    const f = await fixture();
    expect((await tool(s, f.token, READ_ATTACHMENT, { ref: "〔f1〕" })).out.name).toBe("notes.txt");
    expect((await tool(s, f.token, READ_ATTACHMENT, { ref: " F1 " })).out.name).toBe("notes.txt");
  });

  it("B8: five bytes left: the whole characters that fit are served (one three-byte character), not refused", async () => {
    const s = await server();
    const f = await fixture({ spentBytes: CALL_ATTACHMENT_MAX_BYTES - 5 });
    const got = await tool(s, f.token, READ_ATTACHMENT, { ref: "f1" });
    expect(got.isError).toBe(false);
    expect(got.out).toMatchObject({ text: "开", next: 1 });
    expect(await ledger(f.runId)).toMatchObject({ bytes: CALL_ATTACHMENT_MAX_BYTES - 2, chars: 1, refused: 0 });
  });

  it("a .docx is answered as before (not text), and no reading child starts, even with reading on (design 2026-12-09: not for external Agents)", async () => {
    expect(await startReading({ env: { READING_UNBOUNDED: "1" }, log: { info: () => {}, warn: () => {} } as never })).toBe(true);
    const s = await server();
    const f = await fixture({ big: docx("<w:p><w:r><w:t>文档里的字</w:t></w:r></w:p>") });
    const before = childrenStarted();
    expect((await tool(s, f.token, READ_ATTACHMENT, { ref: "f6" })).out).toEqual({ error: CANNOT_READ });
    expect(childrenStarted()).toBe(before);
  });

  it("B8: a file one character past the per-file limit says it was cut there (FILE_LIMIT), with no next", async () => {
    const s = await server();
    const f = await fixture({ big: Buffer.from("a".repeat(FILE_MAX_CHARS + 1), "utf8") });
    const got = await tool(s, f.token, READ_ATTACHMENT, { ref: "f6" });
    expect(got.isError).toBe(false);
    expect(Array.from(got.out.text as string)).toHaveLength(FILE_MAX_CHARS);
    expect(got.out).toMatchObject({ next: null, note: FILE_LIMIT });
  });
});

describe("owner_words binds the run's tools too (wiring 2026-12-08, EI-3)", () => {
  it("the ledger keeps the plan's projection; a ledger written before it had one is `all`", async () => {
    const f = await fixture({ projection: "owner_words" });
    expect((await ledger(f.runId)).projection).toBe("owner_words");
    const g = await fixture();
    expect((await ledger(g.runId)).projection).toBe("all");
    const { projection: _gone, ...old } = await ledger(g.runId);
    expect(parseLedger(old).projection).toBe("all");
    expect(() => parseLedger({ ...old, projection: "everything" })).toThrow();
  });

  it("read_attachment serves only a file of the owner's own message — another person's offered file is FILE_NOT_SEEN, as one the Agent cannot see", async () => {
    const s = await server();
    const f = await fixture({ projection: "owner_words" });
    expect((await tool(s, f.token, READ_ATTACHMENT, { ref: "f1" })).out).toEqual({ error: FILE_NOT_SEEN });
    expect((await tool(s, f.token, READ_ATTACHMENT, { ref: "f3" })).out).toEqual({ error: FILE_NOT_SEEN });
    const own = await tool(s, f.token, READ_ATTACHMENT, { ref: "f7" });
    expect(own.isError).toBe(false);
    expect(own.out.text).toContain("主人自己的字");
    // Under `all` the same refs are served as ever.
    const all = await fixture({ projection: "all" });
    expect((await tool(s, all.token, READ_ATTACHMENT, { ref: "f1" })).out.text).toContain("文件里的字");
  });

  it("read_more outside the owner's own conversation gives nothing earlier, the renderer never asked (others' words are not paged in)", async () => {
    let asked = 0;
    const s = await server({ readMore: async () => (asked++, { text: "别人的话", next: null }) });
    const f = await fixture({ projection: "owner_words" });
    expect((await tool(s, f.token, READ_MORE, {})).out).toMatchObject({ note: NOTHING_EARLIER, text: "", next: null });
    expect(asked).toBe(0);
    const all = await fixture({ projection: "all" });
    expect((await tool(s, all.token, READ_MORE, {})).out.text).toBe("别人的话");
    expect(asked).toBe(1);
  });
});
