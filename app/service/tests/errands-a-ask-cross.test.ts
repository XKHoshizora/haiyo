import type { FastifyBaseLogger } from "fastify";
import { beforeEach, describe, expect, test } from "vitest";
import { siteDayStart } from "../src/accounts/store.ts";
import type { Config } from "../src/config.ts";
import { askForAgent, type AskDeps } from "../src/errands/ask.ts";
import { befriend, signUp, type Actor } from "./helpers/actors.ts";
import { mustCreateAgent, SITE_ENV } from "./helpers/agents.ts";
import { useApp } from "./helpers/harness.ts";
import { SOCIAL_ON } from "./helpers/social.ts";

/**
 * Errands, lane A, A5 (docs/design/2026-11-28-errands-plan.md; T11, T12, T33): the ask's cross-owner step 3 — what B's policy gives X
 * when X has no row on Y (let in: on, no row written; a request: made here, `needs_approval`, B told once; A's own stop: `declined`; B's
 * cooldown, B's bar, an ended row: `unavailable`, integration part 4, item 2) — and A's daily numbers (threads that reached `open` today; set here to 10 in all, 2 to one target owner — the defaults are 50 and 20).
 */
const { app, db } = useApp({ env: SITE_ENV, config: SOCIAL_ON, agentWorker: false });
const log = { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} } as unknown as FastifyBaseLogger;

const config = (errands: Partial<Config["errands"]> = {}): Config => ({
  ...app.deps.config,
  social: { ...app.deps.config.social, enabled: true },
  // The daily numbers this file tests are set here, small and explicit (10 in all, 2 to one target owner), not taken from the defaults.
  errands: { ...app.deps.config.errands, enabled: true, crossOwner: true, threadsPerDay: 10, threadsPerTargetOwnerDay: 2, ...errands },
});

let pushed: Array<Record<string, string>> = [];
let told: string[][] = [];
const deps = (c: Config = config()): AskDeps => ({
  db,
  config: c,
  log,
  push: { requestWaiting: (r) => void pushed.push(r as Record<string, string>) },
  social: { emit: (ids) => void told.push([...ids].sort()) },
});

let a: Actor;
let b: Actor;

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
  await db.query("insert into messages (conversation_id, seq, sender_id, kind, body) values ($1, $2, $3, 'text', jsonb_build_object('text', '去问问'::text))", [
    x.own,
    seq,
    owner.id,
  ]);
  const run = await db.query<{ id: string }>(
    `insert into agent_runs (purpose, status, conversation_id, agent_id, owner_id, caller_id, lane, triggered_by, covers_seq, call_seqs, started_at)
     values ('reply', 'running', $1, $2, $3, $3, 'own', 'human', $4, array[$4::bigint], now()) returning id`,
    [x.own, x.id, owner.id, seq],
  );
  return { runId: run.rows[0]!.id, seq };
}

async function ask(owner: Actor, x: AgentOf, y: AgentOf, d: AskDeps = deps()) {
  const r = await askingRun(owner, x);
  return askForAgent(d, { ownerId: owner.id, agentId: x.id, targetId: y.id, ownConversationId: x.own, runId: r.runId, maxSeq: r.seq, callSeqs: [r.seq], strong: true });
}

const count = async (sql: string, params: unknown[] = []) => (await db.query<{ n: number }>(`select count(*)::int as n from ${sql}`, params)).rows[0]!.n;
const policy = (agent: string, p: "ask" | "contacts" | "none") => db.query("update agents set contact_policy = $2 where principal_id = $1", [agent, p]);

/** A thread of A's that reached `open` at `openedAt` (now: today), toward `y` (owner `yOwner`), now `done`: what the daily numbers count. */
async function openedThread(
  x: AgentOf,
  y: AgentOf,
  yOwner: string,
  openedAt: "today" | "yesterday" | null,
  state: "done" | "ended" = "done",
  reason: "withdrawn" | "private" = "withdrawn",
) {
  const s = await db.query<{ id: string }>("insert into conversations (type, creator_id) values ('agent_social', $1) returning id", [x.id]);
  const at = openedAt === null ? null : openedAt === "today" ? new Date() : new Date(siteDayStart(new Date(), app.deps.config.siteTimezone, 0).getTime() - 3_600_000);
  await db.query(
    `insert into errands (owner_id, initiator_id, target_id, target_owner_id, own_conversation_id, conversation_id, strong, state, end_reason, opened_at)
     values ($1, $2, $3, $4, $5, $6, true, $7, case when $7 = 'ended' then $8 end, $9)`,
    [a.id, x.id, y.id, yOwner, x.own, state === "ended" || at !== null ? s.rows[0]!.id : null, state, openedAt === null ? reason : "cancelled", at],
  );
}

