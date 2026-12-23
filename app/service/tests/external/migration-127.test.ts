import { afterAll, describe, expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../../src/migrate.ts";
import { signUp } from "../helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { testDatabaseUrl } from "../helpers/env.ts";
import { useApp } from "../helpers/harness.ts";
import { lastMigration, migrationBefore, undoAfter } from "../helpers/migrations.ts";

/**
 * Migration 127 (docs/design/2026-12-12-dsh-native-session.md, third review ruling 1): `external_desk_turns`, the receipts of the desk
 * turns a plugin recorded — one row per binding (connection), Agent, turn and continuation, holding a hash of both texts, the seqs the
 * turn was stored as, its session (the part of the turn before its first `/`, what tells a new desk session) and when it ended. Its Down
 * REFUSES while a receipt or a message said at the desk is kept (code review 2026-12-12, finding 1); otherwise it drops the table and nothing
 * else; its Up again starts empty. Through the real runner on this database; whatever happens, the last step puts every migration back.
 */
const { app, db } = useApp({ agentWorker: false, env: SITE_ENV });
const url = testDatabaseUrl();
const sure = { quiet: true, confirmed: true } as const;
const NAME = "127_external_desk_turns";
const BEFORE = migrationBefore(NAME);

afterAll(async () => {
  await runMigrations(url, { quiet: true });
});

const last = async () => (await db.query<{ name: string }>("select name from pgmigrations order by run_on desc, id desc limit 1")).rows[0]!.name;
const table = async () => ((await db.query("select 1 from information_schema.tables where table_name = 'external_desk_turns'")).rowCount ?? 0) > 0;

/** An external Agent of a new owner's on a connection of theirs, as 103's tables hold one: the Agent and the connection. */
async function binding(): Promise<{ agentId: string; connectionId: string; conversationId: string }> {
  const owner = await signUp(app, `m127x${Math.floor(Math.random() * 1e9)}`);
  const made = (await mustCreateAgent(app, owner)) as { id: string; conversationId: string };
  const c = await db.query<{ id: string }>("insert into external_connections (owner_id, kind, machine, public_key) values ($1, 'plugin', 'laptop', 'pk') returning id", [owner.id]);
  await db.query("update agents set producer = 'external', model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [made.id]);
  await db.query(
    "insert into external_agents (agent_id, connection_id, product, family, route, billing, billing_seen, form) values ($1, $2, 'deepseek_harness', 'local', 'plugin', 'subscription', 'unknown', 'full')",
    [made.id, c.rows[0]!.id],
  );
  return { agentId: made.id, connectionId: c.rows[0]!.id, conversationId: made.conversationId };
}
const receipt = (b: { agentId: string; connectionId: string }, turn: string, more: number, session: string, hash = "a".repeat(64)) =>
  db.query("insert into external_desk_turns (connection_id, agent_id, turn, more, session, hash, seqs, ended_at) values ($1, $2, $3, $4, $5, $6, '{1,2}', now())", [
    b.connectionId,
    b.agentId,
    turn,
    more,
    session,
    hash,
  ]);

describe("127: the receipts of desk turns", () => {
  it("applied: one row per binding, Agent, turn and continuation; its session is the turn's part before the first `/`; its Down REFUSES while a receipt or a desk message is kept, else drops the table and nothing else; Up again starts empty", async () => {
    expect(await last()).toBe(lastMigration());
    expect(DOWN_REMOVES[NAME]).toMatch(/external_desk_turns/);
    expect(DOWN_REMOVES[NAME]).toMatch(/REFUSES/);
    const b = await binding();
    await receipt(b, "s1/t1", 0, "s1");
    await receipt(b, "s1/t1", 1, "s1");
    await expect(receipt(b, "s1/t1", 0, "s1")).rejects.toThrow(/external_desk_turns_pkey/);
    await expect(receipt(b, "s1/t2", 0, "s2")).rejects.toThrow(/external_desk_turns/);
    await expect(receipt(b, "s1/t3", -1, "s1")).rejects.toThrow(/external_desk_turns/);
    try {
      await undoAfter(url, NAME);
      // (A plain hash and nothing else, until a hash of words is made with a key: words_alone.)
      await expect(receipt(b, "s1/t4", 0, "s1", "not a hash")).rejects.toThrow(/external_desk_turns/);
      // REFUSED while a receipt is kept: the plugin would have its recorded turns taken again by a site with 127 back.
      await expect(undoMigration(url, NAME, sure)).rejects.toThrow(/127 Down refused \(1: receipts\): 2 /);
      expect(await last()).toBe(NAME);
      await db.query("delete from external_desk_turns where agent_id = $1", [b.agentId]);
      // REFUSED while a message said at the desk is kept: the code before 127 would hand it to an errand's opening and search_own_words.
      await db.query(
        `with next as (update conversations set seq = seq + 1 where id = $1 returning seq)
         insert into messages (conversation_id, seq, sender_id, kind, body) select $1, next.seq, $2, 'text', '{"text": "桌面上答的", "desk": true}'::jsonb from next`,
        [b.conversationId, b.agentId],
      );
      await expect(undoMigration(url, NAME, sure)).rejects.toThrow(/127 Down refused \(2: desk messages\): 1 /);
      expect(await last()).toBe(NAME);
      expect(await table()).toBe(true);
      await db.query("delete from messages where conversation_id = $1 and (body -> 'desk') = 'true'::jsonb", [b.conversationId]);
      const before = Number((await db.query<{ n: string }>("select count(*) as n from messages where conversation_id = $1", [b.conversationId])).rows[0]!.n);
      await undoMigration(url, NAME, sure);
      expect(await last()).toBe(BEFORE);
      expect(await table()).toBe(false);
      // The Agent, its binding and its messages stay.
      expect((await db.query("select 1 from external_agents where agent_id = $1", [b.agentId])).rowCount).toBe(1);
      expect(Number((await db.query<{ n: string }>("select count(*) as n from messages where conversation_id = $1", [b.conversationId])).rows[0]!.n)).toBe(before);
      await runMigrations(url, { quiet: true });
      expect(await last()).toBe(lastMigration());
      expect((await db.query("select 1 from external_desk_turns")).rowCount).toBe(0);
    } finally {
      await runMigrations(url, { quiet: true });
    }
  }, 120_000);
});
