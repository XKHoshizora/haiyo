import { describe, expect, it } from "vitest";
import { imageEditEngineOf } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { editOf, inputQuoteOf, quoteWith, fuseMicroUsd, ledgerOn, MIN_WEB_BUILD_PICTURES, notReady, quoteOf } from "../src/images/settings.ts";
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
    expect(c).toEqual(images({}));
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

describe("IMAGES.edit: the engine that takes pictures (design 2026-12-09)", () => {
  const READY = { enabled: true, model: { baseUrl: "https://gateway.example.test/v1", apiKeyEnv: "UPSTREAM_TEST_KEY", pointsMicro: 6_000_000, costMicroUsd: 6000 }, siteUsdPerDay: 5 };
  const log = () => {
    const lines: Array<Record<string, unknown>> = [];
    return { lines, info: (d: Record<string, unknown>) => void lines.push(d), warn: (d: Record<string, unknown>) => void lines.push(d) };
  };

  it("unset: no engine, no key variable — off; an engine with its key variable: Gemini at its own address and model, OpenAI at its own address with the site's image model", () => {
    expect(loadConfig(base).images.edit).toEqual({ engine: null, baseUrl: null, apiKeyEnv: null, model: null, inputPointsMicro: null, inputCostMicroUsd: null });
    expect(editOf(images(READY))).toBeNull();
    expect(editOf(images({ ...READY, edit: { engine: "gemini" } }))).toBeNull();
    expect(editOf(images({ ...READY, edit: { apiKeyEnv: "PSM_EDIT_KEY" } }))).toBeNull();
    expect(editOf(images({ ...READY, edit: { engine: "gemini", apiKeyEnv: "PSM_EDIT_KEY" } }))).toEqual({ engine: "gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta", apiKeyEnv: "PSM_EDIT_KEY", model: "gemini-nano-banana-3" });
    expect(editOf(images({ ...READY, edit: { engine: "openai", apiKeyEnv: "PSM_EDIT_KEY" } }))).toEqual({ engine: "openai", baseUrl: "https://api.openai.com/v1", apiKeyEnv: "PSM_EDIT_KEY", model: "gpt-image-2.6-sunburst" });
    expect(editOf(images({ ...READY, edit: { engine: "openai", apiKeyEnv: "PSM_EDIT_KEY", baseUrl: "https://elsewhere.example.test/v1", model: "other" } }))).toMatchObject({ baseUrl: "https://elsewhere.example.test/v1", model: "other" });
    // Drawing from words is ready or not by what it always was.
    expect(notReady(images({ ...READY, edit: { engine: "gemini", apiKeyEnv: "PSM_EDIT_KEY" } }))).toBeNull();
  });

  it("what one picture sent costs: unset until the operator sets both amounts — and until then there is no engine for pictures; set, the quote of a drawing made from N pictures is one picture's plus N of them", () => {
    const priced = { engine: "gemini", apiKeyEnv: "PSM_EDIT_KEY", inputPointsMicro: 1_000_000, inputCostMicroUsd: 1000 };
    expect(inputQuoteOf(images({ ...READY, edit: { engine: "gemini", apiKeyEnv: "PSM_EDIT_KEY" } }))).toBeNull();
    expect(inputQuoteOf(images({ ...READY, edit: { ...priced, inputCostMicroUsd: null } }))).toBeNull();
    const c = images({ ...READY, edit: priced });
    expect(inputQuoteOf(c)).toEqual({ pointsMicro: 1_000_000n, costMicroUsd: 1000n });
    const quote = quoteOf(c)!;
    expect(quoteWith(quote, inputQuoteOf(c), 0)).toEqual(quote);
    expect(quoteWith(quote, inputQuoteOf(c), 3)).toEqual({ ...quote, pointsMicro: 9_000_000n, costMicroUsd: 9000n });
    for (const bad of [{ edit: { inputPointsMicro: -1 } }, { edit: { inputCostMicroUsd: 1.5 } }]) expect(() => images(bad), JSON.stringify(bad)).toThrow(/IMAGES/);
    process.env.PSM_EDIT_KEY = "not-a-real-key";
    try {
      const unpriced = log();
      expect(imageEditEngineOf(loadConfig({ ...base, IMAGES: JSON.stringify({ ...READY, edit: { engine: "gemini", apiKeyEnv: "PSM_EDIT_KEY" } }) }), unpriced)).toBeNull();
      expect(unpriced.lines).toMatchObject([{ metric: "images_edit_off", missing: "input_price" }]);
    } finally {
      delete process.env.PSM_EDIT_KEY;
    }
  });

  it("is strict: an engine it does not know, a plain-http address, a key pasted where the variable's name goes", () => {
    for (const bad of [{ edit: { engine: "relay" } }, { edit: { baseUrl: "http://x.example.test/v1" } }, { edit: { apiKeyEnv: "not a variable" } }, { edit: { maxPictures: 4 } }]) {
      expect(() => images(bad), JSON.stringify(bad)).toThrow(/IMAGES/);
    }
  });

  it("a picture engine's apiKeyEnv may not name one of the service's own variables, nor a web search engine's key (外部服务, revision 2 §4): start-up refuses, naming which engine — its value would be sent to the vendor as a key", () => {
    for (const own of ["AUTH_SECRET", "auth_secret", "DATABASE_URL", "PROVIDER_KEY_SECRET", "S3_SECRET_ACCESS_KEY", "RESEND_API_KEY", "ADMIN_AUTH_SECRET"]) {
      expect(() => images({ ...READY, model: { ...READY.model, apiKeyEnv: own } }), own).toThrow(new RegExp(`IMAGES: model names ${own} as its apiKeyEnv, one of the service's own variables`));
      expect(() => images({ ...READY, edit: { engine: "gemini", apiKeyEnv: own } }), own).toThrow(new RegExp(`IMAGES: edit names ${own} as its apiKeyEnv, one of the service's own variables`));
      // Named while drawing is off, too: the name is refused whenever it is written.
      expect(() => images({ model: { apiKeyEnv: own } }), own).toThrow(/IMAGES: model names/);
    }
    expect(() => images({ ...READY, model: { ...READY.model, apiKeyEnv: "WEB_SEARCH_API_KEY" } })).toThrow(/IMAGES: model names WEB_SEARCH_API_KEY, the web search's/);
    expect(() => images({ ...READY, edit: { engine: "openai", apiKeyEnv: "WEB_SEARCH_DEEPSEEK_API_KEY" } })).toThrow(/IMAGES: edit names WEB_SEARCH_DEEPSEEK_API_KEY, the web search's/);
    // A name of its own, set or not, starts: whether a key is there is found when a picture is asked for.
    expect(images({ ...READY, edit: { engine: "gemini", apiKeyEnv: "PSM_EDIT_KEY" } }).edit.apiKeyEnv).toBe("PSM_EDIT_KEY");
    expect(() => images({ ...READY, model: { ...READY.model, apiKeyEnv: "K".repeat(65) } })).toThrow(/IMAGES/);
  });

  it("the engine is built only once its key is there: off without a line when nothing is set, one line naming the variable when the key is missing", () => {
    const config = (edit: unknown) => loadConfig({ ...base, IMAGES: JSON.stringify({ ...READY, edit }) });
    const quiet = log();
    expect(imageEditEngineOf(config({}), quiet)).toBeNull();
    expect(quiet.lines).toEqual([]);
    delete process.env.PSM_EDIT_KEY;
    const missing = log();
    expect(imageEditEngineOf(config({ engine: "gemini", apiKeyEnv: "PSM_EDIT_KEY" }), missing)).toBeNull();
    expect(missing.lines).toMatchObject([{ metric: "images_edit_off", missing: "key", apiKeyEnv: "PSM_EDIT_KEY" }]);
    process.env.PSM_EDIT_KEY = "not-a-real-key";
    try {
      const price = { inputPointsMicro: 1_000_000, inputCostMicroUsd: 1000 };
      expect(imageEditEngineOf(config({ engine: "gemini", apiKeyEnv: "PSM_EDIT_KEY", ...price }), log())?.model).toBe("gemini-nano-banana-3");
      expect(imageEditEngineOf(config({ engine: "openai", apiKeyEnv: "PSM_EDIT_KEY", ...price }), log())?.model).toBe("gpt-image-2.6-sunburst");
      // While the site does not draw at all, there is none either.
      expect(imageEditEngineOf(loadConfig({ ...base, IMAGES: JSON.stringify({ edit: { engine: "gemini", apiKeyEnv: "PSM_EDIT_KEY" } }) }), log())).toBeNull();
    } finally {
      delete process.env.PSM_EDIT_KEY;
    }
  });
});

describe("/api/site with the switch on", () => {
  const { app } = useApp({ env: { IMAGES: JSON.stringify({ enabled: true }) } });

  it("says the web build floor", async () => {
    const r = await app.inject({ method: "GET", url: "/api/site" });
    expect(r.json()).toEqual({ mailDelivered: false, termsRequired: true, attachmentsPerMessage: 10, attachmentMaxBytes: app.deps.config.attachmentMaxBytes, webPushKey: expect.any(String), minWebBuild: MIN_WEB_BUILD_PICTURES });
    expect(MIN_WEB_BUILD_PICTURES).toBe(2);
  });
});