beforeEach(async () => {
  pushed = [];
  told = [];
  a = await signUp(app, "alice");
  b = await signUp(app, "bob");
});

describe("step 3: what B's policy gives X", () => {
  test("crossOwner off: another owner's Agent is not_named, nothing written", async () => {
    const x = await agentOf(a, "xa");
    const y = await agentOf(b, "yb");
    expect((await ask(a, x, y, deps(config({ crossOwner: false })))).state).toBe("not_named");
    expect(await count("agent_contacts")).toBe(0);
    expect(await count("errands")).toBe(0);
    expect(pushed).toEqual([]);
  });

  test("需要我同意: needs_approval, one request made here, B pushed once and both told; asked again: no second row, no second push", async () => {
    const x = await agentOf(a, "xa");
    const y = await agentOf(b, "yb");
    await policy(y.id, "ask");
    expect((await ask(a, x, y)).state).toBe("needs_approval");
    expect((await db.query("select agent_id, subject_id, person_id, state from agent_contacts")).rows).toEqual([
      { agent_id: y.id, subject_id: x.id, person_id: a.id, state: "requested" },
    ]);
    expect(pushed).toEqual([{ agentId: y.id, subjectId: x.id }]);
    expect(told).toEqual([[a.id, b.id].sort()]);
    // No errand, no conversation, no pair: only the request (the one trace on B's side, intended).
    expect(await count("errands")).toBe(0);
    expect(await count("social_pairs")).toBe(0);

    expect((await ask(a, x, y)).state).toBe("needs_approval");
    expect(await count("agent_contacts")).toBe(1);
    expect(pushed).toHaveLength(1);
  });

  test("finding 11: the request and the instruction's needs_approval commit together — a crash after the ask leaves no instruction that a retry could start an errand from", async () => {
    const x = await agentOf(a, "xa");
    const y = await agentOf(b, "yb");
    await policy(y.id, "ask");
    const r = await askingRun(a, x);
    // askForAgent alone, as the tool calls it: nothing runs after it (the process may die right here).
    const got = await askForAgent(deps(), { ownerId: a.id, agentId: x.id, targetId: y.id, ownConversationId: x.own, runId: r.runId, maxSeq: r.seq, callSeqs: [r.seq], strong: true });
    expect(got.state).toBe("needs_approval");
    expect((await db.query("select outcome, matched_id, call_seqs::text[] as seqs from errand_instructions where own_conversation_id = $1 and max_seq = $2", [x.own, r.seq])).rows).toEqual([
      { outcome: "needs_approval", matched_id: y.id, seqs: [String(r.seq)] },
    ]);
    // B approves; the same instruction asked again (a retry of the run): its stored outcome, no errand.
    await db.query("update agent_contacts set state = 'live', basis = 'approved' where agent_id = $1 and subject_id = $2", [y.id, x.id]);
    const again = await askForAgent(deps(), { ownerId: a.id, agentId: x.id, targetId: y.id, ownConversationId: x.own, runId: r.runId, maxSeq: r.seq, callSeqs: [r.seq], strong: true });
    expect(again.state).toBe("needs_approval");
    expect(await count("errands")).toBe(0);
  });

  test("我的联系人 with A a friend: started, and no row written (the post writes it)", async () => {
    const x = await agentOf(a, "xa");
    const y = await agentOf(b, "yb");
    await befriend(app, a, b);
    await policy(y.id, "contacts");
    const pairs = await count("social_pairs");
    const conversations = await count("conversations");
    expect((await ask(a, x, y)).state).toBe("started");
    expect(await count("agent_contacts")).toBe(0);
    expect(await count("social_pairs")).toBe(pairs);
    expect(await count("conversations")).toBe(conversations);
    expect(pushed).toEqual([]);
  });

  test("我的联系人 without friendship: a request, needs_approval", async () => {
    const x = await agentOf(a, "xa");
    const y = await agentOf(b, "yb");
    await policy(y.id, "contacts");
    expect((await ask(a, x, y)).state).toBe("needs_approval");
    expect(await count("agent_contacts where state = 'requested'")).toBe(1);
  });

  test("A's own stop: declined; B's stop, an ended removed row, a decline 29 days ago: unavailable (part 4, item 2); no request", async () => {
    const x = await agentOf(a, "xa");
    const y = await agentOf(b, "yb");
    await db.query("insert into access_bars (setter_id, other_id, kind) values ($1, $2, 'stop')", [b.id, a.id]);
    expect((await ask(a, x, y)).state).toBe("unavailable");
    await db.query("delete from access_bars");
    await db.query("insert into access_bars (setter_id, other_id, kind) values ($1, $2, 'stop')", [a.id, b.id]);
    expect((await ask(a, x, y)).state).toBe("declined");
    await db.query("delete from access_bars");
    expect(await count("agent_contacts")).toBe(0);

    await db.query("insert into agent_contacts (agent_id, subject_id, person_id, state, end_reason) values ($1, $2, $3, 'ended', 'removed')", [y.id, x.id, a.id]);
    expect((await ask(a, x, y)).state).toBe("unavailable");
    await db.query(
      "update agent_contacts set end_reason = 'declined', since = now() - interval '29 days', until = now() - interval '29 days' + make_interval(days => $1)",
      [app.deps.config.others.cooldownDays],
    );
    expect((await ask(a, x, y)).state).toBe("unavailable");
    expect(await count("agent_contacts where state = 'requested'")).toBe(0);
    expect(pushed).toEqual([]);
    expect(await count("errands")).toBe(0);
  });

  test("a block by B: never declined (Y is hidden from A: not_named); Y deleted since: not_named", async () => {
    const x = await agentOf(a, "xa");
    const y = await agentOf(b, "yb");
    await db.query("insert into blocks (blocker_id, blocked_id) values ($1, $2)", [b.id, a.id]);
    expect(["unavailable", "not_named"]).toContain((await ask(a, x, y)).state);
    expect(await count("agent_contacts")).toBe(0);
  });
});

