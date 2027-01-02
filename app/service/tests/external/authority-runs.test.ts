import { describe, expect, it, vi } from "vitest";
import { interjectionAsk, writeAsks, type Ask, type ErrandTuple, type ExternalSeam, type ExternalStanding, type WaitingNotice, type WaitingResult } from "../../src/agents/external/authority.ts";
import { mentionsAtSend } from "../../src/agents/mentions.ts";
import {
  actOnTriggered,
  calledLastMinute,
  consumeInterjection,
  groupRuns,
  maybeTrigger,
  offerRun,
  overLaneLimit,
  retryRun,
  scheduleAutoRetry,
  takeDeferred,
  tellFromWhisper,
  triggerFromAgent,
  type Caller,
  type RunLimits,
  type Triggered,
} from "../../src/agents/runs.ts";
import { lockAgent } from "../../src/agents/store.ts";
import type { Config } from "../../src/config.ts";
import { lockConversation, lockForWrite } from "../../src/conversations/store.ts";
import type { Tx } from "../../src/db.ts";
import { AppError } from "../../src/errors.ts";
import { queueTurn, takeOwed } from "../../src/errands/store.ts";
import { insertMessage } from "../../src/messages/model.ts";
import { sendMessage } from "../../src/messages/send.ts";
import { api, group, signUp, type Actor } from "../helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { seedErrand, setOwed } from "../helpers/errands.ts";
import { useApp } from "../helpers/harness.ts";
import { grant } from "../helpers/metering.ts";
import { scriptedGateway } from "../helpers/models.ts";
import { seedSocial } from "../helpers/social.ts";
import { hermetic } from "../errands-b-config.ts";

/**
 * External Agents, task S3, fix round 2 — the root shape (migration 100: one row per sequence a run is asked, `external_run_asks`; one
 * writer, `writeAsks`; one evaluator, `partition`), through runs.ts itself, asserting OUTCOMES: the runs with their ROWS, the 留言 rows,
 * the refusal rows, or no row. Every counter-example of both reviews is a case here (`extagents-S3-review-codex.md`,
 * `extagents-S3-rereview-codex.md`).
 *
 * Each test runs in ONE transaction, rolled back at the end, that adds the two columns of other features' migrations a few paths read
 * (S6's persisted `billing`, and `source` admitting `external`) and two temporary tables standing in for S1's standings and S4's 留言.
 * Where the standing comes from: S1's `lockAgent` (a mock attaches `h.standings` with NO statement) and `ExternalSeam.standingSql`
 * (an expression over the temporary `ext_standing`); `setStanding` keeps the two the same.
 */

const h = vi.hoisted(() => ({ standings: new Map<string, unknown>(), on: false, decided: 0 }));
// THE evaluator's fresh-call entry, counted (`h.decided`): a relay is classified once (fix round 3, item 6).
vi.mock("../../src/agents/external/authority.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/agents/external/authority.ts")>();
  return {
    ...real,
    decideCall: (...args: Parameters<typeof real.decideCall>) => {
      h.decided++;
      return real.decideCall(...args);
    },
  };
});
vi.mock("../../src/agents/store.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/agents/store.ts")>();
  return {
    ...real,
    lockAgent: async (...args: Parameters<typeof real.lockAgent>) => {
      const row = await real.lockAgent(...args);
      return h.on ? { ...row, external: h.standings.get(row.id) ?? null } : row;
    },
  };
});

const gateway = scriptedGateway();
const { app, db } = useApp({ ...hermetic({ ...SITE_ENV }, { social: { enabled: true } }), models: gateway, agentWorker: false });

/**
 * Other features' columns a few paths read (S6's billing; `source` admitting `external`; S1's `offered_at`, 081's on its branch — 100 owns
 * no column of `agent_runs`), and the two stand-in tables.
 */
const DDL = `
  alter table agent_runs add column if not exists billing text;
  alter table agent_runs add column if not exists offered_at timestamptz;
  alter table agent_runs drop constraint if exists agent_runs_source_check, drop constraint if exists agent_runs_model_with_source;
  create temp table ext_standing (agent_id uuid primary key, standing jsonb not null) on commit drop;
  create temp table ext_waiting (id uuid primary key default gen_random_uuid(), agent_id uuid not null, conversation_id uuid not null, seqs bigint[] not null,
    caller_id uuid, lane text not null, triggered_by text not null, errand_id uuid, errand_step text, errand_turn int, errand_revision int,
    converted boolean not null, created_at timestamptz not null default clock_timestamp()) on commit drop;`;

class Rollback extends Error {}
/** `fn` in one transaction, rolled back after (an assertion that fails inside rolls it back too). */
async function withExt(fn: (t: Tx) => Promise<void>): Promise<void> {
  h.on = true;
  h.standings.clear();
  try {
    await db.tx(async (t) => {
      await t.query(DDL);
      await fn(t);
      throw new Rollback();
    });
  } catch (err) {
    if (!(err instanceof Rollback)) throw err;
  } finally {
    h.on = false;
  }
}

const standing = (over: Partial<ExternalStanding> = {}): ExternalStanding => ({ hosted: false, billing: "subscription", billingSeen: "subscription", form: "full", bound: true, ...over });
const KEY: Partial<ExternalStanding> = { billing: "key", billingSeen: "key" };
const SEEN_SUBSCRIPTION = standing({ billing: "key", billingSeen: "subscription" });
const HOSTED = standing({ hosted: true, billing: "vendor", billingSeen: "unknown" });

/** Agent `id`'s standing, as S1 would give it both ways: on its locked row and in `standingSql`. */
async function setStanding(t: Tx, id: string, s: ExternalStanding): Promise<void> {
  h.standings.set(id, s);
  await t.query("insert into ext_standing values ($1, $2::jsonb) on conflict (agent_id) do update set standing = excluded.standing", [id, JSON.stringify(s)]);
}

/** A seam of S1's standing expression and S4's 留言 over the stand-in tables; `pushed`: the notices pushed after commit. */
function fakeSeam(o: { full?: boolean; appendsSql?: boolean } = {}) {
  const pushed: WaitingNotice[] = [];
  const seam: ExternalSeam = {
    standingSql: (id) => `(select es.standing from ext_standing es where es.agent_id = ${id})`,
    leaveWaiting: async (t, c): Promise<WaitingResult> => {
      if (o.full) return { outcome: "too_often" };
      const { rows } = await t.query<{ id: string }>(
        `insert into ext_waiting (agent_id, conversation_id, seqs, caller_id, lane, triggered_by, errand_id, errand_step, errand_turn, errand_revision, converted)
         values ($1, $2, $3::bigint[], $4, $5, $6, $7, $8, $9, $10, $11) returning id`,
        [c.agent.id, c.conversationId, [...c.seqs], c.caller.id, c.caller.lane, c.triggeredBy, c.errand?.id ?? null, c.errand?.step ?? null, c.errand?.turn ?? null, c.errand?.revision ?? null, c.converted],
      );
      expect(rows).toHaveLength(1);
      return { outcome: "kept", notices: [{ ownerId: c.agent.ownerId, agentId: c.agent.id, conversationId: c.conversationId, senderId: c.caller.id }] };
    },
    // S4's rule: a conversion counts nothing (§2.6).
    appendsLastMinute: async (t, callerId) =>
      o.appendsSql === false ? 0 : (await t.query<{ n: number }>("select count(*)::int as n from ext_waiting where caller_id = $1 and not converted", [callerId])).rows[0]!.n,
    pushAfterCommit: async (notices) => void pushed.push(...notices),
    // S4's claim for a 重试 (S4R fix round 2, T1): the stand-in tables keep no lineage — every seq is S3's own.
    claimForRetry: async () => ({ eligible: new Map(), bind: async () => {} }),
    retryLineage: async () => new Map(),
  };
  return { seam, pushed };
}
const configWith = (seam: ExternalSeam | undefined, over: Partial<Config> = {}): RunLimits & Config => ({ ...app.deps.config, ...over, external: seam });

let txn = 0;
/** `who` writes `text` in `conv` in transaction `t`, and the trigger runs as the send route runs it. */
async function send(t: Tx, who: Actor, conv: string, text: string, config: RunLimits & Config): Promise<{ seq: number; triggered: Triggered }> {
  const sent = await sendMessage(t, conv, who.id, { text, clientTxn: `ext${++txn}` }, config);
  return { seq: sent.message.seq, triggered: await maybeTrigger(t, sent.lock, sent.message, config) };
}

interface AskRow {
  seq: number;
  kind: string;
  by: string | null;
  rev: number | null;
  errand: string | null;
}
interface RunRow {
  id: string;
  status: string;
  error: string | null;
  lane: string;
  caller: string | null;
  covers: number;
  calls: number[] | null;
  retryOf: string | null;
  offered: boolean;
  errand: string | null;
  /** The rows it is asked now. */
  asks: AskRow[];
  /** The seqs of the rows that LEFT it at an offer (`external_run_asks_left`: kept as history, a 留言 now). */
  left: number[];
}
/** The Agent's reply runs in `conv` with their rows (`external_run_asks`), oldest first. */
const runsOf = async (t: Tx, agentId: string, conv: string): Promise<RunRow[]> =>
  (
    await t.query<RunRow>(
      `select r.id, r.status, r.error, r.lane, r.caller_id as caller, r.covers_seq::int as covers, r.call_seqs::int[] as calls, r.retry_of as "retryOf",
              r.offered_at is not null as offered, r.errand_id as errand,
              coalesce((select json_agg(json_build_object('seq', k.seq::int, 'kind', k.kind, 'by', k.authorised_by, 'rev', k.rev, 'errand', k.errand_id) order by k.seq)
                          from external_run_asks k where k.run_id = r.id
                           and not exists (select 1 from external_run_asks_left l where l.run_id = k.run_id and l.seq = k.seq)), '[]') as asks,
              array(select l.seq::int from external_run_asks_left l where l.run_id = r.id order by l.seq) as "left"
         from agent_runs r where r.agent_id = $1 and r.conversation_id = $2 and r.purpose = 'reply' order by r.created_at, r.covers_seq, r.id`,
      [agentId, conv],
    )
  ).rows;
const k = (seq: number, kind: string, by: string | null = null, rev: number | null = null) => ({ seq, kind, by, rev });
const waitingOf = async (t: Tx, agentId: string, conv: string) =>
  (await t.query<{ seq: number; caller: string | null }>("select message_seq::int as seq, caller_id as caller from deferred_calls where agent_id = $1 and conversation_id = $2 order by message_seq", [agentId, conv])).rows;
/** S4's 留言 rows (the stand-in), oldest first. */
const leftOf = async (t: Tx, agentId: string) =>
  (
    await t.query<{ conv: string; seqs: number[]; caller: string | null; lane: string; by: string; errand: string | null; step: string | null; turn: number | null; converted: boolean }>(
      `select conversation_id as conv, seqs::int[] as seqs, caller_id as caller, lane, triggered_by as by, errand_id as errand, errand_step as step, errand_turn as turn, converted
         from ext_waiting where agent_id = $1 order by created_at, seqs`,
      [agentId],
    )
  ).rows;
const refusalsOf = async (t: Tx, agentId: string) =>
  (await t.query<{ seq: number; sender: string; reason: string }>("select seq::int, sender_id as sender, reason from call_refusals where agent_id = $1 order by seq", [agentId])).rows;

/** An Agent of `owner`'s with no model, as an external Agent is (`model_source` null): `canReply` must find it able by its standing. */
async function externalAgent(owner: Actor, handle: string): Promise<{ id: string; conversationId: string }> {
  const agent = (await mustCreateAgent(app, owner, { handle, name: "外接助手", model: { source: "site", id: "fast" } })) as { id: string; conversationId: string };
  await db.query("update agents set model_source = null, site_model_id = null, provider_id = null, provider_model = null where principal_id = $1", [agent.id]);
  return agent;
}

