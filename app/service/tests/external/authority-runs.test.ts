import { describe, expect, it } from "vitest";
import type { ExternalSeam, ExternalStanding, WaitingCall, WaitingOutcome } from "../../src/agents/external/authority.ts";
import { mentionsAtSend } from "../../src/agents/mentions.ts";
import { groupRuns, maybeTrigger, retryRun, takeDeferred, triggerFromAgent, type RunLimits, type Triggered } from "../../src/agents/runs.ts";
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
 * External Agents, task S3 (design 2026-12-01 revision 4, §2.3, §2.5, §2.6, §2.7; ruling C), through runs.ts itself: every run an external
 * Agent gets carries its recorded authority and the frozen ask; a call no act covers is a 留言 (S4's, here a fake seam that keeps what it
 * is handed); folding, the calls that waited, the owner's 重试, the interjection, the caller's minute, the chain's nominal and the
 * `replying` state follow the design. S1's migration 081 is not in this lane: each test runs in ONE transaction in which its columns of
 * `agent_runs` are added (as §2.1 names them) and which is rolled back at the end — nothing of it stays in the database. Without the
 * external seam nothing here is reached: the in-site files and the statement-count tests (errands-b-quiet) are that proof.
 */

const gateway = scriptedGateway();
const { app, db } = useApp({ ...hermetic({ ...SITE_ENV }, { social: { enabled: true } }), models: gateway, agentWorker: false });

/** Migration 081's `agent_runs` columns (§2.1) and its `source` admitting `external` — added inside the test's transaction only. */
const S1_DDL = `
  alter table agent_runs add column producer text not null default 'site', add column authority text, add column authorised_by uuid,
    add column authorised_seqs bigint[], add column authorised_revs int[], add column release_id uuid, add column billing text;
  alter table agent_runs drop constraint if exists agent_runs_source_check, drop constraint if exists agent_runs_model_with_source;`;

class Rollback extends Error {}
/** `fn` in one transaction with S1's columns, rolled back after (an assertion that fails inside rolls it back too). */
async function withS1(fn: (t: Tx) => Promise<void>): Promise<void> {
  try {
    await db.tx(async (t) => {
      await t.query(S1_DDL);
      await fn(t);
      throw new Rollback();
    });
  } catch (err) {
    if (!(err instanceof Rollback)) throw err;
  }
}

const standing = (over: Partial<ExternalStanding> = {}): ExternalStanding => ({ hosted: false, billing: "subscription", billingSeen: "subscription", form: "full", bound: true, ...over });
const KEY: Partial<ExternalStanding> = { billing: "key", billingSeen: "key" };

/** A fake of S1's standings and S4's 留言: `of` the standings by Agent id (mutable), `kept` every 留言 handed over. */
function fakeSeam(of: Record<string, ExternalStanding>, o: { full?: boolean } = {}) {
  const kept: WaitingCall[] = [];
  const seam: ExternalSeam = {
    standings: async (_q, ids) => new Map(ids.filter((id) => of[id] !== undefined).map((id) => [id, of[id]!])),
    leaveWaiting: async (_t, c): Promise<WaitingOutcome> => {
      if (o.full) return "too_often";
      kept.push(c);
      return "kept";
    },
    appendsLastMinute: async (_t, callerId) => kept.filter((c) => c.caller.id === callerId).length,
  };
  return { seam, kept, of };
}
const configWith = (seam: ExternalSeam, over: Partial<Config> = {}): RunLimits & Config => ({ ...app.deps.config, ...over, external: seam });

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
  calls: number[] | null;
  producer: string;
  authority: string | null;
  by: string | null;
  seqs: number[] | null;
}
const runsOf = async (t: Tx, agentId: string, conv: string): Promise<RunRow[]> =>
  (
    await t.query<RunRow>(
      `select id, status, error, lane, caller_id as caller, call_seqs::int[] as calls, producer, authority, authorised_by as by, authorised_seqs::int[] as seqs
         from agent_runs where agent_id = $1 and conversation_id = $2 and purpose = 'reply' order by covers_seq, created_at, id`,
      [agentId, conv],
    )
  ).rows;
