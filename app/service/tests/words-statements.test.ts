import { expect, it } from "vitest";
import { LOCKED_COLUMNS } from "../src/words/plan.ts";
import { ownWordsIn, unknownIn, wordsGoingIn } from "../src/words/statement.ts";
import { forEachTable, sqlTexts } from "./helpers/sql-texts.ts";
import { usesOf } from "./helpers/sql-uses.ts";

/**
 * What the service's statements do with words that are locked (docs/design/2026-12-23-sealed-at-rest.md), read from its source: no database.
 * Two promises: every statement that writes a locked column is one the door can follow, so its words are locked; and none asks of a locked
 * column what nobody can ask of a token.
 */

/** The uses that are right, by file: what the finder reports there, and why it is no harm. A new one belongs here only with such a reason. */
const RIGHT: ReadonlyArray<{ file: string; what: string; how: string; why: string }> = [
  { file: "agents/first-look.ts", what: "first.body->>'replyToSeq'", how: "=", why: "a number" },
  { file: "agents/runs.ts", what: "body->'pictureFor'", how: "=", why: "a number" },
  { file: "whispers/store.ts", what: "w.body->'detail'->>'askedSeq'", how: "=", why: "a number" },
  { file: "whispers/store.ts", what: "w.body->'detail'->'hits'", how: "@>", why: "asks for a conversationId, which stays readable" },
  { file: "memory/waiting.ts", what: "c.ops", how: "@>", why: "asks for an op and a noteId, which stay readable" },
  { file: "conversations/system.ts", what: "m.body::text", how: "strpos()", why: "looks for an account's id, and every id in an event stays readable" },
  // Not a locked column.
  { file: "social/agent-contacts.ts", what: "g.subject", how: "in", why: "a list of ids the statement was given" },
  // No SQL.
  { file: "attachments/reading/gate.ts", what: "body", how: ">", why: "XML" },
  { file: "migrate.ts", what: "said", how: "in", why: "a sentence for the operator" },
  { file: "words/statement.ts", what: "words", how: "in", why: "a sentence for whoever wrote the statement" },
];

const lockedTables = [...new Set(LOCKED_COLUMNS.map((c) => c.split(".")[0]!))];
/** Every text of the source that may be SQL; one with its table put into it, as each locked table's. */
const texts = sqlTexts().flatMap(({ at, sql }) => forEachTable(sql, lockedTables).map((read) => ({ at, sql: read })));

it("no statement cuts, measures, compares, searches, sorts, groups or joins words that are locked, but where the list says why it may", () => {
  const found = texts.flatMap(({ at, sql }) => usesOf(sql).map((u) => ({ file: at.replace(/:\d+$/, ""), at, ...u })));
  const listed = (u: { file: string; what: string; how: string }) => RIGHT.find((r) => r.file === u.file && r.what === u.what && r.how === u.how);
  expect([...new Set(found.filter((u) => !listed(u)).map((u) => `${u.at}: ${u.what} (${u.how})`))]).toEqual([]);
  // (And nothing on the list that is gone.)
  expect(RIGHT.filter((r) => !found.some((u) => listed(u) === r))).toEqual([]);
});

it("the door can follow every statement that writes a locked column, and none gives one what would lie there open: words of its own, or what nobody locks", () => {
  // (What statement.ts itself says of a statement it refuses is a sentence.)
  const read = texts.filter(({ at }) => !at.startsWith("words/statement.ts:")).map(({ at, sql }) => {
    try {
      return { at, params: wordsGoingIn(sql).size, wrong: [...ownWordsIn(sql), ...unknownIn(sql)].join() };
    } catch (err) {
      return { at, params: 0, wrong: (err as Error).message };
    }
  });
  expect(read.filter((r) => r.wrong !== "")).toEqual([]);
  // (It read them, and did not merely find nothing: some sixty statements write words, a note's among them, whose table is put in.)
  const writers = new Set(read.filter((r) => r.params > 0).map((r) => r.at));
  expect(writers.size).toBeGreaterThan(50);
  expect([...writers].filter((at) => at.startsWith("memory/write.ts:")).length).toBeGreaterThanOrEqual(3);
});

