import type { FastifyBaseLogger } from "fastify";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { Config } from "../src/config.ts";
import type { Tx } from "../src/db.ts";
import { ensureSocial } from "../src/conversations/store.ts";
import { renderNotice } from "../src/conversations/system.ts";
import { askAgent, type AskDeps } from "../src/errands/ask.ts";
import { deliver, noticeWithAskNames } from "../src/errands/deliver.ts";
import { acceptOpening, postOpening, type OpeningDeps, type PostDeps } from "../src/errands/opening.ts";
import type { AfterCommit } from "../src/errands/seams.ts";
import { addDelivery, endErrand } from "../src/errands/store.ts";
import { exactTs } from "../src/memory/write.ts";
import { MESSAGE_COLUMNS, toStored, type MessageRow, type StoredMessage } from "../src/messages/model.ts";
import { toWireForReaders } from "../src/messages/read.ts";
import { befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { owedColumn, type SeededErrand, seedErrand, pinMilestone1 } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { scriptedJudge, type ScriptedAnswers } from "./helpers/judge.ts";
import { waitersBehind } from "./helpers/locks.ts";
import { SOCIAL_ON } from "./helpers/social.ts";
import { closeAllSockets } from "./helpers/ws.ts";

// I3's flip: milestone 1's suite, written against the constants as shipped then — pinned to the clamp for this file (helpers/errands.ts).
pinMilestone1();

/**
 * Errands, lane A, fix round 4 (the re-review of fix round 3): the post re-validates the whole guard input under the memory locks (A1), an
 * accepted run is spent (A3), the window's clock follows the acceptance's last lock (A4), and with errands off the acceptance does nothing
 * (A10).
 */
const JUDGE = { model: "jev-1", channels: [{ url: "https://judge-a.example.test/v1/systemone", apiKeyEnv: "UPSTREAM_TEST_KEY" }], timeoutMs: 500, dailyLimit: 100_000 };
const judge = scriptedJudge();
const { app, db } = useApp({
  env: { ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) },
  judge,
  agentWorker: false,
  config: { ...SOCIAL_ON, judge: JUDGE },
});
const lines: Array<Record<string, unknown>> = [];
const log = { info: (o: Record<string, unknown>) => void lines.push(o), error: () => {}, debug: () => {}, warn: () => {} } as unknown as FastifyBaseLogger;
const config = (errands: Partial<Config["errands"]> = {}): Config => ({
  ...app.deps.config,
  judge: JUDGE,
  social: { ...app.deps.config.social, enabled: true },
  errands: { ...app.deps.config.errands, enabled: true, crossOwner: true, revealsAt: 0.5, ...errands },
});
const T0 = Date.parse("2026-11-29T03:00:00.000Z");
let clockMs = T0;
let after: Array<Parameters<AfterCommit>> = [];
let held: Array<{ errandId: string; at: Date }> = [];
let published = 0;
const acceptDeps = (c: Config = config()): OpeningDeps => ({
  db,
  judge,
  config: c,
  log,
  now: () => clockMs,
  conversations: { publish: (...args) => (published++, app.deps.conversations.publish(...args)) },
  afterCommit: (...args) => void after.push(args),
  held: (errandId, at) => void held.push({ errandId, at }),
});
const postDeps = (c: Config = config()): PostDeps => ({
  db,
  config: c,
  log,
  now: () => clockMs,
  conversations: app.deps.conversations,
  social: app.deps.social,
  afterCommit: (...args) => void after.push(args),
});
const answering = (p: number) => (_state: string, questions: readonly { key: string }[]): ScriptedAnswers => Object.fromEntries(questions.map((q) => [q.key, p]));

let a: Actor;
let b: Actor;
beforeEach(async () => {
  lines.length = 0;
  after = [];
  held = [];
  published = 0;
  clockMs = T0;
  judge.calls.splice(0);
  judge.answer(answering(0.1));
  a = await signUp(app, "alice");
  b = await signUp(app, "bob");
});
afterEach(async () => {
  await closeAllSockets();
});