const waitingOf = async (t: Tx, agentId: string, conv: string) =>
  (await t.query<{ seq: number; caller: string | null }>("select message_seq::int as seq, caller_id as caller from deferred_calls where agent_id = $1 and conversation_id = $2 order by message_seq", [agentId, conv])).rows;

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
  return { owner, mia, g, x, at: `@exx${tag}`, tag };
}

describe("the Agent's own conversation: every reply is the owner's act", () => {
  it("the owner's message queues a run by owner_message, its producer external, asked that message; the next one folds and is asked too", async () => {
    const w = await world();
    const { seam } = fakeSeam({ [w.x.id]: standing() });
    await withS1(async (t) => {
      const first = await send(t, w.owner, w.x.conversationId, "帮我看看这个", configWith(seam));
      expect(first.triggered.runs).toHaveLength(1);
      const second = await send(t, w.owner, w.x.conversationId, "还有这个", configWith(seam));
      expect(await runsOf(t, w.x.id, w.x.conversationId)).toMatchObject([
        { status: "queued", lane: "own", caller: w.owner.id, producer: "external", authority: "owner_message", by: w.owner.id, calls: [first.seq, second.seq], seqs: [first.seq, second.seq] },
      ]);
    });
  });

  it("an external Agent that is not bound (未连接) is called by nothing, as an in-site Agent without a model: no run, no 留言", async () => {
    const w = await world();
    const { seam, kept } = fakeSeam({ [w.x.id]: standing({ ...KEY, bound: false }) });
    await withS1(async (t) => {
      expect((await send(t, w.owner, w.x.conversationId, "在吗", configWith(seam))).triggered.runs).toEqual([]);
      await send(t, w.mia, w.g, `${w.at} 在吗`, configWith(seam));
      await send(t, w.owner, w.g, `${w.at} 在吗`, configWith(seam));
      expect([await runsOf(t, w.x.id, w.x.conversationId), await runsOf(t, w.x.id, w.g), kept]).toEqual([[], [], []]);
    });
  });
});

