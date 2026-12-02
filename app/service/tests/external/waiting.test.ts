import { describe, expect, it, vi } from "vitest";
import { writeAsks, type Ask, type ExternalSeam, type ExternalStanding, type WaitingCall, type WaitingNotice } from "../../src/agents/external/authority.ts";
import {
  appendsLastMinute,
  createWaitingSeam,
  dismissWaiting,
  ENVELOPE_ITEMS,
  expireWaiting,
  ITEM_CALLS,
  leaveWaiting,
  OPEN_ITEMS_FUSE,
  receiptsFor,
  releaseAllNow,
  releaseWaiting,
  settleEndedRuns,
  settleWaitingRun,
  startPendingIn,
  WAITING_COPY,
  waitingForEnvelope,
} from "../../src/agents/external/waiting.ts";
import { actOnTriggered, maybeTrigger, offerRun, type Caller, type RunLimits, type Triggered } from "../../src/agents/runs.ts";
import { lockConversation } from "../../src/conversations/store.ts";
import type { Config } from "../../src/config.ts";
import type { Tx } from "../../src/db.ts";
import { AppError } from "../../src/errors.ts";
import { insertMessage } from "../../src/messages/model.ts";
import { sendMessage } from "../../src/messages/send.ts";
import { api, group, signUp, type Actor } from "../helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "../helpers/agents.ts";
import { seedErrand } from "../helpers/errands.ts";
import { useApp } from "../helpers/harness.ts";
import { grant } from "../helpers/metering.ts";
import { scriptedGateway } from "../helpers/models.ts";
import { hermetic } from "../errands-b-config.ts";

/**
 * External Agents, task S4 — the 留言 (design 2026-12-01 revision 4, §2.6, §2.3, §8.3), through the real module (agents/external/
 * waiting.ts, migration 084) and runs.ts, asserting OUTCOMES only: the items and their calls, the owner's stored notices and what is
 * pushed after commit, the sender's receipt, the runs a release makes with their recorded rows (`external_run_asks`), refusals, expiries.
 *
 * Each test runs in ONE transaction, rolled back at the end, that adds the columns of other features' migrations a few paths read (S6's
 * `billing`, `source` admitting `external`, S1's `offered_at`, as S3's tests do). The standing is S1's: on the Agent's locked row (a mock
 * of `lockAgent` attaches `h.standings`) and in the seam's expression (`standingSql`, a JSON literal of the same map: no table).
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

const DDL = `
  alter table agent_runs add column if not exists billing text;
  alter table agent_runs add column if not exists offered_at timestamptz;
  alter table agent_runs drop constraint if exists agent_runs_source_check, drop constraint if exists agent_runs_model_with_source;`;

class Rollback extends Error {}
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
const SUBSCRIPTION = standing();
const OWNER_ONLY = standing({ form: "owner_only" });
const UNCONFINED = standing({ form: "unconfined" });
/** S1's standing expression over `h.standings`: a JSON literal of the map, read at each statement. */
const standingSql = (id: string): string => `(('${JSON.stringify(Object.fromEntries(h.standings))}'::jsonb) -> ((${id})::text))`;

/** The real seam (S4's members around S1's expression); `pushed`: what was handed to the notifier after commit; `warns`: the log. */
function realSeam() {
  const pushed: WaitingNotice[] = [];
  const warns: unknown[] = [];
  const seam = createWaitingSeam(standingSql, { push: { waitingLeft: (n) => void pushed.push(n) }, log: { warn: (o: unknown) => void warns.push(o) } as never });
  return { seam, pushed, warns };
}
const configWith = (seam: ExternalSeam | undefined, over: Partial<Config> = {}): RunLimits & Config => ({ ...app.deps.config, ...over, external: seam });
const log = { warn: () => {} } as never;

let txn = 0;
async function send(t: Tx, who: Actor, conv: string, text: string, config: RunLimits & Config): Promise<{ seq: number; triggered: Triggered }> {
  const sent = await sendMessage(t, conv, who.id, { text, clientTxn: `wt${++txn}` }, config);
  return { seq: sent.message.seq, triggered: await maybeTrigger(t, sent.lock, sent.message, config) };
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

interface Item {
  id: string;
  conv: string;
  sender: string | null;
  lane: string;
  state: string;
  revision: number;
  seqs: number[];
  why: string | null;
  run: string | null;
  failed: string | null;
  errand: string | null;
  calls: number[];
}
/** X's items, oldest first, with every call each holds. */
const itemsOf = async (t: Tx, agentId: string): Promise<Item[]> =>
  (
    await t.query<Item>(
      `select w.id, w.conversation_id as conv, w.sender_id as sender, w.lane, w.state, w.revision, w.seqs::int[] as seqs, w.expired_why as why, w.run_id as run,
              w.failed_run_id as failed, w.errand_id as errand,
              array(select c.seq::int from external_waiting_calls c where c.item_id = w.id order by c.seq) as calls
         from external_waiting w where w.agent_id = $1 order by w.created_at, w.id`,
      [agentId],
    )
  ).rows;
const noticesOf = async (t: Tx, agentId: string) =>
  (await t.query<{ text: string; pushed: boolean; owner: string }>("select text, pushed, owner_id as owner from external_waiting_notices where agent_id = $1 order by created_at, id", [agentId])).rows;
/** A run with its rows (`external_run_asks`). */
const runOf = async (t: Tx, runId: string) =>
  (
    await t.query<{ status: string; caller: string | null; lane: string; calls: number[]; covers: number; errand: string | null; step: string | null; asks: Array<{ seq: number; kind: string; by: string; rev: number | null; via: string }> }>(
      `select r.status, r.caller_id as caller, r.lane, r.call_seqs::int[] as calls, r.covers_seq::int as covers, r.errand_id as errand, r.errand_step as step,
              coalesce((select json_agg(json_build_object('seq', k.seq::int, 'kind', k.kind, 'by', k.authorised_by, 'rev', k.rev, 'via', k.via) order by k.seq)
                          from external_run_asks k where k.run_id = r.id), '[]') as asks
         from agent_runs r where r.id = $1`,
      [runId],
    )
  ).rows[0]!;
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
/** X's standing now `s` (S1's, on its locked row and in the seam's expression); null: an in-site Agent. */
const standAs = (w: World, s: ExternalStanding | null) => void (s === null ? h.standings.delete(w.x.id) : h.standings.set(w.x.id, s));
/**
 * Releases items as the route does, X's standing `s` (on the row the route holds, and on X's locked row, which the release reads under
 * its lock): the conversations' rows are taken inside.
 */
const release = (t: Tx, w: World, s: ExternalStanding | null, shown: Array<{ id: string; revision: number }>) => {
  standAs(w, s);
  return releaseWaiting(t, w.owner.id, { id: w.x.id, external: s }, realSeam().seam, shown, "release");
};
/** A schedule tick of X's, its standing `s`. */
const releaseAll = (t: Tx, w: World, s: ExternalStanding) => {
  standAs(w, s);
  return releaseAllNow(t, w.owner.id, { id: w.x.id, external: s }, realSeam().seam, "schedule");
};

describe("a call no act covers is KEPT: an item, the owner told at once, the sender's one receipt", () => {
  it("through runs.ts: a member's mention of a subscription Agent is an item (its caller, lane, the call), the owner's notice stored in the exact group line and pushed after commit; the sender reads the neutral receipt", async () => {
    const w = await world();
    const { seam, pushed } = realSeam();
    await withExt(async (t) => {
      h.standings.set(w.x.id, SUBSCRIPTION);
      const mias = await send(t, w.mia, w.g, `${w.at} 帮我查一下`, configWith(seam));
      expect(mias.triggered.runs).toEqual([]);
      expect(await itemsOf(t, w.x.id)).toMatchObject([{ conv: w.g, sender: w.mia.id, lane: "others", state: "open", revision: 1, seqs: [mias.seq], calls: [mias.seq] }]);
      expect(await noticesOf(t, w.x.id)).toEqual([{ text: "米娅 在「外接的群」里找 你的 外接助手", pushed: true, owner: w.owner.id }]);
      // Nothing is pushed inside the transaction; after commit, exactly the stored notice.
      expect(pushed).toEqual([]);
      actOnTriggered(mias.triggered, { announce: () => {}, log: { info: () => {} }, interrupt: () => {}, tell: () => {}, pushAfterCommit: seam.pushAfterCommit });
      expect(pushed).toEqual([{ ownerId: w.owner.id, agentId: w.x.id, itemId: (await itemsOf(t, w.x.id))[0]!.id }]);
      expect(await receiptsFor(t, w.mia.id, w.g)).toEqual([{ seq: mias.seq, agentId: w.x.id, state: "waiting", text: "外接助手 暂时不能自动回复，已告诉 主人甲。" }]);
      // Only the sender reads it: the owner and the other member read none.
      expect([await receiptsFor(t, w.owner.id, w.g), await receiptsFor(t, w.ned.id, w.g)]).toEqual([[], []]);
      expect(await refusalsOf(t, w.x.id)).toEqual([]);
    });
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
      expect(await leaveWaiting(t, callOf(w, { seqs: [seq], caller: others(w.mia), conv: s }), log)).toMatchObject({ outcome: "kept" });
      expect((await noticesOf(t, w.x.id)).map((x) => x.text)).toEqual(["米娅 给 你的 外接助手 留了言"]);
    });
  });
});

