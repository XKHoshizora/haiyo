import type { FastifyBaseLogger } from "fastify";
import { describe, expect, test } from "vitest";
import { interruptRuns } from "../src/agents/runs.ts";
import { lockAgent, lockAgents, lockAgentsOf } from "../src/agents/store.ts";
import type { Config } from "../src/config.ts";
import { lockConversation, lockConversationKeys } from "../src/conversations/store.ts";
import type { Tx } from "../src/db.ts";
import { queueClamp } from "../src/errands/basis.ts";
import { storeAskNames } from "../src/errands/deliver.ts";
import { stopByLimit } from "../src/errands/limits.ts";
import { postOpening, recordAccepted, type PostDeps } from "../src/errands/opening.ts";
import { lockErrand, queueTurn, readErrand } from "../src/errands/store.ts";
import { sweep } from "../src/errands/sweep.ts";
import { endGrants } from "../src/social/agent-contacts.ts";
import { api, befriend, signUp } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { seedErrand, type SeededErrand } from "./helpers/errands.ts";
import { useApp } from "./helpers/harness.ts";
import { holdLocks, waitersBehind } from "./helpers/locks.ts";
import { SOCIAL_ON } from "./helpers/social.ts";

/**
 * The row locks and the foreign keys. Every row that points at another has its key checked when it is written, and checked AGAIN when one
 * transaction writes it a second time: the check takes the row it points at `for key share`. A lock `for update` holds that check back, so
 * a transaction that took everything in the service's order still asked, at its second write, for a conversation it had no business with —
 * and waited in a circle with whoever held that conversation and wanted an Agent of its. The shared locks are `for no key update` for that
 * reason: they keep each other out as before, and no check waits for them.
 */
const { app, db } = useApp({ env: { ...SITE_ENV, ERRANDS: JSON.stringify({ enabled: true, crossOwner: true }) }, agentWorker: false, config: SOCIAL_ON });

const log = { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} } as unknown as FastifyBaseLogger;
const config = (): Config => ({ ...app.deps.config, social: { ...app.deps.config.social, enabled: true }, errands: { ...app.deps.config.errands, enabled: true, crossOwner: true } });
const HOUR = 3_600_000;

interface Met {
  /** What another transaction, holding a conversation as a send or a reply's end does, takes first and then asks for. */
  takes: (t: Tx) => Promise<unknown>;
  asks: (t: Tx) => Promise<unknown>;
  /** The path under test, run while the other holds the conversation. */
  act: () => Promise<unknown>;
  /** Whether what `act` came to do is committed. */
  isDone: () => Promise<boolean>;
}

const stateOf = async (s: SeededErrand) => (await readErrand(db, s.errand.id))!.state;

/** A thread of A's X with B's Y, open. */
async function open(tag: string): Promise<SeededErrand & { s: string }> {
  const a = await signUp(app, `fk_a_${tag}`);
  const b = await signUp(app, `fk_b_${tag}`);
  const s = await seedErrand(app, { a, b, state: "open", nextSide: "initiator" });
  await db.query("update agents set model_source = 'site', site_model_id = 'fast' where principal_id = any($1::uuid[])", [[s.x, s.y]]);
  return { ...s, s: s.s! };
}

/** A reply of X's ending in A's own conversation (agents/port/settlement.ts `recordIn`): that conversation, then X's row. */
const replyEnding = (s: { own: string; x: string }): Pick<Met, "takes" | "asks"> => ({ takes: (t) => lockConversation(t, s.own), asks: (t) => lockAgents(t, [s.x]) });

