import { afterAll, describe, expect, it } from "vitest";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { unreadTotal } from "../src/sync/unread.ts";
import { signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { lastMigration, migrationBefore, undoAfter } from "./helpers/migrations.ts";

/**
 * Migration 113 (Agent friends, step A task 1): `agent_friendships` — one row per unordered pair of Agents, the consent to free chat and
 * its pair chat — and the four columns a friend-chat run carries (`agent_runs.friendship_id`, `friendship_revision`, `opener`,
 * `opener_key`). Its Down ends what is under way (queued and running friend-chat runs cancelled), makes every pair chat left by its
 * members (nobody is shown a conversation the older code cannot draw) and drops the table and the columns. Through the real runner on this
 * database; whatever happens, the last step puts every migration back. The chain around it is read from the folder.
 */
const { app, db } = useApp({ env: { ...SITE_ENV }, agentWorker: false });
const url = testDatabaseUrl();
const sure = { quiet: true, confirmed: true } as const;
const NAME = "113_agent_friendships";
const BEFORE = migrationBefore(NAME);

afterAll(async () => {
  await runMigrations(url, { quiet: true });
});

const last = async () => (await db.query<{ name: string }>("select name from pgmigrations order by run_on desc, id desc limit 1")).rows[0]!.name;
const hasTable = async () => (await db.query<{ t: string | null }>("select to_regclass('public.agent_friendships')::text as t")).rows[0]!.t !== null;
const runColumns = async () =>
  (
    await db.query<{ column_name: string }>(
      "select column_name from information_schema.columns where table_schema = 'public' and table_name = 'agent_runs' and column_name in ('friendship_id', 'friendship_revision', 'opener', 'opener_key') order by column_name",
    )
  ).rows.map((r) => r.column_name);

async function twoAgents(tag: string) {
  const a = await signUp(app, `m94_a_${tag}`);
  const b = await signUp(app, `m94_b_${tag}`);
  const x = (await mustCreateAgent(app, a, { handle: `m94x${tag}`, name: "朵朵", model: { source: "site", id: "fast" } })) as { id: string };
  const y = (await mustCreateAgent(app, b, { handle: `m94y${tag}`, name: "团子", model: { source: "site", id: "fast" } })) as { id: string };
  const [lo, hi] = x.id < y.id ? [x.id, y.id] : [y.id, x.id];
  return { a, b, x, y, lo, hi };
}

/** A live friendship with its pair chat, written as the code writes it (the rows only). */
async function seedLive(p: Awaited<ReturnType<typeof twoAgents>>): Promise<{ id: string; conversationId: string }> {
  const conv = (await db.query<{ id: string }>("insert into conversations (type, creator_id) values ('agent_social', $1) returning id", [p.x.id])).rows[0]!.id;
  await db.query(
    `insert into memberships (conversation_id, principal_id, role, joined_seq)
     values ($1, $2, 'speaker', 0), ($1, $3, 'speaker', 0), ($1, $4, 'observer', 0), ($1, $5, 'observer', 0)`,
    [conv, p.x.id, p.y.id, p.a.id, p.b.id],
  );
  const f = await db.query<{ id: string }>(
    `insert into agent_friendships (lo_id, hi_id, state, asked_by, asked_by_person, accepted_at, accepted_how, conversation_id)
     values ($1, $2, 'live', $3, $4, now(), 'setting', $5) returning id`,
    [p.lo, p.hi, p.x.id, p.a.id, conv],
  );
  return { id: f.rows[0]!.id, conversationId: conv };
}

describe("113: Agent friendships", () => {
  it("is applied; the table holds one row a pair, lower id first, and its shape checks hold; a run carries its friendship; its Down is declared", async () => {
    expect(await last()).toBe(lastMigration());
    expect(await hasTable()).toBe(true);
    expect(await runColumns()).toEqual(["friendship_id", "friendship_revision", "opener", "opener_key"]);
    const p = await twoAgents("shape");
    const row = "insert into agent_friendships (lo_id, hi_id, state, asked_by, asked_by_person, until) values ($1, $2, 'requested', $3, $4, now() + interval '7 days')";
    await db.query(row, [p.lo, p.hi, p.x.id, p.a.id]);
    // One row a pair; never the pair the other way round; a request has an end; an ended row says why; a live one has its chat.
    await expect(db.query(row, [p.lo, p.hi, p.x.id, p.a.id])).rejects.toThrow(/unique|duplicate/);
    await expect(db.query(row, [p.hi, p.lo, p.x.id, p.a.id])).rejects.toThrow(/check/);
    await expect(db.query("update agent_friendships set until = null where lo_id = $1", [p.lo])).rejects.toThrow(/check/);
    await expect(db.query("update agent_friendships set state = 'ended' where lo_id = $1", [p.lo])).rejects.toThrow(/check/);
    await expect(db.query("update agent_friendships set state = 'live', accepted_how = 'approved' where lo_id = $1", [p.lo])).rejects.toThrow(/check/);
    await expect(db.query("update agent_friendships set asked_by = $2 where lo_id = $1", [p.lo, p.a.id])).rejects.toThrow(/check/);
    // A turn waiting is all three of who, what and when, and its speaker is one of the two.
    await expect(db.query("update agent_friendships set turn_agent = $2 where lo_id = $1", [p.lo, p.x.id])).rejects.toThrow(/check/);
    await expect(db.query("update agent_friendships set turn_agent = $2, turn_kind = 'hello', turn_at = now() where lo_id = $1", [p.lo, p.a.id])).rejects.toThrow(/check/);
    await db.query("update agent_friendships set turn_agent = $2, turn_kind = 'hello', turn_at = now() where lo_id = $1", [p.lo, p.x.id]);
    // An opener's key is taken once.
    const key = "11111111-1111-4111-8111-111111111111";
    const run = "insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, opener, opener_key) select 'reply', conversation_id, agent_id, $2, 'cancelled', 'proactive', 'hello', $3 from agent_conversations where agent_id = $1";
    await db.query(run, [p.x.id, p.a.id, key]);
    await expect(db.query(run, [p.x.id, p.a.id, key])).rejects.toThrow(/unique|duplicate/);
    await expect(db.query("update agent_runs set opener = 'other' where opener_key = $1", [key])).rejects.toThrow(/check/);
    const removes = DOWN_REMOVES[NAME] ?? "";
    expect(removes).toMatch(/agent_friendships/);
    expect(removes).toMatch(/friend chat/);
    expect(removes).toMatch(/friendship_id/);
  });

  it("Down: friend-chat runs under way are cancelled, every pair chat is left by its members, the table and the columns go; Up again brings back the empty table; nothing else changes", async () => {
    const p = await twoAgents("down");
    const f = await seedLive(p);
    const queued = (
      await db.query<{ id: string }>(
        "insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, lane, friendship_id, friendship_revision, opener) values ('reply', $1, $2, $3, 'queued', 'proactive', $4, 1, 'hello') returning id",
        [f.conversationId, p.x.id, p.a.id, f.id],
      )
    ).rows[0]!.id;
    const ownRuns = async () => (await db.query<{ n: string }>("select count(*) as n from agent_runs where agent_id = $1 and conversation_id <> $2", [p.x.id, f.conversationId])).rows[0]!.n;
    const before = await ownRuns();
    try {
      await undoAfter(url, NAME);
      await undoMigration(url, NAME, sure);
      expect(await last()).toBe(BEFORE);
      expect(await hasTable()).toBe(false);
      // Postgres resolves all the tables even for a reader with no unread tail. Exercise both forms while 113 is down:
      // sync takes the individual counts with the number, a push takes the number alone.
      for (const entries of [true, false]) expect((await unreadTotal(db, p.a.id, app.deps.config, entries)).total).toBe(0);
      expect(await runColumns()).toEqual([]);
      expect((await db.query("select status, error from agent_runs where id = $1", [queued])).rows).toEqual([{ status: "cancelled", error: null }]);
      // Nobody is in the pair chat any more (its rows stay: nothing of what was said is deleted).
      expect((await db.query("select 1 from memberships where conversation_id = $1 and left_seq is null", [f.conversationId])).rowCount).toBe(0);
      expect((await db.query("select 1 from conversations where id = $1", [f.conversationId])).rowCount).toBe(1);
      expect(await ownRuns()).toBe(before);
      await runMigrations(url, { quiet: true });
      expect(await last()).toBe(lastMigration());
      expect(await hasTable()).toBe(true);
      expect((await db.query("select 1 from agent_friendships")).rowCount).toBe(0);
      expect(await runColumns()).toHaveLength(4);
    } finally {
      await runMigrations(url, { quiet: true });
    }
    expect(await last()).toBe(lastMigration());
  }, 120_000);
});
