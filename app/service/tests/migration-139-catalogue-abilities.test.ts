import { expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { api, signUp } from "./helpers/actors.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { undoAfter } from "./helpers/migrations.ts";
import { providerBody } from "./helpers/providers.ts";

const { app, db } = useApp({ agentWorker: false });

it("only the answers that agree with the model itself become automatic and Down cannot tell them from blanks", async () => {
  const url = testDatabaseUrl();
  const migration = "139_catalogue_abilities";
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