const PLACES: Record<string, () => Promise<Met>> = {
  "Y's owner takes X's access away while X's opening is held, and a reply of X's in A's own conversation ends": async () => {
    const a = await signUp(app, "fk_a_access");
    const b = await signUp(app, "fk_b_access");
    const s = await seedErrand(app, { a, b, state: "holding" });
    return {
      // (The end holds the conversation and X's row, and then asks for the errand its run served.)
      takes: (t) => lockAgent(t, s.x, s.own),
      asks: (t) => lockErrand(t, s.errand.id),
      act: () => db.tx((t) => endGrants(t, { agentId: s.y, subjectIds: [s.x] }, "removed", { actor: b.id })),
      isDone: async () => (await stateOf(s)) === "ended",
    };
  },
  "Y is paused while its answer in S is being posted": async () => {
    const s = await open("pause");
    const queued = await db.tx((t) => queueTurn(t, s.errand.id, "target", "answer", queueClamp(20, 72)));
    if (queued === "deferred") throw new Error("the answer was not queued");
    await db.query("update agent_runs set status = 'running', started_at = now() where id = $1", [queued.run.id]);
    return {
      takes: (t) => lockConversation(t, s.s),
      asks: (t) => lockAgents(t, [s.y]),
      act: () => db.tx(async (t) => interruptRuns(t, await lockAgent(t, s.y), "agent_paused", config())),
      isDone: async () => (await db.query("select 1 from agent_runs where id = $1 and interrupted is not null", [queued.run.id])).rowCount === 1,
    };
  },
  "a thread is stopped by its owner's budget while a reply of X's in A's own conversation ends": async () => {
    const s = await open("limit");
    return { ...replyEnding(s), act: () => db.tx((t) => stopByLimit(t, s.errand.id, "points")), isDone: async () => (await stateOf(s)) === "ended" };
  },
  "the sweep finds a thread past its lifetime as it takes what it owes, while a reply of X's in A's own conversation ends": async () => {
    const s = await open("sweep");
    await db.query("insert into errand_owed (errand_id, side, kind, revision) values ($1, 'initiator', 'step', 0)", [s.errand.id]);
    // The lifetime runs out while the sweep is under way: past its first step, which looks for such threads, and before the turns it queues.
    let looks = 0;
    const now = () => Date.now() + (looks++ === 0 ? 0 : (config().errands.lifetimeHours + 1) * HOUR);
    return { ...replyEnding(s), act: () => sweep({ db, config: config(), log, post: async () => {}, notesPass: () => {}, now }), isDone: async () => (await stateOf(s)) === "done" };
  },
  "a person answers an errand's card while a reply of X's in A's own conversation ends": async () => {
    const a = await signUp(app, "fk_a_person");
    const p = await signUp(app, "fk_p_person");
    await befriend(app, a, p);
    const made = await mustCreateAgent(app, a, { model: { source: "site", id: "fast" } });
    const x = made.id as string;
    const own = made.conversationId as string;
    const at = Date.now();
    const id = (
      await db.query<{ id: string }>(
        `insert into errands (owner_id, initiator_id, target_id, target_owner_id, own_conversation_id, strong, state, target_kind, opening_text, hold_until, notes_revision)
         values ($1, $2, $3, $3, $4, true, 'holding', 'person', '周末有空吗？', $5, 0) returning id`,
        [a.id, x, p.id, own, new Date(at - 1000)],
      )
    ).rows[0]!.id;
    await storeAskNames(db, id);
    await db.tx((t) => recordAccepted(t, id, new Date(at)));
    const post: PostDeps = { db, config: config(), log, now: () => at, conversations: app.deps.conversations, social: app.deps.social };
    expect(await postOpening(post, id)).toBe("posted");
    const s = (await readErrand(db, id))!.conversationId!;
    return {
      ...replyEnding({ own, x }),
      act: async () => expect((await api(app, p, "POST", `/api/conversations/${s}/messages`, { text: "周六可以", clientTxn: "fk-1", errandReplyOf: id })).status).toBe(201),
      isDone: async () => (await db.query("select 1 from messages where conversation_id = $1 and errand_reply_of = $2 and sender_id = $3", [s, id, p.id])).rowCount === 1,
    };
  },
};