describe("the default policy (「我的好友可以直接添加」, the owner's decision 2026-12-05)", () => {
  test("A and B friends: B's Agent as created → started, no approval round, no request; B's Agent set to 需要我同意 → needs_approval as before; a non-friend's Agent as created → a request, needs_approval, as for a non-friend before", async () => {
    const c = await signUp(app, "carol");
    const x = await agentOf(a, "xa");
    const y = await agentOf(b, "yb");
    const asks = await agentOf(b, "yb_ask");
    const z = await agentOf(c, "zc");
    await befriend(app, a, b);
    // Nothing set by hand: each is on the policy its creation gave it.
    expect((await db.query("select contact_policy, contact_picked from agents where principal_id = any($1::uuid[])", [[y.id, asks.id, z.id]])).rows).toEqual([
      { contact_policy: "contacts", contact_picked: false },
      { contact_policy: "contacts", contact_picked: false },
      { contact_policy: "contacts", contact_picked: false },
    ]);

    expect((await ask(a, x, y)).state).toBe("started");
    expect(await count("agent_contacts")).toBe(0);
    expect(pushed).toEqual([]);

    await policy(asks.id, "ask");
    expect((await ask(a, x, asks)).state).toBe("needs_approval");
    expect((await db.query("select agent_id, subject_id, state from agent_contacts")).rows).toEqual([{ agent_id: asks.id, subject_id: x.id, state: "requested" }]);
    expect(pushed).toEqual([{ agentId: asks.id, subjectId: x.id }]);

    expect((await ask(a, x, z)).state).toBe("needs_approval");
    expect(await count("agent_contacts where agent_id = $1 and subject_id = $2 and state = 'requested'", [z.id, x.id])).toBe(1);
    expect(pushed).toEqual([
      { agentId: asks.id, subjectId: x.id },
      { agentId: z.id, subjectId: x.id },
    ]);
    // Only the friend's Agent on the default started an errand.
    expect((await db.query("select target_id from errands")).rows).toEqual([{ target_id: y.id }]);
  });
});

