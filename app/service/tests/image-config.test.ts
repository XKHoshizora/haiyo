import { describe, expect, it } from "vitest";
import { DEFAULT_IMAGES, loadConfig } from "../src/config.ts";
import { fuseMicroUsd, ledgerOn, MIN_WEB_BUILD_PICTURES, notReady, quoteOf } from "../src/images/settings.ts";
import { useApp } from "./helpers/harness.ts";

/**
 * `IMAGES` (pictures in chat, design 2026-12-07 §12): a top-level variable — off by default, with NO price set: the price of one
 * picture and its estimated cost are the operator's to set after measuring real generations, and until they are the tool cannot be
 * offered. `/api/site` says the web build floor only while the switch is on.
 */
const base = { DATABASE_URL: "postgres://x/y", APP_ORIGIN: "http://localhost:5173", AUTH_SECRET: "x".repeat(32), PROVIDER_KEY_SECRET: "p".repeat(32) };
const images = (value: unknown) => loadConfig({ ...base, IMAGES: JSON.stringify(value) }).images;

describe("IMAGES", () => {
  it("unset: off, the owner's model, one size and quality, no price, no cost, no fuse — not ready, no quote", () => {
    const c = loadConfig(base).images;
    expect(c).toEqual(DEFAULT_IMAGES);
    expect(c.enabled).toBe(false);
    expect(c.model).toMatchObject({ id: "gpt-image-2.6-sunburst", model: "gpt-image-2.6-sunburst", vendor: "OpenAI", baseUrl: null, apiKeyEnv: null, safetyIdentifier: false, size: "1024x1024", quality: "low", pointsMicro: null, costMicroUsd: null });
    expect([c.timeoutMs, c.finalWordsMs, c.siteUsdPerDay]).toEqual([100_000, 15_000, null]);
    expect(c.breaker).toEqual({ window: 50, share: 0.2, refusals: 10, refusalsWithinMs: 600_000, openMs: 1_800_000 });
    expect(notReady(c)).toBe("off");
    expect(quoteOf(c)).toBeNull();
    expect(ledgerOn({ images: c })).toBe(false);
    expect(ledgerOn({})).toBe(false);
  });

  it("on without a price refuses to draw, and says which setting is missing; ready only with the price, the cost and a fuse that holds one picture", () => {
    // Where it is called and with which key is configured as a site model's is: the gateway's address and the NAME of its key variable.
    expect(notReady(images({ enabled: true }))).toBe("no_endpoint");
    expect(notReady(images({ enabled: true, model: { baseUrl: "https://gateway.example.test/v1" } }))).toBe("no_endpoint");
    expect(notReady(images({ enabled: true, model: { baseUrl: "https://gateway.example.test/v1", apiKeyEnv: "UPSTREAM_TEST_KEY" } }))).toBe("no_price");
    expect(notReady(images({ enabled: true, model: { baseUrl: "https://gateway.example.test/v1", apiKeyEnv: "UPSTREAM_TEST_KEY", pointsMicro: 6_000_000 } }))).toBe("no_cost");
    expect(notReady(images({ enabled: true, model: { baseUrl: "https://gateway.example.test/v1", apiKeyEnv: "UPSTREAM_TEST_KEY", pointsMicro: 6_000_000, costMicroUsd: 6000 } }))).toBe("no_fuse");
    expect(notReady(images({ enabled: true, model: { baseUrl: "https://gateway.example.test/v1", apiKeyEnv: "UPSTREAM_TEST_KEY", pointsMicro: 6_000_000, costMicroUsd: 6000 }, siteUsdPerDay: 0.001 }))).toBe("fuse_below_one");
    const ready = images({ enabled: true, model: { baseUrl: "https://gateway.example.test/v1", apiKeyEnv: "UPSTREAM_TEST_KEY", pointsMicro: 6_000_000, costMicroUsd: 6000, priceVersion: "2026-12" }, siteUsdPerDay: 5 });
    expect(notReady(ready)).toBeNull();
    expect(quoteOf(ready)).toEqual({ pointsMicro: 6_000_000n, costMicroUsd: 6000n, model: "gpt-image-2.6-sunburst", priceVersion: "2026-12" });
    expect(fuseMicroUsd(ready)).toBe(5_000_000n);
    expect(ledgerOn({ images: ready })).toBe(true);
  });

  it("is strict: an unknown key, a key variable that is no variable name, a plain-http address, a quality or size the model has not stop the start", () => {
    for (const bad of [{ image: true }, { model: { apiKeyEnv: "not a variable" } }, { model: { baseUrl: "http://gateway.example.test/v1" } }, { model: { quality: "ultra" } }, { model: { size: "512x512" } }, { model: { pointsMicro: 0 } }, { breaker: { share: 0 } }]) {
      expect(() => images(bad), JSON.stringify(bad)).toThrow(/IMAGES/);
    }
    // A key pasted where the variable's name goes is never printed back.
    expect(() => images({ model: { apiKeyEnv: "sk-live-SECRETSECRET" } })).toThrow(/IMAGES/);
    try {
      images({ model: { apiKeyEnv: "sk-live-SECRETSECRET" } });
    } catch (err) {
      expect(String(err)).not.toContain("SECRETSECRET");
    }
  });
});

describe("/api/site with the switch on", () => {
  const { app } = useApp({ env: { IMAGES: JSON.stringify({ enabled: true }) } });

  it("says the web build floor", async () => {
    const r = await app.inject({ method: "GET", url: "/api/site" });
    expect(r.json()).toEqual({ mailDelivered: false, termsRequired: true, attachmentsPerMessage: 1, minWebBuild: MIN_WEB_BUILD_PICTURES });
    expect(MIN_WEB_BUILD_PICTURES).toBe(2);
  });
});