describe("a second write of a row checks its keys again, and waits for nobody who holds what they point at", () => {
  test.each(Object.keys(PLACES))("%s: neither is turned back, and the first does not wait for the conversation", async (name) => {
    const { takes, asks, act, isDone } = await PLACES[name]!();
    const other = holdLocks(db, takes, asks);
    const pid = await other.pid;
    let over = false;
    const acting = act().finally(() => (over = true));
    const both = Promise.allSettled([other.done, acting]);
    // Until it is done, or waits: what it does after its commit (an owner's card drawn again in that conversation) may well wait, holding nothing.
    await waitersBehind(db, pid, 1, () => over);
    const before = await isDone();
    other.release();
    expect((await both).map((r) => (r.status === "rejected" ? String(r.reason) : r.status))).toEqual(["fulfilled", "fulfilled"]);
    expect(before).toBe(true);
  });
});

describe("what the shared locks are for", () => {
  /** Each shared lock, by a thread's rows: its function, and what a foreign key's check of a row pointing at the same row takes. */
  const LOCKS: Record<string, { lock: (t: Tx, s: SeededErrand & { s: string }) => Promise<unknown>; key: string; of: (s: SeededErrand & { s: string }) => string }> = {
    lockConversation: { lock: (t, s) => lockConversation(t, s.s), key: "select 1 from conversations where id = $1 for key share nowait", of: (s) => s.s },
    lockAgents: { lock: (t, s) => lockAgents(t, [s.x, s.y]), key: "select 1 from agents where principal_id = $1 for key share nowait", of: (s) => s.y },
    lockAgentsOf: { lock: (t, s) => lockAgentsOf(t, s.s), key: "select 1 from agents where principal_id = $1 for key share nowait", of: (s) => s.y },
    lockAgent: { lock: (t, s) => lockAgent(t, s.y, s.s), key: "select 1 from agents where principal_id = $1 for key share nowait", of: (s) => s.y },
    lockErrand: { lock: (t, s) => lockErrand(t, s.errand.id), key: "select 1 from errands where id = $1 for key share nowait", of: (s) => s.errand.id },
  };

  test.each(Object.keys(LOCKS))("%s keeps the next one out until its transaction ends, and holds back no row that only points at what it locked", async (name) => {
    const { lock, key, of } = LOCKS[name]!;
    const s = await open(name.toLowerCase());
    const holder = holdLocks(db, (t) => lock(t, s));
    const pid = await holder.pid;
    let waited = false;
    let next: Promise<unknown> = Promise.resolve();
    try {
      expect((await db.query(key, [of(s)])).rowCount).toBe(1);
      let over = false;
      next = db.tx((t) => lock(t, s)).finally(() => (over = true));
      waited = await waitersBehind(db, pid, 1, () => over);
    } finally {
      holder.release();
      await Promise.all([holder.done, next]);
    }
    expect(waited).toBe(true);
  });

  test("lockConversationKeys: any number at once, never beside whoever holds the conversation — either way round, and at once with nowait", async () => {
    const { s } = await open("keys");
    const keys = holdLocks(db, (t) => lockConversationKeys(t, [s]));
    const keysPid = await keys.pid;
    // Another writer of rows that point there goes beside it; a send, a recall or a leaving waits.
    expect(await db.tx((t) => lockConversationKeys(t, [s], { nowait: true }))).toEqual([s]);
    const sending = holdLocks(db, (t) => lockConversation(t, s));
    const waitsForKeys = await waitersBehind(db, keysPid);
    keys.release();
    await keys.done;
    const sendPid = await sending.pid;
    await expect(db.tx((t) => lockConversationKeys(t, [s], { nowait: true }))).rejects.toMatchObject({ code: "55P03" });
    const later = db.tx((t) => lockConversationKeys(t, [s]));
    const waitsForSend = await waitersBehind(db, sendPid);
    sending.release();
    await sending.done;
    expect(await later).toEqual([s]);
    expect([waitsForKeys, waitsForSend]).toEqual([true, true]);
  });
});