describe("append, overflow, the fuse, the minute", () => {
  it("a second call of the same sender there is APPENDED (revision 2, no second notice); another sender's is its own item; another place's its own", async () => {
    const w = await world();
    const { seam } = realSeam();
    await withExt(async (t) => {
      h.standings.set(w.x.id, SUBSCRIPTION);
      const a = await send(t, w.mia, w.g, `${w.at} 第一句`, configWith(seam));
      const b = await send(t, w.mia, w.g, `${w.at} 第二句`, configWith(seam));
      const c = await send(t, w.ned, w.g, `${w.at} 我也问`, configWith(seam));
      expect((await itemsOf(t, w.x.id)).map((i) => [i.sender, i.revision, i.seqs])).toEqual([
        [w.mia.id, 2, [a.seq, b.seq]],
        [w.ned.id, 1, [c.seq]],
      ]);
      expect(await noticesOf(t, w.x.id)).toHaveLength(2);
      expect(b.triggered.waiting ?? []).toEqual([]);
      expect((await receiptsFor(t, w.mia.id, w.g)).map((r) => r.seq)).toEqual([a.seq, b.seq]);
    });
  });

  it("an append is news to the owner once the item's last notice is older than 10 minutes: within them nothing more; after them a notice stored in the exact copy and pushed after commit", async () => {
    const w = await world();
    const { seam, pushed } = realSeam();
    await withExt(async (t) => {
      h.standings.set(w.x.id, SUBSCRIPTION);
      const first = await send(t, w.mia, w.g, `${w.at} 第一句`, configWith(seam));
      const soon = await send(t, w.mia, w.g, `${w.at} 紧接着`, configWith(seam));
      expect([first.triggered.waiting?.length, soon.triggered.waiting]).toEqual([1, undefined]);
      await t.query("update external_waiting_notices set created_at = now() - interval '11 minutes' where agent_id = $1", [w.x.id]);
      const later = await send(t, w.mia, w.g, `${w.at} 过了一阵`, configWith(seam));
      const [item] = await itemsOf(t, w.x.id);
      expect(item).toMatchObject({ revision: 3, calls: [first.seq, soon.seq, later.seq] });
      expect((await noticesOf(t, w.x.id)).map((n) => [n.text, n.pushed])).toEqual([
        ["米娅 在「外接的群」里找 你的 外接助手", true],
        ["米娅 在「外接的群」里找 你的 外接助手", true],
      ]);
      actOnTriggered(later.triggered, { announce: () => {}, log: { info: () => {} }, interrupt: () => {}, tell: () => {}, pushAfterCommit: seam.pushAfterCommit });
      expect(pushed).toEqual([{ ownerId: w.owner.id, agentId: w.x.id, itemId: item!.id }]);
    });
  });

  it("overflow: an item asks its NEWEST 20 calls; every call stays recorded (history), the receipt on each", async () => {
    const w = await world();
    await withExt(async (t) => {
      const seqs: number[] = [];
      for (let i = 0; i < ITEM_CALLS + 3; i++) {
        const seq = await say(t, w.g, w.mia.id, `第${i}句`);
        seqs.push(seq);
        await leaveWaiting(t, callOf(w, { seqs: [seq], caller: others(w.mia) }), log);
      }
      const [item] = await itemsOf(t, w.x.id);
      expect(item).toMatchObject({ revision: ITEM_CALLS + 3, seqs: seqs.slice(-ITEM_CALLS), calls: seqs });
      expect((await receiptsFor(t, w.mia.id, w.g)).length).toBe(ITEM_CALLS + 3);
    });
  });

  it("overflow across a digit boundary (seqs 89 … 110): a release asks the NEWEST 20 by number, never by text (100 … 110 are asked, 89 and 90 are not)", async () => {
    const w = await world();
    await withExt(async (t) => {
      await t.query("update conversations set seq = 88 where id = $1", [w.g]);
      const seqs: number[] = [];
      for (let i = 0; i < ITEM_CALLS + 2; i++) {
        const seq = await say(t, w.g, w.mia.id, `第${i}句`);
        seqs.push(seq);
        await leaveWaiting(t, callOf(w, { seqs: [seq], caller: others(w.mia) }), log);
      }
      expect([seqs[0], seqs.at(-1)]).toEqual([89, 110]);
      const [item] = await itemsOf(t, w.x.id);
      const out = await release(t, w, SUBSCRIPTION, [{ id: item!.id, revision: item!.revision }]);
      const run = await runOf(t, out.queued[0]!.run.id);
      expect(run.asks.map((a) => a.seq)).toEqual(seqs.slice(-ITEM_CALLS));
      expect(run.calls).toEqual(seqs.slice(-ITEM_CALLS));
      expect((await t.query("select seqs::int[] as seqs from external_release_items where item_id = $1", [item!.id])).rows).toEqual([{ seqs: seqs.slice(-ITEM_CALLS) }]);
    });
  });

  it(`the far fuse: at ${OPEN_ITEMS_FUSE} open items a new one is not made for a fresh call — through runs.ts the call is a refusal row too_often for its sender, and the log says the fuse tripped; an append to an open item is still kept; a CONVERTED call (accepted already) is kept, no refusal`, async () => {
    const w = await world();
    const { seam, warns } = realSeam();
    await withExt(async (t) => {
      h.standings.set(w.x.id, SUBSCRIPTION);
      const first = await send(t, w.ned, w.g, `${w.at} 先来的`, configWith(seam));
      // 199 more open items of X, each of its own sender (the one-open-per-key index in place).
      await t.query(
        `with p as (insert into principals (kind, handle, display_name, owner_id)
                    select 'agent', 'wf' || $6 || g, '某', $2 from generate_series(1, $5) g returning id)
         insert into external_waiting (agent_id, owner_id, conversation_id, sender_id, lane, seqs, expires_at)
         select $1, $2, $3, p.id, 'others', array[$4::bigint], now() + interval '7 days' from p`,
        [w.x.id, w.owner.id, w.g, first.seq, OPEN_ITEMS_FUSE - 1, w.tag],
      );
      const mias = await send(t, w.mia, w.g, `${w.at} 第201个`, configWith(seam));
      expect(await refusalsOf(t, w.x.id)).toEqual([{ seq: mias.seq, reason: "too_often" }]);
      expect((await itemsOf(t, w.x.id)).filter((i) => i.sender === w.mia.id)).toEqual([]);
      expect(warns).toEqual([expect.objectContaining({ metric: "external_waiting_fuse", open: OPEN_ITEMS_FUSE })]);
      const again = await send(t, w.ned, w.g, `${w.at} 再补一句`, configWith(seam));
      expect((await itemsOf(t, w.x.id)).find((i) => i.sender === w.ned.id)!.calls).toEqual([first.seq, again.seq]);
      // A run's rows that leave it at the offer (here: mia's call, accepted before): kept as a new item past the fuse, nobody refused.
      const late = await say(t, w.g, w.mia.id, "早先的");
      expect(await leaveWaiting(t, callOf(w, { seqs: [late], caller: others(w.mia), converted: true }), log)).toMatchObject({ outcome: "kept" });
      expect((await itemsOf(t, w.x.id)).find((i) => i.sender === w.mia.id)).toMatchObject({ state: "open", calls: [late] });
      expect(await refusalsOf(t, w.x.id)).toEqual([{ seq: mias.seq, reason: "too_often" }]);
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
      expect((await itemsOf(t, w.x.id))[0]!.calls).toEqual([s1, first.seq]);
      // A minute later it counts nothing.
      await t.query("update external_waiting_calls set created_at = now() - interval '61 seconds' where caller_id = $1", [w.mia.id]);
      expect(await appendsLastMinute(t, w.mia.id)).toBe(0);
    });
  });

  it("the owner's notices are folded: a sender's second item within 10 minutes is stored, not pushed; past six pushed notices of the Agent in an hour the notice is the fold line, not pushed", async () => {
    const w = await world();
    await withExt(async (t) => {
      const e = await seedErrand(app, { a: w.owner, b: w.mia, state: "open", x: w.x.id });
      const inGroup = await leaveWaiting(t, callOf(w, { seqs: [await say(t, w.g, w.mia.id)], caller: others(w.mia) }), log);
      const elsewhere = await leaveWaiting(t, callOf(w, { seqs: [await say(t, e.s!, w.mia.id)], caller: others(w.mia), conv: e.s! }), log);
      expect([inGroup, elsewhere].map((r) => r.outcome === "kept" && r.notice !== null)).toEqual([true, false]);
      // Five more pushed notices of X in the last hour (other senders): six.
      await t.query(
        "insert into external_waiting_notices (item_id, owner_id, agent_id, sender_id, text, pushed) select (select id from external_waiting where agent_id = $1 limit 1), $2, $1, null, 'x', true from generate_series(1, 5)",
        [w.x.id, w.owner.id],
      );
      const ned = await leaveWaiting(t, callOf(w, { seqs: [await say(t, w.g, w.ned.id)], caller: others(w.ned) }), log);
      expect(ned).toEqual({ outcome: "kept", notice: null });
      expect((await noticesOf(t, w.x.id)).at(-1)).toEqual({ text: "3 人给 你的 外接助手 留了言", pushed: false, owner: w.owner.id });
    });
  });
});

