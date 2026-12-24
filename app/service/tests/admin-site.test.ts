import { randomUUID } from "node:crypto";
import type http from "node:http";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { siteDay } from "../src/accounts/store.ts";
import { mailModelAlerts, mailSpendAlert } from "../src/admin/alerts.ts";
import { setCeiling } from "../src/admin/ceilings.ts";
import { changeOperator, createOperator } from "../src/admin/operators.ts";
import { mailTime } from "../src/admin/mail.ts";
import { mailPolicy } from "../src/auth/mailer.ts";
import { lookWriterModel } from "../src/agents/look-writer.ts";
import { memoryModel } from "../src/memory/call.ts";
import { resolveModel } from "../src/models/resolve.ts";
import vendored from "../src/providers/model-catalog.json" with { type: "json" };
import providerFile from "../src/providers/provider-catalog.json" with { type: "json" };
import { catalogue, replaceCatalogue } from "../src/providers/catalogue.ts";
import type { SiteModel } from "../src/config.ts";
import { publishSite, readLive } from "../src/site-config.ts";
import { createSiteKeys } from "../src/site-keys.ts";
import { checkNewOffers, offerNotice } from "../src/admin/site-offers.ts";
import { clearTrials, priceOf, trialOf } from "../src/site-trials.ts";
import { api, signUp } from "./helpers/actors.ts";
import { mustCreateAgent } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { holding } from "./helpers/holding.ts";
import { cannedStream, protocolStub, type ProtocolStub, type StubRequest } from "./helpers/models.ts";
import { ADMIN_ENV, clearOperators, enrolledOwner, makePerson, OWNER_EMAIL, setOperatorPassword, type Browser } from "./helpers/operators.ts";

/** The vendored catalogue as one that has read no price yet: the daily update writes the prices of the day into it. */
const catalogFile = (vendored as Array<Record<string, unknown>>).map(({ cost: _cost, costUpTo: _step, costPartial: _part, ...entry }) => entry);

/**
 * 供应商 and 模型与功能 (docs/design/2026-12-16-admin-models-and-services.md, slice 1, with "After review"), end to end through the admin
 * host against a local stand-in vendor (其他地址 at 127.0.0.1, the app built with `allowInsecureLocal`): a vendor connected by its key,
 * its models listed and TRIED, offered to everybody (which mails the owners) or to the
 * operator alone; whom a model is offered to, 免费/付费, the jobs (tried first), 撤回, a key changed (a moved-in one written to every
 * slot that shared it), 搬进后台 and 撤下. No key in a receipt, an audit row or a page's read.
 */

const KEY = "stub-vendor-key-01234ZqXw";
const NEW_KEY = "stub-vendor-key-new-98765";
const REFUSED = "stub-vendor-key-refused-00";
const SHARED = "shared-deploy-key-00000000";
/** What the vendor lists: one with a vision and a price, one with a price only, one the catalogue does not know. */
const LISTED = ["gpt-4.1-mini", "glm-4.7-flash", "mystery-1"];

let stub: ProtocolStub;
async function secondOwner() {
  const email = "second@example.test";
  const op = app.operatorAuth!;
  await op.inTransaction(t => createOperator(t, op, { email, name: "second" }));
  await setOperatorPassword(app, db, email);
}

/** The deployment: one model at the stub, its key in a variable a judgement channel reads too (to be moved in, then given a new key). */
const configured: { siteModels: Array<Record<string, unknown>> } = { siteModels: [] };
const env = { ...ADMIN_ENV, RATE_LIMIT_SCALE: "1000", FREE_DAILY_POINTS: "200", SHARED_DEPLOY_KEY: SHARED, JUDGE: JSON.stringify({ model: "jev-1", channels: [{ url: "https://judge.example.test/v1/ask", apiKeyEnv: "SHARED_DEPLOY_KEY" }] }) };

/** A Chat Completions stream that says `text`. */
const sentence = (text: string): string =>
  [{ role: "assistant", content: "" }, { content: text }].map((delta) => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`).join("") +
  `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } })}\n\ndata: [DONE]\n\n`;

/** A key from a request's headers. */
const keyOf = (req: StubRequest): string => String(req.headers.authorization ?? "").replace(/^Bearer /, "");
/** The stand-in vendor: its list, the detection's plain answer, a sentence, a call of the tool `ok` when tools are offered; a refused key. */
function vendor(req: StubRequest, res: http.ServerResponse): void {
  const json = (status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (keyOf(req) === REFUSED) return json(401, { error: { message: "invalid api key" } });
  if (req.method === "GET" && req.path.startsWith("/v1/models")) return json(200, { data: LISTED.map((id) => ({ id, object: "model" })) });
  if (req.path === "/v1/chat/completions") {
    if (req.body?.stream !== true) return json(200, { choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }] });
    res.writeHead(200, { "content-type": "text/event-stream" });
    const tools = Array.isArray(req.body.tools) && req.body.tools.length > 0;
    const picture = JSON.stringify(req.body.messages ?? []).includes("image_url");
    res.end(tools ? cannedStream("openai_chat", "tool", { toolArgs: ["{}"] }).replaceAll('"search_messages"', '"ok"') : picture ? sentence("红色") : cannedStream("openai_chat", "text"));
    return;
  }
  json(404, { error: "no such endpoint" });
}

beforeAll(async () => {
  stub = await protocolStub();
  stub.answer(vendor);
  configured.siteModels = [
    { id: "deploy/chat", label: "部署的模型", tier: "free", protocol: "openai_chat", baseUrl: stub.baseUrl, apiKeyEnv: "SHARED_DEPLOY_KEY", model: "glm-4.7-flash", inputMicroPerToken: 100, outputMicroPerToken: 400, maxOutputTokens: 2048, contextTokens: 32000, vision: false, pdf: false, reasoning: [], tools: true },
  ];
  // The official prices this test's models have (the vendored catalogue is refreshed with them in production: catalog-reduction.ts).
  const priced: Record<string, { input: number; output: number }> = { "gpt-4.1-mini": { input: 0.4, output: 1.6 }, "glm-4.7-flash": { input: 0.07, output: 0.4 } };
  replaceCatalogue(
    catalogFile.map((e) => (typeof e.id === "string" && priced[e.id] ? { ...e, cost: priced[e.id] } : e)),
    providerFile,
  );
});
afterAll(async () => {
  replaceCatalogue(catalogFile, providerFile);
  await stub?.close();
});
const { app, db } = useApp({ agentWorker: false, allowInsecureLocal: true, env, config: configured as never });
/** The app as the people's helpers reach it: on the user host. */
const people = new Proxy(app, {
  get(target, prop) {
    if (prop !== "inject") return Reflect.get(target, prop);
    return (opts: { headers?: Record<string, string> }) => target.inject({ ...opts, headers: { host: new URL(target.deps.config.appOrigin).host, ...opts.headers } } as never);
  },
});

beforeEach(async () => {
  await clearOperators(db);
  clearTrials();
  stub.reset();
  stub.answer(vendor);
  // (The harness emptied the tables: the running list and the keys are read again, as a restart would.)
  await publishSite(db, app.deps.config);
  await app.deps.siteKeys.reload();
});

const command = (b: Browser, name: string, input: Record<string, unknown>, operationId = randomUUID()) =>
  b.call("POST", `/api/admin/commands/${name}`, { operationId, input, reasonCategory: "other" });
const site = async (b: Browser) => (await b.call("GET", "/api/admin/site")).json;
const trial = (b: Browser, body: Record<string, unknown>) => b.call("POST", "/api/admin/site/trials", body);
const tryIt = (b: Browser, id: string, model: string) => b.call("POST", `/api/admin/site/trials/${id}/models`, { model });

/** A vendor connected at the stub with `KEY`: its trial, `models` tried. */
async function connected(b: Browser, models: string[] = ["gpt-4.1-mini"]) {
  const t = await trial(b, { vendor: "other", key: KEY, address: stub.baseUrl });
  expect(t.json).toMatchObject({ ok: true, trial: { vendor: "other", host: new URL(stub.baseUrl).host } });
  // Each listed model with what the page shows of it: one ordinary reply's points at the official price (none known: null).
  expect(t.json.trial.models.every((m: { offer: { blocked: boolean; line: string } }) => !m.offer.blocked && m.offer.line.includes("请自己确认"))).toBe(true);
  expect(t.json.trial.models.map(({ offer: _offer, ...m }: Record<string, unknown>) => m)).toEqual([
    { name: "gpt-4.1-mini", label: "GPT-4.1 mini", vision: true, replyMicro: String(8000 * 400 + 100 * 1600), tiers: ["free", "paid"] },
    { name: "glm-4.7-flash", label: "GLM-4.7-Flash", vision: false, replyMicro: String(8000 * 70 + 100 * 400), tiers: ["free", "paid"] },
    { name: "mystery-1", label: "mystery-1", vision: false, replyMicro: null, tiers: ["none"] },
  ]);
  for (const model of models) expect((await tryIt(b, t.json.trial.id, model)).json).toMatchObject({ ok: true, tried: { answered: true, tools: true } });
  return t.json.trial.id as string;
}

it.each([
  ["api.siliconflow.cn", "vendor_internal_only"],
])("keeps a live offer at %s but refuses a new one through publishing or restoring", async (host, reason) => {
  const owner = await enrolledOwner(app, db);
  const config = app.deps.config;
  const saved = config.siteModels;
  try {
    const id = "deploy/chat";
    config.siteModels = [{ ...saved[0]!, baseUrl: `https://${host}/v1`, model: "local-name" }];
    expect((await site(owner.b)).models[0].offer.blocked).toBe(true);
    const publish = async (change: object) => command(owner.b, "site.publish", { expected: (await site(owner.b)).version, models: [{ id, ...change }] });
    expect((await publish({ label: "换名" })).status).toBe(200);
    expect((await publish({ audience: "no_new" })).status).toBe(200);
    const version = (await site(owner.b)).version;
    expect((await publish({ audience: "all" })).json.error).toBe(reason);
    expect((await command(owner.b, "site.restore", { expected: version, version: "0" })).json.error).toBe(reason);
    expect((await site(owner.b)).version).toBe(version);
  } finally {
    config.siteModels = saved;
  }
});