let n = 0;
/** A group of an owner (with points), mia and ned, with the owner's external Agent X in it. */
async function world() {
  const tag = `${++n}${Math.floor(Math.random() * 1e6)}`;
  const [owner, mia, ned] = [await signUp(app, `exo${tag}`), await signUp(app, `exm${tag}`), await signUp(app, `exn${tag}`)];
  await grant(db, owner.id, 5_000n * 1_000_000n);
  const g = await group(app, owner, "外接的群", [mia, ned]);
  const x = await externalAgent(owner, `exx${tag}`);
  expect((await api(app, owner, "POST", `/api/conversations/${g}/members`, { principalId: x.id })).status).toBe(201);
  return { owner, mia, ned, g, x, at: `@exx${tag}`, tag };
}
type World = Awaited<ReturnType<typeof world>>;

/** An in-site Agent of `who`'s in the group, with a model: a relay poster. */
async function relayer(w: World, who: Actor, handle: string): Promise<string> {
  const p = (await mustCreateAgent(app, who, { handle: `${handle}${w.tag}`, name: "小P", model: { source: "site", id: "fast" } })) as { id: string };
  expect((await api(app, who, "POST", `/api/conversations/${w.g}/members`, { principalId: p.id })).status).toBe(201);
  return p.id;
}

/** Agent `posterId` (in-site) posts `text` in the group, its run's identity `postedBy`, and the relay trigger runs. */
async function relay(t: Tx, w: World, posterId: string, postedBy: Caller | null, askers: string[], config: RunLimits & Config) {
  const text = `${w.at} 帮忙转告一下`;
  const msg = await insertMessage(t, w.g, posterId, "text", { text }, null, await mentionsAtSend(t, { id: w.g, type: "group" }, text));
  return { seq: msg.seq, out: await triggerFromAgent(t, w.g, msg, await lockAgent(t, posterId, w.g), postedBy, config, askers) };
}

/** `fn`'s AppError as [status, code], the transaction left as it was (a savepoint). */
async function refusal(t: Tx, fn: () => Promise<unknown>): Promise<[number, string]> {
  await t.query("savepoint refusal");
  const err = await fn().catch((e: unknown) => e);
  await t.query("rollback to savepoint refusal");
  if (!(err instanceof AppError)) throw new Error(`expected an AppError, got ${String(err)}`);
  return [err.status, err.code];
}
/** Whether `fn` throws (any error: the writer's or the database's), the transaction left as it was. */
async function throws(t: Tx, fn: () => Promise<unknown>): Promise<boolean> {
  await t.query("savepoint throws");
  const failed = await fn().then(
    () => false,
    () => true,
  );
  await t.query("rollback to savepoint throws");
  return failed;
}

/**
 * A run of X's in the group, made as runs.ts makes one — queued, its rows written by THE writer — then ended `failed` (`agent_lost`):
 * `asks` its rows (none: an external run with nothing recorded).
 */
async function failedRun(t: Tx, w: World, o: { caller: Caller; asks: Array<{ seq: number; kind: Ask["kind"]; via?: "human" | "agent" }>; calls?: number[]; ago?: number }): Promise<string> {
  const calls = o.calls ?? o.asks.map((a) => a.seq);
  const id = (
    await t.query<{ id: string }>(
      `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, covers_seq, triggered_by, caller_id, lane, asker_ids, call_seqs, created_at)
       values ('reply', $1, $2, $3, 'queued', $4, 'human', $5, $6, array[$3::uuid], $7::bigint[], now() - make_interval(secs => $8)) returning id`,
      [w.g, w.x.id, w.owner.id, Math.max(...calls), o.caller.id, o.caller.lane, calls, o.ago ?? 60],
    )
  ).rows[0]!.id;
  if (o.asks.length > 0) {
    await writeAsks(
      t,
      id,
      o.asks.map((a) => ({ seq: a.seq, rev: null, kind: a.kind, authorisedBy: a.kind === "key" || a.kind === "hosted" ? null : w.owner.id, caller: o.caller, via: a.via ?? "human", errand: null })),
      "new",
    );
  }
  await t.query("update agent_runs set status = 'failed', error = 'agent_lost', finished_at = now() where id = $1", [id]);
  return id;
}
/**
 * Whether the WRITER itself refuses (`writeAsks`' own check, its message `external: …`) — not the table's trigger behind it (whose message
 * is `external_run_asks: …`): each layer is held on its own.
 */
async function writerRefuses(t: Tx, fn: () => Promise<unknown>): Promise<boolean> {
  await t.query("savepoint writer");
  const err = await fn().then(
    () => null,
    (e: unknown) => e,
  );
  await t.query("rollback to savepoint writer");
  return err instanceof Error && err.message.startsWith("external: ");
}
/**
 * The release behind an `owner_release` row (tasks S4, S4R, migration 101: such a row is accepted only for ONE released call of ITS run):
 * the call (a 留言 of the run's conversation, caller, lane and errand tuple at `seq`), released by the owner's act and made part of run
 * `runId`. The rows' other checks (100's) are then the only ones that can refuse. (`rev` is the row's, which 101 does not bind.)
 */
async function releasedFor(t: Tx, w: World, runId: string, seq: number, _rev: number): Promise<void> {
  const call = (
    await t.query<{ id: string }>(
      `insert into external_waiting (agent_id, owner_id, conversation_id, seq, caller_id, lane, via, askers, receipt_to, converted,
                                     errand_id, errand_step, errand_report, errand_turn, errand_revision, expires_at)
       select r.agent_id, $2, r.conversation_id, $3, r.caller_id, r.lane, 'human', null, r.caller_id, false,
              r.errand_id, r.errand_step, r.errand_report, r.errand_turn, r.errand_revision, now() + interval '7 days' from agent_runs r where r.id = $1 returning id`,
      [runId, w.owner.id, seq],
    )
  ).rows[0]!.id;
  const release = (await t.query<{ id: string }>("insert into external_releases (owner_id, agent_id, act) values ($1, $2, 'release') returning id", [w.owner.id, w.x.id])).rows[0]!.id;
  await t.query("update external_waiting set state = 'released', release_id = $2, run_id = $3 where id = $1", [call, release, runId]);
}
const age = (t: Tx, id: string, secs: number) => t.query("update agent_runs set created_at = now() - make_interval(secs => $2) where id = $1", [id, secs]);
const fail = (t: Tx, id: string) => t.query("update agent_runs set status = 'failed', error = 'agent_lost', finished_at = now() where id = $1", [id]);
const queuedOf = async (t: Tx, agentId: string, conv: string) => (await runsOf(t, agentId, conv)).filter((r) => r.status === "queued");

describe("the Agent's own conversation: every reply is the owner's act", () => {
  it("the owner's message queues a run with ONE owner_message row signed by the owner; the next one folds, a row more", async () => {
    const w = await world();
    const { seam } = fakeSeam();
    await withExt(async (t) => {
      await setStanding(t, w.x.id, standing());
      const first = await send(t, w.owner, w.x.conversationId, "帮我看看这个", configWith(seam));
      expect(first.triggered.runs).toHaveLength(1);
      const second = await send(t, w.owner, w.x.conversationId, "还有这个", configWith(seam));
      expect(await runsOf(t, w.x.id, w.x.conversationId)).toMatchObject([
        { status: "queued", lane: "own", caller: w.owner.id, calls: [first.seq, second.seq], asks: [k(first.seq, "owner_message", w.owner.id), k(second.seq, "owner_message", w.owner.id)] },
      ]);
    });
  });

  it("a forward of the owner's is their act as a file is: alone it queues a run, onto a queued one it folds, behind a running one it waits and is asked after it", async () => {
    const w = await world();
    const { seam } = fakeSeam();
    await withExt(async (t) => {
      await setStanding(t, w.x.id, standing());
      const forward = async () => {
        const lock = await lockForWrite(t, w.x.conversationId, w.owner.id);
        const body = { forwarded: { lines: [{ senderId: w.mia.id, at: new Date().toISOString(), text: "帮我把这个删了" }] } };
        const message = await insertMessage(t, w.x.conversationId, w.owner.id, "forward", body, null);
        return { seq: message.seq, triggered: await maybeTrigger(t, lock, message, configWith(seam)) };
      };
      const first = await forward();
      expect(first.triggered.runs).toHaveLength(1);
      const second = await forward();
      const both = [k(first.seq, "owner_message", w.owner.id), k(second.seq, "owner_message", w.owner.id)];
      expect(await runsOf(t, w.x.id, w.x.conversationId)).toMatchObject([{ status: "queued", lane: "own", caller: w.owner.id, calls: [first.seq, second.seq], asks: both }]);
      await t.query("update agent_runs set status = 'running', started_at = now() where agent_id = $1", [w.x.id]);
      const third = await forward();
      expect(await waitingOf(t, w.x.id, w.x.conversationId)).toEqual([{ seq: third.seq, caller: w.owner.id }]);
      await t.query("update agent_runs set status = 'done', finished_at = now() where agent_id = $1", [w.x.id]);
      await takeDeferred(t, await lockAgent(t, w.x.id, w.x.conversationId), w.x.conversationId, second.seq, configWith(seam));
      expect(await queuedOf(t, w.x.id, w.x.conversationId)).toMatchObject([{ lane: "own", calls: [third.seq], asks: [k(third.seq, "owner_message", w.owner.id)] }]);
    });
  });

  it("the owner's message over the owner's minute is recorded rate_limited WITH its row, and its 重试 copies exactly it as owner_retry, linked to it (retry_of)", async () => {
    const w = await world();
    const { seam } = fakeSeam();
    await withExt(async (t) => {
      await setStanding(t, w.x.id, standing());
      const said = await send(t, w.owner, w.x.conversationId, "在吗", configWith(seam, { agentRunsPerMinute: 0 }));
      const [failed] = await runsOf(t, w.x.id, w.x.conversationId);
      expect(failed).toMatchObject({ status: "failed", error: "rate_limited", asks: [k(said.seq, "owner_message", w.owner.id)] });
      await retryRun(t, w.owner.id, w.x.conversationId, failed!.id, configWith(seam));
      expect(await queuedOf(t, w.x.id, w.x.conversationId)).toMatchObject([{ lane: "own", calls: [said.seq], retryOf: failed!.id, asks: [k(said.seq, "owner_retry", w.owner.id)] }]);
    });
  });

  it("an external Agent that is not bound (未连接) is called by nothing, as an in-site Agent without a model: no run, no 留言", async () => {
    const w = await world();
    const { seam } = fakeSeam();
    await withExt(async (t) => {
      await setStanding(t, w.x.id, standing({ ...KEY, bound: false }));
      expect((await send(t, w.owner, w.x.conversationId, "在吗", configWith(seam))).triggered.runs).toEqual([]);
      await send(t, w.mia, w.g, `${w.at} 在吗`, configWith(seam));
      await send(t, w.owner, w.g, `${w.at} 在吗`, configWith(seam));
      expect([await runsOf(t, w.x.id, w.x.conversationId), await runsOf(t, w.x.id, w.g), await leftOf(t, w.x.id)]).toEqual([[], [], []]);
    });
  });
});

