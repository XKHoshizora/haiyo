import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { lookWriterModel } from "../src/agents/look-writer.ts";
import type { Config, SiteModel } from "../src/config.ts";
import { memoryModel } from "../src/memory/call.ts";
import { hostTerms, modelRecipients, vendorTerms } from "../src/recipient-terms.ts";
import { PURPOSES } from "../src/site-recipients.ts";
import { api, group, signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { pick } from "./helpers/catalog.ts";
import { useApp } from "./helpers/harness.ts";

it("every official vendor has one dated terms entry with sources and explicit answers", () => {
  // The production schema parses the whole file at import, including dates and every HTTPS source.
  const { vendors }: { vendors: { vendor: string; hosts: string[] }[] } =
    JSON.parse(readFileSync(new URL("../../shared/official-endpoints.json", import.meta.url), "utf8"));
  expect(Object.keys(vendorTerms).sort()).toEqual(vendors.map((v) => v.vendor).sort());
  for (const { vendor, hosts } of vendors) {
    const seen = new Set<string>();
    for (const region of vendorTerms[vendor]!.regional ?? []) {
      for (const host of region.hosts) {
        expect(hosts).toContain(host);
        expect(seen.has(host)).toBe(false);
        seen.add(host);
      }
    }
  }
});

it("every purpose, country and company the list can say in Chinese has its English and Japanese (app/shared/recipient-words.json, which the privacy page reads)", () => {
  const words: Record<"purposes" | "countries" | "companies", Record<string, { en: string; ja: string }>> =
    JSON.parse(readFileSync(new URL("../../shared/recipient-words.json", import.meta.url), "utf8"));
  const terms = Object.values(vendorTerms).flatMap((v) => [v, ...(v.regional ?? [])]);
  const chinese = (s: string | null): s is string => s !== null && /\p{Script=Han}/u.test(s);
  const spoken = {
    purposes: Object.values(PURPOSES) as string[],
    countries: ["美国", ...terms.map((v) => v.country).filter(chinese)],
    companies: ["苹果", "微软", hostTerms("https://127.0.0.1").company, ...terms.map((v) => v.company).filter(chinese)],
  };
  for (const kind of ["purposes", "countries", "companies"] as const) {
    expect([kind, [...new Set(spoken[kind])].sort()]).toEqual([kind, Object.keys(words[kind]).sort()]);
    for (const [zh, w] of Object.entries(words[kind])) expect([zh, w.en.length > 0 && !chinese(w.en), w.ja.length > 0]).toEqual([zh, true, true]);
  }
});

it("names a relay by its site, a vendor that runs the model itself without its maker, and prints no literal address", () => {
  expect(hostTerms("https://tenant.relay.co.jp").company).toBe("relay.co.jp");
  expect(hostTerms("https://tenant.www.ck").company).toBe("www.ck");
  expect(hostTerms("https://www.canalapi.com/v1")).toMatchObject({ company: "canalapi.com", trainsOnApiContent: "no" });
  expect(hostTerms("https://canalapi.com.relay.co.jp").trainsOnApiContent).toBe("unknown");
  expect(hostTerms("https://us.api.openai.com").company).toBe("OpenAI");
  expect(modelRecipients("https://api.siliconflow.cn/v1", "deepseek-v4-pro")).toHaveLength(1);
  expect(modelRecipients("https://openrouter.ai/api/v1", "deepseek-v4-pro").length).toBe(2);
  for (const host of ["litellm.internal", "llm.my-net.ts.net", "x.svc.cluster.local", "mine.workers.dev"]) expect(hostTerms(`https://${host}`).company).toBe("其他服务商");
  expect(hostTerms("https://api.z.ai.relay.co.uk").company).toBe("relay.co.uk");
  for (const input of ["127.0.0.1", "[::1]", "localhost"]) expect(hostTerms(`https://${input}/v1`).company).not.toContain(input);
});

it("neither job ever falls by itself to a model whose vendor may train on what it is sent", () => {
  const m = { id: "cheap", label: "x", tier: "free", baseUrl: "https://api.deepseek.com", model: "deepseek-v4-pro", inputMicroPerToken: 1, outputMicroPerToken: 1, vision: true } as never as SiteModel;
  const dear = { ...m, id: "dear", baseUrl: "https://api.openai.com/v1", model: "gpt-4.1-mini", inputMicroPerToken: 9 };
  const config = (siteModels: SiteModel[]) => ({ siteModels, memory: { model: null }, look: { model: null } }) as never as Config;
  expect([memoryModel(config([m, dear]))?.id, lookWriterModel(config([m, dear]))?.id]).toEqual(["dear", "dear"]);
  expect([memoryModel(config([m])), lookWriterModel(config([m]))]).toEqual([null, null]);
});

describe("GET /api/site/recipients", () => {
  const { app, db } = useApp({ env: SITE_ENV, agentWorker: false });
  const notice = async () => {
    const r = await app.inject({ method: "GET", url: "/api/site/recipients" });
    expect(r.statusCode).toBe(200);
    expect(r.headers["cache-control"]).toContain("no-store");
    return r.json().recipients;
  };

  it("lists a withdrawn stand-in before a failure, with both jobs and chat", async () => {
    const config = app.deps.config;
    const saved = { siteModels: config.siteModels, siteJobs: config.siteJobs };
    const choice = { ...config.siteModels[1]!, baseUrl: "https://api.openai.com/v1" };
    try {
      config.siteModels = [{ ...choice, standIn: "spare" }, { ...choice, id: "spare", offShelf: true, baseUrl: "https://api.anthropic.com/v1" }];
      config.siteJobs = { memory: choice.id, look: choice.id };
      expect(await notice()).toContainEqual(expect.objectContaining({ company: "Anthropic", purposes: ["聊天和起草设定", "整理记忆和写摘要", "描述外貌"] }));
    } finally {
      Object.assign(config, saved);
    }
  });

  it("reads the running configuration before sign-in, combines purposes and leaves private trials and unused withdrawn models out", async () => {
    const config = app.deps.config;
    const saved = { siteModels: config.siteModels, siteJobs: config.siteJobs };
    const [fast, eye] = config.siteModels;
    try {
      config.siteJobs = { memory: null, look: null };
      config.siteModels = [{ ...fast!, onlyFor: ["operator"] }];
      expect(await notice()).toEqual([]);
      const chat = { ...fast!, baseUrl: "https://api.openai.com/v1" };
      const job = { ...eye!, offShelf: true as const, baseUrl: "https://api.anthropic.com/v1" };
      config.siteModels = [chat, { ...chat, id: "second" }, job, { ...job, id: "gone", baseUrl: "https://api.deepseek.com" }];
      config.siteJobs = { memory: job.id, look: job.id };
      expect(await notice()).toEqual([
        { company: "OpenAI", country: "美国", purposes: ["聊天和起草设定"], trainsOnApiContent: "no", termsUrl: "https://openai.com/policies/services-agreement/" },
        expect.objectContaining({ company: "Anthropic", purposes: ["整理记忆和写摘要", "描述外貌"] }),
      ]);
      const person = await signUp(app, "noticeuser");
      await mustCreateAgent(app, person, { model: { source: "site", id: chat.id } });
      // (A model that costs nothing is as much a person's own choice for memory as a free one.)
      config.siteModels = [{ ...chat, offShelf: true }, { ...job, tier: "none", inputMicroPerToken: 0, outputMicroPerToken: 0 }];
      config.siteJobs = { memory: null, look: null };
      expect(await notice()).toEqual([expect.objectContaining({ company: "OpenAI", purposes: ["聊天和起草设定"] })]);
      await db.query("update accounts set memory_model = $2::jsonb where principal_id = $1", [person.id, JSON.stringify({ source: "site", id: job.id })]);
      expect(await notice()).toContainEqual(expect.objectContaining({ company: "Anthropic", purposes: ["整理记忆和写摘要"] }));
    } finally {
      Object.assign(config, saved);
    }
  });

  it("a model offered to the operator alone is listed once others' words reach it: its Agent is in a group, or it tidies the operator's memory — not while the operator talks to it alone", async () => {
    const config = app.deps.config;
    const saved = { siteModels: config.siteModels, siteJobs: config.siteJobs };
    try {
      const op = await signUp(app, "noticeop");
      const peers = [await signUp(app, "noticepa"), await signUp(app, "noticepb")];
      config.siteJobs = { memory: null, look: null };
      const trial = { ...saved.siteModels[0]!, id: "trial", baseUrl: "https://api.mistral.ai/v1", onlyFor: [op.id] };
      config.siteModels = [trial];
      const agent = await mustCreateAgent(app, op, { model: { source: "site", id: trial.id } });
      expect(await notice()).toEqual([]);
      const g = await group(app, op, "同事", peers);
      expect((await api(app, op, "POST", `/api/conversations/${g}/members`, { principalId: agent.id })).status).toBe(201);
      expect(await notice()).toEqual([expect.objectContaining({ company: "Mistral AI", purposes: [PURPOSES.chat] })]);
      expect((await api(app, op, "DELETE", `/api/conversations/${g}/members/${agent.id}`)).status).toBeLessThan(300);
      expect(await notice()).toEqual([]);
      await db.query("update accounts set memory_model = $2::jsonb where principal_id = $1", [op.id, JSON.stringify({ source: "site", id: trial.id })]);
      expect(await notice()).toEqual([expect.objectContaining({ company: "Mistral AI", purposes: [PURPOSES.memory] })]);
      await db.query("update accounts set memory_model = null where principal_id = $1", [op.id]);
    } finally {
      Object.assign(config, saved);
    }
  });

  it("the mail service is on the list where the site sends mail", async () => {
    const config = app.deps.config;
    const saved = { siteModels: config.siteModels, siteJobs: config.siteJobs, mailMode: config.mailMode };
    try {
      Object.assign(config, { siteModels: [], siteJobs: { memory: null, look: null }, mailMode: "resend" });
      expect(await notice()).toEqual([{ company: "Resend", country: null, purposes: [PURPOSES.mail], trainsOnApiContent: "unknown", termsUrl: null }]);
    } finally {
      Object.assign(config, saved);
    }
  });

  it("names only the registrable relay and the catalogue lab, and discloses each judgement channel", async () => {
    const config = app.deps.config;
    const saved = { siteModels: config.siteModels, siteJobs: config.siteJobs, judge: config.judge };
    try {
      const m = { ...config.siteModels[0]!, baseUrl: "https://tenant.api.relay.co.uk:8443/private", model: "via/gpt-4.1-mini" };
      config.siteModels = [m, { ...m, id: "again", baseUrl: "https://other.relay.co.uk" }];
      config.siteJobs = { memory: null, look: null };
      config.judge = { model: "via/gpt-4.1-mini", channels: [
        { url: "https://api.openai.com/v1", apiKeyEnv: "UPSTREAM_TEST_KEY" },
        { url: "https://private.route.test/ask", apiKeyEnv: "UPSTREAM_TEST_KEY" },
      ], timeoutMs: 5000, dailyLimit: 10 };
      const rows = await notice();
      expect(rows).toEqual([
        { company: "relay.co.uk", purposes: ["聊天和起草设定"], country: null, trainsOnApiContent: "unknown", termsUrl: null },
        expect.objectContaining({ company: "OpenAI", purposes: ["聊天和起草设定", PURPOSES.judge] }),
        expect.objectContaining({ company: "route.test", purposes: [PURPOSES.judge] }),
      ]);
      expect(JSON.stringify(rows)).not.toMatch(/private|tenant|8443|UPSTREAM|gpt-4|api\.openai/);
      config.judge = null;
      config.siteModels = [{ ...m, baseUrl: "https://127.0.0.1:8443/path" }];
      expect(JSON.stringify(await notice())).not.toMatch(/127\.0|8443|path/);
      config.siteModels = [{ ...m, baseUrl: "https://openrouter.ai/api/v1", model: "via/glm-4.7-flash" }];
      expect((await notice()).map((r: { company: string }) => r.company)).toEqual(["OpenRouter", "Z.ai（智谱国际）"]);
    } finally {
      Object.assign(config, saved);
    }
  });

  it("distinguishes regional API conditions and never reports an optional opt-out as selected", async () => {
    const config = app.deps.config;
    const saved = { siteModels: config.siteModels, siteJobs: config.siteJobs };
    try {
      config.siteJobs = { memory: null, look: null };
      const route = (id: string, host: string) => ({ ...saved.siteModels[0]!, id, baseUrl: `https://${host}` });
      config.siteModels = [route("one", "api.moonshot.cn"), route("two", "api.moonshot.ai"), route("three", "api.mistral.ai")];
      expect(await notice()).toEqual([
        expect.objectContaining({ company: "Moonshot AI（月之暗面）", country: "中国", trainsOnApiContent: "yes" }),
        expect.objectContaining({ country: "新加坡", trainsOnApiContent: "yes" }),
        expect.objectContaining({ country: "法国", trainsOnApiContent: "unknown" }),
      ]);
    } finally {
      Object.assign(config, saved);
    }
  });

  it("only includes listening, drawing, search and notifications while the site can send them", async () => {
    const { config } = app.deps;
    const saved = { siteModels: config.siteModels, siteJobs: config.siteJobs, tools: config.tools, images: config.images };
    const engines = { apns: app.deps.apns, webPush: app.deps.webPush, pictures: app.deps.pictures, webEngine: app.deps.webEngine };
    try {
      const hears = pick("takes audio", (e) => e.audioIn === true && e.tools === true);
      config.siteModels = [{ ...config.siteModels[0]!, model: hears.id }];
      config.siteJobs = { memory: null, look: null };
      config.tools = { ...config.tools, enabled: true, web: { ...config.tools.web, enabled: true, engine: "exa_search" } };
      config.images = { ...config.images, enabled: true,
        model: { ...config.images.model, baseUrl: "https://api.openai.com/v1" },
        edit: { ...config.images.edit, engine: "gemini", apiKeyEnv: "UPSTREAM_TEST_KEY" } };
      Object.assign(app.deps, { pictures: { edit: {}, inputQuote: {} }, webEngine: { name: "exa_search" }, apns: { hasKey: () => true } });
      expect(await notice()).toEqual(expect.arrayContaining([
        expect.objectContaining({ company: "example.test", purposes: ["聊天和起草设定", "听录音"] }),
        expect.objectContaining({ company: "OpenAI", purposes: expect.arrayContaining(["画图"]) }),
        expect.objectContaining({ company: "Google", purposes: ["照着图片画图"] }),
        expect.objectContaining({ company: "Exa", purposes: ["联网搜索"], trainsOnApiContent: "yes" }),
        expect.objectContaining({ company: "苹果", purposes: ["发送含消息内容的手机通知"] }),
      ]));
      config.siteModels = [];
      config.tools = { ...config.tools, web: { ...config.tools.web, engine: "deepseek_messages", baseUrl: "https://tenant.query.example.org/v1" } };
      Object.assign(app.deps, { pictures: null, apns: null, webEngine: { name: "deepseek_messages" } });
      expect(await notice()).toEqual([
        expect.objectContaining({ company: "example.org", purposes: ["联网搜索"] }),
        expect.objectContaining({ company: "DeepSeek（深度求索）", purposes: ["联网搜索"] }),
      ]);
      config.tools = { ...config.tools, enabled: false };
      Object.assign(app.deps, { apns: { hasKey: () => false } });
      expect(await notice()).toEqual([]);
      // Whichever browser a person uses, its maker carries what is sent to it, locked. Of Apple a phone's notifications too, which it can read.
      const carried = "转送浏览器通知（内容加密，对方读不到）";
      Object.assign(app.deps, { webPush: {} });
      expect((await notice()).map((r: { company: string }) => r.company)).toEqual(["Google", "Mozilla", "微软", "苹果"]);
      for (const row of await notice()) expect(row).toMatchObject({ country: "美国", purposes: [carried], trainsOnApiContent: "no" });
      Object.assign(app.deps, { apns: { hasKey: () => true } });
      expect((await notice()).filter((r: { company: string }) => r.company === "苹果")).toEqual([
        expect.objectContaining({ purposes: ["发送含消息内容的手机通知", carried], trainsOnApiContent: "unknown" }),
      ]);    } finally {
      Object.assign(config, saved);
      Object.assign(app.deps, engines);
    }
  });
});
