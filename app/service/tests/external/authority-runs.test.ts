import { describe, expect, it, vi } from "vitest";
import {
  recordAuthority,
  recordedAsk,
  releasePart,
  schedulePart,
  standingPart,
  type ExternalSeam,
  type ExternalStanding,
  type WaitingNotice,
  type WaitingResult,
} from "../../src/agents/external/authority.ts";
import { mentionsAtSend } from "../../src/agents/mentions.ts";
import {
  actOnTriggered,
  authoriseReplacement,
  groupRuns,
  maybeTrigger,
  retryRun,
  revalidateOffer,
  scheduleAutoRetry,
  takeDeferred,
  tellFromWhisper,
  triggerFromAgent,
  type RunLimits,
  type Triggered,
} from "../../src/agents/runs.ts";
import { lockAgent } from "../../src/agents/store.ts";
import type { Config } from "../../src/config.ts";
import { lockConversation } from "../../src/conversations/store.ts";
import type { Tx } from "../../src/db.ts";
import { AppError } from "../../src/errors.ts";
import { queueTurn } from "../../src/errands/store.ts";
import { insertMessage } from "../../src/messages/model.ts";
import { sendMessage } from "../../src/messages/send.ts";
import { api, group, signUp, type Actor } from "../helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { seedErrand } from "../helpers/errands.ts";
import { useApp } from "../helpers/harness.ts";
import { grant } from "../helpers/metering.ts";
import { scriptedGateway } from "../helpers/models.ts";
import { seedSocial } from "../helpers/social.ts";
import { hermetic } from "../errands-b-config.ts";

/**
 * External Agents, task S3 (design 2026-12-01 revision 4, §2.3–§2.7; ruling C; fix round 1), through runs.ts itself, asserting OUTCOMES —
 * the run rows with their recorded authority and frozen ask, the 留言 rows, the refusal rows, or no row. S1's migration is not in this lane:
 * each test runs in ONE transaction that adds S1's `agent_runs` columns (`if not exists`: whatever migration of another feature is under
 * this branch) and two temporary tables standing in for S1's standings and S4's 留言, and is rolled back at the end.
 *
 * Where the standing comes from: S1's `lockAgent` selects it with the row it locks (`AgentRow.external`), and runs.ts's own statements
 * splice `ExternalSeam.standingSql`. The first is stood in for by a mock of `lockAgent` that attaches the standing from `h.standings` with
 * NO statement (so the statement-order test below sees exactly runs.ts's statements); the second by a SQL expression over the temporary
 * `ext_standing`. `setStanding` keeps the two the same.
 */

const h = vi.hoisted(() => ({ standings: new Map<string, unknown>(), on: false }));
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

/** S1's `agent_runs` columns (§2.1 and the two of fix round 1), its `source` admitting `external`, and the two stand-in tables. */
const S1_DDL = `
  alter table agent_runs add column if not exists producer text not null default 'site', add column if not exists authority text,
    add column if not exists authorised_by uuid, add column if not exists authorised_seqs bigint[], add column if not exists authorised_revs int[],
    add column if not exists release_id uuid, add column if not exists billing text, add column if not exists offered_at timestamptz,
    add column if not exists standing_seqs bigint[], add column if not exists interjected_seq bigint;
  alter table agent_runs drop constraint if exists agent_runs_source_check, drop constraint if exists agent_runs_model_with_source;
  create temp table ext_standing (agent_id uuid primary key, standing jsonb not null) on commit drop;
  create temp table ext_waiting (id uuid primary key default gen_random_uuid(), agent_id uuid not null, conversation_id uuid not null, seqs bigint[] not null,
    caller_id uuid, lane text not null, triggered_by text not null, errand_id uuid, created_at timestamptz not null default now()) on commit drop;`;