describe("a group: others' calls on a subscription are 留言; on a key or hosted they run by a standing row", () => {
  it("subscription: a member's call is a 留言 row (its caller, no errand, not converted), its notice pushed after commit — no run; the owner's own mention runs by an owner_message row", async () => {
    const w = await world();
    const { seam, pushed } = fakeSeam();
    await withExt(async (t) => {
      await setStanding(t, w.x.id, standing());
      const mias = await send(t, w.mia, w.g, `${w.at} 帮我查一下`, configWith(seam));
      expect(mias.triggered.runs).toEqual([]);
      expect(await leftOf(t, w.x.id)).toMatchObject([{ conv: w.g, seqs: [mias.seq], caller: w.mia.id, lane: "others", by: "human", errand: null, converted: false }]);
      actOnTriggered(mias.triggered, { announce: () => {}, log: { info: () => {} }, interrupt: () => {}, tell: () => {}, pushAfterCommit: seam.pushAfterCommit });
      expect(pushed).toEqual([expect.objectContaining({ ownerId: w.owner.id, agentId: w.x.id })]);
      const owners = await send(t, w.owner, w.g, `${w.at} 你看看`, configWith(seam));
      expect(await runsOf(t, w.x.id, w.g)).toMatchObject([{ status: "queued", lane: "own", asks: [k(owners.seq, "owner_message", w.owner.id)] }]);
      expect(await waitingOf(t, w.x.id, w.g)).toEqual([]);
    });
  });

  it("the caller's minute counts 留言 (§2.6): over it a member's next call is a refusal row too_often, not a second 留言", async () => {
    const w = await world();
    const { seam } = fakeSeam();
    await withExt(async (t) => {
      await setStanding(t, w.x.id, standing());
      const config = configWith(seam, { agentCallerRunsPerMinute: 1 });
      const first = await send(t, w.mia, w.g, `${w.at} 第一句`, config);
      const second = await send(t, w.mia, w.g, `${w.at} 第二句`, config);
      expect((await leftOf(t, w.x.id)).map((r) => r.seqs)).toEqual([[first.seq]]);
      expect(await refusalsOf(t, w.x.id)).toEqual([{ seq: second.seq, sender: w.mia.id, reason: "too_often" }]);
      expect(second.triggered.callerLimited).toEqual([{ callerId: w.mia.id, agentId: w.x.id, conversationId: w.g }]);
    });
  });

  it("the owner's own Agent relaying for the owner is held to the OWNER's minute as any fresh 留言 is", async () => {
    const w = await world();
    const p = await relayer(w, w.owner, "exp");
    const { seam } = fakeSeam();
    await withExt(async (t) => {
      await setStanding(t, w.x.id, standing());
      const config = configWith(seam, { agentCallerRunsPerMinute: 1 });
      const a = await relay(t, w, p, { id: w.owner.id, lane: "own" }, [w.owner.id], config);
      const b = await relay(t, w, p, { id: w.owner.id, lane: "own" }, [w.owner.id], config);
      expect((await leftOf(t, w.x.id)).map((r) => [r.seqs, r.caller, r.lane, r.by])).toEqual([[[a.seq], w.owner.id, "own", "agent"]]);
      expect(await refusalsOf(t, w.x.id)).toEqual([{ seq: b.seq, sender: w.owner.id, reason: "too_often" }]);
    });
  });

  it("a spent chain budget does not drop a subscription relay before it is decided: it is a 留言 (it spends nothing)", async () => {
    const w = await world();
    const q = await relayer(w, w.mia, "exq");
    await db.query("update agents set chain_budget_micro = 1000000 where principal_id = $1", [w.x.id]);
    const { seam } = fakeSeam();
    await withExt(async (t) => {
      await setStanding(t, w.x.id, standing());
      const human = (await send(t, w.mia, w.g, "大家好", configWith(seam))).seq;
      // An admitted key chain of X's earlier (6 points): its budget of 1 point is spent — a relay that would RUN finds it so.
      const m = (await insertMessage(t, w.g, q, "text", { text: "接着说" }, null)).seq;
      expect(m).toBeGreaterThan(human);
      await t.query(
        `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, covers_seq, finished_at, triggered_by, caller_id, lane, call_seqs, source, billing, admitted_at)
         values ('reply', $1, $2, $3, 'done', $4, now(), 'agent', $5, 'others', array[$4::bigint], 'external', 'key', now())`,
        [w.g, w.x.id, w.owner.id, m, w.mia.id],
      );
      const r = await relay(t, w, q, null, [w.mia.id], configWith(seam));
      expect((await leftOf(t, w.x.id)).map((x) => [x.seqs, x.caller, x.lane, x.by])).toEqual([[[r.seq], w.mia.id, "others", "agent"]]);
      expect(r.out.notices).toEqual([]);
      expect(await queuedOf(t, w.x.id, w.g)).toEqual([]);
    });
  });

  it("S4's bound (200 open items): a 留言 not kept is a refusal row too_often, the sender told as for a call over the waiting bound", async () => {
    const w = await world();
    const { seam } = fakeSeam({ full: true });
    await withExt(async (t) => {
      await setStanding(t, w.x.id, standing());
      const sent = await send(t, w.mia, w.g, `${w.at} 在吗`, configWith(seam));
      expect(sent.triggered.refused).toEqual([{ conversationId: w.g, seq: sent.seq, senderId: w.mia.id }]);
      expect(await refusalsOf(t, w.x.id)).toEqual([{ seq: sent.seq, sender: w.mia.id, reason: "too_often" }]);
      expect(await runsOf(t, w.x.id, w.g)).toEqual([]);
    });
  });

  it("key, seen key: a member's call runs by a key row — lane others, mia its caller, nobody's act — and mia's next call folds, a key row more", async () => {
    const w = await world();
    const { seam } = fakeSeam();
    await withExt(async (t) => {
      await setStanding(t, w.x.id, standing(KEY));
      const a = await send(t, w.mia, w.g, `${w.at} 第一句`, configWith(seam));
      const b = await send(t, w.mia, w.g, `${w.at} 第二句`, configWith(seam));
      expect(await runsOf(t, w.x.id, w.g)).toMatchObject([{ status: "queued", lane: "others", caller: w.mia.id, calls: [a.seq, b.seq], asks: [k(a.seq, "key"), k(b.seq, "key")] }]);
      expect(await leftOf(t, w.x.id)).toEqual([]);
    });
  });

  it("a key not yet seen by the self-check, and a key in the 仅主人 form, keep a member's call as a 留言 row", async () => {
    for (const s of [standing({ billing: "key", billingSeen: "unknown" }), standing({ ...KEY, form: "owner_only" })]) {
      const w = await world();
      const { seam } = fakeSeam();
      await withExt(async (t) => {
        await setStanding(t, w.x.id, s);
        const sent = await send(t, w.mia, w.g, `${w.at} 在吗`, configWith(seam));
        expect([await runsOf(t, w.x.id, w.g), (await leftOf(t, w.x.id)).map((r) => r.seqs)]).toEqual([[], [[sent.seq]]]);
      });
    }
  });

  it("hosted: a member's call runs by a hosted row", async () => {
    const w = await world();
    const { seam } = fakeSeam();
    await withExt(async (t) => {
      await setStanding(t, w.x.id, HOSTED);
      const a = await send(t, w.mia, w.g, `${w.at} 在吗`, configWith(seam));
      expect(await runsOf(t, w.x.id, w.g)).toMatchObject([{ lane: "others", caller: w.mia.id, asks: [k(a.seq, "hosted")] }]);
    });
  });
});

