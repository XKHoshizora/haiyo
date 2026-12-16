import { describe, expect, it } from "vitest";
import { pointsOf } from "../src/admin/commands/site.ts";
import { keyVendor, siteVendors, vendorsOf } from "../src/site-vendors.ts";

/**
 * The vendors 供应商 offers (src/site-vendors.ts, from app/shared/official-endpoints.json): one interface each, every region's official
 * address, the international ones first; a key's known prefix; and points from an official price (src/admin/commands/site.ts).
 */

describe("the vendor tiles", () => {
  it("one interface each — Anthropic's own for Anthropic, Gemini's for Google, else the OpenAI-style chat — and every region's address, international first", () => {
    const by = new Map(siteVendors().map((v) => [v.id, v]));
    expect(by.get("openai")).toMatchObject({ protocol: "openai_chat", bases: ["https://api.openai.com/v1"] });
    expect(by.get("anthropic")).toMatchObject({ protocol: "anthropic", bases: ["https://api.anthropic.com/v1"], sub: "克劳德" });
    expect(by.get("google_gemini")).toMatchObject({ protocol: "gemini", bases: ["https://generativelanguage.googleapis.com/v1beta", "https://generativelanguage.googleapis.com/v1"] });
    expect(by.get("zhipu_zai")!.bases).toEqual(["https://api.z.ai/api/paas/v4", "https://open.bigmodel.cn/api/paas/v4"]);
    expect(by.get("moonshot_kimi")!.bases).toEqual(["https://api.moonshot.ai/v1", "https://api.moonshot.cn/v1"]);
    // (A vendor with only an Anthropic-style interface is called through it.)
    expect(by.get("alibaba_dashscope")!.protocol).toBe("anthropic");
    // Every address is https, none with a placeholder.
    for (const v of siteVendors()) for (const base of v.bases) expect([v.id, base.startsWith("https://"), base.includes("{")]).toEqual([v.id, true, false]);
  });

  it("an address with a placeholder is never offered; a vendor with none left is left out", () => {
    const raw = { vendors: [{ vendor: "x", names: ["X"], regions: [{ region: "global", endpoints: { openai_chat: { base: "https://{Workspace}.x.example/v1", source: "https://x.example/docs" } } }] }] };
    expect(vendorsOf(raw)).toEqual([]);
  });

  it("a key's known prefix names its vendor; a generic one names none", () => {
    expect(keyVendor("sk-ant-api03-abc")).toBe("anthropic");
    expect(keyVendor("sk-or-v1-abc")).toBe("openrouter");
    expect(keyVendor("AIzaSyAbc")).toBe("google_gemini");
    expect(keyVendor("sk-proj-abc")).toBeNull();
  });
});

describe("points from an official price", () => {
  it("dollars per million tokens × 1000 micro-points per token, rounded UP: a vendor that charges is never 0", () => {
    expect([pointsOf(0.15), pointsOf(0.4), pointsOf(1.6), pointsOf(15), pointsOf(0.0000001)]).toEqual([150, 400, 1600, 15000, 1]);
  });
});