describe("让它处理: exactly the items shown at the revisions shown, as the owner's recorded act", () => {
  it("a release makes ONE run per item with the item's caller and lane, asked exactly its calls by owner_release rows signed by the owner at the revision shown; the item is claimed; the release is on record", async () => {
    const w = await world();
    await withExt(async (t) => {
      const a = await say(t, w.g, w.mia.id);
      const b = await say(t, w.g, w.mia.id);
      await leaveWaiting(t, callOf(w, { seqs: [a], caller: others(w.mia) }), log);
      await leaveWaiting(t, callOf(w, { seqs: [b], caller: others(w.mia), via: "agent" }), log);
      const [item] = await itemsOf(t, w.x.id);
      const out = await release(t, w, SUBSCRIPTION, [{ id: item!.id, revision: 2 }]);
      expect(out.items).toEqual([{ id: item!.id, outcome: "queued", runId: out.queued[0]!.run.id }]);
      expect(await runOf(t, out.queued[0]!.run.id)).toEqual({
        status: "queued",
        caller: w.mia.id,
        lane: "others",
        calls: [a, b],
        covers: b,
        errand: null,
        step: null,
        asks: [
          { seq: a, kind: "owner_release", by: w.owner.id, rev: 2, via: "human" },
          { seq: b, kind: "owner_release", by: w.owner.id, rev: 2, via: "agent" },
        ],
      });
      expect(await itemsOf(t, w.x.id)).toMatchObject([{ state: "claimed", run: out.queued[0]!.run.id, revision: 2 }]);
      expect((await t.query("select 1 from external_releases rl join external_release_items ri on ri.release_id = rl.id where rl.owner_id = $1 and rl.act = 'release' and ri.run_id = $2", [w.owner.id, out.queued[0]!.run.id])).rowCount).toBe(1);
      // The receipt stays while it is being answered.
      expect((await receiptsFor(t, w.mia.id, w.g)).map((r) => r.state)).toEqual(["waiting", "waiting"]);
    });
  });

  it("RACING APPEND: shown at revision 1, a call appended since (revision 2) is NOT released — it waits as a new open item; a call arriving while the item is claimed opens a new item and never changes the claimed one's revision", async () => {
    const w = await world();
    await withExt(async (t) => {
      const a = await say(t, w.g, w.mia.id);
      await leaveWaiting(t, callOf(w, { seqs: [a], caller: others(w.mia) }), log);
      const shown = (await itemsOf(t, w.x.id))[0]!;
      const b = await say(t, w.g, w.mia.id);
      await leaveWaiting(t, callOf(w, { seqs: [b], caller: others(w.mia) }), log);
      const out = await release(t, w, SUBSCRIPTION, [{ id: shown.id, revision: shown.revision }]);
      expect((await runOf(t, out.queued[0]!.run.id)).asks.map((x) => [x.seq, x.rev])).toEqual([[a, 1]]);
      // Asked a alone, but SHOWN through b: the call still waiting stays in the run's history (the ask is narrowed, never the context).
      expect(await runOf(t, out.queued[0]!.run.id)).toMatchObject({ calls: [a], covers: b });
      // What the act is recorded as authorising, and what the claimed item asks: a alone.
      expect((await t.query("select revision, seqs::int[] as seqs from external_release_items where item_id = $1", [shown.id])).rows).toEqual([{ revision: 1, seqs: [a] }]);
      expect((await itemsOf(t, w.x.id))[0]!.seqs).toEqual([a]);
      // The claimed item at 3: the split changed what it holds, so a new revision above the 2 it had (never back to the 1 shown).
      expect((await itemsOf(t, w.x.id)).map((i) => [i.state, i.revision, i.calls])).toEqual([
        ["claimed", 3, [a]],
        ["open", 1, [b]],
      ]);
      const c = await say(t, w.g, w.mia.id);
      await leaveWaiting(t, callOf(w, { seqs: [c], caller: others(w.mia) }), log);
      expect((await itemsOf(t, w.x.id)).map((i) => [i.state, i.revision, i.calls])).toEqual([
        ["claimed", 3, [a]],
        ["open", 2, [b, c]],
      ]);
      // A revision never shown, an item not open: nothing.
      const open = (await itemsOf(t, w.x.id))[1]!;
      expect((await release(t, w, SUBSCRIPTION, [{ id: open.id, revision: 3 }, { id: shown.id, revision: 1 }])).items.map((i) => i.outcome)).toEqual(["stale", "gone"]);
    });
  });

  it("仅主人 binds EVERY release: in the owner_only and unconfined forms 让它处理, 全部让它处理 and a schedule tick are refused 409 owner_only and nothing changes; not bound → 409 agent_offline; 忽略 is allowed in every form", async () => {
    const w = await world();
    await withExt(async (t) => {
      await leaveWaiting(t, callOf(w, { seqs: [await say(t, w.g, w.mia.id)], caller: others(w.mia) }), log);
      const [item] = await itemsOf(t, w.x.id);
      for (const s of [OWNER_ONLY, UNCONFINED]) {
        expect(await appError(t, () => release(t, w, s, [{ id: item!.id, revision: 1 }]))).toEqual([409, "owner_only"]);
        expect(await appError(t, () => release(t, w, s, []))).toEqual([409, "owner_only"]);
        expect(await appError(t, () => releaseAll(t, w, s))).toEqual([409, "owner_only"]);
      }
      expect(await appError(t, () => release(t, w, standing({ bound: false }), [{ id: item!.id, revision: 1 }]))).toEqual([409, "agent_offline"]);
      expect(await itemsOf(t, w.x.id)).toMatchObject([{ state: "open", run: null }]);
      expect((await t.query("select 1 from external_releases where agent_id = $1", [w.x.id])).rowCount).toBe(0);
      expect((await dismissWaiting(t, w.owner.id, w.x.id, [{ id: item!.id, revision: 1 }])).items).toEqual([{ id: item!.id, outcome: "dismissed", runId: null }]);
    });
  });

  it("a schedule tick releases every open item at its revision then, by owner_schedule rows", async () => {
    const w = await world();
    await withExt(async (t) => {
      const a = await say(t, w.g, w.mia.id);
      await leaveWaiting(t, callOf(w, { seqs: [a], caller: others(w.mia) }), log);
      const out = await releaseAll(t, w, SUBSCRIPTION);
      expect((await runOf(t, out.queued[0]!.run.id)).asks).toEqual([{ seq: a, kind: "owner_schedule", by: w.owner.id, rev: 1, via: "human" }]);
    });
  });

  it("only another owner's Agent's items are not the owner's: someone else's ids are `gone`; another owner's Agent → 404 and no release recorded; an in-site Agent (no standing, or no seam) has none", async () => {
    const w = await world();
    const v = await world();
    await withExt(async (t) => {
      await leaveWaiting(t, callOf(w, { seqs: [await say(t, w.g, w.mia.id)], caller: others(w.mia) }), log);
      const [item] = await itemsOf(t, w.x.id);
      h.standings.set(v.x.id, SUBSCRIPTION);
      expect((await releaseWaiting(t, v.owner.id, { id: v.x.id, external: SUBSCRIPTION }, realSeam().seam, [{ id: item!.id, revision: 1 }], "release")).items[0]!.outcome).toBe("gone");
      expect(await appError(t, () => releaseWaiting(t, v.owner.id, { id: w.x.id, external: SUBSCRIPTION }, realSeam().seam, [{ id: item!.id, revision: 1 }], "release"))).toEqual([404, "not_found"]);
      expect(await appError(t, () => releaseWaiting(t, v.owner.id, { id: w.x.id, external: SUBSCRIPTION }, realSeam().seam, [], "release"))).toEqual([404, "not_found"]);
      expect((await release(t, w, null, [{ id: item!.id, revision: 1 }])).items[0]!.outcome).toBe("gone");
      expect((await releaseWaiting(t, w.owner.id, { id: w.x.id }, undefined, [{ id: item!.id, revision: 1 }], "release")).items[0]!.outcome).toBe("gone");
      // A schedule tick of an in-site Agent (decided from the row held): nothing.
      expect(await releaseAllNow(t, w.owner.id, { id: w.x.id, external: null }, realSeam().seam)).toEqual({ items: [], queued: [] });
      expect(await itemsOf(t, w.x.id)).toMatchObject([{ state: "open" }]);
      expect((await t.query("select 1 from external_releases where agent_id in ($1, $2)", [w.x.id, v.x.id])).rowCount).toBe(0);
    });
  });

  it("paused or deleted, read under the Agent's row: 让它处理 and a schedule tick are refused 409 agent_paused / agent_deleted, nothing written", async () => {
    const w = await world();
    await withExt(async (t) => {
      await leaveWaiting(t, callOf(w, { seqs: [await say(t, w.g, w.mia.id)], caller: others(w.mia) }), log);
      const [item] = await itemsOf(t, w.x.id);
      await t.query("update agents set paused = true where principal_id = $1", [w.x.id]);
      expect(await appError(t, () => release(t, w, SUBSCRIPTION, [{ id: item!.id, revision: 1 }]))).toEqual([409, "agent_paused"]);
      expect(await appError(t, () => releaseAll(t, w, SUBSCRIPTION))).toEqual([409, "agent_paused"]);
      await t.query("update agents set paused = false, deleted_at = now() where principal_id = $1", [w.x.id]);
      expect(await appError(t, () => release(t, w, SUBSCRIPTION, [{ id: item!.id, revision: 1 }]))).toEqual([409, "agent_deleted"]);
      expect(await appError(t, () => releaseAll(t, w, SUBSCRIPTION))).toEqual([409, "agent_deleted"]);
      expect(await itemsOf(t, w.x.id)).toMatchObject([{ state: "open", run: null }]);
      expect((await t.query("select 1 from external_releases where agent_id = $1", [w.x.id])).rowCount).toBe(0);
    });
  });

  it("the table binds an owner_release row to its release: on a run no release authorised, at another revision, of a seq not released, or as another act, the table itself refuses (084's trigger) — the writer passing it; the release's own pair is taken", async () => {
    const w = await world();
    await withExt(async (t) => {
      const a = await say(t, w.g, w.mia.id);
      const b = await say(t, w.g, w.mia.id);
      await leaveWaiting(t, callOf(w, { seqs: [a], caller: others(w.mia) }), log);
      const [item] = await itemsOf(t, w.x.id);
      const run = (await release(t, w, SUBSCRIPTION, [{ id: item!.id, revision: 1 }])).queued[0]!.run.id;
      // A queued run of X's no release made (in X's own conversation: the group's one active run is the released one).
      const forged = (
        await t.query<{ id: string }>(
          `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, covers_seq, triggered_by, caller_id, lane, asker_ids, call_seqs)
           values ('reply', $1, $2, $3, 'queued', 1, 'human', $4, 'others', array[$4::uuid], array[1::bigint]) returning id`,
          [w.x.conversationId, w.x.id, w.owner.id, w.mia.id],
        )
      ).rows[0]!.id;
      const raw = (runId: string, conv: string, seq: number, rev: number | null, kind = "owner_release") =>
        t.query(
          `insert into external_run_asks (run_id, conversation_id, seq, rev, kind, authorised_by, caller_id, lane, via) values ($1, $2, $3, $4, $5, $6, $7, 'others', 'human')`,
          [runId, conv, seq, rev, kind, w.owner.id, w.mia.id],
        );
      const evidence = /a release's row no release of its run authorised/;
      expect(await throwsWith(t, () => raw(forged, w.x.conversationId, a, 1))).toMatch(evidence);
      const row: Ask = { seq: a, rev: 1, kind: "owner_release", authorisedBy: w.owner.id, caller: others(w.mia), via: "human", errand: null };
      expect(await throwsWith(t, () => writeAsks(t, forged, [row], "new"))).toMatch(evidence);
      // The released run: a seq it did not release is refused; so is the schedule's kind on a release's run.
      expect(await throwsWith(t, () => raw(run, w.g, b, 1))).toMatch(evidence);
      const releaseOf = async (runId: string, seqs: number[]) => {
        const rel = (await t.query<{ id: string }>("insert into external_releases (owner_id, agent_id, act) values ($1, $2, 'release') returning id", [w.owner.id, w.x.id])).rows[0]!.id;
        await t.query("insert into external_release_items (release_id, item_id, revision, seqs, covers_seq, run_id) values ($1, $2, 1, $3::bigint[], $4, $5)", [rel, item!.id, seqs, Math.max(...seqs), runId]);
      };
      // The group's item released "for" a run in X's OWN conversation: the evidence does not cross conversations.
      await releaseOf(forged, [a]);
      expect(await throwsWith(t, () => raw(forged, w.x.conversationId, a, 1))).toMatch(evidence);
      // A run of X in the group (the released one done): the item's own pair is taken; another revision, another act, or a seq the release
      // names that is not one of the item's calls, refused.
      await t.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [run]);
      const inGroup = (
        await t.query<{ id: string }>(
          `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, covers_seq, triggered_by, caller_id, lane, asker_ids, call_seqs)
           values ('reply', $1, $2, $3, 'queued', $5, 'human', $4, 'others', array[$4::uuid], array[$5::bigint, $6::bigint]) returning id`,
          [w.g, w.x.id, w.owner.id, w.mia.id, a, b],
        )
      ).rows[0]!.id;
      await releaseOf(inGroup, [a, b]);
      expect(await throwsWith(t, () => raw(inGroup, w.g, a, 2))).toMatch(evidence);
      expect(await throwsWith(t, () => raw(inGroup, w.g, a, 1, "owner_schedule"))).toMatch(evidence);
      expect(await throwsWith(t, () => raw(inGroup, w.g, b, 1))).toMatch(evidence);
      // The call's revision: a call the item took AFTER the revision released (here: at 2) is not what revision 1 held — refused.
      await t.query("update external_waiting_calls set revision = 2 where item_id = $1 and seq = $2", [item!.id, a]);
      expect(await throwsWith(t, () => raw(inGroup, w.g, a, 1))).toMatch(evidence);
      await t.query("update external_waiting_calls set revision = 1 where item_id = $1 and seq = $2", [item!.id, a]);
      expect(await throwsWith(t, () => raw(inGroup, w.g, a, 1))).toBeNull();
    });
  });
});