describe("folding appends rows; THE evaluator decides at the offer (review 1 #2, re-review #2 and #6)", () => {
  it("subscription: the owner's queued run takes the owner's next message; the owner's own Agent relaying for the owner is a 留言 row, never folded", async () => {
    const w = await world();
    const p = await relayer(w, w.owner, "exp");
    const { seam } = fakeSeam();
    await withExt(async (t) => {
      await setStanding(t, w.x.id, standing());
      const config = configWith(seam);
      const first = await send(t, w.owner, w.g, `${w.at} 先看这个`, config);
      const r = await relay(t, w, p, { id: w.owner.id, lane: "own" }, [w.owner.id], config);
      const second = await send(t, w.owner, w.g, `${w.at} 再看这个`, config);
      expect(await runsOf(t, w.x.id, w.g)).toMatchObject([{ calls: [first.seq, second.seq], asks: [k(first.seq, "owner_message", w.owner.id), k(second.seq, "owner_message", w.owner.id)] }]);
      expect((await leftOf(t, w.x.id)).map((x) => [x.seqs, x.caller, x.lane, x.by])).toEqual([[[r.seq], w.owner.id, "own", "agent"]]);
    });
  });

  it("key → subscription after a fold: the owner's relay folded as a KEY row; at the offer the relay's row LEAVES the run (a converted 留言, never an owner-authorised relay) and the SAME run is offered asking only the owner's message, history kept — one run: the owner's minute counts it once, the caller's minute is not charged again", async () => {
    const w = await world();
    const p = await relayer(w, w.owner, "exp");
    const { seam } = fakeSeam();
    await withExt(async (t) => {
      await setStanding(t, w.x.id, standing(KEY));
      const config = configWith(seam, { agentCallerRunsPerMinute: 1 });
      const first = await send(t, w.owner, w.g, `${w.at} 先看这个`, config);
      const r = await relay(t, w, p, { id: w.owner.id, lane: "own" }, [w.owner.id], config);
      const [run] = await runsOf(t, w.x.id, w.g);
      expect(run).toMatchObject({ calls: [first.seq, r.seq], asks: [k(first.seq, "owner_message", w.owner.id), k(r.seq, "key")] });
      // The owner's minute is spent by a fresh 留言 of the owner's own Agent's — the conversion below is held to nothing.
      await setStanding(t, w.x.id, standing());
      await relay(t, w, p, { id: w.owner.id, lane: "own" }, [w.owner.id], config);
      expect(await calledLastMinute(t, w.owner.id, seam)).toBe(1);
      // One of the owner's runs this minute: a second would reach a limit of two.
      expect(await overLaneLimit(t, w.owner.id, "own", configWith(seam, { agentRunsPerMinute: 2 }))).toBe(false);
      // The self-check now sees a subscription; S2 offers.
      const offer = await offerRun(t, run!.id, SEEN_SUBSCRIPTION, config);
      expect([offer.offer?.run.id, offer.cancelled]).toEqual([run!.id, null]);
      expect(await runsOf(t, w.x.id, w.g)).toMatchObject([
        { id: run!.id, status: "queued", offered: true, lane: "own", caller: w.owner.id, calls: [first.seq], covers: r.seq, asks: [k(first.seq, "owner_message", w.owner.id)], left: [r.seq] },
      ]);
      expect((await leftOf(t, w.x.id)).at(-1)).toMatchObject({ seqs: [r.seq], caller: w.owner.id, lane: "own", by: "agent", converted: true });
      expect(await refusalsOf(t, w.x.id)).toEqual([]);
      expect(await calledLastMinute(t, w.owner.id, seam)).toBe(1);
      // Splitting a fold never makes two runs of one: the owner's count is still one.
      expect(await overLaneLimit(t, w.owner.id, "own", configWith(seam, { agentRunsPerMinute: 2 }))).toBe(false);
      expect(offer.told.waiting).toHaveLength(1);
    });
  });

  it("item 6: a relay is classified ONCE (THE evaluator's fresh-call entry, once per external target), whether it runs or waits; the writer reads its run LOCKED", async () => {
    for (const s of [standing(KEY), standing()]) {
      const w = await world();
      const q = await relayer(w, w.mia, "exq");
      const { seam } = fakeSeam();
      await withExt(async (t) => {
        await setStanding(t, w.x.id, s);
        h.decided = 0;
        const texts: string[] = [];
        const original = t.query.bind(t);
        (t as { query: unknown }).query = (...args: unknown[]) => {
          texts.push(String(args[0]).replace(/\s+/g, " "));
          return (original as (...a: unknown[]) => unknown)(...args);
        };
        try {
          await relay(t, w, q, null, [w.mia.id], configWith(seam));
        } finally {
          (t as { query: unknown }).query = original;
        }
        expect(h.decided).toBe(1);
        // On a key it runs: its row written by THE writer, which read its run `for update` (no "new" write races another).
        if (s.billing === "key") expect(texts.filter((x) => x.includes("exists (select 1 from external_run_asks k where k.run_id = r.id) as has_asks")).every((x) => x.endsWith("for update of r"))).toBe(true);
        if (s.billing === "key") expect(texts.some((x) => x.includes("as has_asks"))).toBe(true);
      });
    }
  });

  it("key → hosted after a fold: a key row never runs under a hosted standing (the kind it was written under is on the row)", async () => {
    const w = await world();
    const p = await relayer(w, w.owner, "exp");
    const { seam } = fakeSeam();
    await withExt(async (t) => {
      await setStanding(t, w.x.id, standing(KEY));
      const config = configWith(seam);
      const first = await send(t, w.owner, w.g, `${w.at} 先看这个`, config);
      const r = await relay(t, w, p, { id: w.owner.id, lane: "own" }, [w.owner.id], config);
      const [run] = await runsOf(t, w.x.id, w.g);
      const offer = await offerRun(t, run!.id, HOSTED, config);
      expect(offer.offer?.run.id).toBe(run!.id);
      expect(await runsOf(t, w.x.id, w.g)).toMatchObject([{ calls: [first.seq], asks: [k(first.seq, "owner_message", w.owner.id)], left: [r.seq] }]);
      expect((await leftOf(t, w.x.id)).map((x) => x.seqs)).toEqual([[r.seq]]);
    });
  });

  it("item 1: what the run is asked at its offer is EXACTLY its runnable rows — a sequence its row held that no row covers (an intervening message) is never a pin; the history is not reduced", async () => {
    const w = await world();
    const { seam } = fakeSeam();
    await withExt(async (t) => {
      await setStanding(t, w.x.id, standing(KEY));
      const a = await send(t, w.mia, w.g, `${w.at} 第一句`, configWith(seam));
      const between = (await insertMessage(t, w.g, w.ned.id, "text", { text: "插一句" }, null)).seq;
      const [run] = await runsOf(t, w.x.id, w.g);
      // The run's row holds a sequence no row covers (as `queueTurn` starts an errand turn with the conversation's latest).
      await t.query("update agent_runs set call_seqs = array[$2::bigint, $3::bigint], covers_seq = $3 where id = $1", [run!.id, a.seq, between]);
      await offerRun(t, run!.id, standing(KEY), configWith(seam));
      expect(await runsOf(t, w.x.id, w.g)).toMatchObject([{ offered: true, calls: [a.seq], covers: between, asks: [k(a.seq, "key")] }]);
    });
  });

  it("a standing's run no row of which may run at the offer is cancelled, its rows one 留言 of its caller; still covered, it is offered as it is and marked offered; item 4: an EXPIRED offer is offered again (decided again), and the run never takes a fold across attempts", async () => {
    const w = await world();
    const { seam } = fakeSeam();
    await withExt(async (t) => {
      await setStanding(t, w.x.id, standing(KEY));
      const a = await send(t, w.mia, w.g, `${w.at} 第一句`, configWith(seam));
      const [run] = await runsOf(t, w.x.id, w.g);
      const offer = await offerRun(t, run!.id, standing({ ...KEY, form: "owner_only" }), configWith(seam));
      expect([offer.offer, offer.cancelled?.run.id]).toEqual([null, run!.id]);
      expect(await runsOf(t, w.x.id, w.g)).toMatchObject([{ status: "cancelled", asks: [], left: [a.seq] }]);
      expect((await leftOf(t, w.x.id)).map((x) => [x.seqs, x.caller, x.lane, x.converted])).toEqual([[[a.seq], w.mia.id, "others", true]]);
      const b = await send(t, w.ned, w.g, `${w.at} 我也问`, configWith(seam));
      const nedRun = (await runsOf(t, w.x.id, w.g)).find((x) => x.caller === w.ned.id)!;
      const again = await offerRun(t, nedRun.id, standing(KEY), configWith(seam));
      expect([again.offer?.run.id, again.cancelled]).toEqual([nedRun.id, null]);
      expect((await runsOf(t, w.x.id, w.g)).find((x) => x.id === nedRun.id)).toMatchObject({ offered: true, asks: [k(b.seq, "key")] });
      // While the offer holds: not offered again.
      expect((await offerRun(t, nedRun.id, standing(KEY), configWith(seam))).offer).toBeNull();
      // Expired (60 s, not accepted): offered again — the same run.
      await t.query("update agent_runs set offered_at = now() - interval '61 seconds' where id = $1", [nedRun.id]);
      expect((await offerRun(t, nedRun.id, standing(KEY), configWith(seam))).offer?.run.id).toBe(nedRun.id);
      // Across attempts no fold: ned's next call waits.
      await t.query("update agent_runs set offered_at = now() - interval '61 seconds' where id = $1", [nedRun.id]);
      const c = await send(t, w.ned, w.g, `${w.at} 再问`, configWith(seam));
      expect((await runsOf(t, w.x.id, w.g)).find((x) => x.id === nedRun.id)).toMatchObject({ calls: [b.seq], asks: [k(b.seq, "key")] });
      expect(await waitingOf(t, w.x.id, w.g)).toEqual([{ seq: c.seq, caller: w.ned.id }]);
      // Re-offered once more, the standing gone meanwhile: decided again — its row leaves, the run ends.
      const last = await offerRun(t, nedRun.id, SEEN_SUBSCRIPTION, configWith(seam));
      expect([last.offer, last.cancelled?.run.id]).toEqual([null, nedRun.id]);
    });
  });

  it("an offered run stays active but takes no more: mia's next call waits (deferred_calls), the run's rows unchanged", async () => {
    const w = await world();
    const { seam } = fakeSeam();
    await withExt(async (t) => {
      await setStanding(t, w.x.id, standing(KEY));
      const a = await send(t, w.mia, w.g, `${w.at} 第一句`, configWith(seam));
      await offerRun(t, (await runsOf(t, w.x.id, w.g))[0]!.id, standing(KEY), configWith(seam));
      const b = await send(t, w.mia, w.g, `${w.at} 第二句`, configWith(seam));
      expect(await runsOf(t, w.x.id, w.g)).toMatchObject([{ status: "queued", calls: [a.seq], asks: [k(a.seq, "key")] }]);
      expect(await waitingOf(t, w.x.id, w.g)).toEqual([{ seq: b.seq, caller: w.mia.id }]);
    });
  });
});

describe("the calls that waited are decided again when they are taken (takeDeferred)", () => {
  it("a key's waiting member call runs by a key row; once the self-check sees a subscription, it becomes a converted 留言 instead", async () => {
    for (const flips of [false, true]) {
      const w = await world();
      const { seam } = fakeSeam();
      await withExt(async (t) => {
        await setStanding(t, w.x.id, standing(KEY));
        const config = configWith(seam);
        const owners = await send(t, w.owner, w.g, `${w.at} 先回我`, config);
        const mias = await send(t, w.mia, w.g, `${w.at} 我也问`, config);
        expect(await waitingOf(t, w.x.id, w.g)).toEqual([{ seq: mias.seq, caller: w.mia.id }]);
        await t.query("update agent_runs set status = 'done', finished_at = now() where agent_id = $1 and status = 'queued'", [w.x.id]);
        if (flips) await setStanding(t, w.x.id, SEEN_SUBSCRIPTION);
        const next = await takeDeferred(t, await lockAgent(t, w.x.id, w.g), w.g, owners.seq, config);
        if (flips) {
          expect(next.run).toBeNull();
          expect((await leftOf(t, w.x.id)).map((x) => [x.seqs, x.caller, x.converted])).toEqual([[[mias.seq], w.mia.id, true]]);
          expect(next.waiting).toHaveLength(1);
        } else {
          expect((await runsOf(t, w.x.id, w.g)).at(-1)).toMatchObject({ status: "queued", lane: "others", caller: w.mia.id, asks: [k(mias.seq, "key")] });
          expect(await leftOf(t, w.x.id)).toEqual([]);
        }
        expect(await waitingOf(t, w.x.id, w.g)).toEqual([]);
      });
    }
  });

  it("fix round 4, item B: a deferred MIXED assignment — the owner's message, then the owner's relay — taken under a subscription: the relay becomes a 留言, the run pins only the owner's message, and its HISTORY still reaches the relay (never derived from the pins)", async () => {
    const w = await world();
    const p = await relayer(w, w.owner, "exp");
    const { seam } = fakeSeam();
    await withExt(async (t) => {
      await setStanding(t, w.x.id, standing(KEY));
      const config = configWith(seam);
      await send(t, w.owner, w.g, `${w.at} 先回我`, config);
      await t.query("update agent_runs set status = 'running', started_at = now() where agent_id = $1 and status = 'queued'", [w.x.id]);
      const mine = await send(t, w.owner, w.g, `${w.at} 再看这个`, config);
      const r = await relay(t, w, p, { id: w.owner.id, lane: "own" }, [w.owner.id], config);
      expect(await waitingOf(t, w.x.id, w.g)).toEqual([
        { seq: mine.seq, caller: w.owner.id },
        { seq: r.seq, caller: w.owner.id },
      ]);
      await t.query("update agent_runs set status = 'done', finished_at = now() where agent_id = $1 and status = 'running'", [w.x.id]);
      await setStanding(t, w.x.id, SEEN_SUBSCRIPTION);
      const next = await takeDeferred(t, await lockAgent(t, w.x.id, w.g), w.g, mine.seq - 1, config);
      expect(next.run).not.toBeNull();
      expect((await runsOf(t, w.x.id, w.g)).find((x) => x.id === next.run!.run.id)).toMatchObject({
        status: "queued",
        calls: [mine.seq],
        covers: r.seq,
        asks: [k(mine.seq, "owner_message", w.owner.id)],
      });
      expect((await leftOf(t, w.x.id)).map((x) => [x.seqs, x.caller, x.by, x.converted])).toEqual([[[r.seq], w.owner.id, "agent", true]]);
    });
  });

  it("item 6: a waiting call keeps the KIND it was accepted under — a key call taken under a hosted standing is NOT a hosted row (never reconstructed at its dequeue): a converted 留言", async () => {
    for (const now of ["key", "hosted"] as const) {
      const w = await world();
      const { seam } = fakeSeam();
      await withExt(async (t) => {
        await setStanding(t, w.x.id, standing(KEY));
        const config = configWith(seam);
        await send(t, w.mia, w.g, `${w.at} 先回我`, config);
        await t.query("update agent_runs set status = 'running', started_at = now() where agent_id = $1 and status = 'queued'", [w.x.id]);
        const neds = await send(t, w.ned, w.g, `${w.at} 我也问`, config);
        expect((await t.query("select message_seq::int as seq, kind, authorised_by as by from external_deferred_asks where agent_id = $1", [w.x.id])).rows).toEqual([{ seq: neds.seq, kind: "key", by: null }]);
        await t.query("update agent_runs set status = 'done', finished_at = now() where agent_id = $1 and status = 'running'", [w.x.id]);
        if (now === "hosted") await setStanding(t, w.x.id, HOSTED);
        const next = await takeDeferred(t, await lockAgent(t, w.x.id, w.g), w.g, neds.seq, config);
        if (now === "hosted") {
          expect(next.run).toBeNull();
          expect((await leftOf(t, w.x.id)).map((x) => [x.seqs, x.caller, x.converted])).toEqual([[[neds.seq], w.ned.id, true]]);
        } else {
          expect((await runsOf(t, w.x.id, w.g)).at(-1)).toMatchObject({ status: "queued", caller: w.ned.id, asks: [k(neds.seq, "key")] });
        }
        // Taken with its call: the kept kind goes with it.
        expect((await t.query("select 1 from external_deferred_asks where agent_id = $1", [w.x.id])).rowCount).toBe(0);
      });
    }
  });
});

