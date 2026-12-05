import { readFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { insertMessage } from "../src/messages/model.ts";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { signUp } from "./helpers/actors.ts";
import { mustCreateAgent } from "./helpers/agents.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { lastMigration, undoAfter } from "./helpers/migrations.ts";

/**
 * Migration 081 (several attachments in one message, design 2026-12-01 §2): `message_file_names(body)` and its trigram index (built
 * without `concurrently`, inside the deploy's one transaction), 007's index kept, `agent_runs.attachment_coverage`,
 * `messages.client_fingerprint` and the table `attachment_expiries`. Its Down drops them all and nothing else. Through the real
 * runner on this database; whatever happens, the last step puts every migration back.
 */
const { app, db } = useApp({ agentWorker: false });
const url = testDatabaseUrl();
const sure = { quiet: true, confirmed: true } as const;
const NAME = "081_message_files";
/** The migration applied after it (the errands' milestone 2): taken back first, put back with it. */
const AFTER = "084_errands_m2";
afterAll(async () => {
  await runMigrations(url, { quiet: true });
});

const last = async () => (await db.query<{ name: string }>("select name from pgmigrations order by run_on desc, id desc limit 1")).rows[0]!.name;
/** The two last migrations applied, the last first. */
const lastTwo = async () => (await db.query<{ name: string }>("select name from pgmigrations order by run_on desc, id desc limit 2")).rows.map((r) => r.name);
const column = async (table: string, name: string) =>
  (await db.query<{ data_type: string; is_nullable: string }>("select data_type, is_nullable from information_schema.columns where table_schema = 'public' and table_name = $1 and column_name = $2", [table, name])).rows[0] ?? null;
const relation = async (name: string) => (await db.query<{ t: string | null }>("select to_regclass($1)::text as t", [`public.${name}`])).rows[0]!.t !== null;
const fn = async () => ((await db.query("select 1 from pg_proc where proname = 'message_file_names'")).rowCount ?? 0) > 0;
/** What 081 adds, as one comparable picture. */
const picture = async () => ({
  coverage: await column("agent_runs", "attachment_coverage"),
  fingerprint: await column("messages", "client_fingerprint"),
  expiries: await relation("attachment_expiries"),
  index: await relation("messages_file_names_trgm_idx"),
  fn: await fn(),
  old007: await relation("messages_attachment_name_trgm_idx"),
});
const UP = { coverage: { data_type: "jsonb", is_nullable: "YES" }, fingerprint: { data_type: "text", is_nullable: "YES" }, expiries: true, index: true, fn: true, old007: true };
const DOWN = { coverage: null, fingerprint: null, expiries: false, index: false, fn: false, old007: true };

/** The file's Up section, as the runner reads it. */
const upSql = (): string => {
  const text = readFileSync(new URL(`../migrations/${NAME}.sql`, import.meta.url), "utf8");
  return text.split("-- Down Migration")[0]!.replace("-- Up Migration", "");
};

describe("081: the files' names, the coverage record, the fingerprint and the tombstones", () => {
  it("is applied, under the migrations after it (082, 083, …: the folder's), and has added everything; its Down is declared (the lines, the fingerprints, the tombstones)", async () => {
    expect(await last()).toBe(lastMigration());
    expect((await db.query("select 1 from pgmigrations where name = $1", [NAME])).rowCount).toBe(1);
    expect(await picture()).toEqual(UP);
    const removes = DOWN_REMOVES[NAME] ?? "";
    expect(removes).toMatch(/attachment_coverage/);
    expect(removes).toMatch(/client_fingerprint/);
    expect(removes).toMatch(/attachment_expiries/);
    expect(removes).toMatch(/message_file_names/);
  });

  it("tombstones: one per attachment id, conversation and uploader required, expired_at defaults to now", async () => {
    const owner = await signUp(app, "m81_tomb");
    const agent = (await mustCreateAgent(app, owner)) as { conversationId: string };
    const id = "11111111-1111-4111-8111-111111111111";
    await db.query("insert into attachment_expiries (attachment_id, conversation_id, uploader_id) values ($1, $2, $3)", [id, agent.conversationId, owner.id]);
    const row = (await db.query<{ fresh: boolean }>("select expired_at > now() - interval '1 minute' as fresh from attachment_expiries where attachment_id = $1", [id])).rows[0];
    expect(row).toEqual({ fresh: true });
    await expect(db.query("insert into attachment_expiries (attachment_id, conversation_id, uploader_id) values ($1, $2, $3)", [id, agent.conversationId, owner.id])).rejects.toThrow();
    await expect(db.query("insert into attachment_expiries (attachment_id, conversation_id) values ($1, $2)", ["22222222-2222-4222-8222-222222222222", agent.conversationId])).rejects.toThrow();
  });

  it("Down drops what it added and nothing else; Up works inside a transaction that rolls back (nothing stays); Up again on a table holding old rows names them, and an album by its second name", async () => {
    const owner = await signUp(app, "m81_owner");
    const agent = (await mustCreateAgent(app, owner)) as { conversationId: string };
    const conv = agent.conversationId;
    const att = (n: number) => ({ id: `00000000-0000-4000-8000-00000000000${n}`, name: `doc-${n}.pdf`, size: n, inline: false, mime: "application/pdf" });
    try {
      // What was applied after it, taken back first, newest first.
      await undoAfter(url, NAME);
      expect(await last()).toBe(NAME);
      await undoMigration(url, NAME, sure);
      expect(await last()).toBe("080_name_changed_at");
      expect(await picture()).toEqual(DOWN);

      // Rows the code before 081 wrote: a text and a file. An album, as SQL fixtures write one (step 0 has no writer).
      const text = await db.tx((t) => insertMessage(t, conv, owner.id, "text", { text: "纯文字" }, null));
      const file = await db.tx((t) => insertMessage(t, conv, owner.id, "file", { text: "说明", attachment: att(1) }, null));
      const album = await db.tx((t) => insertMessage(t, conv, owner.id, "file", { text: "两份", attachments: [att(2), att(3)] }, null));

      // The Up section inside a transaction that is rolled back: it runs (no statement a transaction cannot hold, such as an index
      // built `concurrently`), and leaves nothing. On a failure the transaction is rolled back before the client goes back to the pool.
      const client = await db.pool.connect();
      try {
        await client.query("begin");
        try {
          await client.query(upSql());
        } finally {
          await client.query("rollback");
        }
      } finally {
        client.release();
      }
      expect(await picture()).toEqual(DOWN);

      await runMigrations(url, { quiet: true });
      expect(await last()).toBe(lastMigration());
      expect(await picture()).toEqual(UP);
      const names = await db.query<{ seq: string; names: string | null }>(
        "select seq::text, message_file_names(body) as names from messages where conversation_id = $1 and seq = any($2::bigint[]) order by seq",
        [conv, [text.seq, file.seq, album.seq]],
      );
      expect(names.rows.map((r) => r.names)).toEqual([null, "doc-1.pdf", "doc-2.pdf\x1fdoc-3.pdf"]);
      const hit = await db.query<{ seq: string }>("select seq::text from messages where conversation_id = $1 and message_file_names(body) ilike '%doc-3%'", [conv]);
      expect(hit.rows.map((r) => Number(r.seq))).toEqual([album.seq]);
      // The index is the function's, with trigram ops (what search.ts will match on).
      const def = (await db.query<{ indexdef: string }>("select indexdef from pg_indexes where indexname = 'messages_file_names_trgm_idx'")).rows[0]!.indexdef;
      expect(def).toMatch(/gin \(message_file_names\(body\) gin_trgm_ops\)/);
    } finally {
      await runMigrations(url, { quiet: true });
    }
  }, 120_000);
});