describe("a group: others' calls on a subscription are 留言; on a key or hosted they run by the standing", () => {
  it("subscription: a member's call is kept as a 留言 (its caller, its seq) — no run, no waiting call; the owner's own mention runs by owner_message", async () => {
    const w = await world();
    const { seam, kept } = fakeSeam({ [w.x.id]: standing() });
    await withS1(async (t) => {
      const mias = await send(t, w.mia, w.g, `${w.at} 帮我查一下`, configWith(seam));
      expect(mias.triggered.runs).toEqual([]);
      expect(kept).toEqual([{ agent: expect.objectContaining({ id: w.x.id, ownerId: w.owner.id }), conversationId: w.g, seqs: [mias.seq], caller: { id: w.mia.id, lane: "others" }, triggeredBy: "human", askers: [w.mia.id] }]);
      const owners = await send(t, w.owner, w.g, `${w.at} 你看看`, configWith(seam));
      expect(await runsOf(t, w.x.id, w.g)).toMatchObject([{ status: "queued", lane: "own", authority: "owner_message", by: w.owner.id, seqs: [owners.seq] }]);
      expect(await waitingOf(t, w.x.id, w.g)).toEqual([]);
    });
  });

  it("the caller's minute counts 留言 (§2.6): over it a member's next call is refused too_often on their message, not kept", async () => {
    const w = await world();
    const { seam, kept } = fakeSeam({ [w.x.id]: standing() });
    await withS1(async (t) => {
      const config = configWith(seam, { agentCallerRunsPerMinute: 1 });
      await send(t, w.mia, w.g, `${w.at} 第一句`, config);
      const second = await send(t, w.mia, w.g, `${w.at} 第二句`, config);
      expect(kept).toHaveLength(1);
      expect(second.triggered.refused).toEqual([{ conversationId: w.g, seq: second.seq, senderId: w.mia.id }]);
      expect(second.triggered.callerLimited).toEqual([{ callerId: w.mia.id, agentId: w.x.id, conversationId: w.g }]);
    });
  });

  it("S4's bound (200 open items): a 留言 not kept is refused too_often, the sender told as for a call over the waiting bound", async () => {
    const w = await world();
    const { seam } = fakeSeam({ [w.x.id]: standing() }, { full: true });
    await withS1(async (t) => {
      const sent = await send(t, w.mia, w.g, `${w.at} 在吗`, configWith(seam));
      expect(sent.triggered.refused).toEqual([{ conversationId: w.g, seq: sent.seq, senderId: w.mia.id }]);
      const refusal = await t.query("select reason from call_refusals where agent_id = $1 and seq = $2", [w.x.id, sent.seq]);
      expect(refusal.rows).toEqual([{ reason: "too_often" }]);
    });
  });

  it("key, seen key: a member's call runs by key_standing — lane others, mia its caller, nobody's act — and mia's next call folds into it, asked too", async () => {
    const w = await world();
    const { seam, kept } = fakeSeam({ [w.x.id]: standing(KEY) });
    await withS1(async (t) => {
      const a = await send(t, w.mia, w.g, `${w.at} 第一句`, configWith(seam));
      const b = await send(t, w.mia, w.g, `${w.at} 第二句`, configWith(seam));
      expect(await runsOf(t, w.x.id, w.g)).toMatchObject([{ status: "queued", lane: "others", caller: w.mia.id, producer: "external", authority: "key_standing", by: null, calls: [a.seq, b.seq], seqs: [a.seq, b.seq] }]);
      expect(kept).toEqual([]);
    });
  });

  it("a key not yet seen by the self-check, and a key in the 仅主人 form, keep a member's call as a 留言", async () => {
    for (const s of [standing({ billing: "key", billingSeen: "unknown" }), standing({ ...KEY, form: "owner_only" })]) {
      const w = await world();
      const { seam, kept } = fakeSeam({ [w.x.id]: s });
      await withS1(async (t) => {
        await send(t, w.mia, w.g, `${w.at} 在吗`, configWith(seam));
        expect([await runsOf(t, w.x.id, w.g), kept.length]).toEqual([[], 1]);
      });
    }
  });

  it("hosted: a member's call runs by hosted_standing", async () => {
    const w = await world();
    const { seam } = fakeSeam({ [w.x.id]: standing({ hosted: true, billing: "vendor", billingSeen: "unknown" }) });
    await withS1(async (t) => {
      const a = await send(t, w.mia, w.g, `${w.at} 在吗`, configWith(seam));
      expect(await runsOf(t, w.x.id, w.g)).toMatchObject([{ lane: "others", caller: w.mia.id, authority: "hosted_standing", by: null, seqs: [a.seq] }]);
    });
  });
});

