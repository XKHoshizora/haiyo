import { afterAll, describe, expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../../src/migrate.ts";
import { signUp, type Actor } from "../helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { testDatabaseUrl } from "../helpers/env.ts";
import { useApp } from "../helpers/harness.ts";
import { lastMigration, migrationBefore, undoAfter } from "../helpers/migrations.ts";

/**
 * Migration 125 (docs/design/2026-12-10-connector-several-products.md §2, Order step 1): `external_connections.product`, the product a
 * connection is bound to at pairing — one of §9's products only; never changed; any row a writer makes without naming one is Claude
 * Code's. Its Up reads each connection there is from its Agents (review BLOCK 1: the schema before allowed a Codex Agent on a live
 * connection): the product they are all of; none, Claude Code's; Agents of two products on one connection refuse the Up, nothing changed.
 * Its Down (review BLOCK 2) refuses while a live connection is bound to another product, or while an Agent of another product is not
 * deleted — its connection revoked or not (the code before 125 would pair it again as Claude Code's) — and otherwise drops the column.
 * Through the real runner on this database, populated; whatever happens, the last step puts every migration back.
 */
const { app, db } = useApp({ agentWorker: false, env: SITE_ENV });
const url = testDatabaseUrl();
const sure = { quiet: true, confirmed: true } as const;
const NAME = "125_external_connection_product";
const BEFORE = migrationBefore(NAME);

afterAll(async () => {
  await runMigrations(url, { quiet: true });
});

const last = async () => (await db.query<{ name: string }>("select name from pgmigrations order by run_on desc, id desc limit 1")).rows[0]!.name;
const column = async (t: string, c: string) => ((await db.query("select 1 from information_schema.columns where table_name = $1 and column_name = $2", [t, c])).rowCount ?? 0) > 0;
const productOf = async (id: string) => (await db.query<{ product: string }>("select product from external_connections where id = $1", [id])).rows[0]!.product;
let n = 0;
const person = (): Promise<Actor> => signUp(app, `m125x${++n}x${Math.floor(Math.random() * 1e9)}`);
/** A connection of `owner`'s, naming `product` when given (only once 125 is applied). Its id. */
const connection = async (owner: Actor, product?: string) =>
  (
    await db.query<{ id: string }>(
      product === undefined
        ? "insert into external_connections (owner_id, kind, machine, public_key) values ($1, 'connector', 'laptop', 'pk') returning id"
        : "insert into external_connections (owner_id, kind, machine, public_key, product) values ($1, 'connector', 'laptop', 'pk', $2) returning id",
      product === undefined ? [owner.id] : [owner.id, product],
    )
  ).rows[0]!.id;
/** An external Agent of `owner`'s, of `product`, on connection `connectionId` (as 103's tables hold one). Its id. */
async function externalAgent(owner: Actor, connectionId: string, product: string): Promise<string> {
  const made = (await mustCreateAgent(app, owner)) as { id: string };
  await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [made.id]);
  await db.query("insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form) values ($1, $2, $3, 'local', 'cli', 'subscription', 'unknown', 'owner_only')", [
    made.id,
    connectionId,
    product,
  ]);
  return made.id;
}