describe("a released item's run, its end, and the one active run of a pair", () => {
  it("pending: with the Agent's run there active, the release is recorded and its run is made when that run ends (`startPendingIn`)", async () => {
    const w = await world();
    const { seam } = realSeam();
    await withExt(async (t) => {
      h.standings.set(w.x.id, SUBSCRIPTION);
      const owners = await send(t, w.owner, w.g, `${w.at} 你看看`, configWith(seam));
      expect(owners.triggered.runs).toHaveLength(1);
      const a = await say(t, w.g, w.mia.id);
      await leaveWaiting(t, callOf(w, { seqs: [a], caller: others(w.mia) }), log);
      const [item] = await itemsOf(t, w.x.id);
      const out = await release(t, w, SUBSCRIPTION, [{ id: item!.id, revision: 1 }]);
      expect(out).toEqual({ items: [{ id: item!.id, outcome: "pending", runId: null }], queued: [] });
      expect(await startPendingIn(t, w.x.id, w.g)).toBeNull();
      await t.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [owners.triggered.runs[0]!.run.id]);
      await lockConversation(t, w.g);
      const made = await startPendingIn(t, w.x.id, w.g);
      expect((await runOf(t, made!.run.id)).asks).toEqual([{ seq: a, kind: "owner_release", by: w.owner.id, rev: 1, via: "human" }]);
    });
  });

  it("posted → handled (the receipt gone: the reply is there); failed → the item waits again with 重试 at revision + 1: a delayed duplicate of the first press (revision 1) makes NO second run; 重试 of what is shown now does", async () => {
    const w = await world();
    await withExt(async (t) => {
      const a = await say(t, w.g, w.mia.id);
      await leaveWaiting(t, callOf(w, { seqs: [a], caller: others(w.mia) }), log);
      const [item] = await itemsOf(t, w.x.id);
      const run1 = (await release(t, w, SUBSCRIPTION, [{ id: item!.id, revision: 1 }])).queued[0]!.run.id;
      await t.query("update agent_runs set status = 'failed', error = 'agent_lost', finished_at = now() where id = $1", [run1]);
      expect(await settleWaitingRun(t, run1, "failed")).toBe(1);
      expect(await itemsOf(t, w.x.id)).toMatchObject([{ state: "open", revision: 2, run: null, failed: run1, calls: [a] }]);
      const runsOfX = async () => (await t.query("select id from agent_runs where agent_id = $1", [w.x.id])).rowCount;
      const before = await runsOfX();
      expect(await release(t, w, SUBSCRIPTION, [{ id: item!.id, revision: 1 }])).toEqual({ items: [{ id: item!.id, outcome: "stale", runId: null }], queued: [] });
      expect(await runsOfX()).toBe(before);
      expect(await itemsOf(t, w.x.id)).toMatchObject([{ state: "open", revision: 2, run: null }]);
      const run2 = (await release(t, w, SUBSCRIPTION, [{ id: item!.id, revision: 2 }])).queued[0]!.run.id;
      expect((await runOf(t, run2)).asks).toEqual([{ seq: a, kind: "owner_release", by: w.owner.id, rev: 2, via: "human" }]);
      await t.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [run2]);
      expect(await settleWaitingRun(t, run2, "done")).toBe(1);
      expect(await itemsOf(t, w.x.id)).toMatchObject([{ state: "handled" }]);
      expect(await receiptsFor(t, w.mia.id, w.g)).toEqual([]);
      // Any other run's end touches nothing.
      expect(await settleWaitingRun(t, run2, "failed")).toBe(0);
    });
  });

  it("REVISIONS NEVER GO BACK: shown at 3, a delayed press of 1 splits it; the split-off part is ignored, the run fails, a call is appended — the old press of 3 authorises NOTHING (stale, no run); a double press makes one run; the table refuses a lower revision", async () => {
    const w = await world();
    await withExt(async (t) => {
      const [a, b, c] = [await say(t, w.g, w.mia.id), await say(t, w.g, w.mia.id), await say(t, w.g, w.mia.id)];
      for (const s of [a, b, c]) await leaveWaiting(t, callOf(w, { seqs: [s], caller: others(w.mia) }), log);
      const [item] = await itemsOf(t, w.x.id);
      expect(item).toMatchObject({ state: "open", revision: 3, calls: [a, b, c] });
      const revisions: number[] = [3];
      const rev = async () => {
        const r = (await t.query<{ revision: number }>("select revision from external_waiting where id = $1", [item!.id])).rows[0]!.revision;
        revisions.push(r);
        return r;
      };
      // A delayed press of revision 1: a alone is claimed; b and c leave for a new item.
      const run1 = (await release(t, w, SUBSCRIPTION, [{ id: item!.id, revision: 1 }])).queued[0]!.run.id;
      const split = (await itemsOf(t, w.x.id)).find((i) => i.id !== item!.id)!;
      expect(split).toMatchObject({ state: "open", calls: [b, c] });
      await rev();
      expect(await dismissWaiting(t, w.owner.id, w.x.id, [{ id: split.id, revision: split.revision }])).toMatchObject({ items: [{ outcome: "dismissed" }] });
      await t.query("update agent_runs set status = 'failed', error = 'agent_lost', finished_at = now() where id = $1", [run1]);
      await settleWaitingRun(t, run1, "failed");
      await rev();
      const d = await say(t, w.g, w.mia.id, "一条主人从没看过的");
      await leaveWaiting(t, callOf(w, { seqs: [d], caller: others(w.mia) }), log);
      const now = await rev();
      expect(await itemsOf(t, w.x.id)).toContainEqual(expect.objectContaining({ id: item!.id, state: "open", calls: [a, d] }));
      // Every revision issued is above the one before: 3 named {a, b, c} and names it for ever.
      for (let i = 1; i < revisions.length; i++) expect(revisions[i]!).toBeGreaterThan(revisions[i - 1]!);
      const runsOfX = async () => (await t.query("select id from agent_runs where agent_id = $1", [w.x.id])).rowCount;
      const before = await runsOfX();
      expect((await release(t, w, SUBSCRIPTION, [{ id: item!.id, revision: 3 }])).items).toEqual([{ id: item!.id, outcome: "stale", runId: null }]);
      expect(await runsOfX()).toBe(before);
      expect(await itemsOf(t, w.x.id)).toContainEqual(expect.objectContaining({ id: item!.id, state: "open", calls: [a, d] }));
      // A double press of what is shown now: one run, asked exactly a and d; the second press finds it gone.
      const twice = await release(t, w, SUBSCRIPTION, [
        { id: item!.id, revision: now },
        { id: item!.id, revision: now },
      ]);
      expect(twice.queued).toHaveLength(1);
      expect((await runOf(t, twice.queued[0]!.run.id)).asks.map((x) => [x.seq, x.rev])).toEqual([
        [a, now],
        [d, now],
      ]);
      expect((await release(t, w, SUBSCRIPTION, [{ id: item!.id, revision: now }])).items[0]!.outcome).toBe("gone");
      expect(await runsOfX()).toBe(before! + 1);
      // The table itself: an item's revision never goes back.
      expect(await throwsWith(t, () => t.query("update external_waiting set revision = 1 where id = $1", [item!.id]))).toMatch(/a revision never goes back/);
    });
  });

  it("failed while a newer item of the same key waits: the two MERGE into the newer (calls united, revision + 1), so a release at the revision shown before does not take the merged calls", async () => {
    const w = await world();
    await withExt(async (t) => {
      const a = await say(t, w.g, w.mia.id);
      await leaveWaiting(t, callOf(w, { seqs: [a], caller: others(w.mia) }), log);
      const [first] = await itemsOf(t, w.x.id);
      const run = (await release(t, w, SUBSCRIPTION, [{ id: first!.id, revision: 1 }])).queued[0]!.run.id;
      const b = await say(t, w.g, w.mia.id);
      await leaveWaiting(t, callOf(w, { seqs: [b], caller: others(w.mia) }), log);
      const newer = (await itemsOf(t, w.x.id))[1]!;
      expect(newer).toMatchObject({ state: "open", revision: 1, calls: [b] });
      await t.query("update agent_runs set status = 'failed', error = 'agent_lost', finished_at = now() where id = $1", [run]);
      await settleWaitingRun(t, run, "failed");
      expect((await itemsOf(t, w.x.id)).map((i) => [i.id, i.state, i.revision, i.calls, i.failed])).toEqual([
        [first!.id, "merged", 1, [], null],
        [newer.id, "open", 2, [a, b], run],
      ]);
      // The owner had seen the newer at revision 1: releasing that takes b alone; a waits on.
      const out = await release(t, w, SUBSCRIPTION, [{ id: newer.id, revision: 1 }]);
      expect((await runOf(t, out.queued[0]!.run.id)).asks.map((x) => x.seq)).toEqual([b]);
      expect((await itemsOf(t, w.x.id)).filter((i) => i.state === "open").map((i) => i.calls)).toEqual([[a]]);
    });
  });

  it("a released item's rows that leave its run at the offer (the form dropped to 仅主人 meanwhile) REOPEN that item — one item of those calls, never a second; the run ends cancelled", async () => {
    const w = await world();
    const { seam } = realSeam();
    await withExt(async (t) => {
      h.standings.set(w.x.id, SUBSCRIPTION);
      const a = await say(t, w.g, w.mia.id);
      await leaveWaiting(t, callOf(w, { seqs: [a], caller: others(w.mia) }), log);
      const [item] = await itemsOf(t, w.x.id);
      const run = (await release(t, w, SUBSCRIPTION, [{ id: item!.id, revision: 1 }])).queued[0]!.run.id;
      h.standings.set(w.x.id, OWNER_ONLY);
      const offer = await offerRun(t, run, OWNER_ONLY, configWith(seam));
      expect(offer.offer).toBeNull();
      expect((await runOf(t, run)).status).toBe("cancelled");
      expect(await itemsOf(t, w.x.id)).toMatchObject([{ id: item!.id, state: "open", revision: 2, calls: [a], run: null }]);
      expect(await settleWaitingRun(t, run, "cancelled")).toBe(0);
      // The press that made the run that left is spent: its revision releases nothing.
      h.standings.set(w.x.id, SUBSCRIPTION);
      expect((await release(t, w, SUBSCRIPTION, [{ id: item!.id, revision: 1 }])).items[0]!.outcome).toBe("stale");
    });
  });
});

