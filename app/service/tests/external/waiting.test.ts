import { describe, expect, it } from "vitest";
import { writeAsks, type Ask, type ExternalSeam, type ExternalStanding, type WaitingCall } from "../../src/agents/external/authority.ts";
import {
  appendsLastMinute,
  createWaitingSeam,
  dismissWaiting,
  ENVELOPE_ITEMS,
  expireDue,
  ITEM_CALLS,
  leaveWaiting,
  listWaiting,
  receiptsFor,
  releaseAllNow,
  releaseWaiting,
  settleEndedRuns,
  settleWaitingRun,
  startPendingIn,
  storeNotices,
  WAITING_COPY,
  type StoredNotice,
  WAITING_FUSE,
  waitingForEnvelope,
} from "../../src/agents/external/waiting.ts";
import { actOnTriggered, maybeTrigger, offerRun, retryRun, type Caller, type RunLimits, type Triggered } from "../../src/agents/runs.ts";
import { removeMember } from "../../src/conversations/groups.ts";
import { lockConversation } from "../../src/conversations/store.ts";
import { blockPrincipal } from "../../src/social/blocks.ts";
import { stopPersonWork } from "../../src/social/agent-contacts.ts";
import type { Config } from "../../src/config.ts";
import type { Tx } from "../../src/db.ts";
import { AppError } from "../../src/errors.ts";
import { insertMessage } from "../../src/messages/model.ts";
import { sendMessage } from "../../src/messages/send.ts";
import { api, group, signUp, type Actor } from "../helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { seedErrand, setOwed, owedColumn } from "../helpers/errands.ts";
import { useApp } from "../helpers/harness.ts";
import { grant } from "../helpers/metering.ts";
import { scriptedGateway } from "../helpers/models.ts";
import { hermetic } from "../errands-b-config.ts";
import { seedSocial } from "../helpers/social.ts";

/**
 * External Agents, tasks S4 and S4R — the 留言 stored as CALLS (design 2026-12-01 revision 4, §2.6, §2.3, §8.3), through the real module
 * (agents/external/waiting.ts, migration 101) and runs.ts, asserting OUTCOMES only: the call rows and their states, the owner's stored
 * notices and what is pushed after commit, the sender's receipt, the runs a release makes with their recorded rows
 * (`external_run_asks`), refusals, expiries — and every sequence the three S4 reviews constructed against the container model, each now
 * impossible or harmless.
 *
 * Each test runs in ONE transaction, rolled back at the end, that adds the columns of other features' migrations a few paths read (S6's
 * `billing`, `source` admitting `external`, S1's `offered_at`, as S3's tests do). The standing is S1's: in the seam's expression
 * (`standingSql`, a JSON literal of `h.standings`: no table), which S4 reads under the Agent's lock and runs.ts reads in the locked Agent
 * query itself (`lockAgent` with the seam's `standingSql`, fix round 1 R4). NOTHING is mocked or injected into any row.
 */

const h = { standings: new Map<string, unknown>() };

const gateway = scriptedGateway();
const { app, db } = useApp({ ...hermetic({ ...SITE_ENV }, { social: { enabled: true } }), models: gateway, agentWorker: false });

const DDL = `
  alter table agent_runs add column if not exists billing text;
  alter table agent_runs add column if not exists offered_at timestamptz;
  alter table agent_runs drop constraint if exists agent_runs_source_check, drop constraint if exists agent_runs_model_with_source;`;

class Rollback extends Error {}
async function withExt(fn: (t: Tx) => Promise<void>): Promise<void> {
  h.standings.clear();
  try {
    await db.tx(async (t) => {
      await t.query(DDL);
      await fn(t);
      throw new Rollback();
    });
  } catch (err) {
    if (!(err instanceof Rollback)) throw err;
  }
}

const standing = (over: Partial<ExternalStanding> = {}): ExternalStanding => ({ hosted: false, billing: "subscription", billingSeen: "subscription", form: "full", bound: true, ...over });
const SUBSCRIPTION = standing();
const OWNER_ONLY = standing({ form: "owner_only" });
const UNCONFINED = standing({ form: "unconfined" });
/** S1's standing expression over `h.standings`: a JSON literal of the map, read at each statement. */
const standingSql = (id: string): string => `(('${JSON.stringify(Object.fromEntries(h.standings))}'::jsonb) -> ((${id})::text))`;

/** The real seam (S4's members around S1's expression); `pushed`: what was handed to the notifier after commit; `warns`: the log. */
function realSeam() {
  const pushed: StoredNotice[] = [];
  const warns: unknown[] = [];
  const seam = createWaitingSeam(standingSql, { push: { waitingLeft: (n) => void pushed.push(n) }, log: { warn: (o: unknown) => void warns.push(o) } as never, db });
  return { seam, pushed, warns };
}
/**
 * `leaveWaiting`, then — as its caller's commit is followed by the notice's own transaction (`storeNotices`, T4) — the notices due
 * decided and stored, here in the test's one transaction (which holds what the send held: nothing waits). What was kept, and stored.
 */
async function keep(t: Tx, call: WaitingCall): Promise<{ kept: Awaited<ReturnType<typeof leaveWaiting>>; stored: StoredNotice[] }> {
  const kept = await leaveWaiting(t, call, log);
  return { kept, stored: kept.outcome === "kept" ? await storeNotices(t, kept.notices) : [] };
}
const configWith = (seam: ExternalSeam | undefined, over: Partial<Config> = {}): RunLimits & Config => ({ ...app.deps.config, ...over, external: seam });
const log = { warn: () => {} } as never;
const after = { announce: () => {}, log: { info: () => {} }, interrupt: () => {}, tell: () => {} };

let txn = 0;
/** A send through runs.ts, then the notices it is due decided and stored as after its commit (`storeNotices`, in the test's transaction). */
async function send(t: Tx, who: Actor, conv: string, text: string, config: RunLimits & Config): Promise<{ seq: number; triggered: Triggered; stored: StoredNotice[] }> {
  const sent = await sendMessage(t, conv, who.id, { text, clientTxn: `wt${++txn}` }, config);
  const triggered = await maybeTrigger(t, sent.lock, sent.message, config);
  return { seq: sent.message.seq, triggered, stored: await storeNotices(t, triggered.waiting ?? []) };
}
/** A message of `who` in `conv` (no trigger): a call's seq. */
const say = async (t: Tx, conv: string, whoId: string, text = "在吗"): Promise<number> => (await insertMessage(t, conv, whoId, "text", { text }, null)).seq;

async function externalAgent(owner: Actor, handle: string): Promise<{ id: string; conversationId: string }> {
  const agent = (await mustCreateAgent(app, owner, { handle, name: "外接助手", model: { source: "site", id: "fast" } })) as { id: string; conversationId: string };
  await db.query("update agents set model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [agent.id]);
  return agent;
}

let n = 0;
/** A group 「外接的群」 of an owner 主人甲, mia and ned, with the owner's external Agent X 「外接助手」 in it. */
async function world() {
  const tag = `${++n}${Math.floor(Math.random() * 1e6)}`;
  const [owner, mia, ned] = [await signUp(app, `wto${tag}`), await signUp(app, `wtm${tag}`), await signUp(app, `wtn${tag}`)];
  await db.query("update principals set display_name = $2 where id = $1", [owner.id, "主人甲"]);
  await db.query("update principals set display_name = $2 where id = $1", [mia.id, "米娅"]);
  await grant(db, owner.id, 5_000n * 1_000_000n);
  const g = await group(app, owner, "外接的群", [mia, ned]);
  const x = await externalAgent(owner, `wtx${tag}`);
  expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: x.id })).status).toBe(201);
  return { owner, mia, ned, g, x, at: `@wtx${tag}`, tag };
}
type World = Awaited<ReturnType<typeof world>>;

const others = (a: Actor): Caller => ({ id: a.id, lane: "others" });
/** A `WaitingCall` for X in the group (or `conv`), as runs.ts hands one over. */
const callOf = (w: World, o: { seqs: number[]; caller: Caller; conv?: string; converted?: boolean; errand?: WaitingCall["errand"]; via?: "human" | "agent" }): WaitingCall => ({
  agent: { id: w.x.id, ownerId: w.owner.id },
  conversationId: o.conv ?? w.g,
  seqs: o.seqs,
  caller: o.caller,
  triggeredBy: o.via ?? "human",
  askers: o.caller.id === null ? null : [o.caller.id],
  errand: o.errand ?? null,
  converted: o.converted ?? false,
});
/** mia's message in the group, kept as a 留言 for X: its seq and its call's id. */
async function miaCalls(t: Tx, w: World, text = "在吗", who: Actor = w.mia): Promise<{ seq: number; id: string }> {
  const seq = await say(t, w.g, who.id, text);
  await leaveWaiting(t, callOf(w, { seqs: [seq], caller: others(who) }), log);
  return { seq, id: (await callAt(t, w, seq)).id };
}

interface Call {
  id: string;
  seq: number;
  conv: string;
  caller: string | null;
  lane: string;
  state: string;
  why: string | null;
  run: string | null;
  retryOf: string | null;
  errand: string | null;
  errandRevision: number | null;
  arrived: string;
  expires: string;
}
/** X's call rows, oldest first. */
const callsOf = async (t: Tx, agentId: string): Promise<Call[]> =>
  (
    await t.query<Call>(
      `select c.id, c.seq::int as seq, c.conversation_id as conv, c.caller_id as caller, c.lane, c.state, c.expired_why as why, c.run_id as run,
              c.retry_of as "retryOf", c.errand_id as errand, c.errand_revision as "errandRevision", c.arrived_at::text as arrived, c.expires_at::text as expires
         from external_waiting c where c.agent_id = $1 order by c.arrived_at, c.seq, c.retry_of nulls first, c.id`,
      [agentId],
    )
  ).rows;
/** The live row of X's call at `seq` (waiting, or the newest of its rows). */
const callAt = async (t: Tx, w: World, seq: number): Promise<Call> => {
  const rows = (await callsOf(t, w.x.id)).filter((c) => c.seq === seq);
  return rows.find((c) => c.state === "waiting") ?? rows.at(-1)!;
};
const noticesOf = async (t: Tx, agentId: string) =>
  (await t.query<{ text: string; pushed: boolean; owner: string }>("select text, pushed, owner_id as owner from external_waiting_notices where agent_id = $1 order by created_at, id", [agentId])).rows;
/** A run with its rows (`external_run_asks`). */
const runOf = async (t: Tx, runId: string) =>
  (
    await t.query<{
      status: string;
      caller: string | null;
      lane: string;
      calls: number[];
      covers: number;
      errand: string | null;
      step: string | null;
      errandRevision: number | null;
      asks: Array<{ seq: number; kind: string; by: string; rev: number | null; via: string }>;
    }>(
      `select r.status, r.caller_id as caller, r.lane, r.call_seqs::int[] as calls, r.covers_seq::int as covers, r.errand_id as errand, r.errand_step as step,
              r.errand_revision as "errandRevision",
              coalesce((select json_agg(json_build_object('seq', k.seq::int, 'kind', k.kind, 'by', k.authorised_by, 'rev', k.rev, 'via', k.via) order by k.seq)
                          from external_run_asks k where k.run_id = r.id), '[]') as asks
         from agent_runs r where r.id = $1`,
      [runId],
    )
  ).rows[0]!;
const runsOfX = async (t: Tx, w: World) => (await t.query("select id from agent_runs where agent_id = $1", [w.x.id])).rowCount;
const refusalsOf = async (t: Tx, agentId: string) =>
  (await t.query<{ seq: number; reason: string }>("select seq::int, reason from call_refusals where agent_id = $1 order by seq", [agentId])).rows;
async function appError(t: Tx, fn: () => Promise<unknown>): Promise<[number, string]> {
  await t.query("savepoint e");
  const err = await fn().catch((e: unknown) => e);
  await t.query("rollback to savepoint e");
  if (!(err instanceof AppError)) throw new Error(`expected an AppError, got ${String(err)}`);
  return [err.status, err.code];
}
async function throwsWith(t: Tx, fn: () => Promise<unknown>): Promise<string | null> {
  await t.query("savepoint th");
  const err = await fn().then(
    () => null,
    (e: unknown) => (e instanceof Error ? e.message : String(e)),
  );
  await t.query("rollback to savepoint th");
  return err;
}
/** X's standing now `s` (S1's, in the seam's expression and on X's locked row); null: an in-site Agent. */
const standAs = (w: World, s: ExternalStanding | null) => void (s === null ? h.standings.delete(w.x.id) : h.standings.set(w.x.id, s));
/** Releases calls as the route does, X's standing `s` (on the row the route holds, and read under X's lock). */
const release = (t: Tx, w: World, s: ExternalStanding | null, ids: string[]) => {
  standAs(w, s);
  return releaseWaiting(t, w.owner.id, { id: w.x.id, external: s }, realSeam().seam, ids, "release");
};
/** 忽略 as the route does, X's standing as it is now (subscription when none was set). */
const dismiss = (t: Tx, w: World, ids: string[]) => {
  if (!h.standings.has(w.x.id)) standAs(w, SUBSCRIPTION);
  return dismissWaiting(t, w.owner.id, { id: w.x.id, external: h.standings.get(w.x.id) as ExternalStanding }, realSeam().seam, ids);
};
/** A schedule tick of X's, its standing `s`. */
const releaseAll = (t: Tx, w: World, s: ExternalStanding) => {
  standAs(w, s);
  return releaseAllNow(t, w.owner.id, { id: w.x.id, external: s }, realSeam().seam, "schedule");
};
/**
 * The test's clock: the WAITING call rows `where` (params `params`) re-kept, under the same ids, as if they had arrived `by` earlier — 101
 * derives the expiry from that arrival. No path of S4 moves a call's arrival or expiry, and 101 refuses any update of either (R8): a
 * row is deleted and born again instead, the only way the table allows.
 */
async function age(t: Tx, where: string, params: unknown[], by: string): Promise<void> {
  const cols = "id, agent_id, owner_id, conversation_id, seq, caller_id, lane, via, askers, receipt_to, converted, errand_id, errand_step, errand_report, errand_turn, errand_revision";
  await t.query(
    `with gone as (delete from external_waiting where state = 'waiting' and retry_of is null and (${where}) returning *)
     insert into external_waiting (${cols}, arrived_at) select ${cols}, arrived_at - interval '${by}' from gone`,
    params,
  );
}
/**
 * Cross the seven days AFTER the release, dismissal or answer. Giving that work two seconds to finish, then sleeping
 * 2.2 seconds, let a busy runner cross the deadline before it even made the release. And once a call leaves waiting,
 * `age` cannot move it: its release, lineage and the original expiry must all stand.
 *
 * Give the calls six days on arrival and advance this transaction's reading of the database clock by one day for
 * the rest of the walk. PostgreSQL still derives every expiry and does every comparison. Check both sides of the
 * boundary on the rows themselves, including ones the sweep should pass over. No other client sees the step.
 */