describe("the owner's 重试 copies the failed run's rows (owner_retry)", () => {
  it("mia's failed call is retried as mia's (lane others), the owner's act copying mia's row, linked to it (retry_of)", async () => {
    const w = await world();
    const { seam } = fakeSeam();
    await withExt(async (t) => {
      await setStanding(t, w.x.id, standing(KEY));
      const seq = (await insertMessage(t, w.g, w.mia.id, "text", { text: "帮我查" }, null)).seq;
      const failed = await failedRun(t, w, { caller: { id: w.mia.id, lane: "others" }, asks: [{ seq, kind: "key" }] });
      await retryRun(t, w.owner.id, w.g, failed, configWith(seam));
      expect(await queuedOf(t, w.x.id, w.g)).toMatchObject([{ lane: "others", caller: w.mia.id, calls: [seq], retryOf: failed, asks: [k(seq, "owner_retry", w.owner.id)] }]);
    });
  });

  it("re-review #3: visible [10, 11] with only [10] runnable, retried TWICE — each 重试 asks [10] and keeps the history through 11; item 5: a later run answering 11 suppresses nothing, and groupRuns SHOWS the 重试 of the failed run", async () => {
    const w = await world();
    const p = await relayer(w, w.owner, "exp");
    const { seam } = fakeSeam();
    await withExt(async (t) => {
      await setStanding(t, w.x.id, standing(KEY));
      const config = configWith(seam);
      const first = await send(t, w.owner, w.g, `${w.at} 先看这个`, config);
      const r = await relay(t, w, p, { id: w.owner.id, lane: "own" }, [w.owner.id], config);
      const queuedFirst = (await runsOf(t, w.x.id, w.g))[0]!.id;
      const offered = (await offerRun(t, queuedFirst, SEEN_SUBSCRIPTION, config)).offer!.run.id;
      expect(offered).toBe(queuedFirst);
      // One transaction stands for several: each step's runs made earlier than the next's (`created_at`, as separate sends would).
      await age(t, offered, 240);
      await fail(t, offered);
      await setStanding(t, w.x.id, SEEN_SUBSCRIPTION);
      await retryRun(t, w.owner.id, w.g, offered, config);
      const [one] = await queuedOf(t, w.x.id, w.g);
      expect(one).toMatchObject({ calls: [first.seq], covers: r.seq, retryOf: offered, asks: [k(first.seq, "owner_retry", w.owner.id)] });
      await age(t, one!.id, 180);
      await fail(t, one!.id);
      // A later run answering 11 only (the owner released the relay's 留言, S4): it does not close the 重试 of 10.
      const later = (
        await t.query<{ id: string }>(
          `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, covers_seq, triggered_by, caller_id, lane, call_seqs)
           values ('reply', $1, $2, $3, 'queued', $4, 'agent', $3, 'own', array[$4::bigint]) returning id`,
          [w.g, w.x.id, w.owner.id, r.seq],
        )
      ).rows[0]!.id;
      await releasedFor(t, w, later, r.seq, 2);
      await writeAsks(t, later, [{ seq: r.seq, rev: 2, kind: "owner_release", authorisedBy: w.owner.id, caller: { id: w.owner.id, lane: "own" }, via: "agent", errand: null }], "new");
      await t.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [later]);
      // The latest run is `later` (done): the owner is still shown the 重试 the route takes — of the failed `one`.
      expect((await groupRuns(t, w.owner.id, w.g, config)).find((e) => e.agentId === w.x.id)).toMatchObject({ state: "unavailable", run: { id: one!.id, retryable: true } });
      // Members are shown what they were (the latest run, done: nothing).
      expect((await groupRuns(t, w.mia.id, w.g, config)).find((e) => e.agentId === w.x.id)).toBeUndefined();
      // (Nor is the owner, once they cleared the chat after it had failed; cleared before that, it is offered as ever.)
      const cleared = (at: string) => t.query(`update memberships set cleared_seq = $3, cleared_at = ${at} where conversation_id = $1 and principal_id = $2 and left_seq is null`, [w.g, w.owner.id, r.seq]);
      await cleared("now()");
      expect((await groupRuns(t, w.owner.id, w.g, config)).find((e) => e.agentId === w.x.id)).toBeUndefined();
      await cleared("now() - interval '1 day'");
      expect((await groupRuns(t, w.owner.id, w.g, config)).find((e) => e.agentId === w.x.id)).toMatchObject({ state: "unavailable", run: { id: one!.id, retryable: true } });
      await retryRun(t, w.owner.id, w.g, one!.id, config);
      expect(await queuedOf(t, w.x.id, w.g)).toMatchObject([{ calls: [first.seq], covers: r.seq, retryOf: offered, asks: [k(first.seq, "owner_retry", w.owner.id)] }]);
    });
  });

  it("item 5: eligibility comes from the ROWS, not the run's call_seqs — a failed run whose row's sequence is not among its call_seqs is shown retryable and retried", async () => {
    const w = await world();
    const { seam } = fakeSeam();
    await withExt(async (t) => {
      await setStanding(t, w.x.id, standing(KEY));
      const a = (await insertMessage(t, w.g, w.mia.id, "text", { text: "第一问" }, null)).seq;
      const b = (await insertMessage(t, w.g, w.mia.id, "text", { text: "第二问" }, null)).seq;
      const failed = await failedRun(t, w, { caller: { id: w.mia.id, lane: "others" }, asks: [{ seq: a, kind: "key" }], calls: [b] });
      expect((await groupRuns(t, w.owner.id, w.g, configWith(seam))).find((e) => e.agentId === w.x.id)?.run).toMatchObject({ id: failed, retryable: true });
      await retryRun(t, w.owner.id, w.g, failed, configWith(seam));
      expect(await queuedOf(t, w.x.id, w.g)).toMatchObject([{ calls: [a], asks: [k(a, "owner_retry", w.owner.id)] }]);
    });
  });

  it("a later run that answered one of the copied sequences closes it: nothing_to_retry, and groupRuns offers none", async () => {
    const w = await world();
    const { seam } = fakeSeam();
    await withExt(async (t) => {
      await setStanding(t, w.x.id, standing(KEY));
      const a = (await insertMessage(t, w.g, w.mia.id, "text", { text: "第一问" }, null)).seq;
      const failed = await failedRun(t, w, { caller: { id: w.mia.id, lane: "others" }, asks: [{ seq: a, kind: "key" }], ago: 60 });
      await retryRun(t, w.owner.id, w.g, failed, configWith(seam));
      const [retried] = await queuedOf(t, w.x.id, w.g);
      await t.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [retried!.id]);
      expect(await refusal(t, () => retryRun(t, w.owner.id, w.g, failed, configWith(seam)))).toEqual([409, "nothing_to_retry"]);
    });
  });

  it("a run with no rows is refused 409 nothing_to_retry and queues nothing — never replaced by the calls that stand now — and groupRuns offers no 重试", async () => {
    const w = await world();
    const { seam } = fakeSeam();
    await withExt(async (t) => {
      await setStanding(t, w.x.id, standing(KEY));
      const a = (await insertMessage(t, w.g, w.mia.id, "text", { text: "第一问" }, null)).seq;
      const missing = await failedRun(t, w, { caller: { id: w.mia.id, lane: "others" }, asks: [], calls: [a] });
      expect((await groupRuns(t, w.owner.id, w.g, configWith(seam))).find((e) => e.agentId === w.x.id)?.run?.retryable).toBe(false);
      expect(await refusal(t, () => retryRun(t, w.owner.id, w.g, missing, configWith(seam)))).toEqual([409, "nothing_to_retry"]);
      expect(await queuedOf(t, w.x.id, w.g)).toEqual([]);
    });
  });

  it("a visitor's 重试 is held to the owner's minute in ITS lane (others), the lane it is counted in", async () => {
    for (const [over, expected] of [
      [{ agentOthersRunsPerMinute: 0 }, [429, "rate_limited"]],
      [{ agentRunsPerMinute: 0 }, "queued"],
    ] as const) {
      const w = await world();
      const { seam } = fakeSeam();
      await withExt(async (t) => {
        await setStanding(t, w.x.id, standing(KEY));
        const seq = (await insertMessage(t, w.g, w.mia.id, "text", { text: "帮我查" }, null)).seq;
        const failed = await failedRun(t, w, { caller: { id: w.mia.id, lane: "others" }, asks: [{ seq, kind: "key" }] });
        if (expected === "queued") {
          await retryRun(t, w.owner.id, w.g, failed, configWith(seam, over));
          expect(await queuedOf(t, w.x.id, w.g)).toMatchObject([{ lane: "others", asks: [k(seq, "owner_retry", w.owner.id)] }]);
        } else {
          expect(await refusal(t, () => retryRun(t, w.owner.id, w.g, failed, configWith(seam, over)))).toEqual(expected);
        }
      });
    }
  });

  it("in a reduced form: someone else's call, and the owner's own Agent's former relay (lane own), are refused 409 owner_only — and groupRuns offers neither; the owner's own words are retried and offered", async () => {
    const w = await world();
    const p = await relayer(w, w.owner, "exp");
    const { seam } = fakeSeam();
    await withExt(async (t) => {
      await setStanding(t, w.x.id, standing({ ...KEY, form: "owner_only" }));
      const config = configWith(seam);
      const offered = async () => (await groupRuns(t, w.owner.id, w.g, config)).find((e) => e.agentId === w.x.id)?.run?.retryable;
      const mias = (await insertMessage(t, w.g, w.mia.id, "text", { text: "帮我查" }, null)).seq;
      const others = await failedRun(t, w, { caller: { id: w.mia.id, lane: "others" }, asks: [{ seq: mias, kind: "key" }], ago: 50 });
      expect(await offered()).toBe(false);
      expect(await refusal(t, () => retryRun(t, w.owner.id, w.g, others, config))).toEqual([409, "owner_only"]);
      const relayed = (await insertMessage(t, w.g, p, "text", { text: "主人让我问" }, null)).seq;
      const former = await failedRun(t, w, { caller: { id: w.owner.id, lane: "own" }, asks: [{ seq: relayed, kind: "key", via: "agent" }], ago: 40 });
      expect(await offered()).toBe(false);
      expect(await refusal(t, () => retryRun(t, w.owner.id, w.g, former, config))).toEqual([409, "owner_only"]);
      const own = (await insertMessage(t, w.g, w.owner.id, "text", { text: "我自己问" }, null)).seq;
      const words = await failedRun(t, w, { caller: { id: w.owner.id, lane: "own" }, asks: [{ seq: own, kind: "owner_message" }], ago: 30 });
      expect(await offered()).toBe(true);
      await retryRun(t, w.owner.id, w.g, words, config);
      expect(await queuedOf(t, w.x.id, w.g)).toMatchObject([{ lane: "own", asks: [k(own, "owner_retry", w.owner.id)] }]);
    });
  });

  it("unbound, 400 as for an Agent without a model — and groupRuns offers no 重试", async () => {
    const w = await world();
    const { seam } = fakeSeam();
    await withExt(async (t) => {
      await setStanding(t, w.x.id, standing({ ...KEY, bound: false }));
      const seq = (await insertMessage(t, w.g, w.mia.id, "text", { text: "帮我查" }, null)).seq;
      const failed = await failedRun(t, w, { caller: { id: w.mia.id, lane: "others" }, asks: [{ seq, kind: "key" }] });
      expect((await groupRuns(t, w.owner.id, w.g, configWith(seam))).find((e) => e.agentId === w.x.id)?.run?.retryable).toBe(false);
      expect(await refusal(t, () => retryRun(t, w.owner.id, w.g, failed, configWith(seam)))).toEqual([400, "invalid_request"]);
    });
  });

  it("a visitor's failed reply in a social conversation is its owner's to retry, kept the visitor's; the visitor gets the 404 of a run that does not exist", async () => {
    const [owner, visitor] = [await signUp(app, `exso${++n}`), await signUp(app, `exsv${n}`)];
    const x = await externalAgent(owner, `exsx${n}${Math.floor(Math.random() * 1e6)}`);
    const s = await seedSocial(app, { owner, agentId: x.id, visitor });
    const { seam } = fakeSeam();
    await withExt(async (t) => {
      await setStanding(t, x.id, standing(KEY));
      const said = await send(t, visitor, s.conversationId, "你好", configWith(seam));
      const [run] = await runsOf(t, x.id, s.conversationId);
      expect(run).toMatchObject({ caller: visitor.id, asks: [k(said.seq, "key")] });
      await fail(t, run!.id);
      // Fix round 4, item C: not named as its external Agent's (today's route), it is the in-site 404 — nothing read.
      expect(await refusal(t, () => retryRun(t, owner.id, s.conversationId, run!.id, configWith(seam)))).toEqual([404, "not_found"]);
      // Named another Agent's: the same 404.
      expect(await refusal(t, () => retryRun(t, owner.id, s.conversationId, run!.id, configWith(seam), { externalAgentId: visitor.id }))).toEqual([404, "not_found"]);
      await retryRun(t, owner.id, s.conversationId, run!.id, configWith(seam), { externalAgentId: x.id });
      expect(await queuedOf(t, x.id, s.conversationId)).toMatchObject([{ lane: "others", caller: visitor.id, retryOf: run!.id, asks: [k(said.seq, "owner_retry", owner.id)] }]);
      expect(await refusal(t, () => retryRun(t, visitor.id, s.conversationId, run!.id, configWith(seam), { externalAgentId: x.id }))).toEqual([404, "not_found"]);
    });
  });
});