const OPENING = "阿默你好，我主人想约小林周末一起吃饭。";
let minutes = 0;
async function note(owner: Actor, text: string, vault: boolean, by: "auto" | "owner" = "owner"): Promise<{ id: string; version: string }> {
  minutes++;
  return (
    await db.query<{ id: string; version: string }>(
      `insert into owner_notes (owner_id, text, vault, vault_by, updated_at) values ($1, $2, $3, $4, now() - interval '1 day' + make_interval(mins => $5))
       returning id, ${exactTs("updated_at")} as version`,
      [owner.id, text, vault, by, minutes],
    )
  ).rows[0]!;
}
const list = (errandId: string, n: { id: string; version: string }, vault: boolean, how: string) =>
  db.query("insert into errand_notes (errand_id, revision, note_kind, note_id, note_version, vault, how) values ($1, 0, 'owner', $2, $3, $4, $5)", [errandId, n.id, n.version, vault, how]);

/** A running opening run of `s` (any earlier run of it done), for its acceptance. */
async function openingRun(s: SeededErrand): Promise<string> {
  await db.query("update agent_runs set status = 'done', finished_at = now() where errand_id = $1 and status in ('queued', 'running')", [s.errand.id]);
  return (
    await db.query<{ id: string }>(
      `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, errand_id, errand_step, errand_revision, started_at)
       values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', 0, '{}', $4, 'opening', 0, now()) returning id`,
      [s.own, s.x, s.errand.ownerId, s.errand.id],
    )
  ).rows[0]!.id;
}
/** A drafting cross-owner errand whose pass finished (Y lets A's Agents in), its card row pending unless `card`, its opening run running. */
async function drafting(o: { card?: boolean } = {}): Promise<SeededErrand & { runId: string }> {
  await befriend(app, a, b);
  const s = await seedErrand(app, { a, b, state: "drafting" });
  await db.query("update errands set notes_revision = 0 where id = $1", [s.errand.id]);
  await db.query("update agents set contact_policy = 'contacts' where principal_id = $1", [s.y]);
  await db.tx((t) => addDelivery(t, { errandId: s.errand.id, ownerId: a.id, agentId: s.x, kind: "card" }));
  if (o.card) await deliver({ db, log }, s.errand.id);
  return { ...s, runId: await openingRun(s) };
}
const row = async (id: string) =>
  (await db.query(`select state, opening_text, opening_attempt, ${owedColumn("initiator")}, hold_until, end_reason, end_cause, conversation_id from errands where id = $1`, [id])).rows[0];
const count = async (sql: string, params: unknown[] = []) => (await db.query<{ n: number }>(`select count(*)::int as n from ${sql}`, params)).rows[0]!.n;
const nothingLeft = async (s: SeededErrand) => {
  expect(await count("social_pairs")).toBe(0);
  expect(await count("messages where client_txn = $1", [`errand:${s.errand.id}:opening`])).toBe(0);
  expect(await count("agent_contacts where state = 'live'")).toBe(0);
};
/** In a transaction of its own: `first` takes a lock; its backend's pid is told; it waits for `release`; then `then` runs and it commits. */
function holdThen(first: readonly [string, unknown[]], then?: readonly [string, unknown[]]): { pid: Promise<number>; release: () => void; done: Promise<void> } {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let pid!: (n: number) => void;
  const got = new Promise<number>((r) => (pid = r));
  const done = db.tx(async (t: Tx) => {
    await t.query(first[0], first[1]);
    pid((await t.query<{ pid: number }>("select pg_backend_pid() as pid")).rows[0]!.pid);
    await gate;
    if (then) await t.query(then[0], then[1]);
  });
  return { pid: got, release, done };
}
const ADVISORY = "select pg_advisory_xact_lock(hashtextextended($1, 0))";
/** What a memory undo leaves: the note written back to the version it had (memory/write.ts `updateNote` with `updatedAt`) and its change `undone`. */
async function undo(owner: Actor, agentId: string, n: { id: string; version: string }, text: string, vault: boolean): Promise<void> {
  await db.tx(async (t) => {
    await t.query("update owner_notes set text = $2, vault = $3, updated_at = $4::timestamptz where id = $1", [n.id, text, vault, n.version]);
    await t.query(
      `insert into memory_changes (owner_id, agent_id, status, ops, resolved_at) values ($1, $2, 'undone', $3::jsonb, now())`,
      [owner.id, agentId, JSON.stringify([{ op: "replace", kind: "owner", noteId: n.id }])],
    );
  });
}