describe("connecting a vendor: the key, tried, then offered", () => {
  it("names the columns where words were stored without their lock in the last week, by a count and a time", async () => {
    const { b } = await enrolledOwner(app, db);
    expect((await site(b)).openWords).toEqual([]);
    await db.query("insert into words_found_open (place, rows, last_at) values ('messages.body', 3, now()), ('owner_notes.text', 1, now() - interval '8 days')");
    expect((await site(b)).openWords).toEqual([{ place: "messages.body", rows: 3, lastAt: expect.stringMatching(/^\d{4}-.*Z$/) }]);
  });

  it("explains an opt-out or unknown terms without blocking the offer, including other addresses", () => {
    expect(offerNotice("https://api.mistral.ai/v1", "local")).toMatchObject({ blocked: false, line: expect.stringContaining("关闭") });
    for (const base of ["https://api.minimax.io", "https://other.example.test"]) {
      expect(offerNotice(base, "local")).toEqual({ blocked: false, job: false, line: "没查到这家会不会用这些内容训练模型，给大家用之前请自己确认。" });
    }
    expect(offerNotice("https://api.openai.com", "gpt-4.1-mini")).toBeNull();
    expect(offerNotice("https://other.example.test", "via/deepseek-v4-flash")).toMatchObject({ blocked: false, job: true, line: expect.stringContaining("深度求索") });
    expect(offerNotice("https://api.siliconflow.cn/v1", "local")).toMatchObject({ blocked: true, job: true });
  });

  it("a refused save leaves nothing behind and the same trial can be kept private", async () => {
    const owner = await enrolledOwner(app, db);
    const me = await signUp(people, "noticeop");
    await db.query("update operators set linked_principal_id = $2, link_confirmed_at = now() where id = $1", [owner.operatorId, me.id]);
    const trialId = await connected(owner.b);
    // Only the local stub was called. Give its completed trial the address whose terms are being checked at save.
    const completed = trialOf(trialId, owner.operatorId)!;
    completed.baseUrl = "https://api.siliconflow.cn/v1";
    completed.keyOrigins = [new URL(completed.baseUrl).origin];
    completed.vendor = "siliconflow";
    const save = (audience: string) => command(owner.b, "connection.save", { trialId, expected: null, models: [{ model: "gpt-4.1-mini", tier: "paid", audience }] });
    expect((await save("all")).json).toMatchObject({ error: "vendor_internal_only", message: expect.stringContaining("不允许") });
    expect((await site(owner.b)).connections).toHaveLength(0);
    expect((await save("me")).status).toBe(200);
    expect((await api(people, null, "GET", "/api/site/recipients")).json.recipients.some((r: { company: string }) => r.company === "硅基流动")).toBe(false);
  });

  it("a vendor that may train: offered to everybody and marked where it is chosen, refused for the jobs", async () => {
    const owner = await enrolledOwner(app, db);
    const config = app.deps.config;
    const saved = config.siteModels;
    try {
      config.siteModels = [saved[0]!, { ...saved[0]!, id: "deploy/trains", baseUrl: "https://api.deepseek.com", model: "deepseek-v4-pro" }];
      const publish = async (change: object) => command(owner.b, "site.publish", { expected: (await site(owner.b)).version, ...change });
      for (const audience of ["no_new", "all"]) expect((await publish({ models: [{ id: "deploy/trains", audience }] })).status).toBe(200);
      const person = await signUp(people, "trainsuser");
      const models = (await api(people, person, "GET", "/api/models")).json.siteModels as Array<{ id: string; trains?: boolean }>;
      expect(models.find((m) => m.id === "deploy/trains")?.trains).toBe(true);
      expect(models.find((m) => m.id === "deploy/chat")?.trains).toBeUndefined();
    } finally {
      config.siteModels = saved;
    }
    const before = { list: saved, jobs: { memory: "deploy/chat", look: null } };
    const list = [...saved, { ...saved[0]!, id: "t", baseUrl: "https://api.deepseek.com", model: "deepseek-v4-pro" }];
    expect(() => checkNewOffers(config, before, { list, jobs: before.jobs })).not.toThrow();
    expect(() => checkNewOffers(config, before, { list, jobs: { memory: "t", look: null } })).toThrow("vendor_trains");
  });

  it("another vendor's key is refused before anything is sent (其他地址 too); a key the vendor refuses is said so; the right one lists its models and each is tried with one sentence, its tool and — said to see — a picture", async () => {
    const owner = await enrolledOwner(app, db);
    for (const key of ["sk-ant-api03-abcdefghijk", "AIzaSyAbcdefghijklmnop"]) {
      expect((await trial(owner.b, { vendor: "other", key, address: stub.baseUrl })).json).toMatchObject({ ok: false, error: "key_of_other_vendor" });
    }
    expect(stub.requests).toHaveLength(0);
    expect((await trial(owner.b, { vendor: "other", key: REFUSED, address: stub.baseUrl })).json).toEqual({ ok: false, error: "key_refused" });
    expect((await trial(owner.b, { vendor: "other", key: KEY, address: "http://10.0.0.1/v1" })).json).toMatchObject({ ok: false });
    const id = await connected(owner.b, []);
    stub.reset();
    stub.answer(vendor);
    const tried = await tryIt(owner.b, id, "gpt-4.1-mini");
    expect(tried.json).toMatchObject({ ok: true, tried: { answered: true, tools: true, vision: true } });
    // One sentence with the tool, one picture: both with the key typed, to the address tried, and nothing more.
    expect(stub.requests.map((r) => [r.path, keyOf(r), Array.isArray(r.body?.tools)])).toEqual([
      ["/v1/chat/completions", KEY, true],
      ["/v1/chat/completions", KEY, false],
    ]);
    expect(JSON.stringify(tried.json)).not.toContain(KEY);
    // A model the trial did not list is no model to try; a trial is this operator's alone and lives 10 minutes.
    expect((await tryIt(owner.b, id, "elsewhere-1")).status).toBe(400);
    expect((await tryIt(owner.b, randomUUID(), "gpt-4.1-mini")).json).toEqual({ ok: false, error: "trial_gone" });
  });

  it("only an unpriced model can be offered without points, including through a relay", async () => {
    const owner = await enrolledOwner(app, db);
    const trialId = await connected(owner.b, ["gpt-4.1-mini", "mystery-1"]);
    const save = (model: string) => command(owner.b, "connection.save", { trialId, expected: null, models: [{ model, tier: "none", audience: "all" }] });
    expect(priceOf("openai/gpt-4.1-mini")).toEqual({ input: 0.4, output: 1.6 });
    expect((await save("gpt-4.1-mini")).json.error).toBe("price_known");
    expect((await command(owner.b, "site.publish", { expected: null, models: [{ id: "deploy/chat", tier: "none" }] })).json.error).toBe("price_known");
    expect((await save("mystery-1")).status).toBe(200);
    const model = app.deps.config.siteModels.find((m) => m.model === "mystery-1")!;
    expect(model).toMatchObject({ tier: "none", inputMicroPerToken: 0, outputMicroPerToken: 0 });
    const person = await signUp(people, "zerouser");
    expect((await api(people, person, "GET", "/api/models")).json.siteModels).toContainEqual(expect.objectContaining({ id: model.id, tier: "none" }));
    const page = await site(owner.b);
    expect((await command(owner.b, "site.publish", { expected: page.version, models: [{ id: model.id, tier: "paid" }] })).json.error).toBe("price_unknown");
  });

  it("a model whose vendor asks more for a longer prompt is given a window that ends where its price does, so no reply on it costs more than it is charged for", async () => {
    const owner = await enrolledOwner(app, db);
    const original = catalogue().models;
    const stepped = (costUpTo: number | undefined, contextTokens: number) =>
      replaceCatalogue(original.map((m) => (m.id === "gpt-4.1-mini" ? { ...m, contextTokens, ...(costUpTo === undefined ? {} : { costUpTo }) } : m)), providerFile);
    const windowOf = async (costUpTo: number | undefined, contextTokens: number) => {
      stepped(costUpTo, contextTokens);
      const trialId = await connected(owner.b);
      const saved = await command(owner.b, "connection.save", { trialId, expected: (await site(owner.b)).version, models: [{ model: "gpt-4.1-mini", tier: "free", audience: "all" }] });
      expect(saved.status).toBe(200);
      const model = app.deps.config.siteModels.find((m) => m.id === saved.json.receipt.result.models[0])!;
      // The price is the one the vendor lists for a prompt of that length.
      expect([model.inputMicroPerToken, model.outputMicroPerToken]).toEqual([400, 1600]);
      // A connection to the same address is made once: the next length is tried on a fresh site.
      await db.query("delete from site_versions; delete from site_connections; delete from site_secrets");
      await publishSite(db, app.deps.config);
      return model.contextTokens;
    };
    try {
      // (The step counts the prompt alone: the reply's own limit comes beside it.)
      expect(await windowOf(100_000, 1_000_000)).toBe(100_000 + app.deps.config.providerDefaultMaxOutputTokens);
      // A step past the longest window the site gives, a step past the model's own window, and no step: as before.
      expect(await windowOf(272_000, 1_000_000)).toBe(200_000);
      expect(await windowOf(100_000, 64_000)).toBe(64_000);
      expect(await windowOf(undefined, 1_000_000)).toBe(200_000);
    } finally {
      replaceCatalogue(original, providerFile);
    }
  });

  it("a model connected before its price was known ends its window at the price's step once that is known: on the page, in the picker and in the call", async () => {
    const owner = await enrolledOwner(app, db);
    const original = catalogue().models;
    const known = (over: Record<string, unknown>) =>
      replaceCatalogue(original.map((m) => (m.id === "gpt-4.1-mini" ? { ...m, contextTokens: 1_000_000, ...over } : m)), providerFile);
    const trialId = await connected(owner.b);
    try {
      known({ cost: undefined });
      const saved = await command(owner.b, "connection.save", { trialId, expected: null, models: [{ model: "gpt-4.1-mini", tier: "none", audience: "all" }] });
      expect(saved.status).toBe(200);
      const id = saved.json.receipt.result.models[0] as string;
      const person = await signUp(people, "stepuser");
      const windows = async () => {
        const page = await site(owner.b);
        const picker = (await api(people, person, "GET", "/api/models")).json;
        const call = await resolveModel(db, app.deps.config, { ownerId: person.id, model: { source: "site", id } });
        return [page.models, picker.siteModels].map((list) => list.find((m: { id: string }) => m.id === id).contextTokens).concat(call!.contextTokens);
      };
      expect(await windows()).toEqual([200_000, 200_000, 200_000]);
      known({ cost: { input: 0.4, output: 1.6 }, costUpTo: 100_000 });
      expect((await command(owner.b, "site.publish", { expected: (await site(owner.b)).version, models: [{ id, tier: "free" }] })).status).toBe(200);
      expect(app.deps.config.siteModels.find((m) => m.id === id)).toMatchObject({ tier: "free", inputMicroPerToken: 400, outputMicroPerToken: 1600 });
      const ends = 100_000 + app.deps.config.providerDefaultMaxOutputTokens;
      expect(await windows()).toEqual([ends, ends, ends]);
      // The deployment's own models too: their window is a number somebody typed.
      replaceCatalogue(original.map((m) => (m.id === "glm-4.7-flash" ? { ...m, costUpTo: 20_000 } : m)), providerFile);
      expect((await resolveModel(db, app.deps.config, { ownerId: person.id, model: { source: "site", id: "deploy/chat" } }))!.contextTokens).toBe(20_000 + 2048);
    } finally {
      replaceCatalogue(original, providerFile);
    }
  });

  it("the first read offers nothing, a zero can serve both jobs, and a later positive price waits for a choice", async () => {
    const owner = await enrolledOwner(app, db);
    const trialId = await connected(owner.b);
    const original = catalogue().models;
    const price = (input: number, output: number) => replaceCatalogue(original.map((m) =>
      m.id === "gpt-4.1-mini" ? { ...m, cost: { input, output } } : m), providerFile);
    const save = (tier: string) => command(owner.b, "connection.save", { trialId, expected: null, models: [{ model: "gpt-4.1-mini", tier, audience: "all" }] });
    try {
      replaceCatalogue(catalogFile, providerFile);
      expect((await site(owner.b)).prices.known).toBe(false);
      expect((await save("none")).json.error).toBe("prices_loading");
      price(0, 0);
      expect((await save("paid")).json.error).toBe("price_unknown");
      const saved = await save("none");
      expect(saved.status).toBe(200);
      const id = saved.json.receipt.result.models[0];
      const first = (await site(owner.b)).version;
      const t = await trial(owner.b, { siteModel: id });
      await tryIt(owner.b, t.json.trial.id, "gpt-4.1-mini");
      expect((await command(owner.b, "site.publish", { expected: first, jobs: { look: id, memory: id }, trialId: t.json.trial.id })).status).toBe(200);
      expect([memoryModel(app.deps.config)?.tier, lookWriterModel(app.deps.config)?.tier]).toEqual(["none", "none"]);
      price(0, 1.6);
      const page = await site(owner.b);
      expect(page.models).toContainEqual(expect.objectContaining({ id, tier: "none", replyMicro: "0", officialReplyMicro: "160000" }));
      const change = (tier: string) => command(owner.b, "site.publish", { expected: page.version, models: [{ id, tier }] });
      expect((await change("none")).json.error).toBe("price_known");
      expect((await change("free")).status).toBe(200);
      expect(app.deps.config.siteModels.find((m) => m.id === id)).toMatchObject({ tier: "free", inputMicroPerToken: 0, outputMicroPerToken: 1600 });
      expect((await command(owner.b, "site.restore", { expected: (await site(owner.b)).version, version: first })).json.error).toBe("price_known");
    } finally {
      replaceCatalogue(original, providerFile);
    }
  });

  it("a price the catalogue states unclearly is never taken for none; a priced model changes pots without the catalogue and never falls to zero by it", async () => {
    const owner = await enrolledOwner(app, db);
    const trialId = await connected(owner.b, ["gpt-4.1-mini"]);
    const original = catalogue().models;
    const base = original.find((m) => m.id === "gpt-4.1-mini")!;
    const { cost: _cost, ...bare } = base;
    const others = original.filter((m) => m.id !== "gpt-4.1-mini");
    const save = (tier: string) => command(owner.b, "connection.save", { trialId, expected: null, models: [{ model: "gpt-4.1-mini", tier, audience: "all" }] });
    try {
      for (const twins of [
        [{ ...base, cost: { input: 3, output: 15 } }, { ...base, lab: "zz-lab", cost: { input: 2, output: 10 } }],
        [{ ...base, cost: { input: 3, output: 15 } }, { ...bare, lab: "zz-lab" }],
        [{ ...bare, costPartial: true }],
      ]) {
        replaceCatalogue([...others, ...twins], providerFile);
        for (const tier of ["none", "free", "paid"]) expect([twins.length, tier, (await save(tier)).json.error]).toEqual([twins.length, tier, "price_unclear"]);
      }
      // The deployment's model has a price of its own: 免费 to 付费 with no price in the catalogue at all, and no way to nothing.
      replaceCatalogue(catalogFile, providerFile);
      const before = await site(owner.b);
      expect(before.models.find((m: { id: string }) => m.id === "deploy/chat").tiers).toEqual(["free", "paid"]);
      const change = (tier: string) => command(owner.b, "site.publish", { expected: before.version, models: [{ id: "deploy/chat", tier }] });
      expect((await change("none")).json.error).toBe("price_known");
      expect((await change("paid")).status).toBe(200);
      expect(app.deps.config.siteModels.find((m) => m.id === "deploy/chat")).toMatchObject({ tier: "paid", inputMicroPerToken: 100, outputMicroPerToken: 400 });
    } finally {
      replaceCatalogue(original, providerFile);
    }
  });

  it("offered to everybody: the model is a choice, called at that address with that key, at the vendor's official price", async () => {
    const owner = await enrolledOwner(app, db);
    const id = await connected(owner.b);
    const input = { trialId: id, expected: null, models: [{ model: "gpt-4.1-mini", tier: "paid", audience: "all" }] };
    const saved = await command(owner.b, "connection.save", input);
    expect(saved.status).toBe(200);
    const host = new URL(stub.baseUrl).host;
    // (The deployment's model is at the same host, but a connection's first offer to people is a new recipient all the same.)
    // Its id names the vendor (其他地址: `other`) and the model, never the address: people see ids.
    expect(saved.json.receipt.result).toMatchObject({ models: ["other/gpt-4.1-mini"], recipients: [host] });
    expect(JSON.stringify(saved.json)).not.toContain(KEY);
    const connection = saved.json.receipt.result.connection as string;
    const { rows } = await db.query<{ name: string }>("select name from site_secrets where name = $1", [`connection:${connection}`]);
    expect(rows).toHaveLength(1);
    const model = app.deps.config.siteModels.find((m) => m.id === "other/gpt-4.1-mini")!;
    expect(model).toMatchObject({ protocol: "openai_chat", baseUrl: stub.baseUrl, keySlot: `connection:${connection}`, inputMicroPerToken: 400, outputMicroPerToken: 1600, vision: true, tools: true, tier: "paid" });
    const person = await signUp(people, "siteuser");
    const offered = (await api(people, person, "GET", "/api/models")).json;
    expect(offered.siteModels.map((m: { id: string }) => m.id)).toContain(model.id);
    // Nothing people read names the address.
    expect(JSON.stringify(offered)).not.toContain(new URL(stub.baseUrl).hostname);
    expect((await resolveModel(db, app.deps.config, { model: { source: "site", id: model.id }, ownerId: person.id }))?.call).toMatchObject({ apiKey: KEY, baseUrl: stub.baseUrl, keyOrigins: [new URL(stub.baseUrl).origin] });
    // The audit: the connection by its id and a count; never the key.
    const audit = (await db.query<{ target_ids: string[]; fields: unknown }>("select target_ids, fields from admin_audit where command = 'connection.save' and outcome = 'ok'")).rows;
    expect(audit).toEqual([{ target_ids: [`connection:${connection}`], fields: { models: 1 } }]);
    expect(JSON.stringify((await db.query("select * from admin_audit")).rows)).not.toContain(KEY);
  });

  it("a new recipient is named in one email to each owner, even on replay", async () => {
    const owner = await enrolledOwner(app, db);
    const id = await connected(owner.b, ["gpt-4.1-mini", "mystery-1"]);
    expect((await command(owner.b, "connection.save", { trialId: id, expected: null, models: [{ model: "mystery-1", tier: "free", audience: "all" }] })).json.error).toBe("price_unknown");
    expect((await command(owner.b, "connection.save", { trialId: id, expected: null, models: [{ model: "glm-4.7-flash", tier: "free", audience: "all" }] })).json.error).toBe("model_not_tried");
    const input = { trialId: id, expected: null, models: [{ model: "gpt-4.1-mini", tier: "free", audience: "all" }] };
    await secondOwner();
    const operationId = randomUUID();
    const saved = await command(owner.b, "connection.save", input, operationId);
    expect(saved.status).toBe(200);
    expect(saved.json.receipt.result.recipients).toEqual([new URL(stub.baseUrl).host]);
    expect((await command(owner.b, "connection.save", input, operationId)).json.replayed).toBe(true);
    const mails = (await db.query<{ recipient: string; body: string }>("select recipient, body from mail_outbox where kind = 'operator_action' order by recipient")).rows
      .filter((m) => m.body.includes("也会发给"));
    expect(mails.map((m) => m.recipient)).toEqual([OWNER_EMAIL, "second@example.test"]);
    expect(mails.every((m) => !m.body.includes("6 小时") && [saved.json.receipt.result.connection, "历史版本", "新增"].every((s) => m.body.includes(s)))).toBe(true);
  });

  it("先只给我自己试: only with the operator's own account linked; then a choice for that person alone, without a new recipient notice", async () => {
    const owner = await enrolledOwner(app, db);
    const id = await connected(owner.b);
    const input = { trialId: id, expected: null, models: [{ model: "gpt-4.1-mini", tier: "free", audience: "me" }] };
    expect((await command(owner.b, "connection.save", input)).json.error).toBe("no_linked_account");
    const me = await signUp(people, "siteop");
    await db.query("update operators set linked_principal_id = $2, link_confirmed_at = now() where id = $1", [owner.operatorId, me.id]);
    const saved = await command(owner.b, "connection.save", input);
    expect(saved.status).toBe(200);
    expect(saved.json.receipt.result.recipients).toEqual([]);
    expect(await holding(db, "新增", "select body as words from mail_outbox where kind = 'operator_action'")).toBe(1);
    const other = await signUp(people, "siteother");
    const ids = async (who: typeof me) => (await api(people, who, "GET", "/api/models")).json.siteModels.map((m: { id: string }) => m.id);
    const modelId = saved.json.receipt.result.models[0];
    expect(await ids(me)).toContain(modelId);
    expect(await ids(other)).not.toContain(modelId);
  });
});

