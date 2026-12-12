import { afterAll, describe, expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { undoAfter } from "./helpers/migrations.ts";

/**
 * Migration 128 (a look at creation). Only the greeting has no message. A downgrade may forget an offer, but it must never
 * throw away the record of a picture that was paid for, or give it a real message's number. An ordinary record still has
 * the restriction 093 gave it. A greeting can never have a second attempt, even at a site where redraws are on.
 */
const { app, db } = useApp({ env: SITE_ENV, agentWorker: false });
const url = testDatabaseUrl();
const sure = { quiet: true, confirmed: true } as const;
const NAME = "128_first_looks";

afterAll(async () => {
  await runMigrations(url, { quiet: true });
});

describe("128: the first picture", () => {
  it("only a greeting can take zero and a recorded charge prevents undo until the record is gone", async () => {
    const owner = await signUp(app, "m128");
    const agent = await mustCreateAgent(app, owner);
    const write = (seq: number, n: number, greeting: boolean) => db.query(
      `insert into image_generations (owner_id, agent_id, conversation_id, trigger_seq, n, greeting, requester_id, state, model, price_version, reserved_micro, free_micro, closed_at)
       values ($1, $2, $3, $4, $5, $6, $1, 'captured', 'm', '1', 25000000, 25000000, now())`,
      [owner.id, agent.id, agent.conversationId, seq, n, greeting],
    );
    await expect(write(0, 1, false)).rejects.toThrow(/check|violates/);
    await expect(write(1, 1, true)).rejects.toThrow(/check|violates/);
    await expect(write(0, 2, true)).rejects.toThrow(/check|violates/);
    await write(1, 1, false);
    await write(0, 1, true);
    expect(DOWN_REMOVES[NAME]).toMatch(/REFUSES/);
    try {
      await undoAfter(url, NAME);
      await expect(undoMigration(url, NAME, sure)).rejects.toThrow(/128 Down refused/);
      expect((await db.query("select 1 from image_generations where state = 'captured'")).rowCount).toBe(2);
      await db.query("delete from image_generations where greeting");
      await undoMigration(url, NAME, sure);
      await expect(db.query("update image_generations set trigger_seq = 0")).rejects.toThrow(/check|violates/);
      await runMigrations(url, { quiet: true });
      expect((await db.query("select 1 from image_generations where not greeting and trigger_seq = 1")).rowCount).toBe(1);
    } finally {
      await runMigrations(url, { quiet: true });
    }
  });
});