describe("A1: the post re-validates the whole guard input under the memory locks", () => {
  test("(b) a note never listed, outside the vault at acceptance and holding the opening's words, moved into the vault during the hold → nothing posted (redrafted)", async () => {
    const s = await drafting();
    const n = await note(a, "我主人想约小林周末一起吃饭", false);
    expect(await acceptOpening(acceptDeps(), s.runId, OPENING)).toBe("held");
    clockMs = T0 + 5_000;
    await db.query("update owner_notes set vault = true, updated_at = clock_timestamp() where id = $1", [n.id]);
    clockMs = T0 + 10_000;
    expect(await postOpening(postDeps(), s.errand.id)).toBe("redrafted");
    expect(await row(s.errand.id)).toMatchObject({ state: "drafting", opening_attempt: 2, initiator_owed: "rewrite" });
    await nothingLeft(s);
  });

  test("(b) hearsay X heard during the hold is a new unreleased item → nothing posted (redrafted)", async () => {
    const s = await drafting();
    expect(await acceptOpening(acceptDeps(), s.runId, OPENING)).toBe("held");
    await db.query("insert into agent_hearsay (agent_id, conversation_id, speaker_name, text, said_at) values ($1, $2, '小周', '小周下个月要去新加坡出差', now())", [s.x, s.own]);
    clockMs = T0 + 10_000;
    expect(await postOpening(postDeps(), s.errand.id)).toBe("redrafted");
    await nothingLeft(s);
  });

  test("(b) a vault note's judge eligibility moved by the account's new_notes during the hold → nothing posted (redrafted)", async () => {
    const s = await drafting();
    await note(a, "我的银行卡密码是老家门牌号", true, "auto");
    expect(await acceptOpening(acceptDeps(), s.runId, OPENING)).toBe("held");
    await db.query("insert into accounts (principal_id, new_notes) values ($1, 'vault') on conflict (principal_id) do update set new_notes = 'vault'", [a.id]);
    clockMs = T0 + 10_000;
    expect(await postOpening(postDeps(), s.errand.id)).toBe("redrafted");
  });

  test("(c) a memory undo that puts a listed note back at the version acceptance read is a change → nothing posted (redrafted)", async () => {
    const s = await drafting();
    const n = await note(a, "我对花生过敏", false);
    await list(s.errand.id, n, false, "use");
    expect(await acceptOpening(acceptDeps(), s.runId, OPENING)).toBe("held");
    // In the hold: the note is changed and the change undone — the note is back at its version, the undo recorded.
    await db.query("update owner_notes set text = '我对花生和虾过敏', vault = true, updated_at = clock_timestamp() where id = $1", [n.id]);
    await undo(a, s.x, n, "我对花生过敏", false);
    expect((await db.query(`select ${exactTs("updated_at")} as v from owner_notes where id = $1`, [n.id])).rows[0]).toEqual({ v: n.version });
    clockMs = T0 + 10_000;
    expect(await postOpening(postDeps(), s.errand.id)).toBe("redrafted");
    await nothingLeft(s);
  });

  test("(d) the record the post compares is the snapshot the checks read: a vault item gone between the checks and the acceptance's commit is a hit (rewrite), not a new record", async () => {
    const s = await drafting();
    const n = await note(a, "老家门牌号是三十七号", true);
    const h = holdThen(["select 1 from conversations where id = $1 for update", [s.own]]);
    const pid = await h.pid;
    const accepting = acceptOpening(acceptDeps(), s.runId, OPENING);
    expect(await waitersBehind(db, pid)).toBe(true);
    await db.query("delete from owner_notes where id = $1", [n.id]);
    h.release();
    await h.done;
    expect(await accepting).toBe("rewrite");
    expect(await row(s.errand.id)).toMatchObject({ state: "drafting", opening_attempt: 2 });
  });

  test("(c, d) an item changed and undone back while the checks ran → a hit (rewrite)", async () => {
    const s = await drafting();
    const n = await note(a, "老家门牌号是三十七号", true);
    const h = holdThen(["select 1 from conversations where id = $1 for update", [s.own]]);
    const pid = await h.pid;
    const accepting = acceptOpening(acceptDeps(), s.runId, OPENING);
    expect(await waitersBehind(db, pid)).toBe(true);
    await db.query("update owner_notes set text = '我主人想约小林周末一起吃饭', updated_at = clock_timestamp() where id = $1", [n.id]);
    await undo(a, s.x, n, "老家门牌号是三十七号", true);
    h.release();
    await h.done;
    expect(await accepting).toBe("rewrite");
  });

  for (const [room, write] of [
    ["A's room (memory-room:owner)", "owner"],
    ["X's room (memory-room:self)", "self"],
    ["X's hearsay (memory-hearsay)", "hearsay"],
  ] as const) {
    test(`(a) the post waits for ${room} held by a memory writer, which then writes its row and commits: no deadlock, the post sees the write (redrafted)`, async () => {
      const s = await drafting();
      const n = await note(a, "我主人想约小林周末一起吃饭", false);
      const self = (
        await db.query<{ id: string }>("insert into agent_notes (agent_id, text, vault, updated_at) values ($1, '我主人想约小林周末一起吃饭', false, now() - interval '1 day') returning id", [s.x])
      ).rows[0]!.id;
      expect(await acceptOpening(acceptDeps(), s.runId, OPENING)).toBe("held");
      clockMs = T0 + 10_000;
      const key = write === "owner" ? `memory-room:owner:${a.id}` : write === "self" ? `memory-room:self:${s.x}` : `memory-hearsay:${s.x}`;
      // The memory write path: its room's lock, then its row.
      const then: readonly [string, unknown[]] =
        write === "owner"
          ? ["update owner_notes set vault = true, vault_by = 'owner', updated_at = clock_timestamp() where id = $1", [n.id]]
          : write === "self"
            ? ["update agent_notes set vault = true, vault_by = 'owner', updated_at = clock_timestamp() where id = $1", [self]]
            : ["insert into agent_hearsay (agent_id, conversation_id, speaker_name, text, said_at) values ($1, $2, '小周', '小林周末想吃饭', now())", [s.x, s.own]];
      const h = holdThen([ADVISORY, [key]], then);
      const pid = await h.pid;
      const posting = postOpening(postDeps(), s.errand.id);
      expect(await waitersBehind(db, pid)).toBe(true);
      h.release();
      await h.done;
      expect(await posting).toBe("redrafted");
      await nothingLeft(s);
    });
  }

  test("nothing moved: the post still posts (the record and the guard agree)", async () => {
    const s = await drafting();
    const n = await note(a, "我对花生过敏", false);
    await list(s.errand.id, n, false, "use");
    await note(a, "我的银行卡密码是老家门牌号", true);
    expect(await acceptOpening(acceptDeps(), s.runId, OPENING)).toBe("held");
    clockMs = T0 + 10_000;
    expect(await postOpening(postDeps(), s.errand.id)).toBe("posted");
  });
});

