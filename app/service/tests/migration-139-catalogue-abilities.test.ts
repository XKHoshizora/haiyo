import { expect, it } from "vitest";
import { readOwnedAgent } from "../src/agents/store.ts";
import { PROTOCOLS } from "../src/config.ts";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { resolveForRun } from "../src/models/resolve.ts";
import { api, signUp } from "./helpers/actors.ts";
import { mustCreateAgent } from "./helpers/agents.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { undoAfter } from "./helpers/migrations.ts";
import { CANNED_TEXT, protocolStub } from "./helpers/models.ts";
import { providerBody } from "./helpers/providers.ts";

const { app, db } = useApp({ agentWorker: false, allowInsecureLocal: true });
const migration = "139_catalogue_abilities";

it("only the answers that agree with the model itself become automatic and Down cannot tell them from blanks", async () => {
  const url = testDatabaseUrl();
  expect(DOWN_REMOVES[migration]).toContain("restores nothing");
  const owner = await signUp(app, "abilities");
  const same = { vision: true, pdf: false, reasoning: true, reasoningLevels: ["low", "medium", "high"] };
  const models = [
    { name: "gpt-5.1", ...same, tools: false, contextTokens: 16000 },
    { name: "openai/GPT-5.1-2026-01-31-latest", ...same, pdf: true, reasoningLevels: ["high"] },
    { name: "gpt-5.1-latest", vision: false, pdf: true, reasoning: false },
    { name: "gpt-5.1-custom", ...same },
    { name: "unknown", vision: false, pdf: false, reasoning: false },
    { name: "gemini-2.5-pro", reasoning: true, reasoningLevels: ["high"] },
    { name: "blank" },
  ];
  const made = await api(app, owner, "POST", "/api/providers", providerBody({ models }));
  expect(made.status).toBe(201);
  const read = async () => (await db.query("select models from providers where id = $1", [made.json.id])).rows[0].models;
  try {
    await undoAfter(url, migration);
    await undoMigration(url, migration, { quiet: true, confirmed: true });
    expect(await read()).toEqual(models);
    const expected = [
      { name: models[0]!.name, tools: false, contextTokens: 16000 },
      { name: models[1]!.name, pdf: true, reasoningLevels: ["high"] },
      models[2], models[3], models[4],
      { name: models[5]!.name, reasoningLevels: ["high"] },
      models[6],
    ];
    await runMigrations(url, { quiet: true });
    expect(await read()).toEqual(expected);
    await undoAfter(url, migration);
    await undoMigration(url, migration, { quiet: true, confirmed: true });
    expect(await read()).toEqual(expected);
  } finally {
    await runMigrations(url, { quiet: true });
  }
}, 120_000);

it.each(PROTOCOLS)("an Agent that ran at low with 全部档位 still sends low through %s after the upgrade", async (protocol) => {
  const url = testDatabaseUrl();
  const stub = await protocolStub();
  try {
    await undoAfter(url, migration);
    await undoMigration(url, migration, { quiet: true, confirmed: true });
    const owner = await signUp(app, "levels");
    const model = "magistral-medium-latest";
    const models = [{ name: model, vision: false, pdf: false, reasoning: true }];
    const made = await api(app, owner, "POST", "/api/providers", providerBody({ protocol, baseUrl: stub.baseUrl, models }));
    expect(made.status).toBe(201);
    const created = await mustCreateAgent(app, owner, { model: { source: "provider", providerId: made.json.id, model }, proactiveReasoning: "none" });
    // The old form left the list out for 全部档位. Set the level as that service saved it: today's
    // check on an Agent save already reads the blank as the catalogue's high alone.
    await db.query("update agents set reasoning = 'low' where principal_id = $1", [created.id]);
    await runMigrations(url, { quiet: true });

    const agent = await readOwnedAgent(db, owner.id, created.id);
    const resolved = await resolveForRun(db, app.deps.config, agent!);
    expect(resolved?.call.protocol).toBe(protocol);
    const call = {
      ...resolved!.call,
      system: "",
      messages: [{ role: "user" as const, parts: [{ type: "text" as const, text: CANNED_TEXT }] }],
      reasoning: resolved!.reasoning,
      signal: new AbortController().signal,
    };
    for await (const _ of app.deps.models.stream(call)) void _;
    expect(stub.requests.length).toBe(1);
    const { body } = stub.requests[0]!;
    expect({
      openai_chat: body.reasoning_effort,
      openai_responses: body.reasoning?.effort,
      anthropic: body.output_config?.effort,
      gemini: body.generationConfig?.thinkingConfig?.thinkingLevel,
    }[protocol]).toBe("low");
    expect(resolved?.reasoningBasis).toBe("saved");
  } finally {
    await stub.close();
    await runMigrations(url, { quiet: true });
  }
}, 120_000);

it("a level for other people or for a reply nobody asked for keeps all levels on just that provider model", async () => {
  const url = testDatabaseUrl();
  const owner = await signUp(app, "choices");
  const models = ["magistral-medium-latest", "magistral-medium", "magistral-medium-2026-01-31"].map((name) => ({ name, reasoning: true }));
  const made = await api(app, owner, "POST", "/api/providers", providerBody({ models }));
  expect(made.status).toBe(201);
  const providerId = made.json.id;
  const create = (model: string) => mustCreateAgent(app, owner, { model: { source: "provider", providerId, model } });
  const others = await create(models[0]!.name);
  const proactive = await create(models[1]!.name);
  await create(models[0]!.name);
  await create(models[2]!.name);
  await db.query("update agents set others_reasoning = 'low' where principal_id = $1", [others.id]);
  await db.query("update agents set proactive_reasoning = 'medium' where principal_id = $1", [proactive.id]);
  await db.query("update agents set reasoning = 'high' where provider_id = $1", [providerId]);
  try {
    await undoAfter(url, migration);
    await undoMigration(url, migration, { quiet: true, confirmed: true });
    await runMigrations(url, { quiet: true });
    const saved = (await db.query("select models from providers where id = $1", [providerId])).rows[0].models;
    const all = ["low", "medium", "high", "xhigh", "max"];
    expect(saved.map((m: { reasoningLevels?: string[] }) => m.reasoningLevels)).toEqual([all, all, undefined]);
  } finally {
    await runMigrations(url, { quiet: true });
  }
}, 120_000);