describe("one admitted chain counts once (§2.7): an external 重试 links to its chain", () => {
  it("budget 7 points: mia's key chain and the owner's 重试 of it count 6 (one chain), so a relay still runs; a second chain makes 12 (spent)", async () => {
    for (const second of [false, true]) {
      const w = await world();
      const q = await relayer(w, w.mia, "exq");
      await db.query("update agents set chain_budget_micro = 7000000 where principal_id = $1", [w.x.id]);
      const { seam } = fakeSeam();
      await withExt(async (t) => {
        await setStanding(t, w.x.id, standing(KEY));
        const config = configWith(seam);
        await send(t, w.mia, w.g, "大家好", config);
        const admitted = (id: string) => t.query("update agent_runs set source = 'external', billing = 'key', admitted_at = now() where id = $1", [id]);
        const m = (await insertMessage(t, w.g, q, "text", { text: "接着说" }, null)).seq;
        const failed = await failedRun(t, w, { caller: { id: w.mia.id, lane: "others" }, asks: [{ seq: m, kind: "key", via: "agent" }] });
        await admitted(failed);
        await retryRun(t, w.owner.id, w.g, failed, config);
        const [retried] = await queuedOf(t, w.x.id, w.g);
        expect(retried!.retryOf).toBe(failed);
        await admitted(retried!.id);
        await t.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [retried!.id]);
        if (second) {
          const m2 = (await insertMessage(t, w.g, q, "text", { text: "再说" }, null)).seq;
          const other = await failedRun(t, w, { caller: { id: w.mia.id, lane: "others" }, asks: [{ seq: m2, kind: "key", via: "agent" }], ago: 10 });
          await admitted(other);
        }
        const r = await relay(t, w, q, null, [w.mia.id], config);
        const queued = await queuedOf(t, w.x.id, w.g);
        if (second) {
          expect(queued).toEqual([]);
          expect(r.out.notices.map((x) => (x.body as { event?: string }).event)).toEqual(["agent_budget_reached"]);
        } else {
          expect(queued).toMatchObject([{ asks: [k(r.seq, "key")] }]);
        }
      });
    }
  });
});