describe("A3: an accepted run is spent", () => {
  test("a clean accepted run, still running when the post sends the errand back to attempt two, is never accepted again", async () => {
    const s = await drafting();
    const n = await note(a, "我对花生过敏", false);
    await list(s.errand.id, n, false, "use");
    expect(await acceptOpening(acceptDeps(), s.runId, OPENING)).toBe("held");
    await db.query("update owner_notes set text = '我对花生和虾过敏', updated_at = clock_timestamp() where id = $1", [n.id]);
    clockMs = T0 + 10_000;
    expect(await postOpening(postDeps(), s.errand.id)).toBe("redrafted");
    expect(await row(s.errand.id)).toMatchObject({ state: "drafting", opening_attempt: 2 });
    held = [];
    // The first run (still `running`) calls again: stale.
    expect(await acceptOpening(acceptDeps(), s.runId, OPENING)).toBe("ended");
    expect(await row(s.errand.id)).toMatchObject({ state: "drafting", opening_attempt: 2, opening_text: null });
    expect(held).toEqual([]);
  });
});

describe("A4: the window's clock is read after the acceptance's last lock", () => {
  test("the acceptance waits for A's pending card row; the clock moves 11 s meanwhile; the window starts after the wait", async () => {
    const s = await drafting();
    const h = holdThen(["select 1 from errand_deliveries where errand_id = $1 and kind = 'card' for update", [s.errand.id]]);
    const pid = await h.pid;
    const accepting = acceptOpening(acceptDeps(), s.runId, OPENING);
    expect(await waitersBehind(db, pid)).toBe(true);
    clockMs = T0 + 11_000;
    h.release();
    await h.done;
    expect(await accepting).toBe("held");
    expect(((await row(s.errand.id)).hold_until as Date).toISOString()).toBe(new Date(T0 + 21_000).toISOString());
  });
});

