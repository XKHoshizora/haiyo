import { expect, it, vi } from "vitest";
import { z } from "zod";
import { REASONING_LEVELS, type SiteModel } from "../src/config.ts";
import { costsNothing } from "../src/metering/prices.ts";
import { AUDIENCES, buildSite, parseBody } from "../src/site-config.ts";
import { answering, mayTakeOver, termsOf } from "../src/site-takeovers.ts";

const a: SiteModel = {
  id: "a", label: "甲", model: "alpha", baseUrl: "https://a.example.org", apiKeyEnv: "ST_A",
  tier: "paid", protocol: "openai_chat", vision: false, pdf: false, tools: false, reasoning: [],
  contextTokens: 10000, maxOutputTokens: 500, inputMicroPerToken: 100, cachedInputMicroPerToken: 10, outputMicroPerToken: 200,
};
const b = { ...a, id: "b", model: "beta", label: "乙", vision: true, tools: true, tier: "free" as const, inputMicroPerToken: 90 };
const c = { ...b, id: "c", model: "gamma" };
const list = [a, b, c];
const built = (takeovers: Record<string, { instead?: string; standIn?: string }>, models = list) =>
  buildSite(models, { jobs: {}, models: [], takeovers }, []).models;

it("an old reader keeps strict entries and jobs when the body carries takeovers", () => {
  const price = z.number().refine((n) => Number.isSafeInteger(n) && n >= 0, "a whole number of micro-points per token, 0 or more");
  const dollars = z.number().refine((n) => Number.isFinite(n) && n >= 0);

  const routeSchema = z.strictObject({
    connection: z.uuid(),
    model: z.string().min(1).max(200),
    contextTokens: z.number().int().positive(),
    maxOutputTokens: z.number().int().positive(),
    vision: z.boolean(),
    pdf: z.boolean(),
    reasoning: z.array(z.enum(REASONING_LEVELS)),
    thinkingSwitch: z.boolean().optional(),
    tools: z.boolean(),
    official: z.strictObject({ input: dollars, output: dollars }).optional(),
  });

  /** One entry, each field as the deployment's own checks take it (config.ts `siteModelSchema`); strict. */
  const entrySchema = z
    .strictObject({
      id: z.string().min(1).max(64),
      label: z.string().trim().min(1).max(100).optional(),
      tier: z.enum(["free", "paid", "none"]).optional(),
      inputMicroPerToken: price.optional(),
      outputMicroPerToken: price.optional(),
      audience: z.enum(AUDIENCES).optional(),
      me: z.uuid().optional(),
      route: routeSchema.optional(),
    })
    // Whose `me` is goes with `me` alone; a route's model stands on its own (nothing of the deployment's to fall back to).
    .refine((e) => (e.audience === "me") === (e.me !== undefined), "me with audience me alone")
    .refine((e) => e.route === undefined || (e.label !== undefined && e.tier !== undefined && e.inputMicroPerToken !== undefined && e.outputMicroPerToken !== undefined), "a route's model has its name, tier and prices")
    .refine((e) => e.tier !== "none" || costsNothing(e), "a model offered without points must have zero prices")
    .refine((e) => e.route === undefined || e.route.contextTokens > e.route.maxOutputTokens, "a window larger than the output limit");

  const jobsSchema = z.strictObject({ memory: z.string().min(1).max(64).nullable().optional(), look: z.string().min(1).max(64).nullable().optional() });
  const body = { models: [{ id: "a", audience: "no_new" }], jobs: { look: "b" }, takeovers: { a: { instead: "b" } } };
  const written = JSON.parse(JSON.stringify(parseBody(body)));
  expect(written).toEqual(body);
  expect(z.object({ models: z.array(entrySchema), jobs: jobsSchema }).parse(written)).toEqual({ models: body.models, jobs: body.jobs });
});

it("an unreadable declaration alone is dropped and logged", () => {
  const warn = vi.fn();
  expect(parseBody({ takeovers: { a: { instead: "b" }, b: { standIn: 9 } } }, { warn }).takeovers).toEqual({ a: { instead: "b" } });
  expect(warn).toHaveBeenCalledTimes(1);
});

it("undo follows the declaration left alone, and cycles stay home", () => {
  const siteModels = built({ a: { instead: "b" }, b: { instead: "c" } });
  expect(siteModels[0]).toEqual({ ...a, instead: "b" });
  expect(answering({ siteModels }, "a")?.id).toBe("c");
  expect(answering({ siteModels: built({ a: { instead: "b" } }) }, "a")?.id).toBe("b");
  expect(answering({ siteModels: built({ a: { instead: "b" }, b: { instead: "a" } }, [a, { ...a, id: "b" }]) }, "a")?.id).toBe("a");
  expect(a).not.toHaveProperty("instead");
});

it("both kinds stop when one of two zero prices changes", () => {
  const free = list.map(m => ({ ...m, inputMicroPerToken: 0, outputMicroPerToken: 0 }));
  const links = { a: { instead: "b" }, c: { standIn: "b" } };
  expect(built(links, free)[0]?.instead).toBe("b");
  expect(built(links, [free[0]!, b, free[2]!])).toEqual([free[0], b, free[2]]);
  expect(mayTakeOver(b, a)).toBe(false);
  expect(mayTakeOver(a, { ...b, onlyFor: ["me"] })).toBe(false);
  expect(mayTakeOver(a, { ...b, offShelf: true })).toBe(true);
});

it("a stand-in follows a permanent change but never borrows the other model's standby", () => {
  const config = {
    siteModels: built({ a: { standIn: "b" }, b: { standIn: "c" } }),
    siteKeys: { siteKey: () => "test" as string | null },
    siteRest: { resting: (m: SiteModel) => m.id !== "c" },
  };
  expect(answering(config, "a")?.id).toBe("a");
  config.siteModels = built({ a: { standIn: "b" }, b: { instead: "c" } });
  expect(answering(config, "a")?.id).toBe("c");
  config.siteKeys.siteKey = () => null;
  expect(answering(config, "a")?.id).toBe("a");
});

it("a replacement never adds a company that trains or forbids serving others", () => {
  expect(mayTakeOver(a, { ...b, baseUrl: "https://api.deepseek.com" })).toBe(false);
  expect(mayTakeOver(a, { ...b, baseUrl: "https://api.siliconflow.cn" })).toBe(false);
});

it("the choice's tariff must fit the larger window when the other tariff is dearer", () => {
  const expensive = { ...a, inputMicroPerToken: 50_000_000_000_000 };
  const large = { ...b, contextTokens: 200000, outputMicroPerToken: 500 };
  expect(mayTakeOver(expensive, large)).toBe(false);
});

it("the entire tariff changes only when none of the three unit prices is higher", () => {
  expect(termsOf(a, b).inputMicroPerToken).toBe(90);
  for (const higher of [{ inputMicroPerToken: 101 }, { cachedInputMicroPerToken: undefined }, { outputMicroPerToken: 201 }]) {
    expect(termsOf(a, { ...b, ...higher })).toEqual(termsOf(a, a));
  }
});
