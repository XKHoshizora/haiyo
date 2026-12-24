import { afterEach, describe, expect, it } from "vitest";
import { readOwnedAgent } from "../src/agents/store.ts";
import { queueRun } from "../src/agents/runs.ts";
import { lockConversation } from "../src/conversations/store.ts";
import type { ModelCall, ModelGateway } from "../src/models/gateway.ts";
import { resolveModel } from "../src/models/resolve.ts";
import { api } from "./helpers/actors.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedGateway } from "./helpers/models.ts";
import { OTHERS_ENV, POINT } from "./helpers/others.ts";
import { othersKitchen } from "./helpers/others-kitchen.ts";
import { providerBody } from "./helpers/providers.ts";
import { closeAllSockets } from "./helpers/ws.ts";

/**
 * Owner decision 2026-11-26 (fix round 2): the thinking level of a reply made for somebody other than the Agent's owner
 * (`othersReasoning`) and of a reply nobody asked for (`proactiveReasoning`) are the owner's settings; unset, each is the Agent's own level (Owner decision 2026-12-24). A run is made
 * at the setting's EFFECTIVE level on the model, with the model's own output limit at that level (as the owner's own reply at the
 * owner's level), and its wallet hold follows the level actually run. On the real port and database, scripted gateway. (The models
 * of OTHERS_ENV write at most 800 tokens; `oth_big` 4 096.)
 */

/** The design's models and a paid one that thinks at `low` and `high` only (so `medium` falls to `low`, `max` to `high`). */
const THINK = { source: "site", id: "oth_think" } as const;
const BIG = { source: "site", id: "oth_big" } as const;
const SITE_MODELS = [
  ...(JSON.parse(OTHERS_ENV.SITE_MODELS) as Array<Record<string, unknown>>),
  { ...(JSON.parse(OTHERS_ENV.SITE_MODELS) as Array<Record<string, unknown>>)[1], id: "oth_think", label: "oth_think", model: "upstream-oth_think", reasoning: ["none", "low", "high"] },
  // On Chat Completions, listing `max`: a level this protocol sends as it is (its `reasoning_effort` takes `max`).
  { ...(JSON.parse(OTHERS_ENV.SITE_MODELS) as Array<Record<string, unknown>>)[1], id: "oth_top", label: "oth_top", model: "upstream-oth_top", reasoning: ["high", "max"] },
  // On Gemini, listing `max`: a level this protocol cannot send, sent as `xhigh`.
  { ...(JSON.parse(OTHERS_ENV.SITE_MODELS) as Array<Record<string, unknown>>)[1], id: "oth_gem", label: "oth_gem", model: "upstream-oth_gem", protocol: "gemini", reasoning: ["high", "max"] },
];
/** The judgement model configured (never called here): without it no reply nobody asked for is made at all. */
const JUDGE = { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "OTHERS_UPSTREAM_KEY" }], timeoutMs: 4000, dailyLimit: 20_000 };
const { app, db } = useApp({ env: { ...OTHERS_ENV, SITE_MODELS: JSON.stringify(SITE_MODELS) }, agentWorker: false, config: { judge: JUDGE } });
afterEach(async () => {
  await closeAllSockets();
});

const allowance = () => app.deps.config.reasoningAllowanceTokens;
const OUT = 15_000n; // the paid model's output price, micro-points a token
const holdNow = async (conv: string) => BigInt((await db.query<{ h: string }>("select hold_micro::text as h from agent_runs where conversation_id = $1 order by created_at desc, id desc limit 1", [conv])).rows[0]!.h);

/** A scripted gateway that notes the newest run's hold at each request: what was held BEFORE the call was made. */
function watching(conv: () => string) {
  const inner = scriptedGateway();
  const holds: bigint[] = [];
  const gateway = Object.create(inner) as ModelGateway & typeof inner;
  gateway.stream = ((call: ModelCall) => {
    const events = inner.stream(call);
    return (async function* () {
      holds.push(await holdNow(conv()));
      yield* events;
    })();
  }) as ModelGateway["stream"];
  return { inner, gateway, holds };
}