describe("A10: with errands off the acceptance does nothing", () => {
  test("ERRANDS.enabled false → ended: no state, no record, no card stored or published, no timer", async () => {
    const s = await drafting();
    const marks = await count("errand_marks");
    expect(await acceptOpening(acceptDeps(config({ enabled: false })), s.runId, OPENING)).toBe("ended");
    expect(await row(s.errand.id)).toMatchObject({ state: "drafting", opening_text: null, hold_until: null, opening_attempt: 1 });
    expect(await count("errand_marks")).toBe(marks);
    expect(await count("errand_deliveries where errand_id = $1 and message_id is not null", [s.errand.id])).toBe(0);
    expect(await count("messages where conversation_id = $1 and kind = 'system'", [s.own])).toBe(0);
    expect(published).toBe(0);
    expect(held).toEqual([]);
    expect(after).toEqual([]);
    expect(judge.calls).toHaveLength(0);
  });
});

// ---------- A7

interface AgentOf {
  id: string;
  own: string;
}
async function agentOf(owner: Actor, part: string): Promise<AgentOf> {
  const created = await mustCreateAgent(app, owner, { handle: part, name: part, model: { source: "site", id: "fast" } });
  return { id: created.id as string, own: created.conversationId as string };
}
/** A's message in X's own conversation and the run answering it: the asking reply. */
async function askingRun(owner: Actor, x: AgentOf): Promise<{ runId: string; seq: number }> {
  await db.query("update agent_runs set status = 'done', finished_at = now() where agent_id = $1 and status in ('queued', 'running')", [x.id]);
  const seq = Number((await db.query<{ seq: string }>("update conversations set seq = seq + 1 where id = $1 returning seq::text", [x.own])).rows[0]!.seq);
  await db.query("insert into messages (conversation_id, seq, sender_id, kind, body) values ($1, $2, $3, 'text', jsonb_build_object('text', '去问问'::text))", [x.own, seq, owner.id]);
  const run = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, started_at)
     values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', $4, array[$4::bigint], now()) returning id`,
    [x.own, x.id, owner.id, seq],
  );
  return { runId: run.rows[0]!.id, seq };
}
const askDeps = (): AskDeps => ({ db, config: config(), log });
async function ask(owner: Actor, x: AgentOf, y: AgentOf) {
  const r = await askingRun(owner, x);
  return askAgent(askDeps(), { ownerId: owner.id, agentId: x.id, targetId: y.id, ownConversationId: x.own, runId: r.runId, maxSeq: r.seq, callSeqs: [r.seq], strong: true });
}
const rename = (id: string, name: string) => db.query("update principals set display_name = $2 where id = $1", [id, name]);
async function systemMessages(conversationId: string): Promise<StoredMessage[]> {
  return (await db.query<MessageRow>(`select ${MESSAGE_COLUMNS} from messages m where m.conversation_id = $1 and m.kind = 'system' order by m.seq`, [conversationId])).rows.map(toStored);
}
type NoticeEvent = Parameters<typeof noticeWithAskNames>[1];