describe("expiry: never silently unanswered", () => {
  it("an item seven days past its newest call expires: its sender reads 「{主人} 7 天内没有处理这条留言，{Agent} 不会回复它了。」; an ignored one keeps the neutral line until then, and reads the same after", async () => {
    const w = await world();
    await withExt(async (t) => {
      const a = await say(t, w.g, w.mia.id);
      const b = await say(t, w.g, w.ned.id);
      await leaveWaiting(t, callOf(w, { seqs: [a], caller: others(w.mia) }), log);
      await leaveWaiting(t, callOf(w, { seqs: [b], caller: others(w.ned) }), log);
      const [mias, neds] = await itemsOf(t, w.x.id);
      await dismissWaiting(t, w.owner.id, w.x.id, [{ id: neds!.id, revision: 1 }]);
      expect(await expireWaiting(t)).toBe(0);
      expect((await receiptsFor(t, w.ned.id, w.g))[0]!.text).toBe("外接助手 暂时不能自动回复，已告诉 主人甲。");
      await t.query("update external_waiting set expires_at = now() - interval '1 second' where agent_id = $1", [w.x.id]);
      expect(await expireWaiting(t)).toBe(1);
      expect((await itemsOf(t, w.x.id)).map((i) => [i.id, i.state, i.why])).toEqual([
        [mias!.id, "expired", "days"],
        [neds!.id, "dismissed", null],
      ]);
      const line = "主人甲 7 天内没有处理这条留言，外接助手 不会回复它了。";
      expect(await receiptsFor(t, w.mia.id, w.g)).toEqual([{ seq: a, agentId: w.x.id, state: "expired", text: line }]);
      expect(await receiptsFor(t, w.ned.id, w.g)).toEqual([{ seq: b, agentId: w.x.id, state: "expired", text: line }]);
      // An expired item is released by nothing.
      expect((await release(t, w, SUBSCRIPTION, [{ id: mias!.id, revision: 1 }])).items[0]!.outcome).toBe("gone");
    });
  });

  it("the seven days are checked under the item's lock, not only by the sweep: a release of a lapsed item expires it (no run, the sender reads the expiry line); a call for a lapsed item expires it and opens a NEW item, never renewing it", async () => {
    const w = await world();
    await withExt(async (t) => {
      const a = await say(t, w.g, w.mia.id);
      await leaveWaiting(t, callOf(w, { seqs: [a], caller: others(w.mia) }), log);
      const [first] = await itemsOf(t, w.x.id);
      await t.query("update external_waiting set expires_at = now() - interval '1 second' where id = $1", [first!.id]);
      const b = await say(t, w.g, w.mia.id);
      await leaveWaiting(t, callOf(w, { seqs: [b], caller: others(w.mia) }), log);
      expect((await itemsOf(t, w.x.id)).map((i) => [i.id === first!.id, i.state, i.why, i.revision, i.calls])).toEqual([
        [true, "expired", "days", 1, [a]],
        [false, "open", null, 1, [b]],
      ]);
      expect((await receiptsFor(t, w.mia.id, w.g)).map((r) => [r.seq, r.state])).toEqual([
        [a, "expired"],
        [b, "waiting"],
      ]);
      const second = (await itemsOf(t, w.x.id))[1]!;
      await t.query("update external_waiting set expires_at = now() - interval '1 second' where id = $1", [second.id]);
      expect(await release(t, w, SUBSCRIPTION, [{ id: second.id, revision: 1 }])).toEqual({ items: [{ id: second.id, outcome: "expired", runId: null }], queued: [] });
      expect((await t.query("select 1 from agent_runs where agent_id = $1 and conversation_id = $2", [w.x.id, w.g])).rowCount).toBe(0);
      expect((await receiptsFor(t, w.mia.id, w.g)).map((r) => r.state)).toEqual(["expired", "expired"]);
    });
  });

  it("a claim whose run ended without its end reaching the 留言 (a pause's bulk cancel) is settled by the sweep's recovery: cancelled → waits again with 重试; done → handled — never claimed for good", async () => {
    const w = await world();
    await withExt(async (t) => {
      const a = await say(t, w.g, w.mia.id);
      const b = await say(t, w.g, w.ned.id);
      await leaveWaiting(t, callOf(w, { seqs: [a], caller: others(w.mia) }), log);
      const [mias] = await itemsOf(t, w.x.id);
      const run1 = (await release(t, w, SUBSCRIPTION, [{ id: mias!.id, revision: 1 }])).queued[0]!.run.id;
      await t.query("update agent_runs set status = 'cancelled', finished_at = now() where id = $1", [run1]);
      expect(await settleEndedRuns(t)).toBe(1);
      expect(await itemsOf(t, w.x.id)).toMatchObject([{ id: mias!.id, state: "open", revision: 2, run: null, failed: run1 }]);
      await leaveWaiting(t, callOf(w, { seqs: [b], caller: others(w.ned) }), log);
      const neds = (await itemsOf(t, w.x.id))[1]!;
      const run2 = (await release(t, w, SUBSCRIPTION, [{ id: neds.id, revision: 1 }])).queued[0]!.run.id;
      await t.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [run2]);
      expect(await settleEndedRuns(t)).toBe(1);
      expect((await itemsOf(t, w.x.id)).map((i) => i.state)).toEqual(["open", "handled"]);
      expect(await settleEndedRuns(t)).toBe(0);
    });
  });

  it("an append moves the expiry to seven days after the newest call", async () => {
    const w = await world();
    await withExt(async (t) => {
      await leaveWaiting(t, callOf(w, { seqs: [await say(t, w.g, w.mia.id)], caller: others(w.mia) }), log);
      await t.query("update external_waiting set expires_at = now() + interval '1 hour' where agent_id = $1", [w.x.id]);
      await leaveWaiting(t, callOf(w, { seqs: [await say(t, w.g, w.mia.id)], caller: others(w.mia) }), log);
      const { rows } = await t.query<{ days: number }>("select extract(epoch from expires_at - now()) / 86400 as days from external_waiting where agent_id = $1", [w.x.id]);
      expect(Number(rows[0]!.days)).toBeCloseTo(7, 3);
    });
  });
});