describe("the settings", () => {
  it("both as the Agent's own by default; a level its model offers is saved, and taken back; only the owner is sent them", async () => {
    const k = await othersKitchen(app, db, { agent: { model: THINK } });
    const read = async () => (await api(app, k.owner, "GET", "/api/agents")).json.agents.find((a: { id: string }) => a.id === k.agent.id);
    expect(await read()).toMatchObject({ othersReasoning: null, proactiveReasoning: null });
    expect((await api(app, k.owner, "PATCH", `/api/agents/${k.agent.id}`, { othersReasoning: "high", proactiveReasoning: "low" })).status).toBe(200);
    expect(await read()).toMatchObject({ othersReasoning: "high", proactiveReasoning: "low", reasoning: "none" });
    // (A level its model does not offer is no choice: fix round 4, F4, below.)
    expect((await api(app, k.owner, "PATCH", `/api/agents/${k.agent.id}`, { proactiveReasoning: "medium" })).status).toBe(400);
    expect((await api(app, k.owner, "PATCH", `/api/agents/${k.agent.id}`, { othersReasoning: "loud" })).status).toBe(400);
    expect((await api(app, k.owner, "PATCH", `/api/agents/${k.agent.id}`, { proactiveReasoning: null })).status).toBe(200);
    expect(await read()).toMatchObject({ othersReasoning: "high", proactiveReasoning: null });
    expect((await api(app, k.owner, "PATCH", `/api/agents/${k.agent.id}`, { othersReasoning: null })).status).toBe(200);
    expect(await read()).toMatchObject({ othersReasoning: null, proactiveReasoning: null });
    // A member's reads name neither key.
    for (const path of ["/api/sync", `/api/conversations/${k.g}/members`, `/api/conversations/${k.g}/messages`]) {
      const text = JSON.stringify((await api(app, k.member, "GET", path)).json);
      expect([path, text.includes("othersReasoning"), text.includes("proactiveReasoning")]).toEqual([path, false, false]);
    }
    // Created with them.
    const made = await api(app, k.owner, "POST", "/api/agents", { namePart: "second", name: "second", model: THINK, othersReasoning: "low", proactiveReasoning: "high" });
    expect(made.status).toBe(201);
    expect(made.json).toMatchObject({ othersReasoning: "low", proactiveReasoning: "high" });
  });
});