describe("A7: names stored with the errand; a reciprocal ask before the post", () => {
  test("a line delivered after renames, and B's card at the post, name everyone as they were at the ask; askedBy too", async () => {
    await befriend(app, a, b);
    const x = await agentOf(a, "amo");
    const y = await agentOf(b, "lin");
    await db.query("update agents set contact_policy = 'contacts' where principal_id = $1", [y.id]);
    await rename(a.id, "Alice");
    await rename(b.id, "Bob");
    const out = await ask(a, x, y);
    expect(out.state).toBe("started");
    const errandId = out.errandId!;
    // Everyone renamed after the ask.
    await rename(a.id, "Alice2");
    await rename(b.id, "Bob2");
    await rename(x.id, "amo2");
    await rename(y.id, "lin2");
    await db.tx(async (t) => {
      await addDelivery(t, { errandId, ownerId: b.id, agentId: y.id, kind: "received" });
      await endErrand(t, errandId, "unavailable", { cause: "paused", side: "target" });
    });
    await deliver({ db, log }, errandId);
    const aTexts = (await systemMessages(x.own)).map((m) => m.body.text);
    expect(aTexts).toContain("lin 现在回复不了，这次已结束。");
    expect(aTexts.join("\n")).not.toContain("lin2");
    const bMsgs = await systemMessages(y.own);
    const received = bMsgs.find((m) => m.body.event === "errand_received")!;
    expect(received.body.text).toBe("Alice 的 amo 替 Alice 来找 lin 谈一件事");
    const wire = (await toWireForReaders(db, [b.id], bMsgs, config())).get(b.id)!;
    expect(wire.find((m) => m.system?.event === "errand_received")!.system!.card).toMatchObject({ askedBy: { owner: "Alice", agent: "amo" } });
  });

  test("with the names unchanged, the stored-names text is system.ts's, for every event and line code (and 某人 for a deleted Agent)", async () => {
    await befriend(app, a, b);
    const x = await agentOf(a, "amo");
    const y = await agentOf(b, "lin");
    await db.query("update agents set contact_policy = 'contacts' where principal_id = $1", [y.id]);
    const errandId = (await ask(a, x, y)).errandId!;
    const codes = ["done", "withdrawn", "ended_self", "ended_other", "private", "expired", "declined", "needs_approval", "unavailable_other", "unavailable_self", "said", "asks_you", "something_else"];
    const events = [
      { event: "errand", actorId: x.id, errandId },
      { event: "errand_received", actorId: y.id, errandId },
      { event: "errand_vault", actorId: x.id, errandId, revision: 0 },
      ...codes.map((code) => ({ event: "errand_line", actorId: x.id, errandId, code, n: 0 })),
    ] as NoticeEvent[];
    for (const e of events) expect(await noticeWithAskNames(db, e)).toBe(await renderNotice(db, x.own, e));
    await db.query("update agents set deleted_at = now() where principal_id = $1", [y.id]);
    const line = { event: "errand_line", actorId: x.id, errandId, code: "unavailable_other", n: 0 } as NoticeEvent;
    expect(await noticeWithAskNames(db, line)).toBe(await renderNotice(db, x.own, line));
  });

  test("B's reciprocal ask (Y → X) while A's errand X → Y is drafting or holding answers unavailable, as for a Y that cannot be asked now; once open, busy", async () => {
    await befriend(app, a, b);
    const x = await agentOf(a, "amo");
    const y = await agentOf(b, "lin");
    await db.query("update agents set contact_policy = 'contacts' where principal_id = any($1::uuid[])", [[x.id, y.id]]);
    const out = await ask(a, x, y);
    expect(out.state).toBe("started");
    expect(await ask(b, y, x)).toEqual({ state: "unavailable" });
    await db.query("update errands set state = 'holding', opening_text = 'x', hold_until = now() where id = $1", [out.errandId]);
    expect(await ask(b, y, x)).toEqual({ state: "unavailable" });
    // A pair with no errand whose Y cannot be asked now (paused): the same answer.
    const z = await agentOf(a, "zed");
    await db.query("update agents set contact_policy = 'contacts', paused = true where principal_id = $1", [z.id]);
    expect(await ask(b, y, z)).toEqual({ state: "unavailable" });
    // A's own second ask on the pair says busy: A knows of A's own errand.
    expect(await ask(a, x, y)).toEqual({ state: "busy" });
    // Once open the thread is there for both owners: busy.
    await db.tx(async (t) => {
      const { conversationId } = await ensureSocial(t, x.id, y.id);
      await t.query("update errands set state = 'open', conversation_id = $2, opened_at = now() where id = $1", [out.errandId, conversationId]);
    });
    expect(await ask(b, y, x)).toEqual({ state: "busy" });
  });
});
