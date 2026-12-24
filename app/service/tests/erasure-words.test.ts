import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, expect, it } from "vitest";
import { eraseDue, ERASED_NAME, ERASURE_PLAN } from "../src/accounts/erase.ts";
import { DELETION_GRACE_DAYS } from "../src/accounts/withdraw.ts";
import { WAITING_COPY } from "../src/agents/external/waiting.ts";
import { fsBlobStore } from "../src/attachments/blob.ts";
import { sweepMail } from "../src/auth/mailer.ts";
import { readRecord, saidSha256, storeRecord } from "../src/errands/askback.ts";
import { LOCKED_COLUMNS, WORDS_PLAN, wordsStatements } from "../src/words/plan.ts";
import { api, group, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { seedErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { SOCIAL_ON } from "./helpers/social.ts";

/**
 * What an erased account leaves of its WORDS (words/plan.ts `WORDS_PLAN`; docs/design/2026-12-16-public-trial-readiness.md §E). The
 * rows that name a person are the other guard's (account-deletion.test.ts); a row that stays as a shell — a run, an errand — was found
 * still holding a sentence of theirs, so every column that can hold one has its decision here, and the whole database is read after one.
 */
const dir = mkdtempSync(path.join(tmpdir(), "af-words-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const blobs = fsBlobStore(dir);
const { app, db } = useApp({ blobs, env: { ...SITE_ENV, RATE_LIMIT_SCALE: "1000", ERRANDS: JSON.stringify({ enabled: true }) }, config: SOCIAL_ON, agentWorker: false });

async function erase(who: Actor) {
  await db.query("update principals set deletion_requested_at = now() - make_interval(days => $2 + 1) where id = $1", [who.id, DELETION_GRACE_DAYS]);
  await eraseDue({ db, blobs, conversations: app.deps.conversations, log: app.log, config: app.deps.config });
  expect((await db.query("select erased_at from principals where id = $1", [who.id])).rows[0].erased_at).not.toBeNull();
}

/** The tables where `word` is anywhere in a row, read as text: every row, for what is locked is open only here. */
async function holding(word: string): Promise<string[]> {
  const { rows } = await db.query<{ t: string }>("select quote_ident(tablename) as t from pg_tables where schemaname = 'public' order by 1");
  const found: string[] = [];
  for (const { t } of rows) if ((await db.query<{ row: string }>(`select x::text as row from ${t} x`)).rows.some((r) => r.row.includes(word))) found.push(t);
  return found;
}

it("every column that can hold somebody's words has a decision in WORDS_PLAN, for the erasure and for the lock — a new column must decide before it ships", async () => {
  const { rows } = await db.query<{ t: string; c: string; checks: string[] | null }>(
    `select c.table_name as t, c.column_name as c,
            (select array_agg(pg_get_constraintdef(k.oid)) from pg_constraint k join pg_attribute a on a.attrelid = k.conrelid and k.conkey = array[a.attnum]
              where k.contype = 'c' and k.conrelid = ('public.' || quote_ident(c.table_name))::regclass and a.attname = c.column_name) as checks
       from information_schema.columns c join information_schema.tables t using (table_schema, table_name)
      where c.table_schema = 'public' and t.table_type = 'BASE TABLE'
        and c.udt_name in ('text', 'varchar', 'bpchar', 'citext', 'json', 'jsonb', 'bytea', '_text', '_varchar', '_jsonb')`,
  );
  // A column whose own check names every value it can have (`kind in ('a', 'b')`) holds nobody's words.
  const closed = (r: { c: string; checks: string[] | null }) => (r.checks ?? []).some((k) => k.startsWith(`CHECK ((${r.c} = ANY (ARRAY[`));
  const acts = new Map<string, Set<string>>();
  for (const e of ERASURE_PLAN) {
    const table = e.column.split(".")[0]!;
    acts.set(table, (acts.get(table) ?? new Set()).add(e.act));
  }
  const goWhole = (table: string) => [...(acts.get(table) ?? ["none"])].every((a) => a === "delete");
  const open = rows.filter((r) => !closed(r)).map((r) => `${r.t}.${r.c}`);
  const decided = WORDS_PLAN.flatMap((e) => e.columns.map((c) => `${e.table}.${c}`));
  expect(decided.filter((c, i) => decided.indexOf(c) !== i)).toEqual([]);
  expect({ undecided: open.filter((c) => !decided.includes(c)).sort(), notInSchema: decided.filter((c) => !open.includes(c)).sort() }).toEqual({ undecided: [], notInSchema: [] });
  for (const e of WORDS_PLAN) {
    expect([e.table, e.columns, e.why.length > 0, e.sql !== undefined]).toEqual([e.table, e.columns, true, e.act === "clear"]);
    // A table that goes whole says so, and no other does.
    expect([e.table, e.columns, e.act === "whole"]).toEqual([e.table, e.columns, goWhole(e.table)]);
    expect([e.table, e.columns, e.lock]).toEqual([e.table, e.columns, expect.stringMatching(/^(locked|stays, because .{8,})$/)]);
  }
  // What stays readable of words that are not somebody's name or an Agent's public line would be here by mistake: these columns are locked.
  for (const c of ["messages.body", "owner_notes.text", "agent_notes.text", "whispers.body", "agents.persona", "conversation_summaries.text", "memory_changes.ops"]) expect(LOCKED_COLUMNS).toContain(c);
  expect(wordsStatements()).toHaveLength(WORDS_PLAN.filter((e) => e.act === "clear").length);
});

it("after an erasure nothing of theirs is anywhere in the database: not in a run's timer, an errand's opening, its report, a supplement or an ask's record; the other owner keeps theirs", async () => {
  const mine = "canaryofmine";
  const theirs = "canaryoftheirs";
  const p = await signUp(app, "canaryname");
  const b = await signUp(app, "wordsb");
  const e = await seedErrand(app, { a: p, b, state: "open" });
  const back = await seedErrand(app, { a: b, b: p, state: "open" });
  await db.query("update errands set opening_text = $2 where id = $1", [e.errand.id, mine]);
  await db.query("update errands set opening_text = $2 where id = $1", [back.errand.id, theirs]);
  // Each side's report of both errands: the erased person's say `mine`, the other owner's `theirs`.
  await db.query(
    `insert into errand_reports (errand_id, side, n, kind, text) values ($1, 'initiator', 1, 'interim', $3), ($1, 'target', 1, 'interim', $4), ($2, 'initiator', 1, 'interim', $4), ($2, 'target', 1, 'interim', $3)`,
    [e.errand.id, back.errand.id, mine, theirs],
  );
  await db.query(
    `insert into errand_extensions (errand_id, revision, call_seqs, state, held_text, held_cited, held_run, hold_until) values ($1, 7, '{1}', 'passed', $2, $3::jsonb, gen_random_uuid(), now())`,
    [e.errand.id, mine, JSON.stringify([mine])],
  );
  const timed = JSON.stringify({ id: "11111111-1111-4111-8111-111111111111", n: 1, said: mine, saidSeq: 1, what: mine, setAt: "2026-12-20T00:00:00.000Z", at: "2026-12-21T00:00:00.000Z" });
  await db.query(
    `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, covers_seq, triggered_by, caller_id, lane, asker_ids, call_seqs, timed, errand_basis, error, diagnostics, shown_notes, finished_at)
     values ('reply', $1, $2, $3, 'done', 1, 'timed', $3, 'own', array[$3::uuid], '{}', $4::jsonb, $5, $6, to_jsonb($6::text), to_jsonb(array[$6::text]), now())`,
    [e.own, e.x, p.id, timed, mine, mine],
  );
  // What was asked, as the resolver keeps it: once by them, once by the other owner of them.
  const ask = async (own: string, name: string, id: string) => {
    const { rows } = await db.query<{ id: string }>(
      `insert into errand_instructions (own_conversation_id, max_seq, call_seqs, ask_run_id, outcome) select $1, 900, '{900}', r.id, 'ambiguous' from agent_runs r where r.owner_id = $2 limit 1 returning id`,
      [own, p.id],
    );
    const keys = { name, handle: "h", ownerName: null, ownerHandle: "o" };
    await storeRecord(db, rows[0]!.id, { v: 2, reason: "many", strong: null, saidSha256: saidSha256(name), turns: 1, asked: [{ id, keys }], mapped: [], keys: [] });
    expect(await readRecord(db, rows[0]!.id)).not.toBeNull();
    return rows[0]!.id;
  };
  const asked = [await ask(e.own, "某人", b.id), await ask(back.own, "canaryname", p.id)];
  expect(await holding(mine)).toEqual(["agent_runs", "errand_extensions", "errand_reports", "errands"]);

  await erase(p);

  expect(await holding(mine)).toEqual([]);
  // Their address stands on the letter that tells them so, until it has left or its three days are over (auth/mailer.ts `forgetErasedRecipient`).
  expect(await holding("canaryname")).toEqual(["mail_outbox"]);
  await sweepMail(db, new Date(Date.now() + 4 * 24 * 3600_000));
  expect(await holding("canaryname")).toEqual([]);
  for (const id of asked) expect(await readRecord(db, id)).toBeNull();
  // The run stays (usage hangs on it) and still says it came from a timer.
  expect((await db.query("select triggered_by, timed ? 'id' as from_timer from agent_runs where triggered_by = 'timed' and owner_id = $1", [p.id])).rows).toEqual([{ triggered_by: "timed", from_timer: true }]);
  // The other owner's: what their own Agent was about to say and what it told them.
  expect((await db.query("select opening_text from errands where id = $1", [back.errand.id])).rows[0].opening_text).toBe(theirs);
  expect((await db.query("select errand_id::text, side, text from errand_reports order by side")).rows.flatMap((r) => (r.text === theirs ? [{ errand_id: r.errand_id, side: r.side }] : []))).toEqual([
    { errand_id: back.errand.id, side: "initiator" },
    { errand_id: e.errand.id, side: "target" },
  ]);
}, 120_000);

it("the notices of messages they left for another owner's Agent are said anew from 已注销用户, whatever their name was made of", async () => {
  const [p, b, c] = [await signUp(app, "wordsnp"), await signUp(app, "wordsnb"), await signUp(app, "wordsnc")];
  const x = await mustCreateAgent(app, b, { name: "助手" });
  const [here, left] = [await group(app, b, "读书会", [p, c]), await group(app, b, "旧群", [p, c])];
  expect((await api(app, b, "POST", `/api/conversations/${here}/members`, { principalId: x.id })).status).toBe(201);
  const notice = async (conv: string, text: string, pushed = true): Promise<string> =>
    (
      await db.query<{ id: string }>(
        "insert into external_waiting_notices (owner_id, agent_id, sender_id, conversation_id, text, pushed) values ($1, $2, $3, $4, $5, $6) returning id",
        [b.id, x.id, p.id, conv, text, pushed],
      )
    ).rows[0]!.id;
  const alone = WAITING_COPY.notice(ERASED_NAME, "助手");
  const expected = new Map<string, string>();
  // (Their name may have in it what stands behind a name in a notice.)
  for (const name of ["canaryname", "甲 在「canaryname", "甲 给 你的 canaryname"]) {
    expected.set(await notice(x.conversationId, WAITING_COPY.notice(name, "助手")), alone);
    expected.set(await notice(here, WAITING_COPY.noticeGroup(name, "读书会", "助手")), WAITING_COPY.noticeGroup(ERASED_NAME, "读书会", "助手"));
    // A group their Agent is not in any more is not named: it may be called something else by now.
    expected.set(await notice(left, WAITING_COPY.noticeGroup(name, "旧群", "助手")), alone);
  }
  const fold = WAITING_COPY.noticeFold(3, "助手");
  expected.set(await notice(here, fold, false), fold);

  await erase(p);

  expect(await holding("canaryname")).toEqual([]);
  expect(new Map((await db.query<{ id: string; text: string }>("select id, text from external_waiting_notices where owner_id = $1", [b.id])).rows.map((r) => [r.id, r.text]))).toEqual(expected);
}, 120_000);