describe("the fold rule on a subscription (§2.3 Folding)", () => {
  it("the owner's queued run takes the owner's next message only: the owner's own Agent relaying for the owner is a 留言, never folded", async () => {
    const w = await world();
    // The owner's in-site Agent P, which relays in the group as the owner's own (`behindAgentMessage` = owner).
    const p = (await mustCreateAgent(app, w.owner, { handle: `exp${w.tag}`, name: "小P", model: { source: "site", id: "fast" } })) as { id: string };
    expect((await api(app, w.owner, "POST", `/api/conversations/${w.g}/members`, { principalId: p.id })).status).toBe(201);
    const { seam, kept } = fakeSeam({ [w.x.id]: standing() });
    await withS1(async (t) => {
      const config = configWith(seam);
      const first = await send(t, w.owner, w.g, `${w.at} 先看这个`, config);
      const relay = await insertMessage(t, w.g, p.id, "text", { text: `${w.at} 主人让我转告` }, null, await mentionsAtSend(t, { id: w.g, type: "group" }, `${w.at} 主人让我转告`));
      await triggerFromAgent(t, w.g, relay, await lockAgent(t, p.id, w.g), { id: w.owner.id, lane: "own" }, config, [w.owner.id]);
      const second = await send(t, w.owner, w.g, `${w.at} 再看这个`, config);
      expect(await runsOf(t, w.x.id, w.g)).toMatchObject([{ authority: "owner_message", calls: [first.seq, second.seq], seqs: [first.seq, second.seq] }]);
      expect(kept.map((c) => [c.seqs, c.caller, c.triggeredBy])).toEqual([[[relay.seq], { id: w.owner.id, lane: "own" }, "agent"]]);
      expect(await waitingOf(t, w.x.id, w.g)).toEqual([]);
    });
  });
});

describe("the calls that waited are decided again when they are taken (takeDeferred)", () => {
  it("a key's waiting member call runs by key_standing; once the self-check sees a subscription, it becomes a 留言 instead", async () => {
    for (const flips of [false, true]) {
      const w = await world();
      const { seam, kept, of } = fakeSeam({ [w.x.id]: standing(KEY) });
      await withS1(async (t) => {
        const config = configWith(seam);
        const owners = await send(t, w.owner, w.g, `${w.at} 先回我`, config);
        const mias = await send(t, w.mia, w.g, `${w.at} 我也问`, config);
        // Another identity than the owner's queued run: it waits.
        expect(await waitingOf(t, w.x.id, w.g)).toEqual([{ seq: mias.seq, caller: w.mia.id }]);
        await t.query("update agent_runs set status = 'done', finished_at = now() where agent_id = $1 and status = 'queued'", [w.x.id]);
        if (flips) of[w.x.id] = standing({ billing: "key", billingSeen: "subscription" });
        const next = await takeDeferred(t, await lockAgent(t, w.x.id, w.g), w.g, owners.seq, config);
        if (flips) {
          expect(next.run).toBeNull();
          expect(kept.map((c) => [c.seqs, c.caller])).toEqual([[[mias.seq], { id: w.mia.id, lane: "others" }]]);
        } else {
          expect((await runsOf(t, w.x.id, w.g)).at(-1)).toMatchObject({ status: "queued", lane: "others", caller: w.mia.id, authority: "key_standing", seqs: [mias.seq] });
          expect(kept).toEqual([]);
        }
        expect(await waitingOf(t, w.x.id, w.g)).toEqual([]);
      });
    }
  });
});