describe("a member's call runs at the owner's setting, and the hold is priced at the level run", () => {
  it.each([
    ["at the level its owner chose for the Agent, with none set for others", {}, "high"],
    ["at 不思考 when the owner set that for others", { othersReasoning: "none" }, "none"],
  ])("%s", async (_what, set, runs) => {
    const w = watching(() => "");
    const k = await othersKitchen(app, db, { agent: { model: THINK, reasoning: "high", ...set }, gateway: w.gateway });
    w.inner.reply("好。", { usage: { inputTokens: 900, outputTokens: 30 } });
    await k.ask();
    expect(await k.worker.runOnce()).toBe(true);
    expect(w.inner.calls[0]).toMatchObject({ reasoning: runs });
  });

  it("othersReasoning high on a paid model that lists it: sent at high with the level's allowance, held for it before the call, and the owner's via says high; the member is sent no via and no thinking", async () => {
    let conv = "";
    const w = watching(() => conv);
    const plain = await othersKitchen(app, db, { agent: { model: THINK }, gateway: w.gateway, onGroup: (g) => (conv = g) });
    w.inner.reply("好。", { usage: { inputTokens: 900, outputTokens: 30 } });
    await plain.ask();
    expect(await plain.worker.runOnce()).toBe(true);
    expect(w.inner.calls[0]).toMatchObject({ maxOutputTokens: 800, reasoning: "none" });
    const heldNone = w.holds[0]!;

    const w2 = watching(() => conv);
    const k = await othersKitchen(app, db, { agent: { model: THINK, othersReasoning: "high", reasoning: "low" }, gateway: w2.gateway, onGroup: (g) => (conv = g) });
    w2.inner.reply("想好了。", { reasoning: "先想一想", usage: { inputTokens: 900, outputTokens: 400 } });
    await k.ask();
    expect(await k.worker.runOnce()).toBe(true);
    expect(w2.inner.calls[0]).toMatchObject({ maxOutputTokens: 800 + allowance().high, reasoning: "high" });
    // Held before the call for the level run: the same reply at none, plus the level's allowance at the output price.
    // (The two groups differ by a few bytes of names: within a point of the allowance at the output price.)
    const more = w2.holds[0]! - heldNone - BigInt(allowance().high) * OUT;
    expect(more < POINT && more > -POINT).toBe(true);
    expect(await k.lastRun()).toMatchObject({ status: "done", lane: "others", hold: "0" });
    const recorded = (await db.query<{ reasoning: string }>("select reasoning from agent_runs where conversation_id = $1 order by created_at desc limit 1", [k.g])).rows[0]!;
    expect(recorded.reasoning).toBe("high");
    // The owner reads the level under the reply; the member reads neither it nor the thinking.
    const of = async (who: typeof k.owner) => ((await api(app, who, "GET", `/api/conversations/${k.g}/messages`)).json.messages as Array<Record<string, unknown>>).find((m) => m.senderId === k.agent.id)!;
    expect((await of(k.owner)).via).toMatchObject({ reasoning: "high" });
    const members = await of(k.member);
    expect(members).not.toHaveProperty("via");
    expect(members).not.toHaveProperty("reasoning");
    // The owner's own call in the same group is made at the Agent's own level, not the others'.
    w2.inner.reply("在。", { usage: { inputTokens: 900, outputTokens: 30 } });
    await k.askAsOwner();
    expect(await k.worker.runOnce()).toBe(true);
    expect(w2.inner.calls.at(-1)).toMatchObject({ reasoning: "low" });
  });

  it("a level the model does not list falls to the nearest lower one, for the run and for the price alike", async () => {
    let conv = "";
    const w = watching(() => conv);
    // The model lists low and high: medium runs at low, max at high.
    // (Levels saved before the model listed only these two: a save now takes only what the model offers, F4 below.)
    const k = await othersKitchen(app, db, { agent: { model: THINK }, stored: { othersReasoning: "medium" }, gateway: w.gateway, onGroup: (g) => (conv = g) });
    w.inner.reply("好。", { usage: { inputTokens: 900, outputTokens: 30 } });
    await k.ask();
    expect(await k.worker.runOnce()).toBe(true);
    expect(w.inner.calls[0]).toMatchObject({ maxOutputTokens: 800 + allowance().low, reasoning: "low" });
    await db.query("update agents set others_reasoning = 'max' where principal_id = $1", [k.agent.id]);
    w.inner.reply("好。", { usage: { inputTokens: 900, outputTokens: 30 } });
    await k.ask("@chef 再说一次？");
    expect(await k.worker.runOnce()).toBe(true);
    expect(w.inner.calls[1]).toMatchObject({ maxOutputTokens: 800 + allowance().high, reasoning: "high" });
    // The same messages apart from one more: the second hold is larger by at least the difference of the two allowances.
    expect(w.holds[1]! - w.holds[0]! >= BigInt(allowance().high - allowance().low) * OUT).toBe(true);
    // A model that lists none: none, whatever is set.
    const flat = await othersKitchen(app, db, { agent: { model: { source: "site", id: "oth_paid" } }, stored: { othersReasoning: "high" } });
    flat.gateway.reply("好。");
    await flat.ask();
    expect(await flat.worker.runOnce()).toBe(true);
    expect(flat.gateway.calls[0]).toMatchObject({ maxOutputTokens: 800, reasoning: "none" });
  });

  it.each([
    ["at proactiveReasoning, not at othersReasoning", { reasoning: "low", proactiveReasoning: "medium" }],
    ["at the Agent's own level when it has none of its own", { reasoning: "medium" }],
  ])("a reply nobody asked for runs %s", async (_what, levels) => {
    const k = await othersKitchen(app, db, { agent: { model: BIG, proactive: true, othersReasoning: "low", ...levels } });
    await k.say(k.member, "今晚吃什么");
    const seq = Number((await db.query<{ seq: string }>("select max(seq)::text as seq from messages where conversation_id = $1", [k.g])).rows[0]!.seq);
    await db.tx(async (t) => {
      await lockConversation(t, k.g);
      await queueRun(t, { id: k.agent.id as string, ownerId: k.owner.id }, k.g, seq, "human", { id: null, lane: "proactive" }, null);
    });
    k.gateway.reply("吃面吧。");
    expect(await k.worker.runOnce()).toBe(true);
    expect(await k.lastRun()).toMatchObject({ status: "done", lane: "proactive", error: null });
    expect(k.gateway.calls[0]).toMatchObject({ maxOutputTokens: 4096 + allowance().medium, reasoning: "medium" });
  });
});