describe("a stand-in and a replacement", () => {
  it("publishes, mails a withdrawn processor, guards its audience, restores and undoes without moving an Agent", async () => {
    const owner = await enrolledOwner(app, db);
    const me = await signUp(people, "takeop");
    await db.query("update operators set linked_principal_id = $2, link_confirmed_at = now() where id = $1", [owner.operatorId, me.id]);
    const id = "deploy/chat";
    const agent = await mustCreateAgent(people, me, { model: { source: "site", id } });
    const trialId = await connected(owner.b);
    const saved = await command(owner.b, "connection.save", { trialId, expected: null, models: [{ model: "gpt-4.1-mini", tier: "paid", audience: "me" }] });
    const target = saved.json.receipt.result.models[0] as string;
    const connection = saved.json.receipt.result.connection;
    const publish = async (change: object) => command(owner.b, "site.publish", { expected: (await site(owner.b)).version, ...change });
    expect((await publish({ takeovers: [{ id, standIn: target }] })).json.error).toBe("takeover_invalid");
    expect((await publish({ models: [{ id: target, audience: "no_new" }] })).status).toBe(200);
    const set = await publish({ takeovers: [{ id, standIn: target }] });
    expect(set.status).toBe(200);
    expect(set.json.receipt.result.recipients).toContain(new URL(stub.baseUrl).host);
    expect(await holding(db, "也会发给", "select body as words from mail_outbox where kind = 'operator_notice'")).toBe(1);
    expect((await publish({ models: [{ id: target, audience: "me" }] })).json.error).toBe("takeover_in_use");
    expect((await command(owner.b, "connection.retire", { connection, expected: set.json.receipt.result.version })).json.error).toBe("connection_in_use");
    const replaced = await publish({ takeovers: [{ id, instead: target }] });
    expect(replaced.status).toBe(200);
    expect((await readLive(db))?.body.takeovers?.[id]).toEqual({ instead: target, standIn: target });
    const catalogue = async () => (await api(people, me, "GET", "/api/models")).json;
    expect((await catalogue()).siteModels).toEqual([]);
    expect((await catalogue()).offShelfModels[0].replacedBy).toBeTruthy();
    expect((await publish({ takeovers: [{ id, instead: null }] })).status).toBe(200);
    // The stand-in is in force again; people are not told of it by a name, for its address here (this machine's own) has none
    // (tests/models-route.test.ts has one that is named).
    expect((await catalogue()).siteModels[0]).not.toHaveProperty("standInVendor");
    expect((await readLive(db))?.body.takeovers?.[id]).toEqual({ standIn: target });
    expect((await command(owner.b, "site.restore", { expected: (await site(owner.b)).version, version: replaced.json.receipt.result.version })).status).toBe(200);
    expect(app.deps.config.siteModels[0]?.instead).toBe(target);
    expect((await db.query("select site_model_id from agents where principal_id = $1", [agent.id])).rows[0].site_model_id).toBe(id);
  });

  it("omits an internal-only stand-in even when the original route has the same restriction", async () => {
    const { b } = await enrolledOwner(app, db);
    const config = app.deps.config;
    const saved = config.siteModels;
    try {
      const internal = { ...saved[0]!, baseUrl: "https://api.siliconflow.cn/v1", model: "local-name" };
      config.siteModels = [{ ...internal, id: "a" }, { ...internal, id: "b" }, { ...saved[0]!, id: "c" }];
      const page = await site(b);
      const result = await command(b, "site.publish", { expected: page.version, takeovers: [{ id: "a", standIn: "b" }] });
      expect(result.json.error).toBe("vendor_internal_only");
      expect(page.models[1].offer.blocked).toBe(true);
      expect(page.models[0].candidates.map((c: { id: string }) => c.id)).toEqual(["c"]);
    } finally {
      config.siteModels = saved;
    }
  });

  it("can publish a chain together, undo the last link alone and refuses a cycle", async () => {
    const { b } = await enrolledOwner(app, db);
    const config = app.deps.config;
    const saved = config.siteModels;
    try {
      config.siteModels = ["a", "b", "c"].map(id => ({ ...saved[0]!, id }));
      const publish = async (takeovers: object[]) => command(b, "site.publish", { expected: (await site(b)).version, takeovers });
      expect((await publish([{ id: "a", instead: "b" }, { id: "b", instead: "c" }])).status).toBe(200);
      const called = async () => (await resolveModel(db, config, { ownerId: "", model: { source: "site", id: "a" } }))?.name;
      expect(await called()).toBe("c");
      expect((await publish([{ id: "c", instead: "a" }])).json.error).toBe("takeover_invalid");
      expect((await publish([{ id: "b", instead: null }])).status).toBe(200);
      expect(await called()).toBe("b");
      expect((await readLive(db))?.body.takeovers).toEqual({ a: { instead: "b" } });
    } finally {
      config.siteModels = saved;
    }
  });

  it("opening the admin page preserves the real gateway's rest, even after moving the same route in", async () => {
    const owner = await enrolledOwner(app, db);
    const id = "deploy/chat";
    const config = app.deps.config;
    const model = await resolveModel(db, config, { ownerId: "", model: { source: "site", id } });
    stub.answer((_req, res) => { res.writeHead(401, { "content-type": "application/json" }); res.end("{}"); });
    const run = async () => {
      for await (const event of app.deps.models.stream({ ...model!.call, signal: new AbortController().signal, reasoning: "none", system: "", messages: [{ role: "user", parts: [{ type: "text", text: "好" }] }] })) {
        if (event.type === "finish") return;
      }
    };
    try {
      await expect(run()).rejects.toMatchObject({ code: "provider_rejected" });
      const page = await site(owner.b);
      expect(page.models[0].rest).toMatchObject({ reason: "provider_rejected" });
      expect(Date.parse(page.models[0].rest.until) - Date.parse(page.models[0].rest.since)).toBe(600000);
      expect(page.models[0].rest).not.toHaveProperty("stamp");
      expect((await site(owner.b)).models[0].rest).toEqual(page.models[0].rest);
      expect((await command(owner.b, "connection.moveIn", { route: page.routes[0].token, expected: null })).status).toBe(200);
      expect((await site(owner.b)).models[0].rest).toEqual(page.models[0].rest);
    } finally {
      stub.answer(vendor);
      await run();
    }
  });
});

