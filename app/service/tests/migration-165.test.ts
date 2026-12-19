import { expect, it, vi } from "vitest";
import { recordSession } from "../src/admin/sessions.ts";
import { readSummary, writeSummary } from "../src/agents/summary/store.ts";
import { DOWN_REMOVES, runMigrations, undoMigration } from "../src/migrate.ts";
import { createWhisper, readWhispers } from "../src/whispers/store.ts";
import { api, signUp } from "./helpers/actors.ts";
import { latestRunId, mustCreateAgent, NO_RUN, SITE_ENV } from "./helpers/agents.ts";
import { testDatabaseUrl } from "./helpers/env.ts";
import { useApp } from "./helpers/harness.ts";
import { migrationBefore, undoAfter } from "./helpers/migrations.ts";
import { clearOperators } from "./helpers/operators.ts";

const { app, db } = useApp({ env: SITE_ENV, agentWorker: false });
const url = testDatabaseUrl();
const name = "165_drop_unused_columns";
const quiet = { quiet: true };

// A database taken back from the tip has already run this Down once. Check the historical definitions independently.
const retired = {
  "accounts.others_answers": ["int4", true, null],
  "agent_runs.owner_call_seqs": ["_int8", false, "'{}'::bigint[]"],
  "agent_runs.pending_seq": ["int8", true, null],
  "agent_runs.withheld_notes": ["jsonb", true, null],
  "agents.others_answers": ["int4", true, null],
  "agents.others_budget_micro": ["int8", true, null],
  "agents.proactive_budget_micro": ["int8", false, "70000000"],
  "conversation_summaries.speakers": ["jsonb", true, null],
  "operator_sessions.proof_hash": ["text", true, null],
  "operator_sessions.proof_operation_id": ["uuid", true, null],
  "refused_agent_calls.agent_id": ["uuid", false, null],
  "refused_agent_calls.conversation_id": ["uuid", false, null],
  "refused_agent_calls.seq": ["int8", false, null],
  "whispers.revision": ["int4", false, "0"],
};
async function columns() {
  const { rows } = await db.query(
    `select table_name || '.' || column_name as col, udt_name as type, is_nullable = 'YES' as nullable, column_default as d
       from information_schema.columns where table_schema = 'public'
        and (table_name = 'refused_agent_calls' or table_name || '.' || column_name = any($1::text[]))`,
    [Object.keys(retired)],
  );
  return Object.fromEntries(rows.map(r => [r.col, [r.type, r.nullable, r.d]]));
}

async function checkUp() {
  expect(await columns()).toEqual({});
  expect((await db.query("select to_regclass('public.refused_agent_calls') as t")).rows).toEqual([{ t: null }]);
  expect((await db.query("select name, value, audit_id::int from site_settings")).rows).toEqual([
    { name: "site_numbers", value: { searchPrice: { value: 9000 } }, audit_id: 2 },
  ]);
  expect((await db.query("select body from site_versions where audit_id = 1")).rows).toEqual([{ body: { models: [{ id: "old", tier: "free" }], jobs: {} } }]);
  expect((await db.query("select 1 from call_refusals")).rowCount).toBe(1);
  expect((await db.query("select 1 from operator_sessions where factor_at is not null")).rowCount).toBe(1);
}

async function ordinaryRows(tag: string) {
  const owner = await signUp(app, tag);
  const { id: agentId, conversationId } = await mustCreateAgent(app, owner, { model: { source: "site", id: "fast" } });
  const sent = await api(app, owner, "POST", `/api/conversations/${conversationId}/messages`, { text: tag, clientTxn: tag });
  expect(sent.status).toBe(201);
  expect(await latestRunId(db, conversationId, agentId)).not.toBe(NO_RUN);
  const whisper = await db.tx(t => createWhisper(t, {
    ownerId: owner.id, agentId, conversationId, kind: "memory", body: { text: tag, actions: ["dismiss"] },
  }));
  expect((await readWhispers(db, owner.id, [whisper!.id]))[0]?.id).toBe(whisper!.id);
  const seq = sent.json.message.seq;
  const summary = { fromSeq: seq, uptoSeq: seq, items: { 人物与称呼: [], 说过的事: [], 定下的事: [], 还没解决的: [] } };
  await writeSummary(db, conversationId, agentId, summary);
  expect(await readSummary(db, conversationId, agentId)).toEqual(summary);
  return [conversationId, seq, agentId, owner.id];
}