describe("fix round 3, ruling 5: no list offers a level no reply runs at", () => {
  /** A reply made for somebody else by an Agent on `model` with othersReasoning set to max: what GET /api/models lists it with, and the call and the owner's line. */
  const atMax = async (model: string) => {
    const k = await othersKitchen(app, db, { agent: { model: { source: "site", id: model } }, stored: { othersReasoning: "max" } });
    const listed = ((await api(app, k.owner, "GET", "/api/models")).json.siteModels as Array<{ id: string; reasoning: string[] }>).find((m) => m.id === model)!;
    expect((await api(app, k.owner, "PUT", "/api/me/others-limits", { points: "2000" })).status).toBe(200);
    k.gateway.reply("好。", { usage: { inputTokens: 900, outputTokens: 30 } });
    await k.ask();
    expect(await k.worker.runOnce()).toBe(true);
    const reply = ((await api(app, k.owner, "GET", `/api/conversations/${k.g}/messages`)).json.messages as Array<Record<string, unknown>>).find((m) => m.senderId === k.agent.id)!;
    return { listed: listed.reasoning, call: k.gateway.calls[0], via: reply.via };
  };

  it("a Chat Completions model that lists max is listed with max as its top (GET /api/models), and a reply set to max is sent, held and recorded at max", async () => {
    const { listed, call, via } = await atMax("oth_top");
    expect(listed).toEqual(["none", "high", "max"]);
    expect(call).toMatchObject({ reasoning: "max", maxOutputTokens: 800 + allowance().max });
    expect(via).toMatchObject({ reasoning: "max" });
  });

  it("a Gemini model that lists max (a level Gemini cannot send) is listed with xhigh as its top (GET /api/models), and a reply set to max is sent, held and recorded at xhigh", async () => {
    const { listed, call, via } = await atMax("oth_gem");
    expect(listed).toEqual(["none", "high", "xhigh"]);
    expect(call).toMatchObject({ reasoning: "xhigh", maxOutputTokens: 800 + allowance().xhigh });
    expect(via).toMatchObject({ reasoning: "xhigh" });
  });
});

