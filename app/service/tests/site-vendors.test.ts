import { describe, expect, it } from "vitest";
import { pointsOf } from "../src/admin/commands/site.ts";
import type { ProviderProbe } from "../src/providers/probe.ts";
import { ProviderCallError } from "../src/providers/probe.ts";
import type { SiteConnection } from "../src/site-config.ts";
import { clearTrials, connectionTrial, connectTrial, isRefusal, type TrialDeps } from "../src/site-trials.ts";
import { keyVendor, siteVendors, vendorOfHost, vendorsOf } from "../src/site-vendors.ts";

/**
 * The vendors 供应商 offers (src/site-vendors.ts, from app/shared/official-endpoints.json): one interface each, one tile per host — a
 * vendor with regions is one tile per region —; a key goes only to the host the operator sees (the review's ruling 2), its known prefix
 * checked against the vendor of that host (ruling 9); and points from an official price (src/admin/commands/site.ts).
 */

/** A probe that records every address it is asked to list and answers by `answer`. */
function recordingProbe(answer: (baseUrl: string, apiKey: string) => string[] | ProviderCallError) {
  const asked: string[] = [];
  const probe: ProviderProbe = {
    test: async () => {},
    listModels: async (p) => {
      asked.push(p.baseUrl);
      const out = answer(p.baseUrl, p.apiKey);
      if (out instanceof ProviderCallError) throw out;
      return out;
    },
  };
  return { asked, probe };
}
const deps = (probe: ProviderProbe): TrialDeps => ({
  config: { siteModels: [], providerKeySecret: "x".repeat(32), providerDefaultMaxOutputTokens: 4096, reasoningAllowanceTokens: { low: 1, medium: 1, high: 1, xhigh: 1, max: 1 } },
  probe,
  models: { stream: () => (async function* () {})() },
  keys: { siteKey: () => "stored-key-0000000000" },
});

describe("the vendor tiles", () => {
  it("one interface each — Anthropic's own for Anthropic, Gemini's for Google, else the OpenAI-style chat — and one tile per host: a vendor with regions is a tile per region, international first", () => {
    const by = new Map(siteVendors().map((v) => [v.id, v]));
    expect(by.get("openai")).toMatchObject({ vendor: "openai", protocol: "openai_chat", base: "https://api.openai.com/v1", name: "OpenAI" });
    expect(by.get("anthropic")).toMatchObject({ protocol: "anthropic", base: "https://api.anthropic.com/v1", sub: "克劳德" });
    // (Google's two addresses are one host: one tile.)
    expect([...by.values()].filter((v) => v.vendor === "google_gemini").map((v) => v.base)).toEqual(["https://generativelanguage.googleapis.com/v1beta"]);
    expect(siteVendors().filter((v) => v.vendor === "minimax").map((v) => [v.id, v.name, v.base])).toEqual([
      ["minimax_global", "MiniMax 国际", "https://api.minimax.io/v1"],
      ["minimax_cn", "MiniMax 中国", "https://api.minimax.cn/v1"],
    ]);
    expect(siteVendors().filter((v) => v.vendor === "zhipu_zai").map((v) => v.base)).toEqual(["https://api.z.ai/api/paas/v4", "https://open.bigmodel.cn/api/paas/v4"]);
    // (A vendor with only an Anthropic-style interface is called through it.)
    expect(by.get("alibaba_dashscope_intl")!.protocol).toBe("anthropic");
    for (const v of siteVendors()) expect([v.id, v.base.startsWith("https://"), v.base.includes("{"), /^[a-z][a-z0-9_]{0,39}$/.test(v.id)]).toEqual([v.id, true, false, true]);
  });

  it("an address with a placeholder is never offered; a vendor with none left is left out", () => {
    const raw = { vendors: [{ vendor: "x", names: ["X"], regions: [{ region: "global", endpoints: { openai_chat: { base: "https://{Workspace}.x.example/v1", source: "https://x.example/docs" } } }] }] };
    expect(vendorsOf(raw)).toEqual([]);
  });

  it("a key's known prefix names its vendor (a generic one none); an address names its vendor by its host, else 其他地址", () => {
    expect(keyVendor("sk-ant-api03-abc")).toBe("anthropic");
    expect(keyVendor("sk-or-v1-abc")).toBe("openrouter");
    expect(keyVendor("AIzaSyAbc")).toBe("google_gemini");
    expect(keyVendor("sk-proj-abc")).toBeNull();
    expect(vendorOfHost("https://api.anthropic.com/v1")).toBe("anthropic");
    expect(vendorOfHost("https://api.minimax.cn/v1")).toBe("minimax");
    expect(vendorOfHost("https://relay.example.test/v1")).toBe("other");
  });
});

describe("a key goes only to the host the operator sees", () => {
  it("an account without money is said so, not that the vendor cannot be reached", async () => {
    clearTrials();
    const { probe } = recordingProbe(() => new ProviderCallError("provider_unpaid", 402));
    expect(await connectTrial(deps(probe), "op", { vendor: "minimax_global", key: "mm-key-0123456789" })).toEqual({ error: "unpaid" });
  });

  it("a tile's key is read at that tile's one address: refused there, it is said so — no other region is tried", async () => {
    clearTrials();
    const { asked, probe } = recordingProbe(() => new ProviderCallError("provider_rejected"));
    const out = await connectTrial(deps(probe), "op", { vendor: "minimax_global", key: "mm-key-0123456789" });
    expect(out).toEqual({ error: "key_refused" });
    expect(asked.map((a) => new URL(a).host)).toEqual(["api.minimax.io"]);
  });

  it("a connection moved in from an Anthropic address takes a genuine Anthropic key and refuses another vendor's; a stored key on no origin it was entered for is not sent", async () => {
    clearTrials();
    const { asked, probe } = recordingProbe(() => ["claude-x"]);
    const moved: SiteConnection = {
      id: "0b5f3c1e-7a2d-4c1f-9e3b-5d6a7b8c9d0e", vendor: vendorOfHost("https://api.anthropic.com/v1"), name: "api.anthropic.com", protocol: "anthropic", baseUrl: "https://api.anthropic.com/v1",
      keyOrigins: ["https://api.anthropic.com"], slot: "connection:0b5f3c1e-7a2d-4c1f-9e3b-5d6a7b8c9d0e", variable: "CLAUDE_KEY", listing: [], revision: 1, createdAt: new Date(0),
    };
    const fine = await connectionTrial(deps(probe), "op", moved, { key: "sk-ant-api03-genuine-000" });
    expect(isRefusal(fine)).toBe(false);
    expect(await connectionTrial(deps(probe), "op", moved, { key: "AIzaSyNotAnthropic00" })).toEqual({ error: "key_of_other_vendor", vendor: "Google Gemini" });
    asked.length = 0;
    expect(await connectionTrial(deps(probe), "op", { ...moved, keyOrigins: ["https://elsewhere.example"] }, {})).toEqual({ error: "key_needed_again" });
    expect(asked).toEqual([]);
  });
});

describe("points from an official price", () => {
  it("dollars per million tokens × 1000 micro-points per token, rounded UP: a vendor that charges is never 0", () => {
    expect([pointsOf(0.15), pointsOf(0.4), pointsOf(1.6), pointsOf(15), pointsOf(0.0000001)]).toEqual([150, 400, 1600, 15000, 1]);
  });
});
