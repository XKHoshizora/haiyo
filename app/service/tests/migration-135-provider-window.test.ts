import { expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { api, signUp } from "./helpers/actors.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { undoAfter } from "./helpers/migrations.ts";
import { providerBody } from "./helpers/providers.ts";

const { app, db } = useApp({ agentWorker: false });

it("135 clears only legacy 16000, in place, and its Down cannot restore a choice nobody recorded", async () => {
  const url = testDatabaseUrl();
  const migration = "135_provider_window";
  expect(DOWN_REMOVES[migration]).toContain("restores nothing");
  const owner = await signUp(app, "window");
  const models = [{ name: "old", contextTokens: 16000, tools: false }, { name: "other", contextTokens: 16001 }, { name: "blank" }];
  const made = await api(app, owner, "POST", "/api/providers", providerBody({ models }));
  expect(made.status).toBe(201);
  const read = async () => (await db.query("select models from providers where id = $1", [made.json.id])).rows[0].models;
  try {
    await undoAfter(url, migration);
    await undoMigration(url, migration, { quiet: true, confirmed: true });
    const before = await read();
    expect(before[0].contextTokens).toBe(16000);
    const expected = structuredClone(before);
    delete expected[0].contextTokens;
    await runMigrations(url, { quiet: true });
    expect(await read()).toEqual(expected);
    // The Up restored the whole chain, including mute. Take its successors back again so the
    // second Down still tests 135, whichever migrations have landed above it.
    await undoAfter(url, migration);
    await undoMigration(url, migration, { quiet: true, confirmed: true });
    expect(await read()).toEqual(expected);
  } finally {
    await runMigrations(url, { quiet: true });
  }
}, 120_000);