it("finds which parameters carry words into a locked column, and whether each is a text or JSON", () => {
  const going = (sql: string) => Object.fromEntries(wordsGoingIn(sql));
  expect(going("insert into messages (conversation_id, seq, body) values ($1, $2, $3::jsonb)")).toEqual({ 3: "json" });
  expect(going("insert into owner_notes as n (owner_id, text) values ($1, $2), ($3, $4) returning n.text")).toEqual({ 2: "text", 4: "text" });
  expect(going("insert into owner_notes (owner_id, text) select $1, coalesce($2, o.text) from owner_notes o where o.id = $3")).toEqual({ 2: "text" });
  expect(going("insert into contact_remarks (owner_id, target_id, remark) values ($1,$2,$3) on conflict (owner_id, target_id) do update set remark = excluded.remark, updated_at = now()")).toEqual({ 3: "text" });
  expect(going("update messages m set removed_at = now(), body = jsonb_set(m.body, '{text}', to_jsonb($2::text)) where id = $1")).toEqual({ 2: "text" });
  expect(going("update messages set body = jsonb_set(body, '{lines}', $2::jsonb) || $3::jsonb where id = $1")).toEqual({ 2: "json", 3: "json" });
  expect(going("update agent_reports set note = case when $1 = 'a' then note else coalesce(note || E'\\n', '') || $2::text end where id = $3")).toEqual({ 2: "text" });
  expect(going("update owner_notes set text = nullif($1, '') where id = $2 and $1 is not null")).toEqual({ 1: "text" });
  expect(going("with c as (update conversations set seq = seq + 1 where id = $1 returning seq) insert into messages (conversation_id, seq, body) select $1, c.seq, $2::jsonb from c")).toEqual({ 2: "json" });
  expect(going("update messages set body = (select o.body from messages o where o.id = $2) where id = $1")).toEqual({});
  expect(going("with x as (update owner_notes set text = $1 where id = $2 returning id) insert into agent_notes (agent_id, text) select $3, $4 from x")).toEqual({ 1: "text", 4: "text" });
  // A key, and what is given under one whose value stays readable: an id, a time.
  expect(going("update messages set body = body - $2::text where id = $1")).toEqual({});
  expect(going("update messages set body = jsonb_set(body, '{expiresAt}', to_jsonb($2::text)) where id = $1")).toEqual({});
  expect(going("update messages set body = jsonb_set(body, '{card,question}', to_jsonb($2::text)) where id = $1")).toEqual({ 2: "text" });
  expect(going("insert into messages (id, body) values ($1, jsonb_build_object('agentId', $2::text, 'text', $3::text))")).toEqual({ 3: "text" });
  // What only asks, and what writes somewhere else.
  expect(going("select body from messages where id = $1 for update")).toEqual({});
  expect(going("update messages set removed_at = $1 where id = $2")).toEqual({});
  expect(going("update agent_runs set state = $1 where id = (select id from messages where seq = $2)")).toEqual({});
  // Whether it is empty is still answered when it is locked.
  expect(going("update owner_notes set text = $1 where id = $2 and $1 <> ''")).toEqual({ 1: "text" });
});

