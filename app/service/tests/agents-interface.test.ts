import type http from "node:http";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createAgentPort } from "../src/agents/port-impl.ts";
import { assertModelChoice } from "../src/agents/store.ts";
import { createAgentWorker, type AgentWorker } from "../src/agents/runtime/worker.ts";
import { createToolbox } from "../src/agents/tools/index.ts";
import type { Config, Protocol } from "../src/config.ts";
import { causeOf } from "../src/errands/engine.ts";
import { createProvider, loadProviderForCall, updateProvider, type ProviderModel } from "../src/providers/store.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { backendPid, waitersBehind } from "./helpers/locks.ts";
import { answerCanned, cannedStream, protocolOfPath, protocolStub, type ProtocolStub, type StubRequest } from "./helpers/models.ts";
import { closeAllSockets } from "./helpers/ws.ts";

/**
 * Design 2026-12-04-provider-endpoints §3 and §7, end to end on the real port, worker and gateway against a local stub that answers
 * with the bodies measured on the owner's gateway: a reply goes through the interface its model is routed to, and a refusal of the
 * model on that interface (`model_refused`) ends the reply after one request — never replayed plain, never tried again by itself.
 */

// Automatic retries ON, with no wait (fix round 1): a failure the system would try again is claimable at once, so "another worker pass
// finds nothing" means no retry was queued — the 503 control below shows one is.
const { app, db } = useApp({ env: { ...SITE_ENV, AGENTS: JSON.stringify({ autoRetryDelaysMs: [0] }) }, allowInsecureLocal: true, agentWorker: false });

let stub: ProtocolStub;
beforeAll(async () => {
  stub = await protocolStub();
});
afterAll(async () => {
  await stub.close();
});
afterEach(async () => {
  stub.reset();
  await closeAllSockets();
});

const GPT = "gpt-6-sol";
/** The body measured 2026-12-04: GPT on that host's Anthropic Messages interface (HTTP 400). */
const measuredAnthropic = (model: string) =>
  JSON.stringify({ error: { message: `channel does not support native Anthropic Messages API for model ${model}`, type: "model_not_supported" }, type: "error" });

/** The stub's main address: what every interface derives `…/v1` (the stub's base) from. */
const main = () => stub.baseUrl.slice(0, -"/v1".length);

/** A port and a worker on the app's own gateway (the real one, through the guard), run by hand; replies are offered tools. */
function instance(config: Config = app.deps.config): AgentWorker {
  const { db: pool, blobs, conversations, reads, searches } = app.deps;
  const toolbox = createToolbox({ db: pool, blobs, searches, config, log: app.log });
  const port = createAgentPort({ db: pool, config, blobs, realtime: app.realtime, conversations, reads, log: app.log, toolbox });
  return createAgentWorker({ port, models: app.deps.models, runTimeoutMs: config.agentRunTimeoutMs, callCeilingMs: config.modelCallCeilingMs, maxRunsInFlight: 1, background: false, log: app.log, tools: config.tools });
}

const entry = (name: string, over: Partial<ProviderModel> = {}): ProviderModel => ({ name, vision: false, pdf: false, reasoning: false, contextTokens: 32000, ...over });
const secret = () => app.deps.config.providerKeySecret;

/** A provider on the stub with OpenAI Chat and Anthropic Messages, and an Agent on its GPT model (`pin`: the owner's choice of interface). */
async function scene(name: string, pin?: Protocol) {
  const owner = await signUp(app, name);
  const provider = await db.tx((t) =>
    createProvider(t, owner.id, { name: "relay", apiKey: "sk-relay-key-0000WXYZ", main: { url: main(), asTyped: false }, interfaces: ["openai_chat", "anthropic"], models: [entry(GPT, pin ? { interface: pin } : {})] }, secret()),
  );
  const agent = await mustCreateAgent(app, owner, { model: { source: "provider", providerId: provider.id, model: GPT }, persona: "简短地回答。" });
  return { owner, provider, agent, conv: agent.conversationId as string };
}