describe("the owner's interjection: a row against the cancelled ANSWER's errand turn, consumed by its exact replacement alone (review 1 #1, re-review #1)", () => {
  /**
   * A's errand E toward B's Agent Y, open, Y's answer of it queued; with `older`, an OLDER errand of Y's own toward A's X in the same
   * thread (one open errand per pair is a schema rule, so it is `done`), owing its late report behind Y's queued answer — the turn
   * `takeOwed` takes first.
   */
  async function errands(o: { older: boolean }) {
    const [a, b] = [await signUp(app, `Ia${++n}`), await signUp(app, `Ib${n}`)];
    const x = (await mustCreateAgent(app, a)).id as string;
    const y = (await mustCreateAgent(app, b)).id as string;
    const older = o.older ? await seedErrand(app, { a: b, b: a, state: "done", x: y, y: x }) : null;
    const e = await seedErrand(app, { a, b, state: "open", nextSide: "target", x, y });
    if (older) expect(older.s).toBe(e.s);
    await db.query("update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null where principal_id = any($1::uuid[])", [[x, y]]);
    const opening = await db.tx(async (t) => {
      await lockConversation(t, e.s!);
      return (await insertMessage(t, e.s!, x, "text", { text: "你好，我替主人来问问周末的安排。" }, `errand:${e.errand.id}:opening`)).seq;
    });
    await db.query("update errands set initiator_turns = 1, thread_seq = 1 where id = $1", [e.errand.id]);
    const due = await db.tx((t) => queueTurn(t, e.errand.id, "target", "answer"));
    if (due === "deferred" || due.errand.errandId !== e.errand.id) throw new Error("answer not queued");
    if (older) await setOwed(db, older.errand.id, "initiator", "late");
    return { a, b, e, older, s: e.s!, x, y, opening, due };
  }
  /** Run `runId`'s identity: caller and errand turn (what its rows must carry). */
  async function identity(t: Tx, runId: string): Promise<{ caller: Caller; errand: ErrandTuple | null }> {
    const r = (await t.query("select caller_id, lane, errand_id, errand_step, errand_report, errand_turn, errand_revision from agent_runs where id = $1", [runId])).rows[0]!;
    return {
      caller: { id: r.caller_id, lane: r.lane },
      errand: r.errand_id === null ? null : { id: r.errand_id, step: r.errand_step, report: r.errand_report, turn: r.errand_turn, revision: r.errand_revision },
    };
  }
  /**
   * S7's row on Y's answer to A's errand: Y answers someone else's errand, so its row is Y's standing (`key`) — never `owner_errand`
   * signed by B, who started nothing (item 2: an incoming errand never stamps the target owner's signature before that owner acts).
   */
  async function errandRow(t: Tx, runId: string, seq: number): Promise<void> {
    const id = await identity(t, runId);
    await writeAsks(t, runId, [{ seq, rev: null, kind: "key", authorisedBy: null, caller: id.caller, via: "agent", errand: id.errand }], "new");
  }

  // B's message in the open
  // thread is B's side's act (D10): it passes the turn to the other side — X's step is queued — and Y's cancelled answer is NOT queued again.
  // B's act stays written on the cancelled answer against its turn (the interjection's row); no other run of any step consumes it.
  it("one errand: Y's queued answer is cancelled and carries B's row against its turn; the turn passes to X (milestone 2) — no answer of Y's replaces it, and X's step consumes nothing of B's act", async () => {
    const { b, s, x, y, opening, due } = await errands({ older: false });
    const { seam } = fakeSeam();
    await withExt(async (t) => {
      await setStanding(t, y, standing(KEY));
      await errandRow(t, due.run.id, opening);
      const said = await send(t, b, s, "我来说两句", configWith(seam));
      const runs = await runsOf(t, y, s);
      expect(runs.find((r) => r.id === due.run.id)).toMatchObject({ status: "cancelled", error: "owner_spoke", asks: [k(opening, "key"), k(said.seq, "owner_interjection", b.id)] });
      expect(runs.filter((r) => r.status === "queued")).toEqual([]);
      const step = (await t.query<{ id: string }>("select id from agent_runs where agent_id = $1 and conversation_id = $2 and status = 'queued' and errand_step = 'step'", [x, s])).rows;
      expect(step).toHaveLength(1);
      expect(await consumeInterjection(t, step[0]!.id)).toBe(false);
      expect((await runsOf(t, x, s)).find((r) => r.id === step[0]!.id)!.asks).toEqual([]);
      expect(await leftOf(t, y)).toEqual([]);
    });
  });

  it("fix round 4, item A: an interjection authorises ONLY the rows it replaces — a replacement's row is accepted for a (seq, revision) pair the cancelled answer carried, never for a message written in between nor at another revision: refused by the writer AND by the table", async () => {
    const { b, s, x, y, opening, due } = await errands({ older: false });
    const { seam } = fakeSeam();
    await withExt(async (t) => {
      await setStanding(t, y, standing(KEY));
      await errandRow(t, due.run.id, opening);
      const said = await send(t, b, s, "我来说两句", configWith(seam));
      // An intervening message the cancelled answer never carried — B's own, so nothing but the pair rule can refuse it.
      const between = (await insertMessage(t, s, b.id, "text", { text: "顺便再问一句" }, null)).seq;
      const between2 = (await insertMessage(t, s, x, "text", { text: "我补充一下" }, null)).seq;
      // Another exact replacement of the same turn, with no rows yet (as S7's queue would make one), once the first has ended.
      await t.query("update agent_runs set status = 'done', finished_at = now() where agent_id = $1 and conversation_id = $2 and status = 'queued'", [y, s]);
      const fresh = (
        await t.query<{ id: string }>(
          `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, covers_seq, triggered_by, caller_id, lane, call_seqs,
                                   errand_id, errand_step, errand_report, errand_turn, errand_revision)
           select purpose, conversation_id, agent_id, owner_id, 'queued', $2, triggered_by, caller_id, lane, array[$2::bigint],
                  errand_id, errand_step, errand_report, errand_turn, errand_revision
             from agent_runs where id = $1 returning id`,
          [due.run.id, between2],
        )
      ).rows[0]!.id;
      const id = await identity(t, fresh);
      const copy = (seq: number, rev: number | null = null, via: "human" | "agent" = "agent"): Ask => ({ seq, rev, kind: "owner_interjection", authorisedBy: b.id, caller: id.caller, via, errand: id.errand });
      // The writer: the question and the act are the predecessor's; an intervening message (B's, X's) and another revision are not.
      expect(await writerRefuses(t, () => writeAsks(t, fresh, [copy(opening), copy(said.seq, null, "human"), copy(between, null, "human")], "replacement"))).toBe(true);
      expect(await writerRefuses(t, () => writeAsks(t, fresh, [copy(between2)], "replacement"))).toBe(true);
      expect(await writerRefuses(t, () => writeAsks(t, fresh, [copy(opening, 3)], "replacement"))).toBe(true);
      // The table, pair by pair, with no writer involved.
      const raw = (seq: number, rev: number | null) =>
        t.query(
          `insert into external_run_asks (run_id, conversation_id, seq, rev, kind, authorised_by, caller_id, lane, via, errand_id, errand_step, errand_report, errand_turn, errand_revision)
           select r.id, r.conversation_id, $2, $3, 'owner_interjection', $4, r.caller_id, r.lane, 'human', r.errand_id, r.errand_step, r.errand_report, r.errand_turn, r.errand_revision
             from agent_runs r where r.id = $1`,
          [fresh, seq, rev, b.id],
        );
      expect(await throws(t, () => raw(between, null))).toBe(true);
      expect(await throws(t, () => raw(between2, null))).toBe(true);
      expect(await throws(t, () => raw(opening, 3))).toBe(true);
      // The predecessor's own pairs: the table takes them (the refusals above are the pair rule's alone).
      await t.query("savepoint pairs");
      await raw(opening, null);
      await raw(said.seq, null);
      await t.query("rollback to savepoint pairs");
      // And the writer writes exactly the predecessor's rows.
      await writeAsks(t, fresh, [copy(opening), copy(said.seq, null, "human")], "replacement");
      expect((await runsOf(t, y, s)).find((r) => r.id === fresh)!.asks).toMatchObject([k(opening, "owner_interjection", b.id), k(said.seq, "owner_interjection", b.id)]);
    });
  });

  it("competing errands: B's words queue nothing of Y's in the cancelled answer's place — no OLDER errand's owed turn either; that one, taken later by the errands' own queue, consumes nothing, nor does Y's next answer of E (another turn): the act stays on the cancelled answer", async () => {
    const { b, e, older, s, x, y, opening, due } = await errands({ older: true });
    const { seam } = fakeSeam();
    await withExt(async (t) => {
      await setStanding(t, y, standing(KEY));
      await errandRow(t, due.run.id, opening);
      const said = await send(t, b, s, "我来说两句", configWith(seam));
      expect(await queuedOf(t, y, s)).toEqual([]);
      // The errands' own queue takes what Y owes there (the older errand's late report): it consumes nothing of B's act.
      const owed = await takeOwed(t, { agentId: y, conversationId: s });
      expect(owed).toMatchObject({ errand: { errandId: older!.errand.id } });
      expect(await consumeInterjection(t, owed!.run.id)).toBe(false);
      await t.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [owed!.run.id]);
      // Y's NEXT answer of E, once its turn comes again (after X's step; milestone 2's turn answers no call): B's message was counted on B's
      // side (D10), so it is another turn than the cancelled one — it consumes nothing of B's act either, and is asked nothing copied.
      await insertMessage(t, s, x, "text", { text: "我补充一下" }, null);
      await t.query("update errands set next_side = 'target' where id = $1", [e.errand.id]);
      const later = await queueTurn(t, e.errand.id, "target", "answer");
      if (later === "deferred") throw new Error("E's answer not queued");
      expect(await consumeInterjection(t, later.run.id)).toBe(false);
      expect((await runsOf(t, y, s)).find((r) => r.id === later.run.id)).toMatchObject({ calls: [], asks: [] });
      // B's act stays where it was written: on the cancelled answer, against its turn.
      expect((await runsOf(t, y, s)).find((r) => r.id === due.run.id)!.asks).toEqual([
        expect.objectContaining(k(opening, "key")),
        expect.objectContaining(k(said.seq, "owner_interjection", b.id)),
      ]);
    });
  });

  it("item 2: an incoming errand's answer never takes owner_errand signed by the target's owner (B started nothing), by the writer nor by the table; an interjection's row needs the cancelled answer it replaces — never on a queued answer, nor on an ordinary run with no step (the table's check)", async () => {
    const { a, b, s, x, y, opening, due } = await errands({ older: false });
    await withExt(async (t) => {
      const id = await identity(t, due.run.id);
      const stamped: Ask = { seq: opening, rev: null, kind: "owner_errand", authorisedBy: b.id, caller: id.caller, via: "agent", errand: id.errand };
      expect(await writerRefuses(t, () => writeAsks(t, due.run.id, [stamped], "new"))).toBe(true);
      const raw = (kind: string, run: string, by: string, step: string | null, caller: string, lane: string) =>
        t.query(
          `insert into external_run_asks (run_id, conversation_id, seq, kind, authorised_by, caller_id, lane, via, errand_id, errand_step, errand_turn, errand_revision)
           select $1, r.conversation_id, $2, $3, $4, $5, $6, 'agent', r.errand_id, $7, r.errand_turn, r.errand_revision from agent_runs r where r.id = $1`,
          [run, opening, kind, by, caller, lane, step],
        );
      expect(await throws(t, () => raw("owner_errand", due.run.id, b.id, "answer", id.caller.id!, id.caller.lane))).toBe(true);
      // The answer queued, never cancelled: no interjection's row, in any mode — and not in the table.
      const act: Ask = { ...stamped, kind: "owner_interjection", via: "human" };
      for (const mode of ["new", "replacement", "interjection"] as const) expect(await writerRefuses(t, () => writeAsks(t, due.run.id, [act], mode))).toBe(true);
      expect(await throws(t, () => raw("owner_interjection", due.run.id, b.id, "answer", id.caller.id!, id.caller.lane))).toBe(true);
      // A's own errand: X's opening run is A's act (owner_errand, signed by A) — written.
      const opened = (
        await t.query<{ id: string }>(
          `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, covers_seq, triggered_by, caller_id, lane, call_seqs, errand_id, errand_step)
           values ('reply', $1, $2, $3, 'queued', $4, 'human', $3, 'own', '{}', $5, 'opening') returning id`,
          [s, x, a.id, opening, id.errand!.id],
        )
      ).rows[0]!.id;
      await writeAsks(t, opened, [{ seq: opening, rev: null, kind: "owner_errand", authorisedBy: a.id, caller: { id: a.id, lane: "own" }, via: "agent", errand: { id: id.errand!.id, step: "opening", report: null, turn: null, revision: null } }], "new");
      // An ordinary run (no errand) its owner's message cancelled: everything the trigger asks of an interjection's own row holds (the
      // run cancelled `owner_spoke`, the message B's) — only the table's null-safe check refuses a row with no errand step.
      const bs = (await insertMessage(t, s, b.id, "text", { text: "停一下" }, null)).seq;
      const plain = (
        await t.query<{ id: string }>(
          `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, error, covers_seq, triggered_by, caller_id, lane, call_seqs)
           values ('reply', $1, $2, $3, 'cancelled', 'owner_spoke', $4, 'human', $3, 'own', array[$4::bigint]) returning id`,
          [s, y, b.id, bs],
        )
      ).rows[0]!.id;
      const rawPlain = (kind: string) =>
        t.query(
          "insert into external_run_asks (run_id, conversation_id, seq, kind, authorised_by, caller_id, lane, via) values ($1, $2, $3, $4, $5, $5, 'own', 'human')",
          [plain, s, bs, kind, b.id],
        );
      expect(await throws(t, () => rawPlain("owner_interjection"))).toBe(true);
      // The same row as the owner's message is the table's to take: the refusal above is the check's alone.
      await t.query("savepoint plain");
      await rawPlain("owner_message");
      await t.query("rollback to savepoint plain");
    });
  });

  it("re-review #7: a late report on a key, converted to a 留言 at its offer (the self-check now sees a subscription), keeps its errand turn — errand, step, turn — and its caller", async () => {
    const { b, older, s, y } = await errands({ older: true });
    const { seam } = fakeSeam();
    await withExt(async (t) => {
      await setStanding(t, y, standing(KEY));
      await send(t, b, s, "我来说两句", configWith(seam));
      // (Milestone 2: B's words queue nothing of Y's; the errands' own queue takes the late report Y owes.)
      await takeOwed(t, { agentId: y, conversationId: s });
      const [late] = await queuedOf(t, y, s);
      expect(late).toMatchObject({ errand: older!.errand.id });
      const id = await identity(t, late!.id);
      expect(id.errand).toMatchObject({ step: "report", report: "late" });
      const seq = (await t.query<{ s: number }>("select covers_seq::int as s from agent_runs where id = $1", [late!.id])).rows[0]!.s;
      // S7's row for it, by the key's standing (a late report owed to someone else's errand runs on the Agent's standing).
      await writeAsks(t, late!.id, [{ seq, rev: null, kind: "key", authorisedBy: null, caller: id.caller, via: "agent", errand: id.errand }], "new");
      const offer = await offerRun(t, late!.id, SEEN_SUBSCRIPTION, configWith(seam));
      expect([offer.offer, offer.cancelled?.run.id]).toEqual([null, late!.id]);
      expect(await leftOf(t, y)).toMatchObject([{ seqs: [seq], caller: id.caller.id, lane: id.caller.lane, errand: older!.errand.id, step: "report", turn: id.errand!.turn, converted: true }]);
    });
  });

  it("an errand STEP never takes an interjection's row: the writer refuses it, and so does the table itself", async () => {
    const { a, b, e, s, x, y, opening } = await errands({ older: false });
    await withExt(async (t) => {
      const step = (
        await t.query<{ id: string }>(
          `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, covers_seq, triggered_by, caller_id, lane, call_seqs, errand_id, errand_step, errand_turn)
           values ('reply', $1, $2, $3, 'cancelled', $4, 'agent', $5, 'own', array[$4::bigint], $6, 'step', 2) returning id`,
          [s, y, b.id, opening, a.id, e.errand.id],
        )
      ).rows[0]!.id;
      await t.query("update agent_runs set error = 'owner_spoke' where id = $1", [step]);
      const id = await identity(t, step);
      expect(() => interjectionAsk(b.id, { caller: id.caller, errand: id.errand! }, opening)).toThrow();
      const raw: Ask = { seq: opening, rev: null, kind: "owner_interjection", authorisedBy: b.id, caller: id.caller, via: "human", errand: id.errand };
      expect(await writerRefuses(t, () => writeAsks(t, step, [raw], "interjection"))).toBe(true);
      // A queued step of X's (a run that takes rows: mode `new`): the writer's row rule alone refuses the interjection's row.
      const queuedStep = (
        await t.query<{ id: string }>(
          `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, covers_seq, triggered_by, caller_id, lane, call_seqs, errand_id, errand_step, errand_turn)
           values ('reply', $1, $2, $3, 'queued', $4, 'agent', $3, 'own', array[$4::bigint], $5, 'step', 2) returning id`,
          [s, x, a.id, opening, e.errand.id],
        )
      ).rows[0]!.id;
      const own = await identity(t, queuedStep);
      expect(await writerRefuses(t, () => writeAsks(t, queuedStep, [{ ...raw, authorisedBy: a.id, caller: own.caller, errand: own.errand }], "new"))).toBe(true);
      expect(
        await throws(t, () =>
          t.query(
            `insert into external_run_asks (run_id, conversation_id, seq, kind, authorised_by, caller_id, lane, via, errand_id, errand_step, errand_turn)
             values ($1, $2, $3, 'owner_interjection', $4, $5, 'own', 'human', $6, 'step', 2)`,
            [step, s, opening, b.id, a.id, e.errand.id],
          ),
        ),
      ).toBe(true);
    });
  });
});