class Rollback extends Error {}
/** `fn` in one transaction with S1's columns, rolled back after (an assertion that fails inside rolls it back too). */
async function withS1(fn: (t: Tx) => Promise<void>): Promise<void> {
  h.on = true;
  h.standings.clear();
  try {
    await db.tx(async (t) => {
      await t.query(S1_DDL);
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
        "insert into ext_waiting (agent_id, conversation_id, seqs, caller_id, lane, triggered_by, errand_id) values ($1, $2, $3::bigint[], $4, $5, $6, $7) returning id",
        [c.agent.id, c.conversationId, [...c.seqs], c.caller.id, c.caller.lane, c.triggeredBy, c.errand?.id ?? null],
      );
      return { outcome: "kept", notice: { ownerId: c.agent.ownerId, agentId: c.agent.id, itemId: rows[0]!.id } };
    },
    appendsLastMinute: async (t, callerId) =>
      o.appendsSql === false ? 0 : (await t.query<{ n: number }>("select count(*)::int as n from ext_waiting where caller_id = $1", [callerId])).rows[0]!.n,
    pushAfterCommit: (notices) => void pushed.push(...notices),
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

interface RunRow {
  id: string;
  status: string;
  error: string | null;
  lane: string;
  caller: string | null;
  covers: number;
  calls: number[] | null;
  producer: string;
  authority: string | null;
  by: string | null;
  seqs: number[] | null;
  revs: Array<number | null> | null;
  standing: number[] | null;
  release: string | null;
  errand: string | null;
}
const runsOf = async (t: Tx, agentId: string, conv: string): Promise<RunRow[]> =>
  (
    await t.query<RunRow>(
      `select id, status, error, lane, caller_id as caller, covers_seq::int as covers, call_seqs::int[] as calls, producer, authority, authorised_by as by,
              authorised_seqs::int[] as seqs, authorised_revs as revs, standing_seqs::int[] as standing, release_id as release, errand_id as errand
         from agent_runs where agent_id = $1 and conversation_id = $2 and purpose = 'reply' order by created_at, covers_seq, id`,
      [agentId, conv],
    )
  ).rows;
const waitingOf = async (t: Tx, agentId: string, conv: string) =>
  (await t.query<{ seq: number; caller: string | null }>("select message_seq::int as seq, caller_id as caller from deferred_calls where agent_id = $1 and conversation_id = $2 order by message_seq", [agentId, conv])).rows;
/** S4's 留言 rows (the stand-in), oldest first. */
const leftOf = async (t: Tx, agentId: string) =>
  (
    await t.query<{ conv: string; seqs: number[]; caller: string | null; lane: string; by: string; errand: string | null }>(
      "select conversation_id as conv, seqs::int[] as seqs, caller_id as caller, lane, triggered_by as by, errand_id as errand from ext_waiting where agent_id = $1 order by created_at, seqs",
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
async function relay(t: Tx, w: World, posterId: string, postedBy: { id: string; lane: "own" | "others" } | null, askers: string[], config: RunLimits & Config) {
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

/** A failed external run of X in the group, written as it was recorded: `calls` its call_seqs, `ask` its frozen ask (null: none). */
async function failedRun(
  t: Tx,
  w: World,
  o: { caller: string; lane: "own" | "others"; calls: number[]; ask: { authority: string; seqs: number[]; by: string | null; standing?: number[] } | null; by?: "human" | "agent"; ago?: number },
): Promise<string> {
  return (
    await t.query<{ id: string }>(
      `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, error, covers_seq, finished_at, triggered_by, caller_id, lane, asker_ids, call_seqs,
                               created_at, producer, authority, authorised_by, authorised_seqs, standing_seqs)
       values ('reply', $1, $2, $3, 'failed', 'agent_lost', $4, now(), $10, $5, $6, array[$5::uuid], $7::bigint[], now() - make_interval(secs => $13), 'external', $8, $11, $9::bigint[], $12::bigint[])
       returning id`,
      [w.g, w.x.id, w.owner.id, Math.max(...o.calls), o.caller, o.lane, o.calls, o.ask?.authority ?? null, o.ask?.seqs ?? null, o.by ?? "human", o.ask?.by ?? null, o.ask?.standing ?? null, o.ago ?? 60],
    )
  ).rows[0]!.id;
}

/**
 * X's done chain in the group (lane others, mia's), persisted `billing`, and its retries (`retries`, each `retry_of` the original as
 * `scheduleAutoRetry` makes them), covering a message of `posterId`'s after mia's latest (`after`).
 */
async function chain(t: Tx, w: World, posterId: string, after: number, billing: string, retries = 0): Promise<void> {
  const seq = (await insertMessage(t, w.g, posterId, "text", { text: "接着说" }, null)).seq;
  expect(seq).toBeGreaterThan(after);
  let first: string | null = null;
  for (let i = 0; i <= retries; i++) {
    const id: string = (
      await t.query<{ id: string }>(
        `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, covers_seq, finished_at, triggered_by, caller_id, lane, call_seqs,
                                 source, producer, authority, billing, admitted_at, retry_of)
         values ('reply', $1, $2, $3, 'done', $4, now(), 'agent', $5, 'others', array[$4::bigint], 'external', 'external', 'key_standing', $6, now(), $7) returning id`,
        [w.g, w.x.id, w.owner.id, seq, w.mia.id, billing, first],
      )
    ).rows[0]!.id;
    first ??= id;
  }
}

describe("the Agent's own conversation: every reply is the owner's act", () => {
  it("the owner's message queues a run by owner_message, its producer external, asked that message; the next one folds and is asked too", async () => {
    const w = await world();
    const { seam } = fakeSeam();
    await withS1(async (t) => {
      await setStanding(t, w.x.id, standing());
      const first = await send(t, w.owner, w.x.conversationId, "帮我看看这个", configWith(seam));
      expect(first.triggered.runs).toHaveLength(1);
      const second = await send(t, w.owner, w.x.conversationId, "还有这个", configWith(seam));
      expect(await runsOf(t, w.x.id, w.x.conversationId)).toMatchObject([
        { status: "queued", lane: "own", caller: w.owner.id, producer: "external", authority: "owner_message", by: w.owner.id, calls: [first.seq, second.seq], seqs: [first.seq, second.seq], standing: null },
      ]);
    });
  });

  it("the owner's message over the owner's minute is recorded rate_limited WITH its act (never the site's producer), and its 重试 asks exactly it", async () => {
    const w = await world();
    const { seam } = fakeSeam();
    await withS1(async (t) => {
      await setStanding(t, w.x.id, standing());
      const said = await send(t, w.owner, w.x.conversationId, "在吗", configWith(seam, { agentRunsPerMinute: 0 }));
      const [failed] = await runsOf(t, w.x.id, w.x.conversationId);
      expect(failed).toMatchObject({ status: "failed", error: "rate_limited", producer: "external", authority: "owner_message", by: w.owner.id, seqs: [said.seq] });
      await retryRun(t, w.owner.id, w.x.conversationId, failed!.id, configWith(seam));
      expect((await runsOf(t, w.x.id, w.x.conversationId)).find((r) => r.status === "queued")).toMatchObject({ status: "queued", lane: "own", authority: "owner_retry", by: w.owner.id, calls: [said.seq], seqs: [said.seq] });
    });
  });

  it("an external Agent that is not bound (未连接) is called by nothing, as an in-site Agent without a model: no run, no 留言", async () => {
    const w = await world();
    const { seam } = fakeSeam();
    await withS1(async (t) => {
      await setStanding(t, w.x.id, standing({ ...KEY, bound: false }));
      expect((await send(t, w.owner, w.x.conversationId, "在吗", configWith(seam))).triggered.runs).toEqual([]);
      await send(t, w.mia, w.g, `${w.at} 在吗`, configWith(seam));
      await send(t, w.owner, w.g, `${w.at} 在吗`, configWith(seam));
      expect([await runsOf(t, w.x.id, w.x.conversationId), await runsOf(t, w.x.id, w.g), await leftOf(t, w.x.id)]).toEqual([[], [], []]);
    });
  });
});

describe("a group: others' calls on a subscription are 留言; on a key or hosted they run by the standing", () => {
  it("subscription: a member's call is a 留言 row (its caller, its seq, no errand), its notice pushed after commit — no run, no waiting call; the owner's own mention runs by owner_message", async () => {
    const w = await world();
    const { seam, pushed } = fakeSeam();
    await withS1(async (t) => {
      await setStanding(t, w.x.id, standing());
      const mias = await send(t, w.mia, w.g, `${w.at} 帮我查一下`, configWith(seam));
      expect(mias.triggered.runs).toEqual([]);
      expect(await leftOf(t, w.x.id)).toEqual([{ conv: w.g, seqs: [mias.seq], caller: w.mia.id, lane: "others", by: "human", errand: null }]);
      actOnTriggered(mias.triggered, { announce: () => {}, log: { info: () => {} }, interrupt: () => {}, tell: () => {}, pushAfterCommit: seam.pushAfterCommit });
      expect(pushed).toEqual([expect.objectContaining({ ownerId: w.owner.id, agentId: w.x.id })]);
      const owners = await send(t, w.owner, w.g, `${w.at} 你看看`, configWith(seam));
      expect(await runsOf(t, w.x.id, w.g)).toMatchObject([{ status: "queued", lane: "own", authority: "owner_message", by: w.owner.id, seqs: [owners.seq] }]);
      expect(await waitingOf(t, w.x.id, w.g)).toEqual([]);
    });
  });

  it("the caller's minute counts 留言 (§2.6): over it a member's next call is a refusal row too_often, not a second 留言", async () => {
    const w = await world();
    const { seam } = fakeSeam();
    await withS1(async (t) => {
      await setStanding(t, w.x.id, standing());
      const config = configWith(seam, { agentCallerRunsPerMinute: 1 });
      const first = await send(t, w.mia, w.g, `${w.at} 第一句`, config);
      const second = await send(t, w.mia, w.g, `${w.at} 第二句`, config);
      expect((await leftOf(t, w.x.id)).map((r) => r.seqs)).toEqual([[first.seq]]);
      expect(await refusalsOf(t, w.x.id)).toEqual([{ seq: second.seq, sender: w.mia.id, reason: "too_often" }]);
      expect(second.triggered.callerLimited).toEqual([{ callerId: w.mia.id, agentId: w.x.id, conversationId: w.g }]);
    });
  });

  it("the owner's own Agent relaying for the owner is held to the OWNER's minute as any 留言 is (same-owner relays included)", async () => {
    const w = await world();
    const p = await relayer(w, w.owner, "exp");
    const { seam } = fakeSeam();
    await withS1(async (t) => {
      await setStanding(t, w.x.id, standing());
      const config = configWith(seam, { agentCallerRunsPerMinute: 1 });
      const a = await relay(t, w, p, { id: w.owner.id, lane: "own" }, [w.owner.id], config);
      const b = await relay(t, w, p, { id: w.owner.id, lane: "own" }, [w.owner.id], config);
      expect((await leftOf(t, w.x.id)).map((r) => [r.seqs, r.caller, r.lane, r.by])).toEqual([[[a.seq], w.owner.id, "own", "agent"]]);
      expect(await refusalsOf(t, w.x.id)).toEqual([{ seq: b.seq, sender: w.owner.id, reason: "too_often" }]);
    });
  });

  it("a spent chain budget does not drop a subscription relay before it is classified: it is a 留言 (it spends nothing)", async () => {
    const w = await world();
    const q = await relayer(w, w.mia, "exq");
    await db.query("update agents set chain_budget_micro = 1000000 where principal_id = $1", [w.x.id]);
    const { seam } = fakeSeam();
    await withS1(async (t) => {
      await setStanding(t, w.x.id, standing());
      const human = (await send(t, w.mia, w.g, "大家好", configWith(seam))).seq;
      // A chain of X's on a key earlier (6 points): its budget of 1 point is spent — a relay that would RUN finds it so.
      await chain(t, w, q, human, "key");
      const r = await relay(t, w, q, null, [w.mia.id], configWith(seam));
      expect((await leftOf(t, w.x.id)).map((x) => [x.seqs, x.caller, x.lane, x.by])).toEqual([[[r.seq], w.mia.id, "others", "agent"]]);
      expect(r.out.notices).toEqual([]);
      expect((await runsOf(t, w.x.id, w.g)).filter((x) => x.status === "queued")).toEqual([]);
    });
  });

  it("S4's bound (200 open items): a 留言 not kept is a refusal row too_often, the sender told as for a call over the waiting bound", async () => {
    const w = await world();
    const { seam } = fakeSeam({ full: true });
    await withS1(async (t) => {
      await setStanding(t, w.x.id, standing());
      const sent = await send(t, w.mia, w.g, `${w.at} 在吗`, configWith(seam));
      expect(sent.triggered.refused).toEqual([{ conversationId: w.g, seq: sent.seq, senderId: w.mia.id }]);
      expect(await refusalsOf(t, w.x.id)).toEqual([{ seq: sent.seq, sender: w.mia.id, reason: "too_often" }]);
      expect(await runsOf(t, w.x.id, w.g)).toEqual([]);
    });
  });

  it("key, seen key: a member's call runs by key_standing — lane others, mia its caller, nobody's act — and mia's next call folds into it, asked too", async () => {
    const w = await world();
    const { seam } = fakeSeam();
    await withS1(async (t) => {
      await setStanding(t, w.x.id, standing(KEY));
      const a = await send(t, w.mia, w.g, `${w.at} 第一句`, configWith(seam));
      const b = await send(t, w.mia, w.g, `${w.at} 第二句`, configWith(seam));
      expect(await runsOf(t, w.x.id, w.g)).toMatchObject([{ status: "queued", lane: "others", caller: w.mia.id, producer: "external", authority: "key_standing", by: null, calls: [a.seq, b.seq], seqs: [a.seq, b.seq] }]);
      expect(await leftOf(t, w.x.id)).toEqual([]);
    });
  });

  it("a key not yet seen by the self-check, and a key in the 仅主人 form, keep a member's call as a 留言 row", async () => {
    for (const s of [standing({ billing: "key", billingSeen: "unknown" }), standing({ ...KEY, form: "owner_only" })]) {
      const w = await world();
      const { seam } = fakeSeam();
      await withS1(async (t) => {
        await setStanding(t, w.x.id, s);
        const sent = await send(t, w.mia, w.g, `${w.at} 在吗`, configWith(seam));
        expect([await runsOf(t, w.x.id, w.g), (await leftOf(t, w.x.id)).map((r) => r.seqs)]).toEqual([[], [[sent.seq]]]);
      });
    }
  });

  it("hosted: a member's call runs by hosted_standing", async () => {
    const w = await world();
    const { seam } = fakeSeam();
    await withS1(async (t) => {
      await setStanding(t, w.x.id, standing({ hosted: true, billing: "vendor", billingSeen: "unknown" }));
      const a = await send(t, w.mia, w.g, `${w.at} 在吗`, configWith(seam));
      expect(await runsOf(t, w.x.id, w.g)).toMatchObject([{ lane: "others", caller: w.mia.id, authority: "hosted_standing", by: null, seqs: [a.seq] }]);
    });
  });
});

describe("the fold rule (§2.3 Folding): standings are never blurred", () => {
  it("subscription: the owner's queued run takes the owner's next message only; the owner's own Agent relaying for the owner is a 留言 row, never folded", async () => {
    const w = await world();
    const p = await relayer(w, w.owner, "exp");
    const { seam } = fakeSeam();
    await withS1(async (t) => {
      await setStanding(t, w.x.id, standing());
      const config = configWith(seam);
      const first = await send(t, w.owner, w.g, `${w.at} 先看这个`, config);
      const r = await relay(t, w, p, { id: w.owner.id, lane: "own" }, [w.owner.id], config);
      const second = await send(t, w.owner, w.g, `${w.at} 再看这个`, config);
      expect(await runsOf(t, w.x.id, w.g)).toMatchObject([{ authority: "owner_message", calls: [first.seq, second.seq], seqs: [first.seq, second.seq], standing: null }]);
      expect((await leftOf(t, w.x.id)).map((x) => [x.seqs, x.caller, x.lane, x.by])).toEqual([[[r.seq], w.owner.id, "own", "agent"]]);
      expect(await waitingOf(t, w.x.id, w.g)).toEqual([]);
    });
  });

  it("key: the owner's relay folds into the owner's run as RESTING ON THE KEY (standing_seqs), not as the owner's act; billing switching to a subscription before the offer makes it a 留言 row — never an owner-authorised relay", async () => {
    const w = await world();
    const p = await relayer(w, w.owner, "exp");
    const { seam } = fakeSeam();
    await withS1(async (t) => {
      await setStanding(t, w.x.id, standing(KEY));
      const config = configWith(seam);
      const first = await send(t, w.owner, w.g, `${w.at} 先看这个`, config);
      const r = await relay(t, w, p, { id: w.owner.id, lane: "own" }, [w.owner.id], config);
      const [run] = await runsOf(t, w.x.id, w.g);
      expect(run).toMatchObject({ authority: "owner_message", calls: [first.seq, r.seq], seqs: [first.seq], standing: [r.seq] });
      // The self-check now sees a subscription; S2 checks before it offers.
      await setStanding(t, w.x.id, standing({ billing: "key", billingSeen: "subscription" }));
      const check = await revalidateOffer(t, run!.id, standing({ billing: "key", billingSeen: "subscription" }), config);
      expect(check.offer).toBe(true);
      expect(await runsOf(t, w.x.id, w.g)).toMatchObject([{ status: "queued", authority: "owner_message", calls: [first.seq], seqs: [first.seq], standing: null, covers: r.seq }]);
      expect((await leftOf(t, w.x.id)).map((x) => [x.seqs, x.caller, x.lane, x.by])).toEqual([[[r.seq], w.owner.id, "own", "agent"]]);
      expect(check.told.waiting).toHaveLength(1);
    });
  });

  it("a standing's run its standing no longer covers at the offer is cancelled and its calls become one 留言 row of its caller", async () => {
    const w = await world();
    const { seam } = fakeSeam();
    await withS1(async (t) => {
      await setStanding(t, w.x.id, standing(KEY));
      const a = await send(t, w.mia, w.g, `${w.at} 第一句`, configWith(seam));
      const [run] = await runsOf(t, w.x.id, w.g);
      const check = await revalidateOffer(t, run!.id, standing({ ...KEY, form: "owner_only" }), configWith(seam));
      expect(check.offer).toBe(false);
      expect(await runsOf(t, w.x.id, w.g)).toMatchObject([{ status: "cancelled", authority: "key_standing" }]);
      expect((await leftOf(t, w.x.id)).map((x) => [x.seqs, x.caller, x.lane])).toEqual([[[a.seq], w.mia.id, "others"]]);
      // Still covered: offered as it is.
      const b = await send(t, w.ned, w.g, `${w.at} 我也问`, configWith(seam));
      const nedRun = (await runsOf(t, w.x.id, w.g)).find((x) => x.caller === w.ned.id)!;
      expect(nedRun.seqs).toEqual([b.seq]);
      expect((await revalidateOffer(t, nedRun.id, standing(KEY), configWith(seam))).offer).toBe(true);
    });
  });

  it("an offered run stays active but takes no more: mia's next call waits (deferred_calls), the run's ask unchanged", async () => {
    const w = await world();
    const { seam } = fakeSeam();
    await withS1(async (t) => {
      await setStanding(t, w.x.id, standing(KEY));
      const a = await send(t, w.mia, w.g, `${w.at} 第一句`, configWith(seam));
      await t.query("update agent_runs set offered_at = now() where agent_id = $1 and status = 'queued'", [w.x.id]);
      const b = await send(t, w.mia, w.g, `${w.at} 第二句`, configWith(seam));
      expect(await runsOf(t, w.x.id, w.g)).toMatchObject([{ status: "queued", calls: [a.seq], seqs: [a.seq] }]);
      expect(await waitingOf(t, w.x.id, w.g)).toEqual([{ seq: b.seq, caller: w.mia.id }]);
    });
  });
});

describe("the calls that waited are decided again when they are taken (takeDeferred)", () => {
  it("a key's waiting member call runs by key_standing; once the self-check sees a subscription, it becomes a 留言 row instead", async () => {
    for (const flips of [false, true]) {
      const w = await world();
      const { seam } = fakeSeam();
      await withS1(async (t) => {
        await setStanding(t, w.x.id, standing(KEY));
        const config = configWith(seam);
        const owners = await send(t, w.owner, w.g, `${w.at} 先回我`, config);
        const mias = await send(t, w.mia, w.g, `${w.at} 我也问`, config);
        expect(await waitingOf(t, w.x.id, w.g)).toEqual([{ seq: mias.seq, caller: w.mia.id }]);
        await t.query("update agent_runs set status = 'done', finished_at = now() where agent_id = $1 and status = 'queued'", [w.x.id]);
        if (flips) await setStanding(t, w.x.id, standing({ billing: "key", billingSeen: "subscription" }));
        const next = await takeDeferred(t, await lockAgent(t, w.x.id, w.g), w.g, owners.seq, config);
        if (flips) {
          expect(next.run).toBeNull();
          expect((await leftOf(t, w.x.id)).map((x) => [x.seqs, x.caller])).toEqual([[[mias.seq], w.mia.id]]);
          expect(next.waiting).toHaveLength(1);
        } else {
          expect((await runsOf(t, w.x.id, w.g)).at(-1)).toMatchObject({ status: "queued", lane: "others", caller: w.mia.id, authority: "key_standing", seqs: [mias.seq] });
          expect(await leftOf(t, w.x.id)).toEqual([]);
        }
        expect(await waitingOf(t, w.x.id, w.g)).toEqual([]);
      });
    }
  });
});

describe("the owner's 重试 of an external run reproduces its recorded ask (owner_retry)", () => {
  it("mia's failed call is retried as mia's (lane others), the owner's act asked mia's call — not made the owner's own as an in-site 重试 is", async () => {
    const w = await world();
    const { seam } = fakeSeam();
    await withS1(async (t) => {
      await setStanding(t, w.x.id, standing(KEY));
      const seq = (await insertMessage(t, w.g, w.mia.id, "text", { text: "帮我查" }, null)).seq;
      const failed = await failedRun(t, w, { caller: w.mia.id, lane: "others", calls: [seq], ask: { authority: "key_standing", seqs: [seq], by: null } });
      await retryRun(t, w.owner.id, w.g, failed, configWith(seam));
      expect((await runsOf(t, w.x.id, w.g)).find((r) => r.id !== failed)).toMatchObject({ status: "queued", lane: "others", caller: w.mia.id, calls: [seq], producer: "external", authority: "owner_retry", by: w.owner.id, seqs: [seq] });
    });
  });

  it("divergent pins: visible calls [10, 11], authorised [10] — the retry asks and pins [10] only, and still covers 11 (the history it is shown)", async () => {
    const w = await world();
    const { seam } = fakeSeam();
    await withS1(async (t) => {
      await setStanding(t, w.x.id, standing(KEY));
      const a = (await insertMessage(t, w.g, w.mia.id, "text", { text: "第一问" }, null)).seq;
      const b = (await insertMessage(t, w.g, w.mia.id, "text", { text: "第二问" }, null)).seq;
      const failed = await failedRun(t, w, { caller: w.mia.id, lane: "others", calls: [a, b], ask: { authority: "key_standing", seqs: [a], by: null } });
      await retryRun(t, w.owner.id, w.g, failed, configWith(seam));
      expect((await runsOf(t, w.x.id, w.g)).find((r) => r.id !== failed)).toMatchObject({ authority: "owner_retry", calls: [a], seqs: [a], covers: b });
    });
  });

  it("a missing or empty recorded ask is refused 409 nothing_to_retry and queues nothing — never replaced by the calls that stand now", async () => {
    const w = await world();
    const { seam } = fakeSeam();
    await withS1(async (t) => {
      await setStanding(t, w.x.id, standing(KEY));
      const a = (await insertMessage(t, w.g, w.mia.id, "text", { text: "第一问" }, null)).seq;
      const b = (await insertMessage(t, w.g, w.mia.id, "text", { text: "第二问" }, null)).seq;
      const missing = await failedRun(t, w, { caller: w.mia.id, lane: "others", calls: [a], ask: null });
      expect(await refusal(t, () => retryRun(t, w.owner.id, w.g, missing, configWith(seam)))).toEqual([409, "nothing_to_retry"]);
      await t.query("update agent_runs set dismissed_at = now() where id = $1", [missing]);
      // Asked [b], but its calls were [a]: nothing it was asked still stands among them.
      const empty = await failedRun(t, w, { caller: w.mia.id, lane: "others", calls: [a], ask: { authority: "key_standing", seqs: [b], by: null } });
      expect(await refusal(t, () => retryRun(t, w.owner.id, w.g, empty, configWith(seam)))).toEqual([409, "nothing_to_retry"]);
      expect((await runsOf(t, w.x.id, w.g)).filter((r) => r.status === "queued")).toEqual([]);
    });
  });

  it("a visitor's 重试 is held to the owner's minute in ITS lane (others), the lane it is counted in", async () => {
    for (const [over, expected] of [
      [{ agentOthersRunsPerMinute: 0 }, [429, "rate_limited"]],
      [{ agentRunsPerMinute: 0 }, "queued"],
    ] as const) {
      const w = await world();
      const { seam } = fakeSeam();
      await withS1(async (t) => {
        await setStanding(t, w.x.id, standing(KEY));
        const seq = (await insertMessage(t, w.g, w.mia.id, "text", { text: "帮我查" }, null)).seq;
        const failed = await failedRun(t, w, { caller: w.mia.id, lane: "others", calls: [seq], ask: { authority: "key_standing", seqs: [seq], by: null } });
        if (expected === "queued") {
          await retryRun(t, w.owner.id, w.g, failed, configWith(seam, over));
          expect((await runsOf(t, w.x.id, w.g)).find((r) => r.status === "queued")).toMatchObject({ status: "queued", lane: "others", authority: "owner_retry" });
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
    await withS1(async (t) => {
      await setStanding(t, w.x.id, standing({ ...KEY, form: "owner_only" }));
      const config = configWith(seam);
      const offered = async () => (await groupRuns(t, w.owner.id, w.g, config)).find((e) => e.agentId === w.x.id)?.run?.retryable;
      const mias = (await insertMessage(t, w.g, w.mia.id, "text", { text: "帮我查" }, null)).seq;
      const others = await failedRun(t, w, { caller: w.mia.id, lane: "others", calls: [mias], ask: { authority: "key_standing", seqs: [mias], by: null }, ago: 50 });
      expect(await offered()).toBe(false);
      expect(await refusal(t, () => retryRun(t, w.owner.id, w.g, others, config))).toEqual([409, "owner_only"]);
      const relayed = (await insertMessage(t, w.g, p, "text", { text: "主人让我问" }, null)).seq;
      const former = await failedRun(t, w, { caller: w.owner.id, lane: "own", calls: [relayed], ask: { authority: "owner_message", seqs: [relayed], by: w.owner.id }, by: "agent", ago: 40 });
      expect(await offered()).toBe(false);
      expect(await refusal(t, () => retryRun(t, w.owner.id, w.g, former, config))).toEqual([409, "owner_only"]);
      const own = (await insertMessage(t, w.g, w.owner.id, "text", { text: "我自己问" }, null)).seq;
      const words = await failedRun(t, w, { caller: w.owner.id, lane: "own", calls: [own], ask: { authority: "owner_message", seqs: [own], by: w.owner.id }, ago: 30 });
      expect(await offered()).toBe(true);
      await retryRun(t, w.owner.id, w.g, words, config);
      expect((await runsOf(t, w.x.id, w.g)).find((r) => r.status === "queued")).toMatchObject({ status: "queued", lane: "own", authority: "owner_retry", seqs: [own] });
    });
  });

  it("unbound, 400 as for an Agent without a model — and groupRuns offers no 重试", async () => {
    const w = await world();
    const { seam } = fakeSeam();
    await withS1(async (t) => {
      await setStanding(t, w.x.id, standing({ ...KEY, bound: false }));
      const seq = (await insertMessage(t, w.g, w.mia.id, "text", { text: "帮我查" }, null)).seq;
      const failed = await failedRun(t, w, { caller: w.mia.id, lane: "others", calls: [seq], ask: { authority: "key_standing", seqs: [seq], by: null } });
      expect((await groupRuns(t, w.owner.id, w.g, configWith(seam))).find((e) => e.agentId === w.x.id)?.run?.retryable).toBe(false);
      expect(await refusal(t, () => retryRun(t, w.owner.id, w.g, failed, configWith(seam)))).toEqual([400, "invalid_request"]);
    });
  });

  it("a visitor's failed reply in a social conversation is its owner's to retry (by the run's frozen identity), kept the visitor's", async () => {
    const [owner, visitor] = [await signUp(app, `exso${++n}`), await signUp(app, `exsv${n}`)];
    const x = await externalAgent(owner, `exsx${n}${Math.floor(Math.random() * 1e6)}`);
    const s = await seedSocial(app, { owner, agentId: x.id, visitor });
    const { seam } = fakeSeam();
    await withS1(async (t) => {
      await setStanding(t, x.id, standing(KEY));
      const said = await send(t, visitor, s.conversationId, "你好", configWith(seam));
      const [run] = await runsOf(t, x.id, s.conversationId);
      expect(run).toMatchObject({ authority: "key_standing", caller: visitor.id, seqs: [said.seq] });
      await t.query("update agent_runs set status = 'failed', error = 'agent_lost', finished_at = now() where id = $1", [run!.id]);
      await retryRun(t, owner.id, s.conversationId, run!.id, configWith(seam));
      expect((await runsOf(t, x.id, s.conversationId)).find((r) => r.status === "queued")).toMatchObject({ status: "queued", lane: "others", caller: visitor.id, authority: "owner_retry", by: owner.id, seqs: [said.seq] });
      // The visitor is no owner of it: 404, as for a run that does not exist.
      expect(await refusal(t, () => retryRun(t, visitor.id, s.conversationId, run!.id, configWith(seam)))).toEqual([404, "not_found"]);
    });
  });
});

describe("the owner's interjection authorises exactly the answer it interrupts (owner_interjection)", () => {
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
    if (older) await db.query("update errands set initiator_owed = 'late' where id = $1", [older.errand.id]);
    return { a, b, e, older, s: e.s!, y, opening, due };
  }

  it("one errand: Y's queued answer is cancelled and its replacement is B's act — asked what it was asked and B's words, answering its calls and B's message", async () => {
    const { b, s, y, opening, due } = await errands({ older: false });
    const { seam } = fakeSeam();
    await withS1(async (t) => {
      await setStanding(t, y, standing(KEY));
      await t.query("update agent_runs set producer = 'external', authority = 'key_standing', authorised_seqs = array[$2::bigint] where id = $1", [due.run.id, opening]);
      const before = (await runsOf(t, y, s)).find((r) => r.id === due.run.id)!;
      const said = await send(t, b, s, "我来说两句", configWith(seam));
      const runs = await runsOf(t, y, s);
      expect(runs.find((r) => r.id === due.run.id)).toMatchObject({ status: "cancelled", error: "owner_spoke" });
      expect(runs.filter((r) => r.status === "queued")).toMatchObject([
        { producer: "external", authority: "owner_interjection", by: b.id, seqs: [opening, said.seq], calls: [...new Set([...(before.calls ?? []), said.seq])].sort((p, q) => p - q) },
      ]);
    });
  });

  it("competing errands: requeueOnce queues an OLDER errand's owed turn — it gets nothing of the act; the act waits for the newer answer's exact replacement and is given to it alone", async () => {
    const { b, e, older, s, y, opening, due } = await errands({ older: true });
    const { seam } = fakeSeam();
    await withS1(async (t) => {
      await setStanding(t, y, standing(KEY));
      await t.query("update agent_runs set producer = 'external', authority = 'key_standing', authorised_seqs = array[$2::bigint] where id = $1", [due.run.id, opening]);
      const said = await send(t, b, s, "我来说两句", configWith(seam));
      const queued = (await runsOf(t, y, s)).filter((r) => r.status === "queued");
      expect(queued).toMatchObject([{ errand: older!.errand.id, authority: null }]);
      // The older errand's report ends; the errands' own queue (S7) takes E's owed answer, and hands it to S3 as it queues it.
      await t.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [queued[0]!.id]);
      const later = await queueTurn(t, e.errand.id, "target", "answer");
      if (later === "deferred") throw new Error("E's answer not queued");
      expect(later.errand.errandId).toBe(e.errand.id);
      expect(await authoriseReplacement(t, later.run.id, standing(KEY))).toBe(true);
      expect((await runsOf(t, y, s)).find((r) => r.id === later.run.id)).toMatchObject({ authority: "owner_interjection", by: b.id, seqs: [opening, said.seq] });
      expect((await runsOf(t, y, s)).find((r) => r.id === queued[0]!.id)).toMatchObject({ authority: null });
      // Single use: a second replacement of that turn gets nothing.
      expect(await authoriseReplacement(t, later.run.id, standing(KEY))).toBe(false);
    });
  });
});

describe("the frozen ask is written once, on its own run, items kept with their revisions", () => {
  it("a second write, or a write on another conversation's or caller's tuple, throws and changes nothing; release and schedule items keep their revisions in seq order", async () => {
    const w = await world();
    await withS1(async (t) => {
      const [a, b] = [(await insertMessage(t, w.g, w.mia.id, "text", { text: "一" }, null)).seq, (await insertMessage(t, w.g, w.mia.id, "text", { text: "二" }, null)).seq];
      const id = (
        await t.query<{ id: string }>(
          `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, covers_seq, triggered_by, caller_id, lane, call_seqs)
           values ('reply', $1, $2, $3, 'queued', $4, 'human', $5, 'others', array[$6::bigint, $4::bigint]) returning id`,
          [w.g, w.x.id, w.owner.id, b, w.mia.id, a],
        )
      ).rows[0]!.id;
      const target = { runId: id, conversationId: w.g, caller: { id: w.mia.id, lane: "others" as const } };
      const release = "00000000-0000-4000-8000-00000000a001";
      await expect(recordAuthority(t, { ...target, conversationId: w.x.conversationId }, releasePart(w.owner.id, release, [{ seq: a, rev: 1 }]))).rejects.toThrow();
      await expect(recordAuthority(t, { ...target, caller: { id: w.ned.id, lane: "others" } }, releasePart(w.owner.id, release, [{ seq: a, rev: 1 }]))).rejects.toThrow();
      await recordAuthority(t, target, releasePart(w.owner.id, release, [{ seq: b, rev: 3 }, { seq: a, rev: 5 }]));
      await expect(recordAuthority(t, target, standingPart("key_standing", [a]))).rejects.toThrow();
      expect(await runsOf(t, w.x.id, w.g)).toMatchObject([{ authority: "owner_release", by: w.owner.id, release, seqs: [a, b], revs: [5, 3] }]);
      expect((await recordedAsk(t, id))!.items).toEqual([
        { seq: a, rev: 5 },
        { seq: b, rev: 3 },
      ]);
      const sched = (
        await t.query<{ id: string }>(
          `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, covers_seq, triggered_by, caller_id, lane, call_seqs)
           values ('reply', $1, $2, $3, 'failed', $4, 'human', $5, 'others', array[$4::bigint]) returning id`,
          [w.g, w.x.id, w.owner.id, b, w.ned.id],
        )
      ).rows[0]!.id;
      await recordAuthority(t, { runId: sched, conversationId: w.g, caller: { id: w.ned.id, lane: "others" } }, schedulePart(w.owner.id, null, [{ seq: b, rev: 2 }, { seq: a, rev: null }]));
      expect((await recordedAsk(t, sched))!.items).toEqual([
        { seq: a, rev: null },
        { seq: b, rev: 2 },
      ]);
    });
  });
});

describe("the group chain's nominal (§2.7): an external Agent's key and vendor chains count toward its chain budget, a chain once", () => {
  it("budget 12 points: a key chain with two retries counts 6 (not spent), a second chain makes 12 (spent); vendor counts as a key; a subscription chain nothing", async () => {
    for (const [billing, chains, retries, spent] of [
      ["key", 1, 2, false],
      ["key", 2, 0, true],
      ["vendor", 2, 0, true],
      ["subscription", 2, 0, false],
    ] as const) {
      const w = await world();
      const q = await relayer(w, w.mia, "exq");
      await db.query("update agents set chain_budget_micro = 12000000 where principal_id = $1", [w.x.id]);
      const { seam } = fakeSeam();
      await withS1(async (t) => {
        await setStanding(t, w.x.id, standing(KEY));
        const config = configWith(seam);
        const human = (await send(t, w.mia, w.g, "大家好", config)).seq;
        for (let i = 0; i < chains; i++) await chain(t, w, q, human, billing, retries);
        const r = await relay(t, w, q, null, [w.mia.id], config);
        const queued = (await runsOf(t, w.x.id, w.g)).filter((x) => x.status === "queued");
        if (spent) {
          expect(queued).toEqual([]);
          expect(r.out.notices.map((m) => (m.body as { event?: string }).event)).toEqual(["agent_budget_reached"]);
        } else {
          expect(queued).toMatchObject([{ authority: "key_standing", seqs: [r.seq] }]);
        }
      });
    }
  });
});

describe("what members are told (§2.5): an external Agent is replying only once its run is running", () => {
  it("a queued external run shows nothing to mia; claimed (running), replying", async () => {
    const w = await world();
    const { seam } = fakeSeam();
    await withS1(async (t) => {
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
    await withS1(async (t) => {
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
  it("a member's call on an in-site Agent runs and folds as ever: producer site, no authority recorded, nothing kept", async () => {
    const w = await world();
    const z = (await mustCreateAgent(app, w.owner, { handle: `exz${w.tag}`, name: "小Z", model: { source: "site", id: "fast" } })) as { id: string };
    expect((await api(app, w.owner, "POST", `/api/conversations/${w.g}/members`, { principalId: z.id })).status).toBe(201);
    const { seam } = fakeSeam();
    await withS1(async (t) => {
      await setStanding(t, w.x.id, standing());
      const at = `@exz${w.tag}`;
      const a = await send(t, w.mia, w.g, `${at} 第一句`, configWith(seam));
      const b = await send(t, w.mia, w.g, `${at} 第二句`, configWith(seam));
      expect(await runsOf(t, z.id, w.g)).toMatchObject([{ status: "queued", lane: "others", caller: w.mia.id, calls: [a.seq, b.seq], producer: "site", authority: null, seqs: null }]);
      expect(await leftOf(t, w.x.id)).toEqual([]);
      await t.query("update agent_runs set status = 'running' where agent_id = $1 and status = 'queued'", [z.id]);
      expect(await groupRuns(t, w.mia.id, w.g, configWith(seam))).toEqual([{ agentId: z.id, state: "replying" }]);
    });
  });

  it("the ORDERED statements of an in-site Agent's calls (a member's mention, then a relay) are those without the seam: no lookup before or after the row lock; the relay's target query differs only by the spliced standing", async () => {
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
        await fn();
      } finally {
        (t as { query: unknown }).query = original;
      }
      return texts;
    };
    const run = async (seam: ExternalSeam | undefined): Promise<{ mention: string[]; relay: string[] }> => {
      const w = await world();
      const z = (await mustCreateAgent(app, w.owner, { handle: `exz${w.tag}`, name: "小Z", model: { source: "site", id: "fast" } })) as { id: string };
      expect((await api(app, w.owner, "POST", `/api/conversations/${w.g}/members`, { principalId: z.id })).status).toBe(201);
      const q = await relayer(w, w.mia, "exq");
      let out = { mention: [] as string[], relay: [] as string[] };
      await withS1(async (t) => {
        const config = configWith(seam);
        const mention = await recorded(t, () => send(t, w.mia, w.g, `@exz${w.tag} 你好`, config));
        await t.query("update agent_runs set status = 'done', finished_at = now() where agent_id = $1", [z.id]);
        const text = `@exz${w.tag} 接着说`;
        const msg = await insertMessage(t, w.g, q, "text", { text }, null, await mentionsAtSend(t, { id: w.g, type: "group" }, text));
        const poster = await lockAgent(t, q, w.g);
        const relay = await recorded(t, () => triggerFromAgent(t, w.g, msg, poster, null, config, [w.mia.id]));
        out = { mention, relay };
      });
      return out;
    };
    const without = await run(undefined);
    const withSeam = await run(fakeSeam({ appendsSql: false }).seam);
    expect(withSeam.mention).toEqual(without.mention);
    const SPLICE = /, a\.model_source is not null as has_model, \(\(select es\.standing from ext_standing es where es\.agent_id = p\.id\)\) as external/;
    expect(withSeam.relay.map((q) => q.replace(SPLICE, "").replace(" and not a.paused and a.group_mentions", " and not a.paused and a.model_source is not null and a.group_mentions"))).toEqual(without.relay);
    expect(withSeam.relay.length).toBe(without.relay.length);
  });
});
