import type http from "node:http";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createAgentPort } from "../src/agents/port-impl.ts";
import { assertModelChoice } from "../src/agents/store.ts";
import { createAgentWorker, type AgentWorker } from "../src/agents/runtime/worker.ts";
import { createToolbox } from "../src/agents/tools/index.ts";
import type { Config, Protocol } from "../src/config.ts";
import { causeOf } from "../src/errands/engine.ts";
import { refusedAudio } from "../src/models/audio.ts";
import { providerUpstream } from "../src/models/resolve.ts";
import { othersUseToday } from "../src/metering/others.ts";
import { createProvider, loadProviderForCall, markToolsOff, updateProvider, type ProviderModel } from "../src/providers/store.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { memo, wave } from "./helpers/audio.ts";
import { pick } from "./helpers/catalog.ts";
import { useApp } from "./helpers/harness.ts";
import { backendPid, waitersBehind } from "./helpers/locks.ts";
import { answerCanned, CANNED_ENCRYPTED_REASONING, cannedStream, protocolOfPath, protocolStub, type ProtocolStub, type StubRequest } from "./helpers/models.ts";
import { multipart, MULTIPART } from "./helpers/multipart.ts";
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
async function scene(name: string, pin?: Protocol, model = GPT) {
  const owner = await signUp(app, name);
  const provider = await db.tx((t) =>
    createProvider(t, owner.id, { name: "relay", apiKey: "sk-relay-key-0000WXYZ", main: { url: main(), asTyped: false }, interfaces: ["openai_chat", "anthropic"], models: [entry(model, pin ? { interface: pin } : {})] }, secret()),
  );
  const agent = await mustCreateAgent(app, owner, { model: { source: "provider", providerId: provider.id, model }, persona: "简短地回答。" });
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
function answerBy(refuse: ReadonlySet<Protocol>, kinds: Array<"tool" | "reasoning_tool" | "text"> = []) {
  let n = 0;
  stub.answer((req: StubRequest, res: http.ServerResponse) => {
    const protocol = protocolOfPath(req.path);
    if (protocol !== null && refuse.has(protocol) && n >= kinds.length) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(measuredAnthropic(GPT));
      return;
    }
    const kind = kinds[n++] ?? "text";
    if (protocol && (kind === "tool" || kind === "reasoning_tool")) {
      // The generic gateway fixture supplies a limit, which the real message search refuses. Such
      // a call has no saved input. Exercise the provider switch with a search that actually ran.
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.end(cannedStream(protocol, kind, { toolArgs: [JSON.stringify({ query: "天气" })] }));
    } else answerCanned(req, res, kind);
  });
}
const paths = () => stub.requests.map((r) => r.path);

