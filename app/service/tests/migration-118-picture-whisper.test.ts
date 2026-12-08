import { afterAll, describe, expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { createWhisper } from "../src/whispers/store.ts";
import { api, group, signUp } from "./helpers/actors.ts";
import { mustCreateAgent } from "./helpers/agents.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { lastMigration, migrationBefore, undoAfter } from "./helpers/migrations.ts";

/**
 * Migration 118 (IMG-14g: why an Agent drew nothing in a group, told to its owner alone): the whisper kind `picture`. Its Down deletes
 * those whispers and puts the kind's check back without it. Through the real runner on this database; whatever happens the last step
 * puts every migration back.
 */
const { app, db } = useApp({ agentWorker: false });
const url = testDatabaseUrl();
const sure = { quiet: true, confirmed: true } as const;
const NAME = "118_picture_whisper";
const BEFORE = migrationBefore(NAME);

afterAll(async () => {
  await runMigrations(url, { quiet: true });
});

const last = async () => (await db.query<{ name: string }>("select name from pgmigrations order by run_on desc, id desc limit 1")).rows[0]!.name;
const kinds = async () => (await db.query<{ kind: string }>("select kind from whispers order by kind")).rows.map((r) => r.kind);

let n = 0;
async function place() {
  const owner = await signUp(app, `m118_${++n}`);
  const agent = await mustCreateAgent(app, owner, { persona: "简短。" });
  const g = await group(app, owner, "画", [await signUp(app, `m118_${n}b`), await signUp(app, `m118_${n}c`)]);
  await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: agent.id });
  const make = (kind: "picture" | "tools_off") => db.tx((t) => createWhisper(t, { conversationId: g, ownerId: owner.id, agentId: agent.id, kind, body: { text: "没画这张图。", actions: [] } }));
  return { make };
}

describe("118: the whisper kind picture", () => {
  it("is applied (the last migration or under later ones): a picture whisper is kept, an unknown kind still refused; its Down is declared", async () => {
    expect(await last()).toBe(lastMigration());
    const { make } = await place();
    expect(await make("picture")).toMatchObject({ kind: "picture", body: { text: "没画这张图。", actions: [] } });
    await expect(db.query("update whispers set kind = 'nonsense'")).rejects.toThrow(/whispers_kind_check/);
    expect(DOWN_REMOVES[NAME] ?? "").toMatch(/picture/);
  });

  it("Down deletes the picture whispers and refuses the kind again, other whispers kept; Up allows it again", async () => {
    const { make } = await place();
    await make("picture");
    await make("tools_off");
    try {
      await undoAfter(url, NAME);
      await undoMigration(url, NAME, sure);
      expect(await last()).toBe(BEFORE);
      expect(await kinds()).not.toContain("picture");
      expect(await kinds()).toContain("tools_off");
      await expect(db.query("update whispers set kind = 'picture'")).rejects.toThrow(/whispers_kind_check/);
      await runMigrations(url, { quiet: true });
      expect(await last()).toBe(lastMigration());
      expect(await make("picture")).toMatchObject({ kind: "picture" });
    } finally {
      await runMigrations(url, { quiet: true });
    }
  });
});