it("finds the words that stand in a statement itself, but no shape, flag, id or empty text", () => {
  const own = (sql: string) => [...ownWordsIn(sql)];
  expect(own("update owner_notes set text = '已注销用户' where id = $1")).toEqual(["owner_notes.text"]);
  expect(own("update agent_reports set note = note || E'\\n补充\\n' || $1 where id = $2")).toEqual(["agent_reports.note"]);
  expect(own("insert into messages (conversation_id, body) values ($1, '{\"text\":\"words\"}')")).toEqual(["messages.body"]);
  expect(own("update messages set body = jsonb_set(body, '{text}', '\"words\"') where id = $1")).toEqual(["messages.body"]);
  expect(own("update agent_runs set timed = timed - 'said' - 'what' where id = $1")).toEqual([]);
  expect(own("update messages set body = '{\"erased\": true}'::jsonb, mentions = null where id = $1")).toEqual([]);
  expect(own("update messages set body = jsonb_set(body, '{text}', $2::jsonb) where id = $1")).toEqual([]);
  expect(own("update agent_timers set said = '', what = $1 where id = $2 and why = 'owner'")).toEqual([]);
});

it("finds what it knows nothing of: what a call makes, or a column that is not locked", () => {
  const other = (sql: string) => [...unknownIn(sql)];
  expect(other("update owner_notes set text = p.display_name from principals p where p.id = $1")).toEqual(["owner_notes.text"]);
  expect(other("update agent_reports set note = coalesce(note, reason) where id = $1")).toEqual(["agent_reports.note"]);
  expect(other("update owner_notes set text = to_char(now(), 'YYYY') where id = $1")).toEqual(["owner_notes.text"]);
  expect(other("insert into owner_notes (owner_id, text) select $1, upper(o.text) from owner_notes o")).toEqual(["owner_notes.text"]);
  expect(other("insert into owner_notes (owner_id, text) select $1, o.text from owner_notes o where o.handle = $2")).toEqual([]);
  expect(other("update messages set body = body - 'desk' || '{\"desk\":true}'::jsonb, removed_at = now() where id = $1")).toEqual([]);
});

it("refuses a statement whose words it cannot find, that would cut or change a token, or that asks of a locked parameter what is no longer true", () => {
  for (const sql of [
    // It says nothing of where a value goes, or more than one thing.
    "insert into owner_notes values ($1, $2)",
    "insert into owner_notes (owner_id, text) select $1, $2 union all select $1, $3",
    "update owner_notes set (text, vault) = ($1, $2) where id = $3",
    "merge into owner_notes n using (select 1) o on true when matched then update set text = $1",
    // A call around it, a cast that cuts, a piece of it, an operator that is not known.
    "insert into owner_notes (owner_id, text) values ($1, $2::varchar)",
    "insert into owner_notes (owner_id, text) values ($1, $2::text::varchar(10))",
    "insert into owner_notes (owner_id, text) values ($1, ($2::text[])[1])",
    "update owner_notes set text = left($1, 200) where id = $2",
    "update owner_notes set text = coalesce(btrim($1), text) where id = $2",
    "update agent_reports set note = concat_ws(E'\\n', note, $1::text) where id = $2",
    "update owner_notes set text = nullif($1, 'x') where id = $2",
    "update messages set body = jsonb_strip_nulls(jsonb_build_object('text', $1::text)) where id = $2",
    "update messages set body = jsonb_build_object($1::text, $2::text) where id = $3",
    "update messages set body = to_jsonb(array[$1::text]) where id = $2",
    "update messages set body = ($1::jsonb) @> body where id = $2",
    // It comes to the column from something the statement makes: a subquery, a with, a list of values, a function's rows.
    "update owner_notes set text = (select $1::text) where id = $2",
    "update owner_notes set text = (select v.t from (values ($1::text)) as v (t)) where id = $2",
    "with n as (select $2::text as text) insert into owner_notes (owner_id, text) select $1, n.text from n",
    "with n as (insert into principals (display_name) values ($2) returning display_name as text) insert into owner_notes (owner_id, text) select $1, n.text from n",
    "insert into owner_notes (owner_id, text) select $1, v.text from (values ($2)) as v (text)",
    "insert into owner_notes (owner_id, text) select $1, t from unnest($2::text[]) as t",
    "insert into owner_notes (owner_id, text) select r.owner, r.text from jsonb_to_recordset($1::jsonb) as r (owner uuid, text text)",
    "update owner_notes n set text = v.text from owner_notes o join unnest($1::uuid[], $2::text[]) as v (id, text) on v.id = o.id where n.id = o.id",
    // One parameter for the locked column and for a comparison.
    "update owner_notes set text = $1 where id = $2 and text <> $1",
    "insert into owner_notes (owner_id, text) select $1, $2 where char_length($2) < 10",
    "update owner_notes set text = $1 where id = $2 and text is distinct from $1",
    "update owner_notes set text = $1 where id = $2 and $1 is distinct from text",
  ]) {
    expect(() => wordsGoingIn(sql), sql).toThrow(/in a way the door cannot follow/);
  }
});

