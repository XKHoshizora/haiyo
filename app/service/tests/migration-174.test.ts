import { afterAll, expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { signUp } from "./helpers/actors.ts";
import { SITE_ENV } from "./helpers/agents.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { undoAfter } from "./helpers/migrations.ts";

/** Migration 174: who may be told what is kept in two tables of its own, and on a note only when it was last said not to be for others. */
const { app, db } = useApp({ env: SITE_ENV, agentWorker: false });
const NAME = "174_tell_permits";

afterAll(async () => {
  await runMigrations(testDatabaseUrl(), { quiet: true });
});

it("174 leaves every note there is as it is, both ways; its Down is declared", async () => {
  const [owner, person] = [await signUp(app, "mig174"), await signUp(app, "mig174b")];
  await db.query("insert into owner_notes (owner_id, text, vault, vault_by) values ($1, '周三去上海', true, 'owner')", [owner.id]);
  const permit = "insert into tell_permits (owner_id, person_id, called, matter, words, created_at) values ($1, $2, $3, $4, $5, now())";
  await db.query(permit, [owner.id, person.id, "她", "行程", "行程可以告诉她"]);
  await expect(db.query(permit, [owner.id, owner.id, "我", "行程", "行程可以告诉我"])).rejects.toMatchObject({ code: "23514" });
  for (const empty of [["", "行程", "行程可以"], ["她", "", "可以告诉她"], ["她", "行程", ""]]) await expect(db.query(permit, [owner.id, person.id, ...empty])).rejects.toMatchObject({ code: "23514" });
  const notes = async () => (await db.query("select id, text, vault, vault_by, unsure, updated_at from owner_notes where owner_id = $1", [owner.id])).rows;
  const before = await notes();

  await undoAfter(testDatabaseUrl(), NAME);
  await undoMigration(testDatabaseUrl(), NAME, { quiet: true, confirmed: true });
  expect(await notes()).toEqual(before);
  expect((await db.query("select to_regclass('tell_permits') as a, to_regclass('permit_notes') as b")).rows).toEqual([{ a: null, b: null }]);

  await runMigrations(testDatabaseUrl(), { quiet: true });
  expect(await notes()).toEqual(before);
  expect((await db.query("select kept_at from owner_notes where owner_id = $1", [owner.id])).rows).toEqual([{ kept_at: null }]);
  expect(DOWN_REMOVES[NAME] ?? "").toMatch(/tell_permits and permit_notes/);
}, 120_000);
