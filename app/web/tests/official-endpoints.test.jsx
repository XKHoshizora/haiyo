// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import OFFICIAL from "../../shared/official-endpoints.json";
import { derivedAddress, rootAddress, suggestedAddresses } from "../src/pages/Providers.jsx";

// The vendor's own address per interface (each one stated on the vendor's documentation page): what the form offers
// when the main address alone would point an interface at a path the vendor does not have.
describe("official addresses", () => {
  it("the owner's case: DeepSeek's Anthropic address as the main one — the OpenAI interfaces get DeepSeek's own base, not …/anthropic/v1", () => {
    const main = "https://api.deepseek.com/anthropic";
    const s = suggestedAddresses(main);
    expect(s.openai_chat).toBe("https://api.deepseek.com/v1");
    expect(s.openai_responses).toBe("https://api.deepseek.com/v1");
    expect(s.anthropic).toBe("https://api.deepseek.com/anthropic/v1");
    // What following the main address would have given for Chat Completions: a path the vendor lacks, and not the suggestion.
    const root = rootAddress(main);
    expect(derivedAddress(root.url, root.asTyped, "openai_chat")).toBe("https://api.deepseek.com/anthropic/v1");
    expect(derivedAddress(root.url, root.asTyped, "anthropic")).toBe(s.anthropic);
  });

  it("the other way round: the OpenAI address as the main one — the Anthropic interface gets its own path", () => {
    expect(suggestedAddresses("https://api.deepseek.com").anthropic).toBe("https://api.deepseek.com/anthropic/v1");
    expect(suggestedAddresses("https://api.moonshot.cn/v1").anthropic).toBe("https://api.moonshot.cn/anthropic/v1");
  });

  it("a region is told apart by its host; an unknown host, or no address, suggests nothing", () => {
    expect(suggestedAddresses("https://api.minimax.io/v1").anthropic).toBe("https://api.minimax.io/anthropic/v1");
    expect(suggestedAddresses("https://api.minimax.cn/v1").anthropic).toBe("https://api.minimax.cn/anthropic/v1");
    expect(suggestedAddresses("https://relay.example.com/v1")).toBeUndefined();
    expect(suggestedAddresses("")).toBeUndefined();
    expect(suggestedAddresses("not an address")).toBeUndefined();
  });

  it("every listed address is https, names its source on the vendor's site, and no plan for coding tools is listed", () => {
    for (const vendor of OFFICIAL.vendors) {
      for (const region of vendor.regions) {
        expect(region.plan).toBeUndefined();
        for (const e of Object.values(region.endpoints)) {
          expect(e.base).toMatch(/^https:\/\//);
          expect(e.source).toMatch(/^https:\/\//);
          expect(e.base).not.toMatch(/coding|\/plan\b/);
        }
      }
    }
  });
});