describe("the owner's 重试 of an external run keeps its identity (owner_retry)", () => {
  /** A failed key_standing run of mia's call in `w.g`, made a minute ago. */
  const failedRun = async (t: Tx, w: Awaited<ReturnType<typeof world>>, seq: number): Promise<string> =>
    (
      await t.query<{ id: string }>(
        `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, error, covers_seq, finished_at, triggered_by, caller_id, lane, asker_ids, call_seqs,
                                 created_at, producer, authority, authorised_seqs)
         values ('reply', $1, $2, $3, 'failed', 'agent_lost', $4, now(), 'human', $5, 'others', array[$5::uuid], array[$4::bigint], now() - interval '1 minute', 'external', 'key_standing', array[$4::bigint])
         returning id`,
        [w.g, w.x.id, w.owner.id, seq, w.mia.id],
      )
    ).rows[0]!.id;

  it("mia's failed call is retried as mia's (lane others), the owner's act asked mia's call — not made the owner's own as an in-site 重试 is", async () => {
    const w = await world();
    const { seam } = fakeSeam({ [w.x.id]: standing(KEY) });
    await withS1(async (t) => {
      const seq = (await insertMessage(t, w.g, w.mia.id, "text", { text: "帮我查" }, null)).seq;
      const failed = await failedRun(t, w, seq);
      await retryRun(t, w.owner.id, w.g, failed, configWith(seam));
      expect((await runsOf(t, w.x.id, w.g)).find((r) => r.id !== failed)).toMatchObject({
        status: "queued",
        lane: "others",
        caller: w.mia.id,
        calls: [seq],
        producer: "external",
        authority: "owner_retry",
        by: w.owner.id,
        seqs: [seq],
      });
    });
  });

  it("in the 仅主人 form someone else's call is never retried (409 owner_only); unbound, 400 as for an Agent without a model", async () => {
    for (const [s, status, code] of [
      [standing({ ...KEY, form: "owner_only" }), 409, "owner_only"],
      [standing({ ...KEY, bound: false }), 400, "invalid_request"],
    ] as const) {
      const w = await world();
      const { seam } = fakeSeam({ [w.x.id]: s });
      await withS1(async (t) => {
        const failed = await failedRun(t, w, (await insertMessage(t, w.g, w.mia.id, "text", { text: "帮我查" }, null)).seq);
        await t.query("savepoint retry");
        const err = await retryRun(t, w.owner.id, w.g, failed, configWith(seam)).catch((e: unknown) => e);
        await t.query("rollback to savepoint retry");
        expect(err).toBeInstanceOf(AppError);
        expect([(err as AppError).status, (err as AppError).code]).toEqual([status, code]);
      });
    }
  });
});

describe("the owner's interjection replacing their own external Agent's queued errand answer (owner_interjection)", () => {
  it("B speaks in the errand's thread: Y's queued answer is cancelled and queued again as B's act, asked what it was asked and B's words", async () => {
    const [a, b] = [await signUp(app, "Ia"), await signUp(app, "Ib")];
    const e = await seedErrand(app, { a, b, state: "open", nextSide: "target" });
    await db.query("update agents set model_source = 'site', site_model_id = 'fast', provider_id = null, provider_model = null where principal_id = any($1::uuid[])", [[e.x, e.y]]);
    const opening = await db.tx(async (t) => {
      await lockConversation(t, e.s!);
      return (await insertMessage(t, e.s!, e.x, "text", { text: "你好，我替主人来问问周末的安排。" }, `errand:${e.errand.id}:opening`)).seq;
    });
    await db.query("update errands set initiator_turns = 1, thread_seq = 1 where id = $1", [e.errand.id]);
    const due = await db.tx((t) => queueTurn(t, e.errand.id, "target", "answer"));
    if (due === "deferred") throw new Error("answer owed");
    const { seam } = fakeSeam({ [e.y]: standing(KEY) });
    await withS1(async (t) => {
      await t.query("update agent_runs set producer = 'external', authority = 'key_standing', authorised_seqs = array[$2::bigint] where id = $1", [due.run.id, opening]);
      const said = await send(t, b, e.s!, "我来说两句", configWith(seam));
      const runs = await runsOf(t, e.y, e.s!);
      expect(runs.find((r) => r.id === due.run.id)).toMatchObject({ status: "cancelled", error: "owner_spoke" });
      expect(runs.filter((r) => r.status === "queued")).toMatchObject([{ producer: "external", authority: "owner_interjection", by: b.id, seqs: [opening, said.seq] }]);
    });
  });
});