it("165 removes only the retired storage, restores the empty 164 schema on Down and applies again", async () => {
  try {
    await undoAfter(url, migrationBefore(name));
    expect(await columns()).toEqual(retired);
    await clearOperators(db);
    await db.query(`insert into operator_auth."user" (id, name, email, "emailVerified") values ('m165', 'm165', 'm165@example.test', true)`);
    const operatorId = (await db.query<{ id: string }>("insert into operators (login_id, name, role) values ('m165', 'm165', 'owner') returning id")).rows[0]!.id;
    const session = async (sessionId: string, factor: boolean) => {
      await db.query(`insert into operator_auth.session (id, "expiresAt", token, "updatedAt", "userId") values ($1, now() + interval '1 hour', $1, now(), 'm165')`, [sessionId]);
      await recordSession(db, { sessionId, operatorId, loginAt: null, factor });
    };
    await session("m164", true);
    const message = await ordinaryRows("before165");
    await db.query(`update agent_runs set pending_seq = 1, owner_call_seqs = '{1}', withheld_notes = '[]';
      update agents set others_budget_micro = 1000000, proactive_budget_micro = 2000000, others_answers = 1;
      update accounts set others_answers = 1000;
      update conversation_summaries set speakers = '{}';
      update whispers set revision = 3;
      update operator_sessions set proof_operation_id = gen_random_uuid(), proof_hash = repeat('a', 64);
      insert into site_settings (name, value, audit_id) values ('site_model_overrides', '{"old":{"tier":"free"}}', 1), ('site_numbers', '{"searchPrice":{"value":9000}}', 2);
      insert into site_versions (body, audit_id) values ('{"models":[{"id":"old","tier":"free"}],"jobs":{}}', 1)`);
    await db.query("insert into refused_agent_calls (conversation_id, seq, agent_id) values ($1, $2, $3)", message.slice(0, 3));
    await db.query("insert into call_refusals (conversation_id, seq, agent_id, sender_id, reason) values ($1, $2, $3, $4, 'too_often')", message);

    // Exercise the runner's actual log format so a change cannot silently suppress the warning.
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await runMigrations(url);
      await runMigrations(url);
      expect(warning).toHaveBeenCalledTimes(1);
      expect(warning).toHaveBeenCalledWith(expect.stringContaining("165 permanently"));
    } finally {
      warning.mockRestore();
      log.mockRestore();
    }
    await checkUp();
    await ordinaryRows("after165");
    await session("m165", false);
    expect(DOWN_REMOVES[name]).toMatch(/empty/i);
    await undoAfter(url, name);
    await expect(undoMigration(url, name, quiet)).rejects.toThrow(/--i-understand-this-deletes-data/);
    await expect(undoMigration(url, name, { ...quiet, confirmed: true, nodeEnv: "production" })).rejects.toThrow(/--in-production/);
    await undoMigration(url, name, { ...quiet, confirmed: true });
    expect(await columns()).toEqual(retired);
    expect((await db.query(`select
      (select count(*)::int from agent_runs where pending_seq is null and owner_call_seqs = '{}' and withheld_notes is null) runs,
      (select count(*)::int from agents where others_budget_micro is null and proactive_budget_micro = 70000000 and others_answers is null) agents,
      (select count(*)::int from accounts where others_answers is null) accounts,
      (select count(*)::int from conversation_summaries where speakers is null) summaries,
      (select count(*)::int from whispers where revision = 0) whispers,
      (select count(*)::int from operator_sessions where proof_hash is null and proof_operation_id is null) sessions,
      (select count(*)::int from refused_agent_calls) refusals,
      (select count(*)::int from site_settings where name = 'site_model_overrides') overrides`)).rows).toEqual([
      { runs: 2, agents: 2, accounts: 2, summaries: 2, whispers: 2, sessions: 2, refusals: 0, overrides: 0 },
    ]);
    for (const sql of [
      "update agents set others_budget_micro = 999999", "update agents set proactive_budget_micro = 100000000001",
      "update agents set others_answers = 0", "update accounts set others_answers = 1001",
      "update operator_sessions set proof_operation_id = gen_random_uuid() where factor_at is not null",
      "update operator_sessions set proof_operation_id = gen_random_uuid(), proof_hash = 'bad' where factor_at is not null",
      "update operator_sessions set proof_operation_id = gen_random_uuid(), proof_hash = repeat('a', 64) where factor_at is null",
    ]) await expect(db.query(sql)).rejects.toMatchObject({ code: "23514" });
    expect((await db.query(`select conname::text from pg_constraint where conrelid = 'operator_sessions'::regclass
      and contype = 'c' and pg_get_constraintdef(oid) like '%proof_%' order by 1`)).rows.map(r => r.conname)).toEqual([
      "operator_sessions_check1", "operator_sessions_proof_hash_check", "operator_sessions_proof_whole",
    ]);
    expect((await db.query(`select pg_get_constraintdef(oid) as def from pg_constraint
      where conrelid = 'refused_agent_calls'::regclass and contype in ('f', 'p') order by 1`)).rows).toEqual([
      { def: "FOREIGN KEY (agent_id) REFERENCES principals(id) ON DELETE CASCADE" },
      { def: "FOREIGN KEY (conversation_id, seq) REFERENCES messages(conversation_id, seq) ON DELETE CASCADE" },
      { def: "PRIMARY KEY (conversation_id, seq, agent_id)" },
    ]);
    await runMigrations(url, quiet);
    await checkUp();
  } finally {
    await runMigrations(url, quiet);
    await clearOperators(db);
  }
}, 120_000);
