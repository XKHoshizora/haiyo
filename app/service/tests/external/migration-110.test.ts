import { afterAll, describe, expect, it } from "vitest";
import { standingSql } from "../../src/agents/external/kind.ts";
import { formOf } from "../../src/agents/external/profile.ts";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../../src/migrate.ts";
import { signUp } from "../helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { testDatabaseUrl } from "../helpers/env.ts";
import { useApp } from "../helpers/harness.ts";
import { lastMigration, migrationBefore, undoAfter } from "../helpers/migrations.ts";

/**
 * Migration 110 (wiring 2026-12-08 "Form", as changed 2026-12-07; design §4.5): Claude Code on a subscription earns `full` from the E1
 * addendum. New Agents take it from `FORMS`; the Up moves the ones made before (`owner_only`) with it, and touches no Agent of another
 * product or billing, nor another form; the Down puts every Claude Code Agent on a subscription back in `owner_only`, as the code before
 * it made them. Through the real runner on this database, populated; whatever happens, the last step puts every migration back.
 */
const { app, db } = useApp({ agentWorker: false, env: SITE_ENV });
const url = testDatabaseUrl();
const sure = { quiet: true, confirmed: true } as const;
const NAME = "110_external_claude_full";
const BEFORE = migrationBefore(NAME);

afterAll(async () => {
  await runMigrations(url, { quiet: true });
});

const last = async () => (await db.query<{ name: string }>("select name from pgmigrations order by run_on desc, id desc limit 1")).rows[0]!.name;
let n = 0;

/** An external Agent of a new owner's (one Agent each: no tier limit meets it), as migration 103's tables hold one. Its id. */
async function externalAgent(product: string, billing: string, form: string, choice: string | null = null): Promise<string> {
  const owner = await signUp(app, `m110${++n}x${Math.floor(Math.random() * 1e6)}`);
  const made = (await mustCreateAgent(app, owner)) as { id: string };
  await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [made.id]);
  const c = (await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key) values ($1, 'connector', 'laptop', 'pk') returning id", [owner.id])).rows[0]!.id;
  await db.query(
    "insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form, context_choice) values ($1, $2, $3, 'local', 'cli', $4, 'unknown', $5, $6)",
    [made.id, c, product, billing, form, choice],
  );
  return made.id;
}
const forms = async (ids: string[]) =>
  (await db.query<{ id: string; form: string }>("select agent_id as id, form from external_agents where agent_id = any($1::uuid[])", [ids])).rows.reduce<Record<string, string>>(
    (o, r) => ({ ...o, [r.id]: r.form }),
    {},
  );
const standing = async (id: string) => (await db.query<{ s: { form: string } }>(`select ${standingSql("$1::uuid")} as s`, [id])).rows[0]!.s;

describe("110: Claude Code on a subscription in the full form", () => {
  it("FORMS gives it to a new Agent; the Up moves the ones made in owner_only and nothing else; the Down puts every one back", async () => {
    expect(formOf("claude_code", "subscription")).toBe("full");
    expect(DOWN_REMOVES[NAME]).toMatch(/owner_only/);
    expect(await last()).toBe(lastMigration());
    // Made under this code: Claude Code on a subscription is full. Beside it, what neither step may touch: another product, another
    // billing, another form (the unconfined one, with its owner's choice).
    const made = await externalAgent("claude_code", "subscription", "full");
    const key = await externalAgent("claude_code", "key", "full");
    const unconfined = await externalAgent("claude_code", "subscription", "unconfined", "all");
    try {
      await undoAfter(url, NAME);
      // (Another product's Agent made once the later migrations are undone: 125's Down refuses while one is not deleted.)
      const codex = await externalAgent("codex", "subscription", "full");
      await undoMigration(url, NAME, sure);
      expect(await last()).toBe(BEFORE);
      // The Down: Claude Code on a subscription back in 仅主人, also the one made after the Up; the others as they were.
      expect(await forms([made, codex, key, unconfined])).toEqual({ [made]: "owner_only", [codex]: "full", [key]: "full", [unconfined]: "unconfined" });
      // Made before 110 (as the code before it made them), and another product in 仅主人 the Up must leave.
      const before = await externalAgent("claude_code", "subscription", "owner_only");
      const codexOwnerOnly = await externalAgent("codex", "subscription", "owner_only");
      await runMigrations(url, { quiet: true });
      expect(await last()).toBe(lastMigration());
      expect(await forms([made, before, codex, codexOwnerOnly, key, unconfined])).toEqual({
        [made]: "full",
        [before]: "full",
        [codex]: "full",
        [codexOwnerOnly]: "owner_only",
        [key]: "full",
        [unconfined]: "unconfined",
      });
      // What every path reads (THE standing expression): the full form.
      expect((await standing(before)).form).toBe("full");
    } finally {
      await runMigrations(url, { quiet: true });
    }
  }, 120_000);
});