let txn = 0;
const say = async (who: Actor, conv: string, text: string) => {
  const r = await api(app, who, "POST", `/api/conversations/${conv}/messages`, { text, clientTxn: `ai${++txn}` });
  expect(r.status).toBe(201);
};
const runsOf = async (conv: string) =>
  (await db.query<{ status: string; error: string | null; retry_of: string | null }>("select status, error, retry_of from agent_runs where conversation_id = $1 and purpose = 'reply' order by created_at, id", [conv])).rows;

/** Answers each request by its protocol: `refuse` → the measured 400; else the canned stream `kinds` names for that request (in order; then text). */
function answerBy(refuse: ReadonlySet<Protocol>, kinds: Array<"tool" | "text"> = []) {
  let n = 0;
  stub.answer((req: StubRequest, res: http.ServerResponse) => {
    const protocol = protocolOfPath(req.path);
    if (protocol !== null && refuse.has(protocol) && n >= kinds.length) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(measuredAnthropic(GPT));
      return;
    }
    const kind = kinds[n++] ?? "text";
    if (protocol && kind === "tool") {
      // The generic gateway fixture supplies a limit, which the real message search refuses. Such
      // a call has no saved input. Exercise the provider switch with a search that actually ran.
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.end(cannedStream(protocol, kind, { toolArgs: [JSON.stringify({ query: "天气" })] }));
    } else answerCanned(req, res, kind);
  });
}
const paths = () => stub.requests.map((r) => r.path);