describe("fix round 4, F4: a save accepts exactly the levels the picker offers", () => {
  // `oth_gem` speaks Gemini and lists high and max: the picker offers 不思考, 高 and 很高 (xhigh, what max is sent as).
  // `oth_top` speaks Chat Completions and lists high and max: the picker offers 不思考, 高 and 最高 (sent as it is), not 很高.
  const GEM = { source: "site", id: "oth_gem" } as const;
  const TOP = { source: "site", id: "oth_top" } as const;
  const create = (owner: Parameters<typeof api>[1], fields: Record<string, unknown>, model: Record<string, unknown> = GEM) =>
    api(app, owner, "POST", "/api/agents", { namePart: `lv${Math.floor(Math.random() * 1e9)}`, name: "档位", model, ...fields });
  const KEYS = ["reasoning", "othersReasoning", "proactiveReasoning"];

  it("creating: on Gemini 很高 is saved for the Agent's own level and both others' levels, and a level the picker does not offer (中, and 最高 itself) is 400; on Chat Completions 最高 is saved and 很高 (not listed) is 400 — for each of the three", async () => {
    const k = await othersKitchen(app, db, {});
    const made = await create(k.owner, { reasoning: "xhigh", othersReasoning: "xhigh", proactiveReasoning: "xhigh" });
    expect(made.status).toBe(201);
    expect(made.json).toMatchObject({ reasoning: "xhigh", othersReasoning: "xhigh", proactiveReasoning: "xhigh" });
    for (const key of KEYS) {
      for (const level of ["medium", "max", "low"]) expect(["gemini", key, level, (await create(k.owner, { [key]: level })).status]).toEqual(["gemini", key, level, 400]);
      for (const level of ["none", "high", "xhigh"]) expect(["gemini", key, level, (await create(k.owner, { [key]: level })).status]).toEqual(["gemini", key, level, 201]);
    }
    // Another owner (an owner's Agents are capped in number).
    const c = await othersKitchen(app, db, {});
    const top = await create(c.owner, { reasoning: "max", othersReasoning: "max", proactiveReasoning: "max" }, TOP);
    expect(top.status).toBe(201);
    expect(top.json).toMatchObject({ reasoning: "max", othersReasoning: "max", proactiveReasoning: "max" });
    for (const key of KEYS) {
      for (const level of ["medium", "xhigh", "low"]) expect(["chat", key, level, (await create(c.owner, { [key]: level }, TOP)).status]).toEqual(["chat", key, level, 400]);
      for (const level of ["none", "high", "max"]) expect(["chat", key, level, (await create(c.owner, { [key]: level }, TOP)).status]).toEqual(["chat", key, level, 201]);
    }
  });

  it("editing: the same for each of the three; and with the model changed in the same save the levels are held to the new model", async () => {
    const k = await othersKitchen(app, db, { agent: { model: GEM } });
    const patch = (body: Record<string, unknown>) => api(app, k.owner, "PATCH", `/api/agents/${k.agent.id}`, body);
    for (const key of KEYS) {
      expect([key, (await patch({ [key]: "xhigh" })).status]).toEqual([key, 200]);
      for (const level of ["medium", "max"]) expect([key, level, (await patch({ [key]: level })).status]).toEqual([key, level, 400]);
    }
    expect((await patch({})).json).toMatchObject({ reasoning: "xhigh", othersReasoning: "xhigh", proactiveReasoning: "xhigh" });
    // To the Chat Completions model in the same save: its 最高 is a choice, 很高 (which it does not list) none.
    expect((await patch({ model: TOP, reasoning: "xhigh", othersReasoning: "max", proactiveReasoning: "max" })).status).toBe(400);
    expect((await patch({ model: TOP, reasoning: "max", othersReasoning: "max", proactiveReasoning: "max" })).status).toBe(200);
    for (const key of KEYS) {
      expect([key, (await patch({ [key]: "high" })).status]).toEqual([key, 200]);
      expect([key, (await patch({ [key]: "max" })).status]).toEqual([key, 200]);
      for (const level of ["medium", "xhigh"]) expect([key, level, (await patch({ [key]: level })).status]).toEqual([key, level, 400]);
    }
    expect((await patch({})).json).toMatchObject({ reasoning: "max", othersReasoning: "max", proactiveReasoning: "max" });
    // `oth_think` lists low and high: xhigh is none of its levels.
    expect((await patch({ model: THINK, reasoning: "high", othersReasoning: "xhigh" })).status).toBe(400);
    expect((await patch({ model: THINK, reasoning: "high", othersReasoning: "low" })).status).toBe(200);
  });

  it("最高 saved before on Gemini (the model's own list has it) stays saveable as it is, is shown the level it runs at, and runs as 很高", async () => {
    const k = await othersKitchen(app, db, { agent: { model: GEM } });
    await db.query("update agents set reasoning = 'max', others_reasoning = 'max', proactive_reasoning = 'max' where principal_id = $1", [k.agent.id]);
    const patch = (body: Record<string, unknown>) => api(app, k.owner, "PATCH", `/api/agents/${k.agent.id}`, body);
    // Sent back unchanged with another field, with and without the model named again: saved.
    expect((await patch({ name: "新名字", reasoning: "max", othersReasoning: "max", proactiveReasoning: "max" })).status).toBe(200);
    expect((await patch({ model: GEM, reasoning: "max" })).status).toBe(200);
    expect((await readOwnedAgent(db, k.owner.id, k.agent.id as string))!).toMatchObject({ reasoning: "max", othersReasoning: "max" });
    expect((await api(app, k.owner, "PUT", "/api/me/others-limits", { points: "2000" })).status).toBe(200);
    k.gateway.reply("好。", { usage: { inputTokens: 900, outputTokens: 30 } });
    await k.ask();
    expect(await k.worker.runOnce()).toBe(true);
    expect(k.gateway.calls[0]).toMatchObject({ reasoning: "xhigh" });
    // Once changed away it is not a choice any more.
    expect((await patch({ othersReasoning: "high" })).status).toBe(200);
    expect((await patch({ othersReasoning: "max" })).status).toBe(400);
  });

  it("最高 on a Chat Completions model that lists it is an ordinary choice: saved, run at 最高, and chosen again after a change away", async () => {
    const k = await othersKitchen(app, db, { agent: { model: TOP, reasoning: "max", othersReasoning: "max", proactiveReasoning: "max" } });
    const patch = (body: Record<string, unknown>) => api(app, k.owner, "PATCH", `/api/agents/${k.agent.id}`, body);
    expect((await readOwnedAgent(db, k.owner.id, k.agent.id as string))!).toMatchObject({ reasoning: "max", othersReasoning: "max", proactiveReasoning: "max" });
    expect((await api(app, k.owner, "PUT", "/api/me/others-limits", { points: "2000" })).status).toBe(200);
    k.gateway.reply("好。", { usage: { inputTokens: 900, outputTokens: 30 } });
    await k.ask();
    expect(await k.worker.runOnce()).toBe(true);
    expect(k.gateway.calls[0]).toMatchObject({ reasoning: "max", maxOutputTokens: 800 + allowance().max });
    expect((await patch({ othersReasoning: "high" })).status).toBe(200);
    expect((await patch({ othersReasoning: "max" })).status).toBe(200);
  });

  it("a Chat Completions provider model that reasons and lists no levels: 很高 is its top (最高 is 400, 很高 saved) for each of the three, and a 最高 saved before runs at 很高", async () => {
    const k = await othersKitchen(app, db, {});
    const provider = await api(app, k.owner, "POST", "/api/providers", providerBody({ protocol: "openai_chat", models: [{ name: "open-think", vision: false, pdf: false, reasoning: true, contextTokens: 100_000 }] }));
    expect(provider.status).toBe(201);
    const OPEN = { source: "provider", providerId: provider.json.id, model: "open-think" };
    for (const key of KEYS) {
      expect([key, (await create(k.owner, { [key]: "max" }, OPEN)).status]).toEqual([key, 400]);
      for (const level of ["none", "low", "medium", "high", "xhigh"]) expect([key, level, (await create(k.owner, { [key]: level }, OPEN)).status]).toEqual([key, level, 201]);
    }
    const made = await create(k.owner, { reasoning: "xhigh" }, OPEN);
    await db.query("update agents set reasoning = 'max' where principal_id = $1", [made.json.id]);
    expect(await resolveModel(db, app.deps.config, (await readOwnedAgent(db, k.owner.id, made.json.id))!)).toMatchObject({
      via: "openai_chat",
      reasoningAllowed: ["none", "low", "medium", "high", "xhigh"],
      reasoning: "xhigh",
    });
  });
});