describe("the interface for a recording in the owner's chat", () => {
  const model = pick("an OpenAI model that listens", (e) => e.lab === "openai" && e.chat && e.audioIn === true).id;

  async function relay(name: string, upstream = model) {
    const { owner, conv, provider, agent } = await scene(name, "openai_chat", upstream);
    const id = provider.id;
    await db.tx((t) => updateProvider(t, owner.id, id, { interfaces: ["openai_chat", "openai_responses"] }, secret()));
    const prove = async () => {
      // Some providers have already answered on both interfaces. Such proof must neither move
      // an owner's choice nor be needed to discover whether a first recording can be heard.
      const tested = await api(app, owner, "POST", `/api/providers/${id}/test`, { protocol: "openai_responses", model: upstream });
      expect(tested.json.ok).toBe(true);
      stub.reset();
    };
    const recording = async (data = wave(1), format: "wav" | "m4a" = "wav") => {
      const upload = await app.inject({
        method: "POST", url: `/api/conversations/${conv}/attachments`,
        headers: { cookie: owner.cookie, "content-type": MULTIPART },
        payload: multipart([{ name: "file", filename: `clip.${format}`, type: format === "wav" ? "audio/wav" : "audio/mp4", data }]),
      });
      const sent = await api(app, owner, "POST", `/api/conversations/${conv}/messages`, { attachmentId: upload.json().id, clientTxn: `clip${++txn}` });
      expect(sent.status).toBe(201);
    };
    const saved = async () => (await api(app, owner, "GET", "/api/providers")).json.providers[0].models[0];
    const routes = async () => (await db.query<{ route: string }>(
      "select route from agent_runs where conversation_id = $1 and purpose = 'reply' order by created_at, id", [conv],
    )).rows.map((r) => r.route.split(" ")[1]);
    return { owner, conv, id, agent, prove, recording, saved, routes };
  }

  it("the first recording and its tool rounds try Responses and the next question returns to Chat", async () => {
    const s = await relay("aif_audio");
    // The search made through Chat must be a Responses call and result on the next turn.
    // After the second search, both pairs must be valid Chat history, with no recording left in it.
    answerBy(new Set(), ["tool", "text", "reasoning_tool", "text", "text"]);
    const worker = instance();
    await say(s.owner, s.conv, "1");
    expect(await worker.runOnce()).toBe(true);
    const data = wave(1);
    await s.recording(data);
    expect(await worker.runOnce()).toBe(true);
    await say(s.owner, s.conv, "2");
    expect(await worker.runOnce()).toBe(true);
    const chat = "/v1/chat/completions";
    expect(paths()).toEqual([chat, chat, "/v1/responses", "/v1/responses", chat]);
    expect(await s.routes()).toEqual(["openai_chat", "openai_responses", "openai_chat"]);
    expect((await runsOf(s.conv)).map((r) => r.status)).toEqual(["done", "done", "done"]);
    const expected = JSON.stringify([{ type: "input_audio", audio_url: `data:audio/wav;base64,${data.toString("base64")}` }]);
    for (const { body } of stub.requests.slice(2, 4)) {
      const parts = body.input.filter((i: { role: string }) => i.role === "user").flatMap((i: { content: unknown[] }) => i.content);
      expect(JSON.stringify(parts.filter((p: { type: string }) => p.type === "input_audio")) === expected).toBe(true);
      expect(body.tools.every((t: { type: string; name?: string }) => t.type === "function" && !!t.name)).toBe(true);
      const calls = body.input.filter((i: { type: string }) => i.type === "function_call");
      const results = body.input.filter((i: { type: string }) => i.type === "function_call_output");
      expect(calls.length).toBeGreaterThan(0);
      expect(results.length).toBe(calls.length);
      expect(results.every((r: { call_id: string }, i: number) => !!r.call_id && r.call_id === calls[i].call_id)).toBe(true);
    }
    // Only the next round of this reply needs the encrypted reasoning. Replaying the tools
    // on Chat in the following reply must leave that Responses-only material behind.
    expect(stub.requests[3]!.raw.includes(CANNED_ENCRYPTED_REASONING)).toBe(true);
    const last = stub.requests.at(-1)!;
    expect(last.raw.includes(CANNED_ENCRYPTED_REASONING)).toBe(false);
    expect(last.raw.includes("input_audio")).toBe(false);
    expect(last.raw.includes("你在收到它的那一轮听过这段录音")).toBe(true);
    expect(last.raw.includes("仅收到文件名")).toBe(false);
    expect(last.body.tools.every((t: { function?: { name: string } }) => !!t.function?.name)).toBe(true);
    const calls = last.body.messages.flatMap((m: { tool_calls?: unknown[] }) => m.tool_calls ?? []);
    const results = last.body.messages.filter((m: { role: string }) => m.role === "tool");
    expect([calls.length, results.length]).toEqual([2, 2]);
    expect(results.every((r: { tool_call_id: string }, i: number) => !!r.tool_call_id && r.tool_call_id === calls[i].id)).toBe(true);
    const saved = await s.saved();
    expect([saved.via, saved.basis, saved.replied]).toEqual(["openai_chat", "owner", ["openai_chat", "openai_responses"]]);
  });

  it("a recording that was forwarded with a note goes to Responses, as one that was sent, and the next question returns to Chat", async () => {
    const s = await relay("aif_fwd");
    const { conversationId: own } = await mustCreateAgent(app, s.owner, { handle: "aif_fwd_other" });
    const upload = await app.inject({
      method: "POST", url: `/api/conversations/${own}/attachments`,
      headers: { cookie: s.owner.cookie, "content-type": MULTIPART },
      payload: multipart([{ name: "file", filename: "clip.wav", type: "audio/wav", data: wave(1) }]),
    });
    const sent = await api(app, s.owner, "POST", `/api/conversations/${own}/messages`, { attachmentId: upload.json().id, clientTxn: `clip${++txn}` });
    expect((await api(app, s.owner, "POST", `/api/conversations/${s.conv}/forwards`, { from: own, seqs: [sent.json.message.seq], note: "听听", clientTxn: `clip${++txn}` })).status).toBe(201);
    answerBy(new Set());
    // (The other Agent may have an answer of its own to give: only this one's requests are looked at.)
    await db.query("update agent_runs set status = 'cancelled' where conversation_id = $1", [own]);
    const worker = instance();
    expect(await worker.runOnce()).toBe(true);
    expect(paths()).toEqual(["/v1/responses"]);
    expect(stub.requests[0]!.raw.includes("audio_url")).toBe(true);
    await say(s.owner, s.conv, "2");
    expect(await worker.runOnce()).toBe(true);
    expect(paths()).toEqual(["/v1/responses", "/v1/chat/completions"]);
  });

  it("in a group a member's recording before a separate mention goes to Responses, and the Agent's next turn returns to Chat", async () => {
    const s = await relay("aif_group");
    const [mia, ned] = [await signUp(app, "aif_group_mia"), await signUp(app, "aif_group_ned")];
    const g = await group(app, s.owner, "录音群", [mia, ned]);
    expect((await api(app, s.owner, "POST", `/api/conversations/${g}/members`, { principalId: s.agent.id })).status).toBe(201);
    const handle = (await db.query<{ handle: string }>("select handle from principals where id = $1", [s.agent.id])).rows[0]!.handle;
    const upload = await app.inject({
      method: "POST", url: `/api/conversations/${g}/attachments`,
      headers: { cookie: mia.cookie, "content-type": MULTIPART },
      payload: multipart([{ name: "file", filename: "clip.wav", type: "audio/wav", data: wave(1) }]),
    });
    expect((await api(app, mia, "POST", `/api/conversations/${g}/messages`, { attachmentId: upload.json().id, clientTxn: `clip${++txn}` })).status).toBe(201);
    await say(mia, g, `@${handle} 听听`);
    answerBy(new Set());
    const worker = instance();
    // Whatever else the group queued for the Agent (a turn that ends without a call) goes first: run until nothing is left.
    expect(await worker.runOnce()).toBe(true);
    while (await worker.runOnce());
    expect(paths()).toEqual(["/v1/responses"]);
    expect(stub.requests[0]!.raw.includes("audio_url")).toBe(true);
    await say(mia, g, `@${handle} 再说说`);
    expect(await worker.runOnce()).toBe(true);
    while (await worker.runOnce());
    expect(paths()).toEqual(["/v1/responses", "/v1/chat/completions"]);
    expect(stub.requests[1]!.raw.includes("input_audio")).toBe(false);
  });

  it("a clip someone else sent counts toward the owner's number for others at its estimate on the owner's own key, not six points", async () => {
    const s = await relay("aif_count");
    const [mia, ned] = [await signUp(app, "aif_count_mia"), await signUp(app, "aif_count_ned")];
    const g = await group(app, s.owner, "录音群", [mia, ned]);
    expect((await api(app, s.owner, "POST", `/api/conversations/${g}/members`, { principalId: s.agent.id })).status).toBe(201);
    const handle = (await db.query<{ handle: string }>("select handle from principals where id = $1", [s.agent.id])).rows[0]!.handle;
    const upload = await app.inject({
      method: "POST", url: `/api/conversations/${g}/attachments`,
      headers: { cookie: mia.cookie, "content-type": MULTIPART },
      payload: multipart([{ name: "file", filename: "clip.wav", type: "audio/wav", data: wave(60) }]),
    });
    expect((await api(app, mia, "POST", `/api/conversations/${g}/messages`, { attachmentId: upload.json().id, text: `@${handle} 听听`, clientTxn: `clip${++txn}` })).status).toBe(201);
    answerBy(new Set());
    const worker = instance();
    expect(await worker.runOnce()).toBe(true);
    while (await worker.runOnce());
    expect(paths()).toEqual(["/v1/responses"]);
    // One minute is 1,200 billed tokens at the vendor's $8 per million: 9.6 points.
    expect(await othersUseToday(db, app.deps.config, s.owner.id, new Date())).toBe(9_600_000n);
  });

  it.each([
    ["refused everywhere: only requests the vendor began are counted, so nothing more than the nominal", "both", 6_000_000n],
    ["Responses refuses the field and Chat hears it: counted at Chat's price", "responses", 38_400_000n],
  ] as const)("a clip someone else sent on the owner's key, %s", async (_what, refuses, counted) => {
    const s = await relay(`aif_cnt_${refuses}`);
    const [mia, ned] = [await signUp(app, `aif_cnt_${refuses}_mia`), await signUp(app, `aif_cnt_${refuses}_ned`)];
    const g = await group(app, s.owner, "录音群", [mia, ned]);
    expect((await api(app, s.owner, "POST", `/api/conversations/${g}/members`, { principalId: s.agent.id })).status).toBe(201);
    const handle = (await db.query<{ handle: string }>("select handle from principals where id = $1", [s.agent.id])).rows[0]!.handle;
    stub.answer((req, res) => {
      const carries = req.raw.includes("input_audio");
      if (refuses === "both" && carries) return res.writeHead(400).end(JSON.stringify({ error: { message: "Audio input is not supported" } }));
      if (refuses === "responses" && protocolOfPath(req.path) === "openai_responses") {
        return res.writeHead(400).end(JSON.stringify({ error: { code: "unknown_parameter", param: "input[1].content[0].audio_url" } }));
      }
      answerCanned(req, res);
    });
    const upload = await app.inject({
      method: "POST", url: `/api/conversations/${g}/attachments`,
      headers: { cookie: mia.cookie, "content-type": MULTIPART },
      payload: multipart([{ name: "file", filename: "clip.wav", type: "audio/wav", data: wave(60) }]),
    });
    expect((await api(app, mia, "POST", `/api/conversations/${g}/messages`, { attachmentId: upload.json().id, text: `@${handle} 听听`, clientTxn: `clip${++txn}` })).status).toBe(201);
    const worker = instance();
    expect(await worker.runOnce()).toBe(true);
    while (await worker.runOnce());
    expect(paths()[0]).toBe("/v1/responses");
    expect(await othersUseToday(db, app.deps.config, s.owner.id, new Date())).toBe(counted);
  });

  it("the first recording on a provider with Responses earns proof there without a test call", async () => {
    const s = await relay("aif_first");
    expect((await s.saved()).replied).toBeUndefined();
    await s.recording();
    expect(await instance().runOnce()).toBe(true);
    expect(paths()).toEqual(["/v1/responses"]);
    expect(stub.requests[0]!.raw.includes("audio_url")).toBe(true);
    expect(await s.routes()).toEqual(["openai_responses"]);
    const saved = await s.saved();
    expect([saved.via, saved.basis, saved.replied]).toEqual(["openai_chat", "owner", ["openai_responses"]]);
  });

  it("an address without Responses gets the recording on Chat and earns proof only for Chat", async () => {
    const s = await relay("aif_unproved");
    await db.tx((t) => updateProvider(t, s.owner.id, s.id, { interfaces: ["openai_chat"] }, secret()));
    await s.recording();
    expect(await instance().runOnce()).toBe(true);
    expect(paths()).toEqual(["/v1/chat/completions"]);
    expect(stub.requests[0]!.raw.includes("input_audio")).toBe(true);
    expect(await s.routes()).toEqual(["openai_chat"]);
    expect((await s.saved()).replied).toEqual(["openai_chat"]);
  });

  it("a kept Chat choice survives a recording and moving the Responses path retires only that path's proof", async () => {
    const s = await relay("aif_path");
    // The earlier edit pinned Chat. A reply on a different interface must leave even the
    // origin of that choice intact, so an unrelated later edit cannot take it for an owner pin.
    await db.query(`update providers set models = jsonb_set(models, '{0,interfaceBy}', '"kept"') where id = $1`, [s.id]);
    const move = (path: string) => db.tx((t) => updateProvider(t, s.owner.id, s.id, {
      overrides: [{ protocol: "openai_responses", baseUrl: `${main()}/${path}/v1` }],
    }, secret()));
    await move("first");
    await s.prove();
    const worker = instance();
    await s.recording();
    expect(await worker.runOnce()).toBe(true);
    const saved = await s.saved();
    expect([saved.via, saved.basis, saved.replied]).toEqual(["openai_chat", "kept", ["openai_responses"]]);
    await move("second");
    expect((await s.saved()).replied).toBeUndefined();
    await s.recording();
    expect(await worker.runOnce()).toBe(true);
    expect(paths()).toEqual(["/first/v1/responses", "/second/v1/responses"]);
    expect(await s.routes()).toEqual(["openai_responses", "openai_responses"]);
    expect((await s.saved()).replied).toEqual(["openai_responses"]);
  });

  it("a recording over the Responses limit stays a file name and the request stays on Chat", async () => {
    const s = await relay("aif_long");
    await s.prove();
    // Chat itself has no duration limit here. Choosing Chat again must never give an omitted
    // recording another chance to travel there. Keep the reason found when weighing the clip.
    await s.recording(wave(1201, 100));
    expect(await instance().runOnce()).toBe(true);
    expect(paths()).toEqual(["/v1/chat/completions"]);
    expect(stub.requests[0]!.raw.includes("input_audio")).toBe(false);
    const record = await db.query("select attachment_coverage from agent_runs where conversation_id = $1 and purpose = 'reply'", [s.conv]);
    expect(record.rows[0].attachment_coverage[0].items[0].reason).toBe("audio_length");
  });

  it.each([
    [404, "missing", "not_found"],
    [405, "method", "method_not_allowed"],
    [400, "endpoint", "unsupported_endpoint"],
    [400, "model", "model_not_supported"],
    [400, "field", "unknown_parameter"],
  ] as const)("a refusal on Responses continues the same reply with sound on Chat and the next recording starts there (case %#)", async (status, kind, code) => {
    const s = await relay(`aif_${kind}`);
    if (kind === "model") await s.prove();
    const worker = instance();
    stub.answer((req, res) => {
      if (stub.requests.length > 1) return answerCanned(req, res);
      const param = kind === "field" ? "input[1].content[0].audio_url" : undefined;
      res.writeHead(status).end(JSON.stringify({ error: { code, param } }));
    });
    await s.recording();
    expect(await worker.runOnce()).toBe(true);
    const chat = "/v1/chat/completions";
    expect(paths()).toEqual(["/v1/responses", chat]);
    expect(stub.requests.map((r) => r.raw.includes("input_audio"))).toEqual([true, true]);
    expect(stub.requests[1]!.raw.includes("audio_url")).toBe(false);
    expect(await runsOf(s.conv)).toEqual([{ status: "done", error: null, retry_of: null }]);
    // Only the reply which answered has usage. No new admission, no default input estimate
    // for the refused call, and no site points for an owner's provider. The ratio and the
    // coverage must describe the request that answered, even when the first one had proof.
    const usage = await db.query(
      `select u.input_tokens::int as input, u.output_tokens::int as output, u.estimated, u.cost_micro::int as cost,
              r.ratio_key like '%:openai_chat:%' as chat, r.attachment_coverage->0->'items'->0->>'state' as clip
         from agent_runs r join usage_records u on u.run_id = r.id where r.conversation_id = $1 and r.purpose = 'reply'`, [s.conv],
    );
    expect(usage.rows).toEqual([{ input: 11, output: 7, estimated: false, cost: 0, chat: true, clip: "shown" }]);
    const saved = await s.saved();
    expect([saved.via, saved.basis, saved.replied, saved.audioIn]).toEqual(["openai_chat", "owner", ["openai_chat"], true]);
    await s.recording();
    expect(await worker.runOnce()).toBe(true);
    expect(paths()).toEqual(["/v1/responses", chat, chat]);
    expect(stub.requests[2]!.raw.includes("input_audio")).toBe(true);
    expect(stub.requests[2]!.raw.includes("你在收到它的那一轮听过这段录音")).toBe(true);
    expect(await s.routes()).toEqual(["openai_chat", "openai_chat"]);
    expect(await worker.runOnce()).toBe(false);
  });

  it("a refusal before a plain reply can return to Chat with its own tools and a new Responses address gets its own chance", async () => {
    const s = await relay("aif_plain");
    await db.tx((t) => markToolsOff(t, s.owner.id, s.id, model, "openai_responses"));
    const worker = instance();
    stub.answer((req, res) => {
      if (stub.requests.length > 1) return answerCanned(req, res);
      res.writeHead(400).end(JSON.stringify({ error: { message: "Unknown parameter: 'input[1].content[0].audio_url'." } }));
    });
    await s.recording();
    expect(await worker.runOnce()).toBe(true);
    expect(paths()).toEqual(["/v1/responses", "/v1/chat/completions"]);
    expect(stub.requests[0]!.body.tools).toBeUndefined();
    expect(stub.requests[1]!.body.tools.length).toBeGreaterThan(0);
    expect(stub.requests[1]!.raw.includes("input_audio")).toBe(true);
    await db.tx((t) => updateProvider(t, s.owner.id, s.id, {
      overrides: [{ protocol: "openai_responses", baseUrl: `${main()}/moved/v1` }],
    }, secret()));
    await s.recording();
    expect(await worker.runOnce()).toBe(true);
    expect(paths()).toEqual(["/v1/responses", "/v1/chat/completions", "/moved/v1/responses"]);
  });

  it("when Responses refuses a voice memo Chat's format limit still leaves the file name and the right reason", async () => {
    const s = await relay("aif_memo");
    const worker = instance();
    stub.answer((req, res) => {
      if (stub.requests.length > 1) return answerCanned(req, res);
      res.writeHead(400).end(JSON.stringify({ error: { code: "unknown_parameter", param: "input[1].content[0].audio_url" } }));
    });
    await s.recording(memo(1), "m4a");
    expect(await worker.runOnce()).toBe(true);
    expect(paths()).toEqual(["/v1/responses", "/v1/chat/completions"]);
    expect(stub.requests.map((r) => r.raw.includes("input_audio"))).toEqual([true, false]);
    expect(stub.requests[1]!.raw.includes("clip.m4a")).toBe(true);
    const record = await db.query("select attachment_coverage from agent_runs where conversation_id = $1 and purpose = 'reply'", [s.conv]);
    expect(record.rows[0].attachment_coverage[0].items[0].reason).toBe("audio_format");
    expect((await s.saved()).audioIn).toBe(true);
  });

  it("when both interfaces refuse audio the same reply finishes on Chat with the file name and the mark goes away", async () => {
    const s = await relay("aif_both");
    const worker = instance();
    stub.answer((req, res) => {
      if (!req.raw.includes("input_audio")) return answerCanned(req, res);
      res.writeHead(400).end(JSON.stringify({ error: { message: "Audio input is not supported" } }));
    });
    await s.recording();
    expect(await worker.runOnce()).toBe(true);
    expect(paths()).toEqual(["/v1/responses", "/v1/chat/completions", "/v1/chat/completions"]);
    expect(stub.requests.map((r) => r.raw.includes("input_audio"))).toEqual([true, true, false]);
    expect((await s.saved()).audioIn).toBeUndefined();
    expect(await runsOf(s.conv)).toEqual([{ status: "done", error: null, retry_of: null }]);
    const record = await db.query("select attachment_coverage from agent_runs where conversation_id = $1 and purpose = 'reply'", [s.conv]);
    expect(record.rows[0].attachment_coverage[0].items[0].reason).toBe("no_audio");
    // Both refused requests carried the bytes. Only the third request produced the
    // reply the next turn sees, so neither refusal is evidence the Agent got the clip.
    await say(s.owner, s.conv, "2");
    expect(await worker.runOnce()).toBe(true);
    const next = stub.requests[3]!;
    expect(next.raw.includes("input_audio")).toBe(false);
    expect(next.raw.includes("本轮仅收到文件名，未收到音频内容")).toBe(true);
    expect(next.raw.includes("你在收到它的那一轮听过这段录音")).toBe(false);
  });

  it("a refusal on Responses leaves the mark and recording on Chat when Chat can take audio", async () => {
    const s = await relay("aif_refused");
    await s.prove();
    refusedAudio({ protocol: "openai_responses", model, baseUrl: stub.baseUrl, upstreamId: providerUpstream(s.id, "openai_responses", stub.baseUrl) });
    expect((await s.saved()).audioIn).toBe(true);
    await s.recording();
    expect(await instance().runOnce()).toBe(true);
    expect(paths()).toEqual(["/v1/chat/completions"]);
    expect(stub.requests[0]!.raw.includes("input_audio")).toBe(true);
  });

  it("the mark and the reply both follow the audio refusal on the interface that would carry the recording", async () => {
    const s = await relay("aif_mark");
    const refuse = (protocol: Protocol) => refusedAudio({ protocol, model, baseUrl: stub.baseUrl, upstreamId: providerUpstream(s.id, protocol, stub.baseUrl) });
    refuse("openai_chat");
    expect((await s.saved()).audioIn).toBe(true);
    refuse("openai_responses");
    expect((await s.saved()).audioIn).toBeUndefined();
    await s.recording();
    expect(await instance().runOnce()).toBe(true);
    expect(paths()).toEqual(["/v1/chat/completions"]);
    expect(stub.requests[0]!.raw.includes("input_audio")).toBe(false);
  });

  it("a different maker's model kept on Responses receives only the file name and has no listening mark", async () => {
    const other = pick("another maker", (e) => e.lab !== "openai" && e.chat && e.audioIn === true).id;
    const s = await relay("aif_other", other);
    await db.tx((t) => updateProvider(t, s.owner.id, s.id, { models: [entry(other, { interface: "openai_responses" })] }, secret()));
    await s.recording();
    expect(await instance().runOnce()).toBe(true);
    expect(paths()).toEqual(["/v1/responses"]);
    expect(stub.requests[0]!.raw.includes("input_audio")).toBe(false);
    expect(stub.requests[0]!.raw.includes("clip.wav")).toBe(true);
    expect((await s.saved()).audioIn).toBeUndefined();
    const record = await db.query("select attachment_coverage from agent_runs where conversation_id = $1 and purpose = 'reply'", [s.conv]);
    expect(record.rows[0].attachment_coverage[0].items[0].reason).toBe("no_audio");
  });

  it("a different maker's listening model on Chat keeps its interface even with a reply on Responses", async () => {
    const s = await relay("aif_maker", pick("another maker", (e) => e.lab !== "openai" && e.chat && e.audioIn === true).id);
    await s.prove();
    await s.recording();
    expect(await instance().runOnce()).toBe(true);
    expect(paths()).toEqual(["/v1/chat/completions"]);
    expect(stub.requests[0]!.raw.includes("input_audio")).toBe(true);
  });
});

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
    const moved = await save({ confirm: ask.json.changes });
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

  it("a fresh reply after replacing the key lets the owner retry a refused turn on that same route", async () => {
    const s = await refusedOnAnthropic("aif_retest");
    const path = `/api/providers/${s.provider.id}`;
    await db.tx((t) => updateProvider(t, s.owner.id, s.provider.id, { apiKey: crypto.randomUUID() }, secret()));
    expect((await shown(s)).retryable).toBe(false);
    answerBy(new Set());
    expect((await api(app, s.owner, "POST", `${path}/test`, { model: GPT, protocol: "anthropic" })).json.ok).toBe(true);
    expect((await shown(s)).retryable).toBe(true);
    expect((await api(app, s.owner, "POST", `/api/conversations/${s.conv}/runs/retry`, { runId: s.runId })).status).toBe(201);
  });

  it("a message refused for its content by a provider that has answered before is offered no 重试 there, read again or not, and is not sent there again", async () => {
    const s = await scene("aif_content", "openai_chat");
    answerBy(new Set());
    await say(s.owner, s.conv, "你好");
    expect(await instance().runOnce()).toBe(true);
    stub.answer((_req, res) => {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Content Exists Risk", type: "invalid_request_error", param: null, code: "invalid_request_error" } }));
    });
    await say(s.owner, s.conv, "供应商不收的这句");
    expect(await instance().runOnce()).toBe(true);
    expect((await runsOf(s.conv)).map((r) => [r.status, r.error])).toEqual([["done", null], ["failed", "content_refused"]]);
    const run = await shown(s);
    expect(run).toMatchObject({ error: "content_refused", retryable: false });
    expect(await api(app, s.owner, "POST", `/api/conversations/${s.conv}/runs/retry`, { runId: run.id })).toEqual({ status: 409, json: { error: "content_refused" } });
    answerBy(new Set());
    await say(s.owner, s.conv, "说点别的");
    expect(await instance().runOnce()).toBe(true);
    expect((await runsOf(s.conv)).at(-1)).toMatchObject({ status: "done" });
    const last = JSON.stringify(stub.requests.at(-1)!.body);
    expect(last).toContain("说点别的");
    expect(last).not.toContain("供应商不收的这句");
  });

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
    // What failed is still said of the model that was asked, not of the one that stands now.
    expect(await shown(s)).toMatchObject({ status: "failed", error: "model_refused", retryable: true, asked: { source: "provider", providerId: s.provider.id, model: GPT } });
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