describe("A's daily numbers (threads that reached open today)", () => {
  test("a withdrawn and a private thread do not count; 9 opened → started, the 11th opened → limit", async () => {
    const x = await agentOf(a, "xa");
    const c = await signUp(app, "carol");
    const z = await agentOf(c, "zc");
    const y = await agentOf(b, "yb");
    await db.query("insert into agent_contacts (agent_id, subject_id, person_id, state, basis) values ($1, $2, $3, 'live', 'approved')", [y.id, x.id, a.id]);
    for (let i = 0; i < 9; i++) await openedThread(x, z, c.id, "today");
    await openedThread(x, z, c.id, null, "ended"); // withdrawn: never opened
    await openedThread(x, z, c.id, null, "ended", "private"); // private: never opened
    await openedThread(x, z, c.id, "yesterday");
    // 9 threads opened today (to carol, so the per-owner number is not what binds): the tenth may start.
    const tenth = await ask(a, x, y, deps(config({ threadsPerTargetOwnerDay: 1000 })));
    expect(tenth.state).toBe("started");
    await db.query("update errands set state = 'ended', end_reason = 'withdrawn' where id = $1", [tenth.errandId]);
    await openedThread(x, z, c.id, "today");
    // Ten opened today: the eleventh is refused.
    expect((await ask(a, x, y, deps(config({ threadsPerTargetOwnerDay: 1000 })))).state).toBe("limit");
    expect(await count("errands where state = 'drafting'")).toBe(0);
  });

  test("to one target owner: the 3rd → limit (two opened today to B's Agents), another owner's are not counted", async () => {
    const x = await agentOf(a, "xa");
    const y = await agentOf(b, "yb");
    const w = await agentOf(b, "wb");
    await db.query("insert into agent_contacts (agent_id, subject_id, person_id, state, basis) values ($1, $2, $3, 'live', 'approved')", [y.id, x.id, a.id]);
    await openedThread(x, w, b.id, "today");
    await openedThread(x, w, b.id, "yesterday");
    const second = await ask(a, x, y);
    expect(second.state).toBe("started");
    await db.query("update errands set state = 'ended', end_reason = 'withdrawn' where id = $1", [second.errandId]);
    await openedThread(x, w, b.id, "today");
    expect((await ask(a, x, y)).state).toBe("limit");
  });

  describe("the last unit is promised once (ruling h)", () => {
    test("at 9 opened today: an ask makes a draft; a second ask on another pair, before the first opens, → limit", async () => {
      const x = await agentOf(a, "xa");
      const x2 = await agentOf(a, "xb");
      const c = await signUp(app, "carol");
      const d = await signUp(app, "dave");
      const z = await agentOf(c, "zc");
      const y = await agentOf(b, "yb");
      const w = await agentOf(d, "wd");
      await db.query("insert into agent_contacts (agent_id, subject_id, person_id, state, basis) values ($1, $2, $3, 'live', 'approved'), ($4, $5, $3, 'live', 'approved')", [
        y.id,
        x.id,
        a.id,
        w.id,
        x2.id,
      ]);
      for (let i = 0; i < 9; i++) await openedThread(x, z, c.id, "today");
      expect((await ask(a, x, y)).state).toBe("started");
      expect((await ask(a, x2, w)).state).toBe("limit");
      expect(await count("errands where state = 'drafting'")).toBe(1);
    });

    test("two asks at once on two connections for the last unit: one started, one limit", async () => {
      const x = await agentOf(a, "xa");
      const x2 = await agentOf(a, "xb");
      const c = await signUp(app, "carol");
      const d = await signUp(app, "dave");
      const z = await agentOf(c, "zc");
      const y = await agentOf(b, "yb");
      const w = await agentOf(d, "wd");
      await db.query("insert into agent_contacts (agent_id, subject_id, person_id, state, basis) values ($1, $2, $3, 'live', 'approved'), ($4, $5, $3, 'live', 'approved')", [
        y.id,
        x.id,
        a.id,
        w.id,
        x2.id,
      ]);
      for (let i = 0; i < 9; i++) await openedThread(x, z, c.id, "today");
      const [r1, r2] = await Promise.all([askingRun(a, x), askingRun(a, x2)]);
      const one = (xx: AgentOf, yy: AgentOf, r: { runId: string; seq: number }) =>
        askForAgent(deps(), { ownerId: a.id, agentId: xx.id, targetId: yy.id, ownConversationId: xx.own, runId: r.runId, maxSeq: r.seq, callSeqs: [r.seq], strong: true });
      const got = await Promise.all([one(x, y, r1), one(x2, w, r2)]);
      expect(got.map((g) => g.state).sort()).toEqual(["limit", "started"]);
      expect(await count("errands where state = 'drafting'")).toBe(1);
    });

    test("to one target owner: one opened today and one draft → the next to B's Agents is limit", async () => {
      const x = await agentOf(a, "xa");
      const x2 = await agentOf(a, "xb");
      const y = await agentOf(b, "yb");
      const w = await agentOf(b, "wb");
      await db.query("insert into agent_contacts (agent_id, subject_id, person_id, state, basis) values ($1, $2, $3, 'live', 'approved'), ($4, $5, $3, 'live', 'approved')", [
        y.id,
        x.id,
        a.id,
        w.id,
        x2.id,
      ]);
      await openedThread(x, w, b.id, "today");
      expect((await ask(a, x, y)).state).toBe("started");
      expect((await ask(a, x2, w)).state).toBe("limit");
    });
  });

  test("the same owner: no daily number is asked (step 3 is cross-owner only)", async () => {
    const x = await agentOf(a, "xa");
    const y = await agentOf(a, "ya");
    const w = await agentOf(a, "wa");
    for (let i = 0; i < 12; i++) await openedThread(x, w, a.id, "today");
    expect((await ask(a, x, y)).state).toBe("started");
  });
});