describe("the group chain's nominal (§2.7): an external Agent's key chains count toward its chain budget", () => {
  it("a chain of others' on a key counts 6 points: a relay after it finds the budget spent; one on a subscription counts nothing", async () => {
    for (const billing of ["key", "subscription"]) {
      const w = await world();
      // mia's in-site Agent P relays to X: the call is mia's (lane others), held to X's chain budget of 6 points.
      const p = (await mustCreateAgent(app, w.mia, { handle: `exq${w.tag}`, name: "小Q", model: { source: "site", id: "fast" } })) as { id: string };
      expect((await api(app, w.mia, "POST", `/api/conversations/${w.g}/members`, { principalId: p.id })).status).toBe(201);
      await db.query("update agents set chain_budget_micro = 6000000 where principal_id = $1", [w.x.id]);
      const { seam } = fakeSeam({ [w.x.id]: standing(KEY) });
      await withS1(async (t) => {
        const config = configWith(seam);
        const human = (await send(t, w.mia, w.g, "大家好", config)).seq;
        const first = await insertMessage(t, w.g, p.id, "text", { text: "第一句" }, null);
        expect(first.seq).toBeGreaterThan(human);
        await t.query(
          `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, covers_seq, finished_at, triggered_by, caller_id, lane, call_seqs,
                                   source, producer, authority, billing, admitted_at)
           values ('reply', $1, $2, $3, 'done', $4, now(), 'agent', $5, 'others', array[$4::bigint], 'external', 'external', 'key_standing', $6, now())`,
          [w.g, w.x.id, w.owner.id, first.seq, w.mia.id, billing],
        );
        const text = `${w.at} 你接着说`;
        const relay = await insertMessage(t, w.g, p.id, "text", { text }, null, await mentionsAtSend(t, { id: w.g, type: "group" }, text));
        const out = await triggerFromAgent(t, w.g, relay, await lockAgent(t, p.id, w.g), null, config, [w.mia.id]);
        const queued = (await runsOf(t, w.x.id, w.g)).filter((r) => r.status === "queued");
        if (billing === "key") {
          expect(queued).toEqual([]);
          expect(out.notices.map((m) => (m.body as { event?: string }).event)).toEqual(["agent_budget_reached"]);
        } else {
          expect(queued).toMatchObject([{ authority: "key_standing", seqs: [relay.seq] }]);
          expect(out.notices).toEqual([]);
        }
      });
    }
  });
});

describe("what members are told (§2.5): an external Agent is replying only once its run is running", () => {
  it("a queued external run shows nothing to mia; claimed (running), replying", async () => {
    const w = await world();
    const { seam } = fakeSeam({ [w.x.id]: standing(KEY) });
    await withS1(async (t) => {
      await send(t, w.mia, w.g, `${w.at} 在吗`, configWith(seam));
      expect(await groupRuns(t, w.mia.id, w.g, configWith(seam))).toEqual([]);
      await t.query("update agent_runs set status = 'running', started_at = now() where agent_id = $1 and status = 'queued'", [w.x.id]);
      expect(await groupRuns(t, w.mia.id, w.g, configWith(seam))).toEqual([{ agentId: w.x.id, state: "replying" }]);
    });
  });
});

describe("an in-site Agent with the external seam present is unchanged", () => {
  it("a member's call on an in-site Agent runs and folds as ever: producer site, no authority recorded, nothing kept", async () => {
    const w = await world();
    const z = (await mustCreateAgent(app, w.owner, { handle: `exz${w.tag}`, name: "小Z", model: { source: "site", id: "fast" } })) as { id: string };
    expect((await api(app, w.owner, "POST", `/api/conversations/${w.g}/members`, { principalId: z.id })).status).toBe(201);
    const { seam, kept } = fakeSeam({ [w.x.id]: standing() });
    await withS1(async (t) => {
      const at = `@exz${w.tag}`;
      const a = await send(t, w.mia, w.g, `${at} 第一句`, configWith(seam));
      const b = await send(t, w.mia, w.g, `${at} 第二句`, configWith(seam));
      expect(await runsOf(t, z.id, w.g)).toMatchObject([{ status: "queued", lane: "others", caller: w.mia.id, calls: [a.seq, b.seq], producer: "site", authority: null, seqs: null }]);
      expect(kept).toEqual([]);
      await t.query("update agent_runs set status = 'running' where agent_id = $1 and status = 'queued'", [z.id]);
      expect(await groupRuns(t, w.mia.id, w.g, configWith(seam))).toEqual([{ agentId: z.id, state: "replying" }]);
    });
  });
});