it("the finder finds each kind of use, through names, casts, keys and brackets, and leaves what is still true", () => {
  const how = (sql: string) => usesOf(sql).map((u) => u.how);
  for (const [sql, use] of [
    ["select left(n.text, 10) from owner_notes n", "left()"],
    ["select id from owner_notes where char_length(text) > 3", "char_length()"],
    ["select id from messages m where lower(m.body ->> 'text') = $1", "lower()"],
    ["select id from messages m where (m.body ->> 'text') like $1", "like"],
    ["select id from messages m where m.body #>> '{attachment,name}' = $1", "="],
    ["select id from contact_remarks where remark = any($1::text[])", "="],
    ["select id from contact_remarks where coalesce(remark, '') <> $1", "<>"],
    ["select id from contact_remarks where $1 = remark", "="],
    ["update contact_remarks set remark = $1 where id = $2 and remark is distinct from $3", "is distinct from"],
    ["select remark, count(*) from contact_remarks group by remark", "group by"],
    ["select id from contact_remarks cr order by cr.remark", "order by"],
    ["select distinct cr.remark from contact_remarks cr", "distinct"],
    ["select jsonb_agg(cr.remark order by cr.remark) from contact_remarks cr", "order by"],
    ["select code from errand_deliveries where id = $1 union select m.body ->> 'code' from messages m", "union"],
    ["select id from messages where id in (select id from errands except select coalesce(cr.remark, '') from contact_remarks cr)", "union"],
    ["select a.id from owner_notes a join owner_notes b on a.text = b.text", "="],
    ["select position(x.said in $1) from (select cr.remark as said from contact_remarks cr) x", "position()"],
    ["update external_waiting_notices set text = p.display_name || text from principals p where p.id = sender_id", "||"],
    ["c.ops @> $1::jsonb", "@>"],
  ] as const) {
    expect(how(sql), sql).toContain(use);
  }
  for (const sql of [
    "select n.text, coalesce(n.text, '') as said from owner_notes n where n.text <> '' and n.text is not null order by n.updated_at",
    "select id from messages m where m.body ->> 'kind' = $1 and m.body ->> 'agentId' = any($2) and m.body ? 'text'",
    "select id from messages m where (m.body -> 'fixed') is distinct from 'true'::jsonb and m.body @> '{\"removed\":true}'",
    "select jsonb_array_length(m.body -> 'attachments') from messages m where jsonb_typeof(m.body -> 'attachments') = 'array'",
    "select id from messages m where nullif(btrim(m.body ->> 'text'), '') is not null and (m.body ->> 'replyToSeq')::bigint = $1",
    "select string_agg(m.body ->> 'text', E'\\n' order by m.seq) from messages m",
    "select n.text from owner_notes n union all select a.text from agent_notes a",
    "select n.id from owner_notes n where n.text <> '' union select a.id from agent_notes a",
    "update owner_notes set text = $1, updated_at = now() where id = $2",
    "update agent_reports set note = concat_ws(E'\\n\\n', note, $1::text) where id = $2",
    // A column of the same name in another table.
    "select p.id from principals p where p.display_name = $1 order by p.display_name",
  ]) {
    expect(how(sql), sql).toEqual([]);
  }
});