describe("errand items: the identity kept, released unchanged; expired with the errand, its owed marker cleared", () => {
  /** X's errand with mia's Y, done and listening; a late report owed to X converted at its offer (`offerRun` hands it over as this). */
  async function lateReport(t: Tx, w: World) {
    const y = (await mustCreateAgent(app, w.mia, { handle: `wty${w.tag}${++n}` })).id as string;
    const e = await seedErrand(app, { a: w.owner, b: w.mia, state: "done", x: w.x.id, y });
    await t.query("update errands set listening_until = now() + interval '1 hour', initiator_owed = 'late' where id = $1", [e.errand.id]);
    const seq = await say(t, e.s!, y, "补充一句");
    const errand = { id: e.errand.id, step: "report" as const, report: "late" as const, turn: null, revision: e.errand.revision };
    await leaveWaiting(t, callOf(w, { seqs: [seq], caller: { id: w.owner.id, lane: "own" }, conv: e.s!, via: "agent", errand, converted: true }), log);
    return { e, y, seq, errand };
  }
  const marker = async (t: Tx, id: string) => (await t.query<{ m: string | null }>("select initiator_owed as m from errands where id = $1", [id])).rows[0]!.m;

  it("the item keeps the errand turn and caller A (lane own); its receipt goes to the person who wrote the message (B, Y's owner); 让它处理 queues the late report run unchanged, by owner_release rows carrying the errand", async () => {
    const w = await world();
    await withExt(async (t) => {
      const { e, seq } = await lateReport(t, w);
      const [item] = await itemsOf(t, w.x.id);
      expect(item).toMatchObject({ sender: w.owner.id, lane: "own", errand: e.errand.id, calls: [seq] });
      expect((await receiptsFor(t, w.mia.id, e.s!)).map((r) => r.seq)).toEqual([seq]);
      expect(await receiptsFor(t, w.owner.id, e.s!)).toEqual([]);
      const run = (await release(t, w, SUBSCRIPTION, [{ id: item!.id, revision: 1 }])).queued[0]!.run.id;
      expect(await runOf(t, run)).toMatchObject({ caller: w.owner.id, lane: "own", errand: e.errand.id, step: "report", calls: [seq], asks: [{ seq, kind: "owner_release", by: w.owner.id, rev: 1, via: "agent" }] });
      expect((await t.query<{ r: string }>("select errand_report as r from agent_runs where id = $1", [run])).rows[0]!.r).toBe("late");
    });
  });

  it("the owed marker follows its outstanding turn: ignoring revision 1 while revision 2 waits on as a new item KEEPS it; ignoring that one clears it; a release consumes it with its run (as takeOwed), which reads the thread through its latest message", async () => {
    const w = await world();
    await withExt(async (t) => {
      const { e, y, errand } = await lateReport(t, w);
      const [first] = await itemsOf(t, w.x.id);
      const more = await say(t, e.s!, y, "再补充一句");
      await leaveWaiting(t, callOf(w, { seqs: [more], caller: { id: w.owner.id, lane: "own" }, conv: e.s!, via: "agent", errand, converted: true }), log);
      await dismissWaiting(t, w.owner.id, w.x.id, [{ id: first!.id, revision: 1 }]);
      const newer = (await itemsOf(t, w.x.id)).find((i) => i.state === "open")!;
      expect(newer).toMatchObject({ errand: e.errand.id, calls: [more] });
      expect(await marker(t, e.errand.id)).toBe("late");
      await dismissWaiting(t, w.owner.id, w.x.id, [{ id: newer.id, revision: 1 }]);
      expect(await marker(t, e.errand.id)).toBeNull();
    });
    await withExt(async (t) => {
      const { e, y, seq } = await lateReport(t, w);
      const [item] = await itemsOf(t, w.x.id);
      const since = await say(t, e.s!, y, "之后又说了一句");
      const run = (await release(t, w, SUBSCRIPTION, [{ id: item!.id, revision: 1 }])).queued[0]!.run.id;
      expect(await marker(t, e.errand.id)).toBeNull();
      expect(await runOf(t, run)).toMatchObject({ calls: [seq], covers: since, step: "report" });
    });
  });

  it("the table binds a release's row to the item's errand TURN, not only its errand: a run of the same errand at another revision, linked to the item's release, is refused its row (084's trigger); the item's own turn is taken", async () => {
    const w = await world();
    await withExt(async (t) => {
      const { e, seq, errand } = await lateReport(t, w);
      const [item] = await itemsOf(t, w.x.id);
      const forge = async (revision: number) => {
        await t.query("update agent_runs set status = 'done', finished_at = now() where agent_id = $1 and conversation_id = $2 and status in ('queued', 'running')", [w.x.id, e.s!]);
        const run = (
          await t.query<{ id: string }>(
            `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, covers_seq, triggered_by, caller_id, lane, asker_ids, call_seqs,
                                     errand_id, errand_step, errand_report, errand_turn, errand_revision)
             values ('reply', $1, $2, $3, 'queued', $4, 'agent', $3, 'own', array[$3::uuid], array[$4::bigint], $5, 'report', 'late', null, $6) returning id`,
            [e.s!, w.x.id, w.owner.id, seq, e.errand.id, revision],
          )
        ).rows[0]!.id;
        const rel = (await t.query<{ id: string }>("insert into external_releases (owner_id, agent_id, act) values ($1, $2, 'release') returning id", [w.owner.id, w.x.id])).rows[0]!.id;
        await t.query("insert into external_release_items (release_id, item_id, revision, seqs, covers_seq, run_id) values ($1, $2, 1, array[$3::bigint], $3, $4)", [rel, item!.id, seq, run]);
        const row: Ask = { seq, rev: 1, kind: "owner_release", authorisedBy: w.owner.id, caller: { id: w.owner.id, lane: "own" }, via: "agent", errand: { ...errand, revision } };
        return throwsWith(t, () => writeAsks(t, run, [row], "new"));
      };
      expect(await forge(errand.revision + 1)).toMatch(/a release's row no release of its run authorised/);
      expect(await forge(errand.revision)).toBeNull();
    });
  });

  it("a marker is cleared only by ITS turn: a same-kind marker the errand owes for another turn (its revision moved on) survives a release, an ignore and an expiry of the older turn's item", async () => {
    const w = await world();
    for (const act of ["release", "dismiss", "expire"] as const) {
      await withExt(async (t) => {
        const { e } = await lateReport(t, w);
        const [item] = await itemsOf(t, w.x.id);
        // The errand moved on: the 'late' it owes now is the next revision's turn, not the item's.
        await t.query("update errands set revision = revision + 1 where id = $1", [e.errand.id]);
        if (act === "release") expect((await release(t, w, SUBSCRIPTION, [{ id: item!.id, revision: 1 }])).queued).toHaveLength(1);
        else if (act === "dismiss") expect((await dismissWaiting(t, w.owner.id, w.x.id, [{ id: item!.id, revision: 1 }])).items[0]!.outcome).toBe("dismissed");
        else {
          await t.query("update external_waiting set expires_at = now() - interval '1 second' where id = $1", [item!.id]);
          expect(await expireWaiting(t)).toBe(1);
        }
        expect([act, await marker(t, e.errand.id)]).toEqual([act, "late"]);
      });
    }
    // A step's turn: X's 'step' marker stands for its next step (turn 6 after five); an item of turn 3 leaves it, an item of turn 6 clears it.
    for (const [turn, left] of [
      [3, "step"],
      [6, null],
    ] as const) {
      await withExt(async (t) => {
        const y = (await mustCreateAgent(app, w.mia, { handle: `wts${w.tag}${++n}` })).id as string;
        const e = await seedErrand(app, { a: w.owner, b: w.mia, state: "done", x: w.x.id, y });
        await t.query("update errands set initiator_owed = 'step', initiator_turns = 5 where id = $1", [e.errand.id]);
        const errand = { id: e.errand.id, step: "step" as const, report: null, turn, revision: e.errand.revision };
        await leaveWaiting(t, callOf(w, { seqs: [await say(t, e.s!, y, "下一步")], caller: { id: w.owner.id, lane: "own" }, conv: e.s!, via: "agent", errand, converted: true }), log);
        const [item] = await itemsOf(t, w.x.id);
        await dismissWaiting(t, w.owner.id, w.x.id, [{ id: item!.id, revision: 1 }]);
        expect([turn, await marker(t, e.errand.id)]).toEqual([turn, left]);
      });
    }
  });

  it("its errand stops listening → the item expires at once (`errand`), the errand's owed marker is cleared in the same transaction, and B reads that it will not be answered", async () => {
    const w = await world();
    await withExt(async (t) => {
      const { e, seq } = await lateReport(t, w);
      expect(await marker(t, e.errand.id)).toBe("late");
      expect(await expireWaiting(t)).toBe(0);
      await t.query("update errands set listening_until = now() - interval '1 second' where id = $1", [e.errand.id]);
      expect(await expireWaiting(t)).toBe(1);
      expect(await itemsOf(t, w.x.id)).toMatchObject([{ state: "expired", why: "errand" }]);
      expect(await marker(t, e.errand.id)).toBeNull();
      expect(await receiptsFor(t, w.mia.id, e.s!)).toEqual([{ seq, agentId: w.x.id, state: "expired", text: WAITING_COPY.expiredErrand("外接助手") }]);
    });
  });

  it("released while X's run there is active (pending), and its errand stops listening before that run ends: when it ends nothing starts — the item expires (`errand`)", async () => {
    const w = await world();
    await withExt(async (t) => {
      const { e } = await lateReport(t, w);
      const [item] = await itemsOf(t, w.x.id);
      const busy = (
        await t.query<{ id: string }>(
          `insert into agent_runs (purpose, conversation_id, agent_id, owner_id, status, covers_seq, triggered_by, caller_id, lane)
           values ('reply', $1, $2, $3, 'queued', 1, 'human', $3, 'own') returning id`,
          [e.s!, w.x.id, w.owner.id],
        )
      ).rows[0]!.id;
      expect((await release(t, w, SUBSCRIPTION, [{ id: item!.id, revision: 1 }])).items[0]!.outcome).toBe("pending");
      await t.query("update errands set listening_until = now() - interval '1 second' where id = $1", [e.errand.id]);
      await t.query("update agent_runs set status = 'done', finished_at = now() where id = $1", [busy]);
      await lockConversation(t, e.s!);
      expect(await startPendingIn(t, w.x.id, e.s!)).toBeNull();
      expect(await itemsOf(t, w.x.id)).toMatchObject([{ state: "expired", why: "errand", run: null }]);
      expect((await t.query("select 1 from agent_runs where agent_id = $1 and conversation_id = $2 and id <> $3", [w.x.id, e.s!, busy])).rowCount).toBe(0);
    });
  });

  it("released after its errand ended: `expired`, no run; ignored: its marker cleared too", async () => {
    const w = await world();
    await withExt(async (t) => {
      const { e } = await lateReport(t, w);
      const [item] = await itemsOf(t, w.x.id);
      await t.query("update errands set state = 'ended', end_reason = 'withdrawn' where id = $1", [e.errand.id]);
      expect((await release(t, w, SUBSCRIPTION, [{ id: item!.id, revision: 1 }])).items).toEqual([{ id: item!.id, outcome: "expired", runId: null }]);
      expect(await marker(t, e.errand.id)).toBeNull();
    });
    await withExt(async (t) => {
      const { e } = await lateReport(t, w);
      const [item] = await itemsOf(t, w.x.id);
      await dismissWaiting(t, w.owner.id, w.x.id, [{ id: item!.id, revision: 1 }]);
      expect(await marker(t, e.errand.id)).toBeNull();
    });
  });
});

describe("the owner's envelope (§2.6 「今天谁找过我？」)", () => {
  it(`carries the newest ${ENVELOPE_ITEMS} OPEN items, newest first, each with the whole text of the calls it asks (no preview cut)`, async () => {
    const w = await world();
    await withExt(async (t) => {
      const long = `第一行\n${"很长的一句话".repeat(60)}`;
      const a = await say(t, w.g, w.mia.id, long);
      const b = await say(t, w.g, w.mia.id, "再问一句");
      await leaveWaiting(t, callOf(w, { seqs: [a], caller: others(w.mia) }), log);
      await leaveWaiting(t, callOf(w, { seqs: [b], caller: others(w.mia) }), log);
      const c = await say(t, w.g, w.ned.id, "我也找它");
      await leaveWaiting(t, callOf(w, { seqs: [c], caller: others(w.ned) }), log);
      const [mias, neds] = await itemsOf(t, w.x.id);
      await t.query("update external_waiting set updated_at = now() + interval '1 second' where id = $1", [neds!.id]);
      const got = await waitingForEnvelope(t, w.x.id);
      expect(got.map((i) => [i.id, i.sender?.id, i.conversation.title, i.calls])).toEqual([
        [neds!.id, w.ned.id, "外接的群", [{ seq: c, text: "我也找它" }]],
        [mias!.id, w.mia.id, "外接的群", [{ seq: a, text: long }, { seq: b, text: "再问一句" }]],
      ]);
      // Not open any more: not carried.
      await dismissWaiting(t, w.owner.id, w.x.id, [{ id: neds!.id, revision: 1 }]);
      expect((await waitingForEnvelope(t, w.x.id)).map((i) => i.id)).toEqual([mias!.id]);
      // At most the newest 20.
      await t.query(
        `with p as (insert into principals (kind, handle, display_name, owner_id)
                    select 'agent', 'we' || $4 || g, '某', $2 from generate_series(1, $5) g returning id)
         insert into external_waiting (agent_id, owner_id, conversation_id, sender_id, lane, seqs, expires_at, updated_at)
         select $1, $2, $3, p.id, 'others', array[1::bigint], now() + interval '7 days', now() + interval '1 hour' from p`,
        [w.x.id, w.owner.id, w.g, w.tag, ENVELOPE_ITEMS],
      );
      const full = await waitingForEnvelope(t, w.x.id);
      expect(full).toHaveLength(ENVELOPE_ITEMS);
      expect(full.map((i) => i.id)).not.toContain(mias!.id);
    });
  });
});

describe("in-site Agents: nothing changes with the seam installed", () => {
  it("an in-site Agent's calls (own conversation, a group mention) make the same statements, text for text, with S4's real seam installed as without it, and touch no 留言 table", async () => {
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
      await withExt(async (t) => {
        // The world's X is external (a non-empty standing), unrelated to Z.
        h.standings.set(w.x.id, SUBSCRIPTION);
        const config = configWith(seam);
        out = [await recorded(t, () => send(t, w.owner, z.conversationId, "你好", config)), await recorded(t, () => send(t, w.mia, w.g, `@wtz${w.tag} 你好`, config))];
        expect(await itemsOf(t, z.id)).toEqual([]);
      });
      return out.map((list) => list.map((s) => s.replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<id>")));
    };
    const without = await runWith(undefined);
    const withSeam = await runWith(realSeam().seam);
    expect(withSeam).toEqual(without);
    expect(withSeam.flat().some((s) => s.includes("external_waiting"))).toBe(false);
  });
});
