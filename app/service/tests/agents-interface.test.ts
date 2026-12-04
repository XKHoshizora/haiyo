import type http from "node:http";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createAgentPort } from "../src/agents/port-impl.ts";
import { createAgentWorker, type AgentWorker } from "../src/agents/runtime/worker.ts";
import { createToolbox } from "../src/agents/tools/index.ts";
import type { Config, Protocol } from "../src/config.ts";
import { causeOf } from "../src/errands/engine.ts";
import { createProvider, updateProvider, type ProviderModel } from "../src/providers/store.ts";
import { api, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { answerCanned, protocolOfPath, protocolStub, type ProtocolStub, type StubRequest } from "./helpers/models.ts";
import { closeAllSockets } from "./helpers/ws.ts";

/**
 * Design 2026-12-04-provider-endpoints §3 and §7, end to end on the real port, worker and gateway against a local stub that answers
 * with the bodies measured on the owner's gateway: a reply goes through the interface its model is routed to, and a refusal of the
 * model on that interface (`model_refused`) ends the reply after one request — never replayed plain, never tried again by itself.
 */

const { app, db } = useApp({ env: SITE_ENV, allowInsecureLocal: true, agentWorker: false });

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
    answerCanned(req, res, kinds[n++] ?? "text");
  });
}
const paths = () => stub.requests.map((r) => r.path);

describe("a reply goes through its model's interface, and a refusal there is final (design §3, §7)", () => {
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
    expect(stub.requests[0]!.raw).toContain('"tool_use"');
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

  it("an errand's run refused ends its errand as its model's (errands/engine.ts causeOf)", () => {
    expect(causeOf({ status: "failed", error: "model_refused" })).toBe("model");
    expect(causeOf({ status: "failed", error: "model_refused" }, "opening")).toBe("model");
  });
});