describe("模型与功能: whom, 免费/付费, the jobs and 撤回", () => {
  it("下架 hides a model from new choices, a stale page is told 别人刚改过 and an unchanged model is refused", async () => {
    const owner = await enrolledOwner(app, db);
    const page = await site(owner.b);
    expect(page).toMatchObject({ version: null, versions: [{ id: "0", at: null, command: null }], linked: false, jobs: { memory: { id: "deploy/chat", pinned: false } } });
    expect(page.models).toEqual([expect.objectContaining({ id: "deploy/chat", from: "deployment", audience: "all", replyMicro: String(8000 * 100 + 100 * 400), usable: true })]);
    const published = await command(owner.b, "site.publish", { expected: null, models: [{ id: "deploy/chat", audience: "no_new", tier: "paid" }] });
    expect(published.status).toBe(200);
    expect(app.deps.config.siteModels[0]).toMatchObject({ offShelf: true, tier: "paid" });
    // The first publication pins every job to what it used (looks: none — no site model sees).
    expect(app.deps.config.siteJobs).toEqual({ memory: "deploy/chat", look: null });
    const person = await signUp(people, "sitenew");
    expect((await api(people, person, "GET", "/api/models")).json.siteModels).toEqual([]);
    expect((await command(owner.b, "site.publish", { expected: null, models: [{ id: "deploy/chat", audience: "all" }] })).json.error).toBe("site_changed");
    const version = (await site(owner.b)).version;
    expect((await command(owner.b, "site.publish", { expected: version, models: [{ id: "deploy/chat", tier: "paid" }] })).json.error).toBe("nothing_changed");
    expect((await command(owner.b, "site.publish", { expected: version, models: [{ id: "deploy/chat", audience: "all" }] })).status).toBe(200);
    expect((await command(owner.b, "site.publish", { expected: (await site(owner.b)).version, models: [{ id: "deploy/chat", label: "改个名字" }] })).status).toBe(200);
  });

  it("a job changes model only once that model answered in a trial (for looks: described a picture); 恢复到这一版 restores models and jobs together, and a model an Agent or a memory choice is on stays, offered to no new people", async () => {
    const owner = await enrolledOwner(app, db);
    const id = await connected(owner.b);
    const saved = await command(owner.b, "connection.save", { trialId: id, expected: null, models: [{ model: "gpt-4.1-mini", tier: "free", audience: "all" }] });
    const added = saved.json.receipt.result.models[0] as string;
    const first = (await site(owner.b)).version;
    let version = first;
    // Every job pinned at the first publication — looks, which had no model, to none: a seeing model offered does not take them.
    expect((await site(owner.b)).jobs).toEqual({ memory: { id: "deploy/chat", pinned: true }, look: { id: null, pinned: true } });
    expect((await command(owner.b, "site.publish", { expected: version, jobs: { memory: added } })).json.error).toBe("model_not_tried");
    const t = await trial(owner.b, { siteModel: added });
    expect((await tryIt(owner.b, t.json.trial.id, "gpt-4.1-mini")).json).toMatchObject({ ok: true, tried: { vision: true } });
    expect((await command(owner.b, "site.publish", { expected: version, jobs: { look: added, memory: added }, trialId: t.json.trial.id })).status).toBe(200);
    expect(app.deps.config.siteJobs).toEqual({ memory: added, look: added });
    expect([memoryModel(app.deps.config)?.id, lookWriterModel(app.deps.config)?.id]).toEqual([added, added]);
    // An Agent on the added model, and somebody's memory choice. The page lists the versions, newest first, then 部署时的设置.
    const person = await signUp(people, "siteagent");
    await mustCreateAgent(people, person, { model: { source: "site", id: added } });
    const chooser = await signUp(people, "sitememory");
    await db.query("update accounts set memory_model = $2::jsonb where principal_id = $1", [chooser.id, JSON.stringify({ source: "site", id: added })]);
    const page = await site(owner.b);
    version = page.version;
    expect(page.versions.map((v: { id: string; command: string | null }) => [v.id, v.command])).toEqual([
      [version, "site.publish"],
      [first, "connection.save"],
      ["0", null],
    ]);
    // Back to the first version: its jobs with it (memory on the deployment's model again, looks on none).
    expect((await command(owner.b, "site.restore", { expected: version, version: first })).status).toBe(200);
    expect([memoryModel(app.deps.config)?.id, lookWriterModel(app.deps.config)]).toEqual(["deploy/chat", null]);
    // Back to 部署时的设置: the added model is not in it, but an Agent and a memory choice are on it — it stays, for no new people.
    version = (await site(owner.b)).version;
    const restored = await command(owner.b, "site.restore", { expected: version, version: "0" });
    expect(restored.json.receipt.result).toMatchObject({ restored: "0", kept: [added] });
    expect(app.deps.config.siteModels.find((m) => m.id === added)).toMatchObject({ offShelf: true });
    expect(app.deps.config.siteJobs).toEqual({ memory: "deploy/chat", look: null });
    // Restoring twice never toggles: the same version again is the same list.
    version = (await site(owner.b)).version;
    expect((await command(owner.b, "site.restore", { expected: version, version: "0" })).status).toBe(200);
    expect(app.deps.config.siteModels.find((m) => m.id === added)).toMatchObject({ offShelf: true });
  });

  it("a job's model is offered to everybody: one offered to the operator alone is refused for a job, and the model of a job cannot be made the operator's alone", async () => {
    const owner = await enrolledOwner(app, db);
    const me = await signUp(people, "sitejobop");
    await db.query("update operators set linked_principal_id = $2, link_confirmed_at = now() where id = $1", [owner.operatorId, me.id]);
    const id = await connected(owner.b);
    const saved = await command(owner.b, "connection.save", { trialId: id, expected: null, models: [{ model: "gpt-4.1-mini", tier: "free", audience: "me" }] });
    const added = saved.json.receipt.result.models[0] as string;
    const t = await trial(owner.b, { siteModel: added });
    await tryIt(owner.b, t.json.trial.id, "gpt-4.1-mini");
    expect((await command(owner.b, "site.publish", { expected: (await site(owner.b)).version, jobs: { memory: added }, trialId: t.json.trial.id })).json.error).toBe("job_model_refused");
    expect((await command(owner.b, "site.publish", { expected: (await site(owner.b)).version, models: [{ id: "deploy/chat", audience: "me" }] })).json.error).toBe("job_model_private");
    // Offered to everybody, somebody's Agent on it: it can no longer be made the operator's alone (only no new people).
    expect((await command(owner.b, "site.publish", { expected: (await site(owner.b)).version, models: [{ id: added, audience: "all" }] })).status).toBe(200);
    const person = await signUp(people, "sitejobother");
    await mustCreateAgent(people, person, { model: { source: "site", id: added } });
    expect((await command(owner.b, "site.publish", { expected: (await site(owner.b)).version, models: [{ id: added, audience: "me" }] })).json.error).toBe("model_used_by_others");
    expect((await command(owner.b, "site.publish", { expected: (await site(owner.b)).version, models: [{ id: added, audience: "no_new" }] })).status).toBe(200);
  });
});

