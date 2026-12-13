import { expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { api, signUp } from "./helpers/actors.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { undoAfter } from "./helpers/migrations.ts";
import { providerBody } from "./helpers/providers.ts";

const { app, db } = useApp({ agentWorker: false });

it("a coincidentally equal window follows its own model from now on and every other choice stays put", async () => {
  const url = testDatabaseUrl();
  const migration = "136_catalogue_windows";
  expect(DOWN_REMOVES[migration]).toContain("restores nothing");
  const owner = await signUp(app, "window");
  const models = [
    { name: "gpt-4o", contextTokens: 128000, tools: false },
    { name: "other", contextTokens: 128000 },
    { name: "gpt-4o-mini", contextTokens: 128001 },
    { name: "gpt-4o-custom", contextTokens: 128000 },
    { name: "openai/GPT-4O-latest", contextTokens: 128000 },
    { name: "blank" },
  ];
  const made = await api(app, owner, "POST", "/api/providers", providerBody({ models }));
  expect(made.status).toBe(201);
  const read = async () => (await db.query("select models from providers where id = $1", [made.json.id])).rows[0].models;
  try {
    await undoAfter(url, migration);
    await undoMigration(url, migration, { quiet: true, confirmed: true });
    const before = await read();
    expect(before[0].contextTokens).toBe(128000);
    const expected = structuredClone(before);
    delete expected[0].contextTokens;
    delete expected[4].contextTokens;
    await runMigrations(url, { quiet: true });
    expect(await read()).toEqual(expected);
    await undoAfter(url, migration);
    await undoMigration(url, migration, { quiet: true, confirmed: true });
    expect(await read()).toEqual(expected);
  } finally {
    await runMigrations(url, { quiet: true });
  }
}, 120_000);