describe("125: the product a connection is bound to", () => {
  it("a connection made naming none is Claude Code's; only §9's products; never changed; the Down refuses while a live connection or an Agent not deleted is of another product (revoked or not), else drops it", async () => {
    expect(DOWN_REMOVES[NAME]).toMatch(/REFUSES/);
    expect(await last()).toBe(lastMigration());
    const owner = await person();
    const before = await connection(owner);
    expect(await productOf(before)).toBe("claude_code");
    await expect(connection(owner, "word")).rejects.toThrow(/external_connections_product_check/);
    const codex = await connection(owner, "codex");
    expect(await productOf(codex)).toBe("codex");
    await expect(db.query("update external_connections set product = 'codex' where id = $1", [before])).rejects.toThrow(/product never changes/);
    // Writing the same product again is no change.
    await db.query("update external_connections set product = 'claude_code', label = 'x' where id = $1", [before]);
    // A Codex Agent on its connection, as the pairing route makes one.
    const codexAgent = await externalAgent(owner, codex, "codex");
    try {
      await undoAfter(url, NAME);
      await expect(undoMigration(url, NAME, sure)).rejects.toThrow(/125 down refused: 1 live connection\(s\).*1 Agent\(s\)/);
      expect(await last()).toBe(NAME);
      expect(await productOf(codex)).toBe("codex");
      // Disconnected (revoked): the Agent stays, and the code before 125 would pair it again as Claude Code's — still refused.
      await db.query("update external_connections set revoked_at = now() where id = $1", [codex]);
      await expect(undoMigration(url, NAME, sure)).rejects.toThrow(/125 down refused: 0 live connection\(s\).*1 Agent\(s\)/);
      expect(await last()).toBe(NAME);
      // The Agent deleted: nothing holds the Down back.
      await db.query("update agents set deleted_at = now() where principal_id = $1", [codexAgent]);
      await undoMigration(url, NAME, sure);
      expect(await last()).toBe(BEFORE);
      expect(await column("external_connections", "product")).toBe(false);
      await runMigrations(url, { quiet: true });
      expect(await last()).toBe(lastMigration());
      // Up again: a connection with no Agent is Claude Code's; one whose Agents are all of a product is of that one (a deleted one too).
      expect([await productOf(before), await productOf(codex)]).toEqual(["claude_code", "codex"]);
    } finally {
      await runMigrations(url, { quiet: true });
    }
  }, 120_000);

  it("Up from the state before it (review BLOCK 1): each connection takes its Agents' product when they are all of one, else Claude Code's; Agents of two products on one connection refuse it — the count said, no id, nothing changed", async () => {
    expect(await last()).toBe(lastMigration());
    // 125 undone first (nothing here holds its Down back): the rows below are made as the schema before 125 held them.
    const mixedAgents: string[] = [];
    try {
      await undoAfter(url, NAME);
      await undoMigration(url, NAME, sure);
      expect(await last()).toBe(BEFORE);
      // A Codex Agent on a live connection (as agents-migration.test.ts builds one under 103): the Up must not bind it to Claude Code.
      const a = await person();
      const codexLive = await connection(a);
      const codexAgent = await externalAgent(a, codexLive, "codex");
      // Two Agents of one product on one connection.
      const b = await person();
      const grokTwo = await connection(b);
      await externalAgent(b, grokTwo, "grok");
      await externalAgent(b, grokTwo, "grok");
      // A Claude Code Agent; and a connection with none.
      const c = await person();
      const claude = await connection(c);
      await externalAgent(c, claude, "claude_code");
      const empty = await connection(c);
      // Agents of two products on one connection: no product is true of it.
      const d = await person();
      const mixed = await connection(d);
      await externalAgent(d, mixed, "claude_code");
      mixedAgents.push(await externalAgent(d, mixed, "codex"));
      const refused = await runMigrations(url, { quiet: true }).then(
        () => null,
        (e: unknown) => String((e as Error).message),
      );
      expect(refused).toMatch(/125 up refused: 1 connection\(s\) have Agents of more than one product/);
      expect(refused).not.toContain(mixed);
      expect(refused).not.toContain(mixedAgents[0]);
      expect(await last()).toBe(BEFORE);
      expect(await column("external_connections", "product")).toBe(false);
      // The mixed connection's other Agent gone: the Up runs, each connection bound to what its Agents are.
      await db.query("delete from external_agents where agent_id = any($1::uuid[])", [mixedAgents]);
      await runMigrations(url, { quiet: true });
      expect(await last()).toBe(lastMigration());
      expect([await productOf(codexLive), await productOf(grokTwo), await productOf(claude), await productOf(empty), await productOf(mixed)]).toEqual([
        "codex",
        "grok",
        "claude_code",
        "claude_code",
        "claude_code",
      ]);
      // Never changed afterwards: the fill came before the trigger.
      await expect(db.query("update external_connections set product = 'claude_code' where id = $1", [codexLive])).rejects.toThrow(/product never changes/);
      expect((await db.query("select product from external_agents where agent_id = $1", [codexAgent])).rows).toEqual([{ product: "codex" }]);
    } finally {
      // Whatever failed above, the chain is put back: the one state that refuses the Up is undone first.
      if (mixedAgents.length > 0 && !(await column("external_connections", "product"))) {
        await db.query("delete from external_agents where agent_id = any($1::uuid[])", [mixedAgents]);
      }
      await runMigrations(url, { quiet: true });
    }
  }, 120_000);
});