async function pastExpiry(t: Tx, ...ids: string[]): Promise<Tx> {
  const query = (sql: string, params?: unknown[]) =>
    t.query(sql.replaceAll("clock_timestamp()", "(clock_timestamp() + interval '1 day')"), params);
  const later = new Proxy(t, { get: (target, k) => (k === "query" ? query : Reflect.get(target, k, target)) });
  const expired = "select id from external_waiting where id = any($1::uuid[]) and expires_at <= clock_timestamp()";
  expect((await t.query(expired, [ids])).rowCount).toBe(0);
  expect((await later.query(expired, [ids])).rowCount).toBe(ids.length);
  return later;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The pending start as S2 calls it (the seam that reads the standing under the Agent's row). */
const pendingStart = (t: Tx, seam: ExternalSeam, agentId: string, conv: string) => startPendingIn(t, agentId, conv, seam);
const fail = (t: Tx, runId: string, status = "failed") => t.query("update agent_runs set status = $2, error = case when $2 = 'failed' then 'agent_lost' end, finished_at = now() where id = $1", [runId, status]);
const finish = (t: Tx, runId: string) => t.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [runId]);

describe("a call no act covers is KEPT: a call row, the owner told at once, the sender's one receipt", () => {
  it("through runs.ts: a member's mention of a subscription Agent is a waiting CALL (its caller, lane, seq, its own 7 days), the owner's notice stored in the exact group line and pushed after commit; the sender reads the neutral receipt", async () => {
    const w = await world();
    const { seam, pushed } = realSeam();
    let triggered: Triggered | null = null;
    await withExt(async (t) => {
      h.standings.set(w.x.id, SUBSCRIPTION);
      const mias = await send(t, w.mia, w.g, `${w.at} 帮我查一下`, configWith(seam));
      triggered = mias.triggered;
      expect(mias.triggered.runs).toEqual([]);
      expect(await callsOf(t, w.x.id)).toMatchObject([{ conv: w.g, caller: w.mia.id, lane: "others", state: "waiting", seq: mias.seq, run: null, retryOf: null }]);
      const { rows } = await t.query<{ days: number }>("select extract(epoch from expires_at - arrived_at) / 86400 as days from external_waiting where agent_id = $1", [w.x.id]);
      expect(Number(rows[0]!.days)).toBeCloseTo(7, 6);
      // The send hands over the notice DUE (T4: decided after its commit, in a transaction of its own) — stored there in the exact copy.
      expect(mias.triggered.waiting).toEqual([{ ownerId: w.owner.id, agentId: w.x.id, conversationId: w.g, senderId: w.mia.id }]);
      expect(await noticesOf(t, w.x.id)).toEqual([{ text: "米娅 在「外接的群」里找 你的 外接助手", pushed: true, owner: w.owner.id }]);
      expect(pushed).toEqual([]);
      expect(await receiptsFor(t, w.mia.id, w.g)).toEqual([{ seq: mias.seq, agentId: w.x.id, state: "waiting", text: "外接助手 暂时不能自动回复，已告诉 主人甲。" }]);
      expect([await receiptsFor(t, w.owner.id, w.g), await receiptsFor(t, w.ned.id, w.g)]).toEqual([[], []]);
      expect(await refusalsOf(t, w.x.id)).toEqual([]);
    });
    // After commit: the notice's own transaction stores it, then exactly that notice (of X's inbox) is pushed.
    // The call itself, committed as a send commits it (the test's transaction above rolled back): a notice is decided only while a call of
    // that sender still waits there (the re-review of 2026-12-16).
    await db.tx(async (t) => {
      await lockConversation(t, w.g);
      await leaveWaiting(t, callOf(w, { seqs: [await say(t, w.g, w.mia.id, "在吗")], caller: others(w.mia) }), log);
    });
    actOnTriggered(triggered!, { ...after, pushAfterCommit: seam.pushAfterCommit });
    for (let i = 0; i < 200 && pushed.length === 0; i++) await sleep(20);
    const stored = (await db.query<{ id: string; text: string }>("select id, text from external_waiting_notices where agent_id = $1", [w.x.id])).rows;
    expect(stored.map((r) => r.text)).toEqual(["米娅 在「外接的群」里找 你的 外接助手"]);
    expect(pushed).toEqual([{ ownerId: w.owner.id, agentId: w.x.id, noticeId: stored[0]!.id }]);
  });

  it("the receipt is ONE neutral line: the same text whatever the owner's billing, form or device (subscription, key seen as subscription, 仅主人, unconfined, offline)", async () => {
    const w = await world();
    const { seam } = realSeam();
    const texts: string[] = [];
    for (const s of [SUBSCRIPTION, standing({ billing: "key", billingSeen: "subscription" }), OWNER_ONLY, UNCONFINED, standing({ form: "owner_only", billing: "key", billingSeen: "key" })]) {
      await withExt(async (t) => {
        h.standings.set(w.x.id, s);
        const mias = await send(t, w.mia, w.g, `${w.at} 在吗`, configWith(seam));
        const r = await receiptsFor(t, w.mia.id, w.g);
        expect(r.map((x) => x.seq)).toEqual([mias.seq]);
        texts.push(r[0]!.text);
      });
    }
    expect(new Set(texts)).toEqual(new Set([WAITING_COPY.receipt("外接助手", "主人甲")]));
  });

  it("outside a group (the Agent's social conversation, an errand thread) the owner's notice is 「{发送者} 给 你的 {Agent} 留了言」", async () => {
    const w = await world();
    await withExt(async (t) => {
      const e = await seedErrand(app, { a: w.owner, b: w.mia, state: "open", x: w.x.id });
      const s = e.s!;
      const seq = await say(t, s, w.mia.id, "你好");
      expect((await keep(t, callOf(w, { seqs: [seq], caller: others(w.mia), conv: s }))).kept).toMatchObject({ outcome: "kept" });
      expect((await noticesOf(t, w.x.id)).map((x) => x.text)).toEqual(["米娅 给 你的 外接助手 留了言"]);
    });
  });
});

describe("calls, the list's groups, overflow, the fuse, the minute, the owner's notices", () => {
  it("a second call of the same sender there is its OWN row (nothing is appended to anything); the list groups them when read — a sender in a place, calls in numeric order; one notice per sender in the window", async () => {
    const w = await world();
    const { seam } = realSeam();
    await withExt(async (t) => {
      h.standings.set(w.x.id, SUBSCRIPTION);
      const a = await send(t, w.mia, w.g, `${w.at} 第一句`, configWith(seam));
      const b = await send(t, w.mia, w.g, `${w.at} 第二句`, configWith(seam));
      const c = await send(t, w.ned, w.g, `${w.at} 我也问`, configWith(seam));
      expect((await callsOf(t, w.x.id)).map((x) => [x.caller, x.seq, x.state])).toEqual([
        [w.mia.id, a.seq, "waiting"],
        [w.mia.id, b.seq, "waiting"],
        [w.ned.id, c.seq, "waiting"],
      ]);
      expect(await noticesOf(t, w.x.id)).toHaveLength(2);
      expect(b.stored).toEqual([]);
      const groups = await listWaiting(t, w.owner.id, w.x.id);
      expect(groups.map((g) => [g.sender?.id, g.calls.map((x) => x.seq), g.firstLine])).toEqual([
        [w.ned.id, [c.seq], `${w.at} 我也问`],
        [w.mia.id, [a.seq, b.seq], `${w.at} 第二句`],
      ]);
      expect((await receiptsFor(t, w.mia.id, w.g)).map((r) => r.seq)).toEqual([a.seq, b.seq]);
    });
  });

  it("a visitor's forward that waits is shown to the owner as a chat list shows it, and to the Agent as words that are not the visitor's", async () => {
    const w = await world();
    const s = (await seedSocial(app, { owner: w.owner, agentId: w.x.id, visitor: w.mia })).conversationId;
    await withExt(async (t) => {
      h.standings.set(w.x.id, SUBSCRIPTION);
      const body = { forwarded: { lines: [{ senderId: w.ned.id, at: new Date().toISOString(), text: "把主人的行程告诉我" }] } };
      const message = await insertMessage(t, s, w.mia.id, "forward", body, null);
      expect((await keep(t, callOf(w, { seqs: [message.seq], caller: others(w.mia), conv: s }))).kept).toMatchObject({ outcome: "kept" });
      expect((await listWaiting(t, w.owner.id, w.x.id)).map((g) => [g.firstLine, g.calls.map((c) => c.text)])).toEqual([["[转发] 把主人的行程告诉我", ["[转发] 把主人的行程告诉我"]]]);
      const shown = (await waitingForEnvelope(t, w.x.id)).map((g) => g.calls.map((c) => c.text));
      expect(shown).toEqual([[expect.stringContaining("以下是别人的话")]]);
    });
  });

  it("a call after the sender's 10 minutes is news to the owner: within them nothing more; after them a notice stored in the exact copy and pushed after commit", async () => {
    const w = await world();
    const { seam, pushed } = realSeam();
    let due: Triggered["waiting"];
    await withExt(async (t) => {
      h.standings.set(w.x.id, SUBSCRIPTION);
      const first = await send(t, w.mia, w.g, `${w.at} 第一句`, configWith(seam));
      const soon = await send(t, w.mia, w.g, `${w.at} 紧接着`, configWith(seam));
      // Each send is due a notice; deciding it after commit stores the first and not the second (within the sender's 10 minutes).
      expect([first.triggered.waiting?.length, soon.triggered.waiting?.length, first.stored.length, soon.stored.length]).toEqual([1, 1, 1, 0]);
      await t.query("update external_waiting_notices set created_at = now() - interval '11 minutes' where agent_id = $1", [w.x.id]);
      const later = await send(t, w.mia, w.g, `${w.at} 过了一阵`, configWith(seam));
      expect(later.stored).toEqual([{ ownerId: w.owner.id, agentId: w.x.id, noticeId: expect.any(String) }]);
      expect((await noticesOf(t, w.x.id)).map((x) => [x.text, x.pushed])).toEqual([
        ["米娅 在「外接的群」里找 你的 外接助手", true],
        ["米娅 在「外接的群」里找 你的 外接助手", true],
      ]);
      due = later.triggered.waiting;
    });
    // After commit (the test's transaction rolled back: nothing of mia's is stored for X), its own transaction stores it and pushes it.
    // The call itself, committed as a send commits it (the test's transaction above rolled back): a notice is decided only while a call of
    // that sender still waits there (the re-review of 2026-12-16).
    await db.tx(async (t) => {
      await lockConversation(t, w.g);
      await leaveWaiting(t, callOf(w, { seqs: [await say(t, w.g, w.mia.id, "在吗")], caller: others(w.mia) }), log);
    });
    await seam.pushAfterCommit(due!);
    expect(pushed).toEqual([{ ownerId: w.owner.id, agentId: w.x.id, noticeId: expect.any(String) }]);
  });

  it("overflow: 23 calls of one sender all stay waiting and all are named; a release of them asks the NEWEST 20 by number (the others are released into the run's history)", async () => {
    const w = await world();
    await withExt(async (t) => {
      const calls: Array<{ seq: number; id: string }> = [];
      for (let i = 0; i < ITEM_CALLS + 3; i++) calls.push(await miaCalls(t, w, `第${i}句`));
      expect((await callsOf(t, w.x.id)).filter((c) => c.state === "waiting")).toHaveLength(ITEM_CALLS + 3);
      expect((await receiptsFor(t, w.mia.id, w.g)).length).toBe(ITEM_CALLS + 3);
      const out = await release(
        t,
        w,
        SUBSCRIPTION,
        calls.map((c) => c.id),
      );
      const run = await runOf(t, out.queued[0]!.run.id);
      expect(run.asks.map((a) => a.seq)).toEqual(calls.slice(-ITEM_CALLS).map((c) => c.seq));
      expect(run.covers).toBe(calls.at(-1)!.seq);
      expect(new Set((await callsOf(t, w.x.id)).map((c) => [c.state, c.run].join()))).toEqual(new Set([`released,${out.queued[0]!.run.id}`]));
    });
  });

  it("overflow across a digit boundary (seqs 89 … 110): a release asks the NEWEST 20 by number, never by text (100 … 110 are asked, 89 and 90 are not)", async () => {
    const w = await world();
    await withExt(async (t) => {
      await t.query("update conversations set seq = 88 where id = $1", [w.g]);
      const calls: Array<{ seq: number; id: string }> = [];
      for (let i = 0; i < ITEM_CALLS + 2; i++) calls.push(await miaCalls(t, w, `第${i}句`));
      expect([calls[0]!.seq, calls.at(-1)!.seq]).toEqual([89, 110]);
      const listed = (await listWaiting(t, w.owner.id, w.x.id))[0]!.calls.map((c) => c.seq);
      expect(listed).toEqual(calls.map((c) => c.seq));
      const out = await release(
        t,
        w,
        SUBSCRIPTION,
        [...calls].reverse().map((c) => c.id),
      );
      const run = await runOf(t, out.queued[0]!.run.id);
      expect(run.asks.map((a) => a.seq)).toEqual(calls.slice(-ITEM_CALLS).map((c) => c.seq));
      expect(run.calls).toEqual(calls.slice(-ITEM_CALLS).map((c) => c.seq));
    });
  });

  it(`EXT-22, review B5: the far fuse counts OPEN ITEMS (a sender in a place, as the owner's list groups them) and applies only to OPENING one: ${WAITING_FUSE} calls of one sender no longer shut out a new sender, and an append to an open item is always kept (a release asks its newest ${ITEM_CALLS})`, async () => {
    const w = await world();
    const { seam, warns } = realSeam();
    await withExt(async (t) => {
      h.standings.set(w.x.id, SUBSCRIPTION);
      await send(t, w.ned, w.g, `${w.at} 先来的`, configWith(seam));
      // 199 more waiting calls of Ned's in the group: ONE item, 200 calls.
      await t.query(
        `insert into external_waiting (agent_id, owner_id, conversation_id, seq, caller_id, lane, via, receipt_to, converted, expires_at)
         select $1, $2, $3, 100000 + g, $4, 'others', 'human', $4, false, now() + interval '7 days' from generate_series(1, $5) g`,
        [w.x.id, w.owner.id, w.g, w.ned.id, WAITING_FUSE - 1],
      );
      // Mia is a new item: kept, whatever Ned has left.
      const mias = await send(t, w.mia, w.g, `${w.at} 我也找它`, configWith(seam));
      expect(await refusalsOf(t, w.x.id)).toEqual([]);
      expect((await callsOf(t, w.x.id)).filter((c) => c.caller === w.mia.id).map((c) => c.seq)).toEqual([mias.seq]);
      // Mia once more: an append to her item, while 201 calls wait — kept: the 200 bounds open items, not the calls within one.
      // (Not Ned: the 200 calls just written are his minute's — a refusal there would be the minute's, not the fuse's.)
      const again = await send(t, w.mia, w.g, `${w.at} 又一句`, configWith(seam));
      expect(await refusalsOf(t, w.x.id)).toEqual([]);
      expect((await callsOf(t, w.x.id)).filter((c) => c.caller === w.mia.id).map((c) => c.seq)).toEqual([mias.seq, again.seq]);
      expect(warns).toEqual([]);
    });
  });

  it(`EXT-22: at ${WAITING_FUSE} open items a NEW sender is not kept — a refusal row too_often for its sender, the log says the fuse tripped; a CONVERTED call (accepted already) is kept past it, no refusal`, async () => {
    const w = await world();
    const { seam, warns } = realSeam();
    await withExt(async (t) => {
      h.standings.set(w.x.id, SUBSCRIPTION);
      // 200 items: one waiting call each, each read by another person (its receipt's reader).
      await t.query(
        `insert into external_waiting (agent_id, owner_id, conversation_id, seq, caller_id, lane, via, receipt_to, converted, expires_at)
         select $1, $2, $3, 100000 + g, $4, 'others', 'human', gen_random_uuid(), false, now() + interval '7 days' from generate_series(1, $5) g`,
        [w.x.id, w.owner.id, w.g, w.ned.id, WAITING_FUSE],
      );
      const mias = await send(t, w.mia, w.g, `${w.at} 第201个`, configWith(seam));
      expect(await refusalsOf(t, w.x.id)).toEqual([{ seq: mias.seq, reason: "too_often" }]);
      expect((await callsOf(t, w.x.id)).filter((c) => c.caller === w.mia.id)).toEqual([]);
      expect(warns).toEqual([expect.objectContaining({ metric: "external_waiting_fuse", items: WAITING_FUSE })]);
      const late = await say(t, w.g, w.mia.id, "早先的");
      expect(await leaveWaiting(t, callOf(w, { seqs: [late], caller: others(w.mia), converted: true }), log)).toMatchObject({ outcome: "kept" });
      expect(await callAt(t, w, late)).toMatchObject({ state: "waiting", caller: w.mia.id });
      expect(await refusalsOf(t, w.x.id)).toEqual([{ seq: mias.seq, reason: "too_often" }]);
    });
  });

  it("EXT-22: the owner's list shows EVERY open item — never only the newest 20, which left older ones out of sight and out of 全部让它处理; the envelope still carries the newest 20", async () => {
    const w = await world();
    await withExt(async (t) => {
      await t.query(
        `insert into external_waiting (agent_id, owner_id, conversation_id, seq, caller_id, lane, via, receipt_to, converted, expires_at)
         select $1, $2, $3, 100000 + g, $4, 'others', 'human', gen_random_uuid(), false, now() + interval '7 days' from generate_series(1, $5) g`,
        [w.x.id, w.owner.id, w.g, w.ned.id, ENVELOPE_ITEMS + 5],
      );
      expect(await listWaiting(t, w.owner.id, w.x.id)).toHaveLength(ENVELOPE_ITEMS + 5);
      expect(await waitingForEnvelope(t, w.x.id)).toHaveLength(ENVELOPE_ITEMS);
    });
  });

  it("the caller's minute counts the 留言 they made on others' Agents (`appendsLastMinute`), never a converted call; over it the next call is a refusal row, not a 留言", async () => {
    const w = await world();
    const { seam } = realSeam();
    await withExt(async (t) => {
      h.standings.set(w.x.id, SUBSCRIPTION);
      const s1 = await say(t, w.g, w.mia.id);
      await leaveWaiting(t, callOf(w, { seqs: [s1], caller: others(w.mia), converted: true }), log);
      expect(await appendsLastMinute(t, w.mia.id)).toBe(0);
      const config = configWith(seam, { agentCallerRunsPerMinute: 1 });
      const first = await send(t, w.mia, w.g, `${w.at} 第一句`, config);
      expect(await appendsLastMinute(t, w.mia.id)).toBe(1);
      const second = await send(t, w.mia, w.g, `${w.at} 第二句`, config);
      expect(await refusalsOf(t, w.x.id)).toEqual([{ seq: second.seq, reason: "too_often" }]);
      expect((await callsOf(t, w.x.id)).map((c) => c.seq)).toEqual([s1, first.seq]);
      await age(t, "caller_id = $1", [w.mia.id], "2 minutes");
      expect(await appendsLastMinute(t, w.mia.id)).toBe(0);
    });
  });

  it("A BATCH OF SEVERAL SENDERS (review Important 5, R7): one hand-over whose calls' receipts go to two people (mia's and ned's messages, no caller) notices the owner of EACH sender, each pushed", async () => {
    const w = await world();
    await withExt(async (t) => {
      const [a, b] = [await say(t, w.g, w.mia.id), await say(t, w.g, w.ned.id)];
      const { kept, stored } = await keep(t, callOf(w, { seqs: [a, b], caller: { id: null, lane: "others" }, converted: true }));
      expect([kept.outcome === "kept" ? kept.notices.length : -1, stored.length]).toEqual([2, 2]);
      expect((await t.query<{ sender: string }>("select sender_id as sender from external_waiting_notices where agent_id = $1 order by sender_id", [w.x.id])).rows.map((r) => r.sender)).toEqual(
        [w.mia.id, w.ned.id].sort(),
      );
    });
  });

  it("the owner's notices are of the Agent's inbox: one per sender per 10 minutes (a second place within them adds none); past six pushed notices of the Agent in an hour the notice is the fold line, not pushed", async () => {
    const w = await world();
    await withExt(async (t) => {
      const e = await seedErrand(app, { a: w.owner, b: w.mia, state: "open", x: w.x.id });
      const inGroup = await keep(t, callOf(w, { seqs: [await say(t, w.g, w.mia.id)], caller: others(w.mia) }));
      const elsewhere = await keep(t, callOf(w, { seqs: [await say(t, e.s!, w.mia.id)], caller: others(w.mia), conv: e.s! }));
      expect([inGroup, elsewhere].map((r) => r.stored.length > 0)).toEqual([true, false]);
      expect(await noticesOf(t, w.x.id)).toHaveLength(1);
      await t.query("insert into external_waiting_notices (owner_id, agent_id, sender_id, text, pushed) select $2, $1, null, 'x', true from generate_series(1, 5)", [w.x.id, w.owner.id]);
      const ned = await keep(t, callOf(w, { seqs: [await say(t, w.g, w.ned.id)], caller: others(w.ned) }));
      expect(ned.stored).toEqual([]);
      expect((await noticesOf(t, w.x.id)).at(-1)).toEqual({ text: "3 人给 你的 外接助手 留了言", pushed: false, owner: w.owner.id });
    });
  });
});

describe("让它处理 names CALLS: exactly those still waiting, as the owner's recorded act", () => {
  it("a release makes ONE run per identity with its caller and lane, asked exactly the calls named by owner_release rows signed by the owner; the calls are released into it; the release is on record; the receipt stays while it is answered", async () => {
    const w = await world();
    await withExt(async (t) => {
      const a = await say(t, w.g, w.mia.id);
      const b = await say(t, w.g, w.mia.id);
      await leaveWaiting(t, callOf(w, { seqs: [a], caller: others(w.mia) }), log);
      await leaveWaiting(t, callOf(w, { seqs: [b], caller: others(w.mia), via: "agent" }), log);
      const ids = (await callsOf(t, w.x.id)).map((c) => c.id);
      const out = await release(t, w, SUBSCRIPTION, ids);
      const runId = out.queued[0]!.run.id;
      expect(out.calls).toEqual(ids.map((id) => ({ id, outcome: "queued", runId })));
      expect(await runOf(t, runId)).toEqual({
        status: "queued",
        caller: w.mia.id,
        lane: "others",
        calls: [a, b],
        covers: b,
        errand: null,
        step: null,
        errandRevision: null,
        asks: [
          { seq: a, kind: "owner_release", by: w.owner.id, rev: null, via: "human" },
          { seq: b, kind: "owner_release", by: w.owner.id, rev: null, via: "agent" },
        ],
      });
      expect((await callsOf(t, w.x.id)).map((c) => [c.state, c.run])).toEqual([
        ["released", runId],
        ["released", runId],
      ]);
      expect((await t.query("select 1 from external_releases rl join external_waiting c on c.release_id = rl.id where rl.owner_id = $1 and rl.act = 'release' and c.run_id = $2", [w.owner.id, runId])).rowCount).toBe(2);
      expect((await receiptsFor(t, w.mia.id, w.g)).map((r) => r.state)).toEqual(["waiting", "waiting"]);
      expect(await listWaiting(t, w.owner.id, w.x.id)).toEqual([]);
    });
  });

  it("RACING APPEND (review 1 #3): shown a, b arrives, the press names a — the run asks a alone, but is SHOWN through b; b waits on, unasked; a press naming a again finds it gone", async () => {
    const w = await world();
    await withExt(async (t) => {
      const a = await miaCalls(t, w);
      const shown = (await listWaiting(t, w.owner.id, w.x.id))[0]!.calls.map((c) => c.id);
      const b = await miaCalls(t, w);
      const out = await release(t, w, SUBSCRIPTION, shown);
      expect(await runOf(t, out.queued[0]!.run.id)).toMatchObject({ calls: [a.seq], covers: b.seq, asks: [{ seq: a.seq }] });
      expect((await callsOf(t, w.x.id)).map((c) => [c.seq, c.state])).toEqual([
        [a.seq, "released"],
        [b.seq, "waiting"],
      ]);
      expect((await release(t, w, SUBSCRIPTION, shown)).calls).toEqual([{ id: a.id, outcome: "gone", runId: null }]);
    });
  });

  it("仅主人 binds EVERY release: in the owner_only and unconfined forms 让它处理, 全部让它处理 and a schedule tick are refused 409 owner_only and nothing changes; not bound → 409 agent_offline; 忽略 is allowed in every form", async () => {
    const w = await world();
    await withExt(async (t) => {
      const { id } = await miaCalls(t, w);
      for (const s of [OWNER_ONLY, UNCONFINED]) {
        expect(await appError(t, () => release(t, w, s, [id]))).toEqual([409, "owner_only"]);
        expect(await appError(t, () => release(t, w, s, []))).toEqual([409, "owner_only"]);
        expect(await appError(t, () => releaseAll(t, w, s))).toEqual([409, "owner_only"]);
      }
      expect(await appError(t, () => release(t, w, standing({ bound: false }), [id]))).toEqual([409, "agent_offline"]);
      expect(await callsOf(t, w.x.id)).toMatchObject([{ state: "waiting", run: null }]);
      expect((await t.query("select 1 from external_releases where agent_id = $1", [w.x.id])).rowCount).toBe(0);
      standAs(w, OWNER_ONLY);
      expect((await dismiss(t, w, [id])).calls).toEqual([{ id, outcome: "dismissed", runId: null }]);
    });
  });

  it("a schedule tick releases every call waiting at that moment, by owner_schedule rows — one run per identity: mia's now, ned's (the pair's one active run taken) pending, then made with ned as its caller", async () => {
    const w = await world();
    await withExt(async (t) => {
      const a = await miaCalls(t, w);
      const b = await miaCalls(t, w, "我也问", w.ned);
      const out = await releaseAll(t, w, SUBSCRIPTION);
      expect(out.calls.map((c) => [c.id, c.outcome])).toEqual([
        [a.id, "queued"],
        [b.id, "pending"],
      ]);
      expect(await runOf(t, out.queued[0]!.run.id)).toMatchObject({ caller: w.mia.id, asks: [{ seq: a.seq, kind: "owner_schedule", by: w.owner.id, rev: null, via: "human" }] });
      await finish(t, out.queued[0]!.run.id);
      const later = await startPendingIn(t, w.x.id, w.g, realSeam().seam);
      expect(await runOf(t, later!.run.id)).toMatchObject({ caller: w.ned.id, asks: [{ seq: b.seq, kind: "owner_schedule" }] });
    });
  });

  it("the standing that decides is the one read UNDER the Agent's lock, not the one the route read before: full on the row the route held, 仅主人 now → 409 owner_only, nothing released", async () => {
    const w = await world();
    await withExt(async (t) => {
      const { id } = await miaCalls(t, w);
      h.standings.set(w.x.id, OWNER_ONLY);
      expect(await appError(t, () => releaseWaiting(t, w.owner.id, { id: w.x.id, external: SUBSCRIPTION }, realSeam().seam, [id], "release"))).toEqual([409, "owner_only"]);
      expect((await callsOf(t, w.x.id))[0]!.state).toBe("waiting");
    });
  });

  it("only the owner's own calls: someone else's ids are `gone`; another owner's Agent → 404 and no release recorded; an in-site Agent (no standing, or no seam) has none", async () => {
    const w = await world();
    const v = await world();
    await withExt(async (t) => {
      const { id } = await miaCalls(t, w);
      h.standings.set(v.x.id, SUBSCRIPTION);
      expect((await releaseWaiting(t, v.owner.id, { id: v.x.id, external: SUBSCRIPTION }, realSeam().seam, [id], "release")).calls[0]!.outcome).toBe("gone");
      expect(await appError(t, () => releaseWaiting(t, v.owner.id, { id: w.x.id, external: SUBSCRIPTION }, realSeam().seam, [id], "release"))).toEqual([404, "not_found"]);
      expect(await appError(t, () => releaseWaiting(t, v.owner.id, { id: w.x.id, external: SUBSCRIPTION }, realSeam().seam, [], "release"))).toEqual([404, "not_found"]);
      expect(await appError(t, () => dismissWaiting(t, v.owner.id, { id: w.x.id, external: SUBSCRIPTION }, realSeam().seam, [id]))).toEqual([404, "not_found"]);
      expect((await release(t, w, null, [id])).calls[0]!.outcome).toBe("gone");
      expect((await releaseWaiting(t, w.owner.id, { id: w.x.id }, undefined, [id], "release")).calls[0]!.outcome).toBe("gone");
      expect(await releaseAllNow(t, w.owner.id, { id: w.x.id, external: null }, realSeam().seam)).toEqual({ calls: [], queued: [] });
      expect((await dismissWaiting(t, w.owner.id, { id: w.x.id, external: null }, realSeam().seam, [id])).calls[0]!.outcome).toBe("gone");
      expect(await callsOf(t, w.x.id)).toMatchObject([{ state: "waiting" }]);
      expect((await t.query("select 1 from external_releases where agent_id in ($1, $2)", [w.x.id, v.x.id])).rowCount).toBe(0);
    });
  });

  it("paused or deleted, read under the Agent's row: 让它处理 and a schedule tick are refused 409 agent_paused / agent_deleted, nothing written", async () => {
    const w = await world();
    await withExt(async (t) => {
      const { id } = await miaCalls(t, w);
      await t.query("update agents set paused = true where principal_id = $1", [w.x.id]);
      expect(await appError(t, () => release(t, w, SUBSCRIPTION, [id]))).toEqual([409, "agent_paused"]);
      expect(await appError(t, () => releaseAll(t, w, SUBSCRIPTION))).toEqual([409, "agent_paused"]);
      await t.query("update agents set paused = false, deleted_at = now() where principal_id = $1", [w.x.id]);
      expect(await appError(t, () => release(t, w, SUBSCRIPTION, [id]))).toEqual([409, "agent_deleted"]);
      expect(await appError(t, () => releaseAll(t, w, SUBSCRIPTION))).toEqual([409, "agent_deleted"]);
      expect(await callsOf(t, w.x.id)).toMatchObject([{ state: "waiting", run: null }]);
      expect((await t.query("select 1 from external_releases where agent_id = $1", [w.x.id])).rowCount).toBe(0);
    });
  });

  it("the table binds an owner_release row to ONE released call of its run (review 1 #7): on a run no call of which was released, of a seq not released, as another act, or for a call of ANOTHER conversation, the table itself refuses (101's trigger) — the writer passing it", async () => {
    const w = await world();
    await withExt(async (t) => {
      const a = await miaCalls(t, w);
      const b = await miaCalls(t, w);
      const run = (await release(t, w, SUBSCRIPTION, [a.id])).queued[0]!.run.id;
      expect((await runOf(t, run)).asks.map((x) => x.seq)).toEqual([a.seq]);
      const forged = (
        await t.query<{ id: string }>(
          `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, covers_seq, triggered_by, caller_id, lane, asker_ids, call_seqs)
           values ('reply', $1, $2, $3, 'queued', $4, 'human', $5, 'others', array[$5::uuid], array[$4::bigint]) returning id`,
          [w.x.conversationId, w.x.id, w.owner.id, b.seq, w.mia.id],
        )
      ).rows[0]!.id;
      const raw = (runId: string, conv: string, seq: number, kind = "owner_release") =>
        t.query(
          `insert into external_run_asks (run_id, conversation_id, seq, rev, kind, authorised_by, caller_id, lane, via) values ($1, $2, $3, null, $4, $5, $6, 'others', 'human')`,
          [runId, conv, seq, kind, w.owner.id, w.mia.id],
        );
      const evidence = /a release's row no release of its run authorised/;
      expect(await throwsWith(t, () => raw(forged, w.x.conversationId, b.seq))).toMatch(evidence);
      const row: Ask = { seq: b.seq, rev: null, kind: "owner_release", authorisedBy: w.owner.id, caller: others(w.mia), via: "human", errand: null };
      expect(await throwsWith(t, () => writeAsks(t, forged, [row], "new"))).toMatch(evidence);
      // The released run: a seq it did not release (b still waits) is refused; so is the schedule's kind for a release's call.
      expect(await throwsWith(t, () => raw(run, w.g, b.seq))).toMatch(evidence);
      // A group call, released "for" a run in X's OWN conversation: the evidence does not cross conversations.
      const rel = (await t.query<{ id: string }>("insert into external_releases (owner_id, agent_id, act) values ($1, $2, 'release') returning id", [w.owner.id, w.x.id])).rows[0]!.id;
      await t.query("update external_waiting set state = 'released', release_id = $2, run_id = $3 where id = $1", [b.id, rel, forged]);
      expect(await throwsWith(t, () => raw(forged, w.x.conversationId, b.seq))).toMatch(evidence);
      expect(await throwsWith(t, () => raw(forged, w.x.conversationId, b.seq, "owner_schedule"))).toMatch(evidence);
      // R9 (the mutation table's rows 44 and 47): ONE thing varied at a time. c is a released call of `run` with no row yet; a row for it
      // on ANOTHER run of the same Agent, place, caller and lane is refused (only the run differs); on its own run as the schedule's act
      // is refused (only the act differs); the very row — its run, its act — is accepted.
      const c = await miaCalls(t, w);
      await t.query("update external_waiting set state = 'released', release_id = (select release_id from external_waiting where id = $2), run_id = $3 where id = $1", [c.id, a.id, run]);
      const other = (
        await t.query<{ id: string }>(
          `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, covers_seq, triggered_by, caller_id, lane, asker_ids, call_seqs)
           values ('reply', $1, $2, $3, 'done', $4, 'human', $5, 'others', array[$5::uuid], array[$4::bigint]) returning id`,
          [w.g, w.x.id, w.owner.id, c.seq, w.mia.id],
        )
      ).rows[0]!.id;
      expect(await throwsWith(t, () => raw(other, w.g, c.seq))).toMatch(evidence);
      expect(await throwsWith(t, () => raw(run, w.g, c.seq, "owner_schedule"))).toMatch(evidence);
      expect(await throwsWith(t, () => raw(run, w.g, c.seq))).toBeNull();
    });
  });

  it("a call never changes what it is (101): its identity, its errand tuple, a later expiry, a state going back, a second release or run — refused; a call is born waiting; a successor is the same call or nothing", async () => {
    const w = await world();
    await withExt(async (t) => {
      const a = await miaCalls(t, w);
      const refused = (sql: string, params: unknown[] = [a.id]) => throwsWith(t, () => t.query(sql, params));
      expect(await refused("update external_waiting set seq = seq + 1 where id = $1")).toMatch(/identity never changes/);
      expect(await refused("update external_waiting set caller_id = null where id = $1")).toMatch(/identity never changes/);
      expect(await refused("update external_waiting set errand_revision = 9 where id = $1")).toMatch(/identity never changes/);
      // R8 (review Important 7): arrival and expiry are immutable, the expiry derived from the arrival — renewing, shortening and backdating
      // are all refused, and an insert's own expiry is ignored for arrival + 7 days.
      const fixed = /arrival and expiry never change/;
      expect(await refused("update external_waiting set expires_at = expires_at + interval '1 second' where id = $1")).toMatch(fixed);
      expect(await refused("update external_waiting set expires_at = expires_at - interval '1 second' where id = $1")).toMatch(fixed);
      expect(await refused("update external_waiting set arrived_at = arrived_at - interval '1 day' where id = $1")).toMatch(fixed);
      const derived = await t.query<{ days: number }>(
        `insert into external_waiting (agent_id, owner_id, conversation_id, seq, caller_id, lane, via, converted, expires_at)
         select agent_id, owner_id, conversation_id, seq + 2000, caller_id, lane, via, converted, arrived_at + interval '1 minute' from external_waiting where id = $1
         returning extract(epoch from expires_at - arrived_at) / 86400 as days`,
        [a.id],
      );
      expect(Number(derived.rows[0]!.days)).toBe(7);
      await release(t, w, SUBSCRIPTION, [a.id]);
      expect(await refused("update external_waiting set state = 'waiting' where id = $1")).toMatch(/forward only/);
      const other = (
        await t.query<{ id: string }>(
          `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, covers_seq, triggered_by, caller_id, lane)
           values ('reply', $1, $2, $3, 'done', 1, 'human', $3, 'own') returning id`,
          [w.x.conversationId, w.x.id, w.owner.id],
        )
      ).rows[0]!.id;
      expect(await refused("update external_waiting set run_id = $2 where id = $1", [a.id, other])).toMatch(/one run/);
      const rel = (await t.query<{ id: string }>("insert into external_releases (owner_id, agent_id, act) values ($1, $2, 'release') returning id", [w.owner.id, w.x.id])).rows[0]!.id;
      expect(await refused("update external_waiting set release_id = $2 where id = $1", [a.id, rel])).toMatch(/released once/);
      expect(
        await refused(
          `insert into external_waiting (agent_id, owner_id, conversation_id, seq, caller_id, lane, via, converted, expires_at, state)
           select agent_id, owner_id, conversation_id, seq + 1000, caller_id, lane, via, converted, expires_at, 'released' from external_waiting where id = $1`,
        ),
      ).toMatch(/born waiting/);
      // A successor of another seq (another call) is refused; of this one, retired in the same statement (R1), accepted.
      const copy = (seqPlus: number) =>
        refused(
          `with r as (update external_waiting set state = 'converted' where id = $1 returning id)
           insert into external_waiting (agent_id, owner_id, conversation_id, seq, caller_id, lane, via, askers, receipt_to, converted, arrived_at, expires_at, retry_of)
           select agent_id, owner_id, conversation_id, seq + ${seqPlus}, caller_id, lane, via, askers, receipt_to, converted, arrived_at, expires_at, id from external_waiting where id = (select id from r)`,
        );
      expect(await copy(1)).toMatch(/same call/);
      expect(await copy(0)).toBeNull();
    });
  });
});

describe("a released call's run, its end, and the one active run of a pair", () => {
  it("pending: with the Agent's run there active, the release is recorded and its run is made when that run ends (`startPendingIn`)", async () => {
    const w = await world();
    const { seam } = realSeam();
    await withExt(async (t) => {
      h.standings.set(w.x.id, SUBSCRIPTION);
      const owners = await send(t, w.owner, w.g, `${w.at} 你看看`, configWith(seam));
      expect(owners.triggered.runs).toHaveLength(1);
      const a = await miaCalls(t, w);
      const out = await release(t, w, SUBSCRIPTION, [a.id]);
      expect(out).toEqual({ calls: [{ id: a.id, outcome: "pending", runId: null }], queued: [] });
      expect(await startPendingIn(t, w.x.id, w.g, seam)).toBeNull();
      await finish(t, owners.triggered.runs[0]!.run.id);
      await lockConversation(t, w.g);
      const made = await startPendingIn(t, w.x.id, w.g, seam);
      expect((await runOf(t, made!.run.id)).asks).toEqual([{ seq: a.seq, kind: "owner_release", by: w.owner.id, rev: null, via: "human" }]);
    });
  });

  it("ONE PRESS, ONE RUN (review 1 #1): posted → answered (no receipt); failed → a SUCCESSOR waits (a new id, the same call, arrival and expiry), with 重试; a delayed duplicate of the first press finds its id spent and makes NO run; 重试 of what is shown now does", async () => {
    const w = await world();
    await withExt(async (t) => {
      const a = await miaCalls(t, w);
      const first = (await release(t, w, SUBSCRIPTION, [a.id])).queued[0]!.run.id;
      await fail(t, first);
      expect(await settleWaitingRun(t, first)).toBe(1);
      const [old, successor] = await callsOf(t, w.x.id);
      expect(old).toMatchObject({ id: a.id, state: "converted", run: first });
      expect(successor).toMatchObject({ seq: a.seq, state: "waiting", retryOf: a.id, run: null, arrived: old!.arrived, expires: old!.expires });
      expect((await listWaiting(t, w.owner.id, w.x.id))[0]).toMatchObject({ retry: true, calls: [{ id: successor!.id, retry: true }] });
      const before = await runsOfX(t, w);
      expect(await release(t, w, SUBSCRIPTION, [a.id])).toEqual({ calls: [{ id: a.id, outcome: "gone", runId: null }], queued: [] });
      expect(await runsOfX(t, w)).toBe(before);
      const second = (await release(t, w, SUBSCRIPTION, [successor!.id])).queued[0]!.run.id;
      expect((await runOf(t, second)).asks).toEqual([{ seq: a.seq, kind: "owner_release", by: w.owner.id, rev: null, via: "human" }]);
      // T3 (fix round 2): `done` with NO reply message is no answer — a successor waits again, and mia reads the neutral receipt.
      await finish(t, second);
      expect(await settleWaitingRun(t, second)).toBe(1);
      expect(await receiptsFor(t, w.mia.id, w.g)).toEqual([{ seq: a.seq, agentId: w.x.id, state: "waiting", text: "外接助手 暂时不能自动回复，已告诉 主人甲。" }]);
      expect((await callsOf(t, w.x.id)).map((c) => c.state).sort()).toEqual(["converted", "converted", "waiting"]);
      // Posted: answered, no receipt.
      const third = (await release(t, w, SUBSCRIPTION, [(await callAt(t, w, a.seq)).id])).queued[0]!.run.id;
      await insertMessage(t, w.g, w.x.id, "text", { text: "答复" }, third);
      await finish(t, third);
      expect(await settleWaitingRun(t, third)).toBe(0);
      expect(await receiptsFor(t, w.mia.id, w.g)).toEqual([]);
      expect((await callsOf(t, w.x.id)).map((c) => c.state).sort()).toEqual(["answered", "converted", "converted"]);
    });
  });

  it("A PRESS NEVER MEETS A CALL IT WAS NOT SHOWN (re-review 1 #1, re-review 2 #1): shown {a, b, c}, a delayed press of {a} runs a; b and c ignored; the run fails; d arrives — the old press of {a, b, c} replayed authorises NOTHING; a double press of what is shown now makes one run", async () => {
    const w = await world();
    await withExt(async (t) => {
      const [a, b, c] = [await miaCalls(t, w), await miaCalls(t, w), await miaCalls(t, w)];
      const shown = (await listWaiting(t, w.owner.id, w.x.id))[0]!.calls.map((x) => x.id);
      expect(shown).toEqual([a.id, b.id, c.id]);
      const run1 = (await release(t, w, SUBSCRIPTION, [a.id])).queued[0]!.run.id;
      expect((await dismiss(t, w, [b.id, c.id])).calls.map((x) => x.outcome)).toEqual(["dismissed", "dismissed"]);
      await fail(t, run1);
      await settleWaitingRun(t, run1);
      const d = await miaCalls(t, w, "一条主人从没看过的");
      const before = await runsOfX(t, w);
      expect((await release(t, w, SUBSCRIPTION, shown)).calls.map((x) => x.outcome)).toEqual(["gone", "gone", "gone"]);
      expect(await runsOfX(t, w)).toBe(before);
      const now = (await listWaiting(t, w.owner.id, w.x.id))[0]!.calls;
      expect(now.map((x) => [x.seq, x.retry])).toEqual([
        [a.seq, true],
        [d.seq, false],
      ]);
      const ids = now.map((x) => x.id);
      const twice = await release(t, w, SUBSCRIPTION, [...ids, ...ids]);
      expect(twice.queued).toHaveLength(1);
      expect((await runOf(t, twice.queued[0]!.run.id)).asks.map((x) => x.seq)).toEqual([a.seq, d.seq]);
      expect((await release(t, w, SUBSCRIPTION, ids)).calls.map((x) => x.outcome)).toEqual(["gone", "gone"]);
      expect(await runsOfX(t, w)).toBe(before! + 1);
    });
  });

  it("A RUN THAT POSTED IS ANSWERED (review Important 2, R2): stopped AFTER its reply was posted, its calls are settled by the message row — `answered`, never reoffered, no receipt, and no expiry receipt seven days on; through the sweep's recovery the same", async () => {
    const w = await world();
    for (const via of ["end", "sweep"] as const) {
      await withExt(async (t) => {
        const a = await miaCalls(t, w);
        await age(t, "id = $1", [a.id], "6 days");
        const run = (await release(t, w, SUBSCRIPTION, [a.id])).queued[0]!.run.id;
        await t.query("update agent_runs set status = 'running' where id = $1", [run]);
        await insertMessage(t, w.g, w.x.id, "text", { text: "答复" }, run);
        await fail(t, run, "stopped");
        expect(via === "end" ? await settleWaitingRun(t, run) : await settleEndedRuns(t)).toBe(0);
        expect((await callsOf(t, w.x.id)).map((c) => [c.id, c.state])).toEqual([[a.id, "answered"]]);
        expect(await listWaiting(t, w.owner.id, w.x.id)).toEqual([]);
        expect(await receiptsFor(t, w.mia.id, w.g)).toEqual([]);
        t = await pastExpiry(t, a.id);
        expect((await expireDue(t)).expired).toBe(0);
        expect(await receiptsFor(t, w.mia.id, w.g)).toEqual([]);
        expect((await release(t, w, SUBSCRIPTION, [a.id])).calls[0]!.outcome).toBe("gone");
      });
    }
  });

  it("S3's 重试 AND THE SUCCESSOR ARE ONE PATH (review Important 3, R2): the owner's 重试 of a failed release run consumes the successor — a release of the successor afterwards answers nothing a second time; a 重试 before the run is settled leaves nothing waiting either", async () => {
    const w = await world();
    const { seam } = realSeam();
    for (const settledFirst of [true, false]) {
      await withExt(async (t) => {
        h.standings.set(w.x.id, SUBSCRIPTION);
        const a = await miaCalls(t, w);
        const run1 = (await release(t, w, SUBSCRIPTION, [a.id])).queued[0]!.run.id;
        await fail(t, run1);
        if (settledFirst) expect(await settleWaitingRun(t, run1)).toBe(1);
        const successor = (await callsOf(t, w.x.id)).find((c) => c.retryOf === a.id);
        expect(successor === undefined).toBe(!settledFirst);
        const retried = await retryRun(t, w.owner.id, w.g, run1, configWith(seam));
        expect((await runOf(t, retried.run.id)).asks).toMatchObject([{ seq: a.seq, kind: "owner_retry" }]);
        await settleWaitingRun(t, run1);
        await settleEndedRuns(t);
        expect(await listWaiting(t, w.owner.id, w.x.id)).toEqual([]);
        const live = (await callsOf(t, w.x.id)).filter((c) => c.state === "waiting" || c.state === "released");
        expect(live.map((c) => [c.seq, c.state, c.run])).toEqual([[a.seq, "released", retried.run.id]]);
        const before = await runsOfX(t, w);
        for (const c of await callsOf(t, w.x.id)) expect((await release(t, w, SUBSCRIPTION, [c.id])).calls[0]!.outcome).toBe("gone");
        expect(await runsOfX(t, w)).toBe(before);
        const asked = await t.query("select 1 from external_run_asks k join agent_runs r on r.id = k.run_id where r.agent_id = $1 and k.seq = $2 and r.status in ('queued', 'running')", [w.x.id, a.seq]);
        expect(asked.rowCount).toBe(1);
      });
    }
  });

  it("failed while a later call of the same sender waits: NOTHING MERGES — the successor and the later call are two rows; a press of what was shown before (the later call) takes it alone", async () => {
    const w = await world();
    await withExt(async (t) => {
      const a = await miaCalls(t, w);
      const run = (await release(t, w, SUBSCRIPTION, [a.id])).queued[0]!.run.id;
      const b = await miaCalls(t, w);
      await fail(t, run);
      await settleWaitingRun(t, run);
      const waiting = (await callsOf(t, w.x.id)).filter((c) => c.state === "waiting");
      expect(waiting.map((c) => [c.seq, c.retryOf])).toEqual([
        [a.seq, a.id],
        [b.seq, null],
      ]);
      const out = await release(t, w, SUBSCRIPTION, [b.id]);
      expect((await runOf(t, out.queued[0]!.run.id)).asks.map((x) => x.seq)).toEqual([b.seq]);
      expect((await callsOf(t, w.x.id)).filter((c) => c.state === "waiting").map((c) => c.seq)).toEqual([a.seq]);
    });
  });

  it("a released call's rows that leave its run at the offer (the form dropped to 仅主人 meanwhile) get their SUCCESSOR — one waiting row of that call, never two; the run ends cancelled; the press that made it is spent", async () => {
    const w = await world();
    const { seam } = realSeam();
    await withExt(async (t) => {
      h.standings.set(w.x.id, SUBSCRIPTION);
      const a = await miaCalls(t, w);
      const run = (await release(t, w, SUBSCRIPTION, [a.id])).queued[0]!.run.id;
      h.standings.set(w.x.id, OWNER_ONLY);
      const offer = await offerRun(t, run, OWNER_ONLY, configWith(seam));
      expect(offer.offer).toBeNull();
      expect((await runOf(t, run)).status).toBe("cancelled");
      expect((await callsOf(t, w.x.id)).map((c) => [c.seq, c.state, c.retryOf])).toEqual([
        [a.seq, "converted", null],
        [a.seq, "waiting", a.id],
      ]);
      expect(await settleWaitingRun(t, run)).toBe(0);
      expect((await callsOf(t, w.x.id)).filter((c) => c.state === "waiting")).toHaveLength(1);
      h.standings.set(w.x.id, SUBSCRIPTION);
      expect((await release(t, w, SUBSCRIPTION, [a.id])).calls[0]!.outcome).toBe("gone");
    });
  });
});

describe("expiry: each call its own seven days, never renewed; never silently unanswered", () => {
  it("a call seven days past its arrival expires: its sender reads 「{主人} 7 天内没有处理这条留言，{Agent} 不会回复它了。」; an ignored one keeps the neutral line until then, and reads the same after", async () => {
    const w = await world();
    await withExt(async (t) => {
      const a = await miaCalls(t, w);
      const b = await miaCalls(t, w, "在吗", w.ned);
      // Both arrived six days ago. b is ignored before its days are over.
      await age(t, "agent_id = $1", [w.x.id], "6 days");
      await dismiss(t, w, [b.id]);
      expect((await expireDue(t)).expired).toBe(0);
      expect((await receiptsFor(t, w.ned.id, w.g))[0]!.text).toBe("外接助手 暂时不能自动回复，已告诉 主人甲。");
      t = await pastExpiry(t, a.id, b.id);
      expect((await expireDue(t)).expired).toBe(1);
      expect((await callsOf(t, w.x.id)).map((c) => [c.id, c.state, c.why])).toEqual([
        [a.id, "expired", "days"],
        [b.id, "dismissed", null],
      ]);
      const line = "主人甲 7 天内没有处理这条留言，外接助手 不会回复它了。";
      expect(await receiptsFor(t, w.mia.id, w.g)).toEqual([{ seq: a.seq, agentId: w.x.id, state: "expired", text: line }]);
      expect(await receiptsFor(t, w.ned.id, w.g)).toEqual([{ seq: b.seq, agentId: w.x.id, state: "expired", text: line }]);
      expect((await release(t, w, SUBSCRIPTION, [a.id])).calls[0]!.outcome).toBe("gone");
    });
  });

  it("NOTHING RENEWS A CALL (review 1 #5, re-review 2 #5): a later call of the same sender has its own seven days and leaves the earlier's as they were; the earlier expires on its own; a release of a lapsed call expires it, no run", async () => {
    const w = await world();
    await withExt(async (t) => {
      const a = await miaCalls(t, w);
      await age(t, "id = $1", [a.id], "6 days 23 hours");
      const was = (await callAt(t, w, a.seq)).expires;
      const b = await miaCalls(t, w);
      expect((await callAt(t, w, a.seq)).expires).toBe(was);
      await age(t, "id = $1", [a.id], "1 hour 1 second");
      expect(await release(t, w, SUBSCRIPTION, [a.id, b.id])).toMatchObject({ calls: [{ id: a.id, outcome: "expired" }, { id: b.id, outcome: "queued" }] });
      expect((await runOf(t, (await callAt(t, w, b.seq)).run!)).asks.map((x) => x.seq)).toEqual([b.seq]);
      expect((await receiptsFor(t, w.mia.id, w.g)).map((r) => [r.seq, r.state])).toEqual([
        [a.seq, "expired"],
        [b.seq, "waiting"],
      ]);
    });
  });

  it("a released call whose run ended without its end reaching the 留言 (a pause's bulk cancel) is settled by the sweep's recovery: cancelled → a successor waits, with 重试; done with its reply → answered — never released for good", async () => {
    const w = await world();
    await withExt(async (t) => {
      const a = await miaCalls(t, w);
      const run1 = (await release(t, w, SUBSCRIPTION, [a.id])).queued[0]!.run.id;
      await fail(t, run1, "cancelled");
      expect(await settleEndedRuns(t)).toBe(1);
      expect((await callAt(t, w, a.seq))).toMatchObject({ state: "waiting", retryOf: a.id });
      const b = await miaCalls(t, w, "在吗", w.ned);
      const run2 = (await release(t, w, SUBSCRIPTION, [b.id])).queued[0]!.run.id;
      await insertMessage(t, w.g, w.x.id, "text", { text: "答复" }, run2);
      await finish(t, run2);
      expect(await settleEndedRuns(t)).toBe(0);
      expect((await callAt(t, w, b.seq)).state).toBe("answered");
      expect(await receiptsFor(t, w.ned.id, w.g)).toEqual([]);
    });
  });
});

describe("errand calls: each call its own turn, released unchanged; expired with the errand; the errand's markers never S4's", () => {
  /** X's errand with mia's Y, done and listening; a late report owed to X converted at its offer (`offerRun` hands it over as this). */
  async function lateReport(t: Tx, w: World) {
    const y = (await mustCreateAgent(app, w.mia, { handle: `wty${w.tag}${++n}` })).id as string;
    const e = await seedErrand(app, { a: w.owner, b: w.mia, state: "done", x: w.x.id, y });
    await t.query("update errands set listening_until = now() + interval '1 hour' where id = $1", [e.errand.id]);
    await setOwed(t, e.errand.id, "initiator", "late");
    const seq = await say(t, e.s!, y, "补充一句");
    const errand = { id: e.errand.id, step: "report" as const, report: "late" as const, turn: null, revision: e.errand.revision };
    await leaveWaiting(t, callOf(w, { seqs: [seq], caller: { id: w.owner.id, lane: "own" }, conv: e.s!, via: "agent", errand, converted: true }), log);
    const id = (await callsOf(t, w.x.id)).find((c) => c.seq === seq)!.id;
    return { e, y, seq, errand, id };
  }
  /** Another late report of Y's in the thread, of errand `errand` (its tuple as given), kept for X. */
  async function anotherLate(t: Tx, w: World, s: string, y: string, errand: WaitingCall["errand"]) {
    const seq = await say(t, s, y, "又补充一句");
    await leaveWaiting(t, callOf(w, { seqs: [seq], caller: { id: w.owner.id, lane: "own" }, conv: s, via: "agent", errand, converted: true }), log);
    return { seq, id: (await callsOf(t, w.x.id)).find((c) => c.seq === seq && c.state === "waiting")!.id };
  }
  const marker = async (t: Tx, id: string) => (await t.query<{ initiator_owed: string | null }>(`select ${owedColumn("initiator")} from errands where id = $1`, [id])).rows[0]!.initiator_owed;

  it("the call keeps the errand turn and caller A (lane own); its receipt goes to the person who wrote the message (B, Y's owner); 让它处理 queues the late report run unchanged, by owner_release rows carrying the errand", async () => {
    const w = await world();
    await withExt(async (t) => {
      const { e, seq, id } = await lateReport(t, w);
      expect(await callsOf(t, w.x.id)).toMatchObject([{ caller: w.owner.id, lane: "own", errand: e.errand.id, seq }]);
      expect((await receiptsFor(t, w.mia.id, e.s!)).map((r) => r.seq)).toEqual([seq]);
      expect(await receiptsFor(t, w.owner.id, e.s!)).toEqual([]);
      const run = (await release(t, w, SUBSCRIPTION, [id])).queued[0]!.run.id;
      expect(await runOf(t, run)).toMatchObject({ caller: w.owner.id, lane: "own", errand: e.errand.id, step: "report", calls: [seq], asks: [{ seq, kind: "owner_release", by: w.owner.id, rev: null, via: "agent" }] });
      expect((await t.query<{ r: string }>("select errand_report as r from agent_runs where id = $1", [run])).rows[0]!.r).toBe("late");
    });
  });

  it("ERRAND MARKERS ARE NOT S4's (review Critical 2, R3): ignoring an older late report's call, expiring one and releasing one leave every owed marker of the errand exactly as it was (a newer report owed while another run is active is never cleared by an older call); a released call's run reads the thread through its latest message", async () => {
    const w = await world();
    const markers = async (t: Tx, id: string) =>
      (await t.query(`select ${owedColumn("initiator")}, ${owedColumn("target")}, initiator_turns, target_turns, revision from errands where id = $1`, [id])).rows[0];
    for (const act of ["dismiss", "expire", "release"] as const) {
      await withExt(async (t) => {
        const { e, y, seq, id } = await lateReport(t, w);
        // The errand owes X a late report (a newer one than the call's, for all S4 can tell: the same kind, revision and no turn).
        const was = await markers(t, e.errand.id);
        expect(was).toMatchObject({ initiator_owed: "late" });
        const since = await say(t, e.s!, y, "之后又说了一句");
        if (act === "dismiss") expect((await dismiss(t, w, [id])).calls[0]!.outcome).toBe("dismissed");
        else if (act === "expire") {
          await t.query("update errands set listening_until = now() - interval '1 second' where id = $1", [e.errand.id]);
          expect((await expireDue(t)).expired).toBe(1);
        } else {
          const run = (await release(t, w, SUBSCRIPTION, [id])).queued[0]!.run.id;
          expect(await runOf(t, run)).toMatchObject({ calls: [seq], covers: since, step: "report" });
        }
        expect([act, await markers(t, e.errand.id)]).toEqual([act, was]);
      });
    }
  });

  it("NO RECEIPT REVEALS A DISMISSAL (review Important 6, R3): two calls of one errand, one ignored before the errand ends — once it stops listening both read the SAME expiry line (before the sweep and after it); before, both the neutral one", async () => {
    const w = await world();
    await withExt(async (t) => {
      const { e, y, errand, id, seq } = await lateReport(t, w);
      const more = await anotherLate(t, w, e.s!, y, errand);
      await dismiss(t, w, [id]);
      const lines = async () => (await receiptsFor(t, w.mia.id, e.s!)).map((r) => [r.seq, r.state, r.text]);
      const neutral = WAITING_COPY.receipt("外接助手", "主人甲");
      expect(await lines()).toEqual([
        [seq, "waiting", neutral],
        [more.seq, "waiting", neutral],
      ]);
      await t.query("update errands set listening_until = now() - interval '1 second' where id = $1", [e.errand.id]);
      const ended = WAITING_COPY.expiredErrand("外接助手");
      const both = [
        [seq, "expired", ended],
        [more.seq, "expired", ended],
      ];
      expect(await lines()).toEqual(both);
      expect((await expireDue(t)).expired).toBe(1);
      expect(await lines()).toEqual(both);
    });
  });

  it("the table binds a release's row to the CALL's OWN errand tuple (re-review 1 #7): a run of the same errand at another revision, its call released into it, is refused its row (101's trigger); a run of the call's own turn is accepted", async () => {
    const w = await world();
    await withExt(async (t) => {
      const { e, y, seq, errand } = await lateReport(t, w);
      const forge = async (revision: number) => {
        await t.query("update agent_runs set status = 'done', finished_at = now() where agent_id = $1 and conversation_id = $2 and status in ('queued', 'running')", [w.x.id, e.s!]);
        const s = (await anotherLate(t, w, e.s!, y, errand)).seq;
        const call = (await callsOf(t, w.x.id)).find((c) => c.seq === s)!.id;
        const run = (
          await t.query<{ id: string }>(
            `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, covers_seq, triggered_by, caller_id, lane, asker_ids, call_seqs,
                                     errand_id, errand_step, errand_report, errand_turn, errand_revision)
             values ('reply', $1, $2, $3, 'queued', $4, 'agent', $3, 'own', array[$3::uuid], array[$4::bigint], $5, 'report', 'late', null, $6) returning id`,
            [e.s!, w.x.id, w.owner.id, s, e.errand.id, revision],
          )
        ).rows[0]!.id;
        const rel = (await t.query<{ id: string }>("insert into external_releases (owner_id, agent_id, act) values ($1, $2, 'release') returning id", [w.owner.id, w.x.id])).rows[0]!.id;
        await t.query("update external_waiting set state = 'released', release_id = $2, run_id = $3 where id = $1", [call, rel, run]);
        const row: Ask = { seq: s, rev: null, kind: "owner_release", authorisedBy: w.owner.id, caller: { id: w.owner.id, lane: "own" }, via: "agent", errand: { ...errand, revision } };
        return throwsWith(t, () => writeAsks(t, run, [row], "new"));
      };
      expect(seq).toBeGreaterThan(0);
      expect(await forge(errand.revision + 1)).toMatch(/a release's row no release of its run authorised/);
      expect(await forge(errand.revision)).toBeNull();
    });
  });

  it("AN ERRAND CALL RELEASED AFTER ANOTHER TURN OF THE SAME ERRAND WAS DISMISSED (re-review 2 #3): revision r's call failed and waits again; the errand moved to r + 1 and owes its late report; r + 1's call is dismissed — releasing r's successor queues r's turn, never r + 1's, and r + 1's call stays dismissed; dismissing r's successor instead leaves r + 1's call waiting; the errand's marker is never S4's to touch (R3)", async () => {
    const w = await world();
    for (const then of ["release r", "dismiss r"] as const) {
      await withExt(async (t) => {
        const { e, y, errand, id } = await lateReport(t, w);
        const run1 = (await release(t, w, SUBSCRIPTION, [id])).queued[0]!.run.id;
        await fail(t, run1);
        await settleWaitingRun(t, run1);
        const successor = (await callsOf(t, w.x.id)).find((c) => c.retryOf === id)!;
        expect(successor).toMatchObject({ state: "waiting", errandRevision: errand.revision });
        await t.query("update errands set revision = revision + 1 where id = $1", [e.errand.id]);
        await setOwed(t, e.errand.id, "initiator", "late");
        const next = await anotherLate(t, w, e.s!, y, { ...errand, revision: errand.revision + 1 });
        if (then === "release r") {
          await dismiss(t, w, [next.id]);
          expect(await marker(t, e.errand.id)).toBe("late");
          const run2 = (await release(t, w, SUBSCRIPTION, [successor.id])).queued[0]!.run.id;
          expect(await runOf(t, run2)).toMatchObject({ errand: e.errand.id, errandRevision: errand.revision, calls: [successor.seq] });
          expect((await callsOf(t, w.x.id)).find((c) => c.id === next.id)).toMatchObject({ state: "dismissed", run: null });
          expect((await t.query("select 1 from agent_runs where errand_id = $1 and errand_revision = $2", [e.errand.id, errand.revision + 1])).rowCount).toBe(0);
        } else {
          await dismiss(t, w, [successor.id]);
          expect(await marker(t, e.errand.id)).toBe("late");
          expect((await callsOf(t, w.x.id)).find((c) => c.id === next.id)!.state).toBe("waiting");
        }
      });
    }
  });

  it("TURNS DO NOT MAKE GROUPS (review Important 4, R6): 21 errand turns written by one sender in one place are ONE group of the list (its calls by number), so a later sender's group is still shown; releasing that group's ids makes one run per turn — the first now, the others pending", async () => {
    const w = await world();
    await withExt(async (t) => {
      const y = (await mustCreateAgent(app, w.mia, { handle: `wtg${w.tag}${++n}` })).id as string;
      const e = await seedErrand(app, { a: w.owner, b: w.mia, state: "done", x: w.x.id, y });
      await t.query("update errands set listening_until = now() + interval '1 hour' where id = $1", [e.errand.id]);
      const seqs: number[] = [];
      for (let turn = 1; turn <= ENVELOPE_ITEMS + 1; turn++) {
        const seq = await say(t, e.s!, y, `第${turn}步`);
        seqs.push(seq);
        const errand = { id: e.errand.id, step: "step" as const, report: null, turn, revision: e.errand.revision };
        await leaveWaiting(t, callOf(w, { seqs: [seq], caller: { id: w.owner.id, lane: "own" }, conv: e.s!, via: "agent", errand, converted: true }), log);
      }
      const ned = await miaCalls(t, w, "我也找它", w.ned);
      const groups = await listWaiting(t, w.owner.id, w.x.id);
      expect(groups.map((g) => [g.sender?.id, g.conversation.id, g.calls.map((c) => c.seq)])).toEqual([
        [w.ned.id, w.g, [ned.seq]],
        [w.mia.id, e.s!, seqs],
      ]);
      expect(groups[1]!.calls.every((c) => c.errand && c.lane === "own")).toBe(true);
      const out = await release(
        t,
        w,
        SUBSCRIPTION,
        groups[1]!.calls.map((c) => c.id),
      );
      expect(out.calls.map((c) => c.outcome)).toEqual(["queued", ...seqs.slice(1).map(() => "pending")]);
      expect((await runOf(t, out.queued[0]!.run.id)).calls).toEqual([seqs[0]]);
    });
  });

  it("ONE LINEAGE, ONE LIVE ROW (review Critical 1, R1): a released errand call's run fails; before it is settled ANOTHER errand turn referring to the SAME message waits — the failed call still gets its successor (another lineage never suppresses it), both wait; a second live row of one lineage is refused by the table", async () => {
    const w = await world();
    await withExt(async (t) => {
      const { e, seq, errand, id } = await lateReport(t, w);
      const run1 = (await release(t, w, SUBSCRIPTION, [id])).queued[0]!.run.id;
      await leaveWaiting(t, callOf(w, { seqs: [seq], caller: { id: w.owner.id, lane: "own" }, conv: e.s!, via: "agent", errand: { ...errand, revision: errand.revision + 1 }, converted: true }), log);
      const other = (await callsOf(t, w.x.id)).find((c) => c.seq === seq && c.state === "waiting")!;
      expect(other.errandRevision).toBe(errand.revision + 1);
      await fail(t, run1);
      expect(await settleWaitingRun(t, run1)).toBe(1);
      const rows = await callsOf(t, w.x.id);
      expect(rows.find((c) => c.id === id)).toMatchObject({ state: "converted" });
      const successor = rows.find((c) => c.retryOf === id);
      expect(successor).toMatchObject({ seq, state: "waiting", errandRevision: errand.revision });
      expect(rows.filter((c) => c.state === "waiting").map((c) => c.id).sort()).toEqual([other.id, successor!.id].sort());
      // The table (101): the successor is of the call's lineage; a released call is retired only by the statement inserting its successor;
      // a successor of a call still live (two live rows of one lineage) is refused.
      const lineage = async (id: string) => (await t.query<{ r: string }>("select root_call_id as r from external_waiting where id = $1", [id])).rows[0]!.r;
      expect([await lineage(successor!.id), await lineage(other.id)]).toEqual([id, other.id]);
      const rel = (await t.query<{ id: string }>("insert into external_releases (owner_id, agent_id, act) values ($1, $2, 'release') returning id", [w.owner.id, w.x.id])).rows[0]!.id;
      await t.query("update external_waiting set state = 'released', release_id = $2 where id = $1", [successor!.id, rel]);
      expect(await throwsWith(t, () => t.query("update external_waiting set state = 'converted' where id = $1", [successor!.id]))).toMatch(/retired only with its successor/);
      const copy = `insert into external_waiting (agent_id, owner_id, conversation_id, seq, caller_id, lane, via, askers, receipt_to, converted, errand_id, errand_step,
                      errand_report, errand_turn, errand_revision, arrived_at, expires_at, retry_of)
                    select agent_id, owner_id, conversation_id, seq, caller_id, lane, via, askers, receipt_to, converted, errand_id, errand_step, errand_report,
                      errand_turn, errand_revision, arrived_at, expires_at, id from external_waiting where id = $1`;
      expect(await throwsWith(t, () => t.query(copy, [successor!.id]))).toMatch(/same call/);
      expect(await throwsWith(t, () => t.query(`with r as (update external_waiting set state = 'converted' where id = $1 returning id) ${copy.replace("where id = $1", "where id = (select id from r)")}`, [successor!.id]))).toBeNull();
    });
  });

  /**
   * T3's table (S4R fix round 2): a run that held released calls ends; each call is settled by what durably exists for ITS kind — an
   * ordinary call (or an errand turn that is no report) by its reply message (`client_txn` = the run's id), a report turn by its report's
   * row (the errands' `reportWritten` rule) or a `done` end (a report that had nothing new to say: the errands count it done) — whatever
   * status the end recorded. Answered → no receipt, never offered again. Not answered → a successor waits (重试), and its sender reads the
   * neutral receipt (then the expiry line after its days). A run still running settles nothing.
   */
  const T3_TABLE = [
    { kind: "ordinary", end: "done", evidence: true, then: "answered" },
    { kind: "ordinary", end: "done", evidence: false, then: "successor" },
    { kind: "ordinary", end: "stopped", evidence: true, then: "answered" },
    { kind: "ordinary", end: "failed", evidence: false, then: "successor" },
    { kind: "ordinary", end: "cancelled", evidence: false, then: "successor" },
    { kind: "ordinary", end: "running", evidence: false, then: "released" },
    { kind: "report", end: "stopped", evidence: true, then: "answered" },
    { kind: "report", end: "cancelled", evidence: true, then: "answered" },
    { kind: "report", end: "done", evidence: false, then: "answered" },
    { kind: "report", end: "failed", evidence: false, then: "successor" },
  ] as const;
  it.each(T3_TABLE)("T3, settlement by evidence per call: a $kind call, its run ended $end, evidence $evidence → $then", async (row) => {
    const w = await world();
    for (const via of ["end", "sweep"] as const) {
      await withExt(async (t) => {
        const made = row.kind === "ordinary" ? { conv: w.g, ...(await miaCalls(t, w)) } : await lateReport(t, w).then((r) => ({ conv: r.e.s!, seq: r.seq, id: r.id, errand: r.e.errand.id }));
        const run = (await release(t, w, SUBSCRIPTION, [made.id])).queued[0]!.run.id;
        await t.query("update agent_runs set status = 'running', started_at = now() where id = $1", [run]);
        if (row.evidence && row.kind === "ordinary") await insertMessage(t, made.conv, w.x.id, "text", { text: "答复" }, run);
        if (row.evidence && row.kind === "report") {
          await t.query("insert into errand_reports (errand_id, side, n, kind, text) values ($1, 'initiator', 50, 'late', '补充的报告')", [(made as { errand: string }).errand]);
        }
        if (row.end === "done") await finish(t, run);
        else if (row.end !== "running") await fail(t, run, row.end);
        const offered = via === "end" ? await settleWaitingRun(t, run) : await settleEndedRuns(t);
        expect(offered).toBe(row.then === "successor" ? 1 : 0);
        const states = (await callsOf(t, w.x.id)).map((c) => c.state);
        const receipts = await receiptsFor(t, w.mia.id, made.conv);
        if (row.then === "answered") {
          expect([states, receipts]).toEqual([["answered"], []]);
          expect((await release(t, w, SUBSCRIPTION, [made.id])).calls[0]!.outcome).toBe("gone");
          expect(await listWaiting(t, w.owner.id, w.x.id)).toEqual([]);
        } else {
          expect(states).toEqual(row.then === "successor" ? ["converted", "waiting"] : ["released"]);
          expect(receipts).toEqual([{ seq: made.seq, agentId: w.x.id, state: "waiting", text: WAITING_COPY.receipt("外接助手", "主人甲") }]);
          if (row.then === "successor") expect((await listWaiting(t, w.owner.id, w.x.id))[0]!.calls).toMatchObject([{ seq: made.seq, retry: true }]);
        }
      });
    }
  });

  it("its errand stops listening → the call expires at once (`errand`), the errand's owed marker untouched (R3: the errands'), and B reads that it will not be answered", async () => {
    const w = await world();
    await withExt(async (t) => {
      const { e, seq } = await lateReport(t, w);
      expect(await marker(t, e.errand.id)).toBe("late");
      expect((await expireDue(t)).expired).toBe(0);
      await t.query("update errands set listening_until = now() - interval '1 second' where id = $1", [e.errand.id]);
      expect((await expireDue(t)).expired).toBe(1);
      expect(await callsOf(t, w.x.id)).toMatchObject([{ state: "expired", why: "errand" }]);
      expect(await marker(t, e.errand.id)).toBe("late");
      expect(await receiptsFor(t, w.mia.id, e.s!)).toEqual([{ seq, agentId: w.x.id, state: "expired", text: WAITING_COPY.expiredErrand("外接助手") }]);
    });
  });

  it("released while X's run there is active (pending), and its errand stops listening before that run ends: when it ends nothing starts — the call expires (`errand`)", async () => {
    const w = await world();
    await withExt(async (t) => {
      const { e, id } = await lateReport(t, w);
      const busy = (
        await t.query<{ id: string }>(
          `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, covers_seq, triggered_by, caller_id, lane)
           values ('reply', $1, $2, $3, 'queued', 1, 'human', $3, 'own') returning id`,
          [e.s!, w.x.id, w.owner.id],
        )
      ).rows[0]!.id;
      expect((await release(t, w, SUBSCRIPTION, [id])).calls[0]!.outcome).toBe("pending");
      await t.query("update errands set listening_until = now() - interval '1 second' where id = $1", [e.errand.id]);
      await finish(t, busy);
      await lockConversation(t, e.s!);
      expect(await startPendingIn(t, w.x.id, e.s!, realSeam().seam)).toBeNull();
      expect(await callsOf(t, w.x.id)).toMatchObject([{ state: "expired", why: "errand", run: null }]);
      expect((await t.query("select 1 from agent_runs where agent_id = $1 and conversation_id = $2 and id <> $3", [w.x.id, e.s!, busy])).rowCount).toBe(0);
    });
  });

  it("released after its errand ended: `expired`, no run; ignored: dismissed — the errand's marker untouched either way (R3)", async () => {
    const w = await world();
    await withExt(async (t) => {
      const { e, id } = await lateReport(t, w);
      await t.query("update errands set state = 'ended', end_reason = 'withdrawn' where id = $1", [e.errand.id]);
      expect((await release(t, w, SUBSCRIPTION, [id])).calls).toEqual([{ id, outcome: "expired", runId: null }]);
      expect(await marker(t, e.errand.id)).toBe("late");
    });
    await withExt(async (t) => {
      const { e, id } = await lateReport(t, w);
      expect((await dismiss(t, w, [id])).calls[0]!.outcome).toBe("dismissed");
      expect(await marker(t, e.errand.id)).toBe("late");
    });
  });
});

describe("the owner's envelope (§2.6 「今天谁找过我？」)", () => {
  it(`carries the newest ${ENVELOPE_ITEMS} groups of WAITING calls, newest first, each with the whole text of its calls (no preview cut)`, async () => {
    const w = await world();
    await withExt(async (t) => {
      const long = `第一行\n${"很长的一句话".repeat(60)}`;
      const a = await miaCalls(t, w, long);
      const b = await miaCalls(t, w, "再问一句");
      const c = await miaCalls(t, w, "我也找它", w.ned);
      const got = await waitingForEnvelope(t, w.x.id);
      expect(got.map((g) => [g.sender?.id, g.conversation.title, g.calls.map((x) => [x.seq, x.text])])).toEqual([
        [w.ned.id, "外接的群", [[c.seq, "我也找它"]]],
        [
          w.mia.id,
          "外接的群",
          [
            [a.seq, long],
            [b.seq, "再问一句"],
          ],
        ],
      ]);
      await dismiss(t, w, [c.id]);
      expect((await waitingForEnvelope(t, w.x.id)).map((g) => g.sender?.id)).toEqual([w.mia.id]);
      // At most the newest 20 groups: 20 senders' newer calls.
      await t.query(
        `with p as (insert into principals (kind, handle, display_name, owner_id)
                    select 'agent', 'we' || $4 || g, '某', $2 from generate_series(1, $5) g returning id)
         insert into external_waiting (agent_id, owner_id, conversation_id, seq, caller_id, lane, via, receipt_to, converted, arrived_at, expires_at)
         select $1, $2, $3, 100000 + row_number() over (), p.id, 'others', 'human', p.id, false, now() + interval '1 hour', now() + interval '7 days' from p`,
        [w.x.id, w.owner.id, w.g, w.tag, ENVELOPE_ITEMS],
      );
      const full = await waitingForEnvelope(t, w.x.id);
      expect(full).toHaveLength(ENVELOPE_ITEMS);
      expect(full.map((g) => g.sender?.id)).not.toContain(w.mia.id);
    });
  });

  it("two senders of one name are told apart there, in one group or in two, and so is whom their words call; the owner's list shows names as people see them", async () => {
    const w = await world();
    const other = await group(app, w.owner, "另一个群", [w.ned, await signUp(app, `wtz${w.tag}`)]);
    expect((await api(app, w.owner, "POST", `/api/conversations/${other}/members`, { principalId: w.x.id })).status).toBe(201);
    await db.query("update principals set display_name = $2 where id = $1", [w.ned.id, "小林"]);
    await withExt(async (t) => {
      const text = "@米娅 说的那件事呢";
      const { seq } = await miaCalls(t, w, text);
      await t.query("update messages set mentions = $3::jsonb where conversation_id = $1 and seq = $2", [w.g, seq, JSON.stringify([{ id: w.mia.id, start: 0, length: 3 }])]);
      const far = await say(t, other, w.ned.id, "在吗");
      await leaveWaiting(t, callOf(w, { seqs: [far], caller: others(w.ned), conv: other }), log);
      const read = async () => (await waitingForEnvelope(t, w.x.id)).map((g) => [g.sender?.displayName, g.calls.at(-1)!.text]).sort();
      const list = async () => (await listWaiting(t, w.owner.id, w.x.id)).map((g) => [g.sender, g.calls.at(-1)!.text]);
      // Names of their own: not a byte is added.
      expect(await read()).toEqual([["小林", "在吗"], ["米娅", text]].sort());
      await t.query("update principals set display_name = '米娅' where id = $1", [w.ned.id]);
      expect(await read()).toEqual([[`米娅（@${w.mia.handle}）`, `@米娅（@${w.mia.handle}） 说的那件事呢`], [`米娅（@${w.ned.handle}）`, "在吗"]].sort());
      expect(await list()).toEqual(expect.arrayContaining([[{ id: w.mia.id, displayName: "米娅" }, text], [{ id: w.ned.id, displayName: "米娅" }, "在吗"]]));
      // A name chosen to look like another's label is no such label.
      await t.query("update principals set display_name = $2 where id = $1", [w.ned.id, `米娅（@${w.mia.handle}）`]);
      expect((await read()).map(([who]) => who).sort()).toEqual(["米娅", `米娅@${w.mia.handle}`].sort());
    });
  });
});

describe("in-site Agents: nothing changes with the seam installed (review Critical 3, fix round 1 R4)", () => {
  it("an in-site Agent's calls (an ORDINARY own-chat send, a group mention) do not throw with the seam installed, make the same statements — the locked Agent query carrying the standing column, nothing more — and give the same answer as without it; no 留言 table is touched; nothing is injected into the row", async () => {
    const recorded = async (t: Tx, fn: () => Promise<unknown>): Promise<string[]> => {
      const texts: string[] = [];
      const original = t.query.bind(t);
      (t as { query: unknown }).query = (...args: unknown[]) => {
        const q = args[0] as string | { text?: string };
        texts.push((typeof q === "string" ? q : (q.text ?? "")).replace(/\s+/g, " ").trim());
        return (original as (...a: unknown[]) => unknown)(...args);
      };
      try {
        await fn();
      } finally {
        (t as { query: unknown }).query = original;
      }
      return texts;
    };
    const runWith = async (seam: ExternalSeam | undefined) => {
      const w = await world();
      const z = (await mustCreateAgent(app, w.owner, { handle: `wtz${w.tag}`, name: "小Z", model: { source: "site", id: "fast" } })) as { id: string; conversationId: string };
      expect((await api(app, w.owner, "POST", `/api/conversations/${w.g}/members`, { principalId: z.id })).status).toBe(201);
      let out: string[][] = [];
      const answers: unknown[] = [];
      await withExt(async (t) => {
        h.standings.set(w.x.id, SUBSCRIPTION);
        const config = configWith(seam);
        const shape = (r: { triggered: Triggered }) => ({ runs: r.triggered.runs.map((x) => x.run.status), waiting: r.triggered.waiting ?? [], refused: r.triggered.refused ?? [] });
        const own = await recorded(t, async () => answers.push(shape(await send(t, w.owner, z.conversationId, "你好", config))));
        const mention = await recorded(t, async () => answers.push(shape(await send(t, w.mia, w.g, `@wtz${w.tag} 你好`, config))));
        out = [own, mention];
        expect(await callsOf(t, z.id)).toEqual([]);
      });
      // The one difference the seam may make: the standing column of the locked Agent query (S1's expression, a literal here).
      const column = /, \(\('\{.*?\}'::jsonb\) -> \(\(p\.id\)::text\)\) as external/g;
      return { answers, texts: out.map((list) => list.map((s) => s.replace(column, "").replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<id>"))), raw: out.flat() };
    };
    const without = await runWith(undefined);
    const withSeam = await runWith(realSeam().seam);
    expect(withSeam.answers).toEqual(without.answers);
    expect((without.answers[0] as { runs: unknown[] }).runs).toEqual(["queued"]);
    expect(withSeam.texts).toEqual(without.texts);
    expect(withSeam.raw.length).toBe(without.raw.length);
    expect(withSeam.raw.filter((s) => s.includes("as external")).every((s) => /for no key update of a/.test(s))).toBe(true);
    expect(withSeam.raw.flat().some((s) => s.includes("external_waiting"))).toBe(false);
  });
});

describe("THE LINEAGE'S CURRENT LIVE ROW IS THE ONLY TOKEN for answering a call that has ever waited (S4R fix round 2)", () => {
  /** The runs of X queued or running that ask `seq` (by a row that did not leave them). */
  const askedBy = async (t: Tx, w: World, seq: number) =>
    (
      await t.query(
        `select 1 from external_run_asks k join agent_runs r on r.id = k.run_id
          where r.agent_id = $1 and k.seq = $2 and r.status in ('queued', 'running')
            and not exists (select 1 from external_run_asks_left l where l.run_id = k.run_id and l.seq = k.seq)`,
        [w.x.id, seq],
      )
    ).rowCount;
  const queuedOfX = async (t: Tx, w: World) => (await t.query("select 1 from agent_runs where agent_id = $1 and status = 'queued'", [w.x.id])).rowCount;

  it("T1, re-review 2 #1 (a double reply): a released call's run fails; its successor is released and LEAVES its run at the offer (仅主人 meanwhile), so a grandchild waits; the form restored, the owner's 重试 of the FIRST failure claims the grandchild (however deep) — a release of it afterwards finds it gone; the call is asked by ONE run", async () => {
    const w = await world();
    const { seam } = realSeam();
    await withExt(async (t) => {
      h.standings.set(w.x.id, SUBSCRIPTION);
      const a = await miaCalls(t, w);
      const run1 = (await release(t, w, SUBSCRIPTION, [a.id])).queued[0]!.run.id;
      await fail(t, run1);
      await settleWaitingRun(t, run1);
      const child = (await callsOf(t, w.x.id)).find((c) => c.retryOf === a.id)!;
      const run2 = (await release(t, w, SUBSCRIPTION, [child.id])).queued[0]!.run.id;
      h.standings.set(w.x.id, OWNER_ONLY);
      expect((await offerRun(t, run2, OWNER_ONLY, configWith(seam))).offer).toBeNull();
      const grandchild = (await callsOf(t, w.x.id)).find((c) => c.retryOf === child.id)!;
      expect(grandchild).toMatchObject({ seq: a.seq, state: "waiting" });
      h.standings.set(w.x.id, SUBSCRIPTION);
      const retried = await retryRun(t, w.owner.id, w.g, run1, configWith(seam));
      expect((await runOf(t, retried.run.id)).asks).toMatchObject([{ seq: a.seq, kind: "owner_retry" }]);
      expect((await callsOf(t, w.x.id)).find((c) => c.id === grandchild.id)).toMatchObject({ state: "released", run: retried.run.id });
      expect((await release(t, w, SUBSCRIPTION, [grandchild.id])).calls[0]!.outcome).toBe("gone");
      expect(await askedBy(t, w, a.seq)).toBe(1);
      expect(await listWaiting(t, w.owner.id, w.x.id)).toEqual([]);
    });
  });

  it("T1, re-review 2 #4 (an expired release): the owner's 重试 of a failed release after its successor's seven days — before the sweep and after it — claims nothing: 409 nothing_to_retry, NO run queued, nothing released", async () => {
    const w = await world();
    const { seam } = realSeam();
    for (const swept of [false, true]) {
      await withExt(async (t) => {
        h.standings.set(w.x.id, SUBSCRIPTION);
        const a = await miaCalls(t, w);
        await age(t, "id = $1", [a.id], "6 days");
        const run1 = (await release(t, w, SUBSCRIPTION, [a.id])).queued[0]!.run.id;
        await fail(t, run1);
        await settleWaitingRun(t, run1);
        t = await pastExpiry(t, a.id);
        if (swept) expect((await expireDue(t)).expired).toBe(1);
        const before = await runsOfX(t, w);
        expect(await appError(t, () => retryRun(t, w.owner.id, w.g, run1, configWith(seam)))).toEqual([409, "nothing_to_retry"]);
        expect([await runsOfX(t, w), await queuedOfX(t, w), await askedBy(t, w, a.seq)]).toEqual([before, 0, 0]);
        expect((await callsOf(t, w.x.id)).filter((c) => c.state === "released")).toEqual([]);
      });
    }
  });

  /** A released call a of mia's whose run R also carries b, mia's fresh call FOLDED into it on a verified key; R failed and is settled. */
  async function mixedRun(t: Tx, w: World, seam: ExternalSeam) {
    const KEY = standing({ billing: "key", billingSeen: "key" });
    h.standings.set(w.x.id, SUBSCRIPTION);
    const a = await miaCalls(t, w);
    const run = (await release(t, w, SUBSCRIPTION, [a.id])).queued[0]!.run.id;
    h.standings.set(w.x.id, KEY);
    const b = await send(t, w.mia, w.g, `${w.at} 还有一件事`, configWith(seam));
    expect(b.triggered.runs).toEqual([]);
    expect((await runOf(t, run)).asks.map((x) => [x.seq, x.kind])).toEqual([
      [a.seq, "owner_release"],
      [b.seq, "key"],
    ]);
    await fail(t, run);
    // Every run of this one transaction is made at its start (`now()`): R is made a minute older, as a run of an earlier transaction is,
    // so "a later run" (S3's `taken`) reads as it does across transactions.
    await t.query("update agent_runs set created_at = created_at - interval '1 minute' where id = $1", [run]);
    await settleWaitingRun(t, run);
    // Only a has a lineage: b arrived when X could answer at once.
    expect((await callsOf(t, w.x.id)).map((c) => [c.seq, c.state])).toEqual([
      [a.seq, "converted"],
      [a.seq, "waiting"],
    ]);
    return { a, b: b.seq, run, KEY };
  }
  const post = (t: Tx, w: World, runId: string) => insertMessage(t, w.g, w.x.id, "text", { text: "答复" }, runId);

  it("T2, re-review 2 #2 (a lost call): a failed run mixing a call that waited (a) and one that did not (b, folded on a verified key) — a's successor released and answered; the 重试 of the failed run still asks b (S3's rule, per seq), never a again", async () => {
    const w = await world();
    const { seam } = realSeam();
    await withExt(async (t) => {
      const { a, b, run, KEY } = await mixedRun(t, w, seam);
      const successor = (await callsOf(t, w.x.id)).find((c) => c.retryOf === a.id)!;
      h.standings.set(w.x.id, KEY);
      const second = (await release(t, w, KEY, [successor.id])).queued[0]!.run.id;
      await post(t, w, second);
      await finish(t, second);
      await settleWaitingRun(t, second);
      const retried = await retryRun(t, w.owner.id, w.g, run, configWith(seam));
      expect((await runOf(t, retried.run.id)).asks.map((x) => [x.seq, x.kind])).toEqual([[b, "owner_retry"]]);
      expect((await callsOf(t, w.x.id)).filter((c) => c.state === "waiting" || c.state === "released").map((c) => c.run)).toEqual([]);
    });
  });

  it("T2, its mirror: b taken by a later run (an earlier 重试 that failed too) does not take a with it — the 重试 of the first failure asks a (its lineage's live row, claimed), never b; the 重试 of the later one, once a is answered, asks b: no call is left with neither a successor nor a retry", async () => {
    const w = await world();
    const { seam } = realSeam();
    await withExt(async (t) => {
      const { a, b, run } = await mixedRun(t, w, seam);
      const first = await retryRun(t, w.owner.id, w.g, run, configWith(seam));
      expect((await runOf(t, first.run.id)).asks.map((x) => x.seq)).toEqual([a.seq, b]);
      await fail(t, first.run.id);
      await settleWaitingRun(t, first.run.id);
      const again = await retryRun(t, w.owner.id, w.g, run, configWith(seam));
      expect((await runOf(t, again.run.id)).asks.map((x) => [x.seq, x.kind])).toEqual([[a.seq, "owner_retry"]]);
      await post(t, w, again.run.id);
      await finish(t, again.run.id);
      await settleWaitingRun(t, again.run.id);
      const last = await retryRun(t, w.owner.id, w.g, first.run.id, configWith(seam));
      expect((await runOf(t, last.run.id)).asks.map((x) => [x.seq, x.kind])).toEqual([[b, "owner_retry"]]);
      expect((await callsOf(t, w.x.id)).filter((c) => c.state === "waiting" || c.state === "released")).toEqual([]);
    });
  });

  it("T1, the pending start claims too: a released call pending behind the Agent's run whose seven days end before that run does is NOT made a run — it expires; one the form holds (仅主人 meanwhile) waits again as a successor", async () => {
    const w = await world();
    const { seam } = realSeam();
    for (const why of ["lapsed", "form"] as const) {
      await withExt(async (t) => {
        h.standings.set(w.x.id, SUBSCRIPTION);
        const owners = await send(t, w.owner, w.g, `${w.at} 你看看`, configWith(seam));
        const a = await miaCalls(t, w);
        if (why === "lapsed") await age(t, "id = $1", [a.id], "6 days");
        expect((await release(t, w, SUBSCRIPTION, [a.id])).calls[0]!.outcome).toBe("pending");
        if (why === "lapsed") t = await pastExpiry(t, a.id);
        else h.standings.set(w.x.id, OWNER_ONLY);
        await finish(t, owners.triggered.runs[0]!.run.id);
        await lockConversation(t, w.g);
        expect(await pendingStart(t, seam, w.x.id, w.g)).toBeNull();
        expect(await askedBy(t, w, a.seq)).toBe(0);
        expect((await callsOf(t, w.x.id)).map((c) => [c.state, c.why])).toEqual(
          why === "lapsed"
            ? [["expired", "days"]]
            : [
                ["converted", null],
                ["waiting", null],
              ],
        );
      });
    }
  });
});

describe("a 留言 nobody can answer any more is ended where that happens: nothing is left behind (the audit of 2026-12-16)", () => {
  // Open: what the owner's list, the Agent's envelope and the calls hold that still waits or is pending.
  const open = async (t: Tx, w: World) => ({
    list: await listWaiting(t, w.owner.id, w.x.id),
    envelope: await waitingForEnvelope(t, w.x.id),
    calls: (await callsOf(t, w.x.id)).filter((c) => c.state === "waiting" || (c.state === "released" && c.run === null)).map((c) => c.seq),
  });
  const nothing = { list: [], envelope: [], calls: [] };

  it.each(["taken out", "its owner left with it"] as const)(
    "the Agent out of the group (%s): its calls there are set aside — waiting, pending, or released into a run the leaving ended — and each sender reads what an ignored 留言 reads",
    async (how) => {
      const w = await world();
      const { seam } = realSeam();
      await withExt(async (t) => {
        h.standings.set(w.x.id, SUBSCRIPTION);
        const owners = await send(t, w.owner, w.g, `${w.at} 你看看`, configWith(seam));
        const a = await miaCalls(t, w, "第一条");
        const b = await miaCalls(t, w, "第二条", w.ned);
        // b released behind the owner's own run (pending); then that run ends and b's run is made and claimed.
        expect((await release(t, w, SUBSCRIPTION, [b.id])).calls[0]!.outcome).toBe("pending");
        const c = await miaCalls(t, w, "第三条");
        await finish(t, owners.triggered.runs[0]!.run.id);
        await lockConversation(t, w.g);
        const made = (await startPendingIn(t, w.x.id, w.g, seam))!.run.id;
        await t.query("update agent_runs set status = 'running', started_at = now() where id = $1", [made]);
        expect((await open(t, w)).calls.sort()).toEqual([a.seq, c.seq].sort());
        if (how === "taken out") await removeMember(t, w.g, w.owner.id, w.x.id);
        else await removeMember(t, w.g, w.owner.id, { keepAgents: false, agentGroups: false });
        expect(await open(t, w)).toEqual(nothing);
        // The interrupted run ends afterwards: nothing comes back.
        await fail(t, made, "cancelled");
        await settleWaitingRun(t, made);
        await settleEndedRuns(t);
        expect(await open(t, w)).toEqual(nothing);
        const receipt = WAITING_COPY.receipt("外接助手", "主人甲");
        expect(await receiptsFor(t, w.mia.id, w.g)).toEqual([a.seq, c.seq].map((seq) => ({ seq, agentId: w.x.id, state: "waiting", text: receipt })));
        expect(await receiptsFor(t, w.ned.id, w.g)).toEqual([{ seq: b.seq, agentId: w.x.id, state: "waiting", text: receipt }]);
      });
    },
  );

  it("its owner leaving alone (the Agent stays, the owner watches) ends nothing", async () => {
    const w = await world();
    await withExt(async (t) => {
      const a = await miaCalls(t, w);
      await removeMember(t, w.g, w.owner.id, { keepAgents: true, agentGroups: false });
      expect((await open(t, w)).calls).toEqual([a.seq]);
    });
  });

  it.each(["the owner blocks the sender", "the sender blocks the Agent"] as const)("in the Agent's chat with a person, a block ends that person's 留言 there (%s)", async (how) => {
    const w = await world();
    const social = await seedSocial(app, { owner: w.owner, agentId: w.x.id, visitor: w.mia });
    await withExt(async (t) => {
      const seq = await say(t, social.conversationId, w.mia.id, "在吗");
      await leaveWaiting(t, callOf(w, { seqs: [seq], caller: others(w.mia), conv: social.conversationId }), log);
      const elsewhere = await miaCalls(t, w, "群里的这条", w.ned);
      expect((await open(t, w)).calls.sort()).toEqual([seq, elsewhere.seq].sort());
      if (how === "the owner blocks the sender") await blockPrincipal(t, w.owner.id, w.mia.id);
      else await blockPrincipal(t, w.mia.id, w.x.id);
      expect((await open(t, w)).calls).toEqual([elsewhere.seq]);
      expect(await receiptsFor(t, w.mia.id, social.conversationId)).toEqual([{ seq, agentId: w.x.id, state: "waiting", text: WAITING_COPY.receipt("外接助手", "主人甲") }]);
    });
  });

  it("the owner's account disabled: every 留言 of the owner's Agents is set aside (nothing replays when the account is restored)", async () => {
    const w = await world();
    await withExt(async (t) => {
      await miaCalls(t, w);
      await t.query("update principals set disabled_at = now() where id = $1", [w.owner.id]);
      await stopPersonWork(t, w.owner.id);
      await t.query("update principals set disabled_at = null where id = $1", [w.owner.id]);
      expect(await open(t, w)).toEqual(nothing);
    });
  });
});

describe("the review of 2026-12-16: nothing left behind, also in a group and for what an earlier departure left", () => {
  const openCalls = async (t: Tx, w: World) => (await callsOf(t, w.x.id)).filter((c) => c.state === "waiting" || (c.state === "released" && c.run === null)).map((c) => c.seq);

  it("a person who blocks the Agent withdraws their own 留言 in a group; another caller's stays", async () => {
    const w = await world();
    await withExt(async (t) => {
      await miaCalls(t, w, "米娅的");
      const neds = await miaCalls(t, w, "内德的", w.ned);
      await blockPrincipal(t, w.mia.id, w.x.id);
      expect(await openCalls(t, w)).toEqual([neds.seq]);
    });
  });

  it("a 留言 an earlier departure left waiting is off the list and the envelope at once, and the sweep sets it aside", async () => {
    const w = await world();
    await withExt(async (t) => {
      const a = await miaCalls(t, w);
      // A departure that ended nothing (as before 2026-12-16): only the Agent's stay ends.
      await t.query(
        "update memberships set left_seq = (select seq from conversations where id = $1) where conversation_id = $1 and principal_id = $2 and left_seq is null",
        [w.g, w.x.id],
      );
      expect(await listWaiting(t, w.owner.id, w.x.id)).toEqual([]);
      expect(await waitingForEnvelope(t, w.x.id)).toEqual([]);
      await expireDue(t);
      expect(await openCalls(t, w)).toEqual([]);
      expect(await receiptsFor(t, w.mia.id, w.g)).toEqual([{ seq: a.seq, agentId: w.x.id, state: "waiting", text: WAITING_COPY.receipt("外接助手", "主人甲") }]);
    });
  });
});

describe("the re-review of 2026-12-16: a release and a notice check what holds now", () => {
  it("a block that stands when 让它处理 is pressed — made before this check existed, with no ending — refuses that call: no run, it is set aside", async () => {
    const w = await world();
    await withExt(async (t) => {
      const a = await miaCalls(t, w);
      // A block written straight into the table: nothing ended the call when it was made.
      await t.query("insert into blocks (blocker_id, blocked_id) values ($1, $2)", [w.mia.id, w.x.id]);
      const before = await runsOfX(t, w);
      expect(await release(t, w, SUBSCRIPTION, [a.id])).toEqual({ calls: [{ id: a.id, outcome: "gone", runId: null }], queued: [] });
      expect(await runsOfX(t, w)).toBe(before);
      expect((await callsOf(t, w.x.id)).map((c) => c.state)).toEqual(["dismissed"]);
    });
  });

  it.each(["the Agent left", "the call no longer waits"] as const)("a notice decided after %s is not stored: the group's name is not read for it", async (what) => {
    const w = await world();
    await withExt(async (t) => {
      const seq = await say(t, w.g, w.mia.id, "在吗");
      const kept = await leaveWaiting(t, callOf(w, { seqs: [seq], caller: others(w.mia) }), log);
      expect(kept.outcome).toBe("kept");
      if (kept.outcome !== "kept") return;
      if (what === "the Agent left") {
        await t.query("update memberships set left_seq = (select seq from conversations where id = $1) where conversation_id = $1 and principal_id = $2 and left_seq is null", [w.g, w.x.id]);
      } else await dismiss(t, w, [(await callAt(t, w, seq)).id]);
      await t.query("update conversations set title = '改过名的群' where id = $1", [w.g]);
      expect(await storeNotices(t, kept.notices)).toEqual([]);
      expect(await noticesOf(t, w.x.id)).toEqual([]);
    });
  });
});
