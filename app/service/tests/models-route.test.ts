import { describe, expect, it } from "vitest";
import { buildApp } from "../src/app.ts";
import { api, signUp } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { mediaIn, pick } from "./helpers/catalog.ts";
import { NO_ANSWER_FLOOR, useApp } from "./helpers/harness.ts";

/**
 * `GET /api/models` (README "Calling a model"): what a client's model picker reads — the site models in configuration
 * order, with what an owner chooses by, and the defaults a provider model gets. Never where a site model is called, by
 * what name, with which key, or at what price. Rate limits at scale 1: 120 a minute per principal.
 */

const { app, db } = useApp({ env: { ...SITE_ENV, RATE_LIMIT_SCALE: "1" } });

describe("GET /api/models", () => {
  it("lists the site models in configuration order, and the provider defaults — never upstream, model name, key or price", async () => {
    const owner = await signUp(app, "picker");
    const res = await app.inject({ method: "GET", url: "/api/models", headers: { cookie: owner.cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      siteModels: [
        { id: "fast", label: "Fast", vendor: "example.test", tier: "free", vision: false, pdf: false, reasoning: [], contextTokens: 100000, tools: true, othersCeiling: { none: expect.any(String) } },
        {
          id: "thinker",
          label: "Thinker",
          vendor: "example.test",
          tier: "paid",
          vision: true,
          pdf: true,
          reasoning: ["none", "low", "medium"],
          contextTokens: 200000,
          tools: true,
          // About the most one reply to somebody else can cost at each level it can run at (shown under the two levels for others).
          othersCeiling: { none: expect.any(String), low: expect.any(String), medium: expect.any(String) },
        },
      ],
      // (None taken off the shelf: tests/admin-site-models.test.ts has one listed here apart.)
      offShelfModels: [],
      othersOwnKeyPoints: "6",
      providerDefaults: { contextTokens: 131000, maxOutputTokens: 2048 },
      proactiveAvailable: false,
      memoryCatchUp: { days: 30, lines: 200 },
    });
    const serialised = `${JSON.stringify(res.headers)}${res.body}`;
    for (const secret of ["api.example.test", "fast-1", "think-1", "UPSTREAM_TEST_KEY", SITE_ENV.UPSTREAM_TEST_KEY, "MicroPerToken", "maxOutputTokens\":4096", "baseUrl", "apiKeyEnv", "protocol"]) {
      expect([secret, serialised.includes(secret)]).toEqual([secret, false]);
    }
  });

  it("with no site model configured, siteModels is empty", async () => {
    const bare = await buildApp({ config: { ...app.deps.config, siteModels: [] }, db }, { agentWorker: false, answerFloor: NO_ANSWER_FLOOR, staleRunSweep: false });
    try {
      const owner = await signUp(bare, "nomodels");
      expect(await api(bare, owner, "GET", "/api/models")).toEqual({
        status: 200,
        json: { siteModels: [], offShelfModels: [], othersOwnKeyPoints: "6", providerDefaults: { contextTokens: 131000, maxOutputTokens: 2048 }, proactiveAvailable: false, memoryCatchUp: { days: 30, lines: 200 } },
      });
    } finally {
      await bare.close();
    }
  });

  it("a site model the catalogue knows — by the name it is called by, else by its id, exactly — carries what it takes and answers with, only as true; never the catalogue's word on tools; one it does not know carries none", async () => {
    const [fast, thinker] = app.deps.config.siteModels;
    const hears = pick("takes audio and uses tools", (e) => e.audioIn === true && e.tools === true);
    const films = pick("answers with video", (e) => e.videoOut === true);
    const paints = pick("answers with images", (e) => e.imageOut === true);
    const siteModels = [
      { ...fast!, id: "omni", model: hears.id },
      { ...fast!, id: hears.id, model: "unknown-upstream" },
      { ...fast!, id: "silent", model: hears.id, protocol: "anthropic" as const },
      { ...fast!, id: "unverified", model: hears.id, tier: "paid" as const },
      { ...thinker!, id: films.id, model: "omni-upstream-name" },
      { ...fast!, id: "painter", model: `somehost/${paints.id}` },
      { ...fast!, id: "audio-video-wording", model: "house-video-audio-1", tools: false },
      // An operator's label that only starts with a known id, and an upstream name that only starts with one: nothing.
      { ...fast!, id: `${hears.id}-fast`, model: `${films.id}-house-variant` },
    ];
    const able = await buildApp({ config: { ...app.deps.config, siteModels }, db }, { agentWorker: false, answerFloor: NO_ANSWER_FLOOR, staleRunSweep: false });
    try {
      const owner = await signUp(able, "abilities");
      const res = await api(able, owner, "GET", "/api/models");
      const base = { label: "Fast", tier: "free", vision: false, pdf: false, reasoning: [], contextTokens: 100000 };
      // (What one reply for others can cost there is the route's other test's: left out here.)
      const { audioIn: _audio, ...silent } = mediaIn(hears);
      expect(res.json.siteModels.map(({ othersCeiling: _ceiling, vendor: _vendor, ...m }: Record<string, unknown>) => m)).toEqual([
        { ...base, id: "omni", tools: true, ...mediaIn(hears) },
        { ...base, id: hears.id, tools: true, ...silent },
        { ...base, id: "silent", tools: true, ...silent },
        { ...base, id: "unverified", tier: "paid", tools: true, ...silent },
        { id: films.id, label: "Thinker", tier: "paid", vision: true, pdf: true, reasoning: ["none", "low", "medium"], contextTokens: 200000, tools: true, ...mediaIn(films) },
        { ...base, id: "painter", tools: true, ...mediaIn(paints) },
        // What its configuration says stays the operator's: vision, pdf, reasoning and tools are never the catalogue's.
        { ...base, id: "audio-video-wording", tools: false },
        { ...base, id: `${hears.id}-fast`, tools: true },
      ]);
      expect(mediaIn(hears).audioIn).toBe(true);
      expect(JSON.stringify(res.json)).not.toContain("reportedTools");
      // Never the upstream's name.
      for (const name of ["omni-upstream-name", "somehost", "house-variant"]) expect([name, JSON.stringify(res.json).includes(name)]).toEqual([name, false]);
    } finally {
      await able.close();
    }
  });

  it("names an official vendor or a relay and the catalogue lab, without revealing the address", async () => {
    const [fast] = app.deps.config.siteModels;
    const siteModels = [{ ...fast!, id: "glm", baseUrl: "https://api.z.ai/api/paas/v4" }, { ...fast!, id: "relayed", model: "via/gpt-4.1-mini" },
      // A private address is nobody's name: nothing is said of who processes it, nor half of it (its maker alone).
      { ...fast!, id: "own", baseUrl: "http://127.0.0.1:9/v1", model: "via/gpt-4.1-mini" },
      // The one that answers when it cannot, by the same rule.
      { ...fast!, id: "backed", standIn: "glm" }, { ...fast!, id: "backed-by-own", standIn: "own" }];
    const named = await buildApp({ config: { ...app.deps.config, siteModels }, db }, { agentWorker: false, answerFloor: NO_ANSWER_FLOOR, staleRunSweep: false });
    try {
      const owner = await signUp(named, "processor");
      const res = await api(named, owner, "GET", "/api/models");
      expect(res.json.siteModels.map((m: { id: string; vendor?: string; standInVendor?: string }) => [m.id, m.vendor ?? null, m.standInVendor ?? null])).toEqual([
        ["glm", "Z.ai（智谱国际）", null],
        ["relayed", "example.test、OpenAI", null],
        ["own", null, null],
        ["backed", "example.test", "Z.ai（智谱国际）"],
        ["backed-by-own", "example.test", null],
      ]);
      expect(JSON.stringify(res.json)).not.toContain("api.example.test");
    } finally {
      await named.close();
    }
  });

  it("says how far back turning memory on again may look (MEMORY.catchUpDays, MEMORY.catchUpLines), as configured", async () => {
    const memory = { ...app.deps.config.memory, catchUpDays: 7, catchUpLines: 150 };
    const tuned = await buildApp({ config: { ...app.deps.config, memory }, db }, { agentWorker: false, answerFloor: NO_ANSWER_FLOOR, staleRunSweep: false });
    try {
      const owner = await signUp(tuned, "catchup_bounds");
      expect((await api(tuned, owner, "GET", "/api/models")).json).toMatchObject({ memoryCatchUp: { days: 7, lines: 150 } });
    } finally {
      await tuned.close();
    }
  });

  it("needs a session, takes no query, and allows 120 reads a minute per principal (a budget of its own)", async () => {
    expect(await api(app, null, "GET", "/api/models")).toEqual({ status: 401, json: { error: "unauthenticated" } });
    const [a, b] = [await signUp(app, "models_rl_a"), await signUp(app, "models_rl_b")];
    expect((await api(app, a, "GET", "/api/models?x=1")).status).toBe(200); // unknown query parameters are dropped
    for (let i = 2; i <= 120; i++) expect([i, (await api(app, a, "GET", "/api/models")).status]).toEqual([i, 200]);
    expect(await api(app, a, "GET", "/api/models")).toEqual({ status: 429, json: { error: "rate_limited" } });
    expect((await api(app, b, "GET", "/api/models")).status).toBe(200);
    // Not one budget with the other reads.
    expect((await api(app, a, "GET", "/api/agents")).status).toBe(200);
    expect((await api(app, a, "GET", "/api/usage")).status).toBe(200);
  });
});