describe("a key changed, a route moved in, a connection taken back", () => {
  it("搬进后台: nothing typed or called, the list the same but for where the key is kept, its key copied into the connection's own slot; its new key, tried first and holding the page's revision, is written there and to every service that read the old one (the judgement channel) — none keeps the dead key", async () => {
    const owner = await enrolledOwner(app, db);
    const before = structuredClone(app.deps.config.siteModels);
    const page = await site(owner.b);
    expect(page.routes).toEqual([{ token: expect.stringMatching(/^[0-9a-f]{16}$/), host: new URL(stub.baseUrl).host, protocol: "openai_chat", models: ["deploy/chat"], keyLast4: null, keySource: "variable" }]);
    expect(JSON.stringify(page)).not.toContain("SHARED_DEPLOY_KEY");
    stub.reset();
    stub.answer(vendor);
    const moved = await command(owner.b, "connection.moveIn", { route: page.routes[0].token, expected: null });
    expect(moved.status).toBe(200);
    expect(stub.requests).toHaveLength(0);
    const connection = moved.json.receipt.result.connection as string;
    const slot = `connection:${connection}`;
    // The same list; only where its key is kept changed (its own copy).
    expect(app.deps.config.siteModels.map(({ keySlot: _slot, ...m }) => m)).toEqual(before.map(({ apiKeyEnv: _variable, ...m }) => m));
    expect(app.deps.config.siteModels[0]!.keySlot).toBe(slot);
    expect((await site(owner.b)).routes).toEqual([]);
    expect([app.deps.siteKeys.siteKeyState(slot).source, app.deps.siteKeys.siteKey(slot)]).toEqual(["table", SHARED]);
    // A new key: tried at the connection's own address — its list, and one of its models asked a sentence — then written.
    expect((await trial(owner.b, { connection, key: REFUSED })).json).toEqual({ ok: false, error: "key_refused" });
    stub.reset();
    stub.answer(vendor);
    const t = await trial(owner.b, { connection, key: NEW_KEY });
    // Its list read with the new key, and its model on the list (the deployment's glm-4.7-flash) asked a sentence with it.
    expect(stub.requests.map((r) => [r.path.split("?")[0], keyOf(r), r.body?.model ?? null])).toEqual([
      ["/v1/models", NEW_KEY, null],
      ["/v1/chat/completions", NEW_KEY, "glm-4.7-flash"],
    ]);
    expect(t.json.ok).toBe(true);
    const changed = await command(owner.b, "connection.key", { connection, trialId: t.json.trial.id, expected: 1 });
    expect(changed.json.receipt.result).toMatchObject({ connection, slots: 2, revision: 2 });
    expect(app.deps.siteKeys.siteKey(slot)).toBe(NEW_KEY);
    expect(app.deps.siteKeys.siteKey("judge:judge.example.test")).toBe(NEW_KEY);
    expect(JSON.stringify(changed.json)).not.toContain(NEW_KEY);
    // A second key change from a page that saw the first revision: refused, nothing overwritten.
    const again = await trial(owner.b, { connection, key: KEY });
    expect((await command(owner.b, "connection.key", { connection, trialId: again.json.trial.id, expected: 1 })).json.error).toBe("site_changed");
    expect(app.deps.siteKeys.siteKey(slot)).toBe(NEW_KEY);
    // Taken back while its model is on the list: refused.
    expect((await command(owner.b, "connection.retire", { connection, expected: (await site(owner.b)).version })).json.error).toBe("connection_in_use");
  });

  it("two routes of the deployment that read one variable, both moved in: a key each — changing one changes neither the other's key nor its revision", async () => {
    const owner = await enrolledOwner(app, db);
    const config = app.deps.config;
    const saved = config.siteModels;
    try {
      // A second route on the same variable: another address.
      const deployed = configured.siteModels as unknown as SiteModel[];
      config.siteModels = [...deployed, { ...deployed[0]!, id: "deploy/second", label: "第二条", baseUrl: `${new URL(stub.baseUrl).origin}/second/v1` }];
      await publishSite(db, config);
      let page = await site(owner.b);
      expect(page.routes).toHaveLength(2);
      for (const route of page.routes) expect((await command(owner.b, "connection.moveIn", { route: route.token, expected: (await site(owner.b)).version })).status).toBe(200);
      page = await site(owner.b);
      const [a, b] = page.connections as Array<{ id: string; host: string; revision: number }>;
      expect([a!.revision, b!.revision]).toEqual([1, 1]);
      expect([app.deps.siteKeys.siteKey(`connection:${a!.id}`), app.deps.siteKeys.siteKey(`connection:${b!.id}`)]).toEqual([SHARED, SHARED]);
      const first = page.connections.find((c: { id: string }) => config.siteModels.find((m) => m.id === "deploy/chat")!.keySlot === `connection:${c.id}`) as { id: string };
      const other = page.connections.find((c: { id: string }) => c.id !== first.id) as { id: string };
      const t = await trial(owner.b, { connection: first.id, key: NEW_KEY });
      expect(t.json.ok).toBe(true);
      expect((await command(owner.b, "connection.key", { connection: first.id, trialId: t.json.trial.id, expected: 1 })).status).toBe(200);
      expect([app.deps.siteKeys.siteKey(`connection:${first.id}`), app.deps.siteKeys.siteKey(`connection:${other.id}`)]).toEqual([NEW_KEY, SHARED]);
      const after = (await site(owner.b)).connections as Array<{ id: string; revision: number }>;
      expect([after.find((c) => c.id === first.id)!.revision, after.find((c) => c.id === other.id)!.revision]).toEqual([2, 1]);
    } finally {
      config.siteModels = saved;
      await publishSite(db, config);
    }
  });

  it("after 搬进后台 nothing reads the deployment's entry: its model and its variable removed, the moved model still answers with the key the site holds", async () => {
    const owner = await enrolledOwner(app, db);
    const page = await site(owner.b);
    expect((await command(owner.b, "connection.moveIn", { route: page.routes[0].token, expected: null })).status).toBe(200);
    // As after a restart with a deployment that names neither the model nor its variable (nor the judgement channel that shared it).
    // (The lookup reads the app's own configuration object, which publishing changes in place: one object here too.)
    const restarted: typeof app.deps.config & { siteKeys?: ReturnType<typeof createSiteKeys> } = { ...app.deps.config, siteModels: [] as SiteModel[], judge: null };
    const keys = createSiteKeys({ db, config: restarted, env: {} });
    await keys.reload();
    restarted.siteKeys = keys;
    await publishSite(db, restarted);
    expect(restarted.siteModels.map((m) => m.id)).toEqual(["deploy/chat"]);
    const person = await signUp(people, "sitemovedout");
    expect((await resolveModel(db, restarted, { model: { source: "site", id: "deploy/chat" }, ownerId: person.id }))?.call).toMatchObject({ apiKey: SHARED, baseUrl: stub.baseUrl });
  });

  it("a connection none of whose models is on the list is taken back: its key deleted, nothing calls it", async () => {
    const owner = await enrolledOwner(app, db);
    const id = await connected(owner.b);
    const saved = await command(owner.b, "connection.save", { trialId: id, expected: null, models: [{ model: "gpt-4.1-mini", tier: "free", audience: "all" }] });
    const connection = saved.json.receipt.result.connection as string;
    // Back to 部署时的设置: the model leaves the list, as nothing of people's is on it.
    expect((await command(owner.b, "site.restore", { expected: (await site(owner.b)).version, version: "0" })).status).toBe(200);
    expect((await command(owner.b, "connection.retire", { connection, expected: (await site(owner.b)).version })).status).toBe(200);
    expect((await db.query("select 1 from site_secrets where name = $1", [`connection:${connection}`])).rowCount).toBe(0);
    expect(app.deps.siteKeys.siteKey(`connection:${connection}`)).toBeNull();
    expect((await readLive(db))!.body.models).toEqual([]);
    expect((await site(owner.b)).versions.at(-1)).toEqual({ id: "0", at: null, command: null });
    expect((await site(owner.b)).connections).toEqual([]);
  });
});