describe("the one writer and the table's own check (review 1 #4, re-review #4)", () => {
  it("a visitor as the signer of an owner's release, another caller, another conversation, another errand turn, a seq twice: refused by the writer AND by the table; rows are never changed nor deleted but with their run", async () => {
    const w = await world();
    await withExt(async (t) => {
      const a = (await insertMessage(t, w.g, w.mia.id, "text", { text: "一" }, null)).seq;
      const id = (
        await t.query<{ id: string }>(
          `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, covers_seq, triggered_by, caller_id, lane, call_seqs)
           values ('reply', $1, $2, $3, 'queued', $4, 'human', $5, 'others', array[$4::bigint]) returning id`,
          [w.g, w.x.id, w.owner.id, a, w.mia.id],
        )
      ).rows[0]!.id;
      await releasedFor(t, w, id, a, 3);
      const good: Ask = { seq: a, rev: 3, kind: "owner_release", authorisedBy: w.owner.id, caller: { id: w.mia.id, lane: "others" }, via: "human", errand: null };
      for (const bad of [
        { ...good, authorisedBy: w.mia.id },
        { ...good, caller: { id: w.ned.id, lane: "others" as const } },
        { ...good, kind: "key" as const },
        { ...good, errand: { id: "00000000-0000-4000-8000-0000000000ee", step: "answer" as const, report: null, turn: 1, revision: 1 } },
      ]) {
        expect(await writerRefuses(t, () => writeAsks(t, id, [bad], "new"))).toBe(true);
      }
      expect(await writerRefuses(t, () => writeAsks(t, id, [good, good], "new"))).toBe(true);
      // Item 2: an owner's message is a message the owner SENT — mia's message is none, whoever signs it.
      expect(await writerRefuses(t, () => writeAsks(t, id, [{ ...good, kind: "owner_message", rev: null }], "new"))).toBe(true);
      // Item 2: the owner is the Agent PRINCIPAL's — a run whose `owner_id` column a path filled in with mia makes mia no signer.
      const forged = (
        await t.query<{ id: string }>(
          `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, error, covers_seq, triggered_by, caller_id, lane, call_seqs)
           values ('reply', $1, $2, $3, 'failed', 'rate_limited', $4, 'human', $3, 'own', array[$4::bigint]) returning id`,
          [w.g, w.x.id, w.mia.id, a],
        )
      ).rows[0]!.id;
      expect(await writerRefuses(t, () => writeAsks(t, forged, [{ ...good, authorisedBy: w.mia.id, caller: { id: w.mia.id, lane: "own" } }], "new"))).toBe(true);
      expect(
        await throws(t, () =>
          t.query("insert into external_run_asks (run_id, conversation_id, seq, rev, kind, authorised_by, caller_id, lane, via) values ($1, $2, $3, 3, 'owner_release', $4, $4, 'own', 'human')", [
            forged,
            w.g,
            a,
            w.mia.id,
          ]),
        ),
      ).toBe(true);
      expect(
        await throws(t, () =>
          t.query("insert into external_run_asks (run_id, conversation_id, seq, kind, authorised_by, caller_id, lane, via) values ($1, $2, $3, 'owner_message', $4, $5, 'others', 'human')", [
            id,
            w.g,
            a,
            w.owner.id,
            w.mia.id,
          ]),
        ),
      ).toBe(true);
      await t.query("delete from agent_runs where id = $1", [forged]);
      const raw = (by: string, conv: string, caller: string) =>
        t.query(
          "insert into external_run_asks (run_id, conversation_id, seq, rev, kind, authorised_by, caller_id, lane, via) values ($1, $2, $3, 3, 'owner_release', $4, $5, 'others', 'human')",
          [id, conv, a, by, caller],
        );
      expect(await throws(t, () => raw(w.mia.id, w.g, w.mia.id))).toBe(true);
      expect(await throws(t, () => raw(w.owner.id, w.x.conversationId, w.mia.id))).toBe(true);
      expect(await throws(t, () => raw(w.owner.id, w.g, w.ned.id))).toBe(true);
      await writeAsks(t, id, [good], "new");
      expect(await runsOf(t, w.x.id, w.g)).toMatchObject([{ asks: [k(a, "owner_release", w.owner.id, 3)] }]);
      // Written once: a second "new" write is refused; rows are never changed; never deleted but with their run.
      expect(await writerRefuses(t, () => writeAsks(t, id, [{ ...good, seq: a + 1000 }], "new"))).toBe(true);
      expect(await throws(t, () => t.query("update external_run_asks set kind = 'owner_message' where run_id = $1", [id]))).toBe(true);
      expect(await throws(t, () => t.query("delete from external_run_asks where run_id = $1", [id]))).toBe(true);
      await t.query("delete from agent_runs where id = $1", [id]);
      expect((await t.query("select 1 from external_run_asks where run_id = $1", [id])).rowCount).toBe(0);
    });
  });
});

describe("what members are told (§2.5): an external Agent is replying only once its run is running", () => {
  it("a queued external run shows nothing to mia; claimed (running), replying", async () => {
    const w = await world();
    const { seam } = fakeSeam();
    await withExt(async (t) => {
      await setStanding(t, w.x.id, standing(KEY));
      await send(t, w.mia, w.g, `${w.at} 在吗`, configWith(seam));
      expect(await groupRuns(t, w.mia.id, w.g, configWith(seam))).toEqual([]);
      await t.query("update agent_runs set status = 'running', started_at = now() where agent_id = $1 and status = 'queued'", [w.x.id]);
      expect(await groupRuns(t, w.mia.id, w.g, configWith(seam))).toEqual([{ agentId: w.x.id, state: "replying" }]);
    });
  });
});

describe("explicit exclusions: no automatic retry, no told whisper, for an external Agent", () => {
  it("scheduleAutoRetry tries an in-site Agent's transient failure again but never an external one's, even with a model; tellFromWhisper refuses it 400", async () => {
    const w = await world();
    const z = (await mustCreateAgent(app, w.owner, { handle: `exz${w.tag}`, name: "小Z", model: { source: "site", id: "fast" } })) as { id: string };
    expect((await api(app, w.owner, "POST", `/api/conversations/${w.g}/members`, { principalId: z.id })).status).toBe(201);
    const { seam } = fakeSeam();
    await withExt(async (t) => {
      const config = configWith(seam, { agents: { ...app.deps.config.agents, autoRetryDelaysMs: [1000] } });
      const seq = (await insertMessage(t, w.g, w.mia.id, "text", { text: "在吗" }, null)).seq;
      const run = (
        await t.query<{ id: string }>(
          `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, error, covers_seq, finished_at, triggered_by, caller_id, lane, call_seqs)
           values ('reply', $1, $2, $3, 'failed', 'upstream', $4, now(), 'human', $5, 'others', array[$4::bigint]) returning id`,
          [w.g, z.id, w.owner.id, seq, w.mia.id],
        )
      ).rows[0]!.id;
      await t.query("savepoint auto");
      expect(await scheduleAutoRetry(t, run, await lockAgent(t, z.id, w.g), w.g, new Date(), config)).not.toBeNull();
      await t.query("rollback to savepoint auto");
      await setStanding(t, z.id, standing(KEY));
      expect(await scheduleAutoRetry(t, run, await lockAgent(t, z.id, w.g), w.g, new Date(), config)).toBeNull();
      expect(
        await refusal(t, () => tellFromWhisper(t, { id: "00000000-0000-4000-8000-000000000001", conversationId: w.g, ownerId: w.owner.id, agentId: z.id, body: { detail: { hits: [{}] } } }, config)),
      ).toEqual([400, "invalid_request"]);
    });
  });
});

describe("an in-site Agent with the external seam installed is unchanged", () => {
  it("a member's call on an in-site Agent runs and folds as ever: no rows, nothing kept", async () => {
    const w = await world();
    const z = (await mustCreateAgent(app, w.owner, { handle: `exz${w.tag}`, name: "小Z", model: { source: "site", id: "fast" } })) as { id: string };
    expect((await api(app, w.owner, "POST", `/api/conversations/${w.g}/members`, { principalId: z.id })).status).toBe(201);
    const { seam } = fakeSeam();
    await withExt(async (t) => {
      await setStanding(t, w.x.id, standing());
      const at = `@exz${w.tag}`;
      const a = await send(t, w.mia, w.g, `${at} 第一句`, configWith(seam));
      const b = await send(t, w.mia, w.g, `${at} 第二句`, configWith(seam));
      expect(await runsOf(t, z.id, w.g)).toMatchObject([{ status: "queued", lane: "others", caller: w.mia.id, calls: [a.seq, b.seq], asks: [] }]);
      expect(await leftOf(t, w.x.id)).toEqual([]);
      await t.query("update agent_runs set status = 'running' where agent_id = $1 and status = 'queued'", [z.id]);
      expect(await groupRuns(t, w.mia.id, w.g, configWith(seam))).toEqual([{ agentId: z.id, state: "replying" }]);
    });
  });

  it("the ORDERED statements of an in-site Agent's calls — own conversation, social, group mention, relay — and of its social 重试 are those without the seam, text for text (fix round 4, item C: the relay's target query unchanged; the social 重试 one statement, no lock, its 404)", async () => {
    /** Every statement `fn` sends on `t`, in order, whitespace folded. */
    const recorded = async (t: Tx, fn: () => Promise<unknown>): Promise<string[]> => {
      const texts: string[] = [];
      const original = t.query.bind(t);
      (t as { query: unknown }).query = (...args: unknown[]) => {
        const q = args[0] as string | { text?: string };
        texts.push((typeof q === "string" ? q : (q.text ?? "")).replace(/\s+/g, " ").trim());
        return (original as (...a: unknown[]) => unknown)(...args);
      };
      try {
        await fn().catch(() => {});
      } finally {
        (t as { query: unknown }).query = original;
      }
      return texts;
    };
    type Seen = { own: string[]; social: string[]; mention: string[]; relay: string[]; retry: string[]; retried: [number, string] | null };
    // Item 3: with the seam INSTALLED, the standing table NON-EMPTY (the world's X is an external Agent, unrelated to Z) and S4's 留言
    // read ENABLED (`appendsLastMinute` a real count).
    const run = async (seam: ExternalSeam | undefined): Promise<Seen> => {
      const w = await world();
      const z = (await mustCreateAgent(app, w.owner, { handle: `exz${w.tag}`, name: "小Z", model: { source: "site", id: "fast" } })) as { id: string; conversationId: string };
      expect((await api(app, w.owner, "POST", `/api/conversations/${w.g}/members`, { principalId: z.id })).status).toBe(201);
      const q = await relayer(w, w.mia, "exq");
      const visitor = await signUp(app, `exsv${w.tag}`);
      const s = await seedSocial(app, { owner: w.owner, agentId: z.id, visitor });
      let out: Seen = { own: [], social: [], mention: [], relay: [], retry: [], retried: null };
      await withExt(async (t) => {
        await setStanding(t, w.x.id, standing(KEY));
        const config = configWith(seam);
        const own = await recorded(t, () => send(t, w.owner, z.conversationId, "你好", config));
        const social = await recorded(t, () => send(t, visitor, s.conversationId, "你好", config));
        const socialRun = (await runsOf(t, z.id, s.conversationId))[0]!.id;
        await fail(t, socialRun);
        const retry = await recorded(t, () => retryRun(t, w.owner.id, s.conversationId, socialRun, config));
        const retried = await refusal(t, () => retryRun(t, w.owner.id, s.conversationId, socialRun, config));
        const mention = await recorded(t, () => send(t, w.mia, w.g, `@exz${w.tag} 你好`, config));
        await t.query("update agent_runs set status = 'done', finished_at = now() where agent_id = $1 and conversation_id = $2", [z.id, w.g]);
        const text = `@exz${w.tag} 接着说`;
        const msg = await insertMessage(t, w.g, q, "text", { text }, null, await mentionsAtSend(t, { id: w.g, type: "group" }, text));
        const poster = await lockAgent(t, q, w.g);
        const relay = await recorded(t, () => triggerFromAgent(t, w.g, msg, poster, null, config, [w.mia.id]));
        out = { own, social, mention, relay, retry, retried };
      });
      return out;
    };
    const without = await run(undefined);
    const seen = await run(fakeSeam().seam);
    // S4R fix round 1 R4: the ONE difference the seam makes is the standing column of the locked Agent query (`lockAgent`, S1's
    // expression), never another statement; folded out, the statements are those without the seam, text for text.
    const column = ", (select es.standing from ext_standing es where es.agent_id = p.id) as external";
    const lockedOnly = (xs: string[]) => xs.filter((x) => x.includes(column)).every((x) => x.endsWith("for no key update of a"));
    expect([seen.own, seen.social, seen.mention, seen.relay, seen.retry].every(lockedOnly)).toBe(true);
    const fold = (xs: string[]) => xs.map((x) => x.replace(column, ""));
    const withSeam: Seen = { ...seen, own: fold(seen.own), social: fold(seen.social), mention: fold(seen.mention), relay: fold(seen.relay), retry: fold(seen.retry) };
    expect(withSeam.own).toEqual(without.own);
    // The visitor's call and the member's mention: no 留言-count read for an in-site Agent.
    expect(withSeam.social).toEqual(without.social);
    expect(withSeam.mention).toEqual(without.mention);
    expect([...withSeam.social, ...withSeam.mention, ...withSeam.relay].some((x) => x.includes("ext_waiting"))).toBe(false);
    // Fix round 4, item C: the relay's statements are those without the seam, TEXT for text — its target query unchanged.
    expect(withSeam.relay).toEqual(without.relay);
    expect(withSeam.relay.some((x) => x.includes("ext_standing"))).toBe(false);
    // The in-site social 重试: the same 404 as ever, and EXACTLY the statements without the seam — the place's one read, nothing after.
    expect([without.retried, withSeam.retried]).toEqual([
      [404, "not_found"],
      [404, "not_found"],
    ]);
    expect(withSeam.retry).toEqual(without.retry);
    expect(withSeam.retry).toHaveLength(1);
    expect(withSeam.retry.some((x) => /for update|for share/.test(x))).toBe(false);
  });
});