describe("a reply goes through its model's interface, and a refusal there is final (design §3, §7)", () => {
  it("a refused migrated GPT stays on Messages until Chat actually answers that model, then a confirmed save repairs the route", async () => {
    const s = await scene("aif_repair");
    const id = s.provider.id;
    await db.tx((t) => updateProvider(t, s.owner.id, id, { interfaces: ["anthropic"] }, secret()));
    await db.query(`update providers set models = jsonb_set(models, '{0}', (models->0) || '{"interface":"anthropic","interfaceBy":"migration"}') where id = $1`, [id]);
    const path = `/api/providers/${id}`;
    const save = (patch: Record<string, unknown>) => api(app, s.owner, "PATCH", path, patch);
    const read = () => loadProviderForCall(db, s.owner.id, id, secret());
    answerBy(new Set(["anthropic"]));
    await say(s.owner, s.conv, "你好");
    expect(await instance().runOnce()).toBe(true);
    expect(paths()).toEqual(["/v1/messages"]);
    const enabled = await save({ interfaces: ["anthropic", "openai_chat"] });
    expect(enabled.status).toBe(200);
    expect(enabled.json.models[0]).toMatchObject({ via: "anthropic", refused: true });
    expect((await read())!.models[0]!.learned?.anthropic?.refused?.baseUrl).toBe(stub.baseUrl);

    // A fresh provider has never sent a conversation to Chat. A real streamed answer for this very model to 测试
    // lets the owner prove Chat without sending the Agent's history or first changing that history's destination.
    const tested = await api(app, s.owner, "POST", `${path}/test`, { protocol: "openai_chat", model: GPT });
    expect(tested.json).toMatchObject({ ok: true, mode: "chat" });
    const ask = await save({});
    expect(ask.status).toBe(409);
    expect(ask.json.changes[0]).toMatchObject({ from: { protocol: "anthropic" }, to: { protocol: "openai_chat" } });
    expect((await read())!.models[0]!.interface).toBe("anthropic");
    const moved = await save({ confirm: true });
    expect(moved.json.models[0]).toMatchObject({ via: "openai_chat", basis: "kept", replied: ["openai_chat"] });
    expect(JSON.stringify(moved.json).includes("keyStamp")).toBe(false);
    await say(s.owner, s.conv, "你好");
    expect(await instance().runOnce()).toBe(true);
    expect(paths()).toEqual(["/v1/messages", "/v1/chat/completions", "/v1/chat/completions"]);
    expect((await runsOf(s.conv)).map((r) => r.status)).toEqual(["failed", "done"]);
  });

  it("a real reply records its address, time and credential generation, and a new key invalidates it", async () => {
    const s = await scene("aif_proof");
    const read = () => loadProviderForCall(db, s.owner.id, s.provider.id, secret());
    const before = await read();
    answerBy(new Set());
    await say(s.owner, s.conv, "你好");
    expect(await instance().runOnce()).toBe(true);
    const on = (await read())!.models[0]!.learned?.openai_chat;
    expect(on?.reply?.baseUrl).toBe(stub.baseUrl);
    expect(Number.isFinite(Date.parse(on!.reply!.at))).toBe(true);
    expect(on!.reply!.keyStamp === before!.keyStamp).toBe(true);
    await db.tx((t) => updateProvider(t, s.owner.id, s.provider.id, { apiKey: before!.apiKey }, secret()));
    expect((await read())!.models[0]!.learned?.openai_chat?.reply).toBeUndefined();
  });

  it("an owner pin to Anthropic for GPT: one request to Anthropic Messages, failed model_refused, not tried again", async () => {
    const s = await scene("aif_pin", "anthropic");
    answerBy(new Set(["anthropic"]));
    await say(s.owner, s.conv, "你好");
    expect(await instance().runOnce()).toBe(true);
    expect(paths()).toEqual(["/v1/messages"]);
    expect((await runsOf(s.conv)).map((r) => [r.status, r.error])).toEqual([["failed", "model_refused"]]);
    // Nothing queued to try it again: another worker pass finds nothing.
    expect(await instance().runOnce()).toBe(false);
    expect(stub.requests).toHaveLength(1);
  });

  it("with tool history: an earlier reply that searched (through OpenAI Chat), then the owner pins Anthropic — one request carrying the replay, model_refused, nothing lowered or retried", async () => {
    const s = await scene("aif_hist");
    // The first reply: its model is 自动, so OpenAI Chat (a round that calls a tool, then the answer).
    answerBy(new Set(), ["tool", "text"]);
    await say(s.owner, s.conv, "我们以前聊过川菜吗？");
    expect(await instance().runOnce()).toBe(true);
    expect(paths()).toEqual(["/v1/chat/completions", "/v1/chat/completions"]);
    expect((await runsOf(s.conv)).map((r) => r.status)).toEqual(["done"]);
    await db.tx((t) => updateProvider(t, s.owner.id, s.provider.id, { models: [{ ...entry(GPT), interface: "anthropic" }] }, secret()));
    stub.reset();
    answerBy(new Set(["anthropic"]));
    await say(s.owner, s.conv, "那再说说？");
    expect(await instance().runOnce()).toBe(true);
    expect(paths()).toEqual(["/v1/messages"]);
    // The request carried the earlier reply's tool use in Anthropic's own form.
    expect(stub.requests[0]!.raw.includes('"tool_use"')).toBe(true);
    expect((await runsOf(s.conv)).map((r) => [r.status, r.error])).toEqual([
      ["done", null],
      ["failed", "model_refused"],
    ]);
    expect(await instance().runOnce()).toBe(false);
    expect(stub.requests).toHaveLength(1);
  });

  it("a later round refused (after a tool round on Anthropic): failed model_refused after that request, never asked again as a plain call", async () => {
    const s = await scene("aif_later", "anthropic");
    answerBy(new Set(["anthropic"]), ["tool"]);
    await say(s.owner, s.conv, "我们以前聊过川菜吗？");
    expect(await instance().runOnce()).toBe(true);
    expect(paths()).toEqual(["/v1/messages", "/v1/messages"]);
    expect((await runsOf(s.conv)).map((r) => [r.status, r.error])).toEqual([["failed", "model_refused"]]);
    expect(await instance().runOnce()).toBe(false);
  });

  it("a site model refused: model_refused after one request, no retry", async () => {
    const owner = await signUp(app, "aif_site");
    const config: Config = { ...app.deps.config, siteModels: app.deps.config.siteModels.map((m) => (m.id === "fast" ? { ...m, baseUrl: stub.baseUrl } : m)) };
    const agent = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" }, persona: "简短。" });
    stub.answer((_req, res) => {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "model_not_supported", message: "this channel does not serve fast-1" } }));
    });
    await say(owner, agent.conversationId, "你好");
    expect(await instance(config).runOnce()).toBe(true);
    expect(paths()).toEqual(["/v1/chat/completions"]);
    expect((await runsOf(agent.conversationId)).map((r) => [r.status, r.error])).toEqual([["failed", "model_refused"]]);
    expect(await instance(config).runOnce()).toBe(false);
  });

  it("an unavailable model (declared on an interface the provider does not have): failed model_gone, nothing sent", async () => {
    const s = await scene("aif_off");
    const { rows } = await db.query<{ models: Array<Record<string, unknown>> }>("select models from providers where id = $1", [s.provider.id]);
    const models = rows[0]!.models.map((m) => ({ ...m, sources: [{ address: stub.baseUrl, kind: "list", declared: ["openai_responses"] }] }));
    await db.query("update providers set models = $2::jsonb where id = $1", [s.provider.id, JSON.stringify(models)]);
    await say(s.owner, s.conv, "你好");
    expect(await instance().runOnce()).toBe(true);
    expect(stub.requests).toHaveLength(0);
    expect((await runsOf(s.conv)).map((r) => [r.status, r.error])).toEqual([["failed", "model_gone"]]);
  });

  it("the saved key is not for the interface's origin: failed address_not_allowed, nothing sent", async () => {
    const s = await scene("aif_origin", "anthropic");
    await db.query("update providers set key_origins = $2::text[] where id = $1", [s.provider.id, ["https://elsewhere.example.com"]]);
    await say(s.owner, s.conv, "你好");
    expect(await instance().runOnce()).toBe(true);
    expect(stub.requests).toHaveLength(0);
    expect((await runsOf(s.conv)).map((r) => [r.status, r.error])).toEqual([["failed", "address_not_allowed"]]);
  });

  it("control: the same reply answered 503 (passing) IS tried again by the system — so the refusals' empty queues above mean something", async () => {
    const s = await scene("aif_503", "anthropic");
    stub.answer((_req, res) => {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "upstream overloaded" } }));
    });
    await say(s.owner, s.conv, "你好");
    expect(await instance().runOnce()).toBe(true);
    expect((await runsOf(s.conv)).map((r) => r.status)).toEqual(["failed", "queued"]);
    const current = await loadProviderForCall(db, s.owner.id, s.provider.id, secret());
    expect(current?.models[0]?.learned?.anthropic?.refused).toBeUndefined();
    expect(current?.models[0]?.learned?.anthropic?.reply).toBeUndefined();
    expect(await instance().runOnce()).toBe(true);
    expect(stub.requests).toHaveLength(2);
  });

  it("a saved key that cannot be opened, on a model no interface can call: model_gone (unavailable decides first), nothing sent", async () => {
    const s = await scene("aif_unreadable_off");
    const { rows } = await db.query<{ models: Array<Record<string, unknown>> }>("select models from providers where id = $1", [s.provider.id]);
    const models = rows[0]!.models.map((m) => ({ ...m, sources: [{ address: stub.baseUrl, kind: "list", declared: ["openai_responses"] }] }));
    await db.query("update providers set models = $2::jsonb, key_cipher = '\\x00' where id = $1", [s.provider.id, JSON.stringify(models)]);
    await say(s.owner, s.conv, "你好");
    expect(await instance().runOnce()).toBe(true);
    expect(stub.requests).toHaveLength(0);
    expect((await runsOf(s.conv)).map((r) => [r.status, r.error])).toEqual([["failed", "model_gone"]]);
  });

  it("control: a saved key that cannot be opened, on a model that can be called: provider_rejected, as before", async () => {
    const s = await scene("aif_unreadable");
    await db.query("update providers set key_cipher = '\\x00' where id = $1", [s.provider.id]);
    await say(s.owner, s.conv, "你好");
    expect(await instance().runOnce()).toBe(true);
    expect(stub.requests).toHaveLength(0);
    expect((await runsOf(s.conv)).map((r) => [r.status, r.error])).toEqual([["failed", "provider_rejected"]]);
  });

  it("a persona draft whose key is not for the interface's origin: 400 address_not_allowed (not provider_rejected), nothing sent", async () => {
    const s = await scene("aif_draft_origin", "anthropic");
    await db.query("update providers set key_origins = $2::text[] where id = $1", [s.provider.id, ["https://elsewhere.example.com"]]);
    const r = await api(app, s.owner, "POST", "/api/agents/draft-persona", { name: "x", model: { source: "provider", providerId: s.provider.id, model: GPT } });
    expect(r).toEqual({ status: 400, json: { error: "address_not_allowed" } });
    expect(stub.requests).toHaveLength(0);
  });

  it("a refused run is not offered 重试, and the retry route refuses it (409 model_refused): nothing sent again", async () => {
    const s = await scene("aif_retry", "anthropic");
    answerBy(new Set(["anthropic"]));
    await say(s.owner, s.conv, "你好");
    expect(await instance().runOnce()).toBe(true);
    const run = (await api(app, s.owner, "GET", `/api/conversations/${s.conv}/run`)).json.run;
    expect(run).toMatchObject({ status: "failed", error: "model_refused", retryable: false });
    const runId = (await db.query<{ id: string }>("select id from agent_runs where conversation_id = $1 and purpose = 'reply'", [s.conv])).rows[0]!.id;
    expect(await api(app, s.owner, "POST", `/api/conversations/${s.conv}/runs/retry`, { runId })).toEqual({ status: 409, json: { error: "model_refused" } });
    expect(await instance().runOnce()).toBe(false);
    expect(stub.requests).toHaveLength(1);
  });

  /** A GPT reply refused on Anthropic (the owner's pin): its run's id. */
  async function refusedOnAnthropic(name: string) {
    const s = await scene(name, "anthropic");
    answerBy(new Set(["anthropic"]));
    await say(s.owner, s.conv, "你好");
    expect(await instance().runOnce()).toBe(true);
    expect((await runsOf(s.conv)).map((r) => [r.status, r.error])).toEqual([["failed", "model_refused"]]);
    const runId = (await db.query<{ id: string }>("select id from agent_runs where conversation_id = $1 and purpose = 'reply'", [s.conv])).rows[0]!.id;
    return { ...s, runId };
  }
  const pinTo = (s: { owner: Actor; provider: { id: string } }, pin: Protocol) =>
    db.tx((t) => updateProvider(t, s.owner.id, s.provider.id, { models: [entry(GPT, { interface: pin })] }, secret()));
  const shown = async (s: { owner: Actor; conv: string }) => (await api(app, s.owner, "GET", `/api/conversations/${s.conv}/run`)).json.run;

  it("B2: once the owner switches the model's interface to one that serves it, 重试 is offered again and the retry runs through it", async () => {
    const s = await refusedOnAnthropic("aif_switch_if");
    await pinTo(s, "openai_chat");
    expect(await shown(s)).toMatchObject({ status: "failed", error: "model_refused", retryable: true });
    expect((await api(app, s.owner, "POST", `/api/conversations/${s.conv}/runs/retry`, { runId: s.runId })).status).toBe(201);
    expect(await instance().runOnce()).toBe(true);
    expect(paths()).toEqual(["/v1/messages", "/v1/chat/completions"]);
    expect((await runsOf(s.conv)).map((r) => [r.status, r.error])).toEqual([
      ["failed", "model_refused"],
      ["done", null],
    ]);
  });

  it("B2: once the owner switches the Agent to another model, 重试 is offered again and the retry runs on that model", async () => {
    const s = await refusedOnAnthropic("aif_switch_model");
    const config: Config = { ...app.deps.config, siteModels: app.deps.config.siteModels.map((m) => (m.id === "fast" ? { ...m, baseUrl: stub.baseUrl } : m)) };
    expect((await api(app, s.owner, "PATCH", `/api/agents/${s.agent.id}`, { model: { source: "site", id: "fast" } })).status).toBe(200);
    expect(await shown(s)).toMatchObject({ status: "failed", error: "model_refused", retryable: true });
    expect((await api(app, s.owner, "POST", `/api/conversations/${s.conv}/runs/retry`, { runId: s.runId })).status).toBe(201);
    stub.answer(answerCanned);
    expect(await instance(config).runOnce()).toBe(true);
    expect((await runsOf(s.conv)).map((r) => [r.status, r.error])).toEqual([
      ["failed", "model_refused"],
      ["done", null],
    ]);
  });

  it("B2: switched away and back to the refused interface, the route is the refused one again: not offered, 409 model_refused, nothing sent", async () => {
    const s = await refusedOnAnthropic("aif_switch_back");
    await pinTo(s, "openai_chat");
    await pinTo(s, "anthropic");
    expect(await shown(s)).toMatchObject({ status: "failed", error: "model_refused", retryable: false });
    expect(await api(app, s.owner, "POST", `/api/conversations/${s.conv}/runs/retry`, { runId: s.runId })).toEqual({ status: 409, json: { error: "model_refused" } });
    expect(await instance().runOnce()).toBe(false);
    expect(stub.requests).toHaveLength(1);
  });

  it("an Agent save that waits behind an edit removing its model's only declared interface sees the edit: 400, not a save on an unavailable model", async () => {
    const s = await scene("aif_race");
    const { rows } = await db.query<{ models: Array<Record<string, unknown>> }>("select models from providers where id = $1", [s.provider.id]);
    const models = rows[0]!.models.map((m) => ({ ...m, sources: [{ address: stub.baseUrl, kind: "list", declared: ["openai_chat"] }] }));
    await db.query("update providers set models = $2::jsonb where id = $1", [s.provider.id, JSON.stringify(models)]);
    const choice = { source: "provider", providerId: s.provider.id, model: GPT } as const;
    // Before the edit the model is called through OpenAI Chat: a choice.
    await db.tx((t) => assertModelChoice(t, s.owner.id, choice, "none", app.deps.config));
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let editing!: () => void;
    const edited = new Promise<void>((r) => (editing = r));
    let pid = 0;
    const edit = db.tx(async (t) => {
      pid = await backendPid(t);
      await updateProvider(t, s.owner.id, s.provider.id, { interfaces: ["anthropic"] }, secret());
      editing();
      await held;
    });
    await edited;
    const save = db.tx((t) => assertModelChoice(t, s.owner.id, choice, "none", app.deps.config)).then(
      () => "saved",
      (err: { status?: number; code?: string }) => `${err.status} ${err.code}`,
    );
    // (The edit's transaction is let go whatever the assertion finds: a failure here must not leave it open for teardown.)
    try {
      expect(await waitersBehind(db, pid)).toBe(true);
    } finally {
      release();
      await edit;
    }
    expect(await save).toBe("400 invalid_request");
  });

  it("an errand's run refused ends its errand as its model's (errands/engine.ts causeOf)", () => {
    expect(causeOf({ status: "failed", error: "model_refused" })).toBe("model");
    expect(causeOf({ status: "failed", error: "model_refused" }, "opening")).toBe("model");
  });
});