describe("what owners hear after a command", () => {
  const slot = "chat_models:SHARED_DEPLOY_KEY";
  const notices = async () => (await db.query<{ recipient: string; subject: string; body: string; kind: string }>(
    "select recipient, subject, body, kind from mail_outbox where kind in ('operator_action', 'site_alert', 'operator_notice') order by id",
  )).rows.filter((m) => m.kind !== "operator_notice" || m.body.includes("也会发给"));

  it("three replies with a key refused by the local vendor produce one alert on the next minute sweep", async () => {
    const { b } = await enrolledOwner(app, db);
    const person = await signUp(people, "alertsender");
    const id = "deploy/chat";
    const agent = await mustCreateAgent(people, person, { model: { source: "site", id } });
    expect((await command(b, "secret.set", { slot, value: REFUSED })).status).toBe(200);
    for (let n = 1; n <= 3; n++) {
      const sent = await api(people, person, "POST", `/api/conversations/${agent.conversationId}/messages`, { text: "test-marker", clientTxn: randomUUID() });
      expect(sent.status).toBe(201);
      expect(await app.agentWorker.runOnce()).toBe(true);
    }
    expect((await db.query("select 1 from agent_runs where status = 'failed' and source = 'site' and model = $1 and error = 'provider_rejected'", [id])).rowCount).toBe(3);
    await app.staleRunSweep.run();
    await app.staleRunSweep.run();
    const rows = (await notices()).filter(r => r.kind === "site_alert");
    expect(rows.length).toBe(1);
    expect(rows[0]!.body.includes(id)).toBe(true);
    expect([REFUSED, "test-marker", "部署的模型"].some(word => rows[0]!.body.includes(word))).toBe(false);
  });

  it("every owner including the actor hears each change once, without anyone's words or any part of a key", async () => {
    const { b, operatorId } = await enrolledOwner(app, db);
    const me = await makePerson(db, "owner_handle_marker");
    const { id: principalId } = await makePerson(db, "handle_marker");
    await db.query("update operators set name = 'name-marker', linked_principal_id = $2, link_confirmed_at = now() where id = $1", [operatorId, me.id]);
    await secondOwner();
    const off = await app.operatorAuth!.inTransaction(t => createOperator(t, app.operatorAuth!, { email: "off@example.test", name: "off" }));
    await setOperatorPassword(app, db, "off@example.test");
    await db.tx(t => changeOperator(t, off, { disabled: true }, operatorId));
    await setCeiling(db, "owner", 1000_000_000n);
    const secret = "secret-marker-wQ7Z";
    const changedKey = "replacement-marker-Q8rT";
    const post = (name: string, input: object, operationId = randomUUID()) =>
      b.call("POST", `/api/admin/commands/${name}`, { operationId, input, reasonCategory: "compensation", caseRef: "note-marker" });
    let count = 0;
    async function change(name: string, input: object, words: string[]) {
      const op = randomUUID();
      const answer = await post(name, input, op);
      expect(answer.status, name).toBe(200);
      const { result, auditId, at } = answer.json.receipt;
      // Read before the replay, so a notice written only by a replay cannot pass; then the replay must add nothing.
      const rows = await notices();
      count += 2;
      expect(rows.length, name).toBe(count);
      expect((await post(name, input, op)).json.replayed).toBe(true);
      expect((await notices()).length, name).toBe(count);
      const pair = rows.slice(-2);
      expect(pair.map(r => r.recipient).sort()).toEqual([OWNER_EMAIL, "second@example.test"]);
      for (const r of pair) {
        expect(r.kind).toBe("operator_action");
        for (const word of [...words, OWNER_EMAIL, `时间：${mailTime(new Date(at), app.deps.config.siteTimezone)}`, `操作编号：${auditId}`, "operator:recover"]) expect(r.body.includes(word), name).toBe(true);
      }
      return result;
    }

    await change("secret.set", { slot, value: secret }, [slot, "更换"]);
    await change("secret.clear", { slot }, [slot, "清除"]);
    expect((await post("secret.clear", { slot })).status).toBe(200);
    expect((await post("secret.set", { slot, value: "short" })).status).toBe(400);
    expect((await post("invite.create", {})).status).toBe(200);
    expect((await notices()).length).toBe(count);

    const grant = await change("account.grant", { principalId, points: "30" }, ["+30 点", "补偿问题"]);
    const take = await change("account.takeBack", { principalId, points: "7" }, ["-7 点", "补偿问题"]);
    await change("account.reverse", { principalId, entryId: grant.ledgerId }, ["-23 点", "补偿问题"]);
    await change("account.reverse", { principalId, entryId: take.ledgerId }, ["+7 点", "补偿问题"]);
    const config = app.deps.config;
    const day = siteDay(new Date(), config.siteTimezone);
    const number = { name: "freeDaily", day, expected: null };
    const set = await change("siteNumber.set", { ...number, value: 300_000_000 }, ["每人每天的免费点数", "200 → 300"]);
    expect((await notices()).at(-1)!.body.includes(set.from)).toBe(true);
    expect((await post("siteNumber.set", { ...number, expected: set.entry, value: 300_000_000 })).status).toBe(200);
    await change("siteNumber.clear", { ...number, expected: set.entry, action: "withdraw" }, ["原定改成 300", "已撤回", "仍是 200"]);
    expect((await post("siteNumber.set", { ...number, value: 200_000_000 })).status).toBe(200);

    const trialId = await connected(b);
    const saved = await change("connection.save", { trialId, expected: null, models: [{ model: "gpt-4.1-mini", tier: "free", audience: "all" }] },
      ["other", "新增", "也会发给", "历史版本"]);
    const connection = saved.connection;
    const another = await trial(b, { connection });
    const id = another.json.trial.id;
    expect((await tryIt(b, id, "mystery-1")).json.ok).toBe(true);
    expect((await post("connection.save", { trialId: id, expected: saved.version, models: [{ model: "mystery-1", tier: "none", audience: "me" }] })).status).toBe(200);
    const key = await trial(b, { connection, key: changedKey });
    await change("connection.key", { connection, expected: 1, trialId: key.json.trial.id }, ["other", "更换"]);
    const version = async () => (await site(b)).version;
    expect((await post("site.restore", { expected: await version(), version: "0" })).status).toBe(200);
    await change("connection.retire", { connection, expected: await version() }, ["other", "清除"]);
    await change("connection.moveIn", { route: (await site(b)).routes[0].token, expected: await version() }, ["other", "新增"]);
    expect((await post("site.publish", { expected: await version(), models: [{ id: "deploy/chat", label: "label-marker" }] })).status).toBe(200);
    expect((await notices()).length).toBe(count);

    const now = new Date();
    await db.query(`insert into agent_runs (purpose, owner_id, status, source, model, charge_to, error, finished_at)
      select 'draft', $1, 'failed', 'site', 'deploy/chat', 'balance', 'provider_rejected', $2 from generate_series(1, 3)`, [principalId, now]);
    await db.query(`insert into usage_records (owner_id, purpose, source, model, cost_micro, free_micro, outcome, created_at)
      values ($1, 'reply', 'site', 'deploy/chat', 1000000000, 1000000000, 'done', $2)`, [principalId, now]);
    expect(await mailModelAlerts(db, config, mailPolicy(config), now)).toBe(2);
    expect(await mailSpendAlert(db, { ...config, siteModelsWarnUsdPerDay: 1 }, mailPolicy(config), now)).toBe(2);
    const forbidden = [secret, secret.slice(-4), changedKey, changedKey.slice(-4), KEY, KEY.slice(-4), "handle_marker", "label-marker", "name-marker", "note-marker"];
    for (const row of await notices()) {
      expect(forbidden.some(word => row.subject.includes(word) || row.body.includes(word))).toBe(false);
    }
  });

  it("moving in and retiring a connection without a key changes no key and sends no mail", async () => {
    const { b } = await enrolledOwner(app, db);
    const route = (await site(b)).routes[0].token;
    const key = vi.spyOn(app.deps.siteKeys, "siteKey").mockReturnValue(null);
    try {
      const move = await command(b, "connection.moveIn", { route, expected: null });
      const { keyStored, connection, version } = move.json.receipt.result;
      expect(keyStored).toBe(false);
      const restore = await command(b, "site.restore", { expected: version, version: "0" });
      const retire = await command(b, "connection.retire", { connection, expected: restore.json.receipt.result.version });
      expect(retire.json.receipt.result.keyRemoved).toBe(false);
      expect((await notices()).length).toBe(0);
    } finally {
      key.mockRestore();
    }
  });

  it("a mail insert that aborts the savepoint still leaves the key, audit and replayable receipt committed", async () => {
    const { b } = await enrolledOwner(app, db);
    const operationId = randomUUID();
    const save = () => command(b, "secret.set", { slot, value: KEY }, operationId);
    await db.query("alter table mail_outbox add constraint reject_action check (kind <> 'operator_action')");
    const warning = vi.spyOn(app.log, "warn");
    try {
      expect((await save()).status).toBe(200);
      expect(warning).toHaveBeenCalledWith({ metric: "owner_notice_failed", command: "secret.set" }, expect.any(String));
    } finally {
      warning.mockRestore();
      await db.query("alter table mail_outbox drop constraint reject_action");
    }
    expect((await save()).json.replayed).toBe(true);
    expect((await db.query("select 1 from site_secrets s join admin_audit a on s.audit_id = a.id where a.operation_id = $1 and a.outcome = 'ok'", [operationId])).rowCount).toBe(1);
    expect((await notices()).length).toBe(0);
  });
});

describe("who may", () => {
  it("another role reads and tries nothing", async () => {
    const owner = await enrolledOwner(app, db);
    await db.query("update operators set role = 'support' where id = $1", [owner.operatorId]);
    expect((await owner.b.call("GET", "/api/admin/site")).status).toBe(403);
    expect((await trial(owner.b, { vendor: "other", key: KEY, address: stub.baseUrl })).status).toBe(403);
    expect(stub.requests).toHaveLength(0);
    void makePerson;
  });
});
